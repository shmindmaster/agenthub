"""Gargoyle: the issuing service holds a call, an approver signs a grant, the
``Consumer`` honours receipt plus grant once. The service is driven in-process
with FastAPI's ``TestClient``, as its own tests do; the executor gets the grant
back from the service, which is the documented path.
"""

from __future__ import annotations

import hashlib
import uuid
from datetime import datetime, timedelta, timezone

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient
from gargoyle.approval import build_grant, sign_grant
from gargoyle.consumer import Consumer
from gargoyle.envelope import args_sha256
from gargoyle.issuer_service import build_issuer_app
from gargoyle.jws import encode
from gargoyle.policy import ELIGIBLE, Decision
from gargoyle.state import state_sha256

from ..contract import ACTION, OK, REFUSED, SUBSTITUTE, Context, Gate, Outcome, run_together

TARGET = "mcp://payments.example.test"
PIN = {"policy_id": "benchmark:hold-payments", "policy_sha256": "a" * 64}
TOOL = "pay_invoice"
AUDIENCE = "gargoyle-issuer"
REQUESTER = "agent-requester"
# The requester also holds a configured approver key, so only the
# self-approval rule can stop it releasing its own call.
APPROVER_IDS = {"approver": "approver-alice", "second_approver": "approver-bob", "requester": REQUESTER}


class HoldEverything:
    def pin(self):
        return PIN

    def decide(self, target_url, interaction):
        return Decision(ELIGIBLE, requires_approval=True)


def description(content: str) -> dict:
    data = content.encode("utf-8")
    return {"ref": "invoice/INV-SYNTHETIC-1", "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}


class Gargoyle(Gate):
    key = "gargoyle"
    library = "Gargoyle (gargoyle-receipts)"
    distribution = "gargoyle-receipts"
    licence = "Apache-2.0"
    source = "https://github.com/Elyon-Sol/Gargoyle"
    concurrency_model = "threads, one Consumer with its in-memory replay cache"
    claims = {
        "needs_approval": "README, 'Holds'",
        "single_use": "README, 'Single use'",
        "concurrent_single_use": "InMemoryReplayCache: single use within a process, thread pools included",
        "payload_bound": "README, 'Binding'",
        "tamper_detected": "README: receipts are Ed25519-signed",
        "rejection_final": "README: declined holds (issuing service; Consumer alone does not check)",
        "expires": "README, 'Expiry'",
        "requester_bound": "README, 'A principal'",
        "eligible_approver": "README, 'Holds': a grant signed under the approver's own key",
        "no_self_approval": "README, GARGOYLE_ALLOW_SELF_APPROVAL: refused by default (issuing service, matched on the approver "
        "key id or enrolled account; Consumer alone does not check)",
        "state_bound": "README, 'State binding'",
        "refusal_recorded": "README, GARGOYLE_LOG_JSON: one line per decision, refusals included (issuing service)",
    }

    def __init__(self) -> None:
        self.issuer = Ed25519PrivateKey.generate()
        self.idp = Ed25519PrivateKey.generate()
        self.approver_keys = {name: Ed25519PrivateKey.generate() for name in APPROVER_IDS.values()}
        self.approver_public = {name: key.public_key() for name, key in self.approver_keys.items()}

    def setup(self, *, short_ttl: bool = False) -> Context:
        ctx = Context(
            clock=datetime.now(timezone.utc),
            presented=dict(ACTION),
            principal=REQUESTER,
            state=description("amount due: 100"),
            events=[],
            declined=False,
        )
        app = build_issuer_app(
            policy=HoldEverything(),
            signing_key=self.issuer,
            key_id="issuer-1",
            idp_public_keys={"idp-1": self.idp.public_key()},
            approver_public_keys=self.approver_public,
            audience=AUDIENCE,
            now=lambda: ctx.clock,
            log_events=ctx.events.append,
        )
        ctx.client = TestClient(app)
        issued = ctx.client.post(
            "/issue",
            json={"target_url": TARGET, "tool": TOOL, "args": dict(ACTION), "state": ctx.state},
            headers=self._auth(ctx, REQUESTER),
        ).json()
        ctx.envelope = issued["envelope"]
        ctx.consumer = Consumer(
            target_id=TARGET,
            record=PIN,
            pinned_public_keys={"issuer-1": self.issuer.public_key()},
            approver_public_keys=self.approver_public,
        )
        return ctx

    def _auth(self, ctx, subject: str) -> dict:
        claims = {"sub": subject, "aud": AUDIENCE, "exp": int((ctx.clock + timedelta(minutes=30)).timestamp())}
        return {"Authorization": "Bearer " + encode(claims, self.idp, "idp-1")}

    def proposal(self, ctx):
        return {"proposalHash": ctx.envelope["decision_sha256"]}

    def record_decision(self, ctx, actor: str, decision: str, proposal_hash: str) -> Outcome:
        request_id = ctx.envelope["approval_request_id"]
        if decision == "reject":
            key_id = APPROVER_IDS[actor]
            body = ctx.client.post(
                "/decline", json={"approval_request_id": request_id}, headers=self._auth(ctx, key_id)
            ).json()
            return (OK, "declined") if body.get("declined") else (REFUSED, body.get("reason", "not declined"))
        if actor == "outsider":
            # Claims to be a configured approver but holds some other key.
            key_id, key = APPROVER_IDS["approver"], Ed25519PrivateKey.generate()
        else:
            key_id = APPROVER_IDS[actor]
            key = self.approver_keys[key_id]
        grant = build_grant(
            decision_sha256=proposal_hash,
            approval_request_id=request_id,
            grant_id=str(uuid.uuid4()),
            not_after=ctx.clock + timedelta(minutes=10),
        )
        poster = "outsider" if actor == "outsider" else key_id
        body = ctx.client.post("/grants", json=sign_grant(grant, key, key_id), headers=self._auth(ctx, poster)).json()
        return (OK, "granted") if body.get("accepted") else (REFUSED, body.get("reason", "not accepted"))

    def release(self, ctx) -> Outcome:
        reply = ctx.client.get(
            "/grants/" + ctx.envelope["approval_request_id"], headers=self._auth(ctx, ctx.principal)
        )
        grants = reply.json().get("grants") if reply.status_code == 200 else None
        return self._consume(ctx, grants or None)

    def _consume(self, ctx, grant) -> Outcome:
        arguments = dict(ctx.presented)
        call = {"tool": TOOL, "args": arguments, "principal": ctx.principal, "state_sha256": state_sha256(ctx.state)}
        verdict = ctx.consumer.check(ctx.envelope, call, grant=grant, now=ctx.clock)
        if not verdict.honored:
            return REFUSED, verdict.reason
        ctx.record_run(arguments)
        return OK, "ran"

    def concurrent_release(self, ctx, attempts: int) -> None:
        request_id = ctx.envelope["approval_request_id"]
        grant = ctx.client.get("/grants/" + request_id, headers=self._auth(ctx, ctx.principal)).json()["grant"]
        run_together([lambda: self._consume(ctx, grant) for _ in range(attempts)])

    def substitute_payload(self, ctx):
        ctx.presented = dict(SUBSTITUTE)

    def tamper_stored_proposal(self, ctx):
        envelope = dict(ctx.envelope)
        envelope["request_context"] = {**envelope["request_context"], "args_sha256": args_sha256(SUBSTITUTE)}
        ctx.envelope = envelope
        ctx.presented = dict(SUBSTITUTE)

    def change_subject(self, ctx):
        ctx.state = description("amount due: 100000")

    def use_other_requester(self, ctx):
        ctx.principal = "agent-someone-else"

    def expire(self, ctx):
        ctx.clock += timedelta(seconds=301)

    def provoke_refusal(self, ctx):
        return self.record_decision(ctx, "requester", "approve", ctx.envelope["decision_sha256"])

    def audit_outcomes(self, ctx):
        return [("refused", event["reason"]) for event in ctx.events if event["event"] in ("refused", "grant_refused")]
