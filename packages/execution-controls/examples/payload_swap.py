#!/usr/bin/env python3
"""An agent proposes a refund, a person approves it, the agent then changes the
amount. The changed refund is refused. Exits non-zero if any step behaves
differently. Same story as payload-swap.mjs, with the same hashes."""

import sys
from pathlib import Path

try:
    from approval_capsule import (
        ApprovalPolicy, Principal, create_proposal, create_receipt, decide, proposal_hash_of, verify_chain,
    )
except ImportError:  # a clone without the package installed
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "python"))
    from execution_controls import (
        ApprovalPolicy, Principal, create_proposal, create_receipt, decide, proposal_hash_of, verify_chain,
    )

NOW = "2026-01-15T10:05:00Z"

# What the server holds. The agent can write to store["proposal"]; it cannot
# write to the approval, which carries the hash the person was shown.
store = {"proposal": None, "revision": 7, "decisions": [], "receipts": [], "refunds": []}
reviewer = Principal(id="dana", tenant_id="acme", roles=("approver",))  # from the session


def check(condition, what):
    if not condition:
        raise SystemExit(f"demo failed: {what}")


def execute(approval):
    stored = store["proposal"]
    result = decide(
        proposal=stored,
        request=approval,
        principal=reviewer,
        current_revision=store["revision"],
        prior_decisions=store["decisions"],
        policy=ApprovalPolicy(approver_roles=("approver",)),
        now=NOW,
    )
    if result.outcome == "apply":
        store["refunds"].append(stored["payload"])  # the verified payload, not anything the agent says now
        store["decisions"].append(result.record)
        store["revision"] += 1
    previous = store["receipts"][-1] if store["receipts"] else None
    outcome = {"status": "refused", "code": result.code} if result.outcome == "refuse" else {"status": "succeeded"}
    store["receipts"].append(
        create_receipt(
            {
                "receiptId": f"receipt-{len(store['receipts']) + 1}",
                "tenantId": "acme",
                "occurredAt": NOW,
                "kind": "decision",
                "engine": "human",
                "input": {"hash": approval["proposalHash"]},
                "outcome": outcome,
            },
            previous,
        )
    )
    return result


def short(value):
    return f"{value[:19]}..."


proposal = create_proposal(
    {
        "capsuleId": "cap-1",
        "tenantId": "acme",
        "subject": {"type": "order", "id": "order-1042", "revision": 7},
        "action": "order.refund",
        "payload": {"amount": "40.00", "currency": "USD", "payTo": "card-on-file"},
        "proposedBy": {"kind": "agent", "id": "support-agent"},
        "createdAt": "2026-01-15T10:00:00Z",
    }
)
store["proposal"] = proposal
print("1. The agent proposes order.refund")
print(f"   {proposal['payload']}")

approval = {"proposalHash": proposal["proposalHash"], "decision": "approve", "idempotencyKey": "approval-1"}
print(f"2. Dana reads it and approves {short(approval['proposalHash'])}")

print("3. Before it runs, the agent edits the stored amount to 4000.00")
store["proposal"] = {**proposal, "payload": {**proposal["payload"], "amount": "4000.00"}}
edited = execute(approval)
check(edited.code == "proposal_tampered", "edited payload was not refused")
print(f"   REFUSED {edited.status} {edited.code}: {edited.message}")

print("4. It recomputes the hash so the record looks consistent")
store["proposal"] = {**store["proposal"], "proposalHash": proposal_hash_of(store["proposal"])}
rehashed = execute(approval)
check(rehashed.code == "proposal_hash_mismatch", "rehashed payload was not refused")
print(f"   REFUSED {rehashed.status} {rehashed.code}: {rehashed.message}")

print("5. The stored proposal is restored, and the one Dana approved runs")
store["proposal"] = proposal
applied = execute(approval)
check(applied.outcome == "apply", "approved proposal did not apply")
print(f"   APPLIED: refunded {store['refunds'][-1]['amount']} {store['refunds'][-1]['currency']}")

print("6. The same approval is sent again")
check(execute(approval).outcome == "replay", "second send was not a replay")
print("   REPLAY: nothing happens a second time")

check([refund["amount"] for refund in store["refunds"]] == ["40.00"], "wrong refunds")
check(verify_chain(store["receipts"]) == {"ok": True, "brokenAt": -1}, "chain did not verify")
forged = [{**r, "outcome": {"status": "succeeded"}} if i == 0 else r for i, r in enumerate(store["receipts"])]
check(not verify_chain(forged)["ok"], "forged chain verified")

print()
print(f"Refunds made: {len(store['refunds'])}, for 40.00 USD.")
print(f"Receipts: {len(store['receipts'])}, chain verified. Rewriting the first refusal as a success breaks it.")
