import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInstructions, evaluate, parseVerdict } from '../kit/marketing/vision-qa.mjs';

const verdict = (issues) => parseVerdict(JSON.stringify({
  frames: [{ label: 'F01', issues }],
  overall: { summary: 'inspection complete' },
}));
const issue = (category, detail = 'visible') => ({
  category, severity: 'high', detail, evidence: 'F01 observable subject',
});

test('vision movie reviewer must not order blurring or ban realistic synthetic people and patients', () => {
  const text = buildInstructions({ spec: {
    product: 'Generic vision product', creativeMode: 'future-vision',
    beats: [{ narration: 'A family uses tomorrow’s technology.' }],
  }, brand: {}, ratio: '9x16' });
  assert.match(text, /Synthetic people of any age/);
  assert.match(text, /patients, clinicians/);
  assert.match(text, /Never flag them merely for appearing/);
  assert.doesNotMatch(text, /Report people-or-children \(high\)/);
});

test('vision movie with a family and an imagined screen does not fail simply because it is generated', () => {
  const spec = { creativeMode: 'future-vision' };
  const r = evaluate(verdict([
    issue('people-or-children', 'realistic fictional pediatric patient'),
  ]), { spec });
  assert.equal(r.ok, true, JSON.stringify(r.reasons));
  assert.equal(r.blocking, 0);
});
