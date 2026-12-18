#!/usr/bin/env node
// browser-guard: portable, zero-dependency stdio MCP proxy and CLI wrapper for `browse` (OpenCode Browse)
// and `bsk` (BrowserSkill). Enforces at the tool boundary, BEFORE forwarding any call:
//   * explicit profile/account binding from overlay or fixture (never silent browser substitution)
//   * visible, non-activating operation (no focus/foreground/bring-to-front/borrow/clipboard/native-dialog accept)
//   * per-tab/per-scope agent ownership lease (file-backed); independent tabs run concurrently
//   * human takeover fencing and safe, owned-only cancellation
// Scope note: this is tool-level enforcement, not host/OS sandboxing. An agent with unguarded shell
// access can still invoke the backend directly.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const GUARD_VERSION = '1.0.0';
export const ROUTING_SCHEMA_VERSION = 1;

/* ------------------------------------------------------------------ results */

export const CODES = Object.freeze({
  UNBOUND: 'UNBOUND_OR_MISMATCHED_PROFILE',
  FOREGROUND: 'FOREGROUND_FORBIDDEN',
  UNKNOWN_ACTION: 'UNKNOWN_ACTION',
  UNKNOWN_FLAG: 'UNKNOWN_FLAG',
  GRANT: 'GRANT_REQUIRED',
  NOT_OWNED: 'TAB_NOT_OWNED',
  OWNED_BY_OTHER: 'TAB_OWNED_BY_OTHER',
  HUMAN: 'HUMAN_TAKEOVER',
  CANCELLING: 'CANCELLING',
  LEASE_TIMEOUT: 'LEASE_TIMEOUT',
  HANDOFF: 'HANDOFF_IN_PROGRESS',
  BACKEND_DOWN: 'BACKEND_UNAVAILABLE',
  BACKEND_EXIT: 'BACKEND_EXITED',
  FENCED_INFLIGHT: 'FENCED_IN_FLIGHT',
  UNSAFE_CODE: 'UNSAFE_CODE',
  SETTINGS: 'SETTINGS_CHANGE_FORBIDDEN',
  ENV: 'FOREGROUND_ENV_SET',
  OPERATIONAL: 'OPERATIONAL_COMMAND',
});

export function blocked(code, reason, extra = {}) {
  return { status: 'BLOCKED', code, reason, side_effects: extra.side_effects ?? 'none', ...extra };
}

/* ------------------------------------------------------------------ routing and binding */

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

export function resolveRoutingPath({ env = process.env, routingPath } = {}) {
  if (routingPath) return routingPath;
  if (env.AGENTHUB_BROWSER_ROUTING) return env.AGENTHUB_BROWSER_ROUTING;
  const overlay = env.AGENTHUB_OVERLAY;
  if (!overlay) return null;
  let stat;
  try { stat = fs.statSync(overlay); } catch { return null; }
  const candidates = stat.isDirectory()
    ? [path.join(overlay, 'guidance', 'fleet-browser', 'routing.json'), path.join(overlay, 'routing.json')]
    : path.basename(overlay).toLowerCase() === 'routing.json'
      ? [overlay]
      : [path.join(path.dirname(overlay), 'guidance', 'fleet-browser', 'routing.json')];
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

/** Accepts schemaVersion 1 ({profiles:{key:{...}}}) and legacy flat shape ({chrome:{browse_id,instance_id}}). */
export function normalizeRouting(json) {
  if (!json || typeof json !== 'object') throw new Error('routing must be a JSON object');
  if (json.schemaVersion !== undefined && json.schemaVersion !== ROUTING_SCHEMA_VERSION) {
    throw new Error(`unsupported routing schemaVersion ${json.schemaVersion}`);
  }
  const source = json.profiles && typeof json.profiles === 'object'
    ? json.profiles
    : Object.fromEntries(Object.entries(json).filter(([, v]) => v && typeof v === 'object' && (v.browse_id || v.instance_id)));
  const profiles = {};
  for (const [key, v] of Object.entries(source)) {
    profiles[key] = {
      key,
      browser: v.browser ?? key,
      account: v.account ?? null,
      label: v.label ?? null,
      browseId: v.browse_id ?? null,
      bskId: v.instance_id ?? null,
      profileDir: v.profile_dir ?? null,
    };
  }
  return { schemaVersion: json.schemaVersion ?? 0, profiles };
}

export function loadRouting(opts = {}) {
  const file = resolveRoutingPath(opts);
  if (!file) return { ok: false, error: 'no routing source (set AGENTHUB_OVERLAY, AGENTHUB_BROWSER_ROUTING or --routing)' };
  try {
    return { ok: true, file, routing: normalizeRouting(readJson(file)) };
  } catch (err) {
    return { ok: false, error: `routing unreadable: ${err.message}` };
  }
}

export function matchProfile(routing, selector) {
  const sel = typeof selector === 'string' ? selector.trim() : '';
  if (!routing || !sel) return [];
  return Object.values(routing.profiles).filter((p) =>
    [p.key, p.account, p.browseId, p.bskId].filter(Boolean).includes(sel));
}

/**
 * Selector must match a profile key, account, browse_id, or BSK instance_id (never a label alone).
 * Missing, unknown, or ambiguous selectors fail closed. No silent default or isolated-browser fallback.
 */
export function resolveBinding({ routing, controller, selector }) {
  const fail = (reason) => ({ ok: false, blocked: blocked(CODES.UNBOUND, reason) });
  if (!routing) return fail('no routing table loaded');
  if (!['browse', 'bsk'].includes(controller)) return fail(`unknown controller "${controller}"`);
  const sel = typeof selector === 'string' ? selector.trim() : '';
  if (!sel) return fail('explicit profile/account selector required (--profile or AGENTHUB_BROWSER_PROFILE)');
  const matches = matchProfile(routing, sel);
  if (matches.length === 0) return fail(`selector "${sel}" matches no bound profile`);
  if (matches.length > 1) return fail(`selector "${sel}" is ambiguous (${matches.map((m) => m.key).join(', ')})`);
  const p = matches[0];
  const id = controller === 'browse' ? p.browseId : p.bskId;
  if (!id) return fail(`profile "${p.key}" has no ${controller} binding`);
  return { ok: true, binding: { profileKey: p.key, account: p.account, browser: p.browser, controller, browserId: id } };
}

/* ------------------------------------------------------------------ BIND-04 preference map */

export const SEMANTIC_PREFERENCES = Object.freeze({
  separateWindow: true,
  groupBySession: true,
  autoGroupCollapse: true,
  idleTimeout: 'none requested',
  humanInput: true,
  mutedTabs: false,
  handoffNotifications: 'always',
  presentation: 'visible rendered task window with inspectable progress',
  headless: 'optional',
  windowCreation: 'nonactivating',
  physicalMouseKeyboardAndFocus: 'remain under human control',
  humanViewingInteractionAndStop: 'always accessible; never locked out',
  agentLocalDomCaretAndVirtualPointer: 'allowed only without redirecting physical input',
});

const POLICY_ONLY_PREFS = [
  'presentation',
  'headless',
  'physicalMouseKeyboardAndFocus',
  'humanViewingInteractionAndStop',
  'agentLocalDomCaretAndVirtualPointer',
];

/** Maps semantic preferences onto actual flags/settings in browse 0.3.1 and bsk 0.6.0. Never invents a flag. */
export function mapPreferences(prefs = SEMANTIC_PREFERENCES) {
  const browse = { settings: {}, toolArgs: {}, env: {}, unsupported: [], policy: [] };
  const bsk = { args: {}, env: { BSK_AUTO_START: '0' }, native: [], unsupported: [], policy: [] };
  for (const [k, v] of Object.entries(prefs)) {
    switch (k) {
      case 'separateWindow':
        browse.settings.window = v ? 'separate' : 'current';
        bsk.native.push('separateWindow: Agent Window is always separate from user tabs');
        break;
      case 'groupBySession':
        browse.settings.grouping = v ? 'session' : 'shared';
        bsk.args.scope = 'one explicit --scope per agent session';
        break;
      case 'autoGroupCollapse':
        browse.settings.groupCollapse = v ? 'auto' : 'off';
        bsk.unsupported.push('autoGroupCollapse: no bsk equivalent');
        break;
      case 'idleTimeout':
        if (v !== 'none requested' && v !== undefined && v !== null) {
          if ([10, 30, 60, 'never'].includes(v)) browse.settings.idleMinutes = v;
          else browse.unsupported.push(`idleTimeout=${v} (allowed: 10, 30, 60, "never")`);
        } else {
          browse.policy.push('idleMinutes: not changed (none requested)');
        }
        bsk.policy.push('BSK_SESSION_IDLE / BSK_DAEMON_IDLE: not changed (none requested)');
        break;
      case 'humanInput':
        browse.settings.humanInput = v ? 'on' : 'off';
        bsk.args.cooperate = v ? 'bsk cooperate sync shared control (bsk_session sync)' : 'unsupported';
        break;
      case 'mutedTabs':
        browse.settings.muteTabs = v ? 'on' : 'off';
        bsk.unsupported.push('mutedTabs: no bsk equivalent');
        break;
      case 'handoffNotifications':
        if (['always', 'recording'].includes(v)) browse.settings.handoffNotifications = v;
        else browse.unsupported.push(`handoffNotifications=${v}`);
        bsk.unsupported.push('handoffNotifications: only request-help; no notification setting');
        break;
      case 'windowCreation':
        if (v === 'nonactivating') {
          browse.toolArgs.tabs = { action: 'new', keepVisible: 'never set', newWindow: 'allowed (opens a background window)' };
          browse.env.OPENCODE_BROWSER_ALLOW_FOREGROUND = 'must be unset';
          bsk.args.focus = '--no-focus (explicit on open/session start)';
          bsk.args.active = '--no-active (explicit on tab create)';
        } else {
          browse.unsupported.push(`windowCreation=${v}`);
          bsk.unsupported.push(`windowCreation=${v}`);
        }
        break;
      default:
        if (POLICY_ONLY_PREFS.includes(k)) {
          browse.policy.push(`${k}: enforced by guard policy, no browse flag`);
          bsk.policy.push(`${k}: enforced by guard policy, no bsk flag`);
        } else {
          throw new Error(`unknown semantic preference "${k}"`);
        }
    }
  }
  return { browse, bsk };
}

export function diffSettings(readback, expected) {
  const out = [];
  for (const [k, want] of Object.entries(expected)) {
    const cur = readback?.[k]?.effective ?? readback?.[k]?.value ?? readback?.[k];
    if (cur !== want) out.push({ setting: k, expected: want, actual: cur ?? null });
  }
  return out;
}

/* ------------------------------------------------------------------ pinned command surfaces */

const split = (s) => new Set(s ? s.split(' ') : []);
const surfaceFrom = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, split(v)]));

// Pinned from `browse <tool> --help` (0.3.1) and `bsk <cmd> --help` (0.6.0). Unknown flags fail closed.
const BROWSE_SURFACE = surfaceFrom({
  screenshot: 'clip format fullPage json labels maxLabels output path quality ref scale selector tab timeoutMs',
  dialog: 'action auto json output promptText tab',
  settings: 'json output set',
  wait_for: 'exact json load ms output ref selector state tab text textGone timeout url urlRegex',
  recording: 'action frameRate json maxDurationMs output path quality tab',
  upload: 'files json output ref selector tab timeout',
  emulate: 'colorScheme contrast forcedColors geolocation json media offline output reducedMotion tab touch userAgent viewport',
  scroll: 'deltaX deltaY json output ref selector tab timeout to',
  webmcp: 'action frame input json name output tab timeout',
  drag: 'force from json output steps tab timeout to',
  type: 'delay json output ref selector submit tab text timeout',
  select: 'by json output ref selector tab timeout values',
  snapshot: 'compact context delta depth diff find frames interactive json maxItems mode output tab timeout within',
  press: 'count json key output ref selector tab timeout',
  status: '',
  demonstrate: 'json message output tab timeoutSeconds',
  execute: 'code json output tab timeoutMs',
  eval: 'arg expression frame json output ref selector tab timeout world',
  handoff: 'json message output tab timeoutSeconds',
  console: 'action clear errorsOnly filter json limit output since tab',
  hover: 'force json output position ref selector tab timeout x y',
  fill: 'checked fields force json output ref selector submit tab timeout value',
  navigate: 'action allowedOrigins browser group ignoreCache json keepOpen keepVisible newWindow output readOnly referrer tab timeout url waitUntil windowOf',
  tabs: 'action allowedOrigins browser group id idleMinutes json keepOpen keepVisible newWindow output readOnly tab tabs url windowOf',
  network: 'action bodies json maxDurationMs methods output resourceTypes tab urlFilter',
  screenshot_diff: 'baseline clip currentPath diffPath fullPage json output ref scale selector tab threshold timeoutMs',
  click: 'button clickCount force json modifiers output position ref selector tab timeout x y',
});

const BSK_SURFACE = surfaceFrom({
  open: 'browser context depends-on expect focus height incognito json max-tokens no-focus observation quiet scope session timeout-ms wait-for wait-not wait-until width',
  sync: 'context context-lines depends-on expect json match-text max-tokens observation policy quiet scope session tab-id timeout-ms wait-for wait-not',
  close: 'all context depends-on expect json observation quiet scope session',
  ledger: 'context depends-on expect json observation quiet',
  'ledger status': 'context depends-on expect json observation quiet scope session',
  'ledger resolve': 'context depends-on expect json observation operation-id quiet scope session tab-id',
  dialog: 'context depends-on expect json observation quiet',
  'dialog status': 'context depends-on expect json observation quiet scope session tab-id',
  'dialog accept': 'context depends-on expect json observation quiet scope session text',
  'dialog dismiss': 'context depends-on expect json observation quiet scope session',
  operation: 'context depends-on expect json observation quiet',
  'operation await': 'context depends-on expect json observation out overwrite quiet scope session wait-ms',
  'operation cancel': 'context depends-on expect json observation quiet scope session',
  cooperate: 'baseline context context-lines depends-on expect json match-text max-tokens observation policy quiet save-full scope session settle tab-id timeout-ms',
  step: 'action baseline context context-lines depends-on expect json match-text max-tokens observation params policy quiet save-full scope session tab-id until-visible wait-timeout-ms',
  plan: 'baseline context context-lines depends-on expect json match-text max-tokens observation quiet save-full scope session steps tab-id until-visible wait-timeout-ms',
  recipe: 'context depends-on expect json observation quiet',
  'recipe list': 'context depends-on expect json observation quiet site',
  'recipe show': 'context depends-on expect json observation quiet',
  'recipe rm': 'context depends-on expect json observation quiet',
  'recipe save': 'context depends-on expect file json observation quiet',
  'recipe approve': 'context depends-on expect json observation quiet',
  'recipe draft': 'context depends-on description expect json name observation out quiet session',
  'recipe run': 'browser checked context depends-on expect json keep-session observation param quiet session tab-id',
  view: 'context depends-on expect find json line-count observation quiet start-line',
  status: 'context depends-on expect json observation quiet',
  doctor: 'context depends-on expect json observation quiet',
  session: 'context depends-on expect json observation quiet',
  'session start': 'agent-name browser context controller-color depends-on expect focus height incognito json name no-focus observation project quiet request-id scope unattended width',
  'session stop': 'all context depends-on expect json observation quiet',
  'session list': 'context depends-on expect json observation quiet',
  'session request': 'cancel claim context depends-on expect json observation prepare quiet',
  browsers: 'context depends-on expect json observation quiet',
  tab: 'context depends-on expect json observation quiet',
  'tab list': 'context depends-on expect json observation quiet scope session',
  'tab create': 'context depends-on expect index json no-active observation quiet scope session url',
  'tab close': 'context depends-on expect json observation quiet scope session',
  'tab select': 'context depends-on expect json observation quiet scope session',
  'tab borrow': 'context depends-on expect json no-confirm observation quiet scope session timeout',
  'tab return': 'context depends-on expect json observation quiet scope session',
  window: 'context depends-on expect json observation quiet',
  'window resize': 'context depends-on expect height json observation quiet scope session width',
  emulate: 'accept-language context depends-on device dpr expect height json max-touch-points mobile no-mobile no-touch observation off quiet scope session tab-id touch ua width',
  screenshot: 'context depends-on expect full-page json observation out quiet ref scope session tab-id timeout',
  snapshot: 'context depends-on expect json max-depth max-tokens observation quiet scope session tab-id',
  observe: 'context cursor debug-surfaces depends-on expect json max-depth max-tokens observation probe-hover quiet scope session tab-id',
  console: 'context depends-on expect include-stack json limit max-text-chars observation quiet scope session since tab-id',
  network: 'context depends-on expect json limit max-text-chars observation quiet scope session since tab-id',
  debug: 'budget command-id context depends-on expect fields include-controlled json kind limit max-chars method name observation offset output part pointer quiet replay replay-file resource-type rule rule-file run-id scope session since slow-ms state status tab-id url wait-ms window-ms',
  'get-html': 'context depends-on expect json max-bytes observation out quiet ref scope session tab-id',
  read: 'context depends-on expect fields-json json max-bytes max-nodes observation quiet ref scope selector session tab-id timeout-ms',
  extract: 'context csv-safe depends-on expect fields fields-json format item-selector json max-bytes max-columns max-rows observation out overwrite quiet ref scope selector session tab-id target timeout-ms',
  navigate: 'context depends-on expect json observation quiet scope session tab-id timeout wait-until',
  'navigate back': 'context depends-on expect json observation quiet scope session tab-id timeout wait-until',
  'navigate forward': 'context depends-on expect json observation quiet scope session tab-id timeout wait-until',
  'navigate-back': 'context depends-on expect json observation quiet scope session tab-id timeout wait-until',
  'navigate-forward': 'context depends-on expect json observation quiet scope session tab-id timeout wait-until',
  reload: 'context depends-on expect hard json observation quiet scope session tab-id timeout wait-until',
  click: 'button capture click-count context depends-on expect image-x image-y json modifiers observation quiet ref scope selector session tab-id timeout',
  hover: 'context depends-on expect json modifiers observation quiet ref scope selector session settle tab-id timeout',
  wheel: 'context delta-x delta-y depends-on expect json modifiers observation quiet ref scope selector session tab-id timeout',
  drag: 'button context depends-on duration dx dy expect from-offset-x from-offset-y hold json mode modifiers observation observation-id quiet scope session tab-id timeout to to-offset-x to-offset-y',
  'scroll-to': 'context depends-on expect json observation quiet ref scope selector session tab-id timeout',
  focus: 'context depends-on expect json observation quiet ref scope selector session tab-id timeout',
  blur: 'context depends-on expect json observation quiet ref scope selector session tab-id timeout',
  fill: 'context depends-on expect json no-clear observation quiet ref scope selector session tab-id timeout value',
  press: 'context depends-on expect hold-ms json modifiers observation quiet ref scope selector session tab-id timeout',
  select: 'context depends-on expect json observation quiet ref scope selector session tab-id timeout value',
  upload: 'context depends-on expect file json mode observation quiet ref scope selector session tab-id timeout',
  download: 'context depends-on expect json observation out overwrite quiet ref scope selector session tab-id timeout',
  evaluate: 'await-promise context depends-on expect json observation quiet return-by-value scope session tab-id timeout unverified',
  'wait-for-navigation': 'context depends-on expect json observation quiet scope session tab-id timeout wait-until',
  'wait-for-element': 'context depends-on expect json observation poll-ms quiet ref scope selector session state tab-id timeout',
  'wait-ms': 'context depends-on expect json observation quiet',
  'request-help': 'completion-criteria context depends-on expect json observation prompt quiet scope session tab-id target timeout title',
  record: 'context depends-on expect json observation quiet',
  'record start': 'browser context depends-on expect json max-page-tokens observation output purpose quiet redact-values tab-id url',
  'record stop': 'context depends-on expect json observation output quiet',
  video: 'context depends-on expect json observation quiet',
  'video start': 'context depends-on duration expect json observation quality quiet request-id scope session tab-id',
  'video status': 'browser context depends-on expect json observation quiet recording',
  'video stop': 'browser context depends-on expect json observation out overwrite quiet recording',
  'video save': 'browser context depends-on expect json observation out overwrite quiet recording',
  'video list': 'context depends-on expect json observation quiet',
  'video discard': 'context depends-on expect json observation quiet recording',
  mcp: 'context depends-on expect json observation quiet',
  daemon: 'context depends-on expect json observation quiet',
  'daemon start': 'authorize-rate-limit context daemon-idle depends-on device-ttl expect foreground json listen max-connections mode observation pairing-ttl port public-url quiet renew-after session-idle tls-cert tls-key',
  'daemon stop': 'context depends-on expect json observation quiet',
  'daemon restart': 'authorize-rate-limit context daemon-idle depends-on device-ttl expect foreground json listen max-connections mode observation pairing-ttl port public-url quiet renew-after session-idle tls-cert tls-key',
  'daemon pair': 'context depends-on expect json observation quiet replace',
  'daemon devices': 'context depends-on expect json observation quiet',
  'daemon revoke': 'all context depends-on expect json observation quiet',
  'daemon rotate': 'context depends-on expect json observation quiet',
  'daemon trust-local': 'context depends-on expect json observation quiet',
});

const BSK_BOOL = split(
  'focus no-focus incognito json quiet all no-active no-confirm hard checked keep-session unattended '
  + 'foreground capture mobile no-mobile no-touch touch off no-clear include-stack include-controlled await-promise '
  + 'return-by-value unverified overwrite csv-safe full-page save-full cancel claim prepare replace probe-hover '
  + 'debug-surfaces help verbose',
);

const BSK_MCP_PROPS = surfaceFrom({
  bsk_session: 'action agent_name all browser context context_lines controller_color depends_on expect focus height incognito match_text max_tokens name observation policy project request_id scope session settle tab_id timeout_ms url wait_for wait_not wait_until width',
  bsk_page: 'action context depends_on duration_ms expect hard observation poll_ms ref scope selector session state tab_id timeout_ms url wait_until',
  bsk_inspect: 'action context csv_safe cursor depends_on expect extract_action fields file find format full_page full_page_scope include_stack item_selector limit line_count max_bytes max_columns max_depth max_nodes max_rows max_text_chars max_tokens observation out overwrite probe_hover read_fields ref scope selector session since start_line tab_id target_id timeout_ms',
  bsk_interact: 'action context depends_on expect max_tokens observation params policy scope session sync_after tab_id until_visible wait_timeout_ms',
  bsk_plan: 'context max_tokens observation scope session steps tab_id until_visible wait_timeout_ms',
  bsk_tabs: 'action active caller_scope confirmation_timeout_ms context depends_on expect index observation scope session tab_id url',
  bsk_assist: 'accept_language action completion_criteria context depends_on device dialog_id dpr expect height max_touch_points mobile observation off operation_id out overwrite prompt scope session tab_id targets text timeout_ms title touch ua wait_ms width',
  bsk_ledger: 'action operation_id scope session tab_id',
  bsk_debug: 'action budget command_id context depends_on expect fields id include_controlled kind limit max_chars method name observation offset output part pointer replay resource_type rule run_id scope session since slow_ms state status tab_id url wait_ms window_ms',
  bsk_video: 'action browser duration duration_ms out overwrite quality recording request_id scope session tab_id',
  bsk_record: 'action browser max_page_tokens output purpose redact_values scope tab_id url',
});

const R = 'read';
const M = 'mutate';
const C = 'create';
const X = 'close';

const BSK_MCP_ACTIONS = {
  bsk_session: { browsers: R, status: R, list: R, request_status: R, wait: R, sync: M, request_claim: M, request_cancel: M, start: C, open: C, request_prepare: C, stop: X },
  bsk_page: { navigate: M, back: M, forward: M, reload: M, wait_for_element: M, wait_for_navigation: M, wait_ms: M },
  bsk_inspect: { read: R, observe: R, snapshot: R, html: R, screenshot: R, console: R, network: R, extract: R, view: R },
  bsk_interact: { click: M, press: M, fill: M, hover: M, select: M, drag: M, scroll_to: M, wheel: M, focus: M, blur: M, evaluate: M, upload: M, download: M },
  bsk_tabs: { list: R, create: M, close: M, return: M, select: M, borrow: 'borrow' },
  bsk_assist: { resize: M, emulate: M, request_help: M, dialog_status: R, dialog_accept: M, dialog_dismiss: M, operation_await: R, operation_cancel: M },
  bsk_ledger: { status: R, resolve: M },
  bsk_debug: Object.fromEntries(
    'performance aggregate duplicates capabilities activity wait pin unpin start stop status requests request operations operation console pages export rules rule_add rule_enable rule_disable rule_remove replay'
      .split(' ')
      .map((a) => [a, ['replay', 'rule_add', 'rule_enable', 'rule_disable', 'rule_remove', 'pin', 'unpin', 'start', 'stop'].includes(a) ? M : R]),
  ),
  bsk_video: { list: R, status: R, start: M, stop: M, save: M, discard: M },
  bsk_record: { start: 'interactive', stop: M },
};
const BSK_STEP_ACTIONS = { ...BSK_MCP_ACTIONS.bsk_interact, ...BSK_MCP_ACTIONS.bsk_page };

const BSK_CLI = {
  status: R, doctor: R, browsers: R, view: R, 'session list': R, 'ledger status': R, 'dialog status': R, 'recipe list': R, 'recipe show': R,
  snapshot: R, observe: R, screenshot: R, console: R, network: R, debug: R, 'get-html': R, read: R, extract: R, 'tab list': R,
  open: C, 'session start': C, 'recipe run': C,
  sync: M, step: M, plan: M, cooperate: M, navigate: M, 'navigate back': M, 'navigate forward': M, 'navigate-back': M, 'navigate-forward': M,
  reload: M, click: M, hover: M, wheel: M, drag: M, 'scroll-to': M, focus: M, blur: M, fill: M, press: M, select: M, upload: M, download: M,
  evaluate: M, 'wait-for-navigation': M, 'wait-for-element': M, 'wait-ms': M, 'request-help': M, emulate: M, 'window resize': M,
  'dialog accept': M, 'dialog dismiss': M, 'operation await': R, 'operation cancel': M, 'ledger resolve': M, 'tab create': M, 'tab close': M,
  'tab return': M, 'record start': 'interactive', 'record stop': M, 'video start': M, 'video stop': M, 'video save': M, 'video discard': M,
  'video status': R, 'video list': R,
  close: X, 'session stop': X,
  'tab select': M, 'tab borrow': 'borrow',
};
const BSK_CLI_OPERATIONAL = new Set(['daemon', 'mcp', 'install-skill', 'update', 'logs']);
const BSK_GLOBAL_READS = new Set(['status', 'doctor', 'browsers', 'view', 'session list', 'recipe list', 'recipe show', 'video status', 'video list']);

/* ------------------------------------------------------------------ argument screening */

const FORBIDDEN_KEYS = new Set([
  'focus', 'bringToFront', 'bring_to_front', 'activate', 'foreground', 'keepVisible', 'keep_visible',
  'incognito', 'allowForeground', 'allow_foreground', 'active', 'clipboard', 'clipboardRead', 'clipboardWrite',
  'clipboard_read', 'clipboard_write',
]);
const FALSEY = new Set([false, 0, null, undefined, 'false', '0', 'no', 'off', '']);

function deepForbidden(value, trail = '') {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = deepForbidden(value[i], `${trail}[${i}]`);
      if (hit) return hit;
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(k) && !FALSEY.has(v)) return `${trail}${k}`;
      const hit = deepForbidden(v, `${trail}${k}.`);
      if (hit) return hit;
    }
  }
  return null;
}

const UNSAFE_CODE_RULES = [
  [/\bbringToFront\b|\bbring_to_front\b/, 'bringToFront'],
  [/\bbrowse\s*(\.\s*(show|settings|tabs)\b|\[)/, 'browse.show/settings/tabs or dynamic browse[...] access'],
  [/\b(page|context|browser|globalThis|window|self|this)\s*\[\s*['"`\w]/, 'dynamic property access'],
  [/\bnewPage\s*\(|\bbrowser\s*\.\s*contexts\b/, 'newPage/browser.contexts (browser substitution)'],
  [/\bkeepVisible\b|\bkeep_visible\b/, 'keepVisible'],
  [/clipboard|\bexecCommand\s*\(\s*['"`](copy|cut|paste)['"`]/i, 'clipboard'],
  [/\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(/, 'eval/Function'],
  [/\btab\s*:/, 'tab retargeting'],
  [/\bwindow\s*\.\s*(focus|open)\s*\(/, 'window.focus/open'],
];
const FILE_CODE_RULE = /\bsetInputFiles\b|\bbrowse\s*\.\s*upload\b|\bpage\s*\.\s*on\s*\(\s*['"`]filechooser/;
const DIALOG_CODE_RULE = /\bbrowse\s*\.\s*dialog\b|\bpage\s*\.\s*on\s*\(\s*['"`]dialog/;

/** Lexical screen only: tool-level guard, not a JS sandbox. */
export function screenCode(code, grants = {}) {
  if (typeof code !== 'string' || code.length === 0) return blocked(CODES.UNSAFE_CODE, 'empty or non-string code');
  for (const [re, label] of UNSAFE_CODE_RULES) {
    if (re.test(code)) return blocked(CODES.UNSAFE_CODE, `code uses ${label}`);
  }
  if (FILE_CODE_RULE.test(code) && !grants.fileHandling) return blocked(CODES.GRANT, 'file upload needs a fileHandling grant', { grant: 'fileHandling' });
  if (DIALOG_CODE_RULE.test(code) && !grants.dialogAccept) return blocked(CODES.GRANT, 'dialog handling needs a dialogAccept grant', { grant: 'dialogAccept' });
  return null;
}

/* ------------------------------------------------------------------ classification (pure) */

const browseOwnedKey = (tab) => `tab:${tab}`;
const asList = (v) => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);

const BROWSE_READ_TAB = new Set(['snapshot', 'screenshot', 'screenshot_diff', 'console', 'network', 'wait_for', 'recording']);
const BROWSE_MUTATE_TAB = new Set(['click', 'fill', 'type', 'press', 'select', 'hover', 'drag', 'scroll', 'eval', 'emulate', 'webmcp', 'dialog', 'upload', 'execute']);
const BROWSE_HANDOFF = new Set(['handoff', 'demonstrate']);

function plan(base) {
  return { ok: true, grantsUsed: [], notes: [], keys: [], ...base };
}

function checkBrowser(args, binding, controllerKey, injectKey = 'browser') {
  const supplied = args[injectKey];
  if (supplied !== undefined && supplied !== null && supplied !== binding.browserId) {
    return blocked(CODES.UNBOUND, `${controllerKey} targets browser "${supplied}" but this guard is bound to "${binding.browserId}"`);
  }
  return null;
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return undefined; }
}

export function classifyBrowse(tool, rawArgs, ctx) {
  const { binding, grants = {}, prefs } = ctx;
  const args = { ...(rawArgs ?? {}) };
  delete args._;
  if (tool === 'show') {
    if (!grants.show) return blocked(CODES.FOREGROUND, '`show` brings a tab to the front; allowed only with an explicit human-handoff grant', { grant: 'show' });
    if (args.tab === undefined || args.tab === null || args.tab === '') return blocked(CODES.NOT_OWNED, '`show` requires an explicit owned tab id');
    return plan({ tool, op: 'show', args, forwardArgs: args, keys: [{ key: browseOwnedKey(args.tab), required: true }] });
  }
  if (/focus|activate|bring_?to_?front|clipboard/i.test(String(tool))) {
    return blocked(CODES.FOREGROUND, `browse tool "${tool}" is forbidden in non-activating mode`);
  }
  if (!(tool in BROWSE_SURFACE)) return blocked(CODES.UNKNOWN_ACTION, `unknown browse tool "${tool}"`);
  const allowedKeys = new Set([...(BROWSE_SURFACE[tool] ?? []), 'json', 'output']);
  const badKey = Object.keys(args).find((k) => !allowedKeys.has(k));
  if (badKey) {
    if (FORBIDDEN_KEYS.has(badKey)) return blocked(CODES.FOREGROUND, `argument "${badKey}" is forbidden in non-activating mode`);
    return blocked(CODES.UNKNOWN_FLAG, `unknown argument "${badKey}" for browse ${tool}`);
  }
  const fg = deepForbidden(args);
  if (fg) return blocked(CODES.FOREGROUND, `argument "${fg}" would focus, activate, touch clipboard, or substitute a browser`);

  const keys = [];
  const needTab = () => (args.tab === undefined || args.tab === null || args.tab === '')
    ? blocked(CODES.NOT_OWNED, `browse ${tool} needs an explicit owned tab id (open one via tabs/navigate first)`) : null;

  if (tool === 'status') return plan({ tool, op: 'read', args, forwardArgs: args });

  if (tool === 'settings') {
    if (args.set === undefined) return plan({ tool, op: 'read', args, forwardArgs: args });
    const want = mapPreferences(prefs).browse.settings;
    const set = typeof args.set === 'string' ? safeJson(args.set) : args.set;
    const diff = Object.entries(set ?? {}).filter(([k, v]) => want[k] === undefined || want[k] !== v);
    if (!set || !Object.keys(set).length || diff.length) {
      return blocked(CODES.SETTINGS, `settings change outside the BIND-04 preference map: ${diff.map(([k]) => k).join(', ') || 'empty/unparseable'}`);
    }
    return plan({ tool, op: 'settings', args, forwardArgs: args });
  }

  if (tool === 'tabs') {
    const action = args.action ?? 'list';
    if (!['list', 'new', 'close'].includes(action)) return blocked(CODES.UNKNOWN_ACTION, `unknown tabs action "${action}"`);
    if (action === 'list') return plan({ tool, op: 'read', args, forwardArgs: args });
    if (action === 'close') {
      if (args.group) return blocked(CODES.NOT_OWNED, 'close by group is refused; close explicit owned tab ids');
      const ids = [...asList(args.tab), ...asList(args.tabs)].filter((v) => v !== undefined && v !== '');
      if (!ids.length) return blocked(CODES.NOT_OWNED, 'tabs close needs explicit owned tab ids');
      return plan({ tool, op: 'close', args, forwardArgs: args, keys: ids.map((t) => ({ key: browseOwnedKey(t), required: true })), closes: ids.map(browseOwnedKey) });
    }
    const mismatch = checkBrowser(args, binding, 'tabs new');
    if (mismatch) return mismatch;
    const fwd = { ...args, browser: binding.browserId };
    const extra = args.windowOf !== undefined ? [{ key: browseOwnedKey(args.windowOf), required: true }] : [];
    return plan({ tool, op: 'create', args, forwardArgs: fwd, keys: extra, create: { kind: 'tab', idHint: args.id, group: args.group }, verifyConnected: true });
  }

  if (tool === 'navigate') {
    const action = args.action ?? 'navigate';
    if (!['navigate', 'back', 'forward', 'reload'].includes(action)) return blocked(CODES.UNKNOWN_ACTION, `unknown navigate action "${action}"`);
    if (args.tab === undefined || args.tab === null || args.tab === '') {
      if (action !== 'navigate') return blocked(CODES.NOT_OWNED, `navigate ${action} needs an explicit owned tab id`);
      const mismatch = checkBrowser(args, binding, 'navigate');
      if (mismatch) return mismatch;
      const extra = args.windowOf !== undefined ? [{ key: browseOwnedKey(args.windowOf), required: true }] : [];
      return plan({ tool, op: 'create', args, forwardArgs: { ...args, browser: binding.browserId }, keys: extra, create: { kind: 'tab', group: args.group }, verifyConnected: true });
    }
    if (args.browser !== undefined && args.browser !== binding.browserId) return blocked(CODES.UNBOUND, 'navigate browser does not match the bound profile');
    return plan({ tool, op: 'mutate', args, forwardArgs: args, keys: [{ key: browseOwnedKey(args.tab), required: true }] });
  }

  const tabErr = needTab();
  if (tabErr) return tabErr;
  keys.push({ key: browseOwnedKey(args.tab), required: true });

  if (tool === 'execute') {
    const bad = screenCode(args.code, grants);
    if (bad) return bad;
    return plan({ tool, op: 'mutate', args, forwardArgs: args, keys });
  }
  if (tool === 'eval') {
    const bad = screenCode(String(args.expression ?? ''), grants);
    if (bad) return bad;
    return plan({ tool, op: 'mutate', args, forwardArgs: args, keys });
  }
  if (tool === 'upload' && !grants.fileHandling) return blocked(CODES.GRANT, 'file upload needs a fileHandling grant', { grant: 'fileHandling' });
  if (tool === 'dialog') {
    if (args.action !== undefined && !['status', 'dismiss', 'accept'].includes(args.action)) {
      return blocked(CODES.UNKNOWN_ACTION, `unknown dialog action "${args.action}"`);
    }
    if (((args.auto && args.auto !== 'off') || args.action === 'accept') && !grants.dialogAccept) {
      return blocked(CODES.GRANT, 'accepting or auto-handling dialogs needs a dialogAccept grant', { grant: 'dialogAccept' });
    }
  }
  if (BROWSE_HANDOFF.has(tool)) return plan({ tool, op: 'handoff', args, forwardArgs: args, keys, exclusive: true });
  if (BROWSE_READ_TAB.has(tool)) return plan({ tool, op: 'read', args, forwardArgs: args, keys });
  if (BROWSE_MUTATE_TAB.has(tool)) return plan({ tool, op: 'mutate', args, forwardArgs: args, keys });
  return blocked(CODES.UNKNOWN_ACTION, `browse tool "${tool}" is not in the allowlist`);
}

export function scopeFor(agent, profileKey) {
  return `guard-${profileKey}-${agent}`.replace(/[^A-Za-z0-9_.-]/g, '-').slice(0, 80);
}

function bskCategory(category, action, args, ctx) {
  const { grants = {} } = ctx;
  if (category === 'forbidden') return blocked(CODES.FOREGROUND, `bsk "${action}" activates a tab/window and is forbidden`);
  if (category === 'interactive') {
    if (!grants.interactiveRecord && !grants.show) {
      return blocked(CODES.FOREGROUND, `bsk "${action}" is interactive and raises the window; allowed only with an explicit human-handoff grant`, { grant: 'interactiveRecord' });
    }
    return null;
  }
  if (category === 'borrow') {
    const allowed = asList(grants.tabBorrow).map(String);
    const tab = String(args.tab_id ?? args.tab ?? '');
    if (!tab || !allowed.includes(tab)) return blocked(CODES.GRANT, 'tab borrow needs a per-task grant naming the tab id', { grant: 'tabBorrow' });
    return null;
  }
  return null;
}

export function classifyBskMcp(tool, rawArgs, ctx) {
  const { binding, grants = {}, agent } = ctx;
  const args = { ...(rawArgs ?? {}) };
  if (/focus|activate|bring_?to_?front|clipboard/i.test(String(tool))) {
    return blocked(CODES.FOREGROUND, `bsk tool "${tool}" is forbidden in non-activating mode`);
  }
  const actions = BSK_MCP_ACTIONS[tool];
  if (!actions && tool !== 'bsk_plan') return blocked(CODES.UNKNOWN_ACTION, `unknown bsk tool "${tool}"`);
  const props = BSK_MCP_PROPS[tool];
  const badKey = Object.keys(args).find((k) => !props.has(k));
  if (badKey) {
    if (FORBIDDEN_KEYS.has(badKey)) return blocked(CODES.FOREGROUND, `argument "${badKey}" is forbidden in non-activating mode`);
    return blocked(CODES.UNKNOWN_FLAG, `unknown argument "${badKey}" for ${tool}`);
  }
  const fg = deepForbidden(args);
  if (fg) return blocked(CODES.FOREGROUND, `argument "${fg}" would focus, activate, touch clipboard, or substitute a browser`);

  const steps = tool === 'bsk_plan' ? asList(args.steps) : null;
  if (steps) {
    if (!steps.length) return blocked(CODES.UNKNOWN_ACTION, 'bsk_plan needs steps');
    for (const [i, step] of steps.entries()) {
      const cat = BSK_STEP_ACTIONS[step?.action];
      if (!cat) return blocked(CODES.UNKNOWN_ACTION, `bsk_plan step ${i} has unknown action "${step?.action}"`);
      const stepFg = deepForbidden(step);
      if (stepFg) return blocked(CODES.FOREGROUND, `bsk_plan step ${i} argument "${stepFg}" is forbidden`);
      const inner = classifyBskMcp(
        BSK_MCP_ACTIONS.bsk_interact[step.action] ? 'bsk_interact' : 'bsk_page',
        { action: step.action, params: step, scope: args.scope },
        ctx,
      );
      if (inner.status === 'BLOCKED') return { ...inner, reason: `step ${i}: ${inner.reason}` };
    }
  }

  const action = tool === 'bsk_plan' ? 'plan' : args.action;
  if (typeof action === 'string' && /focus_?window|window_?focus|activate|bring_?to_?front|clipboard/i.test(action)) {
    return blocked(CODES.FOREGROUND, `${tool} action "${action}" is forbidden in non-activating mode`);
  }
  const category = tool === 'bsk_plan' ? M : actions[action];
  if (!category) return blocked(CODES.UNKNOWN_ACTION, `unknown action "${action}" for ${tool}`);
  const catErr = bskCategory(category, action, args, ctx);
  if (catErr) return catErr;

  if (tool === 'bsk_interact') {
    const params = args.params ?? {};
    if (action === 'evaluate') {
      const bad = screenCode(String(params.expression ?? ''), grants);
      if (bad) return bad;
    }
    if (['upload', 'download'].includes(action) && !grants.fileHandling) return blocked(CODES.GRANT, `${action} needs a fileHandling grant`, { grant: 'fileHandling' });
  }
  if (tool === 'bsk_assist' && action === 'dialog_accept' && !grants.dialogAccept) return blocked(CODES.GRANT, 'dialog_accept needs a dialogAccept grant', { grant: 'dialogAccept' });
  if (tool === 'bsk_session' && action === 'stop' && args.all) return blocked(CODES.NOT_OWNED, 'stopping all sessions would touch other agents; stop an explicit owned scope/session');
  if (args.browser !== undefined && args.browser !== binding.browserId) {
    return blocked(CODES.UNBOUND, `${tool} targets browser "${args.browser}" but this guard is bound to "${binding.browserId}"`);
  }

  const globalRead = tool === 'bsk_session' && category === R;
  const forward = { ...args };
  if (category === C) {
    forward.browser = binding.browserId;
    if (props.has('focus')) forward.focus = false;
    if (props.has('incognito')) forward.incognito = false;
  }
  if (['bsk_video', 'bsk_record'].includes(tool) && forward.browser === undefined && action === 'start') forward.browser = binding.browserId;
  if (tool === 'bsk_tabs' && action === 'create') forward.active = false;

  const scope = args.scope ?? args.caller_scope ?? scopeFor(agent, binding.profileKey);
  if (!globalRead && props.has('scope') && tool !== 'bsk_tabs' && !forward.scope) forward.scope = scope;
  if (tool === 'bsk_tabs' && !forward.caller_scope) forward.caller_scope = scope;

  if (tool === 'bsk_tabs' && action === 'select' && (args.tab_id === undefined || args.tab_id === null || args.tab_id === '')) {
    return blocked(CODES.NOT_OWNED, 'bsk_tabs select requires an explicit owned tab_id');
  }
  const keys = [];
  const scopeKey = `scope:${scope}`;
  if (!globalRead) keys.push({ key: scopeKey, required: category !== C });
  if (args.session) keys.push({ key: `session:${args.session}`, required: category === X && !args.scope });
  if (args.tab_id !== undefined) keys.push({ key: `tab:${args.tab_id}`, required: tool === 'bsk_tabs' && action === 'select' });
  const create = category === C ? { kind: 'scope', key: scopeKey } : null;
  if (create) keys[0].required = false;
  return plan({
    tool,
    op: globalRead ? 'read' : category === C ? 'create' : category === X ? 'close' : category === R ? 'read' : 'mutate',
    args,
    forwardArgs: forward,
    keys,
    create,
    registerTabs: tool === 'bsk_tabs' && action === 'create',
    closes: category === X ? [scopeKey] : undefined,
    verifyConnected: category === C,
  });
}

export function parseBskArgv(argv) {
  const tokens = [...argv];
  const parts = [];
  while (tokens.length && !tokens[0].startsWith('-') && parts.length < 2) {
    const candidate = [...parts, tokens[0]].join(' ');
    if (parts.length === 0) {
      parts.push(tokens.shift());
      if (tokens.length && !tokens[0].startsWith('-') && (`${parts[0]} ${tokens[0]}` in BSK_SURFACE || parts[0] === 'window' || parts[0] === 'tab')) {
        parts.push(tokens.shift());
      }
      break;
    } else if (candidate in BSK_SURFACE) {
      parts.push(tokens.shift());
    } else {
      break;
    }
  }
  const flags = {};
  const positionals = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.startsWith('--')) { positionals.push(t); continue; }
    const eq = t.indexOf('=');
    const name = eq === -1 ? t.slice(2) : t.slice(2, eq);
    if (eq !== -1) { flags[name] = t.slice(eq + 1); continue; }
    if (BSK_BOOL.has(name) || i + 1 >= tokens.length || tokens[i + 1].startsWith('--')) { flags[name] = true; continue; }
    flags[name] = tokens[++i];
  }
  return { cmd: parts.join(' '), flags, positionals };
}

export function classifyBskCli(argv, ctx) {
  const { binding, grants = {}, agent } = ctx;
  const { cmd, flags, positionals } = parseBskArgv(argv);
  if (!cmd) return blocked(CODES.UNKNOWN_ACTION, 'no bsk command given');
  const root = cmd.split(' ')[0];
  if (BSK_CLI_OPERATIONAL.has(root)) return blocked(CODES.OPERATIONAL, `bsk ${root} is an operator command, not an agent action`);
  if (root === 'window' && cmd !== 'window resize') {
    return blocked(CODES.FOREGROUND, `bsk "${cmd}" is forbidden; only "window resize" is permitted`);
  }
  if (/focus|activate|bring-to-front|clipboard/i.test(cmd) && cmd !== 'focus') {
    return blocked(CODES.FOREGROUND, `bsk "${cmd}" is forbidden in non-activating mode`);
  }
  const category = BSK_CLI[cmd];
  if (!category) return blocked(CODES.UNKNOWN_ACTION, `bsk command "${cmd}" is not in the allowlist`);
  const surface = BSK_SURFACE[cmd];
  const bad = Object.keys(flags).find((f) => !surface.has(f) && f !== 'help' && f !== 'verbose');
  if (bad) {
    if (FORBIDDEN_KEYS.has(bad)) return blocked(CODES.FOREGROUND, `flag --${bad} is forbidden in non-activating mode`);
    return blocked(CODES.UNKNOWN_FLAG, `unknown flag --${bad} for bsk ${cmd}`);
  }
  if (!FALSEY.has(flags.focus) && flags.focus !== undefined) return blocked(CODES.FOREGROUND, '--focus would foreground the Agent Window');
  if (flags.incognito) return blocked(CODES.UNBOUND, '--incognito substitutes an isolated browser for the bound profile');
  const borrowTab = flags['tab-id'] ?? positionals[0];
  const catErr = bskCategory(category, cmd, { tab_id: borrowTab, tab: borrowTab }, ctx);
  if (catErr) return catErr;
  if (['upload', 'download'].includes(cmd) && !grants.fileHandling) return blocked(CODES.GRANT, `bsk ${cmd} needs a fileHandling grant`, { grant: 'fileHandling' });
  if (cmd === 'dialog accept' && !grants.dialogAccept) return blocked(CODES.GRANT, 'dialog accept needs a dialogAccept grant', { grant: 'dialogAccept' });
  if (cmd === 'session stop' && flags.all) return blocked(CODES.NOT_OWNED, 'session stop --all would touch other agents');
  if (cmd === 'close' && flags.all) return blocked(CODES.NOT_OWNED, 'close --all would touch other agents');
  if (cmd === 'evaluate' || (cmd === 'step' && flags.action === 'evaluate')) {
    return blocked(CODES.UNSAFE_CODE, 'bsk CLI evaluate is not screenable; use the MCP bsk_interact evaluate path');
  }
  if (cmd === 'step') {
    const cat = BSK_STEP_ACTIONS[flags.action];
    if (!cat) return blocked(CODES.UNKNOWN_ACTION, `bsk step action "${flags.action}" is not in the allowlist`);
    if (['upload', 'download'].includes(flags.action) && !grants.fileHandling) return blocked(CODES.GRANT, `step ${flags.action} needs a fileHandling grant`, { grant: 'fileHandling' });
    const params = typeof flags.params === 'string' ? safeJson(flags.params) : undefined;
    const pfg = params ? deepForbidden(params) : null;
    if (pfg) return blocked(CODES.FOREGROUND, `step param "${pfg}" is forbidden`);
  }
  if (cmd === 'plan') return blocked(CODES.UNSAFE_CODE, 'bsk CLI plan steps are not screenable; use the MCP bsk_plan path');
  if (flags.browser !== undefined && flags.browser !== binding.browserId) {
    return blocked(CODES.UNBOUND, `--browser "${flags.browser}" does not match the bound instance`);
  }
  const scope = flags.scope ?? scopeFor(agent, binding.profileKey);
  const globalRead = BSK_GLOBAL_READS.has(cmd);
  const inject = [];
  if (category === C) {
    if (flags.browser === undefined) inject.push('--browser', binding.browserId);
    if (surface.has('no-focus') && flags['no-focus'] === undefined) inject.push('--no-focus');
  }
  if (cmd === 'tab create' && flags['no-active'] === undefined) inject.push('--no-active');
  if (!globalRead && surface.has('scope') && flags.scope === undefined && flags.session === undefined) inject.push('--scope', scope);
  const scopeKey = `scope:${flags.scope ?? scope}`;
  const keys = globalRead ? [] : [{ key: scopeKey, required: category !== C }];
  if (flags.session) keys.push({ key: `session:${flags.session}`, required: false });
  if (cmd === 'tab select') {
    const selectTab = flags['tab-id'] ?? positionals[0];
    if (selectTab === undefined || selectTab === null || selectTab === '') {
      return blocked(CODES.NOT_OWNED, 'bsk tab select requires an explicit owned tab id');
    }
    keys.push({ key: `tab:${selectTab}`, required: true });
  } else if (flags['tab-id']) {
    keys.push({ key: `tab:${flags['tab-id']}`, required: false });
  }
  const create = category === C ? { kind: 'scope', key: scopeKey } : null;
  if (create) keys[0].required = false;
  return plan({
    tool: cmd,
    op: category === C ? 'create' : category === X ? 'close' : category === R ? 'read' : 'mutate',
    args: flags,
    forwardArgv: [...argv, ...inject],
    keys,
    create,
    registerTabs: cmd === 'tab create',
    closes: category === X ? [scopeKey] : undefined,
    verifyConnected: category === C,
  });
}

export function parseBrowseArgv(argv) {
  const tokens = [...argv];
  const tool = tokens.shift();
  const args = {};
  const positionals = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.startsWith('--')) { positionals.push(t); continue; }
    const name = t.slice(2);
    if (name.startsWith('no-') && name.length > 3) { args[name.slice(3)] = false; continue; }
    const eq = name.indexOf('=');
    if (eq !== -1) { args[name.slice(0, eq)] = name.slice(eq + 1); continue; }
    const next = tokens[i + 1];
    if (next === undefined || next.startsWith('--')) { args[name] = true; }
    else if (next === 'true' || next === 'false') { args[name] = next === 'true'; i++; }
    else { args[name] = next; i++; }
  }
  if (args.json !== undefined) {
    const obj = typeof args.json === 'string' ? safeJson(args.json) : undefined;
    if (obj && typeof obj === 'object') { delete args.json; Object.assign(args, { ...obj, ...args }); args.__jsonObject = true; }
  }
  return { tool, args, positionals };
}

const BROWSE_POSITIONAL_KEY = { navigate: 'url', type: 'text', eval: 'expression', execute: 'code', fill: 'value', press: 'key', show: 'tab' };
const BROWSE_TAB_FIRST_TOOLS = new Set(['console', 'network', 'recording', 'webmcp']);

export function classifyBrowseCli(argv, ctx) {
  const { tool, args, positionals } = parseBrowseArgv(argv);
  if (!tool) return blocked(CODES.UNKNOWN_ACTION, 'no browse tool given');
  if (['install', 'extension', 'firefox', 'disconnect', 'pair', 'set', 'update', 'uninstall', 'serve', 'restart', 'mcp', 'tools', 'version'].includes(tool)) {
    return blocked(CODES.OPERATIONAL, `browse ${tool} is an operator command, not an agent action`);
  }
  const named = { ...args };
  delete named.__jsonObject;
  const rem = [...positionals];

  if (tool === 'tabs') {
    if (named.action === undefined && rem.length) {
      const sub = rem.shift();
      if (!['list', 'new', 'close'].includes(sub)) {
        return blocked(CODES.UNKNOWN_ACTION, `unknown browse tabs sub-action "${sub}" (expected list, new, or close)`);
      }
      named.action = sub;
    }
    const effectiveAction = named.action ?? 'list';
    if (effectiveAction === 'new' && rem.length && named.url === undefined) {
      named.url = rem.shift();
    } else if (effectiveAction === 'close' && rem.length && named.tab === undefined && named.tabs === undefined) {
      named.tab = rem.shift();
    }
    if (rem.length) {
      return blocked(CODES.UNKNOWN_FLAG, `unexpected positional argument "${rem[0]}" for browse tabs ${effectiveAction}`);
    }
  } else if (tool === 'navigate') {
    if (named.action === undefined && rem.length && ['back', 'forward', 'reload'].includes(rem[0])) {
      named.action = rem.shift();
    }
    if (rem.length && named.url === undefined) named.url = rem.join(' ');
  } else if (tool === 'dialog') {
    for (const p of rem) {
      if (['accept', 'dismiss', 'status'].includes(p) && named.action === undefined) named.action = p;
      else if (named.tab === undefined) named.tab = p;
      else return blocked(CODES.UNKNOWN_FLAG, `unexpected positional argument "${p}" for browse dialog`);
    }
  } else if (BROWSE_TAB_FIRST_TOOLS.has(tool)) {
    if (rem.length && named.tab === undefined) named.tab = rem.shift();
    if (rem.length && named.action === undefined) named.action = rem.shift();
  } else {
    const pk = BROWSE_POSITIONAL_KEY[tool];
    if (rem.length && pk && named[pk] === undefined) named[pk] = rem.join(' ');
  }

  const toClassify = { ...named };
  if (rem.length && !BROWSE_POSITIONAL_KEY[tool] && tool !== 'tabs' && tool !== 'navigate' && tool !== 'dialog' && !BROWSE_TAB_FIRST_TOOLS.has(tool)) {
    toClassify._ = rem;
  }
  const result = classifyBrowse(tool, toClassify, ctx);
  if (result.status === 'BLOCKED') return result;
  const hasBrowserFlag = argv.some((a) => a === '--browser' || a.startsWith('--browser=')) || (args.__jsonObject && args.browser !== undefined);
  const injected = result.forwardArgs?.browser !== undefined && !hasBrowserFlag;
  let forwardArgv = [...argv];
  if (injected) {
    const jIdx = argv.indexOf('--json');
    if (jIdx !== -1 && argv[jIdx + 1] !== undefined) {
      const obj = safeJson(argv[jIdx + 1]) ?? {};
      forwardArgv = [...argv];
      forwardArgv[jIdx + 1] = JSON.stringify({ ...obj, browser: result.forwardArgs.browser });
    } else {
      forwardArgv = [...argv, '--browser', result.forwardArgs.browser];
    }
  }
  return { ...result, tool, forwardArgv };
}

/* ------------------------------------------------------------------ lease store (file backed) */

import { LeaseStore, defaultLockDir, defaultControllerId, LEASE_CODES } from './lease-store.mjs';

export { LeaseStore, defaultLockDir };

/* ------------------------------------------------------------------ guard core */

export function extractIds(result) {
  const text = typeof result === 'string'
    ? result
    : [result?.content?.map?.((c) => c?.text ?? '').join('\n'), JSON.stringify(result?.structuredContent ?? '')].filter(Boolean).join('\n');
  const tabs = new Set();
  const sessions = new Set();
  const visit = (v, keyName) => {
    if (Array.isArray(v)) v.forEach((x) => visit(x, keyName));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) visit(x, k);
    else if (v !== null && v !== undefined && v !== '') {
      if (['tab', 'tabId', 'tab_id'].includes(keyName)) tabs.add(String(v));
      if (['session', 'sessionId', 'session_id'].includes(keyName)) sessions.add(String(v));
    }
  };
  const parsed = safeJson(text) ?? text.split('\n').map(safeJson).find((x) => x && typeof x === 'object');
  if (parsed) visit(parsed);
  for (const m of text.matchAll(/(?:^|\n)\s*tab:\s*([\w-]+)/g)) tabs.add(m[1]);
  return { tabs: [...tabs], sessions: [...sessions] };
}

function isBrowserConnectedInProbe(probe, browserId, controller) {
  const rawText = typeof probe === 'string'
    ? probe
    : probe?.content?.map?.((c) => c?.text ?? '').join('\n') || JSON.stringify(probe?.structuredContent ?? probe ?? '');
  const parsed = safeJson(rawText) ?? (typeof probe?.structuredContent === 'object' ? probe.structuredContent : null);
  if (parsed) {
    if (controller === 'browse') {
      const list = parsed?.extension?.browsers ?? parsed?.browsers;
      if (Array.isArray(list)) {
        const hit = list.find((b) => b?.id === browserId);
        return !!(hit && hit.connected !== false);
      }
    } else if (controller === 'bsk') {
      const list = Array.isArray(parsed) ? parsed : parsed?.browsers;
      if (Array.isArray(list)) {
        const hit = list.find((b) => b?.instance_id === browserId || b?.id === browserId);
        return !!(hit && !hit.unresponsive && !hit.version_skew && hit.connected !== false);
      }
    }
  }
  return rawText.includes(browserId);
}

export class Guard {
  constructor({ controller, binding, store, agent, grants = {}, prefs = SEMANTIC_PREFERENCES, queueMs = 10000 }) {
    this.controller = controller;
    this.binding = binding;
    this.store = store;
    this.agent = agent;
    this.grants = grants;
    this.prefs = prefs;
    this.queueMs = queueMs;
    this.profile = binding.profileKey;
    this.verifiedAt = 0;
    this.seq = 0;
  }

  ctx() { return { binding: this.binding, grants: this.grants, prefs: this.prefs, agent: this.agent }; }

  plan(name, args, { argv } = {}) {
    if (process.env.OPENCODE_BROWSER_ALLOW_FOREGROUND && !FALSEY.has(process.env.OPENCODE_BROWSER_ALLOW_FOREGROUND)) {
      return blocked(CODES.ENV, 'OPENCODE_BROWSER_ALLOW_FOREGROUND is set in this environment; unset it to run non-activating');
    }
    if (this.controller === 'browse') return argv ? classifyBrowseCli(argv, this.ctx()) : classifyBrowse(name, args, this.ctx());
    if (this.controller === 'bsk') return argv ? classifyBskCli(argv, this.ctx()) : classifyBskMcp(name, args, this.ctx());
    return blocked(CODES.UNBOUND, `unknown controller ${this.controller}`);
  }

  nextOp() { return `${this.agent}:${process.pid}:${++this.seq}:${crypto.randomBytes(3).toString('hex')}`; }

  async admit(p) {
    const opId = this.nextOp();
    let createLock = null;
    if (p.op === 'create') {
      const got = await this.store.acquireCreate(this.profile, this.agent, this.queueMs);
      if (!got.ok) return got;
      createLock = got;
      if (p.create?.kind === 'tab' && p.create.idHint) {
        const reserve = this.store.register(this.profile, browseOwnedKey(p.create.idHint), this.agent, { group: p.create.group, reserved: true });
        if (!reserve.ok) { createLock.release(); return reserve; }
      }
      if (p.create?.kind === 'scope') {
        const reserve = this.store.register(this.profile, p.create.key, this.agent, { scope: true, reserved: true });
        if (!reserve.ok) { createLock.release(); return reserve; }
      }
    }
    const adm = p.keys.length ? this.store.admit(this.profile, p.keys, this.agent, opId, { exclusive: !!p.exclusive, readonly: p.op === 'read' }) : { ok: true, keys: [], observed: [], epochs: {} };
    if (!adm.ok) { createLock?.release(); return adm; }
    return { ok: true, opId, keys: adm.keys, observed: adm.observed, epochs: adm.epochs, createLock };
  }

  // Re-check every admitted key under the store mutex immediately before backend dispatch. A human
  // takeover, cancel or reassignment that happened since admit() makes the held epoch stale.
  verified(adm) {
    if (!adm?.ok) return adm?.blocked;
    const map = { [LEASE_CODES.HUMAN]: CODES.HUMAN, [LEASE_CODES.CANCELLING]: CODES.CANCELLING, [LEASE_CODES.NOT_OWNED]: CODES.NOT_OWNED };
    for (const key of adm.keys ?? []) {
      const v = this.store.verify(this.profile, key, adm.epochs?.[key]);
      if (v.ok) continue;
      return blocked(map[v.code] ?? CODES.FENCED_INFLIGHT, `${key}: ownership changed after admission (${v.code}); the action was not sent`, { key });
    }
    return null;
  }

  complete(p, adm, result, { failed = false } = {}) {
    try {
      if (!failed && p.create) {
        const ids = extractIds(result);
        if (p.create.kind === 'tab') {
          const primary = ids.tabs[0] ?? null;
          for (const id of ids.tabs) this.store.register(this.profile, browseOwnedKey(id), this.agent, { group: p.create.group, reserved: false });
          if (p.create.idHint) {
            this.store.register(this.profile, browseOwnedKey(p.create.idHint), this.agent, {
              group: p.create.group,
              reserved: false,
              aliasOf: primary && primary !== String(p.create.idHint) ? browseOwnedKey(primary) : null,
            });
          }
        } else if (p.create.kind === 'scope') {
          this.store.register(this.profile, p.create.key, this.agent, { scope: true, reserved: false });
          for (const id of ids.sessions) this.store.register(this.profile, `session:${id}`, this.agent, { reserved: false });
          for (const id of ids.tabs) this.store.register(this.profile, `tab:${id}`, this.agent, { reserved: false });
        }
      } else if (!failed && p.registerTabs) {
        const ids = extractIds(result);
        for (const id of ids.tabs) this.store.register(this.profile, `tab:${id}`, this.agent, { reserved: false });
      } else if (failed && p.create?.kind === 'scope') {
        const rec = this.store.get(this.profile, p.create.key);
        if (rec && rec.owner === this.agent && rec.reserved && !Object.keys(rec.inflight).length) this.store.remove(this.profile, p.create.key);
      } else if (failed && p.create?.kind === 'tab' && p.create.idHint) {
        this.store.remove(this.profile, browseOwnedKey(p.create.idHint));
      }
      if (!failed && p.op === 'close') {
        for (const key of p.closes ?? []) this.store.remove(this.profile, key);
      }
    } finally {
      this.store.finish(this.profile, adm.keys ?? [], adm.opId);
      adm.createLock?.release();
    }
  }

  async verifyConnected(send) {
    if (Date.now() - this.verifiedAt < 5000) return null;
    const probe = this.controller === 'browse' ? await send('status', {}) : await send('bsk_session', { action: 'browsers' });
    if (!isBrowserConnectedInProbe(probe, this.binding.browserId, this.controller)) {
      return blocked(CODES.UNBOUND, `bound browser "${this.binding.browserId}" is not connected; refusing to substitute another browser`);
    }
    this.verifiedAt = Date.now();
    return null;
  }

  async execute(name, args, send, { argv } = {}) {
    const p = this.plan(name, args, { argv });
    if (p.status === 'BLOCKED') return { blocked: p };
    if (p.verifyConnected) {
      const bad = await this.verifyConnected(send);
      if (bad) return { blocked: bad };
    }
    const adm = await this.admit(p);
    if (!adm.ok) return { blocked: adm.blocked };
    const stale = this.verified(adm);
    if (stale) { this.complete(p, adm, null, { failed: true }); return { blocked: stale }; }
    let result;
    try {
      result = await send(p.tool, p.forwardArgs, p);
    } catch (err) {
      this.complete(p, adm, null, { failed: true });
      throw err;
    }
    this.complete(p, adm, result, { failed: !!result?.isError });
    return { result, plan: p };
  }

  fence(key) { return this.store.fence(this.profile, key, 'agent'); }

  status() { return { agent: this.agent, binding: this.binding, leases: this.store.list(this.profile) }; }

  async cancel({ send, graceMs = 2000, onInflight } = {}) {
    let recs = this.store.beginCancel(this.profile, this.agent);
    if (onInflight) await onInflight(recs);
    const deadline = Date.now() + graceMs;
    for (;;) {
      recs = recs.map((r) => this.store.get(this.profile, r.key)).filter(Boolean);
      if (!recs.some((r) => Object.keys(r.inflight ?? {}).length) || Date.now() >= deadline) break;
      await sleep(10);
    }
    const abandoned = [];
    for (const r of recs) {
      const ids = Object.keys(r.inflight ?? {});
      if (ids.length) { this.store.abandon(this.profile, r.key, ids); abandoned.push(...ids); }
    }
    const closed = [];
    const leftToHuman = [];
    const failed = [];
    const aliases = recs.filter((r) => r.aliasOf);
    const primaries = recs.filter((r) => !r.aliasOf);
    for (const r of primaries) {
      if (r.fence === 'human') { this.store.retire(this.profile, r.key); leftToHuman.push(r.key); continue; }
      if (r.reserved) { this.store.retire(this.profile, r.key); continue; }
      try {
        let ok = true;
        if (send && this.controller === 'browse' && r.key.startsWith('tab:')) {
          const res = await send('tabs', { action: 'close', tab: r.key.slice(4) });
          ok = !res?.isError;
        } else if (send && this.controller === 'bsk' && r.key.startsWith('scope:')) {
          const res = await send('bsk_session', { action: 'stop', scope: r.key.slice(6) });
          ok = !res?.isError;
        }
        if (ok) { this.store.retire(this.profile, r.key); closed.push(r.key); } else failed.push(r.key);
      } catch { failed.push(r.key); }
    }
    for (const a of aliases) {
      if (a.fence === 'human') { this.store.retire(this.profile, a.key); leftToHuman.push(a.key); }
      else if (!failed.includes(a.aliasOf)) this.store.retire(this.profile, a.key);
    }
    return {
      status: failed.length ? 'PARTIAL' : 'CANCELLED',
      closed,
      leftToHuman,
      abandonedInflight: abandoned,
      failed,
      side_effects: closed.length ? 'closed-task-owned-only' : 'none',
    };
  }
}

/* ------------------------------------------------------------------ MCP stdio proxy */

export const GUARD_TOOL = {
  name: 'browser_guard',
  description: 'Browser guard control. status: show this controller\'s leases. fence: mark a tab/scope human-owned (agent calls are blocked until a human releases it out of band). cancel: stop in-flight work and close only task-owned tabs without activating windows.',
  inputSchema: {
    type: 'object',
    properties: { action: { type: 'string', enum: ['status', 'fence', 'cancel'] }, tab: { type: ['string', 'integer'] }, scope: { type: 'string' } },
    required: ['action'],
  },
};

const mcpResult = (obj, isError = false) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }], structuredContent: obj, isError });

export function runProxy({
  controller, bindingResult, store, agent, grants = {}, backendCmd,
  input = process.stdin, output = process.stdout, env = process.env,
  queueMs = 10000, cancelGraceMs = 2000, watchMs = 100, cleanupOnExit = false, log = () => {},
}) {
  const guard = bindingResult.ok ? new Guard({ controller, binding: bindingResult.binding, store, agent, grants, queueMs }) : null;
  const write = (obj) => output.write(`${JSON.stringify(obj)}\n`);
  const pending = new Map();
  const internal = new Map();
  let child = null;
  let backendDead = null;
  let internalSeq = 0;
  let cancelling = false;
  let closed = false;

  const respondBlocked = (id, b) => write({ jsonrpc: '2.0', id, result: mcpResult(b, true) });

  function startBackend() {
    if (child || !guard) return;
    const [cmd, ...cmdArgs] = backendCmd;
    const childEnv = { ...env };
    delete childEnv.OPENCODE_BROWSER_ALLOW_FOREGROUND;
    if (controller === 'bsk') childEnv.BSK_AUTO_START = '0';
    child = spawn(cmd, cmdArgs, { stdio: ['pipe', 'pipe', 'inherit'], env: childEnv, windowsHide: true, shell: false });
    child.on('error', (err) => { backendDead = `spawn failed: ${err.message}`; failAll(); });
    child.on('exit', (code) => { backendDead = `backend exited (${code})`; failAll(); });
    child.stdin.on('error', () => {});
    readline.createInterface({ input: child.stdout }).on('line', onBackendLine);
  }

  function failAll() {
    for (const [k, p] of pending) {
      if (p.kind === 'call') {
        guard.complete(p.plan, p.adm, null, { failed: true });
        respondBlocked(p.clientId, blocked(CODES.BACKEND_EXIT, backendDead ?? 'backend exited; no automatic reconnect', { side_effects: 'unknown' }));
      }
      clearTimeout(p.timer);
      pending.delete(k);
    }
    for (const [id, res] of internal) {
      res(mcpResult(blocked(CODES.BACKEND_EXIT, backendDead ?? 'backend exited', { side_effects: 'unknown' }), true));
      internal.delete(id);
    }
  }

  function toBackend(msg) {
    if (backendDead) return false;
    startBackend();
    if (backendDead || !child) return false;
    child.stdin.write(`${JSON.stringify(msg)}\n`);
    return true;
  }

  function onBackendLine(line) {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && internal.has(msg.id)) {
      internal.get(msg.id)(msg.result ?? { isError: true, content: [{ type: 'text', text: JSON.stringify(msg.error ?? {}) }] });
      internal.delete(msg.id);
      return;
    }
    const key = JSON.stringify(msg.id);
    const p = msg.id !== undefined ? pending.get(key) : undefined;
    if (!p) {
      if (msg.id === undefined || (msg.result === undefined && msg.error === undefined)) write(msg);
      return;
    }
    pending.delete(key);
    clearTimeout(p.timer);
    if (p.kind === 'list') {
      if (msg.result?.tools) msg.result.tools = [...msg.result.tools, GUARD_TOOL];
      write(msg);
      return;
    }
    if (p.kind === 'plain') { write(msg); return; }
    if (p.fencedAnswered) return;
    guard.complete(p.plan, p.adm, msg.result, { failed: !!msg.error || !!msg.result?.isError });
    write(msg);
  }

  function callInternal(name, args) {
    return new Promise((resolve) => {
      const id = `guard-${++internalSeq}`;
      internal.set(id, resolve);
      if (!toBackend({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })) {
        internal.delete(id);
        resolve(mcpResult(blocked(CODES.BACKEND_DOWN, backendDead ?? 'backend unavailable'), true));
      }
    });
  }

  async function runCancel() {
    if (cancelling) return null;
    cancelling = true;
    const out = await guard.cancel({
      send: callInternal,
      graceMs: cancelGraceMs,
      onInflight: async () => {
        for (const p of pending.values()) {
          if (p.kind === 'call' && !p.cancelSent) {
            p.cancelSent = true;
            toBackend({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: p.clientId, reason: 'guard cancel' } });
          }
        }
      },
    });
    for (const [k, p] of [...pending]) {
      if (p.kind === 'call') {
        p.fencedAnswered = true;
        respondBlocked(p.clientId, blocked(CODES.FENCED_INFLIGHT, 'cancelled; the in-flight action was fenced from further mutation', { side_effects: 'unknown' }));
        pending.delete(k);
      }
    }
    cancelling = false;
    return out;
  }

  const watcher = watchMs > 0 && guard ? setInterval(() => {
    try {
      for (const [k, p] of pending) {
        if (p.kind !== 'call' || p.fenceWatch) continue;
        const keys = p.adm.keys ?? [];
        const fenced = keys.some((key) => { const r = store.get(guard.profile, key); return r && (r.fence === 'human' || r.state === 'cancelling'); });
        if (!fenced) continue;
        p.fenceWatch = true;
        toBackend({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: p.clientId, reason: 'human takeover or cancel fence' } });
        p.timer = setTimeout(() => {
          if (!pending.has(k)) return;
          pending.delete(k);
          p.fencedAnswered = true;
          for (const key of keys) store.abandon(guard.profile, key, [p.adm.opId]);
          p.adm.createLock?.release();
          respondBlocked(p.clientId, blocked(CODES.FENCED_INFLIGHT, 'a human takeover or cancel fenced this in-flight action', { side_effects: 'unknown' }));
        }, cancelGraceMs);
      }
      if (!cancelling) {
        const mine = store.list(guard.profile).filter((r) => r.owner === agent && r.state === 'cancelling');
        if (mine.length) runCancel().catch((e) => log(`cancel failed: ${e.message}`));
      }
    } catch (e) { log(`watch error: ${e.message}`); }
  }, watchMs) : null;

  async function handleToolCall(msg) {
    const { name, arguments: args = {} } = msg.params ?? {};
    if (!guard) return respondBlocked(msg.id, bindingResult.blocked);
    if (name === GUARD_TOOL.name) {
      if (args.action === 'status') return write({ jsonrpc: '2.0', id: msg.id, result: mcpResult(guard.status()) });
      if (args.action === 'fence') {
        const key = args.tab !== undefined ? browseOwnedKey(args.tab) : `scope:${args.scope ?? scopeFor(agent, guard.binding.profileKey)}`;
        return write({ jsonrpc: '2.0', id: msg.id, result: mcpResult({ status: 'FENCED', key, ...guard.fence(key) }) });
      }
      if (args.action === 'cancel') return write({ jsonrpc: '2.0', id: msg.id, result: mcpResult(await runCancel()) });
      return respondBlocked(msg.id, blocked(CODES.UNKNOWN_ACTION, `unknown browser_guard action "${args.action}"`));
    }
    const p = guard.plan(name, args);
    if (p.status === 'BLOCKED') return respondBlocked(msg.id, p);
    if (backendDead) return respondBlocked(msg.id, blocked(CODES.BACKEND_DOWN, `${backendDead}; no automatic reconnect or retry`));
    if (p.verifyConnected) {
      const bad = await guard.verifyConnected((n, a) => callInternal(n, a));
      if (bad) return respondBlocked(msg.id, bad);
    }
    const adm = await guard.admit(p);
    if (!adm.ok) return respondBlocked(msg.id, adm.blocked);
    const stale = guard.verified(adm);
    if (stale) { guard.complete(p, adm, null, { failed: true }); return respondBlocked(msg.id, stale); }
    pending.set(JSON.stringify(msg.id), { kind: 'call', plan: p, adm, clientId: msg.id });
    const forward = { ...msg, params: { ...msg.params, arguments: p.forwardArgs } };
    if (!toBackend(forward)) {
      pending.delete(JSON.stringify(msg.id));
      guard.complete(p, adm, null, { failed: true });
      respondBlocked(msg.id, blocked(CODES.BACKEND_DOWN, backendDead ?? 'backend unavailable'));
    }
  }

  function onClientLine(line) {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method === 'tools/call') {
      handleToolCall(msg).catch((e) => respondBlocked(msg.id, blocked(CODES.BACKEND_DOWN, `guard error: ${e.message}`)));
      return;
    }
    if (!guard) {
      if (msg.method === 'initialize') {
        return write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'browser-guard', version: GUARD_VERSION } } });
      }
      if (msg.method === 'tools/list') return write({ jsonrpc: '2.0', id: msg.id, result: { tools: [GUARD_TOOL] } });
      if (msg.method === 'ping') return write({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'notifications/cancelled') {
      const p = pending.get(JSON.stringify(msg.params?.requestId));
      if (p) p.cancelSent = true;
      toBackend(msg);
      return;
    }
    if (msg.id !== undefined && msg.method) {
      pending.set(JSON.stringify(msg.id), { kind: msg.method === 'tools/list' ? 'list' : 'plain', clientId: msg.id });
      if (!toBackend(msg)) {
        pending.delete(JSON.stringify(msg.id));
        write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: backendDead ?? 'backend unavailable' } });
      }
      return;
    }
    toBackend(msg);
  }

  const rl = readline.createInterface({ input });
  rl.on('line', onClientLine);
  const done = new Promise((resolve) => {
    rl.on('close', async () => {
      closed = true;
      try { if (cleanupOnExit && guard) await runCancel(); } catch { /* best effort */ }
      if (watcher) clearInterval(watcher);
      if (child && !child.killed) {
        try { child.stdin.end(); } catch { /* closed */ }
        setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, 500).unref();
      }
      resolve();
    });
  });
  return { done, guard, close: () => rl.close(), cancel: runCancel, get closed() { return closed; } };
}

/* ------------------------------------------------------------------ CLI wrapper */

function runBackendCapture(cmd, argv, env) {
  return new Promise((resolve) => {
    const c = spawn(cmd[0], [...cmd.slice(1), ...argv], { stdio: ['inherit', 'pipe', 'pipe'], env, windowsHide: true, shell: false });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', (e) => resolve({ code: 127, out, err: `${err}${e.message}` }));
    c.on('close', (code) => resolve({ code: code ?? 1, out, err }));
  });
}

export function backendFor(controller, env = process.env, override) {
  if (override) return override;
  const fromEnv = env[`AGENTHUB_BROWSER_BACKEND_${controller.toUpperCase()}`];
  if (fromEnv) { const arr = safeJson(fromEnv); if (Array.isArray(arr) && arr.length) return arr; }
  return controller === 'browse' ? ['browse'] : ['bsk'];
}

export async function runCli(argv, { env = process.env, out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s) } = {}) {
  const opts = parseOptions(argv);
  const sub = opts._[0];
  if (!sub || sub === 'help' || opts.help) { out(HELP); return sub ? 0 : 2; }
  const controller = opts.controller ?? env.AGENTHUB_BROWSER_CONTROLLER;
  const selector = opts.profile ?? env.AGENTHUB_BROWSER_PROFILE;
  const grants = parseGrants(opts.grant, env.AGENTHUB_BROWSER_GRANTS);
  const agent = opts.agent ?? defaultControllerId('browser', { ...env, AGENTHUB_AGENT: env.AGENTHUB_BROWSER_AGENT });
  const store = new LeaseStore(opts['lock-dir'] ?? defaultLockDir(env));
  const loaded = loadRouting({ env, routingPath: opts.routing });
  const resolved = loaded.ok ? resolveBinding({ routing: loaded.routing, controller, selector }) : { ok: false, blocked: blocked(CODES.UNBOUND, loaded.error) };
  const print = (o) => out(`${JSON.stringify(o)}\n`);

  if (sub === 'resolve') {
    if (!resolved.ok) { print(resolved.blocked); return 3; }
    print({ status: 'OK', binding: resolved.binding });
    return 0;
  }
  if (['takeover', 'fence', 'release', 'status'].includes(sub)) {
    let profileKey = resolved.ok ? resolved.binding.profileKey : null;
    if (!profileKey && loaded.ok && selector) {
      const m = matchProfile(loaded.routing, selector);
      if (m.length === 1) profileKey = m[0].key;
    }
    if (!profileKey) profileKey = selector;
    if (!profileKey) { print(blocked(CODES.UNBOUND, 'profile required')); return 3; }
    if (sub === 'status') { print({ status: 'OK', profile: profileKey, leases: store.list(profileKey) }); return 0; }
    const key = opts.key ?? (opts.tab ? `tab:${opts.tab}` : opts.scope ? `scope:${opts.scope}` : opts.session ? `session:${opts.session}` : null);
    if (!key) { print(blocked(CODES.UNKNOWN_ACTION, '--tab, --scope, --session or --key required')); return 3; }
    if (sub === 'release') print({ status: 'OK', ...store.release(profileKey, key, { force: !!opts.force }) });
    else print({ status: 'FENCED', key, ...store.fence(profileKey, key, 'human') });
    return 0;
  }
  if (sub === 'prefs') {
    if (!['browse', 'bsk'].includes(controller)) { print(blocked(CODES.UNBOUND, 'prefs needs --controller')); return 3; }
    const map = mapPreferences();
    if (controller === 'bsk') { print({ status: 'OK', map: map.bsk }); return 0; }
    const cmd = backendFor('browse', env, opts['backend-json'] ? safeJson(opts['backend-json']) : undefined);
    const r = await runBackendCapture(cmd, ['settings', '--json', '{}'], env);
    const parsed = safeJson(r.out.trim());
    const diff = diffSettings(parsed?.settings, map.browse.settings);
    if (opts.apply && diff.length) {
      const set = Object.fromEntries(diff.map((d) => [d.setting, d.expected]));
      const a = await runBackendCapture(cmd, ['settings', '--json', JSON.stringify({ set })], env);
      print({ status: a.code === 0 ? 'APPLIED' : 'FAILED', applied: set, map: map.browse });
      return a.code === 0 ? 0 : 1;
    }
    print({ status: diff.length ? 'DRIFT' : 'OK', diff, map: map.browse });
    return diff.length ? 4 : 0;
  }
  if (!['browse', 'bsk'].includes(controller)) { print(blocked(CODES.UNBOUND, '--controller browse|bsk required')); return 3; }
  if (!resolved.ok) { print(resolved.blocked); return 3; }
  const queueMs = Number(opts['queue-ms'] ?? 10000);
  const cmd = backendFor(controller, env, opts['backend-json'] ? safeJson(opts['backend-json']) : undefined);

  if (sub === 'mcp') {
    const backendCmd = opts['backend-json'] ? cmd : [...cmd, 'mcp'];
    const proxy = runProxy({
      controller,
      bindingResult: resolved,
      store,
      agent,
      grants,
      backendCmd,
      env,
      queueMs,
      cancelGraceMs: Number(opts['cancel-grace-ms'] ?? 2000),
      cleanupOnExit: !!opts['cleanup-on-exit'],
    });
    await proxy.done;
    return 0;
  }
  const guard = new Guard({ controller, binding: resolved.binding, store, agent, grants, queueMs });
  if (sub === 'classify') {
    const args = opts.args ? safeJson(opts.args) : {};
    const p = opts.argv ? guard.plan(undefined, undefined, { argv: safeJson(opts.argv) }) : guard.plan(opts.tool, args);
    print(p.status === 'BLOCKED' ? p : { status: 'ALLOWED', op: p.op, keys: p.keys.map((k) => k.key), forwardArgs: p.forwardArgs, forwardArgv: p.forwardArgv });
    return p.status === 'BLOCKED' ? 3 : 0;
  }
  if (sub === 'cancel') {
    const childEnv = { ...env };
    if (controller === 'bsk') childEnv.BSK_AUTO_START = '0';
    const send = async (name, a) => {
      const args2 = controller === 'browse' ? [name, '--json', JSON.stringify(a)] : ['close', '--scope', a.scope];
      const r = await runBackendCapture(cmd, args2, childEnv);
      return { isError: r.code !== 0, out: r.out };
    };
    print(await guard.cancel({ send, graceMs: Number(opts['cancel-grace-ms'] ?? 2000) }));
    return 0;
  }
  if (sub === 'run') {
    const rest = opts._.slice(1);
    const p = guard.plan(undefined, undefined, { argv: rest });
    if (p.status === 'BLOCKED') { print(p); return 3; }
    if (opts['dry-run']) { print({ status: 'ALLOWED', dryRun: true, op: p.op, forwardArgv: p.forwardArgv, keys: p.keys.map((k) => k.key) }); return 0; }
    const childEnv = { ...env };
    delete childEnv.OPENCODE_BROWSER_ALLOW_FOREGROUND;
    if (controller === 'bsk') childEnv.BSK_AUTO_START = '0';
    const send = async (_n, _a, plan2) => {
      const r = await runBackendCapture(cmd, plan2 ? plan2.forwardArgv : rest, childEnv);
      return { isError: r.code !== 0, code: r.code, out: r.out, err: r.err, text: r.out };
    };
    if (p.verifyConnected) {
      const probe = await runBackendCapture(cmd, controller === 'browse' ? ['status', '--json'] : ['browsers', '--json'], childEnv);
      if (!isBrowserConnectedInProbe(probe.out, resolved.binding.browserId, controller)) {
        print(blocked(CODES.UNBOUND, `bound browser "${resolved.binding.browserId}" is not connected; refusing to substitute another browser`));
        return 3;
      }
      guard.verifiedAt = Date.now();
    }
    const adm = await guard.admit(p);
    if (!adm.ok) { print(adm.blocked); return 3; }
    const stale = guard.verified(adm);
    if (stale) { guard.complete(p, adm, null, { failed: true }); print(stale); return 3; }
    const res = await send(p.tool, p.forwardArgs, p);
    guard.complete(p, adm, res.out, { failed: res.isError });
    if (res.out) out(res.out);
    if (res.err) err(res.err);
    return res.code;
  }
  print(blocked(CODES.UNKNOWN_ACTION, `unknown subcommand "${sub}"`));
  return 2;
}

export function parseGrants(list, envJson) {
  const grants = {};
  const fromEnv = envJson ? safeJson(envJson) : null;
  if (fromEnv && typeof fromEnv === 'object') Object.assign(grants, fromEnv);
  for (const g of asList(list)) {
    const [k, v] = String(g).split('=');
    if (k === 'tabBorrow') grants.tabBorrow = [...asList(grants.tabBorrow), ...(v ? v.split(',') : [])];
    else grants[k] = v === undefined ? true : v;
  }
  return grants;
}

export function parseOptions(argv) {
  const o = { _: [] };
  const list = new Set(['grant']);
  const flags = new Set(['help', 'apply', 'force', 'dry-run', 'cleanup-on-exit']);
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--') { o._.push(...argv.slice(i + 1)); break; }
    if (t.startsWith('--') && o._.length <= 1) {
      const name = t.slice(2);
      if (flags.has(name)) { o[name] = true; continue; }
      const v = argv[++i];
      if (list.has(name)) o[name] = [...(o[name] ?? []), v]; else o[name] = v;
    } else o._.push(t);
  }
  return o;
}

const HELP = `browser-guard ${GUARD_VERSION}
  mcp      --controller browse|bsk --profile <sel> [--routing f] [--agent a] [--grant g] [--lock-dir d] [--cleanup-on-exit]
  run      --controller browse|bsk --profile <sel> [--dry-run] -- <backend args...>
  resolve  --controller c --profile sel        print the explicit binding or BLOCKED
  classify --controller c --profile sel --tool t --args '{...}' | --argv '[...]'
  status   --profile sel                       list leases
  takeover --profile sel --tab id|--scope s    human takeover: fence agent calls
  release  --profile sel --tab id [--force]    human release (never exposed as an agent tool)
  cancel   --controller c --profile sel --agent a
  prefs    --controller browse|bsk [--apply]   check/apply the BIND-04 preference map
Routing comes from --routing, AGENTHUB_BROWSER_ROUTING, or AGENTHUB_OVERLAY (guidance/fleet-browser/routing.json).
Lock dir: --lock-dir or AGENTHUB_LOCK_DIR (default %LOCALAPPDATA%\\AgentHub\\locks\\browser).
Exit: 0 ok, 3 BLOCKED, 2 usage, 4 preference drift.
`;

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  runCli(process.argv.slice(2)).then((code) => process.exit(code), (e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
}
