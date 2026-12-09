// @ts-check
// Human-readable doctor output. JSON output is the report object itself.

import { agentGroups } from './doctor.js';
import { stripControl } from './scrub.js';

const INFO_LIMIT = 8;

/**
 * Config text (server names, paths, messages built from them) is untrusted:
 * strip terminal escapes and control characters from every string in the
 * report before anything is printed.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function cleanDeep(value) {
  if (typeof value === 'string') return /** @type {any} */ (stripControl(value));
  if (Array.isArray(value)) return /** @type {any} */ (value.map(cleanDeep));
  if (value && typeof value === 'object') {
    return /** @type {any} */ (Object.fromEntries(Object.entries(value).map(([key, item]) => [stripControl(key), cleanDeep(item)])));
  }
  return value;
}

/**
 * @param {boolean} enabled
 */
export function palette(enabled) {
  const wrap = (/** @type {string} */ open, /** @type {string} */ close) => (/** @type {string} */ s) =>
    enabled ? `\x1b[${open}m${s}\x1b[${close}m` : s;
  return {
    bold: wrap('1', '22'),
    dim: wrap('2', '22'),
    red: wrap('31', '39'),
    yellow: wrap('33', '39'),
    green: wrap('32', '39'),
    cyan: wrap('36', '39'),
  };
}

/**
 * @param {NodeJS.WriteStream | { isTTY?: boolean }} stream
 * @param {NodeJS.ProcessEnv} env
 * @param {boolean | undefined} flag  --color / --no-color
 */
export function colorEnabled(stream, env, flag) {
  if (flag !== undefined) return flag;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '0') return true;
  return Boolean(stream.isTTY) && env.TERM !== 'dumb';
}

/**
 * @param {Awaited<ReturnType<typeof import('./doctor.js').runDoctor>>} input
 * @param {{ color?: boolean, verbose?: boolean, all?: boolean, command?: string }} [options]
 *   `all` lists the agents that were not found; `command` is the name the user ran (doctor or audit).
 */
export function renderText(input, options = {}) {
  const report = cleanDeep(input);
  const c = palette(Boolean(options.color));
  const tilde = (/** @type {string} */ p) =>
    p && report.home && p.toLowerCase().startsWith(report.home.toLowerCase()) ? (report.scope === 'project' ? '.' : '~') + p.slice(report.home.length) : p;
  const command = options.command ?? 'doctor';
  const lines = [];
  lines.push(...headline(report, c, command));
  lines.push('');

  const network = {
    none: 'no network',
    'probe-remote': 'probed remote MCP servers',
    'native-cli': 'native CLI',
    'native-health': 'native MCP connectivity checks',
    'probe-remote+native-health': 'remote probes and native MCP connectivity checks',
  }[report.network];
  const nativeInventory = report.native?.devin || report.native?.autoclaw || report.native?.zcode || report.nativeHealth?.grok;
  lines.push(`${c.bold(`AgentHub ${command}`)} ${report.version} ${c.dim(`· read-only · ${network}`)}`);
  const registry =
    report.registry.mode === 'agenthub'
      ? `AgentHub registry at ${report.registry.path}`
      : 'none, comparing agents with each other';
  lines.push(c.dim(report.scope === 'project' ? `Project: ${report.home}` : `Home: ${report.home}   Registry: ${registry}`));
  lines.push('');

  const found = report.hosts.filter((h) => h.detected);
  if (found.length === 0) {
    lines.push(`No coding agents found under ${report.home}.`);
  } else {
    const rows = agentGroups(found).map(mergeGroup).map((h) => {
      const issues = report.findings.filter((f) => f.hosts.some((id) => h.ids.includes(id)) && f.severity !== 'info');
      const high = issues.filter((f) => f.severity === 'high').length;
      const warn = issues.length - high;
      const issueText = [high ? c.red(`${high} high`) : '', warn ? c.yellow(`${warn} warn`) : ''].filter(Boolean).join(' · ') || c.green('ok');
      return [h.name, String(h.mcp.servers.length), String(h.skills.items.length), instructionsCell(h), issueText];
    });
    const header = [
      'AGENT',
      nativeInventory ? 'MCP (FILES)' : 'MCP',
      nativeInventory ? 'SKILLS (FILES)' : 'SKILLS',
      'INSTRUCTIONS',
      'ISSUES',
    ];
    const widths = header.map((title, i) => Math.max(title.length, ...rows.map((r) => visible(r[i]).length)));
    widths[0] = Math.min(widths[0], 36);
    const fmt = (/** @type {string[]} */ cells) =>
      cells
        .map((cell, i) => {
          const text = i === 0 && visible(cell).length > widths[0] ? cell.slice(0, widths[0] - 1) + '…' : cell;
          const pad = widths[i] - visible(text).length;
          return i === 1 || i === 2 ? ' '.repeat(Math.max(0, pad)) + text : text + ' '.repeat(Math.max(0, pad));
        })
        .join('  ')
        .trimEnd();
    lines.push(c.bold(fmt(header)));
    for (const row of rows) lines.push(fmt(row));
  }
  if (report.notFound.length) lines.push(c.dim(notFoundLine(report.notFound, Boolean(options.all), '')));
  lines.push('');

  const important = report.findings.filter((f) => f.severity !== 'info');
  const info = report.findings.filter((f) => f.severity === 'info');
  const shownInfo = options.verbose ? info : info.slice(0, INFO_LIMIT);
  for (const finding of [...important, ...shownInfo]) {
    const label =
      finding.severity === 'high' ? c.red('HIGH') : finding.severity === 'warn' ? c.yellow('WARN') : c.cyan('INFO');
    lines.push(`${label}  ${report.home ? finding.message.split(report.home).join(report.scope === 'project' ? '.' : '~') : finding.message}`);
    const where = [`agents: ${displayAgents(report, finding.hosts)}`, finding.path ? tilde(finding.path) : ''].filter(Boolean).join(' · ');
    lines.push(c.dim(`      ${where}`));
    if (finding.fix) lines.push(c.dim(`      fix: ${report.home ? finding.fix.split(report.home).join(report.scope === 'project' ? '.' : '~') : finding.fix}`));
  }
  if (info.length > shownInfo.length) {
    lines.push(c.dim(`      …and ${info.length - shownInfo.length} more info finding(s); run with --verbose to list them.`));
  }
  if (report.probes) {
    for (const probe of report.probes) {
      const outcome =
        probe.outcome === 'open' ? c.yellow('answers without auth') : probe.outcome === 'requires-auth' ? c.green('requires auth') : c.dim(`no answer (${probe.detail ?? probe.status})`);
      lines.push(`PROBE ${probe.server} ${c.dim(probe.url)}: ${outcome}`);
    }
  }
  if (report.native?.devin) {
    const devin = report.native.devin;
    const inventory = devin.status === 'listed'
      ? `${devin.mcp.length} MCP servers (${devin.mcp.filter((server) => server.enabled).length} enabled), ${devin.skills.length} skills`
      : devin.status === 'unavailable' ? 'CLI executable not found' : 'CLI inventory failed';
    lines.push(`NATIVE Devin CLI: ${inventory}.`);
  }
  for (const [label, desktop] of /** @type {const} */ ([
    ['AutoClaw', report.native?.autoclaw],
    ['ZCode', report.native?.zcode],
  ])) {
    if (!desktop) continue;
    const statuses = {
      unavailable: 'Windows bundled runtime not found',
      'no-account': 'no initialized desktop runtime profile found',
      'ambiguous-account': 'multiple desktop runtime profiles found',
      failed: 'bundled runtime inventory failed',
    };
    const inventory = desktop.status === 'listed'
      ? `${desktop.plugins.length} plugins (${desktop.plugins.filter((plugin) => plugin.enabled).length} enabled), ${desktop.skills.length} skills`
      : statuses[desktop.status];
    lines.push(`NATIVE ${label}: ${inventory}.`);
  }
  if (report.nativeHealth?.grok) {
    const grok = report.nativeHealth.grok;
    if (grok.status === 'checked') {
      for (const { name, outcome, tools } of grok.mcp) {
        const count = tools === null ? '' : ` (${tools} tools)`;
        lines.push(`NATIVE Grok MCP ${name}: ${outcome}${count}.`);
      }
      if (!grok.mcp.length) lines.push('NATIVE Grok MCP: no servers reported.');
    } else {
      lines.push(`NATIVE Grok MCP: ${grok.status === 'unavailable' ? 'CLI executable not found' : 'CLI health check failed'}.`);
    }
  }
  if (report.findings.length || report.probes?.length || nativeInventory) lines.push('');

  lines.push(
    nativeInventory
      ? c.dim('Counts come from files. Doctor did not write any files.')
      : c.dim('Nothing was written.'),
  );
  return lines.join('\n') + '\n';

  /** @param {(typeof report.hosts)[number]} h */
  function instructionsCell(h) {
    const files = h.instructions.files;
    if (!files.length) return h.instructions.ownedBy ? c.dim(`via ${h.instructions.ownedBy}`) : c.dim('-');
    const tokens = formatTokens(h.instructions.estimatedTokens);
    if (files.length === 1) return `${baseName(files[0].path)} ~${tokens} tok`;
    return `${files.length} files ~${tokens} tok`;
  }
}

/**
 * Two shareable lines that open the report.
 * @param {Awaited<ReturnType<typeof import('./doctor.js').runDoctor>>} report
 * @param {ReturnType<typeof palette>} c
 * @param {string} command
 */
function headline(report, c, command) {
  const s = report.summary;
  const n = (/** @type {number} */ count, /** @type {string} */ noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  const tokens = s.alwaysOnContext.estimatedTokens;
  const approx = tokens >= 1000 ? Math.round(tokens / 100) * 100 : tokens;
  return [
    `${c.bold(`AgentHub ${command}:`)} ${n(s.agents, 'agent')} · ${n(s.mcpServers, 'MCP server')} · ${n(s.skills, 'skill')} · ${n(s.instructionFiles, 'instruction file')}`,
    `Findings: ${s.high} high · ${s.warn} warn · ${s.info} info      Always-on context: ~${approx.toLocaleString('en-US')} tokens (estimate)`,
  ];
}

/**
 * One row for agents that read the same config file: the agent names joined,
 * and the servers, skills and instruction files counted once.
 * @param {Array<Awaited<ReturnType<typeof import('./doctor.js').runDoctor>>['hosts'][number]>} members
 */
function mergeGroup(members) {
  const [first] = members;
  if (members.length === 1) return { ...first, ids: [first.id] };
  const files = new Map(members.flatMap((m) => m.instructions.files).map((f) => [f.path, f]));
  return {
    ...first,
    ids: members.map((m) => m.id),
    name: members.map((m) => m.name).join(' + '),
    mcp: { ...first.mcp, servers: [...new Map(members.flatMap((m) => m.mcp.servers).map((s) => [s.name, s])).values()] },
    skills: { ...first.skills, items: [...new Map(members.flatMap((m) => m.skills.items).map((i) => [i.name, i])).values()] },
    instructions: {
      ...first.instructions,
      ownedBy: members.map((m) => m.instructions.ownedBy).find(Boolean) ?? null,
      files: [...files.values()],
      estimatedTokens: [...files.values()].reduce((n, f) => n + f.estimatedTokens, 0),
    },
  };
}

/**
 * Agent ids for a finding. Agents that share one config file are written as
 * `cursor + cursor-agent` when the finding covers all of them.
 * @param {Awaited<ReturnType<typeof import('./doctor.js').runDoctor>>} report
 * @param {string[]} ids
 */
function displayAgents(report, ids) {
  const groups = agentGroups(report.hosts.filter((h) => h.detected));
  const shown = [];
  const covered = new Set();
  for (const id of ids) {
    if (covered.has(id)) continue;
    const group = groups.find((g) => g.some((h) => h.id === id));
    if (group && group.length > 1 && group.every((h) => ids.includes(h.id))) {
      for (const h of group) covered.add(h.id);
      shown.push(group.map((h) => h.id).join(' + '));
    } else {
      covered.add(id);
      shown.push(id);
    }
  }
  return shown.join(', ');
}

/**
 * The list of agents that were not found is the reader's business only when
 * asked for; by default it is a count, which does not name anything.
 * @param {string[]} notFound
 * @param {boolean} all
 * @param {string} end
 */
function notFoundLine(notFound, all, end) {
  if (all) return `Not found (${notFound.length}): ${notFound.join(', ')}${end}`;
  return `${notFound.length} other supported agent${notFound.length === 1 ? '' : 's'} not found (use --all to list)${end}`;
}

/** @param {number} n */
function formatTokens(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** @param {string} p */
function baseName(p) {
  return p.split(/[\\/]/).pop() ?? p;
}

/** @param {string} s */
function visible(s) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

const SEVERITY_TITLES = { high: 'High', warn: 'Warnings', info: 'Info' };

/**
 * Markdown report for pasting into an issue, PR or wiki. GitHub-safe: pipes
 * and newlines in cells are escaped, and the home directory is shown as ~.
 * @param {Awaited<ReturnType<typeof import('./doctor.js').runDoctor>>} input
 * @param {{ all?: boolean, command?: string }} [options]
 */
export function renderMarkdown(input, options = {}) {
  const report = cleanDeep(input);
  const s = report.summary;
  const home = report.home;
  const tilde = (/** @type {string} */ text) => (home ? text.split(home).join(report.scope === 'project' ? '.' : '~') : text);
  const plain = (/** @type {string} */ text) =>
    tilde(String(text ?? '')).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').replace(/</g, '&lt;').trim() || '-';
  // Link and image syntax from a config (a server named "[x](https://evil)") must not render.
  const cell = (/** @type {string} */ text) => plain(text).replace(/[[\]!(]/g, '\\$&');
  const code = (/** @type {string} */ text) => (text ? '`' + plain(text).replace(/`/g, "'") + '`' : '-');
  const n = (/** @type {number} */ count, /** @type {string} */ noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  const ctx = s.alwaysOnContext;
  const out = [];
  out.push(`# AgentHub ${options.command ?? 'doctor'} ${report.version}`, '');
  out.push(
    `**${n(s.agents, 'agent')}** · **${n(s.mcpServers, 'MCP server')}** · **${n(s.skills, 'skill')}** · **${n(s.instructionFiles, 'instruction file')}**`,
    '',
    `Findings: **${s.high} high** · **${s.warn} warn** · **${s.info} info**. Always-on context: **~${ctx.estimatedTokens.toLocaleString('en-US')} tokens** (estimate).`,
    '',
    `Read-only run. Registry: ${report.registry.mode === 'agenthub' ? code(report.registry.path ?? '') : 'none (agents compared with each other)'}.`,
    '',
  );

  out.push('## Findings', '');
  if (!report.findings.length) out.push('No findings.', '');
  for (const severity of /** @type {const} */ (['high', 'warn', 'info'])) {
    const group = report.findings.filter((f) => f.severity === severity);
    if (!group.length) continue;
    out.push(`### ${SEVERITY_TITLES[severity]} (${group.length})`, '', '| Code | Agents | Finding | File | Fix |', '| --- | --- | --- | --- | --- |');
    for (const f of group) {
      out.push(`| ${code(f.code)} | ${cell(displayAgents(report, f.hosts))} | ${cell(f.message)} | ${code(f.path ?? '')} | ${cell(f.fix ?? '')} |`);
    }
    out.push('');
  }

  out.push('## Agents', '');
  const found = report.hosts.filter((h) => h.detected);
  if (!found.length) {
    out.push(`No coding agents found under ${code(home)}.`, '');
  } else {
    out.push('| Agent | MCP servers | Skills | Instructions | High | Warn |', '| --- | ---: | ---: | --- | ---: | ---: |');
    for (const h of agentGroups(found).map(mergeGroup)) {
      const issues = report.findings.filter((f) => f.hosts.some((id) => h.ids.includes(id)));
      const files = h.instructions.files;
      const instructions = files.length
        ? `${files.length === 1 ? baseName(files[0].path) : `${files.length} files`} ~${formatTokens(h.instructions.estimatedTokens)} tok`
        : h.instructions.ownedBy ? `via ${h.instructions.ownedBy}` : '-';
      out.push(
        `| ${cell(h.name)} | ${h.mcp.servers.length} | ${h.skills.items.length} | ${cell(instructions)} | ${issues.filter((f) => f.severity === 'high').length} | ${issues.filter((f) => f.severity === 'warn').length} |`,
      );
    }
    out.push('');
  }
  if (report.notFound.length) out.push(notFoundLine(report.notFound, Boolean(options.all), '.'), '');

  out.push(
    '## Context cost',
    '',
    '| Source | Bytes |',
    '| --- | ---: |',
    `| Instruction files | ${ctx.instructionBytes.toLocaleString('en-US')} |`,
    `| Skill name and description | ${ctx.skillDescriptionBytes.toLocaleString('en-US')} |`,
    `| **Estimated tokens** (at ~${ctx.bytesPerToken} bytes per token) | **~${ctx.estimatedTokens.toLocaleString('en-US')}** |`,
    '',
    `Method: ${ctx.method}.`,
    '',
  );
  return out.join('\n');
}
