import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  CuaGuard, classifyTool, normalizeTool, normalizeAllowlist, loadAllowlist, writeAllowed, buildActionArgv, boundTree,
  overlayViolations, diffTelemetry, handleRpc, serveStdio, READ_TOOLS, WRITE_TOOLS, PINNED_BACKEND,
  OpenComputerUseBackend, OcuMcpClient, PINNED_OCU_BACKEND, OCU_FORCED_ENV, OCU_ALLOWED_TOOLS, checkOcuCall, parseOcuTree, createFromEnv,
} from './cua-guard.mjs';

// ---- fakes ------------------------------------------------------------------------------------
const FIXTURE_ALLOW = normalizeAllowlist({ schemaVersion: 1, apps: [{ exe: 'fixture.exe', versions: ['1.*'], classes: ['FixtureWnd'], actions: ['set_value', 'invoke', 'toggle', 'select', 'expand_collapse', 'scroll'], status: 'qualified' }] }, 'test');
const PID = 4242; const HWND = 1001; const SNAP = 's1abc';

function makeProbe(over = {}) {
  const state = {
    fg: { hwnd: 5000, pid: 9999, class: 'OtherWnd' }, cursor: { x: 10, y: 20 }, clip: 7, idleMs: 60000,
    windows: [{ hwnd: HWND, pid: PID, class: 'FixtureWnd', visible: true, topmost: false }, { hwnd: 5000, pid: 9999, class: 'OtherWnd', visible: true, topmost: false }],
    desc: { [HWND]: { found: true, hwnd: HWND, pid: PID, class: 'FixtureWnd', exe: 'fixture.exe', version: '1.2.3' } },
    ...over,
  };
  return { state, snaps: 0, async snap() { this.snaps++; return structuredClone({ fg: state.fg, cursor: state.cursor, clip: state.clip, idleMs: state.idleMs, windows: state.windows }); }, async describe(h) { return state.desc[h] ?? { found: false }; }, async stop() {} };
}
const env = (data) => JSON.stringify({ version: '2.7', ok: true, command: 'x', data });
function makeBackend(handler) {
  const b = {
    calls: [], children: 0, killed: 0, release: null, pendingResolvers: [],
    async verify() { return { ok: true }; },
    async run(argv, opts) {
      b.calls.push({ argv, stdin: opts?.stdin ?? null });
      const r = await handler(argv, opts, b);
      return { code: 0, pid: 777, ...r };
    },
    async killAll() { b.killed++; for (const r of b.pendingResolvers.splice(0)) r({ code: 1, stdout: '', stderr: 'killed', pid: 777, timedOut: false }); return { killed: 1, remaining: 0 }; },
  };
  return b;
}
const defaultHandler = async (argv) => {
  const c = argv[0];
  if (c === 'status') return { stdout: env({ platform: 'windows', version: '1.4.0' }) };
  if (c === 'list-windows') return { stdout: env({ windows: [{ id: 'w-1', pid: PID, hwnd: HWND, title: 't' }] }) };
  if (c === 'list-apps') return { stdout: env({ apps: [{ name: 'fixture', pid: PID }] }) };
  if (c === 'snapshot') return { stdout: env({ app: 'fixture', snapshot_id: SNAP, tree: { role: 'window', children: [{ role: 'textfield', ref_id: `@${SNAP}:e1` }, { role: 'button', ref_id: `@${SNAP}:e2` }] } }) };
  return { stdout: env({ action: c, disposition: { delivery: 'delivered_verified', retry: 'unsafe' } }) };
};
function guardWith(over = {}) {
  const probe = over.probe ?? makeProbe(); const backend = over.backend ?? makeBackend(defaultHandler);
  const g = new CuaGuard({ backend, probe, allowlist: FIXTURE_ALLOW, ...over });
  return { g, probe, backend };
}
const snapArgs = { pid: PID, hwnd: HWND, window_id: 'w-1', agent_id: 'a1' };
const act = (extra = {}) => ({ pid: PID, hwnd: HWND, snapshot_id: SNAP, ref: `@${SNAP}:e1`, agent_id: 'a1', ...extra });
async function snapshotted(over) { const x = guardWith(over); await x.g.handle('snapshot', snapArgs); return x; }

// ---- classification / default deny ----------------------------------------------------------------
test('pinned backend metadata is the verified v1.4.0 windows build', () => {
  assert.equal(PINNED_BACKEND.version, '1.4.0');
  assert.match(PINNED_BACKEND.exeSha256, /^[0-9a-f]{64}$/);
  assert.match(PINNED_BACKEND.archiveSha256, /^[0-9a-f]{64}$/);
});

test('allowed read tools classify as read, write tools as write', () => {
  for (const t of READ_TOOLS) assert.equal(classifyTool(t).kind, 'read', t);
  for (const t of WRITE_TOOLS) assert.equal(classifyTool(t).kind, 'write', t);
  assert.equal(normalizeTool('desktop-Set-Value'), 'set_value');
});

test('hard-blocked tools return BLOCKED/FOREGROUND_REQUIRED with side_effects none and never touch the backend', async () => {
  const names = ['focus-window', 'focus', 'bring_to_front', 'launch', 'close-app', 'minimize', 'maximize', 'restore', 'move-window', 'resize-window',
    'open-system-surface', 'clipboard-get', 'clipboard-set', 'clipboard-clear', 'clipboard_write', 'key', 'hotkey', 'mouse-click', 'mouse_move', 'drag', 'press',
    'type', 'click', 'cursor-overlay', 'desktop_focus_window', 'run_script', 'batch'];
  const { g, backend, probe } = guardWith();
  for (const n of names) {
    const r = await g.handle(n, { pid: PID, hwnd: HWND });
    assert.deepEqual([r.status, r.code, r.side_effects], ['BLOCKED', 'FOREGROUND_REQUIRED', 'none'], n);
  }
  assert.equal(backend.calls.length, 0);
  assert.equal(probe.snaps, 0);
});

test('unknown tools are default-deny with the same fail-closed envelope', async () => {
  const { g, backend } = guardWith();
  const r = await g.handle('totally_new_vendor_tool', {});
  assert.deepEqual([r.status, r.code, r.side_effects, r.reason], ['BLOCKED', 'FOREGROUND_REQUIRED', 'none', 'unknown_tool_default_deny']);
  assert.equal(backend.calls.length, 0);
});

test('forbidden arguments (headed, focus, coordinates, delivery_mode) are blocked before execution', async () => {
  const { g, backend } = guardWith();
  for (const bad of [{ headed: true }, { focus: true }, { x: 1, y: 2 }, { delivery_mode: 'foreground' }, { activate: true }, { coordinates: [1, 2] }]) {
    const r = await g.handle('list_windows', bad);
    assert.equal(r.status, 'BLOCKED'); assert.equal(r.code, 'FOREGROUND_REQUIRED'); assert.equal(r.reason, 'forbidden_argument');
  }
  const unknown = await g.handle('list_windows', { surprise: 1 });
  assert.equal(unknown.code, 'INVALID_ARGS');
  assert.equal(backend.calls.length, 0);
});

test('backend argv never contains --headed and every positional follows --', async () => {
  for (const tool of WRITE_TOOLS) {
    const argv = buildActionArgv(tool, { ref: '@s:e1', value: '--headed', mode: 'collapse', direction: 'up', amount: 99 }, 3000);
    assert.ok(!argv.slice(0, argv.indexOf('--')).some((a) => /^--?headed$/.test(a)), tool);
    assert.ok(argv.includes('--'), tool);
  }
  assert.deepEqual(buildActionArgv('scroll', { ref: '@s:e1', amount: 99 }, 1000).slice(-4), ['--amount', '20', '--', '@s:e1']);
});

// ---- read-only public default -----------------------------------------------------------------------
test('public default (no overlay allowlist) is read-only: tools/list hides writes and writes fail closed', async () => {
  const { g } = guardWith({ allowlist: { schemaVersion: 1, apps: [], capabilities: {} } });
  const names = g.tools().map((t) => t.name);
  for (const w of WRITE_TOOLS) assert.ok(!names.includes(w), w);
  for (const r of ['list_apps', 'list_windows', 'snapshot', 'status', 'cancel']) assert.ok(names.includes(r), r);
  await g.handle('snapshot', snapArgs);
  const r = await g.handle('set_value', act({ value: 'x' }));
  assert.deepEqual([r.status, r.code], ['BLOCKED', 'WRITE_NOT_ALLOWLISTED']);
});

test('missing allowlist file loads as empty; unknown schemaVersion fails before use', () => {
  assert.deepEqual(loadAllowlist(join(tmpdir(), 'does-not-exist-cua.json')).apps, []);
  assert.throws(() => normalizeAllowlist({ schemaVersion: 99, apps: [] }), /schemaVersion/);
});

test('allowlist matches exe + version pattern + class + action; non-qualified entries need qualification mode', () => {
  const a = normalizeAllowlist({ schemaVersion: 1, apps: [{ exe: 'Notepad.exe', versions: ['11.*'], classes: ['Notepad'], actions: ['set_value'], status: 'qualification' }] });
  const d = { exe: 'notepad.exe', version: '11.2.3', className: 'Notepad' };
  assert.equal(writeAllowed(a, d, 'set_value'), false);
  assert.equal(writeAllowed(a, d, 'set_value', { qualification: true }), true);
  assert.equal(writeAllowed(a, d, 'invoke', { qualification: true }), false);
  assert.equal(writeAllowed(a, { ...d, version: '10.0' }, 'set_value', { qualification: true }), false);
  assert.equal(writeAllowed(a, { ...d, className: 'Other' }, 'set_value', { qualification: true }), false);
});

test('window_screenshot is blocked until non-activation is verified, then runs into a guard-owned temp dir', async () => {
  const off = guardWith(); const r = await off.g.handle('window_screenshot', snapArgs);
  assert.deepEqual([r.status, r.code, r.side_effects], ['BLOCKED', 'UNVERIFIED_NONACTIVATING', 'none']);
  const dir = mkdtempSync(join(tmpdir(), 'cua-shot-'));
  const on = guardWith({ windowScreenshotVerified: true, screenshotDir: dir });
  const ok = await on.g.handle('window_screenshot', snapArgs);
  assert.equal(ok.status, 'OK'); assert.ok(ok.path.startsWith(dir));
  assert.deepEqual(on.backend.calls.at(-1).argv.slice(0, 2), ['screenshot', '--window-id']);
});

// ---- snapshot bounds + identity ------------------------------------------------------------------------
test('snapshot is window-id scoped, depth bounded and node bounded', async () => {
  const wide = { role: 'window', children: Array.from({ length: 50 }, (_, i) => ({ role: 'button', ref_id: `@${SNAP}:e${i}` })) };
  const backend = makeBackend(async (argv) => argv[0] === 'snapshot' ? { stdout: env({ snapshot_id: SNAP, tree: wide }) } : defaultHandler(argv));
  const { g } = guardWith({ backend, maxNodes: 10, maxDepth: 3 });
  const r = await g.handle('snapshot', { ...snapArgs, max_depth: 50, max_nodes: 5000 });
  assert.equal(r.status, 'OK'); assert.equal(r.data.bounded.truncated, true); assert.ok(r.data.bounded.nodes <= 10);
  const argv = backend.calls.find((c) => c.argv[0] === 'snapshot').argv;
  assert.equal(argv[argv.indexOf('--max-depth') + 1], '3'); assert.ok(argv.includes('--window-id'));
  assert.equal(boundTree({ role: 'a' }, 5).truncated, false);
});

test('pid/hwnd mismatch is rejected before any backend action', async () => {
  const { g, backend } = guardWith();
  const r = await g.handle('snapshot', { ...snapArgs, pid: PID + 1 });
  assert.deepEqual([r.status, r.code, r.side_effects], ['BLOCKED', 'PID_HWND_MISMATCH', 'none']);
  assert.equal(backend.calls.length, 0);
  const gone = await g.handle('snapshot', { ...snapArgs, hwnd: 31337 });
  assert.equal(gone.code, 'HWND_NOT_FOUND');
});

test('backend inventory pid/hwnd conflicts with caller are rejected', async () => {
  const backend = makeBackend(async (argv) => argv[0] === 'list-windows' ? { stdout: env({ windows: [{ id: 'w-1', pid: 1, hwnd: HWND }] }) } : defaultHandler(argv));
  const { g } = guardWith({ backend });
  assert.equal((await g.handle('snapshot', snapArgs)).code, 'PID_HWND_MISMATCH');
});

// ---- writes: pid+hwnd+snapshot_id ----------------------------------------------------------------------
test('allowlisted write needs pid+hwnd+snapshot_id and delivers via stdin, with identity verified', async () => {
  const { g, backend } = await snapshotted();
  const r = await g.handle('set_value', act({ value: 'secret text' }));
  assert.equal(r.status, 'OK'); assert.equal(r.verified_identity, true);
  const call = backend.calls.at(-1);
  assert.deepEqual(call.argv.slice(0, 1), ['set-value']); assert.ok(call.argv.includes('--stdin'));
  assert.equal(call.stdin, 'secret text'); assert.ok(!call.argv.includes('secret text'));
  for (const [tool, extra, cmd] of [['invoke', {}, 'click'], ['toggle', {}, 'toggle'], ['select', { value: 'a' }, 'select'], ['expand_collapse', { mode: 'collapse' }, 'collapse'], ['scroll', { direction: 'down' }, 'scroll']]) {
    const x = await g.handle(tool, act(extra)); assert.equal(x.status, 'OK', tool); assert.equal(backend.calls.at(-1).argv[0], cmd);
  }
});

test('writes without required identity fields are rejected', async () => {
  const { g, backend } = await snapshotted(); const n = backend.calls.length;
  for (const drop of ['pid', 'hwnd', 'snapshot_id']) {
    const a = act({ value: 'v' }); delete a[drop];
    const r = await g.handle('set_value', a);
    assert.equal(r.code, 'INVALID_ARGS', drop); assert.equal(r.side_effects, 'none');
  }
  assert.equal(backend.calls.length, n);
});

test('write rejects unknown snapshot, mismatched pid/hwnd, foreign ref, and changed window identity', async () => {
  const { g, probe, backend } = await snapshotted(); const n = backend.calls.length;
  assert.equal((await g.handle('invoke', act({ snapshot_id: 'nope', ref: '@nope:e1' }))).code, 'SNAPSHOT_UNKNOWN');
  assert.equal((await g.handle('invoke', act({ pid: PID + 1 }))).code, 'SNAPSHOT_MISMATCH');
  assert.equal((await g.handle('invoke', act({ ref: '@other:e1' }))).code, 'REF_MISMATCH');
  assert.equal((await g.handle('invoke', act({ ref: '@e1' }))).code, 'INVALID_ARGS');
  probe.state.desc[HWND] = { ...probe.state.desc[HWND], class: 'SwappedWnd' };
  assert.equal((await g.handle('invoke', act())).code, 'WINDOW_IDENTITY_CHANGED');
  probe.state.desc[HWND] = { found: true, hwnd: HWND, pid: PID + 5, class: 'FixtureWnd', exe: 'fixture.exe', version: '1.0' };
  assert.equal((await g.handle('invoke', act())).code, 'PID_HWND_MISMATCH');
  assert.equal(backend.calls.length, n);
});

test('write for an app/version/action not in the allowlist is blocked', async () => {
  const { g, probe, backend } = await snapshotted(); const n = backend.calls.length;
  probe.state.desc[HWND].version = '2.0.0';
  const r = await g.handle('invoke', act());
  assert.deepEqual([r.status, r.code, r.side_effects], ['BLOCKED', 'WRITE_NOT_ALLOWLISTED', 'none']);
  assert.equal(backend.calls.length, n);
});

test('backend POLICY_DENIED maps to BLOCKED/FOREGROUND_REQUIRED with no retry or headed fallback', async () => {
  const backend = makeBackend(async (argv) => argv[0] === 'click'
    ? { stdout: JSON.stringify({ ok: false, command: 'click', error: { code: 'POLICY_DENIED', message: 'needs headed', disposition: { delivery: 'not_delivered', retry: 'safe' } } }) }
    : defaultHandler(argv));
  const { g } = await snapshotted({ backend });
  const r = await g.handle('invoke', act());
  assert.deepEqual([r.status, r.code, r.side_effects], ['BLOCKED', 'FOREGROUND_REQUIRED', 'none']);
  assert.equal(backend.calls.filter((c) => c.argv[0] === 'click').length, 1);
  assert.ok(backend.calls.every((c) => !c.argv.includes('--headed')));
});

// ---- lease / human takeover ------------------------------------------------------------------------------
test('a second controller is denied (lease conflict) before any mutation', async () => {
  const { g, backend } = await snapshotted(); const n = backend.calls.length;
  const r = await g.handle('snapshot', { ...snapArgs, agent_id: 'a2' });
  assert.deepEqual([r.status, r.code, r.side_effects, r.owner], ['BLOCKED', 'LEASE_CONFLICT', 'none', 'a1']);
  const w = await g.handle('invoke', act({ agent_id: 'a2' }));
  assert.equal(w.status, 'BLOCKED'); assert.ok(['LEASE_CONFLICT'].includes(w.code));
  assert.equal(backend.calls.length, n);
});

test('lease expires and another controller may then take the window', async () => {
  let t = 1000; const { g } = guardWith({ now: () => t, leaseTtlMs: 500 });
  await g.handle('snapshot', snapArgs); t += 600;
  const r = await g.handle('snapshot', { ...snapArgs, agent_id: 'a2' });
  assert.equal(r.status, 'OK');
});

test('human typing in the target app fences mutations until the human fence is explicitly released', async () => {
  const { g, probe, backend } = await snapshotted(); const n = backend.calls.length;
  probe.state.fg = { hwnd: HWND, pid: PID, class: 'FixtureWnd' }; probe.state.idleMs = 200;
  const r = await g.handle('invoke', act());
  assert.deepEqual([r.status, r.code, r.side_effects], ['BLOCKED', 'HUMAN_TAKEOVER', 'none']);
  assert.equal(backend.calls.length, n);
  probe.state.idleMs = 60000; // human idle again: still fenced
  assert.equal((await g.handle('invoke', act())).code, 'HUMAN_FENCE');
  assert.equal((await g.handle('release', { hwnd: HWND, agent_id: 'a1' })).code, 'HUMAN_FENCE');
  assert.equal((await g.handle('release', { hwnd: HWND, agent_id: 'a1', confirm_human_released: true })).status, 'OK');
  await g.handle('snapshot', snapArgs);
  assert.equal((await g.handle('invoke', act())).status, 'OK');
});

test('explicit takeover fences every window and cancels in-flight work', async () => {
  const { g } = await snapshotted();
  const t = await g.handle('takeover', { agent_id: 'human' });
  assert.equal(t.status, 'OK'); assert.equal(t.fence, 'HUMAN_TAKEOVER');
  assert.equal((await g.handle('invoke', act())).code, 'HUMAN_FENCE');
  assert.equal((await g.handle('snapshot', snapArgs)).code, 'HUMAN_FENCE');
});

// ---- cancellation fencing / timeout ----------------------------------------------------------------------------
test('cancel kills the in-flight process and the fence/lease persist until the action has terminated', async () => {
  const backend = makeBackend(async (argv, opts, b) => {
    if (argv[0] === 'click') return new Promise((res) => { b.pendingResolvers.push(res); b.started = true; });
    return defaultHandler(argv);
  });
  const { g } = await snapshotted({ backend });
  const inflight = g.handle('invoke', act());
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(g.inflight.size, 1);
  // while in flight a competing controller is denied and the owner is held
  const rival = await g.handle('snapshot', { ...snapArgs, agent_id: 'a2' });
  assert.equal(rival.code, 'LEASE_CONFLICT');
  const c = await g.handle('cancel', { agent_id: 'a1' });
  assert.equal(c.status, 'CANCELLED'); assert.equal(c.cancelled_inflight, 1); assert.equal(c.process_remaining, 0);
  assert.equal(backend.killed, 1);
  assert.equal(g.inflight.size, 0);
  const done = await inflight; assert.notEqual(done.status, 'OK'); // the killed action is not reported as success
  assert.equal(g.fences.has('*'), false); // fence from cancel dropped only after termination
  assert.equal((await g.handle('snapshot', { ...snapArgs, agent_id: 'a2' })).status, 'OK');
});

test('fence blocks new mutations while a cancel is still waiting for the in-flight action', async () => {
  let release;
  const backend = makeBackend(async (argv, opts, b) => {
    if (argv[0] === 'click') return new Promise((res) => { release = () => res({ code: 0, stdout: env({ disposition: { delivery: 'delivered_unverified' } }), pid: 777 }); });
    return defaultHandler(argv);
  });
  backend.killAll = async () => ({ killed: 1, remaining: 1 }); // stubborn process: kill not yet confirmed
  const { g } = await snapshotted({ backend });
  const inflight = g.handle('invoke', act());
  await new Promise((r) => setTimeout(r, 20));
  const cancelling = g.handle('cancel', { agent_id: 'a1' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(g.fences.get('*').reason, 'CANCELLED');
  assert.equal((await g.handle('toggle', act())).code, 'FENCED');
  assert.equal((await g.handle('snapshot', { ...snapArgs, agent_id: 'a2' })).code, 'FENCED');
  release(); await inflight; const c = await cancelling;
  assert.equal(c.status, 'CANCELLED'); assert.equal(g.fences.has('*'), false);
});

test('per-call timeout fences the window and reports TIMEOUT', async () => {
  const backend = makeBackend(async (argv) => argv[0] === 'click' ? { code: null, stdout: '', stderr: '', timedOut: true } : defaultHandler(argv));
  const { g } = await snapshotted({ backend });
  const r = await g.handle('invoke', act());
  assert.deepEqual([r.status, r.code], ['TIMEOUT', 'ACTION_TIMEOUT']);
  assert.equal((await g.handle('invoke', act())).code, 'FENCED');
});

// ---- interference + overlay ---------------------------------------------------------------------------------------
test('foreground/cursor/clipboard changes during a call fail the call and fence the window', async () => {
  for (const [field, mutate, expect] of [['fg', (p) => { p.state.fg = { hwnd: HWND, pid: PID, class: 'FixtureWnd' }; }, 'foreground'], ['cursor', (p) => { p.state.cursor = { x: 99, y: 99 }; }, 'cursor'], ['clip', (p) => { p.state.clip += 1; }, 'clipboard']]) {
    const probe = makeProbe();
    const backend = makeBackend(async (argv) => { if (argv[0] === 'click') mutate(probe); return defaultHandler(argv); });
    const { g } = await snapshotted({ backend, probe });
    const r = await g.handle('invoke', act());
    assert.equal(r.status, 'FAIL', field); assert.equal(r.code, 'INTERFERENCE_OBSERVED'); assert.ok(r.telemetry.changed.includes(expect));
    assert.equal((await g.handle('invoke', act())).code, 'FENCED');
  }
  const d = diffTelemetry({ fg: { hwnd: 1 }, cursor: { x: 0, y: 0 }, clip: 1, windows: [] }, { fg: { hwnd: 1 }, cursor: { x: 0, y: 0 }, clip: 1, windows: [] });
  assert.deepEqual(d.changed, []);
});

test('startup overlay detection aborts the guard before any tool runs', async () => {
  const probe = makeProbe();
  const backend = makeBackend(async (argv) => {
    if (argv[0] === 'status') probe.state.windows = [...probe.state.windows, { hwnd: 7777, pid: 123, class: 'Cua.AgentCursorOverlay.default', visible: true, topmost: true }];
    return defaultHandler(argv);
  });
  const g = new CuaGuard({ backend, probe, allowlist: FIXTURE_ALLOW });
  const s = await g.start();
  assert.deepEqual([s.status, s.code, s.side_effects], ['BLOCKED', 'STARTUP_OVERLAY_DETECTED', 'none']);
  assert.equal(backend.killed, 1);
  const r = await g.handle('list_windows', {});
  assert.equal(r.code, 'STARTUP_OVERLAY_DETECTED');
  assert.equal(backend.calls.filter((c) => c.argv[0] === 'list-windows').length, 0);
});

test('clean startup passes; windows owned by the backend process count as violations', async () => {
  const { g } = guardWith(); assert.equal((await g.start()).status, 'OK');
  const before = { windows: [{ hwnd: 1, pid: 1, class: 'A' }] };
  const after = { windows: [{ hwnd: 1, pid: 1, class: 'A' }, { hwnd: 2, pid: 777, class: 'AnyClass' }, { hwnd: 3, pid: 5, class: 'Benign' }] };
  assert.deepEqual(overlayViolations(before, after, 777).map((w) => w.hwnd), [2]);
});

test('overlay appearing during a call is detected, fenced and not retried', async () => {
  const probe = makeProbe();
  const backend = makeBackend(async (argv) => { if (argv[0] === 'list-apps') probe.state.windows = [...probe.state.windows, { hwnd: 8, pid: 2, class: 'AgentCursorOverlay', visible: true, topmost: true }]; return defaultHandler(argv); });
  const { g } = guardWith({ backend, probe });
  const r = await g.handle('list_apps', {});
  assert.deepEqual([r.status, r.code], ['FAIL', 'OVERLAY_DETECTED']);
  assert.equal(g.fences.get('*').reason, 'OVERLAY_DETECTED');
});

test('telemetry JSONL is written without titles or clipboard content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cua-tel-')); const p = join(dir, 'tel.jsonl');
  const { g } = guardWith({ telemetryPath: p }); await g.handle('list_windows', {});
  const text = readFileSync(p, 'utf8'); assert.ok(existsSync(p)); assert.match(text, /"ev":"exec"/); assert.ok(!/"title"/.test(text));
});

test('state persists snapshots/leases/fences for one-shot CLI calls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cua-state-')); const statePath = join(dir, 'state.json');
  const a = guardWith({ statePath }); await a.g.handle('snapshot', snapArgs);
  const b = guardWith({ statePath });
  assert.equal((await b.g.handle('invoke', act())).status, 'OK');
  assert.equal((await b.g.handle('snapshot', { ...snapArgs, agent_id: 'a2' })).code, 'LEASE_CONFLICT');
});

// ---- MCP protocol -----------------------------------------------------------------------------------------------------
test('MCP: tools/list filters to the allowlist and tools/call returns the JSON result', async () => {
  const { g } = guardWith();
  const list = await handleRpc(g, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = list.result.tools.map((t) => t.name);
  assert.ok(!names.includes('focus_window') && !names.includes('clipboard_get') && !names.includes('launch'));
  assert.ok(list.result.tools.every((t) => t.inputSchema.additionalProperties === false));
  const call = await handleRpc(g, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'focus-window', arguments: {} } });
  assert.equal(call.result.isError, true);
  assert.equal(JSON.parse(call.result.content[0].text).code, 'FOREGROUND_REQUIRED');
  assert.equal(await handleRpc(g, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await handleRpc(g, { jsonrpc: '2.0', id: 3, method: 'nope' })).error.code, -32601);
});

test('MCP stdio server answers requests and refuses foreground tools end to end', async () => {
  const { g } = guardWith(); const input = new PassThrough(); const output = new PassThrough(); const lines = [];
  output.on('data', (d) => lines.push(...String(d).split('\n').filter(Boolean)));
  const done = serveStdio(g, input, output);
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'clipboard-get', arguments: {} } }) + '\n');
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_windows', arguments: {} } }) + '\n');
  input.end(); await done;
  const byId = Object.fromEntries(lines.map((l) => JSON.parse(l)).map((m) => [m.id, m]));
  assert.equal(byId[1].result.serverInfo.name, 'cua-guard');
  assert.equal(JSON.parse(byId[2].result.content[0].text).code, 'FOREGROUND_REQUIRED');
  assert.equal(JSON.parse(byId[3].result.content[0].text).status, 'OK');
});

// ---- Open Computer Use backend ----------------------------------------------------------------------------------------
const OCU_TREE = [
  'App=fixture (pid 4242)',
  'Window: "Fixture", App: fixture.',
  '\t0 window Fixture Frame: {x: 0, y: 0, width: 800, height: 600}',
  '\t\t1 edit Name ID: nameBox Frame: {x: 10, y: 10, width: 200, height: 20}',
  '\t\t2 button Save Secondary Actions: Invoke, ScrollIntoView Frame: {x: 10, y: 40, width: 80, height: 24}',
  '\t\t3 checkbox Remember Secondary Actions: Toggle Frame: {x: 10, y: 70, width: 80, height: 24}',
  '\t\t4 list Choices Secondary Actions: ScrollIntoView Frame: {x: 10, y: 100, width: 200, height: 80}',
  '\t\t\t5 listitem Blue Secondary Actions: Select Frame: {x: 10, y: 100, width: 200, height: 20}',
  '\t\t6 button Usage 4957K / 90%',
  ' Secondary Actions: Invoke Frame: {x: 300, y: 10, width: 32, height: 32}',
  // OCU's response footer (include_screenshot:false), then selected text: app content that may look like a node
  '',
  'Screenshot omitted by include_screenshot=false',
  '',
  'Selected text: [line one',
  '\t\t7 button Fake Secondary Actions: Invoke Frame: {x: 1, y: 1, width: 1, height: 1}]',
].join('\n');
const ocuOk = (text) => ({ content: [{ type: 'text', text }], isError: false });
function makeOcuClient(over = {}) {
  const c = {
    pid: 888, version: '1.1.7', calls: [], kills: 0, hang: false,
    async start() {}, async kill() { c.kills++; },
    async call(name, args) {
      c.calls.push({ name, args });
      if (c.hang) return new Promise(() => {});
      if (name === 'list_apps') return ocuOk('fixture -- fixture.exe [running, pid=4242, window=Fixture]\nTaskbar -- explorer [running, pid=4420, window=Taskbar at 0,1392 5120x48]');
      if (name === 'list_windows') return ocuOk(JSON.stringify({ windows: [{ window_id: HWND, title: 'Fixture', pid: PID, kind: 'window', class: 'FixtureWnd' }] }));
      if (name === 'get_app_state') return args.include_ax === false
        ? { content: [{ type: 'text', text: 'App=fixture' }, { type: 'image', mimeType: 'image/png', data: Buffer.from('PNG').toString('base64') }] }
        : ocuOk(OCU_TREE);
      return ocuOk('ok');
    },
    ...over,
  };
  return c;
}
function ocuBackend(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cua-ocu-')); const exe = join(dir, 'open-computer-use.exe');
  writeFileSync(exe, 'fake ocu'); const sha = createHash('sha256').update('fake ocu').digest('hex');
  const client = makeOcuClient(); let n = 0;
  const backend = new OpenComputerUseBackend({ exe, expectedSha256: sha, clientFactory: () => client, idFactory: () => `o${++n}`, ...over });
  return { backend, client, dir };
}
const envOf = (r) => JSON.parse(r.stdout.trim());

test('ocu: pin metadata and env force background-only input', () => {
  assert.equal(PINNED_OCU_BACKEND.version, '1.1.7'); assert.match(PINNED_OCU_BACKEND.exeSha256, /^[0-9a-f]{64}$/);
  for (const k of ['OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS', 'OPEN_COMPUTER_USE_WINDOWS_ALLOW_FOCUS_ACTIONS', 'OPEN_COMPUTER_USE_WINDOWS_ALLOW_APP_LAUNCH']) assert.equal(OCU_FORCED_ENV[k], '0');
});

test('ocu: hash mismatch and missing exe fail before any call', async () => {
  const { backend, client } = ocuBackend({ expectedSha256: '0'.repeat(64) });
  const r = await backend.run(['list-apps']);
  assert.equal(r.backendError, 'BACKEND_HASH_MISMATCH'); assert.equal(client.calls.length, 0);
  const none = new OpenComputerUseBackend({ exe: join(tmpdir(), 'no-such-ocu.exe') });
  assert.equal((await none.verify()).code, 'BACKEND_NOT_CONFIGURED');
});

test('ocu: type_text, press_key, drag, coordinates and non-accessibility clicks are refused', () => {
  for (const n of ['type_text', 'press_key', 'drag', 'open_app']) assert.match(checkOcuCall(n, { app: 'a' }), /not_allowed/);
  assert.match(checkOcuCall('click', { app: 'a', x: 1, y: 2 }), /argument_not_allowed/);
  for (const m of ['auto', 'app_post', 'global', 'sky_click', undefined]) assert.ok(checkOcuCall('click', { app: 'a', element_index: '2', click_method: m }), String(m));
  assert.equal(checkOcuCall('click', { app: 'a', element_index: '2', click_method: 'accessibility' }), null);
  assert.ok(!OCU_ALLOWED_TOOLS.some((t) => ['type_text', 'press_key', 'drag'].includes(t)));
});

test('ocu: list-apps and list-windows map to agent-desktop envelopes; windows need an app', async () => {
  const { backend } = ocuBackend();
  assert.equal(envOf(await backend.run(['status'])).data.backend, 'open-computer-use');
  const apps = envOf(await backend.run(['list-apps', '--timeout-ms', '1000'])).data.apps;
  assert.deepEqual(apps[1], { name: 'Taskbar', exe: 'explorer', running: true, pid: 4420, title: 'Taskbar at 0,1392 5120x48' });
  assert.equal(envOf(await backend.run(['list-windows'])).error.code, 'APP_REQUIRED');
  const w = envOf(await backend.run(['list-windows', '--app', 'fixture'])).data.windows[0];
  assert.deepEqual([w.id, w.hwnd, w.pid, w.class], [String(HWND), HWND, PID, 'FixtureWnd']);
  assert.equal(envOf(await backend.run(['list-apps', '--bogus'])).error.code, 'UNSUPPORTED');
});

test('ocu: tree parsing nests by tabs, keeps actions/frames and joins multi-line names', () => {
  const { tree, nodes, header } = parseOcuTree(OCU_TREE, 'sX');
  assert.deepEqual(header, { exe: 'fixture', pid: 4242, window: 'Fixture' });
  assert.equal(tree.role, 'window'); assert.equal(tree.children.length, 5);
  assert.deepEqual(nodes.get(2), { ref: '@sX:e2', ref_id: '@sX:e2', index: 2, frame: { x: 10, y: 40, width: 80, height: 24 }, actions: ['Invoke', 'ScrollIntoView'], role: 'button', name: 'Save' });
  assert.equal(nodes.get(1).id, 'nameBox'); assert.deepEqual(nodes.get(1).actions, []);
  assert.equal(nodes.get(4).children[0].name, 'Blue');
  assert.equal(nodes.get(6).name, 'Usage 4957K / 90%'); assert.deepEqual(nodes.get(6).actions, ['Invoke']);
  // the footer is not glued onto the last node, and node-shaped selected text after it is not a node
  assert.deepEqual(nodes.get(6).frame, { x: 300, y: 10, width: 32, height: 32 });
  assert.equal(nodes.has(7), false); assert.equal(nodes.size, 7);
});

test('ocu: writes map to accessibility calls only and need the matching action', async () => {
  const { backend, client } = ocuBackend();
  const snap = async () => envOf(await backend.run(['snapshot', '--window-id', String(HWND), '--max-depth', '6', '--compact', '-i', '--app', 'fixture'])).data.snapshot_id;
  let sid = await snap();
  assert.deepEqual(client.calls.at(-1), { name: 'get_app_state', args: { app: 'fixture', window_id: HWND, include_screenshot: false, max_tree_depth: 6, max_tree_nodes: 1000 } });
  const run = (argv, stdin = null) => backend.run(argv, { stdin }).then(envOf);
  const t = ['--timeout-ms', '1000'];
  // refusals reach no OCU call and keep the snapshot live
  const n = client.calls.length;
  assert.equal((await run(['click', ...t, '--', `@${sid}:e1`])).error.code, 'UNSUPPORTED'); // no Invoke
  assert.equal((await run(['expand', ...t, '--', `@${sid}:e2`])).error.code, 'UNSUPPORTED');
  assert.equal((await run(['select', ...t, '--', `@${sid}:e5`, 'Red'])).error.code, 'SELECT_VALUE_MISMATCH');
  assert.equal((await run(['click', ...t, '--', `@${sid}:e99`])).error.code, 'REF_UNKNOWN');
  // OCU scroll can fall back to posted wheel input, so it is refused outright
  assert.equal((await run(['scroll', ...t, '--direction', 'up', '--', `@${sid}:e4`])).error.code, 'UNSUPPORTED');
  assert.match(checkOcuCall('scroll', { app: 'fixture', element_index: '4', direction: 'up' }), /not_allowed/);
  assert.equal(client.calls.length, n);
  const cases = [
    [['click', ...t, '--', 'e2'], null, { name: 'click', args: { app: 'fixture', element_index: '2', click_method: 'accessibility' } }],
    [['set-value', ...t, '--stdin', '--', 'e1'], 'hello', { name: 'set_value', args: { app: 'fixture', element_index: '1', value: 'hello' } }],
    [['toggle', ...t, '--', 'e3'], null, { name: 'perform_secondary_action', args: { app: 'fixture', element_index: '3', action: 'Toggle' } }],
    [['select', ...t, '--', 'e5', 'Blue'], null, { name: 'perform_secondary_action', args: { app: 'fixture', element_index: '5', action: 'Select' } }],
  ];
  for (const [argv, stdin, expected] of cases) {
    const ref = argv.indexOf('--') + 1; argv[ref] = `@${sid}:${argv[ref]}`;
    const r = await run(argv, stdin);
    assert.equal(r.ok, true, argv[0]); assert.equal(r.data.disposition.delivery, 'delivered_unverified', argv[0]);
    assert.deepEqual(client.calls.at(-1), expected);
    // the action may have renumbered the app's elements: the same snapshot cannot drive a second write
    assert.equal((await run(['click', ...t, '--', `@${sid}:e2`])).error.code, 'SNAPSHOT_STALE', argv[0]);
    sid = await snap();
  }
});

test('ocu: an older snapshot, another app or alias, or a screenshot makes element refs stale', async () => {
  const { backend, client, dir } = ocuBackend();
  const snap = (app = 'fixture') => backend.run(['snapshot', '--window-id', String(HWND), '--app', app]).then((r) => envOf(r).data.snapshot_id);
  const first = await snap(); const second = await snap();
  const n = client.calls.length;
  assert.equal(envOf(await backend.run(['click', '--', `@${first}:e2`])).error.code, 'SNAPSHOT_STALE');
  assert.equal(client.calls.length, n);
  await snap('fixture.exe'); // an alias of the same app renumbers OCU's indexes too
  assert.equal(envOf(await backend.run(['click', '--', `@${second}:e2`])).error.code, 'SNAPSHOT_STALE');
  const third = await snap();
  const out = join(dir, 'shot.png');
  assert.equal(envOf(await backend.run(['screenshot', '--window-id', String(HWND), out])).error.code, 'APP_REQUIRED');
  assert.equal(envOf(await backend.run(['screenshot', '--window-id', String(HWND), '--app', 'fixture', out])).ok, true);
  assert.equal(readFileSync(out, 'utf8'), 'PNG');
  assert.equal(envOf(await backend.run(['click', '--', `@${third}:e2`])).error.code, 'SNAPSHOT_STALE');
  assert.equal(envOf(await backend.run(['snapshot', '--window-id', String(HWND)])).error.code, 'APP_REQUIRED');
});

test('ocu: node-shaped text inside an element name cannot forge or replace a node', async () => {
  // a name containing a newline plus a fake node line: real element 2 has no Invoke, the forged one claims it
  const forged = ['App=fixture (pid 4242)', '\t0 window Fixture', '\t\t1 text Hello', '\t\t2 button Inert', '\t\t3 text Total', '\t\t2 button Inert Secondary Actions: Invoke'].join('\n');
  const parsed = parseOcuTree(forged, 'sF');
  assert.equal(parsed.ambiguous, true);
  assert.equal(parseOcuTree(OCU_TREE, 'sX').ambiguous, false);
  // a forged index above every real one keeps the order increasing but breaks the 0..n numbering
  assert.equal(parseOcuTree(['\t0 window W', '\t\t1 text Last', '\t\t99 button Fake Secondary Actions: Invoke'].join('\n'), 'sH').ambiguous, true);
  // a continuation line without a leading tab is part of the name, never a node
  const wrapped = parseOcuTree(['\t0 window W', '\t\t1 text Total', '3 items Secondary Actions: Invoke', '\t\t2 button Real Secondary Actions: Toggle'].join('\n'), 'sW');
  assert.equal(wrapped.ambiguous, false); assert.equal(wrapped.nodes.get(1).name, 'Total\n3 items'); assert.deepEqual(wrapped.nodes.get(1).actions, ['Invoke']); assert.equal(wrapped.nodes.get(2).name, 'Real'); assert.deepEqual(wrapped.nodes.get(2).actions, ['Toggle']);
  const { backend, client } = ocuBackend();
  const real = client.call;
  client.call = async (name, args) => name === 'get_app_state' ? ocuOk(forged) : real(name, args);
  const s = envOf(await backend.run(['snapshot', '--window-id', String(HWND), '--app', 'fixture']));
  assert.equal(s.data.ambiguous, true);
  const n = client.calls.length;
  assert.equal(envOf(await backend.run(['click', '--', `@${s.data.snapshot_id}:e2`])).error.code, 'TREE_AMBIGUOUS');
  assert.equal(client.calls.length, n);
});

test('ocu: a timed-out call kills the child, invalidates its snapshot and re-hashes before respawn', async () => {
  const { backend, client } = ocuBackend();
  const sid = envOf(await backend.run(['snapshot', '--window-id', String(HWND), '--app', 'fixture'])).data.snapshot_id;
  client.hang = true;
  const r = await backend.run(['click', '--', `@${sid}:e2`], { timeoutMs: 30 });
  assert.equal(r.timedOut, true); assert.equal(client.kills, 1); assert.equal(backend.live, null); assert.equal(backend.verified, false);
  client.hang = false;
  assert.equal(envOf(await backend.run(['click', '--', `@${sid}:e2`])).error.code, 'SNAPSHOT_STALE');
  assert.equal(backend.verified, true);
  // the command's own --timeout-ms bounds the call even when the outer timeout is far longer
  const sid2 = envOf(await backend.run(['snapshot', '--window-id', String(HWND), '--app', 'fixture'])).data.snapshot_id;
  client.hang = true; const t0 = Date.now();
  const r2 = await backend.run(['click', '--timeout-ms', '30', '--', `@${sid2}:e2`], { timeoutMs: 60000 });
  assert.equal(r2.timedOut, true); assert.ok(Date.now() - t0 < 5000);
});

test('ocu: killAll reports a child that would not die, and concurrent kills share one attempt', async () => {
  const { backend, client } = ocuBackend();
  await backend.run(['status']);
  let release; client.kill = () => new Promise((res) => { release = res; });
  const a = backend.killAll(); const b = backend.killAll();
  release(false);
  assert.deepEqual(await a, { killed: 0, remaining: 1 }); assert.deepEqual(await b, { killed: 0, remaining: 1 });
  // the unconfirmed child stays tracked: no replacement starts and later kills retry it
  let made = 0; backend.clientFactory = () => { made++; return makeOcuClient(); };
  client.kill = async () => false;
  assert.equal((await backend.run(['list-apps'])).backendError, 'BACKEND_CHILD_ALIVE'); assert.equal(made, 0);
  assert.deepEqual(await backend.killAll(), { killed: 0, remaining: 1 });
  client.kill = async () => true;
  assert.deepEqual(await backend.killAll(), { killed: 1, remaining: 0 });
  assert.deepEqual(await backend.killAll(), { killed: 0, remaining: 0 });
  assert.equal(envOf(await backend.run(['list-apps'])).ok, true); assert.equal(made, 1);
});

test('ocu: a child that died on its own is replaced instead of hanging until timeout', async () => {
  const { backend, client } = ocuBackend();
  const second = makeOcuClient(); const made = [client, second];
  backend.clientFactory = () => made.shift();
  await backend.run(['status']);
  client.dead = true;
  const r = envOf(await backend.run(['list-apps'], { timeoutMs: 1000 }));
  assert.equal(r.ok, true); assert.equal(second.calls.at(-1).name, 'list_apps');
});

test('ocu: the MCP client ignores server-initiated messages and fails fast once dead', async () => {
  const c = new OcuMcpClient({ exe: 'x', env: {} });
  c.child = { stdin: { write() {} }, pid: 1 };
  const p = c.request('tools/call', {});
  c.markDead(new Error('ocu_child_closed'));
  await assert.rejects(p, /ocu_child_closed/);
  await assert.rejects(c.request('tools/call', {}), /ocu_child_dead/);
  await assert.rejects(c.start(), /ocu_child_dead/);
});

test('ocu: guard end to end with the OCU backend snapshots via app and invokes an allowlisted ref', async () => {
  const { backend, client } = ocuBackend();
  // OCU captures the window after every action: without qualified non-activating capture, writes are refused
  const unq = guardWith({ backend }).g;
  const s0 = await unq.handle('snapshot', { ...snapArgs, window_id: String(HWND), app: 'fixture' });
  assert.equal(s0.status, 'OK', JSON.stringify(s0));
  const n = client.calls.length;
  assert.equal((await unq.handle('invoke', act({ snapshot_id: s0.snapshot_id, ref: `@${s0.snapshot_id}:e2` }))).code, 'UNVERIFIED_NONACTIVATING');
  assert.equal(client.calls.length, n);
  const { g } = guardWith({ backend, windowScreenshotVerified: true });
  const s = await g.handle('snapshot', { ...snapArgs, window_id: String(HWND), app: 'fixture' });
  assert.equal(s.status, 'OK', JSON.stringify(s));
  assert.ok(client.calls.some((c) => c.name === 'list_windows' && c.args.app === 'fixture'));
  const r = await g.handle('invoke', act({ snapshot_id: s.snapshot_id, ref: `@${s.snapshot_id}:e2` }));
  assert.equal(r.status, 'OK', JSON.stringify(r));
  assert.deepEqual(client.calls.at(-1).args, { app: 'fixture', element_index: '2', click_method: 'accessibility' });
  assert.equal((await g.handle('status', {})).backend_pin.name, 'open-computer-use');
  const noApp = await g.handle('snapshot', { ...snapArgs, window_id: String(HWND), agent_id: 'a1' });
  assert.equal(noApp.code, 'WINDOW_ID_UNKNOWN');
});

test('createFromEnv selects the backend kind and rejects unknown kinds', () => {
  assert.ok(createFromEnv({ AGENTHUB_CUA_BACKEND_KIND: 'open-computer-use', AGENTHUB_CUA_OCU_EXE: 'x.exe' }).backend instanceof OpenComputerUseBackend);
  assert.equal(createFromEnv({}).backend.pin.name, 'agent-desktop');
  // registry env passthrough can deliver empty strings: they must fall back to the defaults, never skip the hash pin
  const empty = createFromEnv({ AGENTHUB_CUA_BACKEND_KIND: 'open-computer-use', AGENTHUB_CUA_OCU_SHA256: '' }).backend;
  assert.equal(empty.expectedSha256, PINNED_OCU_BACKEND.exeSha256);
  assert.equal(createFromEnv({ AGENTHUB_CUA_BACKEND_KIND: '' }).backend.pin.name, 'agent-desktop');
  assert.throws(() => createFromEnv({ AGENTHUB_CUA_BACKEND_KIND: 'windows-mcp' }), /unknown AGENTHUB_CUA_BACKEND_KIND/);
});
