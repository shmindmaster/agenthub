# approval-capsule

A person approves a change. The agent then edits it. `approval-capsule` refuses
the edited change, because the approval is bound to a hash of the exact payload,
record revision, tenant and proposer the person was shown.

TypeScript and Python, no runtime dependencies, Apache-2.0. Both languages give
the same hashes, so a proposal made in a Python service verifies in a
TypeScript one. In this repository it is the `execution-controls` kit.

## See it refuse

```bash
npx approval-capsule
```

```text
1. The agent proposes order.refund
   {"amount":"40.00","currency":"USD","payTo":"card-on-file"}
2. Dana reads it and approves sha256:...
3. Before it runs, the agent edits the stored amount to 4000.00
   REFUSED 409 proposal_tampered: The stored proposal no longer matches its hash.
4. It recomputes the hash so the record looks consistent
   REFUSED 409 proposal_hash_mismatch: The proposal changed after you reviewed it.
5. The stored proposal is restored, and the one Dana approved runs
   APPLIED: refunded 40.00 USD
6. The same approval is sent again
   REPLAY: nothing happens a second time
```

From a clone instead (Node 22.18+ or Python 3.11+), in this folder:

```bash
node examples/payload-swap.mjs
```

```bash
python examples/payload_swap.py
```

## Quickstart

```bash
npm install approval-capsule
```

```ts
import { createProposal, decide } from "approval-capsule";

// When the agent proposes: store this, and show the reviewer its payload.
const proposal = createProposal({
  capsuleId: "cap-1",
  tenantId: "acme",
  subject: { type: "order", id: "order-1042", revision: 7 },
  action: "order.refund",
  payload: { amount: "40.00", currency: "USD" }, // money travels as a string
  proposedBy: { kind: "agent", id: "support-agent" },
  createdAt: new Date().toISOString(),
});

// When the reviewer decides, in one transaction: load the proposal by tenant, lock
// the record, load the earlier decisions for this proposal and idempotency key, then:
const result = decide({
  proposal, // reloaded from your store
  request: { proposalHash: hashTheReviewerWasShown, decision: "approve", idempotencyKey },
  principal: { id: session.userId, tenantId: session.tenantId, roles: session.roles },
  currentRevision: order.revision,
  priorDecisions,
  policy: { approverRoles: ["approver"] },
  now: new Date().toISOString(),
});

if (result.outcome === "apply") {
  // Perform proposal.payload, never what the agent says now.
}
if (result.outcome === "apply" || result.outcome === "reject") {
  // Store result.record. Without it, a rejected proposal can be approved later.
}
// For every outcome, refusals included, store result.audit.
```

```bash
pip install approval-capsule
```

```python
from approval_capsule import ApprovalPolicy, Principal, create_proposal, decide
```

The Python functions are the snake_case forms (`create_proposal`, `decide`,
`create_receipt`, `verify_chain`); records are dicts with the same camelCase
keys as TypeScript.

## What it refuses

| Case | Code |
|---|---|
| The stored proposal was edited | `proposal_tampered` |
| The proposal was replaced after review | `proposal_hash_mismatch` |
| The record changed since the proposal was computed | `stale_proposal` |
| The approval arrived after the proposal expired | `proposal_expired` |
| The request names an actor other than the session's | `actor_mismatch` |
| The caller lacks an approver role, or approves their own proposal | `actor_not_authorized`, `self_approval_forbidden` |
| The caller is in another tenant | `capsule_not_found` |
| One idempotency key, two different requests | `idempotency_key_reused` |
| A different decision after one was made | `already_decided` |

The same decision sent twice returns `replay`, with no second side effect.

`createReceipt` and `verifyChain` keep a hash-chained record of each step. It is
designed to hold hashes and ids. Do not put prompt or document text in it:
nothing stops you.

## What it does not do

`decide` is a function, not a barrier. It protects only the path that calls it.

- An agent that can reach the payment API, the database or a shell by another
  route is not stopped.
- The approval must come from the person: an authenticated session and a request
  the agent cannot write. An agent holding an approver's session can approve.
- Self-approval is blocked for `user` proposers. Do not give an agent a
  principal with an approver role.
- Locking, the transaction and single-use consumption are yours to provide
  ([spec §5](spec/approval-capsule.md#5-applying)). The adversarial suite tests
  concurrent approvals only if your adapter sets `supportsConcurrency`
  (`supports_concurrency`), and it does not test how a background worker uses
  an approval.
- No signatures in v1. Anyone who can rewrite your store and every copy of the
  latest receipt hash can rebuild a chain. Keep an anchor outside it.
- It does not judge whether a change is a good idea, only whether it is the one
  that was approved.

## Check your own approval route

Implement the adapter against your real route and run the suite in your tests:
`assertAdversarialSuite(adapter)` in TypeScript,
`approval_capsule.adversarial_suite.assert_adversarial_suite(adapter)` in Python.
A route that trusts an actor in the body or forgets to audit a refusal fails a
named case. Set the concurrency flag to catch a missing lock too.

## Layout

Paths in the repository. The npm package carries the compiled TypeScript, the
demo, `spec/` and `schemas/`.

| Path | What |
|---|---|
| [`spec/approval-capsule.md`](spec/approval-capsule.md) | `approval-capsule/v1`, normative |
| [`spec/receipt.md`](spec/receipt.md) | `receipt/v1` and its OpenTelemetry GenAI span mapping, normative |
| `schemas/` | JSON Schemas for proposal, decision record, audit row, receipt |
| `vectors/` | Shared test vectors: canonical JSON, decision cases, a receipt chain with pinned span attributes |
| `ts/` | TypeScript implementation |
| `python/execution_controls/` | Python implementation (`opentelemetry-api` only for `emit_receipt_span`) |
| `*/adversarial-suite*` | The suite for your approval route |

The demo-side contract lives next door in `../demo-harness`.

## Vendoring instead of installing

Products that must not depend on a registry copy one language's files in:

1. Vendor from an AgentHub checkout:

   ```bash
   node packages/product/scripts/vendor-execution-controls.mjs --lang python --dest <repo>/apps/api/services/execution_controls
   node packages/product/scripts/vendor-execution-controls.mjs --lang ts --dest <repo>/server/lib/execution-controls --import-ext js
   ```

   This writes the files plus `KIT_MANIFEST.json`. Add
   `vendor-execution-controls.mjs --check --dest <dir>` (or an equivalent
   hash check in the product's own test runner) so an edited copy fails.

2. Wire the approval route as [spec §5](spec/approval-capsule.md#5-applying)
   says: tenant-scoped lookup, row lock, `decide`, then apply plus record plus
   audit row in one transaction, or the audit row alone.

3. Run the adversarial suite against the real route.

4. Emit a receipt for each model call, rule check and decision, and send it
   through the product's tracer with `emitReceiptSpan` / `emit_receipt_span`.

5. Show it: the approval card renders the payload, revision, evidence and the
   hash prefix; a refusal is a product state with a way forward; the engine
   badge says `rules` when no model ran.

## Changing the kit

Change the spec, both implementations and the vectors together, bump
`KIT_VERSION` in `ts/index.ts` and `python/execution_controls/__init__.py` and
the version in `package.json` and `python/pyproject.toml`, run
`../../tests/validate-kits.ps1`, then re-vendor into each adopter. A breaking
change to a hashed shape is a new version string (`approval-capsule/v2`), never
an edit to v1.
