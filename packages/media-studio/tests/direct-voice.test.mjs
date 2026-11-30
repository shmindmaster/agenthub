import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findDisclaimer } from '../kit/marketing/lib/direct-voice.mjs';

test('disclaimer and hedging phrases are found', () => {
  for (const t of [
    'We are not claiming it cures anything.', "We're not claiming that.", 'This is not legal advice.',
    'Every line passed the claim ledger check.', 'Claim verification is pending.', 'Disclaimer: results are illustrative.',
    'For informational purposes only.', 'Consult your attorney first.', 'It is not designed to replace your BCBA.',
    'This does not replace clinical judgment.', 'Not a substitute for supervision.', 'What it does not do: billing.', 'Results may vary.',
  ]) assert.ok(findDisclaimer(t), t);
});

test('direct product and rehearsal lines pass', () => {
  for (const t of [
    'Approve the claim in one click.', 'The system does not let a claim go out unsigned.', 'Submit the session note before noon.',
    'Anticipated Answer: I owned the cutover plan and we recovered in four minutes.', 'Open your queue and clear the first stalled request.',
  ]) assert.equal(findDisclaimer(t), null, t);
});
