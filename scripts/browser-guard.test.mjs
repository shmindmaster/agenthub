import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  CODES,
  Guard,
  LeaseStore,
  SEMANTIC_PREFERENCES,
  classifyBrowse,
  classifyBrowseCli,
  classifyBskCli,
  classifyBskMcp,
  diffSettings,
  loadRouting,
  mapPreferences,
  normalizeRouting,
  resolveBinding,
  runCli,
  runProxy,
} from './browser-guard.mjs';

function makeTmpDir(prefix = 'browser-guard-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function syntheticRoutingV1() {
  return {
    schemaVersion: 1,
    profiles: {
      'chrome-personal': {
        browser: 'chrome',
        account: 'acct-personal',
        label: 'Personal',
        browse_id: 'browse-chrome-synth-1',
        instance_id: 'bsk-chrome-synth-1',
      },
      'edge-work': {
        browser: 'edge',
        account: 'acct-work',
        label: 'Work',
        browse_id: 'browse-edge-synth-2',
        instance_id: 'bsk-edge-synth-2',
      },
      'chrome-only-browse': {
        browser: 'chrome',
        account: 'acct-browse-only',
        label: 'BrowseOnly',
        browse_id: 'browse-only-synth-3',
      },
    },
  };
}

function syntheticRoutingLegacy() {
  return {
    chrome: {
      label: 'Personal',
      account: 'acct-personal',
      browse_id: 'browse-chrome-synth-1',
      instance_id: 'bsk-chrome-synth-1',
    },
    edge: {
      label: 'Work',
      account: 'acct-work',
      browse_id: 'browse-edge-synth-2',
      instance_id: 'bsk-edge-synth-2',
    },
  };
}

function makeBinding(controller = 'browse', key = 'chrome-personal') {
  const routing = normalizeRouting(syntheticRoutingV1());
  const res = resolveBinding({ routing, controller, selector: key });
  assert.equal(res.ok, true);
  return res.binding;
}

/* ------------------------------------------------------------------ 1. Routing & profile binding */

test('routing loads from AGENTHUB_OVERLAY dir, AGENTHUB_BROWSER_ROUTING, and legacy flat format', () => {
  const tmp = makeTmpDir();
  try {
    const overlayDir = path.join(tmp, 'overlay');
    const routingDir = path.join(overlayDir, 'guidance', 'fleet-browser');
    fs.mkdirSync(routingDir, { recursive: true });
    const v1File = path.join(routingDir, 'routing.json');
    fs.writeFileSync(v1File, JSON.stringify(syntheticRoutingV1()));

    const loadedOverlay = loadRouting({ env: { AGENTHUB_OVERLAY: overlayDir } });
    assert.equal(loadedOverlay.ok, true);
    assert.equal(loadedOverlay.file, v1File);

    const byKey = resolveBinding({ routing: loadedOverlay.routing, controller: 'browse', selector: 'chrome-personal' });
    assert.equal(byKey.ok, true);
    assert.equal(byKey.binding.browserId, 'browse-chrome-synth-1');

    const byAcct = resolveBinding({ routing: loadedOverlay.routing, controller: 'bsk', selector: 'acct-work' });
    assert.equal(byAcct.ok, true);
    assert.equal(byAcct.binding.browserId, 'bsk-edge-synth-2');

    const byId = resolveBinding({ routing: loadedOverlay.routing, controller: 'bsk', selector: 'bsk-chrome-synth-1' });
    assert.equal(byId.ok, true);
    assert.equal(byId.binding.profileKey, 'chrome-personal');

    // Legacy flat format also supported
    const legacyFile = path.join(tmp, 'legacy-routing.json');
    fs.writeFileSync(legacyFile, JSON.stringify(syntheticRoutingLegacy()));
    const loadedLegacy = loadRouting({ env: { AGENTHUB_BROWSER_ROUTING: legacyFile } });
    assert.equal(loadedLegacy.ok, true);
    const legacyEdge = resolveBinding({ routing: loadedLegacy.routing, controller: 'browse', selector: 'edge' });
    assert.equal(legacyEdge.ok, true);
    assert.equal(legacyEdge.binding.browserId, 'browse-edge-synth-2');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('binding fails closed on missing, unknown, label-only, ambiguous, Edge Automation, or unsupported schema', () => {
  const routing = normalizeRouting(syntheticRoutingV1());

  for (const sel of ['', '   ', undefined, 'Edge Automation', 'Personal', 'Work', 'nonexistent']) {
    const res = resolveBinding({ routing, controller: 'browse', selector: sel });
    assert.equal(res.ok, false, `selector ${String(sel)} must fail closed`);
    assert.equal(res.blocked.status, 'BLOCKED');
    assert.equal(res.blocked.code, CODES.UNBOUND);
    assert.equal(res.blocked.side_effects, 'none');
  }

  // Profile without bsk instance_id fails closed for bsk
  const noBsk = resolveBinding({ routing, controller: 'bsk', selector: 'chrome-only-browse' });
  assert.equal(noBsk.ok, false);
  assert.equal(noBsk.blocked.code, CODES.UNBOUND);

  // Ambiguous selector fails closed
  const dup = normalizeRouting({
    schemaVersion: 1,
    profiles: {
      a: { browser: 'chrome', account: 'shared-acct', browse_id: 'b-1' },
      b: { browser: 'edge', account: 'shared-acct', browse_id: 'b-2' },
    },
  });
  const amb = resolveBinding({ routing: dup, controller: 'browse', selector: 'shared-acct' });
  assert.equal(amb.ok, false);
  assert.equal(amb.blocked.code, CODES.UNBOUND);
  assert.match(amb.blocked.reason, /ambiguous/i);

  // Unknown schemaVersion throws cleanly
  assert.throws(() => normalizeRouting({ schemaVersion: 99, profiles: {} }), /unsupported routing schemaVersion 99/);
});

/* ------------------------------------------------------------------ 2. BIND-04 preference map */

test('BIND-04 mapPreferences maps supported settings without inventing flags and flags drift', () => {
  const mapped = mapPreferences(SEMANTIC_PREFERENCES);
  assert.deepEqual(mapped.browse.settings, {
    window: 'separate',
    grouping: 'session',
    groupCollapse: 'auto',
    humanInput: 'on',
    muteTabs: 'off',
    handoffNotifications: 'always',
  });
  assert.equal(mapped.bsk.env.BSK_AUTO_START, '0');
  assert.match(mapped.bsk.args.focus, /--no-focus/);
  assert.match(mapped.bsk.args.active, /--no-active/);
  assert.ok(mapped.bsk.unsupported.some((u) => u.includes('autoGroupCollapse')));
  assert.ok(mapped.bsk.unsupported.some((u) => u.includes('mutedTabs')));
  assert.ok(mapped.bsk.unsupported.some((u) => u.includes('handoffNotifications')));

  const cleanReadback = {
    window: { value: 'separate', effective: 'separate' },
    grouping: { value: 'session', effective: 'session' },
    groupCollapse: { value: 'auto', effective: 'auto' },
    humanInput: { value: 'on', effective: 'on' },
    muteTabs: { value: 'off', effective: 'off' },
    handoffNotifications: { value: 'always', effective: 'always' },
  };
  assert.deepEqual(diffSettings(cleanReadback, mapped.browse.settings), []);

  const drifted = { ...cleanReadback, window: { value: 'current', effective: 'current' } };
  assert.deepEqual(diffSettings(drifted, mapped.browse.settings), [
    { setting: 'window', expected: 'separate', actual: 'current' },
  ]);

  assert.throws(() => mapPreferences({ inventedSetting: true }), /unknown semantic preference/);
});

/* ------------------------------------------------------------------ 3. Non-activating policy enforcement */

test('browse classifier blocks foreground, clipboard, ungranted upload/dialog, unknown flags, and wrong browser', () => {
  const ctx = { binding: makeBinding('browse', 'chrome-personal'), grants: {}, agent: 'a1' };

  // Mismatched browser fails closed
  const wrongBrowser = classifyBrowse('tabs', { action: 'new', browser: 'browse-edge-synth-2', url: 'https://example.com' }, ctx);
  assert.equal(wrongBrowser.status, 'BLOCKED');
  assert.equal(wrongBrowser.code, CODES.UNBOUND);
  assert.equal(wrongBrowser.side_effects, 'none');

  // Matching or omitted browser injects bound browser id
  const okNew = classifyBrowse('tabs', { action: 'new', url: 'https://example.com', group: 'task-1' }, ctx);
  assert.equal(okNew.ok, true);
  assert.equal(okNew.forwardArgs.browser, 'browse-chrome-synth-1');

  // show blocked without grant; allowed with grant on owned tab
  assert.equal(classifyBrowse('show', { tab: 10 }, ctx).code, CODES.FOREGROUND);
  const showAllowed = classifyBrowse('show', { tab: 10 }, { ...ctx, grants: { show: true } });
  assert.equal(showAllowed.ok, true);

  // keepVisible forbidden
  assert.equal(classifyBrowse('tabs', { action: 'new', keepVisible: true }, ctx).code, CODES.FOREGROUND);

  // Unknown tool and unknown flag
  assert.equal(classifyBrowse('bring_to_front', { tab: 10 }, ctx).code, CODES.FOREGROUND);
  assert.equal(classifyBrowse('mystery_tool', { tab: 10 }, ctx).code, CODES.UNKNOWN_ACTION);
  assert.equal(classifyBrowse('snapshot', { tab: 10, inventedFlag: true }, ctx).code, CODES.UNKNOWN_FLAG);
  assert.equal(classifyBrowse('snapshot', { tab: 10, focus: true }, ctx).code, CODES.FOREGROUND);

  // Ungranted upload and dialog accept blocked; dismiss allowed; grants unlock
  assert.equal(classifyBrowse('upload', { tab: 10, files: ['a.txt'] }, ctx).code, CODES.GRANT);
  assert.equal(classifyBrowse('upload', { tab: 10, files: ['a.txt'] }, { ...ctx, grants: { fileHandling: true } }).ok, true);
  assert.equal(classifyBrowse('dialog', { tab: 10, action: 'accept' }, ctx).code, CODES.GRANT);
  assert.equal(classifyBrowse('dialog', { tab: 10, auto: true }, ctx).code, CODES.GRANT);
  assert.equal(classifyBrowse('dialog', { tab: 10, action: 'dismiss' }, ctx).ok, true);

  // Unsafe execute code blocked (clipboard, bringToFront, browse.show, newPage, missing tab)
  assert.equal(classifyBrowse('execute', { code: 'return 1' }, ctx).code, CODES.NOT_OWNED);
  assert.equal(classifyBrowse('execute', { tab: 10, code: 'await page.bringToFront()' }, ctx).code, CODES.UNSAFE_CODE);
  assert.equal(classifyBrowse('execute', { tab: 10, code: 'await navigator.clipboard.writeText("x")' }, ctx).code, CODES.UNSAFE_CODE);
  assert.equal(classifyBrowse('execute', { tab: 10, code: 'await context.newPage()' }, ctx).code, CODES.UNSAFE_CODE);
  assert.equal(classifyBrowse('execute', { tab: 10, code: 'await browse.show()' }, ctx).code, CODES.UNSAFE_CODE);
  assert.equal(classifyBrowse('execute', { tab: 10, code: 'return await page.title()' }, ctx).ok, true);

  // Close by group refused; explicit tab close allowed
  assert.equal(classifyBrowse('tabs', { action: 'close', group: 'task-1' }, ctx).code, CODES.NOT_OWNED);
  assert.equal(classifyBrowse('tabs', { action: 'close', tab: 10 }, ctx).ok, true);

  // Settings: read ok, BIND-04 aligned write ok, non-BIND-04 write blocked
  assert.equal(classifyBrowse('settings', {}, ctx).ok, true);
  assert.equal(classifyBrowse('settings', { set: { window: 'separate' } }, ctx).ok, true);
  assert.equal(classifyBrowse('settings', { set: { window: 'current' } }, ctx).code, CODES.SETTINGS);

  // CLI operational commands blocked
  assert.equal(classifyBrowseCli(['install', '-y'], ctx).code, CODES.OPERATIONAL);
  assert.equal(classifyBrowseCli(['tabs', '--action', 'new', '--keepVisible'], ctx).code, CODES.FOREGROUND);
});

test('bsk MCP and CLI classifiers enforce --no-focus, block focus/window/borrow/clipboard/unknown flags', () => {
  const ctx = { binding: makeBinding('bsk', 'edge-work'), grants: {}, agent: 'a2' };

  // MCP open injects bound browser, focus=false, incognito=false, scope
  const openOk = classifyBskMcp('bsk_session', { action: 'open', url: 'https://example.com' }, ctx);
  assert.equal(openOk.ok, true);
  assert.equal(openOk.forwardArgs.browser, 'bsk-edge-synth-2');
  assert.equal(openOk.forwardArgs.focus, false);
  assert.equal(openOk.forwardArgs.incognito, false);
  assert.match(openOk.forwardArgs.scope, /^guard-edge-work-a2/);

  // MCP forbidden args & actions
  assert.equal(classifyBskMcp('bsk_session', { action: 'open', focus: true, url: 'https://example.com' }, ctx).code, CODES.FOREGROUND);
  assert.equal(classifyBskMcp('bsk_session', { action: 'open', incognito: true }, ctx).code, CODES.FOREGROUND);
  assert.equal(classifyBskMcp('bsk_session', { action: 'open', browser: 'bsk-chrome-synth-1' }, ctx).code, CODES.UNBOUND);
  assert.equal(classifyBskMcp('bsk_session', { action: 'stop', all: true }, ctx).code, CODES.NOT_OWNED);
  // tab select requires explicit owned tab_id + scope, blocks focus/active
  const selMcp = classifyBskMcp('bsk_tabs', { action: 'select', tab_id: 5 }, ctx);
  assert.equal(selMcp.ok, true);
  assert.deepEqual(selMcp.keys, [
    { key: 'scope:guard-edge-work-a2', required: true },
    { key: 'tab:5', required: true },
  ]);
  assert.equal(classifyBskMcp('bsk_tabs', { action: 'select' }, ctx).code, CODES.NOT_OWNED);
  assert.equal(classifyBskMcp('bsk_tabs', { action: 'select', tab_id: 5, active: true }, ctx).code, CODES.FOREGROUND);
  assert.equal(classifyBskMcp('bsk_tabs', { action: 'select', tab_id: 5, focus: true }, ctx).code, CODES.FOREGROUND);
  assert.equal(classifyBskMcp('bsk_tabs', { action: 'create', active: true }, ctx).code, CODES.FOREGROUND);
  assert.equal(classifyBskMcp('bsk_tabs', { action: 'create' }, ctx).forwardArgs.active, false);
  assert.equal(classifyBskMcp('bsk_tabs', { action: 'borrow', tab_id: 7 }, ctx).code, CODES.GRANT);
  assert.equal(classifyBskMcp('bsk_tabs', { action: 'borrow', tab_id: 7 }, { ...ctx, grants: { tabBorrow: ['7'] } }).ok, true);
  assert.equal(classifyBskMcp('bsk_assist', { action: 'dialog_accept' }, ctx).code, CODES.GRANT);
  assert.equal(classifyBskMcp('bsk_assist', { action: 'dialog_dismiss' }, ctx).ok, true);
  assert.equal(classifyBskMcp('bsk_interact', { action: 'upload', params: { files: ['x.txt'] } }, ctx).code, CODES.GRANT);
  assert.equal(classifyBskMcp('bsk_interact', { action: 'evaluate', params: { expression: 'navigator.clipboard.readText()' } }, ctx).code, CODES.UNSAFE_CODE);
  assert.equal(classifyBskMcp('bsk_record', { action: 'start', url: 'https://example.com' }, ctx).code, CODES.FOREGROUND);
  assert.equal(classifyBskMcp('bsk_page', { action: 'navigate', invented: 1 }, ctx).code, CODES.UNKNOWN_FLAG);

  // CLI checks
  assert.equal(classifyBskCli(['open', 'https://example.com', '--focus'], ctx).code, CODES.FOREGROUND);
  assert.equal(classifyBskCli(['open', 'https://example.com', '--incognito'], ctx).code, CODES.UNBOUND);
  assert.equal(classifyBskCli(['open', 'https://example.com', '--unknown-flag'], ctx).code, CODES.UNKNOWN_FLAG);
  assert.equal(classifyBskCli(['window', 'focus'], ctx).code, CODES.FOREGROUND);
  assert.equal(classifyBskCli(['window', 'resize', '--width', '1280', '--height', '800'], ctx).ok, true);
  const selCli = classifyBskCli(['tab', 'select', '5'], ctx);
  assert.equal(selCli.ok, true);
  assert.deepEqual(selCli.keys, [
    { key: 'scope:guard-edge-work-a2', required: true },
    { key: 'tab:5', required: true },
  ]);
  assert.equal(classifyBskCli(['tab', 'select'], ctx).code, CODES.NOT_OWNED);
  assert.equal(classifyBskCli(['tab', 'select', '5', '--focus'], ctx).code, CODES.FOREGROUND);
  assert.equal(classifyBskCli(['tab', 'borrow', '7'], ctx).code, CODES.GRANT);
  assert.equal(classifyBskCli(['tab', 'borrow', '7'], { ...ctx, grants: { tabBorrow: ['7'] } }).ok, true);
  assert.equal(classifyBskCli(['daemon', 'start'], ctx).code, CODES.OPERATIONAL);
  const cliOpen = classifyBskCli(['open', 'https://example.com'], ctx);
  assert.equal(cliOpen.ok, true);
  assert.ok(cliOpen.forwardArgv.includes('--no-focus'));
  assert.ok(cliOpen.forwardArgv.includes('bsk-edge-synth-2'));
});

/* ------------------------------------------------------------------ 4. Concurrency, ownership leases, takeover & cancel */

test('dual agents run independent tabs concurrently while competing access to another agent or user tab is denied before mutation', async () => {
  const lockDir = makeTmpDir('guard-locks-');
  try {
    const store = new LeaseStore(lockDir);
    const binding = makeBinding('browse', 'chrome-personal');
    const guardA = new Guard({ controller: 'browse', binding, store, agent: 'agent-a' });
    const guardB = new Guard({ controller: 'browse', binding, store, agent: 'agent-b' });

    const calls = [];
    let nextTab = 100;
    const mockSend = async (tool, args) => {
      calls.push({ tool, args });
      if (tool === 'status') {
        return { content: [{ type: 'text', text: JSON.stringify({ extension: { browsers: [{ id: binding.browserId, connected: true }] } }) }] };
      }
      if (tool === 'tabs' && args.action === 'new') {
        const id = ++nextTab;
        return { content: [{ type: 'text', text: JSON.stringify({ tab: id }) }] };
      }
      if (tool === 'snapshot') {
        await new Promise((r) => setTimeout(r, 30));
        return { content: [{ type: 'text', text: JSON.stringify({ tab: args.tab, ok: true }) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
    };

    // Both agents open tabs concurrently (serialized cleanly by .create lock)
    const [openA, openB] = await Promise.all([
      guardA.execute('tabs', { action: 'new', url: 'https://a.example' }, mockSend),
      guardB.execute('tabs', { action: 'new', url: 'https://b.example' }, mockSend),
    ]);
    assert.equal(openA.blocked, undefined);
    assert.equal(openB.blocked, undefined);
    const tabA = JSON.parse(openA.result.content[0].text).tab;
    const tabB = JSON.parse(openB.result.content[0].text).tab;
    assert.notEqual(tabA, tabB);

    // Independent tabs run concurrently
    const [snapA, snapB] = await Promise.all([
      guardA.execute('snapshot', { tab: tabA }, mockSend),
      guardB.execute('snapshot', { tab: tabB }, mockSend),
    ]);
    assert.equal(snapA.blocked, undefined);
    assert.equal(snapB.blocked, undefined);

    // Competing agent B trying to touch agent A's tab is denied BEFORE reaching backend
    const beforeCount = calls.length;
    const hijack = await guardB.execute('click', { tab: tabA, ref: 'e1' }, mockSend);
    assert.equal(hijack.blocked.status, 'BLOCKED');
    assert.equal(hijack.blocked.code, CODES.OWNED_BY_OTHER);
    assert.equal(hijack.blocked.side_effects, 'none');
    assert.equal(calls.length, beforeCount);

    // Unowned user tab 999 is denied BEFORE reaching backend
    const userTab = await guardA.execute('click', { tab: 999, ref: 'e1' }, mockSend);
    assert.equal(userTab.blocked.code, CODES.NOT_OWNED);
    assert.equal(calls.length, beforeCount);

    // Bound browser disconnected -> fail closed without substituting another connected browser
    const guardC = new Guard({ controller: 'browse', binding, store, agent: 'agent-c' });
    const disconnectedSend = async (tool) => {
      if (tool === 'status') {
        return { content: [{ type: 'text', text: JSON.stringify({ extension: { browsers: [{ id: 'some-other-browser', connected: true }] } }) }] };
      }
      throw new Error('must not be called when bound browser is disconnected');
    };
    const subAttempt = await guardC.execute('tabs', { action: 'new', url: 'https://example.com' }, disconnectedSend);
    assert.equal(subAttempt.blocked.code, CODES.UNBOUND);
    assert.equal(subAttempt.blocked.side_effects, 'none');
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

test('human takeover fences mutations and retains internal fence until admitted in-flight action finishes', async () => {
  const lockDir = makeTmpDir('guard-takeover-');
  try {
    const store = new LeaseStore(lockDir);
    const binding = makeBinding('browse', 'chrome-personal');
    const guard = new Guard({ controller: 'browse', binding, store, agent: 'agent-t' });
    store.register(binding.profileKey, 'tab:55', 'agent-t');

    // Admit an in-flight action
    const p = guard.plan('click', { tab: 55, ref: 'e1' });
    const adm = await guard.admit(p);
    assert.equal(adm.ok, true);

    // Human takes over while action is in flight
    const f = store.fence(binding.profileKey, 'tab:55', 'human');
    assert.equal(f.ok, true);
    assert.equal(f.inflight, 1);

    // Retry / new call while fenced is blocked with HUMAN_TAKEOVER
    const blockedRetry = await guard.execute('snapshot', { tab: 55 }, async () => { throw new Error('must not run'); });
    assert.equal(blockedRetry.blocked.code, CODES.HUMAN);
    assert.equal(blockedRetry.blocked.side_effects, 'none');

    // Human requests release BEFORE in-flight finishes -> fence MUST be retained!
    const earlyRel = store.release(binding.profileKey, 'tab:55');
    assert.equal(earlyRel.released, false);
    assert.equal(earlyRel.pendingInflight, 1);

    // Still blocked while in-flight is running
    const stillFenced = await guard.execute('snapshot', { tab: 55 }, async () => { throw new Error('still fenced'); });
    assert.equal(stillFenced.blocked.code, CODES.HUMAN);
    assert.equal(stillFenced.blocked.releasePending, true);

    // Once the in-flight action finishes, the deferred release lifts the fence cleanly
    guard.complete(p, adm, { ok: true });
    let ran = false;
    const afterRelease = await guard.execute('snapshot', { tab: 55 }, async () => { ran = true; return { ok: true }; });
    assert.equal(afterRelease.blocked, undefined);
    assert.equal(ran, true);
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

test('cancel closes ONLY task-owned non-human tabs, leaves human-fenced and other-agent tabs untouched', async () => {
  const lockDir = makeTmpDir('guard-cancel-');
  try {
    const store = new LeaseStore(lockDir);
    const binding = makeBinding('browse', 'chrome-personal');
    const guardA = new Guard({ controller: 'browse', binding, store, agent: 'agent-a' });
    store.register(binding.profileKey, 'tab:11', 'agent-a');
    store.register(binding.profileKey, 'tab:12', 'agent-a');
    store.register(binding.profileKey, 'tab:21', 'agent-b');
    store.fence(binding.profileKey, 'tab:12', 'human'); // human took over tab 12

    const closedByBackend = [];
    const out = await guardA.cancel({
      graceMs: 100,
      send: async (tool, args) => {
        assert.equal(tool, 'tabs');
        assert.equal(args.action, 'close');
        closedByBackend.push(args.tab);
        return { isError: false };
      },
    });
    assert.equal(out.status, 'CANCELLED');
    assert.deepEqual(closedByBackend, ['11']);
    assert.deepEqual(out.closed, ['tab:11']);
    assert.deepEqual(out.leftToHuman, ['tab:12']);

    // tab:11 removed, tab:12 still human-fenced with owner=null, tab:21 still owned by agent-b
    assert.equal(store.get(binding.profileKey, 'tab:11'), null);
    const rec12 = store.get(binding.profileKey, 'tab:12');
    assert.equal(rec12.fence, 'human');
    assert.equal(rec12.owner, null);
    assert.equal(store.get(binding.profileKey, 'tab:21').owner, 'agent-b');
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ 5. End-to-end stdio MCP proxy + CLI */

function writeMockMcpScript(dir) {
  const scriptPath = path.join(dir, 'mock-mcp.mjs');
  fs.writeFileSync(scriptPath, `
import readline from 'node:readline';
import fs from 'node:fs';
const logFile = process.env.MOCK_LOG_FILE;
const log = (o) => logFile && fs.appendFileSync(logFile, JSON.stringify(o) + '\\n');
let tabSeq = 500;
const timers = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ recv: msg, BSK_AUTO_START: process.env.BSK_AUTO_START ?? null, ALLOW_FG: process.env.OPENCODE_BROWSER_ALLOW_FOREGROUND ?? null });
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '0.0.1' } } });
  }
  if (msg.method === 'tools/list') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'status' }, { name: 'tabs' }, { name: 'bsk_session' }] } });
  }
  if (msg.method === 'notifications/cancelled') {
    const t = timers.get(msg.params?.requestId);
    if (t) { clearTimeout(t); timers.delete(msg.params.requestId); }
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args = {} } = msg.params;
    if (name === 'status') {
      return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ extension: { browsers: [{ id: 'browse-chrome-synth-1', connected: true }] } }) }] } });
    }
    if (name === 'tabs' && args.action === 'new') {
      return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ tab: ++tabSeq, browser: args.browser }) }] } });
    }
    if (name === 'tabs' && args.action === 'close') {
      return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ closed: args.tab }) }] } });
    }
    if (name === 'snapshot' && args.timeout === 99999) {
      // Simulate slow in-flight call for takeover fencing test
      const t = setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'late' }] } }), 5000);
      timers.set(msg.id, t);
      return;
    }
    if (name === 'bsk_session' && args.action === 'browsers') {
      return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify([{ instance_id: 'bsk-edge-synth-2', connected: true }]) }] } });
    }
    if (name === 'bsk_session' && args.action === 'open') {
      return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ session_id: 'sess-1', tab_id: 77, browser: args.browser, focus: args.focus }) }] } });
    }
    return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ echoed: name, args }) }] } });
  }
});
`);
  return scriptPath;
}

function makeRpcClient(input, output) {
  const waiters = new Map();
  let buf = '';
  output.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && waiters.has(msg.id)) {
        const res = waiters.get(msg.id);
        waiters.delete(msg.id);
        res(msg);
      }
    }
  });
  let idSeq = 0;
  return {
    call(method, params = {}) {
      const id = ++idSeq;
      return new Promise((resolve) => {
        waiters.set(id, resolve);
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
  };
}

test('unbound stdio MCP proxy fails closed without ever spawning backend', async () => {
  const tmp = makeTmpDir('guard-unbound-');
  try {
    const logFile = path.join(tmp, 'backend.log');
    const mockScript = writeMockMcpScript(tmp);
    const store = new LeaseStore(path.join(tmp, 'locks'));
    const input = new PassThrough();
    const output = new PassThrough();
    const client = makeRpcClient(input, output);
    const routing = normalizeRouting(syntheticRoutingV1());
    const badBinding = resolveBinding({ routing, controller: 'browse', selector: 'Edge Automation' });

    const proxy = runProxy({
      controller: 'browse',
      bindingResult: badBinding,
      store,
      agent: 'a-unbound',
      backendCmd: [process.execPath, mockScript],
      input,
      output,
      env: { ...process.env, MOCK_LOG_FILE: logFile },
      watchMs: 0,
    });

    const init = await client.call('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'browser-guard');
    const blockedCall = await client.call('tools/call', { name: 'tabs', arguments: { action: 'new', url: 'https://example.com' } });
    assert.equal(blockedCall.result.isError, true);
    assert.equal(blockedCall.result.structuredContent.code, CODES.UNBOUND);
    assert.equal(fs.existsSync(logFile), false, 'backend must never be spawned when unbound');

    input.end();
    await proxy.done;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stdio MCP proxy enforces browse lifecycle, blocks forbidden calls before backend, and fences in-flight on human takeover', async () => {
  const tmp = makeTmpDir('guard-mcp-browse-');
  try {
    const logFile = path.join(tmp, 'backend.log');
    const mockScript = writeMockMcpScript(tmp);
    const store = new LeaseStore(path.join(tmp, 'locks'));
    const input = new PassThrough();
    const output = new PassThrough();
    const client = makeRpcClient(input, output);
    const routing = normalizeRouting(syntheticRoutingV1());
    const bindingResult = resolveBinding({ routing, controller: 'browse', selector: 'chrome-personal' });

    const proxy = runProxy({
      controller: 'browse',
      bindingResult,
      store,
      agent: 'agent-mcp',
      backendCmd: [process.execPath, mockScript],
      input,
      output,
      env: { ...process.env, MOCK_LOG_FILE: logFile, OPENCODE_BROWSER_ALLOW_FOREGROUND: '' },
      cancelGraceMs: 150,
      watchMs: 25,
    });

    await client.call('initialize', { protocolVersion: '2024-11-05' });
    const list = await client.call('tools/list');
    assert.ok(list.result.tools.some((t) => t.name === 'browser_guard'));

    // Forbidden call blocked before backend
    const badShow = await client.call('tools/call', { name: 'show', arguments: { tab: 501 } });
    assert.equal(badShow.result.structuredContent.code, CODES.FOREGROUND);

    // Open tab -> bound browser injected
    const opened = await client.call('tools/call', { name: 'tabs', arguments: { action: 'new', url: 'https://example.com' } });
    assert.equal(opened.result.isError, undefined);
    const tabPayload = JSON.parse(opened.result.content[0].text);
    assert.equal(tabPayload.tab, 501);
    assert.equal(tabPayload.browser, 'browse-chrome-synth-1');

    // Start slow in-flight snapshot, then trigger human takeover out of band -> fenced + cancelled!
    const inflightPromise = client.call('tools/call', { name: 'snapshot', arguments: { tab: 501, timeout: 99999 } });
    await new Promise((r) => setTimeout(r, 60));
    store.fence('chrome-personal', 'tab:501', 'human');
    const fencedRes = await inflightPromise;
    assert.equal(fencedRes.result.isError, true);
    assert.equal(fencedRes.result.structuredContent.code, CODES.FENCED_INFLIGHT);

    // Cancel via browser_guard tool -> tab 501 is human-fenced so leftToHuman, not closed!
    const cancelRes = await client.call('tools/call', { name: 'browser_guard', arguments: { action: 'cancel' } });
    assert.deepEqual(cancelRes.result.structuredContent.leftToHuman, ['tab:501']);
    assert.deepEqual(cancelRes.result.structuredContent.closed, []);

    const logged = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(logged.every((e) => e.recv?.params?.name !== 'show'), 'blocked show must never reach backend');
    assert.ok(logged.some((e) => e.recv?.method === 'notifications/cancelled'), 'takeover must send cancellation notification');

    input.end();
    await proxy.done;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stdio MCP proxy for bsk sets BSK_AUTO_START=0, injects bound instance & focus:false, and blocks --focus', async () => {
  const tmp = makeTmpDir('guard-mcp-bsk-');
  try {
    const logFile = path.join(tmp, 'backend.log');
    const mockScript = writeMockMcpScript(tmp);
    const store = new LeaseStore(path.join(tmp, 'locks'));
    const input = new PassThrough();
    const output = new PassThrough();
    const client = makeRpcClient(input, output);
    const routing = normalizeRouting(syntheticRoutingV1());
    const bindingResult = resolveBinding({ routing, controller: 'bsk', selector: 'edge-work' });

    const proxy = runProxy({
      controller: 'bsk',
      bindingResult,
      store,
      agent: 'agent-bsk',
      backendCmd: [process.execPath, mockScript],
      input,
      output,
      env: { ...process.env, MOCK_LOG_FILE: logFile },
      watchMs: 0,
    });

    await client.call('initialize', { protocolVersion: '2024-11-05' });
    const badFocus = await client.call('tools/call', { name: 'bsk_session', arguments: { action: 'open', focus: true, url: 'https://example.com' } });
    assert.equal(badFocus.result.structuredContent.code, CODES.FOREGROUND);

    const opened = await client.call('tools/call', { name: 'bsk_session', arguments: { action: 'open', url: 'https://example.com' } });
    const body = JSON.parse(opened.result.content[0].text);
    assert.equal(body.browser, 'bsk-edge-synth-2');
    assert.equal(body.focus, false);

    const logged = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(logged.every((e) => e.BSK_AUTO_START === '0'), 'bsk backend must always receive BSK_AUTO_START=0');

    input.end();
    await proxy.done;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI subcommands resolve, classify, run --dry-run, takeover, and release work end-to-end', async () => {
  const tmp = makeTmpDir('guard-cli-');
  try {
    const routingFile = path.join(tmp, 'routing.json');
    const lockDir = path.join(tmp, 'locks');
    fs.writeFileSync(routingFile, JSON.stringify(syntheticRoutingV1()));

    const run = async (args) => {
      let stdout = '';
      const code = await runCli(args, { env: { ...process.env, AGENTHUB_LOCK_DIR: lockDir }, out: (s) => { stdout += s; }, err: () => {} });
      return { code, json: JSON.parse(stdout.trim()) };
    };

    const okResolve = await run(['resolve', '--controller', 'browse', '--profile', 'acct-personal', '--routing', routingFile]);
    assert.equal(okResolve.code, 0);
    assert.equal(okResolve.json.binding.browserId, 'browse-chrome-synth-1');

    const badResolve = await run(['resolve', '--controller', 'browse', '--profile', 'Edge Automation', '--routing', routingFile]);
    assert.equal(badResolve.code, 3);
    assert.equal(badResolve.json.code, CODES.UNBOUND);

    const dryOk = await run(['run', '--controller', 'bsk', '--profile', 'edge-work', '--routing', routingFile, '--dry-run', '--', 'open', 'https://example.com']);
    assert.equal(dryOk.code, 0);
    assert.equal(dryOk.json.dryRun, true);
    assert.ok(dryOk.json.forwardArgv.includes('--no-focus'));

    const dryBad = await run(['run', '--controller', 'bsk', '--profile', 'edge-work', '--routing', routingFile, '--dry-run', '--', 'open', 'https://example.com', '--focus']);
    assert.equal(dryBad.code, 3);
    assert.equal(dryBad.json.code, CODES.FOREGROUND);

    const tk = await run(['takeover', '--profile', 'acct-personal', '--routing', routingFile, '--tab', '77']);
    assert.equal(tk.code, 0);
    assert.equal(tk.json.status, 'FENCED');

    const st = await run(['status', '--profile', 'acct-personal', '--routing', routingFile]);
    assert.equal(st.code, 0);
    assert.equal(st.json.profile, 'chrome-personal');
    assert.equal(st.json.leases.length, 1);

    const rel = await run(['release', '--profile', 'acct-personal', '--routing', routingFile, '--tab', '77']);
    assert.equal(rel.code, 0);
    assert.equal(rel.json.released, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('OPENCODE_BROWSER_ALLOW_FOREGROUND env blocks calls before forwarding', () => {
  const prev = process.env.OPENCODE_BROWSER_ALLOW_FOREGROUND;
  const lockDir = makeTmpDir('guard-env-');
  process.env.OPENCODE_BROWSER_ALLOW_FOREGROUND = '1';
  try {
    const store = new LeaseStore(lockDir);
    const guard = new Guard({ controller: 'browse', binding: makeBinding('browse', 'chrome-personal'), store, agent: 'a-env' });
    const p = guard.plan('status', {});
    assert.equal(p.status, 'BLOCKED');
    assert.equal(p.code, CODES.ENV);
    assert.equal(p.side_effects, 'none');
  } finally {
    if (prev === undefined) delete process.env.OPENCODE_BROWSER_ALLOW_FOREGROUND;
    else process.env.OPENCODE_BROWSER_ALLOW_FOREGROUND = prev;
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});

test('browse CLI positional tabs new/close/unknown, dialog accept, and navigate back enforce binding and ownership', async () => {
  const ctxChrome = { binding: makeBinding('browse', 'chrome-personal'), grants: {}, agent: 'a-pos' };

  // tabs new <url> -> create + verifyConnected + --browser injected
  const tNew = classifyBrowseCli(['tabs', 'new', 'http://127.0.0.1:31321/'], ctxChrome);
  assert.equal(tNew.ok, true);
  assert.equal(tNew.op, 'create');
  assert.equal(tNew.verifyConnected, true);
  assert.equal(tNew.forwardArgs.action, 'new');
  assert.equal(tNew.forwardArgs.url, 'http://127.0.0.1:31321/');
  assert.equal(tNew.forwardArgs.browser, 'browse-chrome-synth-1');
  assert.deepEqual(tNew.forwardArgv.slice(-2), ['--browser', 'browse-chrome-synth-1']);

  // tabs close --tab <id> and tabs close <id> -> close requiring ownership
  const tCloseFlag = classifyBrowseCli(['tabs', 'close', '--tab', '999'], ctxChrome);
  assert.equal(tCloseFlag.ok, true);
  assert.equal(tCloseFlag.op, 'close');
  assert.deepEqual(tCloseFlag.keys, [{ key: 'tab:999', required: true }]);

  const tClosePos = classifyBrowseCli(['tabs', 'close', '999'], ctxChrome);
  assert.equal(tClosePos.ok, true);
  assert.equal(tClosePos.op, 'close');
  assert.deepEqual(tClosePos.keys, [{ key: 'tab:999', required: true }]);

  // tabs list -> read
  const tList = classifyBrowseCli(['tabs', 'list'], ctxChrome);
  assert.equal(tList.ok, true);
  assert.equal(tList.op, 'read');

  // unrecognized tabs positional sub-action -> fail closed UNKNOWN_ACTION
  const tBad = classifyBrowseCli(['tabs', 'focus', '999'], ctxChrome);
  assert.equal(tBad.status, 'BLOCKED');
  assert.equal(tBad.code, CODES.UNKNOWN_ACTION);
  assert.equal(tBad.side_effects, 'none');

  // positional dialog accept blocked without grant; navigate back without tab blocked
  const dAccept = classifyBrowseCli(['dialog', 'accept', '--tab', '10'], ctxChrome);
  assert.equal(dAccept.status, 'BLOCKED');
  assert.equal(dAccept.code, CODES.GRANT);

  const nBack = classifyBrowseCli(['navigate', 'back'], ctxChrome);
  assert.equal(nBack.status, 'BLOCKED');
  assert.equal(nBack.code, CODES.NOT_OWNED);

  // End-to-end runCli regression with mock browse CLI:
  // Only browse-chrome-synth-1 is connected; browse-edge-synth-2 is disconnected.
  const tmp = makeTmpDir('guard-cli-tabs-');
  try {
    const routingFile = path.join(tmp, 'routing.json');
    const lockDir = path.join(tmp, 'locks');
    const logFile = path.join(tmp, 'browse-cli.log');
    const mockCli = path.join(tmp, 'mock-browse.mjs');
    fs.writeFileSync(routingFile, JSON.stringify(syntheticRoutingV1()));
    fs.writeFileSync(mockCli, `
import fs from 'node:fs';
const argv = process.argv.slice(2);
fs.appendFileSync(process.env.MOCK_CLI_LOG, JSON.stringify(argv) + '\\n');
if (argv[0] === 'status') {
  process.stdout.write(JSON.stringify({ connected: true, extension: { browsers: [{ id: 'browse-chrome-synth-1', connected: true }] } }) + '\\n');
} else if (argv[0] === 'tabs' && argv[1] === 'new') {
  process.stdout.write(JSON.stringify({ tab: 2104953012, browser: argv[argv.indexOf('--browser') + 1] }) + '\\n');
} else if (argv[0] === 'tabs' && argv[1] === 'close') {
  process.stdout.write(JSON.stringify({ closed: true }) + '\\n');
}
`);
    const backendJson = JSON.stringify([process.execPath, mockCli]);
    const run = async (args) => {
      let stdout = '';
      const code = await runCli(args, {
        env: { ...process.env, AGENTHUB_LOCK_DIR: lockDir, MOCK_CLI_LOG: logFile },
        out: (s) => { stdout += s; },
        err: () => {},
      });
      return { code, stdout: stdout.trim(), json: JSON.parse(stdout.trim()) };
    };

    // 1. Disconnected edge profile MUST fail closed on `tabs new <url>` (never open a tab in Chrome!)
    const edgeOpen = await run([
      'run', '--controller', 'browse', '--profile', 'edge-work', '--agent', 'agent-a',
      '--routing', routingFile, '--backend-json', backendJson,
      '--', 'tabs', 'new', 'http://127.0.0.1:31321/',
    ]);
    assert.equal(edgeOpen.code, 3);
    assert.equal(edgeOpen.json.status, 'BLOCKED');
    assert.equal(edgeOpen.json.code, CODES.UNBOUND);
    assert.equal(edgeOpen.json.side_effects, 'none');

    // Verify backend saw status probe only and NEVER saw `tabs new`
    const logAfterEdge = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(logAfterEdge.every((a) => a[0] === 'status'), 'disconnected edge tabs new must never reach backend');

    // 2. Connected chrome profile opens tab, injects --browser, and registers lease
    const chromeOpen = await run([
      'run', '--controller', 'browse', '--profile', 'chrome-personal', '--agent', 'agent-a',
      '--routing', routingFile, '--backend-json', backendJson,
      '--', 'tabs', 'new', 'http://127.0.0.1:31321/',
    ]);
    assert.equal(chromeOpen.code, 0);
    assert.equal(chromeOpen.json.tab, 2104953012);
    assert.equal(chromeOpen.json.browser, 'browse-chrome-synth-1');

    const store = new LeaseStore(lockDir);
    assert.equal(store.get('chrome-personal', 'tab:2104953012')?.owner, 'agent-a');

    // 3. Unowned user tab cannot be closed via `tabs close --tab <id>`
    const closeUnowned = await run([
      'run', '--controller', 'browse', '--profile', 'chrome-personal', '--agent', 'agent-a',
      '--routing', routingFile, '--backend-json', backendJson,
      '--', 'tabs', 'close', '--tab', '999999',
    ]);
    assert.equal(closeUnowned.code, 3);
    assert.equal(closeUnowned.json.code, CODES.NOT_OWNED);
    assert.equal(closeUnowned.json.side_effects, 'none');

    // 4. Competing agent-b cannot close agent-a's tab via `tabs close --tab <id>`
    const closeOther = await run([
      'run', '--controller', 'browse', '--profile', 'chrome-personal', '--agent', 'agent-b',
      '--routing', routingFile, '--backend-json', backendJson,
      '--', 'tabs', 'close', '--tab', '2104953012',
    ]);
    assert.equal(closeOther.code, 3);
    assert.equal(closeOther.json.code, CODES.OWNED_BY_OTHER);

    // 5. Owning agent-a can close its own tab and lease is cleared
    const closeOwned = await run([
      'run', '--controller', 'browse', '--profile', 'chrome-personal', '--agent', 'agent-a',
      '--routing', routingFile, '--backend-json', backendJson,
      '--', 'tabs', 'close', '--tab', '2104953012',
    ]);
    assert.equal(closeOwned.code, 0);
    assert.equal(store.get('chrome-personal', 'tab:2104953012'), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CORE-156: bsk tab select allows switching owned tabs in agent scope while blocking unowned, other-agent, human-fenced, and foreground focus', async () => {
  const lockDir = makeTmpDir('guard-tab-select-');
  try {
    const store = new LeaseStore(lockDir);
    const binding = makeBinding('bsk', 'edge-work');
    const guardA = new Guard({ controller: 'bsk', binding, store, agent: 'agent-a' });
    const guardB = new Guard({ controller: 'bsk', binding, store, agent: 'agent-b' });

    const calls = [];
    let nextTab = 76;
    const mockSend = async (tool, args) => {
      calls.push({ tool, args });
      if (tool === 'bsk_session' && args.action === 'browsers') {
        return { content: [{ type: 'text', text: JSON.stringify([{ instance_id: binding.browserId, connected: true }]) }] };
      }
      if (tool === 'bsk_session' && args.action === 'open') {
        return { content: [{ type: 'text', text: JSON.stringify({ session_id: 'sess-a', tab_id: ++nextTab }) }] };
      }
      if (tool === 'bsk_tabs' && args.action === 'create') {
        return { content: [{ type: 'text', text: JSON.stringify({ tab_id: ++nextTab }) }] };
      }
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, selected: args.tab_id }) }] };
    };

    // Agent A opens session (tab 77) and creates a second tab (tab 78)
    const openA = await guardA.execute('bsk_session', { action: 'open', url: 'https://a.example' }, mockSend);
    assert.equal(openA.blocked, undefined);
    const create2 = await guardA.execute('bsk_tabs', { action: 'create', url: 'https://b.example' }, mockSend);
    assert.equal(create2.blocked, undefined);
    assert.equal(store.get(binding.profileKey, 'tab:77')?.owner, 'agent-a');
    assert.equal(store.get(binding.profileKey, 'tab:78')?.owner, 'agent-a');

    // Selecting owned tabs 77 and 78 succeeds without foreground activation
    const sel77 = await guardA.execute('bsk_tabs', { action: 'select', tab_id: 77 }, mockSend);
    assert.equal(sel77.blocked, undefined);
    const sel78 = await guardA.execute('bsk_tabs', { action: 'select', tab_id: 78 }, mockSend);
    assert.equal(sel78.blocked, undefined);

    // Selecting unowned/human tab 999 fails closed before reaching backend
    const countBefore = calls.length;
    const selUnowned = await guardA.execute('bsk_tabs', { action: 'select', tab_id: 999 }, mockSend);
    assert.equal(selUnowned.blocked.status, 'BLOCKED');
    assert.equal(selUnowned.blocked.code, CODES.NOT_OWNED);
    assert.equal(selUnowned.blocked.side_effects, 'none');
    assert.equal(calls.length, countBefore);

    // Selecting with focus/active fails closed with FOREGROUND_FORBIDDEN
    const selFocus = await guardA.execute('bsk_tabs', { action: 'select', tab_id: 77, focus: true }, mockSend);
    assert.equal(selFocus.blocked.code, CODES.FOREGROUND);
    assert.equal(calls.length, countBefore);

    // Competing agent B (even with its own session) cannot select agent A's tab 77
    const openB = await guardB.execute('bsk_session', { action: 'open', url: 'https://c.example' }, mockSend);
    assert.equal(openB.blocked, undefined);
    const countBeforeHijack = calls.length;
    const selOther = await guardB.execute('bsk_tabs', { action: 'select', tab_id: 77 }, mockSend);
    assert.equal(selOther.blocked.code, CODES.OWNED_BY_OTHER);
    assert.equal(calls.length, countBeforeHijack);

    // Human takeover fences tab 77 -> agent A can no longer select it
    store.fence(binding.profileKey, 'tab:77', 'human');
    const selFenced = await guardA.execute('bsk_tabs', { action: 'select', tab_id: 77 }, mockSend);
    assert.equal(selFenced.blocked.code, CODES.HUMAN);
    assert.equal(calls.length, countBeforeHijack);
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
});
