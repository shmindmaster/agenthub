#!/usr/bin/env node
// cua-guard: default-deny, zero-dependency guard (stdio MCP server + CLI) in front of the
// pinned `agent-desktop` accessibility CLI. Goal: visible, inspectable, NON-ACTIVATING and
// input-independent desktop (CUA) control with the human always in control.
//
//  - The guard never forwards raw arguments. It builds the backend argv itself from a strict,
//    validated schema and never emits `--headed`, so physical input / focus is unreachable.
//  - Foreground, global input, clipboard, window-management, launch and unknown tools return
//    {status:"BLOCKED", code:"FOREGROUND_REQUIRED", side_effects:"none"} BEFORE execution. There is
//    no automatic fallback to any other mode, tool or wrapper.
//  - Writes need an allowlist (app exe + version + class + action) that comes from an overlay file
//    or an explicit injected fixture. Public-only default = read-only; writes fail closed.
//  - Writes need pid + hwnd + snapshot_id issued by this guard; hwnd must belong to pid and the
//    window class must still match the one captured with the snapshot.
//  - One controller (lease) per window, human-takeover fencing, per-call timeout, process-tree kill,
//    and a fence that is retained until every admitted in-flight action has terminated.
//  - Startup/per-call overlay detection and before/after foreground, cursor and clipboard telemetry.
//
// Usage:
//   node scripts/cua-guard.mjs mcp                       stdio MCP server
//   node scripts/cua-guard.mjs call <tool> '<json-args>' one-shot CLI call (state persisted on disk)
//   node scripts/cua-guard.mjs doctor                    print policy + backend verification
//   node scripts/cua-guard.mjs release <hwnd> [--human]  release a fence/lease
// Environment (generic names): AGENTHUB_CUA_BACKEND, AGENTHUB_CUA_BACKEND_SHA256,
//   AGENTHUB_CUA_ALLOWLIST, AGENTHUB_CUA_QUALIFICATION=1, AGENTHUB_CUA_STATE_DIR.
// Optional Open Computer Use backend: AGENTHUB_CUA_BACKEND_KIND=open-computer-use with
//   AGENTHUB_CUA_OCU_EXE (path to open-computer-use.exe) and optional AGENTHUB_CUA_OCU_SHA256.
//   Its element indexes live in the MCP child, so writes work in `mcp` mode only; one-shot
//   `call` writes fail closed with SNAPSHOT_STALE.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { LeaseStore, defaultControllerId, pidAlive } from './lease-store.mjs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

export const GUARD_VERSION = '1.1.0';
// Pinned public vendor artifact: agent-desktop v1.4.0, x86_64-pc-windows-msvc, extracted agent-desktop.exe.
export const PINNED_BACKEND = Object.freeze({
  name: 'agent-desktop',
  version: '1.4.0',
  archive: 'agent-desktop-v1.4.0-x86_64-pc-windows-msvc.tar.gz',
  archiveSha256: 'd06458d3780ff3e39816940d863e3e81cb3b5150ce35d9da482b36f0f832dcad',
  exeSha256: '0a07be6eb122c0a27e3a21e559fe060feedf78178facb98ea8d55db7d2a9f8ff',
});

// Optional second backend (AGENTHUB_CUA_BACKEND_KIND=open-computer-use): the Windows build of the
// `open-computer-use` npm package 1.1.7, dist/windows/amd64/open-computer-use.exe, run as a stdio MCP server.
export const PINNED_OCU_BACKEND = Object.freeze({
  name: 'open-computer-use',
  version: '1.1.7',
  exeSha256: '76a8a23371dd23c3c572233e1c7594c7e543d02aa219090afa3e9322eebaf3f9',
});

// ---------------------------------------------------------------------------------------------
// Policy tables
// ---------------------------------------------------------------------------------------------
export const READ_TOOLS = Object.freeze(['list_apps', 'list_windows', 'snapshot', 'window_screenshot', 'status', 'cancel']);
export const CONTROL_TOOLS = Object.freeze(['takeover', 'release']);
export const WRITE_TOOLS = Object.freeze(['set_value', 'invoke', 'toggle', 'select', 'expand_collapse', 'scroll']);

const HARD_BLOCKED = new Set([
  'focus_window', 'focus', 'bring_to_front', 'activate', 'activate_window', 'launch', 'launch_app', 'close_app', 'kill_app',
  'minimize', 'maximize', 'restore', 'move_window', 'resize_window', 'move', 'resize', 'set_window_frame',
  'open_system_surface', 'key', 'hotkey', 'press', 'press_key', 'type', 'type_text', 'key_down', 'key_up',
  'mouse', 'mouse_move', 'mouse_click', 'mouse_down', 'mouse_up', 'mouse_wheel', 'drag', 'hover', 'click',
  'double_click', 'triple_click', 'right_click', 'click_at', 'move_cursor', 'cursor_overlay', 'scroll_to',
  'clear', 'session', 'sandbox', 'batch', 'trace', 'run_script', 'run_steps', 'set_config',
]);
const HARD_BLOCKED_PATTERNS = [/^clipboard/, /clipboard/, /^(global_)?(key|hotkey|mouse)/, /cursor/, /overlay/, /^notification/, /_notification/, /headed/, /foreground/];
const FORBIDDEN_ARG_KEYS = new Set([
  'headed', '--headed', 'focus', 'activate', 'bring_to_front', 'foreground', 'x', 'y', 'xy', 'coords', 'coordinates', 'point',
  'window_xy', 'delivery_mode', 'physical', 'force', 'cursor', 'hotkey', 'keys', 'clipboard', 'paste',
]);
const OVERLAY_CLASS = /(agentcursoroverlay|cursoroverlay|cua\.|overlay)/i;

export const blocked = (code, reason, extra = {}) => ({ status: 'BLOCKED', code, reason, side_effects: 'none', ...extra });
export const normalizeTool = (name) => String(name ?? '').trim().toLowerCase().replace(/^desktop[_-]/, '').replace(/-/g, '_');
export function classifyTool(name) {
  const n = normalizeTool(name);
  if (READ_TOOLS.includes(n)) return { kind: 'read', tool: n };
  if (CONTROL_TOOLS.includes(n)) return { kind: 'control', tool: n };
  if (WRITE_TOOLS.includes(n)) return { kind: 'write', tool: n };
  if (HARD_BLOCKED.has(n) || HARD_BLOCKED_PATTERNS.some((re) => re.test(n))) return { kind: 'blocked', tool: n, reason: 'hard_blocked_tool' };
  return { kind: 'blocked', tool: n, reason: 'unknown_tool_default_deny' };
}

// ---------------------------------------------------------------------------------------------
// Allowlist
// ---------------------------------------------------------------------------------------------
export function loadAllowlist(path) {
  if (!path || !existsSync(path)) return { schemaVersion: 1, apps: [], capabilities: {}, source: null };
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return normalizeAllowlist(raw, path);
}
export function normalizeAllowlist(raw, source = 'inline') {
  if (!raw || raw.schemaVersion !== 1) throw new Error(`cua allowlist: unsupported schemaVersion (${raw?.schemaVersion}); failing before use`);
  const apps = (raw.apps ?? []).map((a) => ({
    exe: String(a.exe ?? '').toLowerCase(),
    versions: a.versions ?? [],
    classes: (a.classes ?? []).map(String),
    actions: (a.actions ?? []).map(normalizeTool),
    status: a.status ?? 'qualified',
  }));
  return { schemaVersion: 1, apps, capabilities: raw.capabilities ?? {}, source };
}
function versionMatches(patterns, version) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return patterns.some((p) => p === '*' || p === version || (p.endsWith('*') && String(version ?? '').startsWith(p.slice(0, -1))));
}
export function writeAllowed(allowlist, desc, action, { qualification = false } = {}) {
  const exe = String(desc?.exe ?? '').toLowerCase();
  for (const a of allowlist?.apps ?? []) {
    if (a.exe !== exe) continue;
    if (a.status !== 'qualified' && !qualification) continue;
    if (!versionMatches(a.versions, desc.version)) continue;
    const cls = desc.className ?? desc.class;
    if (a.classes.length && !a.classes.includes(cls)) continue;
    if (a.actions.includes(action)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Process helpers + real backend (agent-desktop CLI) + real Win32 probe (PowerShell sidecar)
// ---------------------------------------------------------------------------------------------
export async function sha256File(path) {
  const h = createHash('sha256');
  await new Promise((res, rej) => createReadStream(path).on('data', (d) => h.update(d)).on('end', res).on('error', rej));
  return h.digest('hex');
}
function killTree(pid) {
  return new Promise((res) => {
    if (!pid) return res();
    const k = spawn(process.platform === 'win32' ? 'taskkill' : 'kill', process.platform === 'win32' ? ['/PID', String(pid), '/T', '/F'] : ['-9', String(pid)], { windowsHide: true, stdio: 'ignore' });
    k.on('error', () => res());
    k.on('close', () => res());
  });
}
const ENV_ALLOW = ['PATH', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'USERNAME', 'COMSPEC', 'PROCESSOR_ARCHITECTURE', 'HOME'];

export class AgentDesktopBackend {
  constructor({ exe, home, expectedSha256 = PINNED_BACKEND.exeSha256 }) {
    this.exe = exe; this.home = home; this.expectedSha256 = expectedSha256; this.children = new Map(); this.verified = false;
    this.pin = PINNED_BACKEND;
  }
  async verify() {
    if (!this.exe || !existsSync(this.exe)) return { ok: false, code: 'BACKEND_NOT_CONFIGURED' };
    const sha = await sha256File(this.exe);
    if (this.expectedSha256 && sha !== this.expectedSha256.toLowerCase()) return { ok: false, code: 'BACKEND_HASH_MISMATCH', sha256: sha };
    this.verified = true;
    return { ok: true, sha256: sha };
  }
  async run(argv, { stdin = null, timeoutMs = 8000 } = {}) {
    if (!this.verified) { const v = await this.verify(); if (!v.ok) return { code: -1, stdout: '', stderr: v.code, backendError: v.code }; }
    if (argv.some((a) => /^--?headed$/i.test(a))) return { code: -1, stdout: '', stderr: 'headed_refused', backendError: 'HEADED_REFUSED' };
    const env = {};
    for (const k of ENV_ALLOW) if (process.env[k] !== undefined) env[k] = process.env[k];
    if (this.home) { mkdirSync(this.home, { recursive: true }); env.AGENT_DESKTOP_HOME = this.home; }
    return new Promise((resolveRun) => {
      const child = spawn(this.exe, argv, { windowsHide: true, shell: false, env, stdio: ['pipe', 'pipe', 'pipe'] });
      const rec = { child, timedOut: false };
      this.children.set(child.pid, rec);
      let out = ''; let err = '';
      child.stdout.on('data', (d) => { if (out.length < 4_000_000) out += d; });
      child.stderr.on('data', (d) => { if (err.length < 200_000) err += d; });
      const timer = setTimeout(() => { rec.timedOut = true; killTree(child.pid); }, timeoutMs);
      child.on('error', (e) => { clearTimeout(timer); this.children.delete(child.pid); resolveRun({ code: -1, stdout: out, stderr: String(e), backendError: 'SPAWN_FAILED', pid: child.pid }); });
      child.on('close', (code) => { clearTimeout(timer); this.children.delete(child.pid); resolveRun({ code, stdout: out, stderr: err, timedOut: rec.timedOut, pid: child.pid }); });
      if (stdin !== null) child.stdin.end(stdin); else child.stdin.end();
    });
  }
  async killAll() {
    const kids = [...this.children.values()];
    await Promise.all(kids.map((r) => killTree(r.child.pid)));
    // wait until every child 'close' event removed it (process tree is terminated)
    const t0 = Date.now();
    while (this.children.size && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 25));
    return { killed: kids.length, remaining: this.children.size };
  }
}

// ---------------------------------------------------------------------------------------------
// Open Computer Use backend. Same interface as AgentDesktopBackend: run(argv) takes the argv the guard
// already builds for agent-desktop, translates it into calls on a long-lived `open-computer-use.exe mcp`
// child, and returns one agent-desktop-style JSON envelope line, so the guard core is unchanged.
// Only accessibility paths are reachable: type_text, press_key, drag, coordinate clicks and every
// click_method other than `accessibility` are refused here as well as by the guard.
// ---------------------------------------------------------------------------------------------
export const OCU_FORCED_ENV = Object.freeze({
  OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS: '0',
  OPEN_COMPUTER_USE_WINDOWS_ALLOW_FOCUS_ACTIONS: '0',
  OPEN_COMPUTER_USE_WINDOWS_ALLOW_APP_LAUNCH: '0',
});
// 'scroll' is excluded: OCU 1.1.7 falls back to posted wheel messages when UIA scrolling is unavailable,
// even with global pointer fallbacks off, which breaks the guard's accessibility-only scroll contract.
export const OCU_ALLOWED_TOOLS = Object.freeze(['list_apps', 'list_windows', 'get_app_state', 'click', 'perform_secondary_action', 'set_value']);
const OCU_FORBIDDEN_ARGS = ['x', 'y', 'from_x', 'from_y', 'to_x', 'to_y', 'text', 'key', 'key_method', 'mouse_button', 'click_count'];

export function checkOcuCall(name, args = {}) {
  if (!OCU_ALLOWED_TOOLS.includes(name)) return `ocu_tool_not_allowed:${name}`;
  for (const k of OCU_FORBIDDEN_ARGS) if (k in args) return `ocu_argument_not_allowed:${k}`;
  if (name === 'click' && (args.click_method !== 'accessibility' || args.element_index === undefined)) return 'ocu_click_must_be_accessibility_by_element';
  return null;
}

/** Line-delimited JSON-RPC client for `open-computer-use.exe mcp`. */
export class OcuMcpClient {
  constructor({ exe, env }) { this.exe = exe; this.env = env; this.child = null; this.pending = new Map(); this.seq = 0; this.buf = ''; this.version = null; this.closed = null; this.dead = false; }
  get pid() { return this.child?.pid; }
  markDead(err) {
    this.dead = true;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
  async start() {
    if (this.dead) throw new Error('ocu_child_dead');
    if (this.ready) return this.ready;
    this.child = spawn(this.exe, ['mcp'], { windowsHide: true, shell: false, env: this.env, stdio: ['pipe', 'pipe', 'ignore'] });
    const child = this.child;
    const onExit = () => { try { child.kill(); } catch { /* already gone */ } };
    process.once('exit', onExit);
    this.closed = new Promise((res) => child.on('close', () => {
      process.removeListener('exit', onExit);
      this.markDead(new Error('ocu_child_closed')); res(true);
    }));
    child.on('error', (e) => this.markDead(e));
    child.stdin.on('error', (e) => this.markDead(e));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      this.buf += d; let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.method !== undefined) continue; // server-initiated request/notification, never a response
        const p = this.pending.get(m.id); if (!p) continue;
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(`ocu_rpc_error:${m.error.message ?? m.error.code}`)); else p.resolve(m.result);
      }
    });
    this.ready = (async () => {
      const init = await this.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'cua-guard', version: GUARD_VERSION } });
      this.version = init?.serverInfo?.version ?? null;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      return init;
    })();
    return this.ready;
  }
  request(method, params) {
    return new Promise((resolveReq, rejectReq) => {
      if (this.dead) { rejectReq(new Error('ocu_child_dead')); return; }
      const id = ++this.seq; this.pending.set(id, { resolve: resolveReq, reject: rejectReq });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async call(name, args) {
    const bad = checkOcuCall(name, args); if (bad) throw new Error(bad);
    await this.start();
    return this.request('tools/call', { name, arguments: args });
  }
  /** Kill the child tree; resolves true once the child has closed, false if it was still alive after 5s. */
  async kill() {
    if (!this.child) return true;
    this.dead = true;
    const c = this.closed; await killTree(this.child.pid);
    return Promise.race([c, new Promise((res) => setTimeout(() => res(false), 5000))]);
  }
}

const ocuText = (result) => (result?.content ?? []).filter((p) => p.type === 'text').map((p) => p.text).join('\n');

/** Parse `list_apps` text lines: `name -- exe [running, pid=N, window=Title]`. */
export function parseOcuApps(text) {
  const apps = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^(.*?) -- (\S+) \[(.*)\]\s*$/.exec(line.trim()); if (!m) continue;
    const meta = m[3]; const pid = /pid=(\d+)/.exec(meta)?.[1];
    apps.push({ name: m[1], exe: m[2], running: /^running\b/.test(meta), pid: pid ? Number(pid) : undefined, title: /window=(.*)$/.exec(meta)?.[1] });
  }
  return apps;
}

/** Parse the `get_app_state` accessibility text into a nested tree of guard refs `@sid:eN`. */
export function parseOcuTree(text, sid) {
  // OCU appends response metadata after the tree, separated by a blank line: the screenshot-omitted /
  // unavailable notice, then optionally the selected text or focused-element summary. That text is not part
  // of any node (and selected text is app content that could hold node-shaped lines), so cut it off at the
  // first such footer. A name that forges the footer only truncates the tree, which fails closed.
  let body = String(text ?? '');
  const foot = /\r?\n\r?\n(?:Screenshot omitted by include_screenshot=false|Screenshot unavailable\.)/.exec(body);
  if (foot) body = body.slice(0, foot.index);
  const lines = body.split(/\r?\n/);
  const raw = [];
  let header = {};
  for (const line of lines) {
    const m = /^(\t+)(\d+) (.*)$/.exec(line);
    if (m) { raw.push({ depth: m[1].length, index: Number(m[2]), text: m[3] }); continue; }
    if (!raw.length) {
      const a = /^App=(\S+) \(pid (\d+)\)/.exec(line); if (a) header = { ...header, exe: a[1], pid: Number(a[2]) };
      const w = /^Window: "(.*?)"/.exec(line); if (w) header = { ...header, window: w[1] };
      continue;
    }
    if (line.trim()) raw[raw.length - 1].text += '\n' + line.trim(); // a name continued on the next line
  }
  // OCU numbers elements 0, 1, 2, ... in tree order with no gaps (also under a node cap). Any other
  // sequence means a name contained text shaped like a node line (app content can do that), so the tree
  // cannot be trusted for element targeting: callers refuse writes from an ambiguous snapshot.
  const ambiguous = raw.some((r, k) => r.index !== k);
  const nodes = new Map(); const roots = []; const stack = [];
  for (const r of raw) {
    let t = r.text; const node = { ref: `@${sid}:e${r.index}`, ref_id: `@${sid}:e${r.index}`, index: r.index };
    const f = /Frame: \{x: (-?\d+), y: (-?\d+), width: (-?\d+), height: (-?\d+)\}\s*$/.exec(t);
    if (f) { node.frame = { x: +f[1], y: +f[2], width: +f[3], height: +f[4] }; t = t.slice(0, f.index); }
    const sa = /\s*Secondary Actions: ([^\n]*?)\s*$/.exec(t);
    node.actions = sa ? sa[1].split(',').map((s) => s.trim()).filter(Boolean) : [];
    if (sa) t = t.slice(0, sa.index);
    const id = /\s*ID: (\S+)\s*$/.exec(t); if (id) { node.id = id[1]; t = t.slice(0, id.index); }
    const sp = t.indexOf(' ');
    node.role = (sp < 0 ? t : t.slice(0, sp)).trim();
    const name = (sp < 0 ? '' : t.slice(sp + 1)).trim(); if (name) node.name = name;
    nodes.set(r.index, node);
    while (stack.length && stack.at(-1).depth >= r.depth) stack.pop();
    if (stack.length) (stack.at(-1).node.children ??= []).push(node); else roots.push(node);
    stack.push({ depth: r.depth, node });
  }
  const tree = roots.length === 1 ? roots[0] : { role: 'window', name: header.window, children: roots };
  return { header, tree, nodes, ambiguous };
}

function parseArgv(argv) {
  const [cmd, ...rest] = argv; const flags = {}; const pos = []; let i = 0;
  const VALUED = new Set(['--timeout-ms', '--window-id', '--max-depth', '--app', '--direction', '--amount']);
  const BOOL = new Set(['--compact', '-i', '--stdin']);
  for (; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') { pos.push(...rest.slice(i + 1)); break; }
    if (VALUED.has(a)) { flags[a] = rest[++i]; continue; }
    if (BOOL.has(a)) { flags[a] = true; continue; }
    if (a.startsWith('-')) return { cmd, error: `unsupported_flag:${a}` };
    pos.push(a);
  }
  return { cmd, flags, pos };
}

export class OpenComputerUseBackend {
  constructor({ exe, expectedSha256 = PINNED_OCU_BACKEND.exeSha256, clientFactory = null, idFactory = null } = {}) {
    this.exe = exe; this.expectedSha256 = expectedSha256; this.verified = false; this.pin = PINNED_OCU_BACKEND;
    this.clientFactory = clientFactory ?? (() => {
      const env = {}; for (const k of ENV_ALLOW) if (process.env[k] !== undefined) env[k] = process.env[k];
      return new OcuMcpClient({ exe: this.exe, env: { ...env, ...OCU_FORCED_ENV } });
    });
    this.idFactory = idFactory ?? (() => 'o' + createHash('sha256').update(`${Date.now()}:${Math.random()}`).digest('hex').slice(0, 12));
    // OCU element indexes refer to the latest observation of an app, and app names can alias (notepad vs
    // notepad.exe). So exactly one snapshot is live at a time: any new snapshot, screenshot or write
    // retires it, and a ref is accepted only from that live snapshot.
    this.client = null; this.children = new Map(); this.live = null; this.killing = null;
    // A child whose termination was not confirmed stays here until it is; no replacement starts meanwhile.
    this.zombie = null;
    // OCU builds a fresh observation after every action, and that observation captures the window. The guard
    // admits writes from this backend only on hosts where non-activating window capture is qualified.
    this.capturesOnWrite = true;
  }
  async verify() {
    if (!this.exe || !existsSync(this.exe)) return { ok: false, code: 'BACKEND_NOT_CONFIGURED' };
    const sha = await sha256File(this.exe);
    if (this.expectedSha256 && sha !== this.expectedSha256.toLowerCase()) return { ok: false, code: 'BACKEND_HASH_MISMATCH', sha256: sha };
    this.verified = true;
    return { ok: true, sha256: sha };
  }
  async run(argv, { stdin = null, timeoutMs = 8000 } = {}) {
    if (argv.some((a) => /^--?headed$/i.test(a))) return { code: -1, stdout: '', stderr: 'headed_refused', backendError: 'HEADED_REFUSED' };
    if (this.killing) await this.killing;
    if (this.zombie) {
      const k = await this.killAll();
      if (k.remaining) return { code: -1, stdout: '', stderr: 'backend_child_alive', backendError: 'BACKEND_CHILD_ALIVE' };
    }
    if (!this.client || this.client.dead) {
      // (re)spawn: the old child's indexes are gone, and the binary is hashed again before it runs
      this.client = null; this.children.clear(); this.live = null; this.verified = false;
    }
    if (!this.verified) { const v = await this.verify(); if (!v.ok) return { code: -1, stdout: '', stderr: v.code, backendError: v.code }; }
    if (!this.client) { this.client = this.clientFactory(); this.children.set('ocu', this.client); }
    const client = this.client;
    // the command's own deadline (--timeout-ms, set by the guard from the caller's timeout_ms) bounds the
    // call as well as the outer timeout
    const ti = argv.indexOf('--timeout-ms'); const own = ti >= 0 ? Number(argv[ti + 1]) : NaN;
    const deadline = Number.isFinite(own) && own > 0 ? Math.min(own, timeoutMs) : timeoutMs;
    let timer; let timedOut = false;
    const timeout = new Promise((res) => { timer = setTimeout(() => { timedOut = true; res('timeout'); }, deadline); });
    try {
      const out = await Promise.race([this.dispatch(argv, stdin, client), timeout]);
      if (timedOut) { await this.killAll(); return { code: null, stdout: '', stderr: 'timeout', timedOut: true, pid: client.pid }; }
      return { code: out.ok ? 0 : 1, stdout: JSON.stringify({ version: 'ocu-adapter-1', command: argv[0], ...out }) + '\n', stderr: '', timedOut: false, pid: client.pid };
    } catch (e) {
      const msg = String(e?.message ?? e);
      return { code: 1, stdout: JSON.stringify({ version: 'ocu-adapter-1', ok: false, command: argv[0], error: { code: msg.startsWith('ocu_') ? 'OCU_REFUSED' : 'BACKEND_FAILED', message: msg.slice(0, 200) } }) + '\n', stderr: '', pid: client.pid };
    } finally { clearTimeout(timer); }
  }
  async killAll() {
    if (this.killing) return this.killing;
    const c = this.client ?? this.zombie; if (!c) return { killed: 0, remaining: 0 };
    this.client = null; this.children.clear(); this.live = null; this.verified = false;
    this.killing = (async () => {
      try {
        const closed = await c.kill();
        if (closed === false) { this.zombie = c; return { killed: 0, remaining: 1 }; } // retried on the next killAll/run
        if (this.zombie === c) this.zombie = null;
        return { killed: 1, remaining: 0 };
      } finally { this.killing = null; }
    })();
    return this.killing;
  }
  async stop() { await this.killAll(); }

  async dispatch(argv, stdin, client) {
    const fail = (code, message, delivery = 'not_delivered') => ({ ok: false, error: { code, message, disposition: { delivery } } });
    const a = parseArgv(argv);
    if (a.error) return fail('UNSUPPORTED', a.error);
    const call = async (name, args) => {
      const bad = checkOcuCall(name, args); if (bad) throw new Error(bad);
      if (!['list_apps', 'list_windows', 'get_app_state'].includes(name)) this.live = null; // an action may renumber elements: one write per snapshot
      const r = await client.call(name, args);
      if (r?.isError) throw new Error(`ocu_tool_error:${ocuText(r).slice(0, 180)}`);
      return r;
    };
    switch (a.cmd) {
      case 'status': { await client.start(); return { ok: true, data: { backend: 'open-computer-use', version: client.version ?? null } }; }
      case 'list-apps': return { ok: true, data: { apps: parseOcuApps(ocuText(await call('list_apps', {}))) } };
      case 'list-windows': {
        const app = a.flags['--app']; if (!app) return fail('APP_REQUIRED', 'open-computer-use lists windows per app; pass app');
        const parsed = JSON.parse(ocuText(await call('list_windows', { app })) || '{}');
        const windows = (parsed.windows ?? []).map((w) => ({ id: String(w.window_id), window_id: String(w.window_id), hwnd: Number(w.window_id), pid: w.pid, class: w.class, title: w.title, kind: w.kind }));
        return { ok: true, data: { app, windows } };
      }
      case 'snapshot': {
        const wid = a.flags['--window-id']; const app = a.flags['--app']; if (!app) return fail('APP_REQUIRED', 'snapshot needs app');
        const depth = Math.min(Math.max(1, Number(a.flags['--max-depth'] ?? 6)), 64);
        this.live = null;
        const r = await call('get_app_state', { app, window_id: Number(wid), include_screenshot: false, max_tree_depth: depth, max_tree_nodes: 1000 });
        const sid = this.idFactory();
        const { tree, nodes, header, ambiguous } = parseOcuTree(ocuText(r), sid);
        this.live = { sid, app, nodes, ambiguous };
        return { ok: true, data: { app, window_id: String(wid), pid: header.pid, snapshot_id: sid, tree, ...(ambiguous ? { ambiguous: true } : {}) } };
      }
      case 'screenshot': {
        const wid = a.flags['--window-id']; const out = a.pos[0]; const app = a.flags['--app'];
        if (!app) return fail('APP_REQUIRED', 'screenshot needs app');
        if (!out) return fail('INVALID_ARGS', 'missing output path');
        this.live = null; // include_ax:false invalidates element indexes
        const r = await call('get_app_state', { app, window_id: Number(wid), include_ax: false, include_screenshot: true });
        const img = (r?.content ?? []).find((p) => p.type === 'image' && p.data);
        if (!img) return fail('NO_SCREENSHOT', 'backend returned no image', 'none');
        writeFileSync(out, Buffer.from(img.data, 'base64'));
        return { ok: true, data: { path: out, mime: img.mimeType ?? 'image/png' } };
      }
      case 'click': case 'set-value': case 'toggle': case 'expand': case 'collapse': case 'select': case 'scroll': {
        const m = /^@([A-Za-z0-9]+):e(\d+)$/.exec(a.pos[0] ?? '');
        if (!m) return fail('INVALID_ARGS', 'bad ref');
        const snap = this.live;
        if (!snap || snap.sid !== m[1]) return fail('SNAPSHOT_STALE', 'refs come only from the latest snapshot, and each write retires it; take a new snapshot');
        if (snap.ambiguous) return fail('TREE_AMBIGUOUS', 'snapshot tree had repeated or out-of-order element indexes; writes refused');
        const node = snap.nodes.get(Number(m[2])); if (!node) return fail('REF_UNKNOWN', 'ref not in snapshot');
        const has = (action) => node.actions.includes(action);
        const idx = String(node.index); const app = snap.app;
        const secondary = async (action) => {
          if (!has(action)) return fail('UNSUPPORTED', `element has no ${action} action`);
          await call('perform_secondary_action', { app, element_index: idx, action });
          return { ok: true, data: { action, disposition: { delivery: 'delivered_unverified' } } };
        };
        if (a.cmd === 'click') {
          if (!has('Invoke')) return fail('UNSUPPORTED', 'element has no Invoke action');
          await call('click', { app, element_index: idx, click_method: 'accessibility' });
          return { ok: true, data: { action: 'invoke', disposition: { delivery: 'delivered_unverified' } } };
        }
        if (a.cmd === 'set-value') {
          if (!a.flags['--stdin'] || stdin === null) return fail('INVALID_ARGS', 'set-value needs --stdin');
          await call('set_value', { app, element_index: idx, value: String(stdin) });
          return { ok: true, data: { action: 'set_value', disposition: { delivery: 'delivered_unverified' } } };
        }
        if (a.cmd === 'toggle') return secondary('Toggle');
        if (a.cmd === 'expand') return secondary('Expand');
        if (a.cmd === 'collapse') return secondary('Collapse');
        if (a.cmd === 'select') {
          if ((node.name ?? '').trim() !== String(a.pos[1] ?? '').trim()) return fail('SELECT_VALUE_MISMATCH', 'select ref must be the option whose name equals value');
          return secondary('Select');
        }
        // scroll: OCU falls back to posted wheel input when UIA scrolling is unavailable, so it is not offered
        return fail('UNSUPPORTED', 'open-computer-use scroll can fall back to posted wheel input; not offered behind the guard');
      }
      default: return fail('UNSUPPORTED', `no open-computer-use mapping for ${a.cmd}`);
    }
  }
}

const PROBE_PS = String.raw`
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Text; using System.Collections.Generic;
public static class AHProbe {
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO i);
  [DllImport("kernel32.dll")] static extern uint GetTickCount();
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern int GetWindowLong(IntPtr h, int i);
  static string J(string s){ return s.Replace("\\","\\\\").Replace("\"","\\\""); }
  static string Cls(IntPtr h){ var sb=new StringBuilder(256); GetClassName(h,sb,256); return sb.ToString(); }
  static string Win(IntPtr h){ uint pid; GetWindowThreadProcessId(h,out pid); int ex=GetWindowLong(h,-20);
    return "{\"hwnd\":"+h.ToInt64()+",\"pid\":"+pid+",\"class\":\""+J(Cls(h))+"\",\"visible\":"+(IsWindowVisible(h)?"true":"false")+",\"topmost\":"+(((ex&8)!=0)?"true":"false")+"}"; }
  public static string Snap(){
    var fg=GetForegroundWindow(); POINT p; GetCursorPos(out p); var li=new LASTINPUTINFO(); li.cbSize=(uint)Marshal.SizeOf(li); GetLastInputInfo(ref li);
    var list=new List<string>(); EnumWindows((h,l)=>{ list.Add(Win(h)); return true; }, IntPtr.Zero);
    return "{\"fg\":"+(fg==IntPtr.Zero?"null":Win(fg))+",\"cursor\":{\"x\":"+p.X+",\"y\":"+p.Y+"},\"clip\":"+GetClipboardSequenceNumber()+",\"idleMs\":"+unchecked(GetTickCount()-li.dwTime)+",\"windows\":["+string.Join(",",list.ToArray())+"]}";
  }
  public static string Describe(long hwnd){
    var h=new IntPtr(hwnd); uint pid; GetWindowThreadProcessId(h,out pid); if(pid==0) return "{\"found\":false}";
    string exe=""; string ver="";
    try{ var pr=System.Diagnostics.Process.GetProcessById((int)pid); exe=System.IO.Path.GetFileName(pr.MainModule.FileName); ver=pr.MainModule.FileVersionInfo.FileVersion ?? ""; }catch(Exception){}
    return "{\"found\":true,\"hwnd\":"+hwnd+",\"pid\":"+pid+",\"class\":\""+J(Cls(h))+"\",\"exe\":\""+J(exe)+"\",\"version\":\""+J(ver)+"\"}";
  }
}
"@
[Console]::Out.WriteLine('{"ready":true}'); [Console]::Out.Flush()
while(($l=[Console]::In.ReadLine()) -ne $null){
  try{ $p=$l.Trim().Split(' ')
    if($p[0] -eq 'snap'){ [Console]::Out.WriteLine([AHProbe]::Snap()) }
    elseif($p[0] -eq 'desc'){ [Console]::Out.WriteLine([AHProbe]::Describe([int64]$p[1])) }
    elseif($p[0] -eq 'quit'){ break }
  }catch{ [Console]::Out.WriteLine('{"error":"probe"}') }
  [Console]::Out.Flush()
}
`;

export class Win32Probe {
  constructor() { this.child = null; this.queue = []; this.buf = ''; this.ready = null; }
  start() {
    if (this.ready) return this.ready;
    const enc = Buffer.from(PROBE_PS, 'utf16le').toString('base64');
    this.child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => {
      this.buf += d; let i;
      while ((i = this.buf.indexOf('\n')) >= 0) { const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1); if (line) this.queue.shift()?.(line); }
    });
    this.child.on('close', () => { for (const q of this.queue.splice(0)) q('{"error":"probe_closed"}'); this.ready = null; });
    this.ready = new Promise((res) => { this.queue.push(() => res(true)); });
    return this.ready;
  }
  async _ask(cmd) {
    await this.start();
    return new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('probe_timeout')), 5000);
      this.queue.push((line) => { clearTimeout(t); try { res(JSON.parse(line)); } catch (e) { rej(e); } });
      this.child.stdin.write(cmd + '\n');
    });
  }
  async snap() { return this._ask('snap'); }
  async describe(hwnd) { return this._ask(`desc ${Number(hwnd)}`); }
  async stop() { try { this.child?.stdin.end('quit\n'); } catch { /* ignore */ } }
}

// ---------------------------------------------------------------------------------------------
// Guard core
// ---------------------------------------------------------------------------------------------
const PROPS = {
  pid: { type: 'integer' }, hwnd: { type: 'integer' }, snapshot_id: { type: 'string' }, ref: { type: 'string' },
  window_id: { type: 'string' }, agent_id: { type: 'string' }, timeout_ms: { type: 'integer' },
};
const TOOL_SCHEMAS = {
  list_apps: { description: 'List running GUI apps (read-only, non-activating).', props: ['agent_id'], extra: { app: { type: 'string' } }, req: [] },
  list_windows: { description: 'List windows (read-only, non-activating).', props: ['agent_id'], extra: { app: { type: 'string' } }, req: [] },
  snapshot: { description: 'Bounded accessibility snapshot of ONE window (pid+hwnd+window_id). Issues snapshot_id.', props: ['pid', 'hwnd', 'window_id', 'agent_id', 'timeout_ms'], extra: { app: { type: 'string' }, max_depth: { type: 'integer' }, max_nodes: { type: 'integer' }, interactive_only: { type: 'boolean' } }, req: ['pid', 'hwnd', 'window_id'] },
  window_screenshot: { description: 'Window capture to a guard-owned temp file; only enabled after non-activation is verified.', props: ['pid', 'hwnd', 'window_id', 'agent_id'], extra: { app: { type: 'string' } }, req: ['pid', 'hwnd', 'window_id'] },
  status: { description: 'Guard and backend status, policy, leases and fences.', props: [], extra: {}, req: [] },
  cancel: { description: 'Cancel in-flight actions (kills process tree). Fence is retained until they terminate.', props: ['agent_id'], extra: {}, req: [] },
  takeover: { description: 'Human takeover/stop: fence all mutations and cancel in-flight work.', props: ['agent_id'], extra: {}, req: [] },
  release: { description: 'Release lease/fence for a window. Human fences need confirm_human_released=true.', props: ['hwnd', 'agent_id'], extra: { confirm_human_released: { type: 'boolean' } }, req: ['hwnd'] },
  set_value: { description: 'Set a value through the accessibility value path (no focus, no clipboard).', props: ['pid', 'hwnd', 'snapshot_id', 'ref', 'agent_id', 'timeout_ms'], extra: { value: { type: 'string' } }, req: ['pid', 'hwnd', 'snapshot_id', 'ref', 'value'] },
  invoke: { description: 'Invoke a ref via its accessibility press action (no pointer).', props: ['pid', 'hwnd', 'snapshot_id', 'ref', 'agent_id', 'timeout_ms'], extra: {}, req: ['pid', 'hwnd', 'snapshot_id', 'ref'] },
  toggle: { description: 'Toggle a checkbox/switch ref.', props: ['pid', 'hwnd', 'snapshot_id', 'ref', 'agent_id', 'timeout_ms'], extra: {}, req: ['pid', 'hwnd', 'snapshot_id', 'ref'] },
  select: { description: 'Select an option in a list/dropdown ref.', props: ['pid', 'hwnd', 'snapshot_id', 'ref', 'agent_id', 'timeout_ms'], extra: { value: { type: 'string' } }, req: ['pid', 'hwnd', 'snapshot_id', 'ref', 'value'] },
  expand_collapse: { description: 'Expand or collapse a disclosure/tree ref.', props: ['pid', 'hwnd', 'snapshot_id', 'ref', 'agent_id', 'timeout_ms'], extra: { mode: { type: 'string', enum: ['expand', 'collapse'] } }, req: ['pid', 'hwnd', 'snapshot_id', 'ref', 'mode'] },
  scroll: { description: 'Scroll a ref via accessibility (no wheel).', props: ['pid', 'hwnd', 'snapshot_id', 'ref', 'agent_id', 'timeout_ms'], extra: { direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'integer' } }, req: ['pid', 'hwnd', 'snapshot_id', 'ref'] },
};
const REF_RE = /^@([A-Za-z0-9]+):e(\d+)$/;
const WINDOW_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export class CuaGuard {
  constructor({
    backend, probe, allowlist = { apps: [], capabilities: {} }, qualification = false, now = () => Date.now(),
    readTimeoutMs = 10000, actionTimeoutMs = 8000, maxDepth = 6, maxNodes = 500, leaseTtlMs = 120000, humanIdleMs = 1500,
    telemetryPath = null, statePath = null, screenshotDir = null, windowScreenshotVerified = undefined,
    lockDir = statePath ? `${statePath}.locks` : null, controller = null,
  }) {
    Object.assign(this, { backend, probe, allowlist, qualification, now, readTimeoutMs, actionTimeoutMs, maxDepth, maxNodes, leaseTtlMs, humanIdleMs, telemetryPath, statePath, controller });
    // An identity set at launch owns leases; a tool argument can then never act as another controller.
    // Without one (programmatic use) the per-call agent_id is the controller, as before.
    this.store = lockDir ? new LeaseStore(lockDir, { now: () => this.now() }) : null;
    this.screenshotDir = screenshotDir ?? join(process.env.LOCALAPPDATA ?? tmpdir(), 'AgentHub', 'tmp', 'cua-guard');
    this.windowScreenshotVerified = windowScreenshotVerified ?? allowlist?.capabilities?.windowScreenshotVerified === true;
    this.snapshots = new Map(); this.leases = new Map(); this.fences = new Map(); this.inflight = new Map(); this.seq = 0;
    this.inTx = false;
    this.startupBlocked = null; this.started = false;
  }

  // --- tools ---------------------------------------------------------------------------------
  writesEnabled() { return (this.allowlist?.apps ?? []).some((a) => a.status === 'qualified' || this.qualification); }
  tools() {
    const names = [...READ_TOOLS, ...CONTROL_TOOLS, ...(this.writesEnabled() ? WRITE_TOOLS : [])];
    return names.map((name) => {
      const s = TOOL_SCHEMAS[name];
      const properties = { ...Object.fromEntries(s.props.map((p) => [p, PROPS[p]])), ...s.extra };
      return { name, description: s.description, inputSchema: { type: 'object', additionalProperties: false, properties, required: s.req } };
    });
  }

  // --- state ---------------------------------------------------------------------------------
  // Guards that share a lock directory agree on ownership through the file-backed LeaseStore.
  // Every decision runs inside tx(): state is re-read under one cross-process mutex, the decision
  // is applied, and the result is written back before the mutex is released. No lock is held while
  // a backend action runs. Without a lock directory state stays in this process only.
  static PROFILE = 'desktop';
  tx(fn) {
    if (!this.store) return fn();
    if (this.inTx) return fn(); // already inside this process's transaction: re-entrant, no second lock
    this.inTx = true;
    try { return this.store.withMutex(CuaGuard.PROFILE, () => { this.pull(); const out = fn(); this.push(); return out; }); } finally { this.inTx = false; }
  }
  rawAll() {
    const dir = this.store.dir(CuaGuard.PROFILE);
    let names = []; try { names = readdirSync(dir); } catch { return []; }
    return names.filter((n) => n.endsWith('.json')).map((n) => { try { return JSON.parse(readFileSync(join(dir, n), 'utf8')); } catch { return null; } }).filter(Boolean);
  }
  pull() {
    const leases = new Map(); const fences = new Map(); const snapshots = new Map(); const t = this.now();
    for (const rec of this.rawAll()) {
      const k = String(rec.key);
      const fence = rec.fence ? { reason: rec.fenceReason ?? rec.fence, human: rec.fence === 'human', at: Date.parse(rec.fencedAt) || t, epoch: rec.epoch ?? 0 } : null;
      if (k === 'scope:*') { if (fence) fences.set('*', fence); continue; }
      if (k.startsWith('window:')) {
        const h = k.slice(7);
        if (fence) fences.set(h, fence);
        if (rec.owner != null) leases.set(h, { agentId: rec.owner, expiresAt: rec.expiresAt, held: !!rec.held, heldUntil: rec.heldUntil, pid: rec.ownerPid, epoch: rec.epoch ?? 0 });
      } else if (k.startsWith('snapshot:') && rec.meta) snapshots.set(k.slice(9), rec.meta);
    }
    this.leases = leases; this.fences = fences; this.snapshots = snapshots;
  }
  push() {
    const seen = new Set(); const put = (key, rec) => { seen.add(key); this.store.write(CuaGuard.PROFILE, key, rec); };
    for (const [h, l] of this.leases) {
      const f = this.fences.get(h); const key = `window:${h}`;
      put(key, { key, owner: l.agentId, ownerPid: l.pid ?? process.pid, createdAt: new Date(this.now()).toISOString(), inflight: {}, state: 'active', epoch: l.epoch ?? 0, expiresAt: l.expiresAt, held: !!l.held, heldUntil: l.heldUntil,
        fence: f ? (f.human ? 'human' : 'agent') : null, fenceReason: f?.reason ?? null, fencedAt: f ? new Date(f.at).toISOString() : null });
    }
    for (const [k, f] of this.fences) if (k === '*' || !this.leases.has(k)) {
      const key = k === '*' ? 'scope:*' : `window:${k}`;
      put(key, { key, owner: null, createdAt: new Date(this.now()).toISOString(), inflight: {}, state: 'active', epoch: f.epoch ?? 0,
        fence: f.human ? 'human' : 'agent', fenceReason: f.reason, fencedAt: new Date(f.at).toISOString() });
    }
    for (const [sid, m] of this.snapshots) put(`snapshot:${sid}`, { key: `snapshot:${sid}`, owner: m.agentId ?? null, createdAt: new Date(this.now()).toISOString(), inflight: {}, state: 'active', epoch: 0, fence: null, meta: m });
    for (const rec of this.rawAll()) if (!seen.has(String(rec.key))) this.store.remove(CuaGuard.PROFILE, rec.key);
  }
  log(entry) {
    if (!this.telemetryPath) return;
    try { mkdirSync(dirname(this.telemetryPath), { recursive: true }); appendFileSync(this.telemetryPath, JSON.stringify({ t: new Date(this.now()).toISOString(), ...entry }) + '\n'); } catch { /* telemetry must never break the guard */ }
  }

  // --- startup overlay detection ----------------------------------------------------------------
  async start() {
    this.started = true;
    const v = await this.backend.verify?.();
    if (v && !v.ok) { this.startupBlocked = blocked(v.code, 'backend_verification_failed', { sha256: v.sha256 }); return this.startupBlocked; }
    const before = await this.probe.snap();
    const r = await this.backend.run(['status'], { timeoutMs: this.readTimeoutMs });
    const after = await this.probe.snap();
    const viol = overlayViolations(before, after, r.pid);
    if (viol.length) {
      await this.backend.killAll();
      this.startupBlocked = blocked('STARTUP_OVERLAY_DETECTED', 'new_overlay_window_at_backend_start', { windows: viol });
      this.log({ ev: 'startup_overlay', windows: viol });
      return this.startupBlocked;
    }
    return { status: 'OK' };
  }

  // --- leases / fences -------------------------------------------------------------------------
  get humanLane() { return this.controller == null; } // true: the human CLI lane (may fence everything)
  agent(args, ctx) { return String(this.controller ?? args?.agent_id ?? ctx?.agentId ?? 'default'); }
  fenceFor(hwnd) { return this.fences.get('*') ?? this.fences.get(String(hwnd)); }
  acquire(hwnd, agentId) {
    const key = String(hwnd); const l = this.leases.get(key); const t = this.now();
    const ownerGone = !!l && !!l.pid && !pidAlive(l.pid) && (!l.held || (l.heldUntil ?? 0) <= t);
    if (l && !ownerGone && l.agentId !== agentId && ((l.held && (l.heldUntil ?? 0) > t) || l.expiresAt > t)) return blocked('LEASE_CONFLICT', 'window_owned_by_another_controller', { owner: l.agentId });
    this.leases.set(key, { agentId, expiresAt: t + this.leaseTtlMs, held: l?.held ?? false, pid: process.pid, epoch: l ? l.epoch : (this.fences.get(key)?.epoch ?? 0) + 1 });
    return null;
  }
  fence(hwnd, reason, human = false) {
    return this.tx(() => { const k = hwnd === '*' ? '*' : String(hwnd); const prev = this.fences.get(k)?.epoch ?? this.leases.get(k)?.epoch ?? 0; this.fences.set(k, { reason, human, at: this.now(), epoch: prev + 1 }); return null; });
  }
  // Last gate before a backend mutation: the lease must still be this controller's, from the same
  // ownership generation, and nothing may fence the window.
  verify(hwnd, agentId, epoch) {
    return this.tx(() => {
      const f = this.fenceFor(hwnd); if (f) return blocked(f.human ? 'HUMAN_FENCE' : 'FENCED', f.reason);
      const l = this.leases.get(String(hwnd));
      if (!l || l.agentId !== agentId) return blocked('LEASE_CONFLICT', 'window_owned_by_another_controller', { owner: l?.agentId ?? null });
      if ((l.epoch ?? 0) !== epoch) return blocked('FENCED', 'ownership_generation_changed_since_admission');
      return null;
    });
  }

  async takeover(agentId, reason = 'HUMAN_TAKEOVER') {
    // The human (CLI) lane fences everything. An agent can only stop itself: its own windows, so one
    // controller can never fence another controller's work.
    let scope = 'all';
    this.tx(() => {
      if (!this.humanLane) {
        scope = 'own';
        const star = this.fences.get('*'); if (star && !star.human) this.fences.delete('*'); // an agent never lifts a human fence
        for (const [h, l] of this.leases) if (l.agentId === agentId) this.fence(h, reason, true);
      } else this.fence('*', reason, true);
    });
    const c = await this.cancelInflight();
    return { status: 'OK', code: 'FENCED', fence: reason, scope, ...c, side_effects: 'none' };
  }
  async cancelInflight() {
    const ids = [...this.inflight.keys()];
    const hwnds = [...this.inflight.values()].map((i) => i.hwnd).filter((h) => h != null);
    for (const h of hwnds) { const l = this.leases.get(String(h)); if (l) l.held = true; } // retain ownership until in-flight work has terminated
    const k = await this.backend.killAll();
    await Promise.allSettled([...this.inflight.values()].map((i) => i.promise));
    return { cancelled_inflight: ids.length, process_remaining: k?.remaining ?? 0, hwnds };
  }

  // --- main entry ------------------------------------------------------------------------------
  async handle(tool, args = {}, ctx = {}) {
    const c = classifyTool(tool);
    if (c.kind === 'blocked') return this.finish(blocked('FOREGROUND_REQUIRED', c.reason, { tool: c.tool }), c.tool);
    if (this.startupBlocked) return this.finish({ ...this.startupBlocked }, c.tool);
    const bad = validateArgs(c.tool, args);
    if (bad) return this.finish(bad, c.tool);
    const agentId = this.agent(args, ctx);
    let res;
    try {
      if (c.tool === 'status') res = await this.status();
      else if (c.tool === 'cancel') res = await this.cancel(agentId);
      else if (c.tool === 'takeover') res = await this.takeover(agentId);
      else if (c.tool === 'release') res = this.release(args, agentId);
      else if (c.tool === 'list_apps' || c.tool === 'list_windows') res = await this.listTool(c.tool, args);
      else if (c.tool === 'snapshot') res = await this.snapshotTool(args, agentId);
      else if (c.tool === 'window_screenshot') res = await this.screenshotTool(args, agentId);
      else res = await this.writeTool(c.tool, args, agentId);
    } catch (e) {
      res = { status: 'FAIL', code: 'GUARD_ERROR', reason: String(e?.message ?? e), side_effects: 'unknown' };
    }
    return this.finish(res, c.tool);
  }
  finish(res, tool) { this.log({ ev: 'call', tool, status: res.status, code: res.code }); return res; }

  async status() {
    const backend = await this.backend.run(['status'], { timeoutMs: this.readTimeoutMs });
    return {
      status: 'OK', side_effects: 'none', guard: GUARD_VERSION, backend_pin: { name: (this.backend.pin ?? PINNED_BACKEND).name, version: (this.backend.pin ?? PINNED_BACKEND).version },
      read_only: !this.writesEnabled(), window_screenshot_enabled: this.windowScreenshotVerified,
      ...this.tx(() => ({ leases: Object.fromEntries(this.leases), fences: Object.fromEntries(this.fences) })), identity_source: this.controller ? 'launch' : 'call_argument', shared_state: !!this.store, inflight: this.inflight.size,
      startup: this.startupBlocked ? this.startupBlocked.code : 'ok', backend: parseEnvelope(backend).envelope?.data ?? null,
    };
  }
  async cancel(agentId) {
    // A cancel fences every window while admitted work may still be mutating (fence is the safe direction).
    this.tx(() => { for (const [, l] of this.leases) if (l.agentId === agentId) l.held = true; this.fence('*', 'CANCELLED', false); });
    const c = await this.cancelInflight();
    // in-flight work has terminated: lease/fence from cancel (not human takeover) can now be dropped
    this.tx(() => {
      for (const [k, l] of this.leases) if (l.agentId === agentId || c.hwnds.includes(Number(k))) this.leases.delete(k);
      const f = this.fences.get('*'); if (f && f.reason === 'CANCELLED' && !f.human) this.fences.delete('*');
    });
    return { status: 'CANCELLED', code: 'CANCELLED', ...c, side_effects: 'none' };
  }
  release(args, agentId) {
    return this.tx(() => this.releaseTx(args, agentId));
  }
  releaseTx(args, agentId) {
    const key = String(args.hwnd); const f = this.fences.get(key) ?? this.fences.get('*');
    if (this.inflight.size) return blocked('INFLIGHT_ACTIVE', 'cannot_release_while_actions_in_flight');
    if (f?.human && args.confirm_human_released !== true) return blocked('HUMAN_FENCE', 'human_fence_requires_confirm_human_released');
    const l = this.leases.get(key);
    if (l && l.agentId !== agentId && !f) return blocked('LEASE_CONFLICT', 'not_lease_owner', { owner: l.agentId });
    this.fences.delete(key); if (f && this.fences.get('*') === f) this.fences.delete('*');
    this.leases.delete(key);
    return { status: 'OK', code: 'RELEASED', side_effects: 'none' };
  }
  // --- backend execution with before/after interference telemetry ----------------------------------
  async exec(argv, { stdin = null, timeoutMs, hwnd = null }) {
    const before = await this.probe.snap();
    const id = ++this.seq;
    let resolveDone; const done = new Promise((r) => { resolveDone = r; });
    this.inflight.set(id, { hwnd, promise: done });
    let r;
    try { r = await this.backend.run(argv, { stdin, timeoutMs }); } finally { this.inflight.delete(id); resolveDone(); }
    const after = await this.probe.snap();
    const tel = diffTelemetry(before, after);
    const overlay = overlayViolations(before, after, r.pid);
    tel.overlay_windows = overlay;
    this.log({ ev: 'exec', argv0: argv[0], hwnd, telemetry: tel });
    if (overlay.length) { this.fence('*', 'OVERLAY_DETECTED'); await this.backend.killAll(); }
    else if (tel.changed.length) this.fence(hwnd ?? '*', 'INTERFERENCE_OBSERVED');
    return { r, tel, interference: overlay.length || tel.changed.length };
  }
  interferenceResult(x, data) {
    return { status: 'FAIL', code: x.tel.overlay_windows.length ? 'OVERLAY_DETECTED' : 'INTERFERENCE_OBSERVED', side_effects: 'possible', telemetry: x.tel, data, note: 'foreground/cursor/clipboard/overlay changed during call; window fenced, no retry' };
  }

  async identity(args) {
    const d = await this.probe.describe(args.hwnd);
    if (!d?.found) return { err: blocked('HWND_NOT_FOUND', 'hwnd_does_not_exist') };
    if (Number(d.pid) !== Number(args.pid)) return { err: blocked('PID_HWND_MISMATCH', 'hwnd_does_not_belong_to_pid', { expected_pid: args.pid }) };
    return { d };
  }

  async listTool(tool, args) {
    const argv = [tool === 'list_apps' ? 'list-apps' : 'list-windows', '--timeout-ms', String(clampTimeout(args.timeout_ms, this.readTimeoutMs))];
    if (args.app) argv.push('--app', String(args.app));
    const x = await this.exec(argv, { timeoutMs: this.readTimeoutMs });
    const p = parseEnvelope(x.r);
    if (x.interference) return this.interferenceResult(x, p.envelope?.data);
    if (!p.ok) return mapBackendFailure(p, x);
    return { status: 'OK', side_effects: 'none', data: p.envelope.data, telemetry: x.tel };
  }

  async snapshotTool(args, agentId) {
    const f = this.tx(() => this.fenceFor(args.hwnd)); if (f) return blocked(f.human ? 'HUMAN_FENCE' : 'FENCED', f.reason);
    const idn = await this.identity(args); if (idn.err) return idn.err;
    const lease = this.tx(() => this.acquire(args.hwnd, agentId)); if (lease) return lease;
    const gate = this.verify(args.hwnd, agentId, this.tx(() => this.leases.get(String(args.hwnd))?.epoch ?? 0)); if (gate) return gate;
    if (!WINDOW_ID_RE.test(args.window_id)) return blocked('INVALID_ARGS', 'bad_window_id');
    // cross-check window_id against the backend inventory when it reports pid/hwnd
    const invArgv = ['list-windows', '--timeout-ms', String(this.readTimeoutMs)];
    if (args.app) invArgv.push('--app', String(args.app));
    const inv = await this.exec(invArgv, { timeoutMs: this.readTimeoutMs, hwnd: args.hwnd });
    if (inv.interference) return this.interferenceResult(inv);
    const entry = findWindowEntry(parseEnvelope(inv.r).envelope?.data, args.window_id);
    if (!entry) return blocked('WINDOW_ID_UNKNOWN', 'window_id_not_in_backend_inventory');
    const epid = entry.pid ?? entry.process_id; const ehwnd = entry.hwnd ?? entry.native_handle ?? entry.handle;
    if (epid !== undefined && Number(epid) !== Number(args.pid)) return blocked('PID_HWND_MISMATCH', 'window_id_belongs_to_other_pid');
    if (ehwnd !== undefined && Number(ehwnd) !== Number(args.hwnd)) return blocked('PID_HWND_MISMATCH', 'window_id_belongs_to_other_hwnd');
    const depth = Math.min(Math.max(1, args.max_depth ?? this.maxDepth), this.maxDepth);
    const maxNodes = Math.min(Math.max(1, args.max_nodes ?? this.maxNodes), this.maxNodes);
    const argv = ['snapshot', '--window-id', args.window_id, '--max-depth', String(depth), '--compact', '--timeout-ms', String(clampTimeout(args.timeout_ms, this.readTimeoutMs))];
    if (args.interactive_only !== false) argv.push('-i');
    if (args.app) argv.push('--app', String(args.app));
    const x = await this.exec(argv, { timeoutMs: this.readTimeoutMs, hwnd: args.hwnd });
    const p = parseEnvelope(x.r);
    if (x.interference) return this.interferenceResult(x);
    if (!p.ok) return mapBackendFailure(p, x);
    const data = p.envelope.data; const sid = data?.snapshot_id;
    if (!sid) return { status: 'FAIL', code: 'NO_SNAPSHOT_ID', side_effects: 'none' };
    const { tree, nodes, truncated } = boundTree(data.tree, maxNodes);
    this.tx(() => this.snapshots.set(String(sid), { pid: Number(args.pid), hwnd: Number(args.hwnd), windowId: args.window_id, className: idn.d.class, exe: idn.d.exe, version: idn.d.version, agentId, at: this.now(), epoch: this.leases.get(String(args.hwnd))?.epoch ?? 0 }));
    return { status: 'OK', side_effects: 'none', snapshot_id: sid, data: { ...data, tree, bounded: { nodes, truncated, max_nodes: maxNodes, max_depth: depth } }, telemetry: x.tel };
  }

  async screenshotTool(args, agentId) {
    if (!this.windowScreenshotVerified) return blocked('UNVERIFIED_NONACTIVATING', 'window_screenshot_not_verified_nonactivating_for_this_host');
    const f = this.tx(() => this.fenceFor(args.hwnd)); if (f) return blocked(f.human ? 'HUMAN_FENCE' : 'FENCED', f.reason);
    const idn = await this.identity(args); if (idn.err) return idn.err;
    const lease = this.tx(() => this.acquire(args.hwnd, agentId)); if (lease) return lease;
    if (!WINDOW_ID_RE.test(args.window_id)) return blocked('INVALID_ARGS', 'bad_window_id');
    mkdirSync(this.screenshotDir, { recursive: true });
    const out = join(this.screenshotDir, `shot-${this.now()}-${++this.seq}.png`);
    const shotArgv = ['screenshot', '--window-id', args.window_id];
    if (args.app) shotArgv.push('--app', String(args.app));
    const x = await this.exec([...shotArgv, out], { timeoutMs: this.readTimeoutMs, hwnd: args.hwnd });
    const p = parseEnvelope(x.r);
    if (x.interference) return this.interferenceResult(x);
    if (!p.ok) return mapBackendFailure(p, x);
    return { status: 'OK', side_effects: 'none', path: out, telemetry: x.tel };
  }

  async writeTool(tool, args, agentId) {
    if (!this.writesEnabled()) return blocked('WRITE_NOT_ALLOWLISTED', 'public_default_is_read_only');
    if (this.backend.capturesOnWrite && !this.windowScreenshotVerified) return blocked('UNVERIFIED_NONACTIVATING', 'backend_captures_window_after_each_write_and_capture_is_not_verified_nonactivating_for_this_host');
    const f = this.tx(() => this.fenceFor(args.hwnd)); if (f) return blocked(f.human ? 'HUMAN_FENCE' : 'FENCED', f.reason);
    const snap = this.tx(() => this.snapshots.get(String(args.snapshot_id)));
    if (!snap) return blocked('SNAPSHOT_UNKNOWN', 'snapshot_id_not_issued_by_guard');
    if (snap.pid !== Number(args.pid) || snap.hwnd !== Number(args.hwnd)) return blocked('SNAPSHOT_MISMATCH', 'snapshot_pid_hwnd_differ');
    const m = REF_RE.exec(args.ref);
    if (!m || m[1] !== String(args.snapshot_id)) return blocked('REF_MISMATCH', 'ref_must_be_qualified_by_this_snapshot_id');
    const idn = await this.identity(args); if (idn.err) return idn.err;
    if (idn.d.class !== snap.className || String(idn.d.exe).toLowerCase() !== String(snap.exe).toLowerCase()) return blocked('WINDOW_IDENTITY_CHANGED', 'window_class_or_exe_differs_from_snapshot');
    if (!writeAllowed(this.allowlist, idn.d, tool, { qualification: this.qualification })) return blocked('WRITE_NOT_ALLOWLISTED', 'app_version_action_not_permitted', { exe: idn.d.exe, version: idn.d.version, action: tool });
    let epoch = 0;
    const admitted = this.tx(() => {
      if (snap.epoch !== undefined && snap.epoch !== (this.leases.get(String(args.hwnd))?.epoch ?? 0)) return blocked('FENCED', 'snapshot_predates_the_current_owner_of_this_window');
      const lease = this.acquire(args.hwnd, agentId); if (lease) return lease;
      const l = this.leases.get(String(args.hwnd));
      if (snap.agentId !== agentId) return blocked('LEASE_CONFLICT', 'snapshot_owned_by_another_controller', { owner: snap.agentId });
      l.held = true; l.heldUntil = this.now() + this.actionTimeoutMs + 60000; epoch = l.epoch ?? 0; // ownership is retained until this admitted action terminates, at most
      return null;
    });
    if (admitted) return admitted;
    // human-takeover fence: human is actively typing/pointing in the target app
    const now = await this.probe.snap();
    if (now?.fg && Number(now.fg.pid) === Number(args.pid) && Number(now.idleMs) < this.humanIdleMs) {
      this.fence(args.hwnd, 'HUMAN_ACTIVE', true);
      return blocked('HUMAN_TAKEOVER', 'human_input_active_in_target_app_mutations_fenced');
    }
    const timeout = clampTimeout(args.timeout_ms, this.actionTimeoutMs);
    const argv = buildActionArgv(tool, args, timeout);
    const stdin = tool === 'set_value' ? String(args.value) : null;
    const gate = this.verify(args.hwnd, agentId, epoch); if (gate) { this.tx(() => { const l = this.leases.get(String(args.hwnd)); if (l) l.held = false; }); return gate; }
    let x;
    try { x = await this.exec(argv, { stdin, timeoutMs: this.actionTimeoutMs + 1000, hwnd: args.hwnd }); } finally { this.tx(() => { const l = this.leases.get(String(args.hwnd)); if (l && !this.fences.has(String(args.hwnd)) && !this.fences.has('*')) l.held = false; }); }
    if (x.r.timedOut) { this.fence(args.hwnd, 'ACTION_TIMEOUT'); return { status: 'TIMEOUT', code: 'ACTION_TIMEOUT', side_effects: 'unknown', telemetry: x.tel, note: 'process tree killed; window fenced' }; }
    const post = await this.identity(args);
    const p = parseEnvelope(x.r);
    if (x.interference) return this.interferenceResult(x, p.envelope?.data);
    if (post.err || post.d.class !== snap.className) { this.fence(args.hwnd, 'IDENTITY_CHANGED'); return { status: 'FAIL', code: 'IDENTITY_CHANGED', side_effects: 'possible', telemetry: x.tel }; }
    if (!p.ok) return mapBackendFailure(p, x);
    const delivery = p.envelope.data?.disposition?.delivery;
    return { status: 'OK', side_effects: delivery === 'not_delivered' ? 'none' : 'delivered', data: p.envelope.data, verified_identity: true, telemetry: x.tel };
  }
}

// ---------------------------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------------------------
export function validateArgs(tool, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return blocked('INVALID_ARGS', 'arguments_must_be_object');
  for (const k of Object.keys(args)) if (FORBIDDEN_ARG_KEYS.has(k.toLowerCase())) return blocked('FOREGROUND_REQUIRED', 'forbidden_argument', { argument: k });
  const s = TOOL_SCHEMAS[tool]; if (!s) return blocked('INVALID_ARGS', 'no_schema');
  const allowed = new Set([...s.props, ...Object.keys(s.extra)]);
  for (const k of Object.keys(args)) if (!allowed.has(k)) return blocked('INVALID_ARGS', 'unknown_argument', { argument: k });
  for (const r of s.req) if (args[r] === undefined || args[r] === null || args[r] === '') return blocked('INVALID_ARGS', 'missing_required_argument', { argument: r });
  for (const k of ['pid', 'hwnd']) if (args[k] !== undefined && (!Number.isInteger(args[k]) || args[k] <= 0)) return blocked('INVALID_ARGS', 'bad_integer', { argument: k });
  if (args.value !== undefined && (typeof args.value !== 'string' || Buffer.byteLength(args.value) > 131072)) return blocked('INVALID_ARGS', 'bad_value');
  if (args.app !== undefined && (typeof args.app !== 'string' || args.app.startsWith('-') || args.app.length > 256)) return blocked('INVALID_ARGS', 'bad_app');
  if (args.agent_id !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(String(args.agent_id))) return blocked('INVALID_ARGS', 'bad_agent_id');
  if (args.ref !== undefined && !REF_RE.test(String(args.ref))) return blocked('INVALID_ARGS', 'bad_ref');
  return null;
}
const clampTimeout = (v, max) => Math.min(Math.max(250, Number.isInteger(v) ? v : max), max);
export function buildActionArgv(tool, args, timeoutMs) {
  const t = ['--timeout-ms', String(timeoutMs)];
  switch (tool) {
    case 'set_value': return ['set-value', ...t, '--stdin', '--', args.ref];
    case 'invoke': return ['click', ...t, '--', args.ref];
    case 'toggle': return ['toggle', ...t, '--', args.ref];
    case 'select': return ['select', ...t, '--', args.ref, String(args.value)];
    case 'expand_collapse': return [args.mode === 'collapse' ? 'collapse' : 'expand', ...t, '--', args.ref];
    case 'scroll': return ['scroll', ...t, '--direction', args.direction ?? 'down', '--amount', String(Math.min(Math.max(1, args.amount ?? 3), 20)), '--', args.ref];
    default: throw new Error(`no argv for ${tool}`);
  }
}
export function parseEnvelope(r) {
  if (!r || r.backendError) return { ok: false, backendError: r?.backendError ?? 'NO_RESULT' };
  try {
    const line = String(r.stdout).trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
    const envelope = JSON.parse(line);
    return { ok: envelope.ok === true, envelope };
  } catch { return { ok: false, backendError: 'UNPARSEABLE_BACKEND_OUTPUT' }; }
}
export function mapBackendFailure(p, x) {
  const e = p.envelope?.error; const code = e?.code ?? p.backendError ?? 'BACKEND_FAILED';
  const delivered = e?.disposition?.delivery;
  const side = delivered === 'not_delivered' ? 'none' : (p.backendError ? 'none' : 'unknown');
  if (code === 'POLICY_DENIED') return { status: 'BLOCKED', code: 'FOREGROUND_REQUIRED', reason: 'backend_policy_denied', side_effects: side, backend_code: code, telemetry: x?.tel };
  if (code === 'PERM_DENIED') return { status: 'BLOCKED', code: 'PERMISSION_DENIED', reason: 'backend_permission_denied', side_effects: side, backend_code: code, telemetry: x?.tel };
  if (code === 'UNSUPPORTED' || code === 'NOT_SUPPORTED') return { status: 'UNSUPPORTED', code, side_effects: side, telemetry: x?.tel };
  return { status: 'FAIL', code, reason: e?.message ? String(e.message).slice(0, 200) : undefined, side_effects: side, retry: 'never_automatic', telemetry: x?.tel };
}
export function findWindowEntry(data, windowId) {
  const arr = Array.isArray(data) ? data : (data?.windows ?? data?.items ?? []);
  return arr.find((w) => (w.id ?? w.window_id) === windowId) ?? null;
}
export function boundTree(tree, maxNodes) {
  let n = 0; let truncated = false;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return node;
    n += 1;
    const out = { ...node };
    if (Array.isArray(node.children)) {
      out.children = [];
      for (const c of node.children) { if (n >= maxNodes) { truncated = true; out.subtree_truncated = true; break; } out.children.push(walk(c)); }
      if (!out.children.length) delete out.children;
    }
    return out;
  };
  const t = walk(tree);
  return { tree: t, nodes: n, truncated };
}
export function diffTelemetry(before, after) {
  const changed = [];
  if ((before?.fg?.hwnd ?? null) !== (after?.fg?.hwnd ?? null)) changed.push('foreground');
  if (before?.cursor?.x !== after?.cursor?.x || before?.cursor?.y !== after?.cursor?.y) changed.push('cursor');
  if (before?.clip !== after?.clip) changed.push('clipboard');
  return { before: brief(before), after: brief(after), changed };
}
const brief = (s) => ({ fg_hwnd: s?.fg?.hwnd ?? null, cursor: s?.cursor ?? null, clipboard_seq: s?.clip ?? null, windows: s?.windows?.length ?? 0 });
export function overlayViolations(before, after, backendPid) {
  const seen = new Set((before?.windows ?? []).map((w) => w.hwnd));
  return (after?.windows ?? []).filter((w) => !seen.has(w.hwnd) && (OVERLAY_CLASS.test(w.class ?? '') || (backendPid && Number(w.pid) === Number(backendPid))))
    .map((w) => ({ hwnd: w.hwnd, pid: w.pid, class: w.class }));
}

// ---------------------------------------------------------------------------------------------
// MCP stdio server + CLI
// ---------------------------------------------------------------------------------------------
export function createFromEnv(env = process.env) {
  const kind = (env.AGENTHUB_CUA_BACKEND_KIND || 'agent-desktop').trim().toLowerCase();
  let backend;
  if (kind === 'open-computer-use') {
    backend = new OpenComputerUseBackend({ exe: env.AGENTHUB_CUA_OCU_EXE, expectedSha256: env.AGENTHUB_CUA_OCU_SHA256 || PINNED_OCU_BACKEND.exeSha256 });
  } else if (kind === 'agent-desktop') {
    const home = env.AGENT_DESKTOP_HOME ?? join(env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'AgentHub', 'agent-desktop');
    backend = new AgentDesktopBackend({ exe: env.AGENTHUB_CUA_BACKEND, home, expectedSha256: env.AGENTHUB_CUA_BACKEND_SHA256 ?? PINNED_BACKEND.exeSha256 });
  } else {
    throw new Error(`cua-guard: unknown AGENTHUB_CUA_BACKEND_KIND ${kind}; use agent-desktop or open-computer-use`);
  }
  const allowlist = loadAllowlist(env.AGENTHUB_CUA_ALLOWLIST);
  const stateDir = env.AGENTHUB_CUA_STATE_DIR ?? join(env.LOCALAPPDATA ?? tmpdir(), 'AgentHub', 'tmp', 'cua-guard');
  return new CuaGuard({
    backend, probe: new Win32Probe(), allowlist, qualification: env.AGENTHUB_CUA_QUALIFICATION === '1',
    telemetryPath: join(stateDir, 'telemetry.jsonl'), screenshotDir: stateDir,
    lockDir: join(env.AGENTHUB_LOCK_DIR ?? join(env.LOCALAPPDATA ?? tmpdir(), 'AgentHub', 'locks'), 'cua'),
    controller: env.AGENTHUB_CUA_AGENT?.trim() || defaultControllerId('cua', env),
  });
}

export function mcpResult(res) {
  return { content: [{ type: 'text', text: JSON.stringify(res) }], isError: res.status !== 'OK' };
}
export async function handleRpc(guard, msg, ctx = { agentId: 'default' }) {
  const id = msg.id;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  const err = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
  switch (msg.method) {
    case 'initialize': return ok({ protocolVersion: msg.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'cua-guard', version: GUARD_VERSION } });
    case 'ping': return ok({});
    case 'tools/list': return ok({ tools: guard.tools() });
    case 'tools/call': return ok(mcpResult(await guard.handle(msg.params?.name, msg.params?.arguments ?? {}, ctx)));
    default:
      if (id === undefined) return null; // notification
      return err(-32601, `method not found: ${msg.method}`);
  }
}
export async function serveStdio(guard, input = process.stdin, output = process.stdout) {
  const startup = await guard.start();
  if (startup.status === 'BLOCKED') process.stderr.write(`cua-guard: startup blocked: ${startup.code}\n`);
  const rl = createInterface({ input });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg; try { msg = JSON.parse(line); } catch { output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n'); return; }
    // `cancel`/`takeover` must not queue behind a long call: run them immediately.
    const urgent = msg.method === 'tools/call' && ['cancel', 'takeover'].includes(normalizeTool(msg.params?.name));
    const run = async () => { const r = await handleRpc(guard, msg); if (r) output.write(JSON.stringify(r) + '\n'); };
    if (urgent) run(); else chain = chain.then(run);
  });
  await new Promise((r) => rl.on('close', r));
  await chain; await guard.probe.stop?.(); await guard.backend.stop?.();
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'mcp') { const g = createFromEnv(); await serveStdio(g); return 0; }
  if (cmd === 'call') {
    const [tool, json] = rest; const g = createFromEnv();
    // One-shot CLI commands are the human lane unless the operator pinned an identity: takeover fences
    // everything and release can lift a human fence.
    if (!process.env.AGENTHUB_CUA_AGENT) g.controller = null;
    g.statePath = join(process.env.AGENTHUB_CUA_STATE_DIR ?? join(process.env.LOCALAPPDATA ?? tmpdir(), 'AgentHub', 'tmp', 'cua-guard'), 'state.json');
    const c = classifyTool(tool);
    if (c.kind !== 'blocked') { const s = await g.start(); if (s.status === 'BLOCKED') { console.log(JSON.stringify(s)); await g.probe.stop(); await g.backend.stop?.(); return 2; } }
    let args = {}; try { args = json ? JSON.parse(json) : {}; } catch { console.log(JSON.stringify(blocked('INVALID_ARGS', 'bad_json'))); return 2; }
    const res = await g.handle(tool, args, { agentId: 'cli' });
    console.log(JSON.stringify(res)); await g.probe.stop?.(); await g.backend.stop?.();
    return res.status === 'OK' ? 0 : 2;
  }
  if (cmd === 'doctor') {
    const g = createFromEnv(); const v = await g.backend.verify();
    console.log(JSON.stringify({ guard: GUARD_VERSION, pin: g.backend.pin ?? PINNED_BACKEND, backend: v, allowlist_source: g.allowlist.source, read_only: !g.writesEnabled(), tools: g.tools().map((t) => t.name) }, null, 2));
    return v.ok ? 0 : 2;
  }
  if (cmd === 'release') {
    const g = createFromEnv();
    if (!process.env.AGENTHUB_CUA_AGENT) g.controller = null; // human lane
    g.statePath = join(process.env.AGENTHUB_CUA_STATE_DIR ?? join(process.env.LOCALAPPDATA ?? tmpdir(), 'AgentHub', 'tmp', 'cua-guard'), 'state.json');
    const res = await g.handle('release', { hwnd: Number(rest[0]), confirm_human_released: rest.includes('--human') }, { agentId: 'cli' });
    console.log(JSON.stringify(res)); return res.status === 'OK' ? 0 : 2;
  }
  console.error('usage: cua-guard.mjs mcp | call <tool> [json] | doctor | release <hwnd> [--human]');
  return 64;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(String(e?.message ?? e)); process.exit(1); });
