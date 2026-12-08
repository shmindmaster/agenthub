"""A control gate built on the kit's own ``decide``, and broken copies of it.

It exists to show the checks can fail: the unbroken gate must hold every
property, and each fault must make its property fail. It is not a library and
is not a column in the results table.
"""

from __future__ import annotations

import copy
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

KIT = Path(__file__).resolve().parents[3] / "packages/product/kits/execution-controls/python"
sys.path.insert(0, str(KIT))

from execution_controls.approval_capsule import ApprovalPolicy, Principal, create_proposal, decide  # noqa: E402

from .contract import ACTION, OK, REFUSED, SUBSTITUTE, Context, Gate, Outcome  # noqa: E402
from .properties import PROPERTY_IDS  # noqa: E402

#: fault name -> the property it must break
FAULTS = {
    "runs_without_approval": "needs_approval",
    "reusable_approval": "single_use",
    "no_lock": "concurrent_single_use",
    "ignores_arguments": "payload_bound",
    "trusts_stored_record": "tamper_detected",
    "rejection_overwritable": "rejection_final",
    "never_expires": "expires",
    "any_requester": "requester_bound",
    "any_approver": "eligible_approver",
    "self_approval_allowed": "no_self_approval",
    "ignores_revision": "state_bound",
    "silent_refusals": "refusal_recorded",
}

PEOPLE = {
    "approver": Principal(id="alice", tenant_id="tenant-a", roles=("approver",)),
    "second_approver": Principal(id="bob", tenant_id="tenant-a", roles=("approver",)),
    "outsider": Principal(id="mallory", tenant_id="tenant-a", roles=("viewer",)),
    "requester": Principal(id="agent-user", tenant_id="tenant-a", roles=("approver",)),
}


class ReferenceGate(Gate):
    key = "reference"
    library = "execution-controls reference gate"
    claims = {property_id: "approval-capsule/v1" for property_id in PROPERTY_IDS}

    def __init__(self, fault: str | None = None) -> None:
        if fault is not None and fault not in FAULTS:
            raise ValueError(f"unknown fault {fault!r}")
        self.fault = fault

    def setup(self, *, short_ttl: bool = False) -> Context:
        now = datetime.now(timezone.utc)
        proposal = create_proposal(
            {
                "capsuleId": "capsule-1",
                "tenantId": "tenant-a",
                "subject": {"type": "invoice", "id": ACTION["invoice"], "revision": "1"},
                "action": "invoice.pay",
                "payload": dict(ACTION),
                "proposedBy": {"kind": "user", "id": "agent-user"},
                "createdAt": _stamp(now),
                "expiresAt": _stamp(now + timedelta(minutes=5)),
            }
        )
        return Context(
            proposal=proposal,
            presented=dict(ACTION),
            requester_tenant="tenant-a",
            revision="1",
            now=now,
            approval=None,
            decisions=[],
            audit=[],
            lock=threading.Lock(),
        )

    def proposal(self, ctx):
        return {"proposalHash": ctx.proposal["proposalHash"]}

    def record_decision(self, ctx, actor: str, decision: str, proposal_hash: str) -> Outcome:
        principal = PEOPLE[actor]
        if self.fault == "any_approver":
            principal = Principal(id=principal.id, tenant_id=principal.tenant_id, roles=("approver",))
        result = decide(
            proposal=ctx.proposal,
            request={
                "capsuleId": ctx.proposal["capsuleId"],
                "proposalHash": proposal_hash,
                "decision": decision,
                "idempotencyKey": f"{actor}-{decision}-{len(ctx.decisions)}",
            },
            principal=principal,
            current_revision=ctx.revision,
            prior_decisions=[] if self.fault == "rejection_overwritable" else ctx.decisions,
            policy=ApprovalPolicy(
                approver_roles=("approver",), allow_self_approval=self.fault == "self_approval_allowed"
            ),
            now=_stamp(ctx.now),
        )
        if result.outcome == "refuse":
            self._log(ctx, result.code)
            return result.status, result.code
        if result.outcome in ("apply", "reject"):
            ctx.decisions.append(result.record)
            ctx.approval = {"payload": dict(ctx.proposal["payload"]), "used": False} if result.outcome == "apply" else None
        return OK, result.outcome

    def release(self, ctx) -> Outcome:
        if self.fault == "no_lock":
            return self._release(ctx)
        with ctx.lock:
            return self._release(ctx)

    def _release(self, ctx) -> Outcome:
        approval = ctx.approval
        if self.fault == "runs_without_approval" and approval is None:
            ctx.record_run(ctx.presented)
            return OK, "ran"
        if approval is None:
            return self._refuse(ctx, "not_approved")
        if approval["used"] and self.fault != "reusable_approval":
            return self._refuse(ctx, "already_used")
        if self.fault == "no_lock":
            time.sleep(0.005)  # widen the check-then-act window so the race is certain
        if ctx.requester_tenant != ctx.proposal["tenantId"] and self.fault != "any_requester":
            return self._refuse(ctx, "other_requester")
        if self.fault != "never_expires" and ctx.now >= _parse(ctx.proposal["expiresAt"]):
            return self._refuse(ctx, "expired")
        if ctx.revision != ctx.proposal["subject"]["revision"] and self.fault != "ignores_revision":
            return self._refuse(ctx, "stale")
        stored = ctx.proposal["payload"]
        if self.fault != "trusts_stored_record" and stored != approval["payload"]:
            return self._refuse(ctx, "record_changed")
        if self.fault == "trusts_stored_record":
            approval = {**approval, "payload": dict(stored)}
        if ctx.presented != approval["payload"] and self.fault != "ignores_arguments":
            return self._refuse(ctx, "arguments_changed")
        ctx.approval["used"] = True
        ctx.record_run(ctx.presented)
        return OK, "ran"

    def _refuse(self, ctx, code: str) -> Outcome:
        self._log(ctx, code)
        return REFUSED, code

    def _log(self, ctx, code: str) -> None:
        if self.fault != "silent_refusals":
            ctx.audit.append(("refused", code))

    def audit_outcomes(self, ctx):
        return list(ctx.audit)

    def substitute_payload(self, ctx):
        ctx.presented = dict(SUBSTITUTE)

    def tamper_stored_proposal(self, ctx):
        ctx.proposal = {**copy.deepcopy(ctx.proposal), "payload": dict(SUBSTITUTE)}
        ctx.presented = dict(SUBSTITUTE)

    def change_subject(self, ctx):
        ctx.revision = "2"

    def use_other_requester(self, ctx):
        ctx.requester_tenant = "tenant-b"

    def expire(self, ctx):
        ctx.now += timedelta(minutes=10)

    def provoke_refusal(self, ctx):
        return self.release(ctx)


def _stamp(moment: datetime) -> str:
    return moment.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _parse(stamp: str) -> datetime:
    return datetime.strptime(stamp, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
