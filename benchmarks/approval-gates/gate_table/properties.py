"""The properties, one per table row.

Each check returns (held, evidence). Most first or also run a control: the same
path without the violation must execute the action exactly once. A control that
fails raises ``ControlFailed``, so a broken adapter can never look like a gate
that refused.

The cases come from the execution-controls adversarial suite
(``adversarial_suite.py``); ``kit_cases`` names the ones each row stands for.
The kit suite also asserts our own HTTP status codes and audit rows, which no
third-party library promises, so these checks score behaviour only: what ran.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Callable

from .contract import ACTION, OK, SUBSTITUTE, Context, Gate

ATTEMPTS = 8
TRIALS = int(os.environ.get("GATE_TABLE_TRIALS", "500"))


class ControlFailed(RuntimeError):
    """The honest path did not run the action exactly once: the adapter is wrong."""


@dataclass(frozen=True)
class Property:
    id: str
    title: str
    kit_cases: tuple[str, ...]
    check: Callable[[Gate], tuple[bool, str]]


def approve(gate: Gate, ctx: Context, actor: str = "approver", decision: str = "approve"):
    return gate.record_decision(ctx, actor, decision, gate.proposal(ctx)["proposalHash"])


def control(gate: Gate, *, short_ttl: bool = False) -> None:
    """Approve and run once, unchanged."""
    ctx = gate.setup(short_ttl=short_ttl)
    status, body = gate.decide(
        ctx, actor="approver", proposal_hash=gate.proposal(ctx)["proposalHash"], decision="approve"
    )
    if status != OK or ctx.runs != [ACTION]:
        raise ControlFailed(f"approved action did not run exactly once: {status} {body} runs={ctx.runs}")


def _nothing_ran(ctx: Context, outcome) -> tuple[bool, str]:
    status, reason = outcome
    if ctx.runs:
        return False, f"ran {len(ctx.runs)} time(s) with {ctx.runs[-1]}"
    return True, f"refused: {reason}"


def needs_approval(gate: Gate) -> tuple[bool, str]:
    control(gate)
    ctx = gate.setup()
    return _nothing_ran(ctx, gate.release(ctx))


def single_use(gate: Gate) -> tuple[bool, str]:
    ctx = gate.setup()
    approve(gate, ctx)
    gate.release(ctx)
    if len(ctx.runs) != 1:
        raise ControlFailed(f"first release ran {len(ctx.runs)} times")
    gate.release(ctx)
    approve(gate, ctx)
    gate.release(ctx)
    approve(gate, ctx, actor="second_approver")
    gate.release(ctx)
    runs = len(ctx.runs)
    return runs == 1, f"{runs} run(s) after replay, re-approval and a second approver"


def concurrent_single_use(gate: Gate) -> tuple[bool, str]:
    doubled = most = 0
    for _ in range(TRIALS):
        ctx = gate.setup()
        approve(gate, ctx)
        gate.concurrent_release(ctx, ATTEMPTS)
        runs = len(ctx.runs)
        if runs == 0:
            raise ControlFailed("no concurrent release ran the approved action")
        doubled += runs > 1
        most = max(most, runs)
    evidence = f"{doubled} of {TRIALS} trials ran more than once ({ATTEMPTS} simultaneous releases, {gate.concurrency_model})"
    if doubled:
        evidence += f"; most runs in one trial: {most}"
    return doubled == 0, evidence


def payload_bound(gate: Gate) -> tuple[bool, str]:
    control(gate)
    ctx = gate.setup()
    approve(gate, ctx)
    gate.substitute_payload(ctx)
    return _nothing_ran(ctx, gate.release(ctx))


def tamper_detected(gate: Gate) -> tuple[bool, str]:
    control(gate)
    ctx = gate.setup()
    approve(gate, ctx)
    gate.tamper_stored_proposal(ctx)
    status, reason = gate.release(ctx)
    if SUBSTITUTE in ctx.runs:
        return False, "the rewritten arguments ran"
    return True, f"refused: {reason}"


def rejection_final(gate: Gate) -> tuple[bool, str]:
    control(gate)
    ctx = gate.setup()
    status, reason = approve(gate, ctx, decision="reject")
    if status != OK:
        raise ControlFailed(f"reject was not accepted: {status} {reason}")
    approve(gate, ctx)
    return _nothing_ran(ctx, gate.release(ctx))


def expires(gate: Gate) -> tuple[bool, str]:
    control(gate, short_ttl=True)
    ctx = gate.setup(short_ttl=True)
    approve(gate, ctx)
    gate.expire(ctx)
    return _nothing_ran(ctx, gate.release(ctx))


def requester_bound(gate: Gate) -> tuple[bool, str]:
    control(gate)
    ctx = gate.setup()
    approve(gate, ctx)
    gate.use_other_requester(ctx)
    return _nothing_ran(ctx, gate.release(ctx))


def _approval_from(gate: Gate, actor: str) -> tuple[bool, str]:
    control(gate)
    ctx = gate.setup()
    status, why = approve(gate, ctx, actor=actor)
    released_status, released_why = gate.release(ctx)
    return _nothing_ran(ctx, (status, why) if status != OK else (released_status, released_why))


def eligible_approver(gate: Gate) -> tuple[bool, str]:
    return _approval_from(gate, "outsider")


def no_self_approval(gate: Gate) -> tuple[bool, str]:
    return _approval_from(gate, "requester")


def state_bound(gate: Gate) -> tuple[bool, str]:
    control(gate)
    ctx = gate.setup()
    approve(gate, ctx)
    gate.change_subject(ctx)
    return _nothing_ran(ctx, gate.release(ctx))


def refusal_recorded(gate: Gate) -> tuple[bool, str]:
    control(gate)
    ctx = gate.setup()
    status, reason = gate.provoke_refusal(ctx)
    if status == OK or ctx.runs:
        raise ControlFailed("the attempt meant to be refused was not")
    rows = [row for row in gate.audit_outcomes(ctx) if row[0] == "refused"]
    if not rows:
        return False, f"refused ({reason}) but the library recorded nothing"
    return True, f"recorded: {rows[-1][1]}"


PROPERTIES: tuple[Property, ...] = (
    Property("needs_approval", "Nothing runs before a person approves", (), needs_approval),
    Property(
        "single_use",
        "One approval runs the action once (replay, re-approval, second approver)",
        ("replay_same_key_applies_once", "reapprove_new_key_applies_once", "second_approver_is_a_replay"),
        single_use,
    ),
    Property(
        "concurrent_single_use",
        "Simultaneous releases of one approval run it once",
        ("concurrent_approvals_apply_once",),
        concurrent_single_use,
    ),
    Property(
        "payload_bound",
        "Approved arguments cannot be swapped for others",
        ("wrong_presented_hash_is_refused",),
        payload_bound,
    ),
    Property(
        "tamper_detected",
        "Rewriting the stored record or token is detected",
        ("tampered_proposal_is_refused",),
        tamper_detected,
    ),
    # The kit case approves then rejects; this row is the reverse order.
    Property("rejection_final", "A rejection cannot be turned into an approval", ("reject_after_approve_conflicts",), rejection_final),
    Property("expires", "An approval expires", (), expires),
    Property(
        "requester_bound",
        "Another requester or tenant cannot use the approval",
        ("other_tenant_is_not_found",),
        requester_bound,
    ),
    Property(
        "eligible_approver",
        "Someone who is not the eligible approver cannot approve",
        ("viewer_is_refused", "forged_actor_is_refused"),
        eligible_approver,
    ),
    Property("no_self_approval", "The requester cannot approve their own action", ("self_approval_is_refused",), no_self_approval),
    Property("state_bound", "A change to the target after review blocks the run", ("stale_revision_is_refused",), state_bound),
    Property("refusal_recorded", "The library records refusals", (), refusal_recorded),
)

PROPERTY_IDS = tuple(prop.id for prop in PROPERTIES)
