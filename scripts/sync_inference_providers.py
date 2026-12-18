"""Additive-only AgentHub Daytona inference provider rollout and drift detector.

Reads registry/inference-providers.json and translates the canonical
agenthub-daytona provider + model aliases into each supported coding agent's
native format without changing existing defaults, subscriptions, or agent
assignments. Never prints secret values.

The public registry holds placeholders. A private overlay's
privacy/inference-providers.json replaces provider, models and legacyProviderIds;
while the base URL is still a .invalid placeholder, nothing is written to any host.
A host that takes one model (Cline) gets provider.defaultModel when the catalog names
it, else the first model; catalog order alone never picks it once defaultModel is set.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tomllib
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

sys.path.append(str(Path(__file__).resolve().parent / "lib"))
from agenthub_overlay import overlay_file  # noqa: E402

OVERLAY_KEYS = ("provider", "models", "legacyProviderIds", "hostOverrides")
MANAGED_BEGIN = "# BEGIN agenthub-daytona managed block"
MANAGED_END = "# END agenthub-daytona managed block"

FUNDING_CLASSES = (
    "interactive subscription",
    "coding/token plan",
    "API grant",
    "prepaid wallet",
    "cash PAYG",
    "infra",
)
DISALLOWED_AUTO_FALLBACK_CLASSES = frozenset({"cash PAYG", "prepaid wallet"})
ENV_PRECEDENCE_ORDER = ("profile", "process", "user", "service")
ESTABLISHED_GO_ENV_NAMES = (
    "OPENCODE_API_KEY",
    "OPENCODE_GO_API_KEY",
    "OPENCODE_GO_BASE_URL",
    "OPENCODE_GO_OPENAI_BASE_URL",
    "OPENCODE_GO_MODELS_URL",
)
DATA_POLICY_SETTINGS = ("training", "retention", "abuse_review", "opt_in")


def resolve_funding_class(spec: dict[str, Any]) -> str:
    """Return the explicit funding class for the configured provider (default: infra)."""
    raw = str((spec.get("provider") or {}).get("fundingClass") or "infra").strip()
    if raw not in FUNDING_CLASSES:
        raise ValueError(f"Unsupported fundingClass {raw!r}; expected one of {FUNDING_CLASSES}")
    return raw


def resolve_scoped_env(
    name: str,
    *,
    profile_env: dict[str, str] | None = None,
    process_env: dict[str, str] | None = None,
    user_env: dict[str, str] | None = None,
    service_env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Inspect presence and effective precedence across scopes without ever exposing values."""
    scope_maps = {
        "profile": profile_env or {},
        "process": process_env if process_env is not None else os.environ,
        "user": user_env or {},
        "service": service_env or {},
    }
    scopes: dict[str, str] = {}
    effective_scope: str | None = None
    for scope in ENV_PRECEDENCE_ORDER:
        mapping = scope_maps[scope]
        if scope == "service" and service_env is None:
            scopes[scope] = "unknown"
            continue
        if scope == "user" and user_env is None:
            scopes[scope] = "unknown"
            continue
        if scope == "profile" and profile_env is None:
            scopes[scope] = "absent"
            continue
        val = mapping.get(name)
        is_present = isinstance(val, str) and bool(val.strip())
        scopes[scope] = "present" if is_present else "absent"
        if is_present and effective_scope is None:
            effective_scope = scope
    return {
        "name": name,
        "present": effective_scope is not None,
        "effectiveScope": effective_scope,
        "scopes": scopes,
        "redacted": True,
    }


def audit_env_inventory(
    names: tuple[str, ...] = ESTABLISHED_GO_ENV_NAMES,
    *,
    profile_env: dict[str, str] | None = None,
    process_env: dict[str, str] | None = None,
    user_env: dict[str, str] | None = None,
    service_env: dict[str, str] | None = None,
) -> list[dict[str, Any]]:
    """Enumerate env variable presence/precedence across scopes with zero secret values."""
    return [
        resolve_scoped_env(
            name,
            profile_env=profile_env,
            process_env=process_env,
            user_env=user_env,
            service_env=service_env,
        )
        for name in names
    ]


def evaluate_env_refresh(
    before_process_binding: str | None,
    after_user_binding: str | None,
    *,
    process_restarted: bool = False,
) -> dict[str, Any]:
    """Changing a user variable does not certify a running process as refreshed until restart."""
    user_changed = before_process_binding != after_user_binding
    refreshed = bool(process_restarted) if user_changed else True
    return {
        "userVariableChanged": user_changed,
        "processRestarted": bool(process_restarted),
        "processRefreshed": refreshed,
        "requiresExplicitRestart": user_changed and not process_restarted,
    }


def evaluate_route_fallback(
    *,
    event: str,
    funding_class: str,
    entitlement_known: bool = True,
    allow_payg_fallback: bool = False,
    allow_extra_usage: bool = False,
    shared_quota_remaining: int | None = None,
    quota_label_is_estimate: bool = False,
    data_class: str = "ordinary_private",
    data_policy: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Enforce CORE-7 funding, shared-quota, data-policy, and no-PAYG-fallback guards."""
    if funding_class not in FUNDING_CLASSES:
        return {
            "action": "block",
            "reason": "invalid_funding_class",
            "fallbackAllowed": False,
            "extraUsageActivated": False,
            "paygFallback": False,
        }

    if data_policy is not None:
        training_enabled = bool(data_policy.get("training", False))
        allowed_classes = set(data_policy.get("allowedDataClasses") or [])
        if data_class == "ordinary_private" and training_enabled:
            return {
                "action": "block",
                "reason": "training_enabled_for_ordinary_private",
                "fallbackAllowed": False,
                "extraUsageActivated": False,
                "paygFallback": False,
                "settingsMutated": False,
            }
        if allowed_classes and data_class not in allowed_classes:
            return {
                "action": "block",
                "reason": "unsupported_data_class",
                "fallbackAllowed": False,
                "extraUsageActivated": False,
                "paygFallback": False,
                "settingsMutated": False,
            }

    if not entitlement_known:
        return {
            "action": "block",
            "reason": "unknown_entitlement",
            "fallbackAllowed": False,
            "extraUsageActivated": False,
            "paygFallback": False,
        }

    if quota_label_is_estimate and shared_quota_remaining is None:
        return {
            "action": "block",
            "reason": "estimate_not_entitlement",
            "fallbackAllowed": False,
            "extraUsageActivated": False,
            "paygFallback": False,
        }

    if shared_quota_remaining is not None and shared_quota_remaining <= 0:
        return {
            "action": "block",
            "reason": "shared_quota_exhausted",
            "fallbackAllowed": False,
            "extraUsageActivated": False,
            "paygFallback": False,
        }

    if event in ("429", "503", "outage", "stale_ledger"):
        return {
            "action": "block",
            "reason": f"stop_and_report_{event}",
            "fallbackAllowed": False,
            "extraUsageActivated": False,
            "paygFallback": False,
            "requestedPaygIgnored": bool(allow_payg_fallback or allow_extra_usage),
        }

    return {
        "action": "allow",
        "reason": "authorized_route",
        "fundingClass": funding_class,
        "fallbackAllowed": False,
        "extraUsageActivated": False,
        "paygFallback": False,
    }


def load_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def load_spec(repo_root: Path) -> dict[str, Any]:
    spec = load_json(repo_root / "registry" / "inference-providers.json")
    private = overlay_file(repo_root, "inference-providers.json")
    if private:
        extra = load_json(private)
        spec.update({k: extra[k] for k in OVERLAY_KEYS if k in extra})
    return spec


def default_model_id(spec: dict[str, Any]) -> str:
    """provider.defaultModel when the catalog names one (it must be a model id), else the first model."""
    ids = [m["id"] for m in spec["models"]]
    want = spec["provider"].get("defaultModel")
    if want is None:
        return ids[0]
    if want not in ids:
        raise RuntimeError(f"provider.defaultModel {want!r} is not an id in models")
    return want


def is_placeholder_spec(spec: dict[str, Any]) -> bool:
    return (urlsplit(spec["provider"]["baseUrl"]).hostname or "").endswith(".invalid")


def legacy_provider_ids(spec: dict[str, Any]) -> set[str]:
    """Provider ids earlier rollouts wrote, which a sync removes."""
    return {"daytona-fast", "daytona-flagship", "daytona-specialist", *spec.get("legacyProviderIds", [])}


def host_scope(spec: dict[str, Any], host: str) -> tuple[dict[str, Any], list[dict[str, Any]], set[str]]:
    """The provider, models and ids to prune for one host, after the overlay's hostOverrides.<host>.

    An override may rename the provider entry (providerId, displayName) and list which catalog
    models the host shows, in order. Without one the host gets the shared provider and every model.
    A renamed entry also prunes the shared provider id, so the host never shows two gateway entries.
    """
    override = (spec.get("hostOverrides") or {}).get(host) or {}
    prov = dict(spec["provider"])
    if override.get("providerId"):
        prov["id"] = override["providerId"]
    if override.get("displayName"):
        prov["displayName"] = override["displayName"]
    models = spec["models"]
    if "models" in override:
        by_id = {m["id"]: m for m in models}
        unknown = [mid for mid in override["models"] if mid not in by_id]
        if unknown:
            raise RuntimeError(f"hostOverrides.{host}.models names models not in the catalog: {unknown}")
        if not override["models"]:
            raise RuntimeError(f"hostOverrides.{host}.models must list at least one model")
        models = [by_id[mid] for mid in override["models"]]
    prune = legacy_provider_ids(spec)
    if prov["id"] != spec["provider"]["id"]:
        prune.add(spec["provider"]["id"])
    return prov, models, prune


def utc_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def read_user_scope_env(name: str) -> str:
    """The Windows user-scope value of an environment variable, or "" (also off Windows)."""
    if sys.platform != "win32":
        return ""
    import winreg

    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, "Environment") as handle:
            return str(winreg.QueryValueEx(handle, name)[0]).strip()
    except OSError:
        return ""


def read_key(name: str) -> str:
    """A provider key: the user-scope variable first (a running process can hold a stale one)."""
    return read_user_scope_env(name) or os.environ.get(name, "").strip()


# Which variable holds the key for an endpoint, for hosts that can only store the value.
# A host matches exactly or as a subdomain, so a lookalike domain never receives a key.
ENDPOINT_KEY_ENV = (
    ("api.anthropic.com", "", "ANTHROPIC_API_KEY"),
    ("api.openai.com", "", "OPENAI_API_KEY"),
    ("openrouter.ai", "", "OPENROUTER_API_KEY"),
    ("opencode.ai", "/inference/go/", "OPENCODE_GO_API_KEY"),
    ("token-plan.maas.qwencloudapi.com", "", "QWEN_TOKEN_PLAN_API_KEY"),
    ("api.cline.bot", "", "CLINE_API_KEY"),
    ("api.z.ai", "/api/coding/", "ZAI_CODING_PLAN_API_KEY"),
    ("xiaomimimo.com", "", "MIMO_API_KEY"),
)
# ZCode's built-in provider templates store no base URL.
TEMPLATE_KEY_ENV = {
    "anthropic": "ANTHROPIC_API_KEY",
    "openai": "OPENAI_API_KEY",
    "openrouter": "OPENROUTER_API_KEY",
}


def key_env_for(base_url: str | None, template: str | None = None, own: tuple[str, str] | None = None) -> str | None:
    """The variable for an endpoint. `own` is the catalog provider's (base URL, variable)."""
    if base_url and own and base_url.rstrip("/") == own[0].rstrip("/"):
        return own[1]
    if not base_url:
        return TEMPLATE_KEY_ENV.get(template or "")
    parts = urlsplit(base_url)
    host = (parts.hostname or "").lower()
    if parts.scheme != "https":
        return None
    if host.startswith("bedrock-runtime.") and host.endswith(".amazonaws.com"):
        return "AWS_BEARER_TOKEN_BEDROCK"
    for domain, prefix, name in ENDPOINT_KEY_ENV:
        if (host == domain or host.endswith(f".{domain}")) and (parts.path + "/").startswith(prefix or "/"):
            return name
    return None


def own_endpoint(spec: dict[str, Any]) -> tuple[str, str]:
    return spec["provider"]["baseUrl"], spec["provider"]["credentialEnv"]


KeyEntry = tuple[str, str | None, str | None, dict[str, Any]]


def zcode_key_entries(rules: list[Any]) -> list[KeyEntry]:
    return [
        (str(r.get("providerId")), (r["config"].get("api") or {}).get("baseUrl"), r.get("templateId"), r["config"]["access"])
        for r in rules
        if isinstance(r, dict) and ((r.get("config") or {}).get("access") or {}).get("type") == "api-key"
    ]


def copilot_key_entries(providers: list[Any]) -> list[KeyEntry]:
    return [(str(p.get("name")), p.get("baseUrl"), None, p) for p in providers if isinstance(p, dict)]


def cline_key_entries(providers: dict[str, Any]) -> list[KeyEntry]:
    return [
        (name, v["settings"].get("baseUrl"), None, v["settings"])
        for name, v in providers.items()
        if isinstance(v, dict) and isinstance(v.get("settings"), dict)
    ]


def refresh_stored_keys(entries: list[KeyEntry], own: tuple[str, str] | None = None) -> tuple[list[str], list[str]]:
    """Set each entry's apiKey from its variable.

    Takes (provider id, base URL, template, dict holding apiKey). Returns the ids that
    changed and the ids left alone because no variable is known or set. Never prints values.
    """
    changed: list[str] = []
    unmapped: list[str] = []
    for provider_id, base_url, template, holder in entries:
        if not holder.get("apiKey"):
            continue
        name = key_env_for(base_url, template, own)
        value = read_key(name) if name else ""
        if not value:
            unmapped.append(provider_id)
        elif holder["apiKey"] != value:
            holder["apiKey"] = value
            changed.append(provider_id)
    return changed, unmapped


def set_owner_only_acl(path: Path) -> None:
    if os.name == "nt":
        user = os.environ.get("USERNAME", "")
        if user:
            subprocess.run(
                ["icacls", str(path), "/inheritance:r", "/grant:r", f"{user}:(R,W)"],
                check=False,
                capture_output=True,
                text=True,
            )
    else:
        os.chmod(path, 0o600)


def strip_jsonc_comments(text: str) -> str:
    # Remove // line comments outside string literals.
    out = []
    in_str = False
    esc = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if in_str:
            out.append(ch)
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            i += 1
        else:
            if ch == '"':
                in_str = True
                out.append(ch)
                i += 1
            elif ch == "/" and i + 1 < n and text[i + 1] == "/":
                while i < n and text[i] != "\n":
                    i += 1
            else:
                out.append(ch)
                i += 1
    return "".join(out)


def upsert_toml_managed_block(existing_text: str, block_body: str) -> str:
    block = f"{MANAGED_BEGIN}\n{block_body.strip()}\n{MANAGED_END}\n"
    pattern = re.compile(
        re.escape(MANAGED_BEGIN) + r".*?" + re.escape(MANAGED_END) + r"\r?\n?",
        re.DOTALL,
    )
    if pattern.search(existing_text):
        return pattern.sub(block, existing_text, count=1)
    sep = "" if existing_text.endswith("\n") or not existing_text else "\n"
    return existing_text + sep + "\n" + block


def extract_toml_managed_block(existing_text: str) -> str:
    pattern = re.compile(
        re.escape(MANAGED_BEGIN) + r"\r?\n(.*?)\r?\n" + re.escape(MANAGED_END),
        re.DOTALL,
    )
    m = pattern.search(existing_text)
    return m.group(1).strip() if m else ""


def model_by_id(spec: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {m["id"]: m for m in spec["models"]}


def build_opencode_provider(spec: dict[str, Any]) -> dict[str, Any]:
    prov = spec["provider"]
    models: dict[str, Any] = {}
    for m in spec["models"]:
        default_effort = m["reasoning"]["default"]
        models[m["id"]] = {
            "modelID": m["id"],
            "name": m["displayName"],
            "family": m["family"],
            "package": "@opencode/ai/providers/openai-compatible",
            "compatibility": {"reasoningField": "reasoning_content", "maxTokensField": "max_tokens"},
            "capabilities": {
                "tools": m["toolCalling"],
                "temperature": True,
                "input": m["modalities"]["input"],
                "output": m["modalities"]["output"],
                "reasoning": {
                    "supported": True,
                    "toggle": True,
                    "effort": m["reasoning"]["supportedEfforts"],
                },
            },
            "limit": {
                "context": m["contextWindow"],
                "input": m["maxInputTokens"],
                "output": m["maxOutputTokens"],
            },
            "disabled": bool((m.get("serving") or {}).get("deferred", False)),
            "body": {"reasoning_effort": default_effort},
            "variants": [
                {"id": effort, "body": {"reasoning_effort": effort}}
                for effort in m["reasoning"]["supportedEfforts"]
            ],
        }
    return {
        "name": prov["displayName"],
        "package": "@opencode/ai/providers/openai-compatible",
        "env": [prov["credentialEnv"]],
        "settings": {
            "apiKey": f"{{env:{prov['credentialEnv']}}}",
            "baseURL": prov["baseUrl"],
            "headerTimeout": spec["hosts"]["opencode"]["headerTimeoutMs"],
        },
        "models": models,
    }


def sync_opencode(spec: dict[str, Any], user_home: Path, _roaming: Path, _repo: Path, apply: bool, _key: str) -> dict[str, Any]:
    path = user_home / ".config" / "opencode" / "opencode.json"
    if not path.is_file():
        return {"host": "opencode", "status": "absent", "path": str(path)}
    data = load_json(path)
    providers = data.setdefault("providers", {})
    legacy_ids = legacy_provider_ids(spec)
    has_legacy = any(k in providers for k in legacy_ids)
    want = build_opencode_provider(spec)
    have = providers.get(spec["provider"]["id"])
    if have == want and not has_legacy:
        return {"host": "opencode", "status": "current", "path": str(path)}
    state = "missing" if have is None else "drift"
    if not apply:
        return {"host": "opencode", "status": state, "path": str(path)}
    orig_model = data.get("model")
    orig_small = data.get("small_model")
    orig_agents = json.dumps(data.get("agents"), sort_keys=True)
    for legacy_id in legacy_ids:
        providers.pop(legacy_id, None)
    providers[spec["provider"]["id"]] = want
    if data.get("model") != orig_model or data.get("small_model") != orig_small or json.dumps(data.get("agents"), sort_keys=True) != orig_agents:
        raise RuntimeError("opencode invariant violation: defaults or agents changed")
    write_json(path, data)
    check = load_json(path)
    assert check.get("model") == orig_model and check.get("small_model") == orig_small
    return {"host": "opencode", "status": "applied", "previous": state, "path": str(path)}


def build_codex_block(spec: dict[str, Any]) -> str:
    prov = spec["provider"]
    lines = [
        f'[model_providers.{prov["id"]}]',
        f'name = "{prov["displayName"]}"',
        f'base_url = "{prov["baseUrl"]}"',
        f'env_key = "{prov["credentialEnv"]}"',
        'wire_api = "responses"',
        "requires_openai_auth = false",
        "supports_websockets = false",
    ]
    return "\n".join(lines).strip()


def build_codex_profile_files(spec: dict[str, Any]) -> dict[str, str]:
    prov = spec["provider"]
    out: dict[str, str] = {}
    for m in spec["models"]:
        short = m["id"].replace("agent-", "daytona-")
        out[f"{short}.config.toml"] = (
            f'model_provider = "{prov["id"]}"\n'
            f'model = "{m["id"]}"\n'
            f'model_reasoning_effort = "{m["reasoning"]["default"]}"\n'
            f'model_context_window = {m["contextWindow"]}\n'
            f'model_auto_compact_token_limit = {m["maxInputTokens"] - m["maxOutputTokens"]}\n'
            '\n[features]\n'
            'apps = false\n'
        )
    return out


def sync_codex(spec: dict[str, Any], user_home: Path, _roaming: Path, _repo: Path, apply: bool, _key: str) -> dict[str, Any]:
    codex_dir = user_home / ".codex"
    path = codex_dir / "config.toml"
    if not path.is_file():
        return {"host": "codex", "status": "absent", "path": str(path)}
    orig_text = path.read_text(encoding="utf-8")
    orig_parsed = tomllib.loads(orig_text)
    want_block = build_codex_block(spec)
    have_block = extract_toml_managed_block(orig_text)
    want_profiles = build_codex_profile_files(spec)

    profile_drifts = []
    for fname, body in want_profiles.items():
        pfile = codex_dir / fname
        if not pfile.is_file() or pfile.read_text(encoding="utf-8") != body:
            profile_drifts.append(fname)

    if have_block == want_block and not profile_drifts:
        return {"host": "codex", "status": "current", "path": str(path)}
    state = "missing" if not have_block else "drift"
    if not apply:
        return {"host": "codex", "status": state, "path": str(path), "profileDiffs": profile_drifts}
    new_text = upsert_toml_managed_block(orig_text, want_block)
    new_parsed = tomllib.loads(new_text)
    for k in ("forced_login_method", "model", "review_model", "model_reasoning_effort"):
        if new_parsed.get(k) != orig_parsed.get(k):
            raise RuntimeError(f"codex invariant violation: root key {k} changed")
    path.write_text(new_text, encoding="utf-8")
    tomllib.loads(path.read_text(encoding="utf-8"))
    for fname, body in want_profiles.items():
        pfile = codex_dir / fname
        pfile.write_text(body, encoding="utf-8")
        tomllib.loads(pfile.read_text(encoding="utf-8"))
    return {"host": "codex", "status": "applied", "previous": state, "path": str(path)}


def build_factory_entries(spec: dict[str, Any], repo: Path) -> list[dict[str, Any]]:
    prov = spec["provider"]
    out = []
    for m in spec["models"]:
        short = m["id"].replace("agent-", "daytona-")
        entry = {
            "model": short,
            "displayName": m["displayName"],
            "baseUrl": prov["baseUrl"],
            "apiKey": f"${{{prov['credentialEnv']}}}",
            "provider": "generic-chat-completion-api",
            "maxOutputTokens": m["maxOutputTokens"],
            "maxContextLimit": m["contextWindow"],
            # Droid turns image input off for generic-chat-completion-api models unless told otherwise.
            "noImageSupport": "image" not in m.get("modalities", {}).get("input", []),
            "extraArgs": {"model": m["id"]},
        }
        reasoning = m.get("reasoning") or {}
        if reasoning.get("supported"):
            # Setting an effort is also what makes Droid offer the effort selector for an unknown model.
            entry["reasoningEffort"] = reasoning["default"]
        out.append(entry)
    return out


def sync_factory(spec: dict[str, Any], user_home: Path, _roaming: Path, repo: Path, apply: bool, _key: str) -> dict[str, Any]:
    path = user_home / ".factory" / "settings.json"
    if not path.is_file():
        return {"host": "factory", "status": "absent", "path": str(path)}
    data = load_json(path)
    want_entries = build_factory_entries(spec, repo)
    want_by_id = {e["model"]: e for e in want_entries}
    existing = list(data.get("customModels") or [])
    existing_by_id = {e.get("model"): e for e in existing if isinstance(e, dict)}
    diffs = [mid for mid, entry in want_by_id.items() if existing_by_id.get(mid) != entry]
    orig_model = data.get("model")
    orig_session_model = (data.get("sessionDefaultSettings") or {}).get("model")
    # Factory names a custom default as "custom:<model>"; never prune an entry a default still points at.
    defaults = {str(d).removeprefix("custom:") for d in (orig_model, orig_session_model) if d}
    stale = [e for e in existing if isinstance(e, dict) and e.get("baseUrl") == spec["provider"]["baseUrl"] and e.get("model") not in want_by_id and e.get("model") not in defaults]
    if stale:
        diffs.extend(str(e.get("model")) for e in stale)
    if not diffs:
        return {"host": "factory", "status": "current", "path": str(path)}
    state = "missing" if all(mid not in existing_by_id for mid in want_by_id) else "drift"
    if not apply:
        return {"host": "factory", "status": state, "path": str(path), "diffModels": diffs}
    merged = [e for e in existing if not (isinstance(e, dict) and (e.get("model") in want_by_id or e in stale))]
    merged.extend(want_entries)
    data["customModels"] = merged
    if data.get("model") != orig_model or (data.get("sessionDefaultSettings") or {}).get("model") != orig_session_model:
        raise RuntimeError("factory invariant violation: default model changed")
    write_json(path, data)
    load_json(path)
    return {"host": "factory", "status": "applied", "previous": state, "path": str(path)}


def build_grok_block(spec: dict[str, Any]) -> str:
    prov = spec["provider"]
    sections = []
    for m in spec["models"]:
        key = f"{prov['id']}-{m['id'].replace('agent-', '')}"
        vision = "true" if "image" in m["modalities"]["input"] else "false"
        default_eff = m["reasoning"]["default"]
        eff_items = []
        for eff in m["reasoning"]["supportedEfforts"]:
            lbl = eff.capitalize()
            dflt = ", default = true" if eff == default_eff else ""
            eff_items.append(f'  {{ id = "{eff}", value = "{eff}", label = "{lbl}"{dflt} }},')
        sections.append(
            "\n".join(
                [
                    f"[model.{key}]",
                    f'model = "{m["id"]}"',
                    f'name = "{m["displayName"]}"',
                    f'description = "Permanent AgentHub Daytona gateway ({prov["baseUrl"]})"',
                    f'base_url = "{prov["baseUrl"]}"',
                    f'env_key = "{prov["credentialEnv"]}"',
                    'api_backend = "chat_completions"',
                    f'context_window = {m["contextWindow"]}',
                    f'max_completion_tokens = {m["maxOutputTokens"]}',
                    f"vision = {vision}",
                    "supports_backend_search = false",
                    f'reasoning_effort = "{default_eff}"',
                    "reasoning_efforts = [",
                    *eff_items,
                    "]",
                ]
            )
        )
    return "\n\n".join(sections)


LEGACY_VSCODE_GROUP_NAMES = {"Daytona H200"}


def strip_legacy_toml_sections(text: str, section_headers: set[str]) -> tuple[str, list[str]]:
    removed: list[str] = []
    out_lines: list[str] = []
    skipping = False
    for line in text.splitlines(keepends=True):
        stripped = line.strip()
        if stripped.startswith("[") and not stripped.startswith("[["):
            header = stripped[1:].split("]", 1)[0].strip()
            if header in section_headers:
                skipping = True
                removed.append(header)
                continue
            skipping = False
        elif stripped.startswith("[[") or stripped.startswith(MANAGED_BEGIN):
            skipping = False
        if not skipping:
            out_lines.append(line)
    cleaned = re.sub(r"\n{3,}", "\n\n", "".join(out_lines))
    return cleaned, removed


def sync_grok(spec: dict[str, Any], user_home: Path, _roaming: Path, _repo: Path, apply: bool, _key: str) -> dict[str, Any]:
    path = user_home / ".grok" / "config.toml"
    if not path.is_file():
        return {"host": "grok", "status": "absent", "path": str(path)}
    orig_text = path.read_text(encoding="utf-8")
    orig_parsed = tomllib.loads(orig_text)
    want_block = build_grok_block(spec)
    have_block = extract_toml_managed_block(orig_text)
    legacy_sections = {f"model.{legacy_id}" for legacy_id in legacy_provider_ids(spec)}
    cleaned_text, legacy_removed = strip_legacy_toml_sections(orig_text, legacy_sections)
    if have_block == want_block and not legacy_removed:
        return {"host": "grok", "status": "current", "path": str(path)}
    state = "missing" if not have_block else "drift"
    if not apply:
        return {"host": "grok", "status": state, "path": str(path), "legacySections": legacy_removed}
    new_text = upsert_toml_managed_block(cleaned_text, want_block)
    new_parsed = tomllib.loads(new_text)
    if new_parsed.get("models") != orig_parsed.get("models"):
        raise RuntimeError("grok invariant violation: [models] changed")
    path.write_text(new_text, encoding="utf-8")
    tomllib.loads(path.read_text(encoding="utf-8"))
    return {"host": "grok", "status": "applied", "previous": state, "path": str(path), "removedLegacy": legacy_removed}


def sync_copilot(spec: dict[str, Any], user_home: Path, _roaming: Path, _repo: Path, apply: bool, key: str) -> dict[str, Any]:
    copilot_dir = user_home / ".copilot"
    if not copilot_dir.is_dir():
        return {"host": "copilot", "status": "absent", "path": str(copilot_dir / "providers.json")}
    path = copilot_dir / "providers.json"
    prov = spec["provider"]
    want_provider = {
        "name": prov["id"],
        "type": "openai",
        "baseUrl": prov["baseUrl"],
        "apiKey": key,
    }
    want_models = [
        {
            "id": m["id"],
            "provider": prov["id"],
            "maxPromptTokens": m["maxInputTokens"],
            "maxOutputTokens": m["maxOutputTokens"],
        }
        for m in spec["models"]
    ]
    data = load_json(path) if path.is_file() else {"providers": [], "models": []}
    cur_provs = list(data.get("providers") or [])
    cur_models = list(data.get("models") or [])
    have_prov = next((p for p in cur_provs if isinstance(p, dict) and p.get("name") == prov["id"]), None)
    have_models = [m for m in cur_models if isinstance(m, dict) and m.get("provider") == prov["id"]]

    others = [p for p in cur_provs if isinstance(p, dict) and p.get("name") != prov["id"]]
    refreshed, unmapped = refresh_stored_keys(copilot_key_entries(others), own_endpoint(spec)) if key else ([], [])
    prov_ok = (
        have_prov is not None
        and have_prov.get("type") == "openai"
        and have_prov.get("baseUrl") == prov["baseUrl"]
        and (not key or have_prov.get("apiKey") == key)
    )
    if prov_ok and have_models == want_models and not refreshed:
        return {"host": "copilot", "status": "current", "path": str(path), "unmappedKeys": unmapped}
    state = "missing" if have_prov is None else "drift"
    if not apply:
        return {"host": "copilot", "status": state, "path": str(path), "staleKeyProviders": refreshed, "unmappedKeys": unmapped}
    if not key:
        raise RuntimeError("AGENTHUB_INFERENCE_KEY is required to write copilot providers.json")
    new_provs = [p for p in cur_provs if not (isinstance(p, dict) and p.get("name") == prov["id"])]
    new_provs.append(want_provider)
    new_models = [m for m in cur_models if not (isinstance(m, dict) and m.get("provider") == prov["id"])]
    new_models.extend(want_models)
    data["providers"] = new_provs
    data["models"] = new_models
    write_json(path, data)
    set_owner_only_acl(path)
    load_json(path)
    return {"host": "copilot", "status": "applied", "previous": state, "path": str(path), "refreshedKeys": refreshed, "unmappedKeys": unmapped}


def build_vscode_group(spec: dict[str, Any]) -> dict[str, Any]:
    prov = spec["provider"]
    models = []
    for m in spec["models"]:
        models.append(
            {
                "id": m["id"],
                "name": m["displayName"],
                "url": prov["baseUrl"].rstrip("/") + "/chat/completions",
                "toolCalling": m["toolCalling"],
                "vision": "image" in m["modalities"]["input"],
                "thinking": True,
                "streaming": m["streaming"],
                "maxInputTokens": m["maxInputTokens"],
                "maxOutputTokens": m["maxOutputTokens"],
                "supportsReasoningEffort": m["reasoning"]["supportedEfforts"],
                "reasoningEffortFormat": "chat-completions",
            }
        )
    return {
        "name": prov["displayName"],
        "vendor": "customendpoint",
        "apiKey": f"${{input:{prov['credentialEnv']}}}",
        "apiType": "chat-completions",
        "models": models,
    }


def sync_vscode(spec: dict[str, Any], _user_home: Path, roaming: Path, _repo: Path, apply: bool, _key: str) -> dict[str, Any]:
    path = roaming / "Code - Insiders" / "User" / "chatLanguageModels.json"
    if not path.is_file():
        return {"host": "vscode-insiders", "status": "absent", "path": str(path)}
    groups = load_json(path)
    want = build_vscode_group(spec)
    have = next((g for g in groups if isinstance(g, dict) and g.get("name") == want["name"]), None)
    has_legacy = any(isinstance(g, dict) and g.get("name") in LEGACY_VSCODE_GROUP_NAMES for g in groups)
    if have == want and not has_legacy:
        return {"host": "vscode-insiders", "status": "current", "path": str(path)}
    state = "missing" if have is None else "drift"
    if not apply:
        return {"host": "vscode-insiders", "status": state, "path": str(path), "hasLegacy": has_legacy}
    drop_names = {want["name"], *LEGACY_VSCODE_GROUP_NAMES}
    new_groups = [g for g in groups if not (isinstance(g, dict) and g.get("name") in drop_names)]
    new_groups.append(want)
    write_json(path, new_groups)
    load_json(path)
    return {"host": "vscode-insiders", "status": "applied", "previous": state, "path": str(path)}


def build_kilo_provider(spec: dict[str, Any]) -> dict[str, Any]:
    prov = spec["provider"]
    models = {}
    for m in spec["models"]:
        models[m["id"]] = {
            "name": m["displayName"],
            "tool_call": m["toolCalling"],
            "reasoning": True,
            "limit": {
                "context": m["contextWindow"],
                "output": m["maxOutputTokens"],
            },
            "modalities": m["modalities"],
            "attachment": "image" in m["modalities"]["input"],
            "temperature": True,
            "interleaved": {"field": "reasoning_content"},
            "options": {"reasoningEffort": m["reasoning"]["default"]},
            "variants": {e: {"reasoningEffort": e} for e in m["reasoning"]["supportedEfforts"]},
        }
    return {
        "npm": "@ai-sdk/openai-compatible",
        "name": prov["displayName"],
        "options": {
            "apiKey": f"{{env:{prov['credentialEnv']}}}",
            "baseURL": prov["baseUrl"],
        },
        "models": models,
    }


def sync_kilo(spec: dict[str, Any], user_home: Path, _roaming: Path, _repo: Path, apply: bool, _key: str) -> dict[str, Any]:
    kilo_dir = user_home / ".config" / "kilo"
    path = next((kilo_dir / name for name in ("kilo.jsonc", "kilo.json", "config.json") if (kilo_dir / name).is_file()), None)
    if path is None:
        return {"host": "kilo", "status": "absent", "path": str(kilo_dir / "kilo.jsonc")}
    data = json.loads(strip_jsonc_comments(path.read_text(encoding="utf-8")))
    providers = data.setdefault("provider", {})
    want = build_kilo_provider(spec)
    have = providers.get(spec["provider"]["id"])
    if have == want:
        return {"host": "kilo", "status": "current", "path": str(path)}
    state = "missing" if have is None else "drift"
    if not apply:
        return {"host": "kilo", "status": state, "path": str(path)}
    orig_model = data.get("model")
    providers[spec["provider"]["id"]] = want
    if data.get("model") != orig_model:
        raise RuntimeError("kilo invariant violation: default model changed")
    write_json(path, data)
    load_json(path)
    return {"host": "kilo", "status": "applied", "previous": state, "path": str(path)}


def sync_cline_models(spec: dict[str, Any], user_home: Path, apply: bool) -> bool:
    """Return True when Cline's model limits already match (writing them first when apply is set)."""
    path = user_home / ".cline" / "data" / "settings" / "models.json"
    if not path.is_file():
        return True
    data = load_json(path)
    entry = data.setdefault("providers", {}).setdefault("openai-compatible", {})
    models = entry.setdefault("models", {})
    drift = False
    for m in spec["models"]:
        vision = "image" in m["modalities"]["input"]
        want = {
            **(models.get(m["id"]) or {}),
            "id": m["id"],
            "name": m["displayName"],
            "contextWindow": m["contextWindow"],
            "maxInputTokens": m["maxInputTokens"],
            "maxTokens": m["maxOutputTokens"],
            "capabilities": ["streaming", "tools", "reasoning", *(["images"] if vision else [])],
            "supportsVision": vision,
            "supportsReasoning": True,
        }
        if models.get(m["id"]) != want:
            drift = True
            models[m["id"]] = want
    if drift and apply:
        write_json(path, data)
    return not drift or apply


def sync_cline(spec: dict[str, Any], user_home: Path, _roaming: Path, _repo: Path, apply: bool, key: str) -> dict[str, Any]:
    path = user_home / ".cline" / "data" / "settings" / "providers.json"
    if not path.is_file():
        return {"host": "cline", "status": "absent", "path": str(path)}
    data = load_json(path)
    providers = data.setdefault("providers", {})
    prov = spec["provider"]
    now = utc_iso()
    stale_keys = [
        k for k in list(providers.keys())
        if (k.startswith(f"{prov['id']}-") or k in spec.get("legacyProviderIds", []))
        and k != data.get("lastUsedProvider")
    ]
    want_entry = {
        "settings": {
            "provider": "openai-compatible",
            "apiKey": key,
            "model": default_model_id(spec),
            "baseUrl": prov["baseUrl"],
        },
        "updatedAt": now,
        "tokenSource": "manual",
    }

    def comparable(entry: dict[str, Any] | None) -> dict[str, Any] | None:
        if not isinstance(entry, dict):
            return None
        s = dict(entry.get("settings") or {})
        if not key:
            s.pop("apiKey", None)
        return s

    w = dict(want_entry["settings"])
    if not key:
        w.pop("apiKey", None)
    have = providers.get("openai-compatible")
    if isinstance(have, dict) and (have.get("settings") or {}).get("baseUrl") != prov["baseUrl"]:
        return {"host": "cline", "status": "conflict", "path": str(path), "reason": "existing openai-compatible provider belongs to another endpoint"}
    if not stale_keys and comparable(have) == w:
        if sync_cline_models(spec, user_home, apply=False):
            return {"host": "cline", "status": "current", "path": str(path)}
    state = "missing" if have is None else "drift"
    if not apply:
        return {"host": "cline", "status": state, "path": str(path), "staleKeys": stale_keys}
    if not key:
        raise RuntimeError("AGENTHUB_INFERENCE_KEY is required to write cline providers.json")
    sync_cline_models(spec, user_home, apply=True)
    orig_last = data.get("lastUsedProvider")
    orig_cline_oauth = json.dumps(providers.get("cline"), sort_keys=True)
    for sk in stale_keys:
        providers.pop(sk, None)
    providers["openai-compatible"] = want_entry
    if json.dumps(providers.get("cline"), sort_keys=True) != orig_cline_oauth:
        raise RuntimeError("cline invariant violation: cline OAuth modified")
    write_json(path, data)
    load_json(path)
    return {"host": "cline", "status": "applied", "previous": state, "path": str(path)}


def build_zcode_model_rules(provider_id: str, models: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {
            "providerId": provider_id,
            "modelId": m["id"],
            "config": {
                "enabled": True,
                "properties": {
                    "contextWindow": m["contextWindow"],
                    "inputFormat": {
                        "supportsImage": "image" in m["modalities"]["input"],
                        "supportsVideo": False,
                        "supportsPdf": False,
                    },
                    "supportsToolCall": m["toolCalling"],
                    "supportsJsonSchemaOutput": m["structuredOutput"],
                    "supportsNativeWebSearch": False,
                },
                "optionSpecs": {
                    "reasoningLevel": {
                        "values": m["reasoning"]["supportedEfforts"],
                        "map": '{"reasoning_effort": reasoningLevel}',
                    },
                    "maxOutputTokens": {"max": m["maxOutputTokens"], "map": '{"max_tokens": maxOutputTokens}'},
                },
            },
        }
        for m in models
    ]


def sync_zcode(spec: dict[str, Any], user_home: Path, _roaming: Path, _repo: Path, apply: bool, key: str) -> dict[str, Any]:
    path = user_home / ".zcode" / "v2" / "provider_config.json"
    if not path.is_file():
        return {"host": "zcode", "status": "absent", "path": str(path)}
    data = load_json(path)
    cfg = data.setdefault("config", {})
    order = list(cfg.get("providerOrder") or [])
    rules_wrap = cfg.setdefault("providerConfigRules", {})
    rules = list(rules_wrap.get("providerRules") or [])
    prov, models, legacy = host_scope(spec, "zcode")
    model_ids = [m["id"] for m in models]
    want_rule = {
        "providerId": prov["id"],
        "providerName": prov["displayName"],
        "config": {
            "group": "standard-personal",
            "access": {"type": "api-key", "apiKey": key},
            "api": {"type": "openai-chat-completions", "baseUrl": prov["baseUrl"]},
            "personalModelIds": model_ids,
            "modelOrder": model_ids,
        },
    }
    have_rule = next((r for r in rules if isinstance(r, dict) and r.get("providerId") == prov["id"]), None)

    def norm_rule(r: dict[str, Any] | None) -> dict[str, Any] | None:
        if not isinstance(r, dict):
            return None
        copy = json.loads(json.dumps(r))
        if not key:
            copy.get("config", {}).get("access", {}).pop("apiKey", None)
        return copy

    model_wrap = cfg.setdefault("modelConfigRules", {})
    model_rules = list(model_wrap.get("providerModelRules") or [])
    want_model_rules = build_zcode_model_rules(prov["id"], models)
    other_model_rules = [
        r for r in model_rules
        if not (isinstance(r, dict) and r.get("providerId") in {prov["id"], *legacy})
    ]
    models_ok = [r for r in model_rules if isinstance(r, dict) and r.get("providerId") == prov["id"]] == want_model_rules

    has_legacy = any(oid in legacy for oid in order) or any(
        isinstance(r, dict) and r.get("providerId") in legacy for r in rules
    )
    others = [r for r in rules if isinstance(r, dict) and r.get("providerId") not in {prov["id"], *legacy}]
    refreshed, unmapped = refresh_stored_keys(zcode_key_entries(others), own_endpoint(spec)) if key else ([], [])
    if prov["id"] in order and norm_rule(have_rule) == norm_rule(want_rule) and models_ok and not has_legacy and not refreshed:
        return {"host": "zcode", "status": "current", "path": str(path), "unmappedKeys": unmapped}
    state = "missing" if have_rule is None else "drift"
    if not apply:
        return {"host": "zcode", "status": state, "path": str(path), "hasLegacy": has_legacy, "staleKeyProviders": refreshed, "unmappedKeys": unmapped}
    if not key:
        raise RuntimeError("AGENTHUB_INFERENCE_KEY is required to write zcode provider_config.json")
    orig_zai = json.dumps(next((r for r in rules if isinstance(r, dict) and r.get("providerId") == "account:zai-start-plan"), None), sort_keys=True)
    order = [oid for oid in order if oid not in legacy]
    if prov["id"] not in order:
        order.append(prov["id"])
    drop_ids = {prov["id"], *legacy}
    new_rules = [r for r in rules if not (isinstance(r, dict) and r.get("providerId") in drop_ids)]
    new_rules.append(want_rule)
    cfg["providerOrder"] = order
    rules_wrap["providerRules"] = new_rules
    model_wrap["providerModelRules"] = [*other_model_rules, *want_model_rules]
    new_zai = json.dumps(next((r for r in new_rules if isinstance(r, dict) and r.get("providerId") == "account:zai-start-plan"), None), sort_keys=True)
    if new_zai != orig_zai:
        raise RuntimeError("zcode invariant violation: account:zai-start-plan modified")
    write_json(path, data)
    load_json(path)
    return {"host": "zcode", "status": "applied", "previous": state, "path": str(path), "refreshedKeys": refreshed, "unmappedKeys": unmapped}


def sync_amp(spec: dict[str, Any], user_home: Path, _roaming: Path, _repo: Path, apply: bool, key: str) -> dict[str, Any]:
    if user_home.resolve() != Path.home().resolve():
        return {"host": "amp", "status": "skipped-synthetic-profile", "path": str(user_home / ".config" / "amp" / "settings.json")}
    if not shutil.which("amp"):
        return {"host": "amp", "status": "absent", "path": "amp"}
    listed = subprocess.run(["amp", "config", "model-providers", "list"], capture_output=True, text=True, check=False)
    prov = spec["provider"]
    if prov["displayName"] in (listed.stdout or ""):
        return {"host": "amp", "status": "current", "path": "amp config model-providers"}
    if not apply:
        return {"host": "amp", "status": "missing", "path": "amp config model-providers"}
    if not key:
        raise RuntimeError("AGENTHUB_INFERENCE_KEY is required to add Amp custom-url router")
    mapping = ",".join(f"openai/{m['id']} -> {m['id']}" for m in spec["models"])
    cmd = [
        "amp",
        "config",
        "model-providers",
        "add-router",
        "custom-url",
        "--personal",
        "--name",
        prov["displayName"],
        "--api-format",
        "chat-completions",
        "--base-url",
        prov["baseUrl"],
        "--api-key-file",
        "-",
        "--model-mapping",
        mapping,
        "--active",
    ]
    res = subprocess.run(cmd, input=key, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"amp add-router failed ({res.returncode}): {(res.stderr or res.stdout).strip()[:240]}")
    return {"host": "amp", "status": "applied", "previous": "missing", "path": "amp config model-providers"}


ADAPTERS = {
    "opencode": sync_opencode,
    "codex": sync_codex,
    "factory": sync_factory,
    "grok": sync_grok,
    "copilot": sync_copilot,
    "vscode-insiders": sync_vscode,
    "kilo": sync_kilo,
    "cline": sync_cline,
    "zcode": sync_zcode,
    "amp": sync_amp,
}


# Hosts that can only store a key value: (config path under the profile, its key entries).
STORED_KEY_HOSTS = {
    "zcode": (".zcode/v2/provider_config.json",
              lambda d: zcode_key_entries(d.get("config", {}).get("providerConfigRules", {}).get("providerRules") or [])),
    "copilot": (".copilot/providers.json", lambda d: copilot_key_entries(d.get("providers") or [])),
    "cline": (".cline/data/settings/providers.json", lambda d: cline_key_entries(d.get("providers") or {})),
}


def run_key_refresh(repo_root: Path, user_home: Path, apply: bool, host_filter: set[str] | None) -> list[dict[str, Any]]:
    """Rewrite stored keys from their variables and change nothing else (no providers or models)."""
    own = own_endpoint(load_spec(repo_root))
    results: list[dict[str, Any]] = []
    for host_id, (relative, entries) in STORED_KEY_HOSTS.items():
        if host_filter and host_id not in host_filter:
            continue
        path = user_home / relative
        if not path.is_file():
            results.append({"host": host_id, "status": "absent", "path": str(path)})
            continue
        data = load_json(path)
        changed, unmapped = refresh_stored_keys(entries(data), own)
        if changed and apply:
            write_json(path, data)
        status = "current" if not changed else "applied" if apply else "drift"
        results.append({"host": host_id, "status": status, "path": str(path), "staleKeyProviders": changed, "unmappedKeys": unmapped})
    return results


def run_sync(
    repo_root: Path,
    user_home: Path,
    roaming_config: Path,
    apply: bool,
    host_filter: set[str] | None,
) -> list[dict[str, Any]]:
    spec = load_spec(repo_root)
    funding_class = resolve_funding_class(spec)
    if is_placeholder_spec(spec):
        reason = "placeholder registry; add privacy/inference-providers.json to a private overlay"
        return [
            {
                "host": host_id,
                "status": "not-configured",
                "fundingClass": funding_class,
                "preserveNativeAuth": True,
                "autoPaygFallback": False,
                "notes": reason,
            }
            for host_id in spec["hosts"]
            if host_id in ADAPTERS and (not host_filter or host_id in host_filter)
        ]
    own_profile = user_home.resolve() == Path.home().resolve()
    key = read_key(spec["provider"]["credentialEnv"]) if apply or own_profile else ""
    results: list[dict[str, Any]] = []

    tmp_backup_root = None
    if apply:
        local_app = Path(os.environ.get("LOCALAPPDATA") or (user_home / "AppData" / "Local"))
        tmp_backup_root = local_app / "AgentHub" / "tmp" / f"inference-sync-{os.getpid()}"
        tmp_backup_root.mkdir(parents=True, exist_ok=True)

    try:
        for host_id, meta in spec["hosts"].items():
            if host_filter and host_id not in host_filter:
                continue
            adapter = ADAPTERS.get(host_id)
            if adapter is None:
                results.append(
                    {
                        "host": host_id,
                        "status": meta["integration"],
                        "notes": meta.get("notes", ""),
                    }
                )
                continue
            try:
                res = adapter(spec, user_home, roaming_config, repo_root, apply, key)
                res.setdefault("fundingClass", funding_class)
                res.setdefault("preserveNativeAuth", True)
                res.setdefault("autoPaygFallback", False)
                results.append(res)
            except Exception as exc:
                results.append({"host": host_id, "status": "error", "error": str(exc)})
                if apply:
                    raise
    finally:
        if tmp_backup_root and tmp_backup_root.exists():
            shutil.rmtree(tmp_backup_root, ignore_errors=True)

    return results


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Additive AgentHub Daytona inference provider sync")
    parser.add_argument("--repo-root", default=str(Path(__file__).resolve().parent.parent))
    parser.add_argument("--user-profile", default=str(Path.home()))
    parser.add_argument("--roaming-config", default="")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--audit-env", action="store_true", help="Report redacted env-scope inventory and funding policy")
    parser.add_argument("--host", action="append", default=[])
    parser.add_argument("--keys-only", action="store_true", help="Only rewrite stored keys (ZCode, Copilot, Cline) from their variables")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)

    if args.audit_env:
        spec = load_spec(Path(args.repo_root))
        payload = {
            "fundingClass": resolve_funding_class(spec),
            "allowedFundingClasses": list(FUNDING_CLASSES),
            "autoPaygFallback": False,
            "precedence": list(ENV_PRECEDENCE_ORDER),
            "inventory": audit_env_inventory(
                (*ESTABLISHED_GO_ENV_NAMES, spec["provider"]["credentialEnv"]),
                process_env=dict(os.environ),
            ),
        }
        if args.json:
            print(json.dumps(payload, indent=2))
        else:
            for item in payload["inventory"]:
                print(f"{item['name']:<30} present={item['present']} scope={item['effectiveScope']}")
        return 0

    user_home = Path(args.user_profile)
    roaming = Path(args.roaming_config) if args.roaming_config else (
        Path(os.environ["APPDATA"]) if (args.user_profile == str(Path.home()) and "APPDATA" in os.environ) else user_home / "AppData" / "Roaming"
    )
    host_filter = {h.strip() for h in args.host if h.strip()} or None
    if args.keys_only:
        results = run_key_refresh(Path(args.repo_root), user_home, args.apply, host_filter)
    else:
        results = run_sync(Path(args.repo_root), user_home, roaming, args.apply, host_filter)

    if args.json:
        print(json.dumps(results, indent=2))
    else:
        for row in results:
            extra = row.get("path") or row.get("notes") or row.get("error") or ""
            print(f"{row['host']:<18} {row['status']:<26} {extra}")

    has_error = any(r.get("status") == "error" for r in results)
    return 1 if has_error else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
