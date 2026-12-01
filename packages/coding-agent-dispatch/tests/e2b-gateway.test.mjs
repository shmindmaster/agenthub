import test from 'node:test';
import assert from 'node:assert/strict';
import { callGatewayTool, withArchil, withGateway } from '../skills/dispatch/scripts/e2b-gateway.mjs';

test('gateway forwards only requested servers and closes after a failed operation', async () => {
  const events = [];
  const sandbox = { getMcpUrl: () => 'https://example.com/mcp', getMcpToken: async () => 'token', kill: async () => events.push('kill') };
  const Sandbox = { create: async (options) => { events.push(options); return sandbox; } };
  class Client {
    async connect(transport) { assert.equal(transport.options.requestInit.headers.Authorization, 'Bearer token'); }
    async close() { events.push('close'); }
  }
  class Transport { constructor(url, options) { this.options = options; } }
  await assert.rejects(withGateway({ Sandbox, Client, Transport, owner: 'demo', servers: { fetch: {} } }, async () => { throw new Error('work failed'); }), /work failed/);
  assert.deepEqual(events[0].mcp, { fetch: {} });
  assert.deepEqual(events.slice(1), ['close', 'kill']);
});

test('tool errors are surfaced', async () => {
  const client = { callTool: async () => ({ isError: true, content: [{ text: 'failed' }] }) };
  await assert.rejects(callGatewayTool(client, 'fetch-fetch', {}), /failed/);
});

test('Archil quotes arguments, passes token as environment and unmounts on failure', async () => {
  const commands = [];
  const sandbox = { commands: { run: async (command, options) => commands.push({ command, options }) } };
  await assert.rejects(withArchil({ sandbox, disk: 'org/disk', region: 'aws-us-east-1', token: 'secret', shared: true }, async () => { throw new Error('failed'); }), /failed/);
  assert.match(commands[1].command, /--shared$/);
  assert.equal(commands[1].options.envs.ARCHIL_MOUNT_TOKEN, 'secret');
  assert.ok(!commands[1].command.includes('secret'));
  assert.match(commands.at(-1).command, /^archil unmount /);
  await assert.rejects(withArchil({ sandbox, disk: 'd', region: 'r', token: 't', mountPath: '/home/user/../../etc' }, async () => {}), /path under/);
});
