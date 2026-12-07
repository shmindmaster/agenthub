import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { downloadArtifacts, shouldPause } from '../skills/dispatch/e2b-session.mjs';

test('partial export can be retried without replacing a different destination', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agenthub-export-test-'));
  try {
    const files = { '/a': Buffer.from('first'), '/b': Buffer.from('second') };
    const box = {
      commands: { run: async command => {
        const name = command.match(/'([^']+)'/)[1];
        return { exitCode: 0, stdout: `${createHash('sha256').update(files[name]).digest('hex')}  ${name}` };
      } },
      files: { read: async name => files[name] },
    };
    const first = join(root, 'first');
    const collision = join(root, 'collision');
    const second = join(root, 'second');
    writeFileSync(collision, 'existing');
    await assert.rejects(downloadArtifacts(box, [['/a', first], ['/b', collision]]), /already exists/);
    assert.equal(readFileSync(first, 'utf8'), 'first');
    assert.equal(readFileSync(collision, 'utf8'), 'existing');
    assert.equal(shouldPause({ finish: true }, false), true);
    await downloadArtifacts(box, [['/a', first], ['/b', second]]);
    assert.equal(readFileSync(second, 'utf8'), 'second');
    assert.equal(shouldPause({ finish: true }, true), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
