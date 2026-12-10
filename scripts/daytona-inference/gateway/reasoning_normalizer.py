"""LiteLLM CustomLogger hook for per-alias reasoning and system-message normalization.

1. Normalizes omitted or unsupported reasoning_effort / reasoning.effort values
   (mapping 'high' -> 'medium' for Qwen/Flash-Next backends that accept
   low/medium/xhigh) without silently switching checkpoints, falling back to
   paid providers, or overriding valid explicit reasoning requests such as 'xhigh'.
2. For aliases that need it, coalesces mid-conversation system/developer messages into a
   single leading system instruction so llama.cpp Qwen Jinja templates never
   fail with 'System message must be at the beginning' on Codex /v1/responses.
3. Rewrites Codex-only Responses input item types (`agent_message`, `agent_reasoning`)
   into portable `message` / `reasoning` items so OpenAI-compatible backends that lack
   those variants (vLLM) can deserialize long-running Codex session history.
4. For the qwen4-35b family only, lifts `input_image` / `image_url` parts out of
   `function_call_output` onto the following user message. vLLM accepts images on
   user messages and rejects them inside tool outputs. Other families are unchanged.
   No paid-provider fallback is added.
5. For every route, per deployment (after the router picked it, fallback hops included), drops
   Responses item ids the upstream cannot parse. Codex replays a thread's items with their ids
   after the user switches models; OpenRouter mints ids such as `rs_<hex>:rs_0` and OpenAI/Azure
   reject any id outside [A-Za-z0-9_-]. Native GPT routes (OpenAI, Azure, ChatGPT plan) also get only
   reasoning they could have minted: an id, encrypted_content and no raw `content` (they reject another
   provider's reasoning text with "input[n].content: array too long ... maximum length 0"). Which
   encrypted reasoning a deployment can decrypt is LiteLLM's encrypted_content_affinity check's job
   (router_settings); it runs first and strips what it cannot, so this hook only drops the leftovers.
6. DeepSeek direct (`deepseek/...`) thinks by default and then requires `reasoning_content` on earlier
   assistant tool calls; LiteLLM fills a placeholder only when the request turns thinking on. A request
   that reaches it with no reasoning setting (a fallback hop from coding-* or azure-*, whose catalog
   entries send none) gets the setting a direct pick sends, so the hop is not a 400.
7. Fallback drill: the `x-agenthub-drill` request header makes the requested model fail so the next
   hop can be shown in a real client. rate-limit raises a 429 at every deployment of the requested
   group (fallback hops are left alone); rate-limit-first only at its order-1 deployments, so the
   group's own next order serves; flat-down at the requested group and at every flat-plan deployment
   (OpenCode Go, Z.ai, ChatGPT plan, Qwen plan) of every hop, so the walk shows what serves when the
   plans are out. unavailable uses LiteLLM's mock_testing_fallbacks. A request body cannot set
   LiteLLM's mock_testing_* flags itself.
"""

from __future__ import annotations

import re
from typing import Any, Literal

try:
    from litellm.integrations.custom_logger import CustomLogger
except Exception:  # pragma: no cover - allows standalone unit testing without litellm installed
    class CustomLogger:  # type: ignore[no-redef]
        pass


# Fernet tokens from OpenAI-hosted inter-agent encryption start with this prefix.
_FERNET_PREFIX = "gAAAAA"

# Keyed by model family. A served alias takes the policy of the family it starts with, so
# quantization and variant suffixes need no entry of their own.
REASONING_POLICY: dict[str, dict[str, Any]] = {
    # Qwen4: the template accepts low/high/xhigh and rejects medium/max; the vLLM API
    # value "none" turns thinking off. vLLM renders mid-conversation system/developer messages in
    # place, so they are not coalesced (moving them to the top would break the prefix cache).
    "qwen4-35b": {
        "default": "high",
        "supported": {"none", "low", "high", "xhigh"},
        "aliases": {"off": "none", "minimal": "low", "medium": "high", "max": "xhigh"},
        "vllm_chat_template": True,
        "coalesce_system": False,
        "thinking_controls": True,
        # vLLM's Responses API rejects the whole request for any other tool type (hosted
        # web_search, freeform custom tools), which Codex sends by default.
        "responses_tool_types": {"function", "namespace"},
        # Codex Multi-Agent V2 and long sessions replay assistant turns as agent_*.
        "normalize_codex_input_items": True,
        # Browse / cua screenshots arrive as input_image inside function_call_output.
        # vLLM rejects that shape; user-message images are the supported vision path.
        "lift_tool_result_images": True,
    },
    "qwen3.8-27b": {
        "default": "medium",
        "supported": {"low", "medium", "xhigh"},
        "aliases": {"high": "medium"},
        "vllm_chat_template": True,
        "normalize_codex_input_items": True,
    },
    "inkling2-min-26b": {
        "default": "medium",
        "supported": {"low", "medium", "xhigh"},
        "aliases": {"high": "medium"},
        "vllm_chat_template": False,
        "normalize_codex_input_items": True,
    },
}


def _policy_for(model_key: str) -> dict[str, Any] | None:
    for family, policy in REASONING_POLICY.items():
        if model_key == family or model_key.startswith(family + "-"):
            return policy
    return None


def _extract_text(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str) and item.strip():
                parts.append(item.strip())
            elif isinstance(item, dict):
                itype = str(item.get("type") or "")
                if itype in ("", "text", "input_text", "output_text"):
                    txt = item.get("text")
                    if isinstance(txt, str) and txt.strip():
                        parts.append(txt.strip())
        return "\n".join(parts)
    return ""


def _coalesce_system_messages(data: dict[str, Any]) -> None:
    # 1. Responses API: extract system/developer items from input[] into instructions.
    if isinstance(data.get("input"), list):
        sys_chunks: list[str] = []
        existing_inst = _extract_text(data.get("instructions"))
        if existing_inst:
            sys_chunks.append(existing_inst)
        kept: list[Any] = []
        for item in data["input"]:
            if isinstance(item, dict) and str(item.get("role") or "").lower() in ("system", "developer"):
                txt = _extract_text(item.get("content"))
                if txt:
                    sys_chunks.append(txt)
            else:
                kept.append(item)
        if sys_chunks:
            data["instructions"] = "\n\n".join(sys_chunks)
        data["input"] = kept

    # 2. Chat Completions: coalesce all system/developer messages to index 0.
    if isinstance(data.get("messages"), list):
        sys_chunks = []
        other_msgs: list[Any] = []
        for msg in data["messages"]:
            if isinstance(msg, dict) and str(msg.get("role") or "").lower() in ("system", "developer"):
                txt = _extract_text(msg.get("content"))
                if txt:
                    sys_chunks.append(txt)
            else:
                other_msgs.append(msg)
        if sys_chunks:
            data["messages"] = [{"role": "system", "content": "\n\n".join(sys_chunks)}, *other_msgs]
        else:
            data["messages"] = other_msgs


def _drop_unsupported_tools(data: dict[str, Any], allowed: set[str]) -> None:
    tools = data.get("tools")
    if not isinstance(tools, list):
        return
    kept = [tool for tool in tools if not isinstance(tool, dict) or tool.get("type") in allowed]
    if len(kept) == len(tools):
        return
    if kept:
        data["tools"] = kept
    else:
        data.pop("tools")
        data.pop("tool_choice", None)
    choice = data.get("tool_choice")
    if isinstance(choice, dict) and choice.get("type") not in allowed:
        data["tool_choice"] = "auto"


def _is_fernet_ciphertext(value: str) -> bool:
    return value.startswith(_FERNET_PREFIX)


def _flatten_agent_content_parts(content: Any) -> list[dict[str, Any]]:
    """Turn Codex agent_message content parts into portable input_text / output_text parts.

    Plaintext stored under encrypted_content (non-OpenAI providers) is promoted to
    input_text. Real Fernet ciphertext cannot be decoded here and is dropped.
    """
    if isinstance(content, str):
        text = content.strip()
        return [{"type": "input_text", "text": text}] if text else []
    if not isinstance(content, list):
        return []
    parts: list[dict[str, Any]] = []
    for part in content:
        if isinstance(part, str) and part.strip():
            parts.append({"type": "input_text", "text": part.strip()})
            continue
        if not isinstance(part, dict):
            continue
        ptype = str(part.get("type") or "")
        if ptype in ("", "text", "input_text", "output_text"):
            txt = part.get("text")
            if isinstance(txt, str) and txt.strip():
                parts.append({"type": "input_text", "text": txt.strip()})
        elif ptype == "encrypted_content":
            blob = part.get("encrypted_content")
            if isinstance(blob, str) and blob.strip() and not _is_fernet_ciphertext(blob):
                parts.append({"type": "input_text", "text": blob.strip()})
        elif ptype in ("input_image", "image_url"):
            parts.append(part)
    return parts


def _agent_message_to_message(item: dict[str, Any]) -> dict[str, Any]:
    """Map Codex agent_message -> Responses message accepted by vLLM."""
    role_raw = str(item.get("role") or "").strip().lower()
    if role_raw in ("user", "assistant", "system", "developer"):
        role = role_raw
    elif role_raw in ("agent", "model"):
        role = "assistant"
    elif item.get("author") or item.get("recipient"):
        # Inter-agent task delivery: present as user-facing instructions.
        role = "user"
    else:
        # History replay of prior assistant turns commonly uses type=agent_message + text.
        role = "assistant"

    content_parts = _flatten_agent_content_parts(item.get("content"))
    if not content_parts:
        text = item.get("text")
        if isinstance(text, str) and text.strip():
            part_type = "output_text" if role == "assistant" else "input_text"
            content_parts = [{"type": part_type, "text": text.strip()}]

    msg: dict[str, Any] = {
        "type": "message",
        "role": role,
        "content": content_parts or [{"type": "input_text", "text": ""}],
    }
    status = item.get("status")
    if isinstance(status, str) and status:
        msg["status"] = status
    return msg


def _agent_reasoning_to_reasoning(item: dict[str, Any]) -> dict[str, Any]:
    """Map Codex agent_reasoning -> Responses reasoning accepted by vLLM."""
    out: dict[str, Any] = {"type": "reasoning"}
    content = item.get("content")
    if isinstance(content, list) and content:
        out["content"] = content
    else:
        text = item.get("text")
        if isinstance(text, str) and text.strip():
            out["content"] = [{"type": "reasoning_text", "text": text.strip()}]
        else:
            summary = item.get("summary")
            if isinstance(summary, list) and summary:
                # Prefer summary text when no raw reasoning content is present.
                texts: list[str] = []
                for part in summary:
                    if isinstance(part, dict):
                        t = part.get("text")
                        if isinstance(t, str) and t.strip():
                            texts.append(t.strip())
                    elif isinstance(part, str) and part.strip():
                        texts.append(part.strip())
                if texts:
                    out["content"] = [{"type": "reasoning_text", "text": "\n".join(texts)}]
    summary = item.get("summary")
    if isinstance(summary, list) and summary:
        out["summary"] = summary
    status = item.get("status")
    if isinstance(status, str) and status:
        out["status"] = status
    return out


_TOOL_TEXT_PART_TYPES = {"text", "input_text", "output_text"}
_TOOL_IMAGE_PART_TYPES = {"input_image", "image_url"}


def _image_url_string(part: dict[str, Any]) -> str | None:
    """Read a Responses or chat-completions image URL without copying bytes into logs."""
    url = part.get("image_url")
    if isinstance(url, str) and url.strip():
        return url.strip()
    if isinstance(url, dict):
        inner = url.get("url")
        if isinstance(inner, str) and inner.strip():
            return inner.strip()
    if str(part.get("type") or "") == "image_url":
        top = part.get("url")
        if isinstance(top, str) and top.strip():
            return top.strip()
    return None


def _image_caption(part: dict[str, Any]) -> str:
    for key in ("text", "alt", "caption", "description"):
        value = part.get(key)
        if isinstance(value, str) and value.strip() and not value.strip().startswith("data:"):
            return value.strip()[:500]
    return ""


def _lifted_image_part(part: dict[str, Any]) -> dict[str, Any] | None:
    """Responses input_image with a string URL. Missing detail becomes auto."""
    url = _image_url_string(part)
    if not url:
        return None
    lifted: dict[str, Any] = {"type": "input_image", "image_url": url}
    detail = part.get("detail")
    if isinstance(detail, str) and detail.strip():
        lifted["detail"] = detail
    else:
        lifted["detail"] = "auto"
    return lifted


def _kept_text_part(part: Any) -> dict[str, Any]:
    if isinstance(part, dict) and str(part.get("type") or "") in {"input_text", "output_text"}:
        return part
    text = ""
    if isinstance(part, str):
        text = part
    elif isinstance(part, dict):
        raw = part.get("text")
        if isinstance(raw, str):
            text = raw
    return {"type": "input_text", "text": text}


def _lift_tool_result_images(data: dict[str, Any]) -> None:
    """Move tool-result images onto the next user message.

    vLLM's Responses frontend accepts only text parts on function_call_output.
    Qwen4 still reads input_image on a user message, which is where Browse and
    cua screenshots have to land. The tool item keeps call_id so the call still
    pairs. A string output, or a list that is already text-only, is left alone.
    """
    items = data.get("input")
    if not isinstance(items, list):
        return
    rewritten: list[Any] = []
    changed = False
    # Parallel tool calls return consecutive function_call_output items. A user
    # turn between them would split the tool results, so lifted images wait
    # until the run of outputs ends and then go out as one user message.
    pending: list[dict[str, Any]] = []

    def flush_pending() -> None:
        if pending:
            rewritten.append({"type": "message", "role": "user", "content": list(pending)})
            pending.clear()

    for item in items:
        if not isinstance(item, dict) or str(item.get("type") or "") != "function_call_output":
            flush_pending()
            rewritten.append(item)
            continue
        output = item.get("output")
        if not isinstance(output, list):
            rewritten.append(item)
            continue
        text_parts: list[Any] = []
        images: list[dict[str, Any]] = []
        captions: list[str] = []
        removed = 0
        for part in output:
            if isinstance(part, dict) and str(part.get("type") or "") in _TOOL_IMAGE_PART_TYPES:
                removed += 1
                lifted = _lifted_image_part(part)
                if lifted is not None:
                    images.append(lifted)
                caption = _image_caption(part)
                if caption:
                    captions.append(caption)
                continue
            if isinstance(part, str) or (
                isinstance(part, dict) and str(part.get("type") or "") in _TOOL_TEXT_PART_TYPES
            ):
                text_parts.append(_kept_text_part(part))
                continue
            # Other part types (input_file and the like) stay in the tool output as before.
            text_parts.append(part)
        if removed == 0:
            rewritten.append(item)
            continue
        if text_parts:
            new_output: Any = text_parts
        else:
            new_output = f"[image moved to the following user message; {removed} image part(s)]"
        rewritten.append({**item, "output": new_output})
        changed = True
        if not images:
            continue
        call_id = item.get("call_id")
        call_label = call_id if isinstance(call_id, str) and call_id else "unknown"
        pending.append({"type": "input_text", "text": f"Tool image from call {call_label}."})
        pending.extend(images)
        for caption in captions:
            pending.append({"type": "input_text", "text": caption})
    flush_pending()
    if changed:
        data["input"] = rewritten


def _normalize_codex_input_items(data: dict[str, Any]) -> None:
    """Rewrite Codex-only Responses input variants so strict deserializers accept them."""
    items = data.get("input")
    if not isinstance(items, list):
        return
    rewritten: list[Any] = []
    changed = False
    for item in items:
        if not isinstance(item, dict):
            rewritten.append(item)
            continue
        itype = str(item.get("type") or "")
        if itype == "agent_message":
            rewritten.append(_agent_message_to_message(item))
            changed = True
        elif itype == "agent_reasoning":
            rewritten.append(_agent_reasoning_to_reasoning(item))
            changed = True
        else:
            # Also flatten plaintext encrypted_content inside ordinary messages when present.
            content = item.get("content")
            if itype == "message" and isinstance(content, list):
                flat = _flatten_agent_content_parts(content)
                # Only rewrite when encrypted_content parts were present / changed length or types.
                if any(
                    isinstance(p, dict) and str(p.get("type") or "") == "encrypted_content"
                    for p in content
                ):
                    item = {**item, "content": flat or [{"type": "input_text", "text": ""}]}
                    changed = True
            rewritten.append(item)
    if changed:
        data["input"] = rewritten


def _resolve_effort(raw_effort: Any, policy: dict[str, Any]) -> str:
    supported: set[str] = policy["supported"]
    aliases: dict[str, str] = policy["aliases"]
    default_effort: str = policy["default"]
    if raw_effort is None or str(raw_effort).strip() == "":
        return default_effort
    effort_str = str(raw_effort).strip().lower()
    effort = aliases.get(effort_str, effort_str)
    if effort not in supported:
        return default_effort
    return effort


def _client_template_kwargs(data: dict[str, Any]) -> dict[str, Any]:
    """Merge chat_template_kwargs sent at the top level or inside extra_body."""
    merged: dict[str, Any] = {}
    extra_body = data.get("extra_body")
    for source in (data.pop("chat_template_kwargs", None), (extra_body or {}).get("chat_template_kwargs")):
        if isinstance(source, dict):
            merged.update(source)
    return merged


def _requested_effort(data: dict[str, Any], template_kwargs: dict[str, Any]) -> Any:
    """Read a thinking request that does not use reasoning_effort (Anthropic or template form)."""
    thinking = data.get("thinking")
    if isinstance(thinking, dict) and thinking.get("type") == "disabled":
        data.pop("thinking")
        data.pop("output_config", None)
        return "none"
    if data.get("reasoning_effort"):
        return data["reasoning_effort"]
    output_config = data.get("output_config")
    if isinstance(output_config, dict) and output_config.get("effort"):
        return output_config["effort"]
    if template_kwargs.get("enable_thinking") is False:
        return "none"
    return template_kwargs.get("reasoning_effort")


def normalize_reasoning_payload(data: dict[str, Any], call_type: str | None = None) -> dict[str, Any]:
    """Normalize reasoning_effort, Responses reasoning.effort, and leading system messages."""
    model = str(data.get("model") or "").strip()
    model_key = model.split("/", 1)[-1] if "/" in model else model

    policy = _policy_for(model_key)
    if policy is None:
        return data

    if policy.get("normalize_codex_input_items") and isinstance(data.get("input"), list):
        _normalize_codex_input_items(data)

    if policy.get("lift_tool_result_images") and isinstance(data.get("input"), list):
        _lift_tool_result_images(data)

    if policy.get("coalesce_system", True):
        _coalesce_system_messages(data)

    if policy.get("responses_tool_types") and "input" in data:
        _drop_unsupported_tools(data, policy["responses_tool_types"])

    controls = bool(policy.get("thinking_controls"))
    template_kwargs = _client_template_kwargs(data) if controls else {}

    is_responses = call_type == "responses" or "input" in data or isinstance(data.get("reasoning"), dict)
    raw_effort = _requested_effort(data, template_kwargs) if controls else data.get("reasoning_effort")
    if is_responses and isinstance(data.get("reasoning"), dict):
        raw_effort = data["reasoning"].get("effort") or raw_effort

    effort = _resolve_effort(raw_effort, policy)

    if is_responses:
        reasoning_obj = data.get("reasoning")
        if not isinstance(reasoning_obj, dict):
            reasoning_obj = {}
            data["reasoning"] = reasoning_obj
        reasoning_obj["effort"] = effort
        if "messages" in data:
            data["reasoning_effort"] = effort
    else:
        data["reasoning_effort"] = effort

    if policy.get("vllm_chat_template") and "messages" in data:
        extra_body = data.get("extra_body")
        if not isinstance(extra_body, dict):
            extra_body = {}
            data["extra_body"] = extra_body
        if controls:
            # vLLM rejects enable_thinking=false together with an effort, so send one or the other.
            template_kwargs.pop("reasoning_effort", None)
            template_kwargs["enable_thinking"] = effort != "none"
            if effort != "none":
                template_kwargs["reasoning_effort"] = effort
            extra_body["chat_template_kwargs"] = template_kwargs
        elif "chat_template_kwargs" not in extra_body:
            extra_body["chat_template_kwargs"] = {
                "enable_thinking": True,
                "reasoning_effort": effort,
            }

    return data


# Item ids the OpenAI/Azure Responses API accepts; anything else is a 400 invalid_value on input[n].id.
_PORTABLE_ITEM_ID = re.compile(r"[A-Za-z0-9_-]+")
# Reasoning fields only the route that minted the item can resolve (LiteLLM keeps the same set when it
# strips undecryptable reasoning); the readable summary/content stays.
_ROUTE_ONLY_REASONING_KEYS = frozenset({"id", "encrypted_content", "status"})
# Upstream hosts that mint ids outside that set and expect them back unchanged.
_FOREIGN_ID_HOSTS = ("openrouter.ai",)


def _has_readable_text(value: Any) -> bool:
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, list):
        return any(isinstance(part, dict) and bool(part.get("text")) for part in value)
    return False


def _original_item_id(item_id: str) -> str:
    """LiteLLM's encrypted_content_affinity wraps ids as encitem_<base64>; judge the id it restores upstream."""
    try:
        from litellm.responses.utils import ResponsesAPIRequestUtils

        decoded = ResponsesAPIRequestUtils.decode_encrypted_item_id(item_id)
    except Exception:
        return item_id
    if isinstance(decoded, dict) and isinstance(decoded.get("item_id"), str):
        return decoded["item_id"]
    return item_id


def portable_input_items(items: list[Any]) -> tuple[list[Any], int]:
    """Return (items, changed): ids the upstream would reject are removed.

    A reasoning item with such an id keeps only its readable summary/content (dropped when it has
    none); any other item just loses its id, which Responses input items do not require. Items are
    copied, never mutated: the router's fallback hop reuses the original list for its own route.
    """
    kept: list[Any] = []
    changed = 0
    for item in items:
        item_id = item.get("id") if isinstance(item, dict) else None
        if not isinstance(item_id, str) or not item_id or _PORTABLE_ITEM_ID.fullmatch(_original_item_id(item_id)):
            kept.append(item)
            continue
        changed += 1
        if item.get("type") == "reasoning":
            readable = {k: v for k, v in item.items() if k not in _ROUTE_ONLY_REASONING_KEYS}
            if _has_readable_text(readable.get("summary")) or _has_readable_text(readable.get("content")):
                readable.setdefault("summary", [])
                kept.append(readable)
            continue
        kept.append({k: v for k, v in item.items() if k != "id"})
    return kept, changed


def native_gpt_reasoning_only(items: list[Any]) -> tuple[list[Any], int]:
    """Return (items, dropped): reasoning a native GPT route cannot take is dropped.

    Kept: reasoning with an id, encrypted_content and empty content (what OpenAI mints). Dropped: reasoning
    from other providers (raw content, no encrypted_content) and LiteLLM's id-less readable leftovers. When
    anything is dropped, the other items lose their ids too, so none points at a reasoning item that is gone.
    """
    kept: list[Any] = []
    dropped = 0
    for item in items:
        if isinstance(item, dict) and item.get("type") == "reasoning":
            own = isinstance(item.get("id"), str) and item.get("id") and item.get("encrypted_content") and not item.get("content")
            if not own:
                dropped += 1
                continue
        kept.append(item)
    if dropped:
        kept = [
            {k: v for k, v in item.items() if k != "id"}
            if isinstance(item, dict) and item.get("type") != "reasoning" and "id" in item
            else item
            for item in kept
        ]
    return kept, dropped


def _is_native_gpt(kwargs: dict[str, Any]) -> bool:
    """A GPT model served by OpenAI's own Responses API (direct, Azure or the ChatGPT plan)."""
    model = kwargs.get("model")
    if not isinstance(model, str):
        return False
    name = model.rsplit("/", 1)[-1].lower()
    return name.startswith("gpt-") or (len(name) > 1 and name[0] == "o" and name[1].isdigit())


def _keeps_foreign_ids(kwargs: dict[str, Any]) -> bool:
    model = kwargs.get("model")
    if isinstance(model, str) and model.startswith("openrouter/"):
        return True
    params = kwargs.get("litellm_params") if isinstance(kwargs.get("litellm_params"), dict) else {}
    for value in (kwargs.get("api_base"), kwargs.get("base_url"), params.get("api_base")):
        if isinstance(value, str) and any(host in value for host in _FOREIGN_ID_HOSTS):
            return True
    return False


def _route_metadata(kwargs: dict[str, Any]) -> dict[str, Any]:
    for key in ("litellm_metadata", "metadata"):
        value = kwargs.get(key)
        if isinstance(value, dict) and (value.get("model_group") or value.get("model_info")):
            return value
    return {}


def route_log_line(kwargs: dict[str, Any], total: int, changed: int, dropped: int = 0) -> str:
    """One line per Responses call: ties a Codex thread (prompt_cache_key) to the gateway call id."""
    meta = _route_metadata(kwargs)
    model_info = meta.get("model_info") if isinstance(meta.get("model_info"), dict) else {}
    return (
        f"agenthub-route call={kwargs.get('litellm_call_id')} group={meta.get('model_group')} "
        f"deployment={model_info.get('id')} thread={kwargs.get('prompt_cache_key')} "
        f"items={total} unportable_ids={changed} foreign_reasoning_dropped={dropped}"
    )


DRILL_HEADER = "x-agenthub-drill"
_DRILL_METADATA_KEY = "agenthub_drill"
_DEPLOYMENT_DRILLS = ("rate-limit", "rate-limit-first", "flat-down")
# Flat-rate plans, recognised by provider prefix or API host: OpenCode Go, Z.ai, ChatGPT plan, Qwen plan.
_FLAT_PLAN_PREFIXES = ("chatgpt/", "zai/")
_FLAT_PLAN_HOSTS = ("opencode.ai", "api.z.ai", "token-plan.maas.qwencloudapi.com")
# DeepSeek maps any effort but "none" to thinking enabled; this is what Codex sends on a direct pick.
_DEEPSEEK_THINKING = {"effort": "high"}
_MOCK_TESTING_PARAMS = (
    "mock_testing_fallbacks",
    "mock_testing_context_fallbacks",
    "mock_testing_content_policy_fallbacks",
    "mock_testing_rate_limit_error",
    "mock_timeout",
    "mock_delay",
)


class DrillRequestRejected(ValueError):
    """A request body asked for a synthetic failure; only the drill header may."""


def _request_header(data: dict[str, Any], name: str) -> str:
    sources = []
    proxy_request = data.get("proxy_server_request")
    if isinstance(proxy_request, dict):
        sources.append(proxy_request.get("headers"))
    sources.append(data.get("headers"))
    for headers in sources:
        if isinstance(headers, dict):
            for key, value in headers.items():
                if str(key).lower() == name:
                    return str(value).strip().lower()
    return ""


def _proxy_metadata(data: dict[str, Any]) -> dict[str, Any]:
    """The LiteLLM metadata dict of a proxied request (litellm_metadata on /v1/responses), never the
    OpenAI `metadata` field of a route that has litellm_metadata."""
    for key in ("litellm_metadata", "metadata"):
        if isinstance(data.get(key), dict):
            return data[key]
    data["litellm_metadata"] = {}
    return data["litellm_metadata"]


def apply_drill(data: dict[str, Any]) -> dict[str, Any]:
    """Arm the drill the header asks for; refuse LiteLLM's mock flags when a body sets them.

    The proxy only honours mock_testing_* with general_settings.dangerously_allow_mock_testing_request_params,
    which would let any body ask for one; this keeps the header the only way in. `unavailable` uses
    mock_testing_fallbacks (the router drops it before the fallback hop). `rate-limit` is raised by the
    deployment hook for the requested model only: LiteLLM keeps mock_testing_rate_limit_error on fallback
    hops too, which fails them as well.
    """
    present = [name for name in _MOCK_TESTING_PARAMS if name in data]
    if present:
        raise DrillRequestRejected(
            f"{', '.join(present)} cannot be set in a request body; send the {DRILL_HEADER} header instead"
        )
    kind = _request_header(data, DRILL_HEADER)
    if kind == "unavailable":
        data["mock_testing_fallbacks"] = True
    elif kind in _DEPLOYMENT_DRILLS:
        _proxy_metadata(data)[_DRILL_METADATA_KEY] = {"kind": kind, "model": data.get("model")}
    return data


def _drill_for(kwargs: dict[str, Any]) -> dict[str, Any]:
    for key in ("litellm_metadata", "metadata"):
        value = kwargs.get(key)
        if isinstance(value, dict) and isinstance(value.get(_DRILL_METADATA_KEY), dict):
            return value[_DRILL_METADATA_KEY]
    return {}


def _deployment_order(meta: dict[str, Any]) -> int | None:
    model_info = meta.get("model_info") if isinstance(meta.get("model_info"), dict) else {}
    order = model_info.get("order")
    return order if isinstance(order, int) and not isinstance(order, bool) else None


def is_flat_plan_deployment(kwargs: dict[str, Any]) -> bool:
    """True for a deployment on a flat-rate plan: no per-call cost inside the plan's limits."""
    model = kwargs.get("model")
    if isinstance(model, str) and model.startswith(_FLAT_PLAN_PREFIXES):
        return True
    params = kwargs.get("litellm_params") if isinstance(kwargs.get("litellm_params"), dict) else {}
    for value in (kwargs.get("api_base"), kwargs.get("base_url"), params.get("api_base")):
        if isinstance(value, str) and any(host in value for host in _FLAT_PLAN_HOSTS):
            return True
    return False


def raise_if_drilled(kwargs: dict[str, Any]) -> None:
    """Fail a drilled deployment with a 429, as an upstream rate limit would (see 7 above)."""
    drill = _drill_for(kwargs)
    kind = drill.get("kind")
    meta = _route_metadata(kwargs)
    group = meta.get("model_group")
    if kind not in _DEPLOYMENT_DRILLS or not group:
        return
    requested = group == drill.get("model")
    if kind == "rate-limit-first":
        hit = requested and _deployment_order(meta) in (None, 1)
    elif kind == "flat-down":
        hit = requested or is_flat_plan_deployment(kwargs)
    else:
        hit = requested
    if not hit:
        return
    message = f"agenthub drill: forced 429 for model group {group}"
    model_info = meta.get("model_info") if isinstance(meta.get("model_info"), dict) else {}
    print(f"agenthub-drill call={kwargs.get('litellm_call_id')} kind={kind} group={group} "
          f"deployment={model_info.get('id')} thread={kwargs.get('prompt_cache_key')} forced=429", flush=True)
    try:
        import litellm

        raise litellm.RateLimitError(message=message, llm_provider="agenthub-drill", model=str(group))
    except ImportError:  # pragma: no cover - the proxy always has litellm
        raise RuntimeError(message) from None


def ensure_deepseek_thinking(kwargs: dict[str, Any]) -> bool:
    """Give a DeepSeek-direct call with no reasoning setting the one a direct pick sends (see 6 above)."""
    model = kwargs.get("model")
    if not (isinstance(model, str) and model.startswith("deepseek/")):
        return False
    if kwargs.get("reasoning") or kwargs.get("reasoning_effort") is not None or kwargs.get("thinking"):
        return False
    kwargs["reasoning"] = dict(_DEEPSEEK_THINKING)
    return True


class ReasoningNormalizer(CustomLogger):
    """Pre-call hook that applies REASONING_POLICY and system coalescing to incoming requests,
    plus a per-deployment hook that makes replayed Responses items acceptable to the routed upstream."""

    async def async_pre_call_hook(
        self,
        user_api_key_dict: Any,
        cache: Any,
        data: dict[str, Any],
        call_type: Literal[
            "completion",
            "text_completion",
            "embeddings",
            "image_generation",
            "moderation",
            "audio_transcription",
            "pass_through_endpoint",
            "rerank",
            "responses",
        ],
    ) -> dict[str, Any]:
        try:
            apply_drill(data)
        except DrillRequestRejected as error:
            try:
                from fastapi import HTTPException
            except Exception:  # pragma: no cover - fastapi ships with the proxy
                raise
            raise HTTPException(status_code=400, detail=str(error)) from error
        return normalize_reasoning_payload(data, call_type=call_type)

    async def async_pre_call_deployment_hook(self, kwargs: dict[str, Any], call_type: Any) -> dict[str, Any] | None:
        items = kwargs.get("input")
        if not isinstance(items, list):
            return None
        raise_if_drilled(kwargs)
        thinking = ensure_deepseek_thinking(kwargs)
        changed = dropped = 0
        if not _keeps_foreign_ids(kwargs):
            portable, changed = portable_input_items(items)
            if _is_native_gpt(kwargs):
                portable, dropped = native_gpt_reasoning_only(portable)
            if changed or dropped:
                kwargs["input"] = portable
        print(route_log_line(kwargs, len(items), changed, dropped) + f" deepseek_thinking_set={int(thinking)}", flush=True)
        return kwargs if changed or dropped or thinking else None


proxy_handler_instance = ReasoningNormalizer()
