import test from 'node:test';
import assert from 'node:assert/strict';
import { runAcp } from './e2b-acp.mjs';

test('allow-once grants one request and cancels subsequent requests', async () => {
  let permission;
  const app = {
    onRequest(_method, handler) { permission = handler; return this; },
    onNotification() { return this; },
  };
  const methods = { client: { session: { requestPermission: 'permission', update: 'update' } }, agent: { initialize: 'initialize' } };
  const outcomes = [];
  class ACPAgent {
    async start() {}
    async stop() {}
    connection = { agent: { request: async () => {
      const request = { params: { options: [{ kind: 'allow_once', optionId: 'one' }] } };
      outcomes.push(await permission(request), await permission(request));
      return {};
    } } };
  }
  const Sandbox = { create: async () => ({ kill: async () => {} }) };
  await runAcp({ Sandbox, ACPAgent, client: () => app, methods, protocolVersion: 1, template: 'test', command: 'test', owner: 'test', allowOnce: true });
  assert.deepEqual(outcomes, [{ outcome: { outcome: 'selected', optionId: 'one' } }, { outcome: { outcome: 'cancelled' } }]);
});

test('workspace and vault authentication tokens cannot be forwarded', async () => {
  for (const name of ['E2B_API_KEY', 'OP_SERVICE_ACCOUNT_TOKEN', 'OP_CONNECT_TOKEN', 'OP_SESSION_test', 'VAULT_TOKEN', 'HC_VAULT_TOKEN']) {
    await assert.rejects(runAcp({ template: 'test', command: 'test', owner: 'test', envs: { [name]: 'secret' } }), /sandbox forwarding is prohibited/);
  }
});
