// Cross-process ownership: two guard processes (one per agent host, or a host and a human on the
// command line) must agree on who owns a window. Each process is its own CuaGuard launched the way
// `createFromEnv` launches it: a shared lock directory and a controller identity bound at launch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CuaGuard, normalizeAllowlist } from './cua-guard.mjs';

// ---- fakes ------------------------------------------------------------------------------------
const FIXTURE_ALLOW = normalizeAllowlist({ schemaVersion: 1, apps: [{ exe: 'fixture.exe', versions: ['1.*'], classes: ['FixtureWnd'], actions: ['set_value', 'invoke'], status: 'qualified' }] });
const PID = 4242; const HWND = 1001; const SNAP = 's1abc'; const OTHER = 5000;

function makeProbe() {
  return {
    async snap() { return structuredClone({ fg: { hwnd: OTHER, pid: 9999, class: 'OtherWnd' }, cursor: { x: 10, y: 20 }, clip: 7, idleMs: 60000, windows: [{ hwnd: HWND, pid: PID, class: 'FixtureWnd', visible: true, topmost: false }, { hwnd: OTHER, pid: 9999, class: 'OtherWnd', visible: true, topmost: false }] }); },
    async describe(h) { return h === HWND ? { found: true, hwnd: HWND, pid: PID, class: 'FixtureWnd', exe: 'fixture.exe', version: '1.2.3' } : { found: true, hwnd: OTHER, pid: 9999, class: 'OtherWnd', exe: 'other.exe', version: '0.0.1' }; },
    async start() {}, async stop() {},
  };
}
function makeBackend(gate = {}) {
  const env = (data) => JSON.stringify({ version: '2.7', ok: true, command: 'x', data });
  const b = {
    calls: [], killed: 0,
    async verify() { return { ok: true }; },
    async run(argv) {
      b.calls.push(argv);
      if (argv[0] === 'snapshot' && gate.snapshot) await gate.snapshot;
      if (argv[0] === 'status') return { code: 0, pid: 777, stdout: env({ platform: 'windows', version: '1.4.0' }) };
      if (argv[0] === 'list-windows') return { code: 0, pid: 777, stdout: env({ windows: [{ id: 'w-1', pid: PID, hwnd: HWND, title: 't' }] }) };
      if (argv[0] === 'snapshot') return { code: 0, pid: 777, stdout: env({ app: 'fixture', snapshot_id: SNAP, tree: { role: 'window', children: [{ role: 'textfield', ref_id: `@${SNAP}:e1` }] } }) };
      return { code: 0, pid: 777, stdout: env({ action: argv[0], disposition: { delivery: 'delivered_verified', retry: 'unsafe' } }) };
    },
    async killAll() { b.killed++; return { killed: 0, remaining: 0 }; },
  };
  return b;
}
function processFor(agent, { lockDir, gate, launched = true } = {}) {
  const backend = makeBackend(gate);
  const g = new CuaGuard({ backend, probe: makeProbe(), allowlist: FIXTURE_ALLOW, lockDir, ...(launched ? { controller: agent } : {}) });
  return { g, backend, agent };
}
const tmpLocks = () => mkdtempSync(join(tmpdir(), 'cua-x-'));
const delayed = () => { let release; const gate = { snapshot: new Promise((r) => { release = r; }) }; return { gate, release: () => release() }; };
const snap = (agent_id) => ({ pid: PID, hwnd: HWND, window_id: 'w-1', agent_id });
const tick = () => new Promise((r) => setImmediate(r));

test('two server-mode guards: the second agent cannot snapshot or mutate a window the first holds', async () => {
  const lockDir = tmpLocks(); const a = processFor('a1', { lockDir }), b = processFor('a2', { lockDir });
  assert.equal((await a.g.handle('snapshot', snap('a1'))).status, 'OK');
  const s = await b.g.handle('snapshot', snap('a2'));
  assert.deepEqual([s.status, s.code, s.owner], ['BLOCKED', 'LEASE_CONFLICT', 'a1']);
  assert.equal(b.backend.calls.filter((c) => c[0] === 'snapshot').length, 0, 'the rival is denied before any backend action');
});

test('a server-mode guard and another guard process agree on the lease', async () => {
  const lockDir = tmpLocks(); const server = processFor('a1', { lockDir }), other = processFor('cli', { lockDir });
  assert.equal((await other.g.handle('snapshot', snap('cli'))).status, 'OK');
  const r = await server.g.handle('snapshot', snap('a1'));
  assert.deepEqual([r.status, r.code], ['BLOCKED', 'LEASE_CONFLICT']);
});

test('simultaneous acquisition by two processes yields exactly one owner', async () => {
  const lockDir = tmpLocks(); const { gate, release } = delayed();
  const a = processFor('a1', { lockDir, gate }), b = processFor('a2', { lockDir, gate });
  const ra = a.g.handle('snapshot', snap('a1')), rb = b.g.handle('snapshot', snap('a2'));
  await tick(); release();
  const [xa, xb] = await Promise.all([ra, rb]);
  const granted = [xa, xb].filter((x) => x.status === 'OK').length;
  const denied = [xa, xb].filter((x) => x.code === 'LEASE_CONFLICT').length;
  assert.deepEqual([granted, denied], [1, 1], `expected one owner and one denial, got ${JSON.stringify([xa.code, xb.code])}`);
});

test('a human takeover in one process fences every process and survives another process finishing a call', async () => {
  const lockDir = tmpLocks(); const { gate, release } = delayed();
  const a = processFor('a1', { lockDir, gate }), human = processFor('cli', { lockDir, launched: false });
  const inFlight = a.g.handle('snapshot', snap('a1'));
  await tick();
  const t = await human.g.handle('takeover', { agent_id: 'cli' });
  assert.equal(t.status, 'OK'); assert.equal(t.scope, 'all');
  release(); await inFlight.catch(() => {});
  const late = processFor('a3', { lockDir });
  const r = await late.g.handle('snapshot', snap('a3'));
  assert.equal(r.code, 'HUMAN_FENCE', 'the human fence outlives another process writing its state');
  assert.equal((await late.g.handle('release', { hwnd: HWND, agent_id: 'a3' })).code, 'HUMAN_FENCE', 'only a human can lift it');
});

test('a caller cannot act as another agent by naming it', async () => {
  const lockDir = tmpLocks(); const a = processFor('a1', { lockDir }), impostor = processFor('a2', { lockDir });
  assert.equal((await a.g.handle('snapshot', snap('a1'))).status, 'OK');
  const r = await impostor.g.handle('snapshot', { ...snap('a1') }); // the impostor names the owner
  assert.deepEqual([r.status, r.code], ['BLOCKED', 'LEASE_CONFLICT'], 'a tool argument must not grant another process the owner\'s lease');
  assert.equal((await impostor.g.handle('status', {})).identity_source, 'launch');
});

test('an agent can only stop itself: takeover from an agent never fences another controller\'s window', async () => {
  const lockDir = tmpLocks(); const a = processFor('a1', { lockDir }), b = processFor('a2', { lockDir });
  assert.equal((await a.g.handle('snapshot', snap('a1'))).status, 'OK');
  const t = await b.g.handle('takeover', { agent_id: 'b' });
  assert.equal(t.scope, 'own');
  assert.equal((await a.g.handle('status', {})).fences[HWND], undefined);
  assert.notEqual((await a.g.handle('snapshot', snap('a1'))).code, 'LEASE_CONFLICT', 'a1 keeps its own window');
});

test('a lease whose owning process died does not block the next controller', async () => {
  const lockDir = tmpLocks(); const a = processFor('a1', { lockDir });
  assert.equal((await a.g.handle('snapshot', snap('a1'))).status, 'OK');
  const f = join(a.g.store.dir('desktop'), `window%3A${HWND}.json`);
  const rec = JSON.parse(readFileSync(f, 'utf8')); rec.ownerPid = 99999999; rec.expiresAt = 0; writeFileSync(f, JSON.stringify(rec));
  const b = processFor('a2', { lockDir });
  assert.equal((await b.g.handle('snapshot', snap('a2'))).status, 'OK');
});

test('the hold of a dead owner blocks a rival for the bounded action window, then frees the window', async () => {
  const lockDir = tmpLocks(); const a = processFor('a1', { lockDir });
  assert.equal((await a.g.handle('snapshot', snap('a1'))).status, 'OK');
  // Simulate a crash mid-write: the lease record is held and the owner process is gone.
  const f = join(a.g.store.dir('desktop'), `window%3A${HWND}.json`);
  const rec = JSON.parse(readFileSync(f, 'utf8'));
  rec.held = true; rec.heldUntil = Date.now() + 60000; rec.ownerPid = 99999999; writeFileSync(f, JSON.stringify(rec));
  const b = processFor('a2', { lockDir });
  assert.equal((await b.g.handle('snapshot', snap('a2'))).code, 'LEASE_CONFLICT', 'while the action window is open, the rival waits instead of risking an orphaned mutation');
  rec.heldUntil = 0; writeFileSync(f, JSON.stringify(rec));
  assert.equal((await b.g.handle('snapshot', snap('a2'))).status, 'OK');
});

test('a write admitted before a human takeover is not sent to the backend', async () => {
  const lockDir = tmpLocks(); const a = processFor('a1', { lockDir }), human = processFor('cli', { lockDir, launched: false });
  const s = await a.g.handle('snapshot', snap('a1')); assert.equal(s.status, 'OK');
  await human.g.handle('takeover', { agent_id: 'cli' });
  const before = a.backend.calls.length;
  const w = await a.g.handle('invoke', { pid: PID, hwnd: HWND, snapshot_id: SNAP, ref: `@${SNAP}:e1`, agent_id: 'a1' });
  assert.equal(w.code, 'HUMAN_FENCE');
  assert.equal(a.backend.calls.filter((c) => c[0] === 'click').length, 0, 'nothing reached the backend');
  assert.equal(a.backend.calls.length, before);
});
