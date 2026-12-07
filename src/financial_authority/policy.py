"""Financial policy loading and fail-closed validation."""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path
from typing import Any

REQUIRED_TOP = (
    "schema_version", "currency", "accounting_timezone", "display_timezone",
    "monthly_period", "annual_period", "cost_basis", "allocation", "accounts",
    "budget_rules", "spot", "classification_rules", "safety_allowance_usd",
    "max_staleness_seconds",
)
RULE_INVARIANTS = {
    "cross_category_borrowing": False,
    "cross_account_budget_transfer": False,
    "unused_monthly_budget_rollover": False,
    "inference_includes_gpu_and_bedrock": True,
}
# Fallback prohibitions may live under budget_rules or spot.
FALLBACK_RULES = ("unapproved_gpu_ondemand_fallback", "unapproved_external_paid_fallback")
# Optional budget_rules booleans that must be true when present.
TRUE_WHEN_PRESENT = ("atomic_reservations_required", "finite_gpu_leases_required",
                     "block_new_discretionary_spend_if_unverifiable")
ACCOUNT_ID_RE = re.compile(r"^[0-9]{12}$")
CENT = 0.005


class PolicyError(ValueError):
    def __init__(self, errors: list[str]):
        super().__init__("; ".join(errors))
        self.errors = list(errors)


def load_policy(path: str | Path) -> dict[str, Any]:
    """Load a YAML or JSON policy document (JSON is a YAML subset).

    A `.json` file is read with the standard library so runtimes without PyYAML
    (the in-cloud reconciler Lambda) can load a policy rendered to JSON.
    """
    with open(path, "r", encoding="utf-8") as fh:
        if str(path).lower().endswith(".json"):
            data = json.load(fh)
        else:
            import yaml  # lazy: optional outside YAML policies

            data = yaml.safe_load(fh)
    if not isinstance(data, dict):
        raise PolicyError([f"policy file {path} does not contain a mapping"])
    return data


def policy_hash(policy: dict[str, Any]) -> str:
    blob = json.dumps(policy, sort_keys=True, default=str).encode("utf-8")
    return hashlib.sha256(blob).hexdigest()


def validate_policy(policy: dict[str, Any], live: bool = False) -> list[str]:
    """Return a list of violations. live=True also requires real account ids."""
    errs: list[str] = []
    if not isinstance(policy, dict):
        return ["policy is not a mapping"]
    for key in REQUIRED_TOP:
        if key not in policy or policy[key] is None:
            errs.append(f"missing required field: {key}")
    if errs:
        return errs

    rules = policy["budget_rules"]
    if not isinstance(rules, dict):
        errs.append("budget_rules must be a mapping")
    else:
        for name, required in RULE_INVARIANTS.items():
            if rules.get(name) is not required:
                errs.append(f"budget_rules.{name} must be {str(required).lower()}")
        for name in FALLBACK_RULES:
            if rule_value(policy, name) is not False:
                errs.append(f"{name} must be false (in budget_rules or spot)")
        for name in TRUE_WHEN_PRESENT:
            if name in rules and rules[name] is not True:
                errs.append(f"budget_rules.{name} must be true")

    alloc = policy["allocation"]
    shares = alloc.get("target_share") if isinstance(alloc, dict) else None
    if not isinstance(shares, dict) or not shares:
        errs.append("allocation.target_share must be a non-empty mapping")
    else:
        try:
            total = sum(float(v) for v in shares.values())
            if abs(total - 1.0) > 1e-6:
                errs.append(f"allocation.target_share must sum to 1.0 (got {total})")
        except (TypeError, ValueError):
            errs.append("allocation.target_share values must be numbers")
        accts = policy.get("accounts")
        if set(shares) != {"gpu", "bedrock"} and set(shares) != set(accts or {}):
            errs.append("allocation.target_share keys must be gpu/bedrock or the account names")

    accounts = policy["accounts"]
    if not isinstance(accounts, dict) or not accounts:
        errs.append("accounts must be a non-empty mapping")
        return errs
    for name, acct in accounts.items():
        p = f"accounts.{name}"
        if not isinstance(acct, dict):
            errs.append(f"{p} must be a mapping")
            continue
        for k in ("monthly_inference_usd", "monthly_other_services_usd",
                  "monthly_total_usd", "annual_total_usd"):
            v = acct.get(k)
            if not isinstance(v, (int, float)) or isinstance(v, bool) or v < 0:
                errs.append(f"{p}.{k} must be a non-negative number")
        else:
            try:
                inf, oth, tot = (float(acct[k]) for k in (
                    "monthly_inference_usd", "monthly_other_services_usd", "monthly_total_usd"))
                if abs(tot - (inf + oth)) > CENT:
                    errs.append(f"{p}.monthly_total_usd must equal inference + other services "
                                f"({tot} != {inf + oth})")
                if float(acct["annual_total_usd"]) < tot - CENT:
                    errs.append(f"{p}.annual_total_usd is below monthly_total_usd")
            except (KeyError, TypeError, ValueError):
                pass
        if not acct.get("approved_regions"):
            errs.append(f"{p}.approved_regions must be non-empty")
        acct_id = acct.get("aws_account_id")
        if acct_id is not None and not ACCOUNT_ID_RE.match(str(acct_id)):
            errs.append(f"{p}.aws_account_id must be 12 digits")
        if live:
            if not acct_id:
                errs.append(f"{p}.aws_account_id is missing; live mutation refused (fail closed)")
            if not acct.get("controller_role_arn"):
                errs.append(f"{p}.controller_role_arn is missing; live mutation refused")
    return errs


def require_valid(policy: dict[str, Any], live: bool = False) -> dict[str, Any]:
    errs = validate_policy(policy, live=live)
    if errs:
        raise PolicyError(errs)
    return policy


def ceilings(policy: dict[str, Any], account: str) -> dict[str, float]:
    a = policy["accounts"][account]
    return {
        "inference": float(a["monthly_inference_usd"]),
        "other_services": float(a["monthly_other_services_usd"]),
        "monthly_total": float(a["monthly_total_usd"]),
        "annual_total": float(a["annual_total_usd"]),
    }


def rule_value(policy: dict[str, Any], name: str) -> Any:
    for section in ("budget_rules", "spot"):
        sec = policy.get(section)
        if isinstance(sec, dict) and name in sec:
            return sec[name]
    return None


def safety_allowance(policy: dict[str, Any], account: str, scope: str = "total") -> float:
    """Number, or {account: {category: usd}}. scope is a category or 'total'
    (the sum over categories for the nested form)."""
    val = policy["accounts"][account].get("safety_allowance_usd", policy["safety_allowance_usd"])
    if isinstance(val, dict) and account in val:
        val = val[account]
    if isinstance(val, dict):
        if scope == "total":
            return float(sum(val.values()))
        return float(val.get(scope, 0.0))
    return float(val)


def max_staleness(policy: dict[str, Any], account: str) -> int:
    a = policy["accounts"][account]
    return int(a.get("max_staleness_seconds", policy["max_staleness_seconds"]))


def suggest_category(policy: dict[str, Any], line_item: str) -> tuple[str, str | None] | None:
    """Apply classification_rules to a billing line item; None means unclassified."""
    low = line_item.lower()
    for rule in policy.get("classification_rules", []):
        if rule["match"].lower() in low:
            return rule["category"], rule.get("sub_kind")
    return None


def client_coverage(policy: dict[str, Any], known_clients: list[str]) -> list[str]:
    """Return clients that are NOT covered by an account mapping with a scoped role."""
    covered = policy.get("clients", {}) or {}
    missing = []
    for client in known_clients:
        entry = covered.get(client)
        acct = policy["accounts"].get(entry["account"]) if entry else None
        if not acct or not acct.get("scoped_agent_role_arn"):
            missing.append(client)
    return missing
