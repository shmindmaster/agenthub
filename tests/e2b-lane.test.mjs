import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentPlan, agentUsage, keySpend, parseArgs, parseTask, runLane, summarizeRoutes, summarizeTests } from '../scripts/e2b-lane.mjs';
import { createRelay, upstreamUrl } from '../scripts/e2b-lane-proxy.mjs';

const KEY = 'sk-lane-fake-key-for-tests-12345678WXYZ';
const BASE = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const required = ['--owner', 'abacare', '--repo', '.', '--base', 'origin/dev', '--branch', 'lane/abc-1', '--task', 'task.md', '--agent', 'codex', '--model', 'coding-economy', '--gateway-url', 'https://gateway.example/v1'];
const TASK = '# Lane D: fix two fixtures (Linear ABC-384)\n\n## Goal\nFix them.\n\n## Test\nRun in the sandbox:\n```\npytest tests/a.py -q\n```\n\n## Rules\n- none\n';

test('parses lane options and rejects unsafe or incomplete ones', () => {
  const options = parseArgs([...required, '--minutes', '45', '--test-minutes', '15']);
  assert.equal(options.agentVersion, '0.175.0');
  assert.equal(options.keyEnv, 'AGENTHUB_BUILDER_KEY');
  assert.equal(options.pr, true);
  assert.equal(parseArgs([...required, '--no-pr']).pr, false);
  assert.throws(() => parseArgs(required.slice(2)), /--owner/);
  assert.throws(() => parseArgs([...required, '--agent', 'droid']), /--agent/);
  assert.throws(() => parseArgs([...required, '--branch', 'a/../b']), /--branch/);
  assert.throws(() => parseArgs([...required, '--minutes', '500']), /--minutes/);
  assert.throws(() => parseArgs([...required, '--minutes', '20', '--test-minutes', '18']), /--test-minutes/);
  assert.throws(() => parseArgs([...required, '--gateway-url', 'gateway.example']), /gateway-url/);
  assert.throws(() => parseArgs([...required, '--key-env', 'not a name']), /--key-env/);
});

test('reads the title, issue key and test command from a task file', () => {
  assert.deepEqual(parseTask(TASK, 'D-fixture-failures-ABC-384.md'), { title: 'Lane D: fix two fixtures (Linear ABC-384)', issue: 'ABC-384', testCommand: 'pytest tests/a.py -q' });
  assert.equal(parseTask('# Untitled\n', 'X-thing-ABC-9.md').issue, 'ABC-9');
  assert.equal(parseTask('# Untitled\n').testCommand, null);
});

test('agent configs point at the in-sandbox relay with a placeholder key only', () => {
  const codex = agentPlan({ agent: 'codex', model: 'coding-economy', version: '0.175.0' });
  assert.match(codex.files[0][1], /base_url = "http:\/\/127\.0\.0\.1:4141\/v1"/);
  assert.match(codex.run, /LANE_RELAY_KEY=lane-relay-placeholder/);
  const opencode = agentPlan({ agent: 'opencode', model: 'glm-5.4', version: '2.5.0' });
  const config = JSON.parse(opencode.files[0][1]);
  assert.equal(config.provider.lane.options.baseURL, 'http://127.0.0.1:4141/v1');
  assert.equal(config.model, 'lane/glm-5.4');
  assert.deepEqual(config.enabled_providers, ['lane']);
  assert.match(opencode.install, /releases\/download\/v2\.5\.0\//);
});

test('summarizes served deployments, Azure hops, tests and token usage', () => {
  const routes = summarizeRoutes([
    JSON.stringify({ status: 200, deployment: 'coding-economy@go', cost: '0' }),
    JSON.stringify({ status: 200, deployment: 'coding-economy@go', cost: '0.001' }),
    JSON.stringify({ status: 200, deployment: 'azure-deepseek-v4.1-flash' }),
    JSON.stringify({ status: 429, deployment: null }),
    'not json',
  ].join('\n'));
  assert.deepEqual(routes.byDeployment, { 'coding-economy@go': 2, 'azure-deepseek-v4.1-flash': 1, '(none, HTTP 429)': 1 });
  assert.equal(routes.azureRequests, 1);
  assert.equal(routes.errorResponses, 1);
  assert.equal(routes.reportedCost, 0.001);
  assert.equal(summarizeTests('FAILED tests/a.py::t - boom\n3 passed, 1 failed in 2.0s\n', 1).ok, false);
  const passed = summarizeTests('....\n4 passed in 1.1s\n', 0);
  assert.equal(passed.ok, true);
  assert.equal(passed.passed, 4);
  assert.equal(passed.summary, '4 passed in 1.1s');
  assert.equal(agentUsage('codex', '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":3}}\nnoise').input, 10);
  assert.equal(agentUsage('opencode', '{"type":"step_finish","part":{"type":"step-finish","tokens":{"input":5,"output":2,"reasoning":1,"cache":{"read":3}},"cost":0}}').output, 3);
});

test('reads key spend from the gateway root, not the /v1 path', async () => {
  let seen;
  const spend = await keySpend('https://gateway.example/v1', KEY, async (url, init) => { seen = { url, auth: init.headers.authorization }; return { ok: true, json: async () => ({ info: { spend: 0.25 } }) }; });
  assert.equal(spend, 0.25);
  assert.equal(seen.url, 'https://gateway.example/key/info');
  assert.equal(seen.auth, `Bearer ${KEY}`);
});

test('the relay swaps in the key, records the serving deployment and never logs the key', async () => {
  assert.equal(upstreamUrl('https://gateway.example/v1', '/v1/responses').href, 'https://gateway.example/v1/responses');
  const dir = mkdtempSync(join(tmpdir(), 'lane-relay-'));
  const log = join(dir, 'route.jsonl');
  let receivedAuth;
  const upstream = createServer((req, res) => {
    receivedAuth = req.headers.authorization;
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json', 'x-litellm-model-id': 'coding-economy@go', 'x-litellm-response-cost': '0' }); res.end(`{"echo":"${req.headers.authorization}"}`); });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const relay = createRelay({ upstream: `http://127.0.0.1:${upstream.address().port}/v1`, key: KEY, log });
  await new Promise((r) => relay.listen(0, '127.0.0.1', r));
  try {
    const response = await fetch(`http://127.0.0.1:${relay.address().port}/v1/responses`, { method: 'POST', headers: { authorization: 'Bearer lane-relay-placeholder', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'coding-economy', input: 'hi' }) });
    assert.equal(response.status, 200);
    await response.text();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(receivedAuth, `Bearer ${KEY}`);
    const entry = JSON.parse(readFileSync(log, 'utf8').trim());
    assert.equal(entry.deployment, 'coding-economy@go');
    assert.equal(entry.model, 'coding-economy');
    assert.equal(readFileSync(log, 'utf8').includes(KEY), false);
  } finally {
    relay.close();
    upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a full lane keeps the key out of agent envs, output, the run record and the pull request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lane-run-'));
  const taskFile = join(dir, 'D-fixture-failures-ABC-384.md');
  writeFileSync(taskFile, TASK);
  const files = new Map();
  const runs = [];
  let agentDone = false;
  let fetched = false;
  let prBodyText = '';
  let killed = false;
  const respond = (cmd) => {
    if (cmd.includes('git init')) return { exitCode: 0, stdout: `${BASE}\n`, stderr: '' };
    if (cmd.includes('agent.out')) {
      agentDone = true;
      files.set('/home/user/lane/agent.out', `{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":40,"output_tokens":20}}\nleaked ${KEY}\n`);
      files.set('/home/user/lane/agent-last.txt', `Fixed both fixtures. The key was ${KEY}.`);
      files.set('/home/user/lane/route.jsonl', `${JSON.stringify({ status: 200, deployment: 'coding-economy@go', cost: '0' })}\n${JSON.stringify({ status: 200, deployment: 'coding-economy@go' })}\n`);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (cmd.includes('test.out')) { files.set('/home/user/lane/test.out', `2 passed in 0.5s ${KEY}\n`); return { exitCode: 0, stdout: '', stderr: '' }; }
    if (cmd.includes('rev-list --count')) return { exitCode: 0, stdout: agentDone ? '1\n' : '0\n', stderr: '' };
    if (cmd.includes('rev-parse HEAD')) return { exitCode: 0, stdout: `${HEAD}\n`, stderr: '' };
    if (cmd.includes('diff --name-only')) return { exitCode: 0, stdout: 'tests/a.py\n', stderr: '' };
    if (cmd.includes('bundle create')) { files.set('/home/user/lane/lane.bundle', 'BUNDLE'); return { exitCode: 0, stdout: '', stderr: '' }; }
    if (cmd.startsWith('sha256sum')) return { exitCode: 0, stdout: `${createHash('sha256').update('BUNDLE').digest('hex')}  x\n`, stderr: '' };
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const box = {
    sandboxId: 'sbx-test',
    files: {
      write: async (path, content) => { if (content && typeof content.destroy === 'function') { content.on('error', () => {}); content.destroy(); } files.set(path, typeof content === 'string' ? content : '<stream>'); },
      read: async (path, opts) => { if (!files.has(path)) throw new Error('missing'); return opts?.format === 'bytes' ? Buffer.from(files.get(path)) : files.get(path); },
    },
    commands: { run: async (cmd, opts = {}) => { runs.push({ cmd, opts }); return respond(cmd); } },
    kill: async () => { killed = true; },
  };
  const exec = (program, args) => {
    if (program === 'gh') {
      if (args[1] === 'list') return '';
      prBodyText = readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
      return 'https://github.com/example/sandbox/pull/9\n';
    }
    const rest = args.slice(2);
    const joined = rest.join(' ');
    if (joined.startsWith('rev-parse --verify --quiet')) throw new Error('no such ref');
    if (joined.startsWith('rev-parse --verify')) return BASE;
    if (joined.startsWith('rev-parse refs/heads')) return fetched ? HEAD : '';
    if (joined.startsWith('ls-remote')) return '';
    if (joined.startsWith('remote get-url')) return 'https://github.com/example/sandbox.git';
    if (joined === 'config user.name') return 'Lane Tester';
    if (joined === 'config user.email') return 'lane@example.com';
    if (rest[0] === 'bundle') { writeFileSync(rest[3], 'SOURCE'); return ''; }
    if (rest[0] === 'fetch') { fetched = true; return ''; }
    return '';
  };
  let spendCalls = 0;
  const fetchImpl = async () => ({ ok: true, json: async () => ({ info: { spend: spendCalls++ ? 0.01 : 0 } }) });
  const outText = [];
  const errText = [];
  const record = join(dir, 'record.json');
  try {
    const options = parseArgs([...required, '--repo', dir, '--task', taskFile, '--run-record', record]);
    const code = await runLane(options, { Sandbox: { create: async () => box }, env: { AGENTHUB_BUILDER_KEY: KEY }, out: (s) => outText.push(s), err: (s) => errText.push(s), exec, fetchImpl });
    assert.equal(code, 0);
    assert.equal(killed, true);
    const recordText = readFileSync(record, 'utf8');
    for (const [name, text] of [['run record', recordText], ['stdout', outText.join('')], ['stderr', errText.join('')], ['PR body', prBodyText]]) {
      assert.equal(text.includes(KEY), false, `${name} contains the key`);
    }
    const lane = JSON.parse(recordText).lane;
    assert.deepEqual(lane.routes.byDeployment, { 'coding-economy@go': 2 });
    assert.equal(lane.routes.azureRequests, 0);
    assert.equal(lane.tokens.input, 100);
    assert.equal(lane.committedBy, 'agent');
    assert.equal(lane.keySpend.delta, 0.01);
    assert.equal(lane.credential.last4, 'WXYZ');
    assert.equal(lane.pr.url, 'https://github.com/example/sandbox/pull/9');
    assert.match(prBodyText, /coding-economy@go ×2/);
    const withKey = runs.filter((r) => JSON.stringify(r).includes(KEY));
    assert.equal(withKey.length, 1);
    assert.match(withKey[0].cmd, /relay\.mjs/);
    assert.equal(withKey[0].opts.user, 'root');
    assert.equal([...files.values()].some((v) => String(v).includes(KEY) && !String(v).startsWith('{"type"') && !String(v).startsWith('Fixed') && !String(v).startsWith('2 passed')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
