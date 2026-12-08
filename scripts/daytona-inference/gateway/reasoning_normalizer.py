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
4. For qwen4-35b-uncensored only, lifts `input_image` / `image_url` parts out of
   `function_call_output` onto the following user message. vLLM accepts images on
   user messages and rejects them inside tool outputs. Other aliases are unchanged.
   No paid-provider fallback is added.
"""

from __future__ import annotations

from typing import Any, Literal

try:
    from litellm.integrations.custom_logger import CustomLogger
except Exception:  # pragma: no cover - allows standalone unit testing without litellm installed
    class CustomLogger:  # type: ignore[no-redef]
        pass


# Fernet tokens from OpenAI-hosted inter-agent encryption start with this prefix.
_FERNET_PREFIX = "gAAAAA"

REASONING_POLICY: dict[str, dict[str, Any]] = {
    # Qwen4: the template accepts low/high/xhigh and rejects medium/max; the vLLM API
    # value "none" turns thinking off. vLLM renders mid-conversation system/developer messages in
    # place, so they are not coalesced (moving them to the top would break the prefix cache).
    "qwen4-35b-uncensored": {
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
    "qwen3.8-27b-unc-q8": {
        "default": "medium",
        "supported": {"low", "medium", "xhigh"},
        "aliases": {"high": "medium"},
        "vllm_chat_template": True,
        "normalize_codex_input_items": True,
    },
    "inkling2-min-26b-unc-q8-128k": {
        "default": "medium",
        "supported": {"low", "medium", "xhigh"},
        "aliases": {"high": "medium"},
        "vllm_chat_template": False,
        "normalize_codex_input_items": True,
    },
}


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

    policy = REASONING_POLICY.get(model_key)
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


class ReasoningNormalizer(CustomLogger):
    """Pre-call hook that applies REASONING_POLICY and system coalescing to incoming requests."""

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
        return normalize_reasoning_payload(data, call_type=call_type)


proxy_handler_instance = ReasoningNormalizer()
