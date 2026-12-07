import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, runCommand } from '../scripts/e2b-run.mjs';

test('parses commands, file transfers and rejects invalid lifetimes', () => {
  const options = parseArgs(['--owner', 'project', '--minutes', '5', '--put', 'local=/tmp/in', '--get', '/tmp/out=local', '--', 'echo', 'hello world']);
  assert.equal(options.command, "'echo' 'hello world'");
  assert.deepEqual(options.put, [['local', '/tmp/in']]);
  assert.deepEqual(options.get, [['/tmp/out', 'local']]);
  assert.equal(parseArgs(['--archive', '--owner', 'project', '--', 'true']).archive, true);
  assert.equal(parseArgs(['--openwiki', '--owner', 'project', '--', 'true']).openwiki, true);
  assert.throws(() => parseArgs(['--owner', 'project', '--minutes', 'NaN', '--', 'true']));
  assert.throws(() => parseArgs(['--owner', 'project', '--script', 'run.sh', '--', 'true']));
});

test('preserves command exit errors and surfaces transport failures', async () => {
  const failure = Object.assign(new Error('failed'), { name: 'CommandExitError', exitCode: 7 });
  assert.equal((await runCommand({ commands: { run: async () => { throw failure; } } }, 'false')).exitCode, 7);
  await assert.rejects(runCommand({ commands: { run: async () => { throw new Error('network'); } } }, 'true'), /network/);
});
