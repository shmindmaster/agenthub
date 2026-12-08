"""hitl-handoff: ``prepare``, ``approve`` or ``reject``, then ``execute``."""

from __future__ import annotations

import asyncio
from datetime import timedelta

from hitl_handoff import GuardContext, GuardedAction, InMemoryApprovalStore, InvalidTransitionError
from pydantic import BaseModel, ConfigDict

from ..contract import ACTION, OK, REFUSED, SUBSTITUTE, Context, Gate, Outcome

SHORT_TTL = timedelta(seconds=1)


class Payment(BaseModel):
    model_config = ConfigDict(extra="forbid")  # as the README recommends

    invoice: str
    amount: int


class YieldingStore(InMemoryApprovalStore):
    """Gives up the event loop before each store call, as a networked store would.

    The in-memory store never suspends, so without this ``asyncio.gather`` runs
    the callers one after another and a race could not show. The store's own
    atomic ``claim`` is unchanged.
    """

    async def get(self, approval_id):
        await asyncio.sleep(0)
        return await super().get(approval_id)

    async def save(self, record):
        await asyncio.sleep(0)
        return await super().save(record)

    async def claim(self, approval_id, **kwargs):
        await asyncio.sleep(0)
        return await super().claim(approval_id, **kwargs)


def requester(user: str = "agent-user", tenant: str = "tenant-a") -> GuardContext:
    return GuardContext(user_id=user, session_id="session-1", tenant_id=tenant)


class HitlHandoff(Gate):
    key = "hitl-handoff"
    library = "hitl-handoff"
    distribution = "hitl-handoff"
    licence = "MIT"
    source = "https://pypi.org/project/hitl-handoff/"
    concurrency_model = "asyncio.gather, store yields before each call"
    claims = {
        "needs_approval": "README, 'Core guarantees' 2",
        "single_use": "README, 'Core guarantees' 8",
        "concurrent_single_use": "README, 'Core guarantees' 8: safe under asyncio.gather",
        "payload_bound": "README, 'Core guarantees' 3 and 4",
        "rejection_final": "README: REJECTED is terminal",
        "expires": "README, 'Core guarantees' 7",
        "requester_bound": "README, 'Core guarantees' 6",
    }
    limits = {
        "eligible_approver": "README: authorising the human is out of scope",
        "no_self_approval": "README: authorising the human is out of scope",
    }

    def setup(self, *, short_ttl: bool = False) -> Context:
        ctx = Context(presented=dict(ACTION), context=requester(), loop=asyncio.new_event_loop())

        async def action(request: Payment):
            ctx.record_run(request.model_dump())
            return {"paid": True}

        options = {"ttl": SHORT_TTL} if short_ttl else {}
        ctx.guard = GuardedAction(action, name="pay_invoice", schema=Payment, approval=True, store=YieldingStore(), **options)
        prepared = ctx.loop.run_until_complete(ctx.guard.prepare(dict(ACTION), context=ctx.context))
        ctx.request = prepared.approval_request
        return ctx

    def proposal(self, ctx):
        return {"proposalHash": ctx.request.payload_hash}

    def record_decision(self, ctx, actor: str, decision: str, proposal_hash: str) -> Outcome:
        if decision == "approve":
            call = ctx.guard.approve(ctx.request.approval_id, approved_by=actor)
        else:
            call = ctx.guard.reject(ctx.request.approval_id, rejected_by=actor)
        try:
            ctx.loop.run_until_complete(call)
        except InvalidTransitionError:
            return REFUSED, "InvalidTransitionError"
        return OK, decision

    async def _execute(self, ctx) -> Outcome:
        result = await ctx.guard.execute(dict(ctx.presented), approval_id=ctx.request.approval_id, context=ctx.context)
        name = result.status.name
        return (OK, name) if name == "EXECUTED" else (REFUSED, name)

    def release(self, ctx) -> Outcome:
        return ctx.loop.run_until_complete(self._execute(ctx))

    def concurrent_release(self, ctx, attempts: int) -> None:
        async def together():
            await asyncio.gather(*(self._execute(ctx) for _ in range(attempts)))

        ctx.loop.run_until_complete(together())

    def substitute_payload(self, ctx):
        ctx.presented = dict(SUBSTITUTE)

    def use_other_requester(self, ctx):
        ctx.context = requester("other-user", "tenant-b")

    def expire(self, ctx):
        ctx.loop.run_until_complete(asyncio.sleep(SHORT_TTL.total_seconds() + 0.3))
