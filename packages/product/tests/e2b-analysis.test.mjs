import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, runAnalysis } from '../scripts/e2b-analysis.mjs';

test('runs scripts in one context, persists chart results, and terminates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'analysis-test-'));
  try {
    const first = join(root, 'first.py');
    const second = join(root, 'second.py');
    writeFileSync(first, 'x = 1');
    writeFileSync(second, 'x + 1');
    const context = { id: 'context-1' };
    const calls = [];
    let killed = false;
    const box = {
      sandboxId: 'test-sandbox',
      files: { write: async () => {} },
      createCodeContext: async () => context,
      runCode: async (code, opts) => {
        calls.push([code, opts.context]);
        return { results: [{ text: '2', chart: { type: 'bar' }, png: Buffer.from('image').toString('base64') }] };
      },
      kill: async () => { killed = true; },
    };
    const Sandbox = { create: async () => box };
    const output = join(root, 'out');
    const options = parseArgs(['--owner', 'product', '--script', first, '--script', second, '--output', output]);
    assert.equal(await runAnalysis(options, Sandbox), 0);
    assert.equal(calls.length, 2);
    assert.equal(calls[1][1], context);
    assert.equal(readFileSync(join(output, 'result-2.png'), 'utf8'), 'image');
    assert.equal(JSON.parse(readFileSync(join(output, 'results.json'))).executions[0].results[0].chart.type, 'bar');
    assert.equal(killed, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reports execution errors and still terminates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'analysis-test-'));
  try {
    const script = join(root, 'bad.py');
    writeFileSync(script, 'raise Exception()');
    let killed = false;
    const box = {
      sandboxId: 'test-sandbox', files: {},
      createCodeContext: async () => ({}),
      runCode: async () => ({ results: [], error: { name: 'Exception', value: 'failed' } }),
      kill: async () => { killed = true; },
    };
    const options = parseArgs(['--owner', 'product', '--script', script, '--output', join(root, 'out')]);
    assert.equal(await runAnalysis(options, { create: async () => box }), 1);
    assert.equal(killed, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
