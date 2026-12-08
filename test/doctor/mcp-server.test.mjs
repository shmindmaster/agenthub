// `agenthub mcp` must speak MCP over stdio, expose doctor as its only tool and
// answer from the home directory it was started in without writing anything.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const home = mkdtempSync(join(tmpdir(), 'agenthub-mcp-home-'));
after(() => rmSync(home, { recursive: true, force: true }));
const token = `ghp_${'a'.repeat(36)}`;
writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { demo: { command: 'node', args: ['demo.js'], env: { DEMO_TOKEN: token } } } }));

function converse(lines) {
  const input = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n';
  const result = spawnSync(process.execPath, [join(repoRoot, 'scripts', 'agenthub-cli.mjs'), 'mcp'], {
    cwd: home,
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' },
    input,
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim().split('\n').map((line) => JSON.parse(line));
}

const request = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });

test('initialize, list and call the doctor tool', () => {
  const replies = converse([
    request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }),
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    request(2, 'tools/list'),
    request(3, 'tools/call', { name: 'doctor', arguments: { hosts: ['claude'] } }),
  ]);
  assert.deepEqual(replies.map((r) => r.id), [1, 2, 3]);
  const version = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).version;
  assert.equal(replies[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(replies[0].result.serverInfo, { name: 'agenthub', version });
  assert.deepEqual(replies[1].result.tools.map((t) => t.name), ['doctor']);
  assert.equal(replies[1].result.tools[0].annotations.readOnlyHint, true);
  const report = replies[2].result.structuredContent;
  assert.equal(report.readOnly, true);
  assert.equal(report.network, 'none');
  assert.deepEqual(report.hosts.map((h) => h.id), ['claude']);
  assert.ok(!JSON.stringify(replies).includes(token), 'a secret value reached the client');
  assert.deepEqual(readdirSync(home), ['.claude.json']);
});

test('bad input gets a JSON-RPC error or a tool error, and the server keeps serving', () => {
  const replies = converse([
    'not json',
    request(1, 'no/such'),
    request(2, 'tools/call', { name: 'sync' }),
    request(3, 'tools/call', { name: 'doctor', arguments: { probeRemote: true } }),
    request(4, 'ping'),
  ]);
  assert.equal(replies[0].error.code, -32700);
  assert.equal(replies[1].error.code, -32601);
  assert.equal(replies[2].error.code, -32602);
  assert.equal(replies[3].result.isError, true);
  assert.match(replies[3].result.content[0].text, /unknown argument: probeRemote/);
  assert.deepEqual(replies[4].result, {});
});
