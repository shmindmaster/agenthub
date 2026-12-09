// @ts-check
// SARIF 2.1.0 output for doctor, for GitHub code scanning and other SARIF
// consumers. One rule per finding code; severity high/warn/info maps to
// error/warning/note. Locations are repository-relative; a path outside the
// scanned root is shown relative to ~ and never as an absolute path, so a
// username or machine layout cannot leak. Recognised secret values are
// redacted before they reach the report.

export const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
/** Used when a finding has no config file (for example a cross-agent drift note). */
export const SARIF_FALLBACK_URI = 'agenthub-doctor';

/** @type {Record<string, string>} */
const RULE_TEXT = {
  MCP_INLINE_SECRET: 'An MCP server config contains a credential written in plain text.',
  MCP_PLAINTEXT_REMOTE: 'An MCP server talks to a remote host over plain http://.',
  MCP_REMOTE_NO_CREDENTIALS: 'A remote MCP server has no credentials in its config.',
  MCP_REMOTE_UNAUTHENTICATED: 'A remote MCP server answered an anonymous initialize request.',
  MCP_COMMAND_NOT_FOUND: 'An MCP server command is not on PATH, so the server will not start.',
  MCP_UNPINNED_PACKAGE: 'An MCP server runs an npm or PyPI package without a pinned version.',
  MCP_CONFIG_UNREADABLE: 'An MCP config file cannot be parsed, so the agent ignores it.',
  MCP_NATIVE_ENTRY_IGNORED: "An MCP entry uses a shape the agent's own schema rejects.",
  SKILL_FRONTMATTER: 'A skill has no usable name or description in its frontmatter.',
  SKILL_NAME_MISMATCH: 'A skill directory name differs from the name in its frontmatter.',
  SKILL_SHADOWED: 'A skill exists in several places with different contents.',
  INSTRUCTIONS_LARGE: 'An instruction file is large and costs context in every session.',
  DRIFT_SERVER_DIFFERS: 'The same MCP server is configured differently across agents.',
  DRIFT_SERVER_PARTIAL: 'An MCP server is set up in some agents but not others.',
  DRIFT_INSTRUCTIONS: 'Instruction files differ between agents.',
  REGISTRY_MISSING: 'An MCP server in the AgentHub registry is missing from an agent.',
  REGISTRY_UNKNOWN: 'An MCP server is configured that the AgentHub registry does not know.',
  REGISTRY_UNMANAGED_INSTRUCTIONS: 'An instruction file is not managed by AgentHub sync.',
};
/** @type {Record<string, string>} */
const LEVEL = { high: 'error', warn: 'warning', info: 'note' };
/** GitHub shows these as the alert severity for rules tagged "security". */
/** @type {Record<string, string>} */
const SECURITY_SEVERITY = { MCP_INLINE_SECRET: '8.5', MCP_PLAINTEXT_REMOTE: '7.0', MCP_REMOTE_UNAUTHENTICATED: '5.5' };

/**
 * @param {Awaited<ReturnType<typeof import('./doctor.js').runDoctor>>} report
 * @param {{ root?: string }} [options]  Repository root that locations are relative to. Defaults to the scanned project, else none.
 */
export function renderSarif(report, options = {}) {
  const windows = report.platform === 'windows';
  const norm = (/** @type {string} */ p) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const key = (/** @type {string} */ p) => (windows ? p.toLowerCase() : p);
  const root = norm(report.scope === 'project' ? report.home : options.root ?? '');
  const home = norm(report.home ?? '');
  /** @param {string} path @param {string} prefix */
  const under = (path, prefix) => prefix.length > 0 && key(path).startsWith(key(prefix) + '/');

  /** Repository-relative URI, `~/` relative for the home directory, never absolute. @param {string | undefined} path */
  const uriFor = (path) => {
    if (!path) return SARIF_FALLBACK_URI;
    const p = norm(path);
    if (under(p, root)) return p.slice(root.length + 1);
    if (under(p, home)) return '~/' + p.slice(home.length + 1);
    return 'external/' + (p.split('/').pop() || 'file');
  };
  /** Rewrites absolute paths inside prose. @param {string | undefined} text */
  const clean = (text) => {
    let out = (text ?? '').replace(/\\/g, '/');
    const swap = (/** @type {string} */ prefix, /** @type {string} */ withSlash, /** @type {string} */ bare) => {
      if (!prefix) return;
      const pattern = new RegExp(escapeRegExp(prefix) + '(?=/|$)(/)?', windows ? 'gi' : 'g');
      out = out.replace(pattern, (_m, slash) => (slash ? withSlash : bare));
    };
    // A longer prefix first, so a project inside the home directory keeps its relative form.
    for (const [prefix, withSlash, bare] of /** @type {Array<[string, string, string]>} */ ([[root, '', '.'], [home, '~/', '~']]).sort((a, b) => b[0].length - a[0].length)) swap(prefix, withSlash, bare);
    return out;
  };

  /** @type {string[]} */
  const codes = [];
  for (const f of report.findings) if (!codes.includes(f.code)) codes.push(f.code);
  const rules = codes.map((code) => {
    const first = report.findings.find((f) => f.code === code);
    const text = RULE_TEXT[code] ?? code;
    /** @type {Record<string, unknown>} */
    const properties = { tags: ['agenthub-doctor', ...(SECURITY_SEVERITY[code] ? ['security'] : [])] };
    if (SECURITY_SEVERITY[code]) properties['security-severity'] = SECURITY_SEVERITY[code];
    return {
      id: code,
      name: code,
      shortDescription: { text },
      fullDescription: { text },
      helpUri: 'https://github.com/shmindmaster/agenthub#readme',
      defaultConfiguration: { level: LEVEL[first?.severity ?? 'info'] },
      properties,
    };
  });

  const results = report.findings.map((f) => {
    const uri = uriFor(f.path);
    // The finding's own file, if it lies outside the root and home, is shown by its fallback URI.
    const own = (/** @type {string | undefined} */ text) => {
      const out = clean(text);
      return f.path ? out.split(norm(f.path)).join(uri) : out;
    };
    const message = own(f.message);
    const fix = own(f.fix);
    const subject = own(f.subject);
    return {
      ruleId: f.code,
      ruleIndex: codes.indexOf(f.code),
      level: LEVEL[f.severity] ?? 'note',
      message: { text: fix ? `${message} Fix: ${fix}` : message },
      locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 1 } } }],
      partialFingerprints: { 'agenthubFinding/v1': fingerprint([f.code, subject, uri]) },
      properties: { agents: f.hosts, subject, ...(fix ? { fix } : {}) },
    };
  });

  return JSON.stringify(
    {
      $schema: SARIF_SCHEMA,
      version: '2.1.0',
      runs: [
        {
          tool: {
            driver: {
              name: 'agenthub doctor',
              version: report.version,
              informationUri: 'https://github.com/shmindmaster/agenthub',
              rules,
            },
          },
          invocations: [{ executionSuccessful: true }],
          results,
        },
      ],
    },
    null,
    2,
  ) + '\n';
}

/** @param {string} s */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Small stable hash (FNV-1a) so alerts keep their identity between runs. @param {string[]} parts */
function fingerprint(parts) {
  let h = 0x811c9dc5;
  for (const ch of parts.join('\u0000')) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
