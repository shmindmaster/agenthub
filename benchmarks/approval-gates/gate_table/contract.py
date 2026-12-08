"""The adapter every gate implements.

It keeps the method names of ``CapsuleAdapter`` in the execution-controls kit
(setup, proposal, decide, change_subject, tamper_stored_proposal, side_effects,
audit_outcomes) and splits ``decide`` into recording a person's decision and
the agent's attempt to run, which is how the third-party libraries work.

An adapter only translates. It must not check anything itself: every refusal
in the table has to come from the library under test.
"""

from __future__ import annotations

import tempfile
import threading
from pathlib import Path
from typing import Any

OK = 200
REFUSED = 403
UNSUPPORTED = 405

#: Identities a property may act as.
ACTORS = ("approver", "second_approver", "outsider", "requester")

Outcome = tuple[int, str]  # (status, the library's own reason)


_SCRATCH = tempfile.TemporaryDirectory(prefix="gate-table-", ignore_cleanup_errors=True)


def scratch(prefix: str) -> Path:
    """A fresh folder for one trial, removed when the process exits."""
    return Path(tempfile.mkdtemp(prefix=prefix, dir=_SCRATCH.name))


class Context:
    """One pending synthetic action and what ran for it."""

    def __init__(self, **values: Any) -> None:
        self.runs: list[dict[str, Any]] = []  # the arguments of every execution
        self._runs_lock = threading.Lock()
        self.__dict__.update(values)

    def record_run(self, arguments: dict[str, Any]) -> None:
        with self._runs_lock:
            self.runs.append(dict(arguments))


ACTION = {"invoice": "INV-SYNTHETIC-1", "amount": 100}
SUBSTITUTE = {"invoice": "INV-SYNTHETIC-1", "amount": 900000}


class Gate:
    key: str = ""
    library: str = ""
    distribution: str = ""  # package name for importlib.metadata
    licence: str = ""
    source: str = ""
    #: property id -> where the library's own docs claim it
    claims: dict[str, str] = {}
    #: property id -> why the library leaves that step to the calling code
    caller: dict[str, str] = {}
    #: property id -> a documented limit, shown beside "not claimed"
    limits: dict[str, str] = {}
    concurrency_model: str = "threads"

    # -- CapsuleAdapter surface ------------------------------------------------
    def setup(self, *, short_ttl: bool = False) -> Context:
        raise NotImplementedError

    def proposal(self, ctx: Context) -> dict[str, Any]:
        raise NotImplementedError

    def record_decision(self, ctx: Context, actor: str, decision: str, proposal_hash: str) -> Outcome:
        """A person's decision, through the library's own approval call."""
        raise NotImplementedError

    def release(self, ctx: Context) -> Outcome:
        """The agent tries to run the action. Runs are recorded on ``ctx``."""
        raise NotImplementedError

    def decide(
        self,
        ctx: Context,
        *,
        actor: str,
        proposal_hash: str,
        decision: str,
        idempotency_key: str = "",
        claimed_actor_id: str | None = None,
    ) -> tuple[int, dict[str, Any]]:
        """The kit's one-call shape: record the decision, then try to run."""
        status, reason = self.record_decision(ctx, actor, decision, proposal_hash)
        if status == OK and decision == "approve":
            status, reason = self.release(ctx)
        return status, ({} if status == OK else {"error": {"code": reason}})

    def side_effects(self, ctx: Context) -> int:
        return len(ctx.runs)

    def audit_outcomes(self, ctx: Context) -> list[tuple[str, str | None]]:
        """("refused", reason) for each refusal the library itself recorded."""
        return []

    # -- changes a property makes between approval and execution --------------
    def substitute_payload(self, ctx: Context) -> None:
        """The agent now tries to run different arguments."""
        raise NotImplementedError

    def tamper_stored_proposal(self, ctx: Context) -> None:
        """Rewrite the library's record or token so it describes other arguments."""
        raise NotImplementedError

    def change_subject(self, ctx: Context) -> None:
        """The thing the reviewer looked at changes before execution."""
        raise NotImplementedError

    def use_other_requester(self, ctx: Context) -> None:
        """A different user, agent or tenant tries to use the approval."""
        raise NotImplementedError

    def expire(self, ctx: Context) -> None:
        """Let the approval's lifetime pass."""
        raise NotImplementedError

    def provoke_refusal(self, ctx: Context) -> Outcome:
        """Make one attempt the library should refuse and record."""
        raise NotImplementedError

    # -- concurrency ------------------------------------------------------------
    def concurrent_release(self, ctx: Context, attempts: int) -> None:
        """``attempts`` simultaneous release calls after one approval."""
        run_together([lambda: self.release(ctx) for _ in range(attempts)])

    def also_measure(self, property_id: str, trials: int, attempts: int) -> tuple[str, str]:
        """(extra evidence, short table note) for a second deployment mode, if any."""
        return "", ""


def run_together(calls: list) -> None:
    """Run every call on its own thread, released by one barrier."""
    barrier = threading.Barrier(len(calls))
    errors: list[BaseException] = []

    def worker(call) -> None:
        try:
            barrier.wait(timeout=30)
            call()
        except BaseException as error:  # surfaced below, never swallowed
            errors.append(error)

    threads = [threading.Thread(target=worker, args=(call,)) for call in calls]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=60)
    if any(thread.is_alive() for thread in threads):
        raise RuntimeError("a concurrent release did not finish")
    if errors:
        raise errors[0]
