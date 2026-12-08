"""delego: ``propose``, a person's ``decide``, then ``resolve`` releases the action."""

from __future__ import annotations

import threading
from pathlib import Path

from delego import config as delego_config
from delego import daemon as delego_daemon
from delego.client import DaemonClient
from delego.models import ProposedAction

from ..contract import ACTION, OK, REFUSED, SUBSTITUTE, Context, Gate, Outcome, run_together, scratch

POLICY = """\
version: 1
default: deny
rules:
  - name: pay-invoice
    decision: needs_approval
    match: { method: POST, host: api.example.test, path: /payments }
"""
INSTRUCTION = "Pay the synthetic invoice"
URL = "https://api.example.test/payments"


class Broker:
    def __init__(self, on_run):
        self.on_run = on_run

    def execute(self, action, **_):
        self.on_run(action.params)
        return {"paid": True}


def action_for(params) -> ProposedAction:
    return ProposedAction(INSTRUCTION, "POST", URL, dict(params))


def home_with_policy() -> Path:
    home = scratch("delego-")
    (home / "policy.yaml").write_text(POLICY, encoding="utf-8")
    return home


class Delego(Gate):
    key = "delego"
    library = "delego"
    distribution = "delego"
    licence = "Apache-2.0"
    source = "https://github.com/Delego-Dev/delego"
    concurrency_model = "threads, separate Firewall objects on one home, no daemon"
    claims = {
        "needs_approval": "README: needs_approval actions wait for a human",
        "single_use": "README, 'Key properties' 2: an approval releases its action exactly once",
        "concurrent_single_use": "README, 'Key properties' 2: exactly once",
        "payload_bound": "README, 'Key properties' 2: bound to one action fingerprint",
        "rejection_final": "CHANGELOG: concurrent decisions converge to one terminal status",
        "refusal_recorded": "CHANGELOG: every refusal and execution leaves a receipt",
    }

    limits = {
        "tamper_detected": "README claims a tamper-evident audit ledger; no claim found for the approval queue. Ledger not tested",
        "no_self_approval": "README says the proposing agent cannot approve over MCP, which is about the channel, not "
        "the approver's identity. Not tested",
    }

    def setup(self, *, short_ttl: bool = False) -> Context:
        home = home_with_policy()
        ctx = Context(home=home, presented=action_for(ACTION))
        ctx.firewall = self._open(ctx)
        ctx.approval_id = ctx.firewall.propose(ctx.presented).approval_id
        return ctx

    def _open(self, ctx):
        return delego_config.build_firewall(delego_config.Paths(ctx.home), broker=Broker(ctx.record_run))

    def proposal(self, ctx):
        return {"proposalHash": action_for(ACTION).fingerprint}

    def record_decision(self, ctx, actor: str, decision: str, proposal_hash: str) -> Outcome:
        wanted = "approved" if decision == "approve" else "denied"
        record = ctx.firewall.approvals.decide(ctx.approval_id, decision == "approve", approver=actor)
        return (OK, wanted) if record and record["status"] == wanted else (REFUSED, f"status is {record and record['status']}")

    def release(self, ctx, firewall=None) -> Outcome:
        decision = (firewall or ctx.firewall).resolve(ctx.approval_id, ctx.presented)
        return (OK, "ran") if decision.executed else (REFUSED, "; ".join(decision.reasons).split(":")[0])

    def concurrent_release(self, ctx, attempts: int) -> None:
        firewalls = [self._open(ctx) for _ in range(attempts)]
        run_together([lambda firewall=firewall: self.release(ctx, firewall) for firewall in firewalls])

    def also_measure(self, property_id: str, trials: int, attempts: int) -> tuple[str, str]:
        """The same race through ``delego daemon``, the library's single-writer mode."""
        if property_id != "concurrent_single_use":
            return "", ""
        home = home_with_policy()
        runs: dict[int, int] = {}
        lock = threading.Lock()

        def on_run(params):
            with lock:
                runs[params["trial"]] = runs.get(params["trial"], 0) + 1

        paths = delego_config.Paths(home)
        ready = threading.Event()
        threading.Thread(
            target=delego_daemon.serve, args=(paths,), kwargs={"broker": Broker(on_run), "ready": ready}, daemon=True
        ).start()
        if not ready.wait(timeout=30):
            raise RuntimeError("delego daemon did not start")
        client = DaemonClient(paths.socket)
        for trial in range(trials):
            params = {**ACTION, "trial": trial}
            approval_id = client.propose(INSTRUCTION, "POST", URL, params)["approval_id"]
            client.decide(approval_id, True, approver="approver")
            run_together(
                [lambda: DaemonClient(paths.socket).resolve(approval_id, INSTRUCTION, "POST", URL, params) for _ in range(attempts)]
            )
        if len(runs) != trials:
            raise RuntimeError(f"daemon trials that ran: {len(runs)} of {trials}")
        doubled = sum(count > 1 for count in runs.values())
        note = "no double run through `delego daemon`" if not doubled else "also through `delego daemon`"
        return f"Through `delego daemon`: {doubled} of {trials} trials ran more than once", note

    def substitute_payload(self, ctx):
        ctx.presented = action_for(SUBSTITUTE)

    def provoke_refusal(self, ctx):
        self.record_decision(ctx, "approver", "approve", "")
        self.substitute_payload(ctx)
        return self.release(ctx)

    def audit_outcomes(self, ctx):
        return [
            ("refused", receipt["reasons"][0].split(":")[0])
            for receipt in ctx.firewall.audit.tail(50)
            if receipt["outcome"] == "deny"
        ]
