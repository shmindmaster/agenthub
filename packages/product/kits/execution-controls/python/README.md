# approval-capsule (Python)

![The agent edits an approved $40 refund to $4,000 and is refused twice; the approved $40 runs once; a replay does nothing](https://raw.githubusercontent.com/shmindmaster/agenthub/main/packages/product/kits/execution-controls/docs/media/approval-capsule.gif)

A person approves a change. The agent then edits it. `approval-capsule` refuses
the edited change, because the approval is bound to a hash of the exact payload,
record revision, tenant and proposer the person was shown. No runtime
dependencies. The TypeScript package of the same name gives the same hashes.

```bash
pip install approval-capsule
```

```python
from approval_capsule import ApprovalPolicy, Principal, create_proposal, decide

# When the agent proposes: store this, and show the reviewer its payload.
proposal = create_proposal({
    "capsuleId": "cap-1",
    "tenantId": "acme",
    "subject": {"type": "order", "id": "order-1042", "revision": 7},
    "action": "order.refund",
    "payload": {"amount": "40.00", "currency": "USD"},  # money travels as a string
    "proposedBy": {"kind": "agent", "id": "support-agent"},
    "createdAt": "2026-01-15T10:00:00Z",
})

# The reviewer was shown proposal["proposalHash"]. Then the agent edits the amount.
tampered = {**proposal, "payload": {"amount": "4000.00", "currency": "USD"}}

result = decide(
    proposal=tampered,
    request={"proposalHash": proposal["proposalHash"], "decision": "approve", "idempotencyKey": "a-1"},
    principal=Principal(id="dana", tenant_id="acme", roles=("approver",)),  # from the session
    current_revision=7,
    prior_decisions=[],
    policy=ApprovalPolicy(approver_roles=("approver",)),
    now="2026-01-15T10:05:00Z",
)
print(result.outcome, result.code)  # refuse proposal_tampered
```

`decide` protects only the path that calls it. An agent with another route to
the same system is not stopped.

Specification, JSON Schemas, the full demo and the list of limits:
https://github.com/shmindmaster/agenthub/tree/main/packages/product/kits/execution-controls

---

**More tools for agents that act on real systems** (all Apache-2.0):
[AgentHub](https://github.com/shmindmaster/agenthub) keeps your coding agents on one standard ·
[faultplane](https://github.com/shmindmaster/faultplane) replays retries and timeouts in CI ·
[Heatlot](https://github.com/shmindmaster/heatlot) checks supplier certs with cited verdicts ·
[Torq](https://github.com/shmindmaster/torq) keeps SAP and Maximo in step with human approval ·
[ask-before-write](https://github.com/shmindmaster/agenthub/tree/main/packages/security/ask-before-write) ·
[approval-capsule](https://github.com/shmindmaster/agenthub/tree/main/packages/product/kits/execution-controls) ·
[replyonce](https://github.com/shmindmaster/faultplane/tree/main/packages/replyonce) ·
[subtext-scan](https://github.com/shmindmaster/faultplane/tree/main/packages/subtext-scan) ·
[prompt-safeguards](https://github.com/shmindmaster/faultplane/tree/main/packages/safeguards)
