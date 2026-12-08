"""once-gate: approvals through its CLI, execution through ``Gate.run``."""

from __future__ import annotations

import contextlib
import io
import json
import time

from oncegate import ApprovalRequired, Gate as Oncegate, Indeterminate, action_hash
from oncegate.cli import main as oncegate_cli

from ..contract import ACTION, OK, REFUSED, SUBSTITUTE, UNSUPPORTED, Context, Gate, Outcome, run_together, scratch

TOOL = "pay_invoice"
SHORT_TTL_SECONDS = 1.08


class OnceGate(Gate):
    key = "once-gate"
    library = "once-gate"
    distribution = "once-gate"
    licence = "MIT"
    source = "https://github.com/feenmile/once-gate"
    claims = {
        "needs_approval": "README, 'Exact-content human approval'",
        "single_use": "README: approvals are single use; actions run at most once",
        "concurrent_single_use": "README and store: one winner per key across threads and processes",
        "payload_bound": "README: approval bound to the action hash of the full arguments",
        "expires": "README: approvals are time-limited, 24 h by default",
        "refusal_recorded": "README: ledger receipts, refusals recorded too",
    }

    limits = {
        "no_self_approval": "README says the tool channel cannot approve, and calls the human check a speed bump, "
        "not an identity check. Not tested",
    }

    def setup(self, *, short_ttl: bool = False) -> Context:
        folder = scratch("oncegate-")
        ctx = Context(db=folder / "claims.db", ledger=folder / "ledger.jsonl", presented=dict(ACTION), short_ttl=short_ttl)
        ctx.gate = self._open(ctx)
        return ctx

    def _open(self, ctx) -> Oncegate:
        return Oncegate(ctx.db, ledger=ctx.ledger, require_approval={TOOL})

    def proposal(self, ctx):
        return {"proposalHash": action_hash(TOOL, ACTION)}

    def record_decision(self, ctx, actor: str, decision: str, proposal_hash: str) -> Outcome:
        if decision != "approve":
            return UNSUPPORTED, "no reject operation"
        argv = ["approve", "--db", str(ctx.db), "--tool", TOOL, "--args-json", json.dumps(ACTION), "--i-am-a-human"]
        if ctx.short_ttl:
            argv += ["--ttl-hours", str(SHORT_TTL_SECONDS / 3600)]
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = oncegate_cli(argv)
        return (OK, "approved") if code == 0 else (REFUSED, output.getvalue().strip().splitlines()[-1])

    def release(self, ctx, gate: Oncegate | None = None) -> Outcome:
        arguments = dict(ctx.presented)

        def action():
            ctx.record_run(arguments)
            return {"paid": True}

        try:
            (gate or ctx.gate).run(TOOL, action, arguments)
        except ApprovalRequired:
            return REFUSED, "APPROVAL_REQUIRED"
        except Indeterminate:
            return REFUSED, "INDETERMINATE"
        return OK, "ran or replayed the stored result"

    def concurrent_release(self, ctx, attempts: int) -> None:
        gates = [self._open(ctx) for _ in range(attempts)]  # one connection per caller, like separate processes
        run_together([lambda gate=gate: self.release(ctx, gate) for gate in gates])
        for gate in gates:
            gate.store.close()

    def substitute_payload(self, ctx):
        ctx.presented = dict(SUBSTITUTE)

    def expire(self, ctx):
        time.sleep(SHORT_TTL_SECONDS + 0.3)

    def provoke_refusal(self, ctx):
        return self.release(ctx)

    def audit_outcomes(self, ctx):
        if not ctx.ledger.exists():
            return []
        records = [json.loads(line) for line in ctx.ledger.read_text(encoding="utf-8").splitlines()]
        return [("refused", record["reason"]) for record in records if record["decision"] == "refused"]
