"""Unified GPU-vs-Bedrock planner with a flexible target-share allocator."""
from __future__ import annotations

import hashlib
import sqlite3
from dataclasses import dataclass, field
from typing import Any

from .ledger import Decision, Ledger

GPU_KINDS = ("warm_gpu", "spot_gpu", "ondemand_gpu")
BEDROCK_KINDS = ("bedrock_ondemand", "bedrock_batch", "bedrock_cached")


def klass(kind: str) -> str:
    return "gpu" if kind in GPU_KINDS else "bedrock"


@dataclass
class Candidate:
    id: str
    kind: str                      # warm_gpu | spot_gpu | ondemand_gpu | bedrock_*
    account: str
    region: str
    model: str
    context_length: int = 8192
    capabilities: frozenset = frozenset()
    data_permissions: frozenset = frozenset({"public"})
    healthy: bool = True
    # cost components, USD per task
    execution_usd: float = 0.0
    launch_usd: float = 0.0
    warmup_usd: float = 0.0
    storage_usd: float = 0.0
    transfer_usd: float = 0.0
    shutdown_delay_usd: float = 0.0
    interruption_probability: float = 0.0
    interruption_rework_fraction: float = 1.0
    success_probability: float = 1.0
    useful_tokens: float = 0.0
    spot_vcpus_needed: int = 0
    spot_vcpus_headroom: int = 0
    quality_score: float = 1.0
    external_paid: bool = False

    def task_cost(self) -> float:
        base = (self.execution_usd + self.launch_usd + self.warmup_usd + self.storage_usd
                + self.transfer_usd + self.shutdown_delay_usd)
        if self.kind == "spot_gpu":
            base += self.execution_usd * self.interruption_probability * self.interruption_rework_fraction
        return base

    def expected_cost_per_success(self) -> float:
        if self.success_probability <= 0:
            return float("inf")
        return self.task_cost() / self.success_probability

    def tokens_per_usd(self) -> float:
        c = self.task_cost()
        return self.useful_tokens / c if c > 0 else 0.0


@dataclass
class Task:
    task_id: str
    project: str
    allowed_accounts: list[str]
    required_capabilities: frozenset = frozenset()
    min_context: int = 0
    data_class: str = "public"
    flexible: bool = True
    min_quality: float = 0.0
    approved_fallbacks: frozenset = frozenset()   # e.g. {"ondemand_gpu", "external_paid"}
    ttl_seconds: int = 3600
    sub_budget: str | None = None


@dataclass
class Plan:
    chosen: Candidate | None
    decision: Decision | None
    ranking: list[dict[str, Any]] = field(default_factory=list)
    rejected: list[dict[str, Any]] = field(default_factory=list)
    denials: list[dict[str, Any]] = field(default_factory=list)
    preferred_class: str | None = None
    fail_closed: bool = False

    @property
    def approved(self) -> bool:
        return bool(self.decision and self.decision.approved)


FAIL_CLOSED_CODES = {"stale_ledger", "never_reconciled", "ledger_unavailable",
                     "ceiling_override_attempt", "missing_scope_field", "scope_account_mismatch"}


def filter_candidates(task: Task, candidates: list[Candidate], policy: dict[str, Any]):
    ok, rejected = [], []
    for c in candidates:
        why = None
        acct = policy["accounts"].get(c.account)
        if c.account not in task.allowed_accounts or acct is None:
            why = "account_not_allowed"
        elif c.region not in acct["approved_regions"]:
            why = "region_not_approved"
        elif task.data_class not in c.data_permissions:
            why = "data_permission"
        elif not task.required_capabilities <= c.capabilities:
            why = "capability_missing"
        elif c.context_length < task.min_context:
            why = "context_too_short"
        elif c.quality_score < task.min_quality:
            why = "quality_below_minimum"
        elif not c.healthy:
            why = "unhealthy"
        elif c.kind == "spot_gpu" and c.spot_vcpus_headroom < c.spot_vcpus_needed:
            why = "spot_quota_headroom"
        elif c.kind == "ondemand_gpu" and "ondemand_gpu" not in task.approved_fallbacks:
            why = "unapproved_gpu_ondemand_fallback"
        elif c.external_paid and "external_paid" not in task.approved_fallbacks:
            why = "unapproved_external_paid_fallback"
        (rejected.append({"id": c.id, "reason": why}) if why else ok.append(c))
    return ok, rejected


def preferred_class(policy: dict[str, Any], split: dict[str, float]) -> str | None:
    """Class currently below its attributable-cost target share (None when balanced/no data)."""
    alloc = policy["allocation"]
    if alloc.get("mode") not in ("flexible", "preference_for_eligible_flexible_workloads"):
        return None
    target = alloc["target_share"]
    if set(target) != {"gpu", "bedrock"}:  # account-keyed shares of attributable cost
        by = split.get("by_account", {})
        tot = sum(by.get(a, 0.0) for a in target)
        if tot <= 0:
            return max(target, key=target.get)
        gaps = {a: target[a] - by.get(a, 0.0) / tot for a in target}
        if max(gaps.values()) - min(gaps.values()) < 1e-9:
            return None
        return max(gaps, key=gaps.get)
    if split["gpu_usd"] + split["bedrock_usd"] <= 0:
        return max(target, key=target.get)
    gap_gpu = target["gpu"] - split["gpu_share"]
    gap_bed = target["bedrock"] - split["bedrock_share"]
    if abs(gap_gpu - gap_bed) < 1e-9:
        return None
    return "gpu" if gap_gpu > gap_bed else "bedrock"


def rank(task: Task, cands: list[Candidate], policy: dict[str, Any], split: dict[str, float]):
    """Order by expected cost per success; flexible tasks prefer the under-target class
    unless it costs more than max_cost_premium above the cheapest viable option."""
    cands = sorted(cands, key=lambda c: (c.expected_cost_per_success(), -c.tokens_per_usd(), c.id))
    pref = preferred_class(policy, split) if task.flexible else None
    if pref and cands:
        best = cands[0].expected_cost_per_success()
        premium = float(policy["allocation"].get("max_cost_premium", 0.25))
        within = [c for c in cands if (klass(c.kind) == pref or c.account == pref)
                  and c.expected_cost_per_success() <= best * (1 + premium) + 1e-12]
        if within:
            first = within[0]
            cands = [first] + [c for c in cands if c is not first]
    return cands, pref


def plan(task: Task, candidates: list[Candidate], ledger: Ledger, policy: dict[str, Any] | None = None) -> Plan:
    """Choose a route and atomically admit it. Budget denial never falls back to an
    unadmitted route; every fallback candidate must itself pass ledger admission."""
    policy = policy or ledger.policy
    viable, rejected = filter_candidates(task, candidates, policy)
    try:
        split = ledger.inference_split(None)
        split["by_account"] = {a: sum(v for k, v in ledger.inference_split(a).items() if k.endswith("_usd"))
                               for a in policy["accounts"]}
    except Exception as exc:  # cannot read the ledger (SQLite, DynamoDB, or backend error): fail closed
        d = Decision(False, reasons=[{"code": "ledger_unavailable", "detail": str(exc)}])
        return Plan(None, d, rejected=rejected, fail_closed=True)
    ordered, pref = rank(task, viable, policy, split)
    out = Plan(None, None, preferred_class=pref, rejected=rejected)
    out.ranking = [{"id": c.id, "kind": c.kind, "account": c.account,
                    "expected_cost_per_success_usd": round(c.expected_cost_per_success(), 6),
                    "tokens_per_usd": round(c.tokens_per_usd(), 2)} for c in ordered]
    for c in ordered:
        key = hashlib.sha256(f"{task.task_id}|{c.id}".encode()).hexdigest()[:32]
        scope = {"task_id": task.task_id, "project": task.project, "account": c.account}
        d = ledger.reserve(c.account, "inference", c.expected_cost_per_success(), key,
                           task.ttl_seconds, scope, sub_kind=klass(c.kind), sub_budget=task.sub_budget)
        if d.approved:
            out.chosen, out.decision = c, d
            return out
        out.denials.append({"candidate": c.id, "account": c.account, "codes": d.codes})
        out.decision = d
        if FAIL_CLOSED_CODES & set(d.codes):
            out.fail_closed = True
            return out
    return out
