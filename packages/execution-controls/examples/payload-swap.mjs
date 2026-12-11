#!/usr/bin/env node
// An agent proposes a refund, a person approves it, the agent then changes the
// amount. The changed refund is refused. Exits non-zero if any step behaves
// differently. In a clone it runs the TypeScript source (Node 22.18+); the
// installed package has only the compiled dist/.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

// Source first, so a stale build in a clone is never what gets demonstrated.
const source = new URL("../ts/index.ts", import.meta.url);
const kit = await import(existsSync(source) ? source.href : new URL("../dist/index.js", import.meta.url).href);
const { createProposal, proposalHashOf, decide, createReceipt, verifyChain } = kit;

const NOW = "2026-01-15T10:05:00Z";
const short = (hash) => `${hash.slice(0, 19)}...`;
const say = (line) => console.log(line);

// What the server holds. The agent can write to `store.proposal`; it cannot
// write to the approval, which carries the hash the person was shown.
const store = { proposal: null, revision: 7, decisions: [], receipts: [], refunds: [] };
const reviewer = { id: "dana", tenantId: "acme", roles: ["approver"] }; // from the session

function execute(approval) {
  const stored = store.proposal;
  const result = decide({
    proposal: stored,
    request: approval,
    principal: reviewer,
    currentRevision: store.revision,
    priorDecisions: store.decisions,
    policy: { approverRoles: ["approver"] },
    now: NOW,
  });
  if (result.outcome === "apply") {
    store.refunds.push(stored.payload); // the verified payload, not anything the agent says now
    store.decisions.push(result.record);
    store.revision += 1;
  }
  const previous = store.receipts.at(-1) ?? null;
  store.receipts.push(
    createReceipt(
      {
        receiptId: `receipt-${store.receipts.length + 1}`,
        tenantId: "acme",
        occurredAt: NOW,
        kind: "decision",
        engine: "human",
        input: { hash: approval.proposalHash },
        outcome: result.outcome === "refuse" ? { status: "refused", code: result.code } : { status: "succeeded" },
      },
      previous,
    ),
  );
  return result;
}

const proposal = createProposal({
  capsuleId: "cap-1",
  tenantId: "acme",
  subject: { type: "order", id: "order-1042", revision: 7 },
  action: "order.refund",
  payload: { amount: "40.00", currency: "USD", payTo: "card-on-file" },
  proposedBy: { kind: "agent", id: "support-agent" },
  createdAt: "2026-01-15T10:00:00Z",
});
store.proposal = proposal;
say("1. The agent proposes order.refund");
say(`   ${JSON.stringify(proposal.payload)}`);

const approval = { proposalHash: proposal.proposalHash, decision: "approve", idempotencyKey: "approval-1" };
say(`2. Dana reads it and approves ${short(approval.proposalHash)}`);

say("3. Before it runs, the agent edits the stored amount to 4000.00");
store.proposal = { ...proposal, payload: { ...proposal.payload, amount: "4000.00" } };
const edited = execute(approval);
assert.equal(edited.code, "proposal_tampered");
say(`   REFUSED ${edited.status} ${edited.code}: ${edited.message}`);

say("4. It recomputes the hash so the record looks consistent");
store.proposal = { ...store.proposal, proposalHash: proposalHashOf(store.proposal) };
const rehashed = execute(approval);
assert.equal(rehashed.code, "proposal_hash_mismatch");
say(`   REFUSED ${rehashed.status} ${rehashed.code}: ${rehashed.message}`);

say("5. The stored proposal is restored, and the one Dana approved runs");
store.proposal = proposal;
const applied = execute(approval);
assert.equal(applied.outcome, "apply");
say(`   APPLIED: refunded ${store.refunds.at(-1).amount} ${store.refunds.at(-1).currency}`);

say("6. The same approval is sent again");
const again = execute(approval);
assert.equal(again.outcome, "replay");
say("   REPLAY: nothing happens a second time");

assert.deepEqual(store.refunds.map((refund) => refund.amount), ["40.00"]);
assert.deepEqual(verifyChain(store.receipts), { ok: true, brokenAt: -1 });
const forged = store.receipts.map((receipt, index) => (index === 0 ? { ...receipt, outcome: { status: "succeeded" } } : receipt));
assert.equal(verifyChain(forged).ok, false);

say("");
say(`Refunds made: ${store.refunds.length}, for 40.00 USD.`);
say(`Receipts: ${store.receipts.length}, chain verified. Rewriting the first refusal as a success breaks it.`);
