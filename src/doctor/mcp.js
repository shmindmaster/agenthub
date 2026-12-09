// @ts-check
// Reads each host's MCP server map into one shape and flags risky entries.
// Nothing here starts a server or contacts the network. Every string that
// comes from a config passes through ./scrub.js before it is stored, so a
// McpServer never holds a secret value.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { parseJsonc, parseToml } from './parsers.js';
import {
  checkUrl, isReference, isSensitiveName, isStrongName, literalSecretKind, MAX_SCAN, REDACTED,
  scrubArgs, scrubCommand, scrubNamed, tokenKind, urlCredential,
} from './scrub.js';

export { isReference, isSensitiveName, tokenKind, urlCredential };

/**
 * @typedef {object} McpServer
 * @property {string} name
 * @property {'stdio' | 'http' | 'sse' | 'unknown'} transport
 * @property {string | null} command   Scrubbed: credentials in a command line are masked.
 * @property {string[]} args           Scrubbed: credentials are masked.
 * @property {string | null} url       Redacted when it carries a credential.
 * @property {Record<string, string>} env      Values redacted unless they are references.
 * @property {Record<string, string>} headers  Values redacted unless they are references.
 * @property {boolean} enabled
 * @property {boolean} authConfigured  Headers, bearer env var or OAuth settings are present.
 * @property {string} fingerprint      Stable summary of the scrubbed definition, used to compare hosts. Not printed in findings.
 * @property {SecretHit[]} secrets
 * @property {string} [source]         Config file the entry was read from.
 */

/** @typedef {import('./scrub.js').SecretHit} SecretHit */

/**
 * @typedef {object} McpReadResult
 * @property {string} path
 * @property {boolean} exists
 * @property {string | null} error
 * @property {McpServer[]} servers
 * @property {McpServer[]} ignoredEntries
 */

/**
 * @param {import('./hosts.js').McpSource} source
 * @returns {McpReadResult}
 */
export function readMcpSource(source) {
  /** @type {McpReadResult} */
  const result = { path: source.path, exists: false, error: null, servers: [], ignoredEntries: [] };
  let text;
  try {
    if (!statSync(source.path).isFile()) return result;
    text = readFileSync(source.path, 'utf8');
  } catch {
    return result;
  }
  result.exists = true;
  let doc;
  try {
    doc = source.format === 'toml' ? parseToml(text) : text.trim() === '' ? {} : parseJsonc(text);
  } catch (error) {
    result.error = parseFailure(source, error);
    return result;
  }
  const map = objectOrEmpty(doc)[source.key] ??
    source.key.split('.').reduce((value, key) => objectOrEmpty(value)[key], doc);
  if (!map || typeof map !== 'object' || Array.isArray(map)) return result;
  const nested = source.dialect === 'opencode' ? map.servers : null;
  const isNestedMap = nested && typeof nested === 'object' && !Array.isArray(nested)
    && typeof nested.type !== 'string' && typeof nested.transport !== 'string'
    && typeof nested.url !== 'string' && typeof nested.enabled !== 'boolean'
    && typeof nested.command !== 'string' && !Array.isArray(nested.command);
  const entries = Object.entries(map).filter(([name]) => name !== 'servers' || !isNestedMap);
  if (isNestedMap) entries.push(...Object.entries(nested));
  for (const [name, raw] of new Map(entries)) {
    const config = source.dialect === 'zcode' ? readZCodeConnection(raw) : raw;
    if (source.dialect === 'zcode' && !config) {
      const ignored = normalizeServer(name, objectOrEmpty(raw), source.dialect);
      result.ignoredEntries.push({ ...ignored, enabled: false, source: source.path });
      continue;
    }
    if (!config || typeof config !== 'object' || Array.isArray(config)) continue;
    result.servers.push({ ...normalizeServer(name, config, source.dialect), source: source.path });
  }
  result.servers.sort((a, b) => a.name.localeCompare(b.name));
  return result;
}

/**
 * Parser errors can quote the config text around the mistake (V8 does), and
 * that text may be a secret. The report gets the file and the position only.
 * @param {import('./hosts.js').McpSource} source
 * @param {unknown} error
 */
function parseFailure(source, error) {
  const { line, column } = /** @type {{ line?: unknown, column?: unknown }} */ (error ?? {});
  const where = typeof line === 'number' ? ` at line ${line}:${typeof column === 'number' ? column : 1}` : '';
  return `could not parse ${source.format.toUpperCase()} in ${source.path}${where}`;
}

const zcodeCommonFields = ['type', 'enabled', 'alwaysLoad', 'isolation', 'protocolVersion', 'timeoutMs'];
const zcodeStdioFields = new Set([...zcodeCommonFields, 'command', 'args', 'cwd', 'env']);
const zcodeRemoteFields = new Set([...zcodeCommonFields, 'url', 'headers', 'oauth']);

/**
 * Normalize the compatibility aliases from the native ZCode parser. Reject
 * foreign fields and invalid transport shapes that the runtime ignores.
 * @param {unknown} value
 */
function readZCodeConnection(value) {
  const {
    enable, environment, http_headers, timeout: _timeout,
    startup_timeout_sec: _startupTimeout, ...config
  } = objectOrEmpty(value);
  if (enable === false) config.enabled = false;
  if (config.type === 'remote') config.type = 'http';
  if (typeof config.type !== 'string') {
    if (typeof config.command === 'string' && config.command.trim()) config.type = 'stdio';
    else if (typeof config.url === 'string' && config.url.trim()) config.type = 'http';
  }
  if (config.env === undefined && environment !== undefined) config.env = environment;
  if (config.type === 'stdio') {
    if (typeof config.command === 'string' && config.command.length &&
        Object.keys(config).every((key) => zcodeStdioFields.has(key))) return config;
  }
  if (config.type === 'http' || config.type === 'sse') {
    if (config.headers === undefined && http_headers !== undefined) config.headers = http_headers;
    if (typeof config.url === 'string' && config.url.length &&
        Object.keys(config).every((key) => zcodeRemoteFields.has(key))) return config;
  }
  return null;
}

/**
 * @param {string} name
 * @param {Record<string, any>} raw
 * @param {import('./hosts.js').McpSource['dialect']} dialect
 * @returns {McpServer}
 */
export function normalizeServer(name, raw, dialect) {
  /** @type {SecretHit[]} */
  const secrets = [];
  // Cline's CLI nests connection fields. Activation and OAuth stay on the server entry.
  const nativeTransport = objectOrEmpty(raw.transport);
  const connection = dialect === 'cline' && typeof nativeTransport.type === 'string' ? nativeTransport : raw;
  /** @type {string | null} */
  let command = null;
  /** @type {string[]} */
  let args = [];
  let url = null;
  /** @type {Record<string, unknown>} */
  let envRaw = {};
  /** @type {Record<string, unknown>} */
  let headersRaw = {};
  let enabled = true;
  let authConfigured = false;

  if (dialect === 'opencode') {
    if (Array.isArray(raw.command)) {
      command = raw.command.length ? String(raw.command[0]) : null;
      args = raw.command.slice(1).map(String);
    } else if (typeof raw.command === 'string') {
      command = raw.command;
    }
    url = typeof raw.url === 'string' ? raw.url : null;
    envRaw = objectOrEmpty(raw.environment);
    headersRaw = objectOrEmpty(raw.headers);
    enabled = raw.enabled !== false;
    authConfigured = raw.oauth !== undefined && raw.oauth !== false;
  } else {
    command = typeof connection.command === 'string' ? connection.command : null;
    args = Array.isArray(connection.args) ? connection.args.map(String) : [];
    url = firstString(connection.url, connection.httpUrl, connection.serverUrl, connection.uri);
    envRaw = objectOrEmpty(connection.env);
    headersRaw = { ...objectOrEmpty(connection.headers), ...objectOrEmpty(connection.http_headers), ...objectOrEmpty(connection.requestInit?.headers) };
    enabled = raw.disabled !== true && raw.enabled !== false;
    if (dialect === 'codex') {
      if (typeof raw.bearer_token_env_var === 'string' || raw.env_http_headers) authConfigured = true;
    }
    if (raw.oauth || raw.auth || raw.authProviderType || raw.headersHelper) authConfigured = true;
  }

  const type = (firstString(connection.type, connection.transport, dialect === 'cline' ? connection.transportType : null) ?? '').toLowerCase();
  /** @type {McpServer['transport']} */
  let transport = 'unknown';
  if (command) transport = 'stdio';
  else if (url) {
    const isSse = type === 'sse' || (dialect === 'cline' ? type === '' : /\/sse\/?$/.test(url.slice(0, MAX_SCAN)));
    transport = isSse ? 'sse' : 'http';
  }
  if (type === 'stdio' || type === 'local') transport = command ? 'stdio' : transport;

  const env = redactMap(envRaw, 'env', secrets);
  const headers = redactMap(headersRaw, 'headers', secrets);
  if (Object.keys(headersRaw).some((k) => /^(authorization|x-api-key|api-key|x-auth-token|cookie)$/i.test(k))) {
    authConfigured = true;
  }
  if (command) {
    const scrubbed = scrubCommand(command);
    command = scrubbed.command;
    secrets.push(...scrubbed.hits);
  }
  const scrubbedArgs = scrubArgs(args);
  args = scrubbedArgs.args;
  secrets.push(...scrubbedArgs.hits);
  if (url) {
    const checked = checkUrl(url);
    for (const hit of checked.hits) secrets.push(hit);
    if (checked.hits.length) authConfigured = true;
    url = checked.redacted;
  }
  for (const [key, value] of Object.entries(objectOrEmpty(raw.oauth))) {
    const kind = typeof value === 'string' && isStrongName(key) && !isReference(value) ? literalSecretKind(key, value) : null;
    if (kind) secrets.push({ where: `oauth.${key}`, kind });
  }

  const fingerprint =
    transport === 'stdio'
      ? `stdio:${commandBase(command)} ${args.join(' ')}`.trim()
      : `${transport}:${(url ?? '').replace(/[?#][\s\S]*$/, '').replace(/\/+$/, '')}`;

  return { name, transport, command, args, url, env, headers, enabled, authConfigured, fingerprint, secrets };
}

/** @param {unknown} v @returns {Record<string, unknown>} */
function objectOrEmpty(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : {};
}

/** @param {...unknown} values */
function firstString(...values) {
  for (const v of values) if (typeof v === 'string' && v) return v;
  return null;
}

/**
 * The program of a command: its first token, without directories. A config
 * sometimes puts a whole command line in `command`; the rest is arguments.
 * @param {string | null} command
 */
export function commandProgram(command) {
  if (!command) return '';
  const head = command.slice(0, 512);
  // "C:\Program Files\nodejs\node.exe" has spaces but is one program.
  const spaced = /^[A-Za-z]:[\\/].*?\.(?:exe|cmd|bat|com)(?=\s|$)/i.exec(head);
  const first = spaced ? spaced[0] : (head.trim().split(/\s+/)[0] ?? head);
  return first.split(/[\\/]/).pop() ?? first;
}

/** @param {string | null} command */
function commandBase(command) {
  return commandProgram(command).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();
}

/**
 * A value under a name (env var or header): a recognised credential, or any
 * value under a sensitive name, is replaced by [redacted].
 * @param {Record<string, unknown>} map
 * @param {string} label
 * @param {SecretHit[]} secrets
 * @returns {Record<string, string>}
 */
function redactMap(map, label, secrets) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [key, rawValue] of Object.entries(map)) {
    const value = rawValue == null ? '' : String(rawValue);
    const scrubbed = scrubNamed(key, value);
    if (scrubbed.kind) {
      secrets.push({ where: `${label}.${key}`, kind: scrubbed.kind });
      out[key] = REDACTED;
    } else {
      out[key] = scrubbed.text;
    }
  }
  return out;
}

/** @param {string | null} url */
export function isLoopback(url) {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\./.test(host) || host === '0.0.0.0';
  } catch {
    return false;
  }
}

/**
 * Looks a command up on PATH without running it.
 * @param {string} command
 * @param {NodeJS.ProcessEnv} env
 * @param {string} platform
 */
export function commandExists(command, env, platform) {
  if (isAbsolute(command) || /[\\/]/.test(command)) return existsSync(command);
  const pathValue = env.PATH ?? env.Path ?? '';
  const sep = platform === 'windows' ? ';' : delimiter;
  const exts =
    platform === 'windows'
      ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase())]
      : [''];
  for (const dir of pathValue.split(sep)) {
    if (!dir) continue;
    for (const ext of exts) {
      try {
        if (statSync(join(dir, command + ext)).isFile()) return true;
      } catch {
        // not here
      }
    }
  }
  return false;
}

/**
 * The package a runner (npx, uvx, pnpm dlx ...) fetches, pinned or not, or
 * null when the server does not start through a package runner.
 * @param {McpServer} server
 */
export function runnerPackage(server) {
  const base = commandBase(server.command);
  let rest = server.args;
  if (base === 'pnpm' || base === 'yarn') {
    if (rest[0] !== 'dlx') return null;
    rest = rest.slice(1);
  } else if (base === 'uv') {
    if (rest[0] !== 'tool' || rest[1] !== 'run') return null;
    rest = rest.slice(2);
  } else if (!['npx', 'bunx', 'uvx', 'pipx'].includes(base)) {
    return null;
  }
  if (base === 'pipx') {
    if (rest[0] !== 'run') return null;
    rest = rest.slice(1);
  }
  const flagsWithValue = new Set(['-p', '--package', '--from', '--python', '--with', '--registry', '--cache']);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (flagsWithValue.has(arg)) {
      const pkg = rest[i + 1] ?? '';
      if (arg === '-p' || arg === '--package' || arg === '--from') return pkg;
      i++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return arg;
  }
  return null;
}

/**
 * Package runners that fetch whatever is newest at every start. Returns the
 * unpinned spec, or null when the package has an exact version.
 * @param {McpServer} server
 */
export function unpinnedPackage(server) {
  const spec = runnerPackage(server);
  return spec && !isPinned(spec) ? spec : null;
}

/** @param {string} spec */
function isPinned(spec) {
  if (/^(?:\.|\/|[A-Za-z]:|file:|git\+|https?:)/.test(spec)) return true;
  const py = /==\s*\d/.test(spec);
  if (py) return true;
  const at = spec.lastIndexOf('@');
  if (at <= 0) return false;
  const version = spec.slice(at + 1);
  return /^\d+\.\d+\.\d+/.test(version);
}
