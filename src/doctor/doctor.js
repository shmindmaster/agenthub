// @ts-check
// `agenthub doctor`: a read-only inventory of the coding agents on this
// machine. The default reads only config files. The caller can opt into
// native inventory commands and anonymous remote probes.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildHostCatalog, buildProjectCatalog, createPathContext, packageRoot } from './hosts.js';
import { commandExists, commandProgram, isLoopback, readMcpSource, runnerPackage, unpinnedPackage } from './mcp.js';
import { scrubString } from './scrub.js';
import { listRuleFiles, listSkills, readInstructionFile } from './files.js';
import { checkGrokMcp, inspectAutoClaw, inspectDevin, inspectZCode } from './native.js';

export const REPORT_SCHEMA_VERSION = 1;
const LARGE_INSTRUCTIONS_TOKENS = 8000;
/** @type {Record<string, string>} */
const MCP_CONFIG_OWNERS = { 'cursor-agent': 'cursor', 'opencode-desktop': 'opencode' };

/** @typedef {'high' | 'warn' | 'info'} Severity */

/**
 * @typedef {object} Finding
 * @property {Severity} severity
 * @property {string} code
 * @property {string[]} hosts
 * @property {string} subject
 * @property {string} message
 * @property {string} [fix]
 * @property {string} [path]
 */

/**
 * @typedef {object} DoctorOptions
 * @property {string} [home]             Inspect this directory as the home (fixtures, rehearsals).
 * @property {string} [platform]
 * @property {NodeJS.ProcessEnv} [env]
 * @property {string | false} [registry] AgentHub checkout to compare against; false for host-vs-host only.
 * @property {string} [cwd]
 * @property {string} [project]          Audit only the project-level agent configs in this directory; the home directory is not read.
 * @property {string[]} [hosts]          Limit the report to these host ids.
 * @property {boolean} [includeMissing]  Also list hosts that were not found.
 * @property {boolean} [probeRemote]     Send one unauthenticated MCP initialize to each remote server.
 * @property {boolean} [nativeHealth]    Run supported native MCP connectivity checks.
 * @property {boolean} [native]          Run supported native inventory commands for the current user.
 * @property {number} [probeTimeoutMs]
 * @property {number} [nativeHealthTimeoutMs]
 * @property {typeof fetch} [fetchImpl]
 * @property {string} [agentsPath]
 */

/**
 * @param {DoctorOptions} [options]
 */
export async function runDoctor(options = {}) {
  if (options.native && options.home) throw new Error('--native requires the current user profile. Remove --home.');
  if (options.nativeHealth && options.home) throw new Error('--native-health requires the current user profile. Remove --home.');
  if (options.project && (options.home || options.native || options.nativeHealth)) {
    throw new Error('--project audits one directory only. Remove --home, --native and --native-health.');
  }
  if (options.project && !isDirectory(resolve(options.project))) throw new Error(`--project ${options.project}: not a directory`);
  const env = options.env ?? process.env;
  const ctx = createPathContext({
    platform: options.platform,
    home: options.project ? resolve(options.project) : options.home ? resolve(options.home) : undefined,
    env,
    homeOverridden: Boolean(options.home || options.project),
  });
  const catalog = options.project ? buildProjectCatalog(ctx) : buildHostCatalog(ctx, { agentsPath: options.agentsPath });
  const registry = options.project ? null : loadRegistry(options);
  const wanted = options.hosts?.length ? new Set(options.hosts) : null;

  /** @type {Finding[]} */
  const findings = [];
  const hosts = [];
  // An installed CLI belongs to the machine, not to an alternate --home, so
  // PATH only counts towards detection when inspecting the real home.
  const detectOnPath = !options.home && !options.project;
  for (const host of catalog) {
    if (wanted && !wanted.has(host.id)) continue;
    hosts.push(inspectHost(host, ctx, env, findings, detectOnPath));
  }
  const detected = hosts.filter((h) => h.detected);
  markSharedConfigs(detected);

  compareHosts(detected, findings, { instructions: !options.project });
  if (registry) compareWithRegistry(detected, registry, findings);
  const probes = options.probeRemote ? await probeRemoteServers(detected, findings, options) : null;
  /** @type {{ devin?: Awaited<ReturnType<typeof inspectDevin>>, autoclaw?: Awaited<ReturnType<typeof inspectAutoClaw>>, zcode?: Awaited<ReturnType<typeof inspectZCode>> } | undefined} */
  const native = options.native ? {} : undefined;
  if (native && (!wanted || wanted.has('devin'))) native.devin = await inspectDevin(ctx, env);
  if (native && (!wanted || wanted.has('autoclaw'))) native.autoclaw = await inspectAutoClaw(ctx, env);
  if (native && (!wanted || wanted.has('zcode'))) native.zcode = await inspectZCode(ctx, env);

  const nativeHealth = options.nativeHealth && (!wanted || wanted.has('grok'))
    ? { grok: await checkGrokMcp(ctx, env, options.nativeHealthTimeoutMs) }
    : undefined;

  mergeDuplicateFindings(findings);
  const order = { high: 0, warn: 1, info: 2 };
  findings.sort((a, b) => order[a.severity] - order[b.severity] || a.code.localeCompare(b.code) || a.subject.localeCompare(b.subject));

  const alwaysOn = measureAlwaysOn(detected);
  const servers = new Set(detected.flatMap((h) => h.mcp.servers.map((s) => `${s.source}::${s.name}`)));
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    tool: 'agenthub doctor',
    version: packageVersion(),
    readOnly: true,
    network: options.probeRemote
      ? (nativeHealth ? 'probe-remote+native-health' : 'probe-remote')
      : nativeHealth ? 'native-health' : native && Object.keys(native).length ? 'native-cli' : 'none',
    platform: ctx.platform,
    scope: options.project ? 'project' : 'home',
    home: ctx.home,
    registry: registry ? { mode: 'agenthub', path: registry.root } : { mode: 'host-vs-host', path: null },
    hosts: options.includeMissing ? hosts : detected,
    notFound: hosts.filter((h) => !h.detected).map((h) => h.id),
    findings,
    probes,
    ...(native ? { native } : {}),
    ...(nativeHealth ? { nativeHealth } : {}),
    summary: {
      hostsChecked: hosts.length,
      hostsFound: detected.length,
      mcpServers: servers.size,
      skills: new Set(detected.flatMap((h) => h.skills.items.map((s) => s.name))).size,
      high: findings.filter((f) => f.severity === 'high').length,
      warn: findings.filter((f) => f.severity === 'warn').length,
      info: findings.filter((f) => f.severity === 'info').length,
      agents: agentGroups(detected).length,
      instructionFiles: alwaysOn.instructionFiles,
      alwaysOnContext: alwaysOn.context,
    },
  };
}

/** Prefixes "a" or "an" by the first letter's sound ("an Anthropic key", "a password").
 * @param {string} phrase */
export function withArticle(phrase) {
  return `${/^[aeiox]/i.test(phrase) ? 'an' : 'a'} ${phrase}`;
}

export const BYTES_PER_TOKEN = 4;

/**
 * Always-on context a user pays for in every session, from files only:
 * instruction files in full plus each skill's frontmatter name and description
 * (hosts load descriptions up front, not skill bodies). MCP tool schemas are
 * not measured because doctor never starts servers. Shared files count once.
 * @param {HostReport[]} detected
 */
function measureAlwaysOn(detected) {
  /** @type {Map<string, number>} */
  const instructions = new Map();
  /** @type {Map<string, number>} */
  const skills = new Map();
  for (const host of detected) {
    for (const file of host.instructions.files) instructions.set(file.path, file.bytes);
    for (const skill of host.skills.items) skills.set(skill.dir, skill.descriptionBytes);
  }
  const sum = (/** @type {Map<string, number>} */ m) => [...m.values()].reduce((n, b) => n + b, 0);
  const instructionBytes = sum(instructions);
  const skillDescriptionBytes = sum(skills);
  return {
    instructionFiles: instructions.size,
    context: {
      instructionBytes,
      skillDescriptionBytes,
      bytesPerToken: BYTES_PER_TOKEN,
      estimatedTokens: Math.round((instructionBytes + skillDescriptionBytes) / BYTES_PER_TOKEN),
      estimate: true,
      method: 'instruction file bytes + skill name/description bytes, at ~4 bytes per token; MCP tool schemas not measured',
    },
  };
}

/**
 * Hosts that read the same file (a shared skills library, Cursor and its CLI)
 * produce the same finding once each; report it once with every host listed.
 * @param {Finding[]} findings
 */
function mergeDuplicateFindings(findings) {
  /** @type {Map<string, Finding>} */
  const seen = new Map();
  const merged = [];
  for (const finding of findings) {
    const key = [finding.code, finding.subject, finding.path ?? '', finding.message].join('\u0000');
    const first = seen.get(key);
    if (first) {
      for (const id of finding.hosts) if (!first.hosts.includes(id)) first.hosts.push(id);
      continue;
    }
    seen.set(key, finding);
    merged.push(finding);
  }
  findings.splice(0, findings.length, ...merged);
}

/** @typedef {ReturnType<typeof inspectHost>} HostReport */

/**
 * @param {import('./hosts.js').HostDescriptor} host
 * @param {import('./hosts.js').PathContext} ctx
 * @param {NodeJS.ProcessEnv} env
 * @param {Finding[]} findings
 * @param {boolean} detectOnPath
 */
function inspectHost(host, ctx, env, findings, detectOnPath) {
  const markerHits = host.markers.filter((p) => existsSync(p));
  const onPath = detectOnPath ? host.executables.filter((name) => commandExists(name, env, ctx.platform)) : [];
  const detected = markerHits.length > 0 || onPath.length > 0;

  const sources = host.mcp.map((source) => readMcpSource(source));
  /** @type {import('./mcp.js').McpServer[]} */
  const servers = [];
  for (const source of sources) {
    if (source.error && detected) {
      findings.push({
        severity: 'warn',
        code: 'MCP_CONFIG_UNREADABLE',
        hosts: [host.id],
        subject: source.path,
        message: `This MCP config cannot be read: ${source.error}`,
        fix: `Open ${source.path} in an editor and fix the syntax error (check for a trailing comma, an unquoted key or a missing bracket), then re-run \`agenthub doctor\`. The host ignores or rejects the whole file until it parses.`,
        path: source.path,
      });
    }
    if (detected && source.ignoredEntries.length) {
      findings.push({
        severity: 'warn',
        code: 'MCP_NATIVE_ENTRY_IGNORED',
        hosts: [host.id],
        subject: source.path,
        message: `The native MCP schema rejects these entries: ${source.ignoredEntries.map(({ name }) => name).join(', ')}.`,
        fix: `In ${source.path}, edit or remove the entries ${source.ignoredEntries.map(({ name }) => `'${name}'`).join(', ')} so each uses a transport (command, or url with type http or sse) and authentication that ${host.name} supports, or re-add them through ${host.name}'s own MCP settings.`,
        path: source.path,
      });
      for (const ignored of source.ignoredEntries) checkServer(host, ignored, ctx, env, findings);
    }
    for (const server of source.servers) {
      if (!servers.some((s) => s.name === server.name)) servers.push(server);
    }
  }

  const skillDirs = [...host.skillsDirs, ...(host.sharedSkillsDir ? [host.sharedSkillsDir] : [])];
  const listed = skillDirs.map((dir) => ({ dir, ...listSkills(dir) }));
  /** @type {Map<string, import('./files.js').SkillEntry[]>} */
  const byName = new Map();
  for (const entry of listed) {
    for (const skill of entry.skills) {
      const list = byName.get(skill.name) ?? [];
      list.push(skill);
      byName.set(skill.name, list);
    }
  }
  const items = [...byName.values()].map((copies) => copies[0]);

  const instructionFiles = [];
  if (host.instructions) instructionFiles.push(readInstructionFile(host.instructions));
  for (const dir of host.rulesDirs) instructionFiles.push(...listRuleFiles(dir));
  const presentInstructions = instructionFiles.filter((f) => f.exists);

  if (detected) {
    for (const server of servers) checkServer(host, server, ctx, env, findings);
    for (const [name, copies] of byName) {
      const first = copies[0];
      if (!first.hasDescription || (first.declaredName === null)) {
        findings.push({
          severity: 'warn',
          code: 'SKILL_FRONTMATTER',
          hosts: [host.id],
          subject: name,
          message: `Skill '${name}' has no ${first.declaredName === null ? 'name' : 'description'} in its SKILL.md frontmatter, so agents may not list or trigger it.`,
          fix: `Edit ${join(first.dir, 'SKILL.md')} and put this block on the first lines: '---', 'name: ${name}', 'description: <one sentence saying when to use it>', '---'.`,
          path: join(first.dir, 'SKILL.md'),
        });
      } else if (first.declaredName !== name) {
        findings.push({
          severity: 'info',
          code: 'SKILL_NAME_MISMATCH',
          hosts: [host.id],
          subject: name,
          message: `Skill folder '${name}' declares name '${first.declaredName}'.`,
          fix: `Edit ${join(first.dir, 'SKILL.md')} and set 'name: ${name}' in the frontmatter, or rename the folder ${first.dir} to '${first.declaredName}'.`,
          path: join(first.dir, 'SKILL.md'),
        });
      }
      const distinct = new Set(copies.map((c) => c.hash));
      if (copies.length > 1 && distinct.size > 1) {
        findings.push({
          severity: 'warn',
          code: 'SKILL_SHADOWED',
          hosts: [host.id],
          subject: name,
          message: `Two different copies of skill '${name}' are visible (${copies.map((c) => c.source).join(' and ')}); one shadows the other.`,
          fix: `Delete one copy, or copy the one you want over the other so they match. Copies are in: ${copies.map((c) => c.dir).join(' and ')}.`,
        });
      }
    }
    for (const file of presentInstructions) {
      if (file.estimatedTokens >= LARGE_INSTRUCTIONS_TOKENS) {
        findings.push({
          severity: 'info',
          code: 'INSTRUCTIONS_LARGE',
          hosts: [host.id],
          subject: file.path,
          message: `About ${file.estimatedTokens.toLocaleString('en-US')} tokens of global instructions load into every session.`,
          fix: `Edit ${file.path}: move rarely needed detail into skills or docs the agent loads on demand, and keep only rules that apply to every session.`,
          path: file.path,
        });
      }
    }
  }

  return {
    id: host.id,
    name: host.name,
    status: host.status,
    detected,
    detectedBy: [...markerHits, ...onPath.map((n) => `${n} on PATH`)],
    sharesConfigWith: /** @type {string[]} */ ([]),
    mcp: {
      sources: sources.map((s) => ({ path: s.path, exists: s.exists, error: s.error, servers: s.servers.length })),
      servers,
    },
    skills: {
      dirs: listed.map((l) => ({ path: l.dir, exists: l.exists, count: l.skills.length })),
      items: items.map((s) => ({ name: s.name, source: s.source, dir: s.dir, descriptionBytes: s.descriptionBytes, valid: s.declaredName !== null && s.hasDescription })),
    },
    instructions: {
      ownedBy: host.instructionsOwnedBy,
      files: presentInstructions.map((file) => ({
        ...file,
        ownership: {
          owner: host.instructionsOwnedBy,
          evidence: host.instructionsOwnedBy ? 'registry' : file.managed ? 'managed-marker' : 'unknown',
        },
      })),
      expected: instructionFiles.filter((f) => !f.exists).map((f) => f.path),
      estimatedTokens: presentInstructions.reduce((n, f) => n + f.estimatedTokens, 0),
    },
  };
}

/**
 * @param {import('./hosts.js').HostDescriptor} host
 * @param {import('./mcp.js').McpServer} server
 * @param {import('./hosts.js').PathContext} ctx
 * @param {NodeJS.ProcessEnv} env
 * @param {Finding[]} findings
 */
function checkServer(host, server, ctx, env, findings) {
  const subject = server.name;
  /** @param {Severity} severity @param {string} code @param {string} message @param {string} fix */
  const add = (severity, code, message, fix) => {
    const existing = findings.find((f) => f.code === code && f.subject === subject && f.path === server.source && f.message === message);
    if (existing) {
      if (!existing.hosts.includes(host.id)) existing.hosts.push(host.id);
      return;
    }
    findings.push({ severity, code, hosts: [host.id], subject, message, fix, path: server.source });
  };
  for (const hit of server.secrets) {
    add(
      'high',
      'MCP_INLINE_SECRET',
      `MCP server '${subject}' has ${withArticle(hit.kind)} written into ${hit.where}. Anything that reads, backs up or syncs this file can copy it.`,
      secretFix(host, server, hit),
    );
  }
  if (!server.enabled) return;
  if (server.transport === 'http' || server.transport === 'sse') {
    const remote = server.url && !isLoopback(server.url);
    if (remote && /^http:\/\//i.test(server.url ?? '')) {
      add(
        'high',
        'MCP_PLAINTEXT_REMOTE',
        `MCP server '${subject}' talks to a remote host over plain http://, so requests and any credentials travel unencrypted.`,
        `In ${server.source}, change the url of '${subject}' from http:// to https:// (the server must offer TLS; if it does not, run it on loopback or put it behind a TLS proxy).`,
      );
    } else if (remote && !server.authConfigured) {
      add(
        'info',
        'MCP_REMOTE_NO_CREDENTIALS',
        `MCP server '${subject}' is remote and has no credentials in its config. Either the agent completes OAuth for it, or it accepts anonymous requests.`,
        `Run \`agenthub doctor --probe-remote --host ${host.id}\` to see whether '${subject}' answers without authentication. If it should be private, add its token as an environment variable reference under headers or env in ${server.source}.`,
      );
    }
  }
  if (server.transport === 'stdio' && server.command) {
    const command = expandHome(server.command, ctx.home);
    if (!/\$\{|%\w+%|\{env:/.test(command) && !commandExists(command, env, ctx.platform)) {
      add(
        'warn',
        'MCP_COMMAND_NOT_FOUND',
        `MCP server '${subject}' will not start: '${server.command}' is not on PATH${/[\\/]/.test(server.command) ? ' or does not exist' : ''}.`,
        `Install '${server.command}' (check with \`${ctx.platform === 'windows' ? 'where' : 'which'} ${commandName(server.command)}\`), or set the command of '${subject}' in ${server.source} to its full path.`,
      );
    }
    const spec = unpinnedPackage(server);
    if (spec) {
      add(
        'info',
        'MCP_UNPINNED_PACKAGE',
        `MCP server '${subject}' runs '${spec}' through ${commandName(server.command)} without a version, so every start can fetch and run a different release.`,
        `In ${server.source}, change the args of '${subject}' to pin an exact version, for example ${spec.replace(/@latest$/, '')}@<version>.`,
      );
    }
  }
}

/** @param {string} command @param {string} home */
function expandHome(command, home) {
  return command.replace(/^~(?=[\\/]|$)/, home);
}

/** @param {string | null} command */
function commandName(command) {
  return commandProgram(command);
}

/**
 * Agents that read the same MCP config file (Cursor and its CLI, OpenCode and
 * its desktop app) are one configuration. Groups keep catalog order.
 * @template {{ id: string, sharesConfigWith?: string[] }} T
 * @param {T[]} hosts
 * @returns {T[][]}
 */
export function agentGroups(hosts) {
  const seen = new Set();
  /** @type {T[][]} */
  const groups = [];
  for (const host of hosts) {
    if (seen.has(host.id)) continue;
    const members = [host, ...hosts.filter((other) => other !== host && !seen.has(other.id) && host.sharesConfigWith?.includes(other.id))];
    for (const member of members) seen.add(member.id);
    groups.push(members);
  }
  return groups;
}

/** @param {Array<{ id: string }>} group */
function groupLabel(group) {
  return group.length > 1 ? `${group[0].id} (shares its config with ${group.slice(1).map((h) => h.id).join(', ')})` : group[0].id;
}

/**
 * Sets sharesConfigWith on detected hosts whose existing MCP config files are
 * exactly the same set.
 * @param {HostReport[]} detected
 */
function markSharedConfigs(detected) {
  /** @type {Map<string, HostReport[]>} */
  const byConfig = new Map();
  for (const host of detected) {
    const key = host.mcp.sources.filter((s) => s.exists).map((s) => s.path).sort().join('|');
    if (key) byConfig.set(key, [...(byConfig.get(key) ?? []), host]);
  }
  for (const sharers of byConfig.values()) {
    for (const host of sharers) host.sharesConfigWith = sharers.filter((other) => other !== host).map((other) => other.id);
  }
}

/**
 * Host-vs-host comparison: the same server name configured differently, and
 * hosts that share a skill library but have drifted copies.
 * @param {HostReport[]} hosts
 * @param {Finding[]} findings
 * @param {{ instructions: boolean }} [scope]  Project scope skips the global-instruction comparison.
 */
function compareHosts(hosts, findings, scope = { instructions: true }) {
  /** @type {Map<string, Map<string, string[]>>} */
  const byServer = new Map();
  /** @type {Map<string, string>} */
  const labels = new Map();
  /** @type {Map<string, string>} */
  const pathOf = new Map();
  for (const host of hosts) {
    const sourceKey = host.mcp.sources.filter((s) => s.exists).map((s) => s.path).join('|');
    for (const server of host.mcp.servers) {
      const key = server.name.toLowerCase();
      /** @type {Map<string, string[]>} */
      const fingerprints = byServer.get(key) ?? new Map();
      // The fingerprint only decides whether two definitions are the same. What
      // a finding prints is driftLabel: the runner and package, never arguments.
      const fp = bridgeFingerprint(server);
      labels.set(`${key}\u0000${fp}`, driftLabel(server));
      const list = fingerprints.get(fp) ?? [];
      if (!list.some((/** @type {string} */ id) => pathOf.get(id) === sourceKey && sourceKey)) list.push(host.id);
      pathOf.set(host.id, sourceKey);
      fingerprints.set(fp, list);
      byServer.set(key, fingerprints);
    }
  }
  for (const [name, fingerprints] of byServer) {
    if (fingerprints.size < 2) continue;
    const entries = [...fingerprints.entries()].map(([fp, ids]) => ({ ids, label: labels.get(`${name}\u0000${fp}`) ?? '' }));
    const groups = entries.map(({ ids, label }) => {
      const same = entries.filter((other) => other.label === label).length > 1;
      return `${ids.join(', ')} -> ${label}${same ? (label.includes('://') ? ' (URL differs)' : ' (arguments differ)') : ''}`;
    });
    findings.push({
      severity: 'info',
      code: 'DRIFT_SERVER_DIFFERS',
      hosts: [...fingerprints.values()].flat(),
      subject: name,
      message: `MCP server '${name}' is configured differently across agents: ${groups.join('; ')}.`,
      fix: `Review the owner, scope, account, endpoint and intended behavior for each '${name}' definition. Preserve intentional host-specific settings; do not align them by name alone. Sources: ${driftPaths(hosts.filter((h) => h.mcp.servers.some((sv) => sv.name.toLowerCase() === name)), name)}.`,
    });
  }

  const mcpGroups = agentGroups(hosts.filter((h) => h.mcp.sources.some((s) => s.exists)));
  if (mcpGroups.length > 1) {
    for (const name of byServer.keys()) {
      const missingGroups = mcpGroups.filter((g) => !g.some((h) => h.mcp.servers.some((s) => s.name.toLowerCase() === name)));
      if (!missingGroups.length) continue;
      const labels = missingGroups.map(groupLabel).join(', ');
      findings.push({
        severity: 'info',
        code: 'DRIFT_SERVER_PARTIAL',
        hosts: missingGroups.flat().map((h) => h.id),
        subject: name,
        message: `MCP server '${name}' is set up in ${mcpGroups.length - missingGroups.length} of ${mcpGroups.length} agents; missing from ${labels}.`,
        fix: `If ${labels} should have it, add a '${name}' entry to: ${driftPaths(missingGroups.flat(), name, true)}. Otherwise leave it host-local.`,
      });
    }
  }

  const withInstructions = hosts.filter((h) => h.instructions.files.some((f) => f.bodyHash));
  /** @type {Map<string, Set<string>>} */
  const versions = new Map();
  const seenPaths = new Map();
  for (const host of withInstructions) {
    const main = host.instructions.files[0];
    if (!main?.bodyHash || seenPaths.has(main.path)) continue;
    seenPaths.set(main.path, main.ownership);
    const set = versions.get(main.bodyHash) ?? new Set();
    set.add(host.id);
    versions.set(main.bodyHash, set);
  }
  if (scope.instructions && versions.size > 1) {
    findings.push({
      severity: 'info',
      code: 'DRIFT_INSTRUCTIONS',
      hosts: [...versions.values()].flatMap((s) => [...s]),
      subject: 'instruction files',
      message: `Instruction files have ${versions.size} different bodies across ${seenPaths.size} paths. Ownership evidence: ${[...seenPaths].map(([path, ownership]) => `${path} (${ownership?.owner ?? 'unknown owner'}; ${ownership?.evidence === 'managed-marker' ? 'AgentHub marker present' : ownership?.evidence === 'unknown' ? 'unknown provenance' : ownership?.evidence ?? 'unknown provenance'})`).join('; ')}. Different host instructions can be intentional.`,
      fix: `Confirm the owner and intended scope of each file before changing anything. Leave intentional host-specific instructions as they are; do not make global files match by default.`,
    });
  }
}

/**
 * `npx mcp-remote <url>` is a stdio bridge to a remote server. Treat it as
 * the URL so a bridged host and a native-HTTP host compare equal.
 * @param {import('./mcp.js').McpServer} server
 */
function bridgeFingerprint(server) {
  if (server.transport === 'stdio') {
    const idx = server.args.findIndex((a) => /^mcp-remote(@|$)/.test(a));
    const url = idx >= 0 ? server.args.slice(idx + 1).find((a) => /^https?:\/\//.test(a)) : undefined;
    if (url) return `http:${url.replace(/[?#][\s\S]*$/, '').replace(/\/+$/, '')}`;
  }
  return server.fingerprint.replace(/^sse:/, 'http:');
}

/**
 * What a drift finding prints for one definition: "npx some-mcp@1.2.0" for a
 * package runner, the program for anything else, the origin for a remote
 * server. Never the arguments, which can hold credentials.
 * @param {import('./mcp.js').McpServer} server
 */
function driftLabel(server) {
  const remote = server.transport === 'stdio'
    ? bridgeFingerprint(server).startsWith('http:') ? bridgeFingerprint(server).slice(5) : null
    : server.url;
  if (remote !== null) {
    try {
      return new URL(remote).origin;
    } catch {
      return 'http (unparsed url)';
    }
  }
  const runner = commandProgram(server.command).replace(/\.(exe|cmd|bat)$/i, '');
  const spec = runnerPackage(server);
  return [runner || server.transport, spec ? spec.slice(0, 120) : ''].filter(Boolean).join(' ');
}

/**
 * @param {DoctorOptions} options
 */
function loadRegistry(options) {
  if (options.registry === false) return null;
  const candidates = options.registry ? [resolve(options.registry)] : [resolve(options.cwd ?? process.cwd())];
  for (const root of candidates) {
    const mcpsPath = join(root, 'registry', 'mcps.json');
    const agentsPath = join(root, 'registry', 'agents.json');
    const isCheckout = existsSync(join(root, 'scripts', 'AgentHub.ps1'));
    if (!existsSync(mcpsPath) || !existsSync(agentsPath)) {
      if (options.registry) throw new Error(`--registry ${options.registry}: no registry/mcps.json and registry/agents.json there`);
      continue;
    }
    if (!options.registry && !isCheckout) continue;
    const mcps = JSON.parse(readFileSync(mcpsPath, 'utf8'));
    const agents = JSON.parse(readFileSync(agentsPath, 'utf8'));
    const managed = (agents.activeAgents ?? []).filter((/** @type {any} */ a) => a.status !== 'inventory-only');
    return { root, mcps, activeHosts: new Set(managed.map((/** @type {any} */ a) => a.id)) };
  }
  return null;
}

/**
 * Server-name comparison with the servers AgentHub's default sync scope
 * deploys to each host. `agenthub sync` (PowerShell) remains the full audit:
 * it also accounts for gateways, overlays and per-host overrides.
 * @param {HostReport[]} hosts
 * @param {{ root: string, mcps: any, activeHosts: Set<string> }} registry
 * @param {Finding[]} findings
 */
function compareWithRegistry(hosts, registry, findings) {
  /** @type {Record<string, string>} */
  const aliases = registry.mcps.migrationAliases ?? {};
  const resolveAlias = (/** @type {string} */ id) => (aliases[id] ?? id).toLowerCase();
  const servers = Array.isArray(registry.mcps.mcpServers) ? registry.mcps.mcpServers : [];
  const known = new Set(servers.map((/** @type {any} */ s) => resolveAlias(String(s.id))));
  const pluginOnlyHosts = registry.mcps.activationPolicy?.pluginOnly?.hosts ?? {};
  for (const host of hosts) {
    if (!registry.activeHosts.has(host.id) || !host.mcp.sources.length) continue;
    const have = new Set(host.mcp.servers.map((s) => resolveAlias(s.name)));
    const owner = MCP_CONFIG_OWNERS[host.id] ?? host.id;
    const direct = Object.hasOwn(pluginOnlyHosts, owner)
      ? new Set(Object.keys(pluginOnlyHosts[owner] ?? {}).map(resolveAlias))
      : null;
    const expected = servers.filter((/** @type {any} */ s) => {
      if ((s.scope ?? 'global-default') !== 'global-default') return false;
      if (s.activationMode === 'on-demand-local') return false;
      if (Array.isArray(s.hosts) && s.hosts.length && !s.hosts.includes(owner)) return false;
      if (s.pluginOwnersByHost && s.pluginOwnersByHost[owner]) return false;
      if (direct && !direct.has(resolveAlias(String(s.id)))) return false;
      return true;
    });
    /** @type {string[]} */
    const expectedIds = expected.map((/** @type {any} */ s) => resolveAlias(String(s.id)));
    const missing = expectedIds.filter((id) => !have.has(id));
    if (missing.length) {
      findings.push({
        severity: 'info',
        code: 'REGISTRY_MISSING',
        hosts: [host.id],
        subject: host.id,
        message: `The optional AgentHub registry lists ${missing.length} MCP server(s) not found in ${host.name}'s config: ${missing.join(', ')}.`,
        fix: `Only add ${missing.join(', ')} if intended for this host and account. Use the host's supported native configuration or installation path; otherwise leave the difference in place.`,
      });
    }
    const extra = [...have].filter((id) => !known.has(id) && !direct?.has(id));
    if (extra.length) {
      findings.push({
        severity: 'info',
        code: 'REGISTRY_UNKNOWN',
        hosts: [host.id],
        subject: host.id,
        message: `${host.name} has MCP server(s) the registry does not know: ${extra.join(', ')}.`,
        fix: `If ${extra.join(', ')} should be shared, add an entry per server to ${join(registry.root, 'registry', 'mcps.json')}. Otherwise leave them host-local.`,
      });
    }
    for (const file of host.instructions.files.slice(0, 1)) {
      if (!file.managed) {
        findings.push({
          severity: 'info',
          code: 'REGISTRY_UNMANAGED_INSTRUCTIONS',
          hosts: [host.id],
          subject: file.path,
          message: `${host.name}'s instruction file has no AgentHub ownership marker. Its owner is unknown to AgentHub, so it is not treated as managed state.`,
          fix: `Nothing is broken. Confirm the file's owner before changing it; leave unmarked state in place unless its owner explicitly requests a scoped migration.`,
          path: file.path,
        });
      }
    }
  }
}

/**
 * Sends one MCP initialize request, with no credentials, to each remote
 * server that has none configured. Only runs when asked.
 * @param {HostReport[]} hosts
 * @param {Finding[]} findings
 * @param {DoctorOptions} options
 */
async function probeRemoteServers(hosts, findings, options) {
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  /** @type {Map<string, string[]>} */
  const targets = new Map();
  /** @type {Map<string, Set<string>>} */
  const sources = new Map();
  for (const host of hosts) {
    for (const server of host.mcp.servers) {
      if (!server.enabled || server.authConfigured || !server.url || isLoopback(server.url)) continue;
      if (server.transport !== 'http' && server.transport !== 'sse') continue;
      if (!/^https?:\/\//i.test(server.url)) continue;
      const key = `${server.name}\u0000${server.url}`;
      targets.set(key, [...(targets.get(key) ?? []), host.id]);
      if (server.source) sources.set(key, (sources.get(key) ?? new Set()).add(server.source));
    }
  }
  const results = [];
  for (const [key, hostIds] of targets) {
    const [name, url] = key.split('\u0000');
    const result = await probeOne(url, doFetch, options.probeTimeoutMs ?? 5000);
    // Reports show where a server lives, not its query string or fragment.
    const shown = url.replace(/[?#][\s\S]*$/, '');
    results.push({ server: name, url: shown, hosts: hostIds, ...result });
    if (result.outcome === 'open') {
      findings.push({
        severity: 'warn',
        code: 'MCP_REMOTE_UNAUTHENTICATED',
        hosts: hostIds,
        subject: name,
        message: `MCP server '${name}' (${shown}) answered an initialize request with no credentials (HTTP ${result.status}). Tool calls can still require sign-in.`,
        fix: `If '${name}' should require sign-in, edit its entry in ${[...(sources.get(key) ?? [])].join(', ') || `the MCP config of ${hostIds.join(', ')}`} to add its token as an environment variable reference under headers, then confirm tool calls ask for sign-in in the host. If it is meant to be public, no change is needed.`,
        ...(sources.get(key)?.size === 1 ? { path: [...(sources.get(key) ?? [])][0] } : {}),
      });
    }
    const index = findings.findIndex((f) => f.code === 'MCP_REMOTE_NO_CREDENTIALS' && f.subject === name);
    if (index >= 0 && result.outcome === 'requires-auth') findings.splice(index, 1);
  }
  return results;
}

/**
 * @param {string} url
 * @param {typeof fetch} doFetch
 * @param {number} timeoutMs
 * @returns {Promise<{ outcome: 'open' | 'requires-auth' | 'error', status: number | null, detail?: string }>}
 */
export async function probeOne(url, doFetch, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await doFetch(url, {
      method: 'POST',
      signal: controller.signal,
      redirect: 'manual',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agenthub-doctor', version: packageVersion() } },
      }),
    });
    try {
      if (response.status === 401 || response.status === 403) return { outcome: 'requires-auth', status: response.status };
      if (response.ok) {
        if (await hasMcpInitializeResult(response)) return { outcome: 'open', status: response.status };
        return { outcome: 'error', status: response.status, detail: 'HTTP response did not contain an MCP initialize result' };
      }
      return { outcome: 'error', status: response.status };
    } finally {
      void response.body?.cancel().catch(() => {});
    }
  } catch (error) {
    const detail = scrubString(error instanceof Error ? error.message : String(error)).text;
    return { outcome: 'error', status: null, detail: detail.slice(0, 200) };
  } finally {
    clearTimeout(timer);
  }
}

/** @param {Response} response */
async function hasMcpInitializeResult(response) {
  const reader = response.body?.getReader();
  if (!reader) return false;
  const isSse = /^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '');
  const decoder = new TextDecoder();
  let buffer = '';
  let received = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return !isSse && isMcpInitializeResult(buffer + decoder.decode());
      received += value.byteLength;
      if (received > 64 * 1024) return false;
      buffer += decoder.decode(value, { stream: true });
      if (!isSse) continue;
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop() ?? '';
      for (const event of events) {
        const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).trimStart()).join('\n');
        if (isMcpInitializeResult(data)) return true;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** @param {string} text */
function isMcpInitializeResult(text) {
  try {
    const response = JSON.parse(text);
    return response?.jsonrpc === '2.0' && response.id === 1 &&
      typeof response.result?.protocolVersion === 'string' &&
      typeof response.result?.serverInfo?.name === 'string' &&
      response.result.capabilities !== null && typeof response.result.capabilities === 'object';
  } catch {
    return false;
  }
}

let cachedVersion = '';
export function packageVersion() {
  if (cachedVersion) return cachedVersion;
  try {
    cachedVersion = String(JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version ?? '0.0.0');
  } catch {
    cachedVersion = '0.0.0';
  }
  return cachedVersion;
}

/** @param {string} p */
export function isDirectory(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Suggested environment variable name for a secret found in an MCP config.
 * The server name is prefixed unless the key already carries it.
 * @param {string} server
 * @param {string} where
 * @param {string} [kind]
 */
export function envNameFor(server, where, kind = '') {
  const norm = (/** @type {string} */ text) => text.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const key = norm(
    (/^[A-Za-z0-9_.-]+\.([A-Za-z0-9_-]+)$/.exec(where)?.[1] ??
    /^url [?#]([^=]+)=$/.exec(where)?.[1] ??
    (where === 'url' || /URL/.test(kind) ? 'URL' : 'TOKEN')).replace(/([a-z0-9])([A-Z])/g, '$1_$2'),
  );
  const name = norm(server);
  if (!name || key === name || `_${key}_`.includes(`_${name}_`)) return key;
  return `${name}_${key}`;
}

/**
 * How each host writes a reference to an environment variable in its MCP
 * config. Hosts not listed are told to use their own syntax.
 * @type {Record<string, (name: string) => string>}
 */
const REFERENCE_SYNTAX = {
  claude: (name) => '${' + name + '}',
  cursor: (name) => '${env:' + name + '}',
  'cursor-agent': (name) => '${env:' + name + '}',
  vscode: (name) => '${env:' + name + '}',
  opencode: (name) => '{env:' + name + '}',
  'opencode-desktop': (name) => '{env:' + name + '}',
};

/**
 * @param {import('./hosts.js').HostDescriptor} host
 * @param {import('./mcp.js').McpServer} server
 * @param {import('./mcp.js').SecretHit} hit
 */
function secretFix(host, server, hit) {
  const name = envNameFor(server.name, hit.where, hit.kind);
  const written = REFERENCE_SYNTAX[host.id]?.(name);
  const syntax = written ? `using ${host.name}'s variable syntax, ${written}` : `using ${host.name}'s variable syntax`;
  const inArgs = hit.where.startsWith('args[');
  return (
    `In ${server.source}, replace the value at ${hit.where} for '${server.name}' with a reference to an environment variable (for example ${name}, set in your shell profile or OS keychain, ${syntax}), then rotate the exposed value at its provider.` +
    (inArgs && !written ? ` If ${host.name} does not expand variables in args, pass the value through the server's own environment instead.` : '')
  );
}

/**
 * Config files that define (or should define) a server, for drift fixes.
 * @param {HostReport[]} hosts
 * @param {string} name
 * @param {boolean} [any]  list every existing config of these hosts, not only those defining it
 */
function driftPaths(hosts, name, any = false) {
  const paths = new Set();
  for (const h of hosts) {
    const src = h.mcp.sources.filter((x) => x.exists);
    const defining = src.filter((x) => !any && h.mcp.servers.some((sv) => sv.name.toLowerCase() === name && sv.source === x.path));
    for (const x of (defining.length ? defining : src.slice(0, 1))) paths.add(x.path);
  }
  return [...paths].join(', ') || 'each agent\'s MCP config';
}
