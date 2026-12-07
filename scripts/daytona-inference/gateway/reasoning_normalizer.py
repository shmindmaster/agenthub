"""LiteLLM CustomLogger hook for per-alias reasoning and system-message normalization.

1. Normalizes omitted or unsupported reasoning_effort / reasoning.effort values
   (mapping 'high' -> 'medium' for Qwen/Flash-Next backends that accept
   low/medium/xhigh) without silently switching checkpoints, falling back to
   paid providers, or overriding valid explicit reasoning requests such as 'xhigh'.
2. For aliases that need it, coalesces mid-conversation system/developer messages into a
   single leading system instruction so llama.cpp Qwen Jinja templates never
   fail with 'System message must be at the beginning' on Codex /v1/responses.
"""

from __future__ import annotations

from typing import Any, Literal

try:
    from litellm.integrations.custom_logger import CustomLogger
except Exception:  # pragma: no cover - allows standalone unit testing without litellm installed
    class CustomLogger:  # type: ignore[no-redef]
        pass


REASONING_POLICY: dict[str, dict[str, Any]] = {
    # Qwen4 (CORE-240): the template accepts low/high/xhigh and rejects medium/max; the vLLM API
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
    },
    "qwen3.8-27b-unc-q8": {
        "default": "medium",
        "supported": {"low", "medium", "xhigh"},
        "aliases": {"high": "medium"},
        "vllm_chat_template": True,
    },
    "inkling2-min-26b-unc-q8-128k": {
        "default": "medium",
        "supported": {"low", "medium", "xhigh"},
        "aliases": {"high": "medium"},
        "vllm_chat_template": False,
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
