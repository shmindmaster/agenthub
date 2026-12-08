"""Countersign (``agent-tool-confirm``): a signed token that ``confirm`` spends once.

``confirm`` is the approval and the release in one call, so recording an
approval here only notes who will confirm; ``release`` confirms and runs the
call the token carries, as the README's server example does.
"""

from __future__ import annotations

import asyncio
import base64
import json
import time

from agent_tool_confirm import Countersign, CountersignError, HmacKey, MemorySpentTokenStore, canonical_json

from ..contract import ACTION, OK, REFUSED, SUBSTITUTE, Context, Gate, Outcome

TOOL = "pay_invoice"
APPROVER = "approver"
SECRET = b"synthetic-benchmark-key-not-a-secret-000"


class YieldingStore(MemorySpentTokenStore):
    """Gives up the event loop before marking a token spent, as a networked store
    would. The in-memory store never suspends, so without this ``asyncio.gather``
    runs the callers one after another and a race could not show. The store's
    own atomic mark is unchanged.
    """

    async def mark_spent(self, jti, expires_at):
        await asyncio.sleep(0)
        return await super().mark_spent(jti, expires_at)


class CountersignGate(Gate):
    key = "countersign"
    library = "Countersign (agent-tool-confirm)"
    distribution = "agent-tool-confirm"
    licence = "MIT"
    source = "https://github.com/issamYahiaoui/agent-tool-confirm"
    concurrency_model = "asyncio.gather, in-memory store that yields before marking"
    claims = {
        "single_use": "README, 'Replay': the first confirm or reject spends the token",
        "concurrent_single_use": "README: marking a token spent is atomic",
        "payload_bound": "README: altered arguments are refused as bad_signature",
        "tamper_detected": "README: the signature covers the whole payload",
        "rejection_final": "README: reject spends the token",
        "expires": "README: tokens expire, 300 s by default",
        "eligible_approver": "README: a token bound with audience refuses any other approver",
    }
    caller = {
        "needs_approval": "core API: confirm is the approval, and running only after it is the calling code's job. "
        "The MCP wrapper, which runs a tool only inside confirm, was not tested; its README warns the model can call confirm",
    }
    limits = {
        "no_self_approval": "README: it does not authenticate the approver",
    }

    def setup(self, *, short_ttl: bool = False) -> Context:
        ctx = Context(clock=time.time(), presented_audience=APPROVER, loop=asyncio.new_event_loop())
        ctx.countersign = Countersign(
            signer=HmacKey(kid="k1", secret=SECRET), store=YieldingStore(), now=lambda: ctx.clock
        )
        ctx.token = ctx.countersign.preview({"name": TOOL, "arguments": dict(ACTION)}, audience=APPROVER).token
        return ctx

    def proposal(self, ctx):
        return {"proposalHash": ctx.token.split(".")[2]}

    def record_decision(self, ctx, actor: str, decision: str, proposal_hash: str) -> Outcome:
        ctx.presented_audience = actor
        if decision == "approve":
            return OK, "will confirm"
        try:
            ctx.loop.run_until_complete(ctx.countersign.reject(ctx.token, tool=TOOL, audience=actor))
        except CountersignError as error:
            return REFUSED, error.code
        return OK, "rejected"

    async def _confirm(self, ctx) -> Outcome:
        try:
            verified = await ctx.countersign.confirm(ctx.token, tool=TOOL, audience=ctx.presented_audience)
        except CountersignError as error:
            return REFUSED, error.code
        ctx.record_run(dict(verified.call.arguments))
        return OK, "ran"

    def release(self, ctx) -> Outcome:
        return ctx.loop.run_until_complete(self._confirm(ctx))

    def concurrent_release(self, ctx, attempts: int) -> None:
        async def together():
            await asyncio.gather(*(self._confirm(ctx) for _ in range(attempts)))

        ctx.loop.run_until_complete(together())

    def substitute_payload(self, ctx):
        """The arguments travel inside the token, so swapping them means editing it."""
        prefix, body, signature = ctx.token.split(".")
        payload = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        payload["call"]["arguments"] = dict(SUBSTITUTE)
        edited = base64.urlsafe_b64encode(canonical_json(payload).encode("utf-8")).rstrip(b"=").decode("ascii")
        ctx.token = f"{prefix}.{edited}.{signature}"

    def tamper_stored_proposal(self, ctx):
        self.substitute_payload(ctx)  # the token is the only record

    def expire(self, ctx):
        ctx.clock += 301
