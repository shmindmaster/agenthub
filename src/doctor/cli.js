// @ts-check
// `agenthub doctor` argument parsing and entry point. Pure Node: no
// PowerShell, no dependencies, no writes.

import { runDoctor } from './doctor.js';
import { colorEnabled, renderMarkdown, renderText } from './render.js';
import { renderSarif } from './sarif.js';

export const DOCTOR_HELP = `agenthub doctor (alias: agenthub audit) - see what every coding agent on this machine actually loads

Usage:
  agenthub doctor [options]
  agenthub audit [options]       same command, same options and exit codes

Reads each agent's MCP servers, skills and global instruction files, compares
them, and flags risky MCP configs. By default, it only reads files.
Always-on context is an estimate: instruction file bytes plus skill name and
description bytes, at ~4 bytes per token (MCP tool schemas are not measured).

Options:
  --format <name>     Output format: text (default), markdown, json (same as --json),
                      sarif (SARIF 2.1.0 for GitHub code scanning)
  --json              Print the full report as JSON
  --host <id>         Only check these agents (repeatable or comma-separated)
  --all               List the agents that were not found (default: a count only)
  --home <dir>        Inspect <dir> as the home directory (fixtures, other users)
  --project <dir>     Audit only the project-level agent configs in <dir> (.mcp.json,
                      .cursor/mcp.json, .vscode/mcp.json, .codex/config.toml, CLAUDE.md,
                      AGENTS.md, .claude/, .cursor/rules, Copilot instructions) and
                      never read the home directory. For CI. Cannot be combined with
                      --home, --native or --native-health.
  --registry <dir>    Compare with the AgentHub registry in <dir>
  --no-registry       Compare agents with each other even inside an AgentHub checkout
  --native            Read inventory from the installed Devin CLI or Windows
                      AutoClaw runtime. Cannot be combined with --home.
  --native-health     Check MCP connectivity through the installed Grok CLI. May
                      connect to remote services or start configured MCP processes.
                      Cannot be combined with --home.
  --native-timeout <ms>  Overall native health timeout (default 120000)
  --probe-remote      Send one unauthenticated MCP initialize to each remote server
                      that has no credentials configured, to see if it answers
  --timeout <ms>      Probe timeout per server (default 5000)
  --strict            Exit 1 when any high-severity finding is reported
  --verbose           List every info finding
  --color, --no-color Force colour on or off (NO_COLOR and FORCE_COLOR work too)
  -h, --help          Show this help

Every finding prints a concrete fix: the file to open and the edit or command.
The sarif format reports one rule per finding code with repository-relative
locations, and the fix in each message. The markdown format is a GitHub-safe report with findings grouped by severity,
a per-agent table and the context-cost estimate. Doctor redacts the secrets it
recognises (by name or by format) in env values, headers, URLs, arguments and
command lines before printing anything. Recognition is heuristic: read a report
before you post it publicly.

Exit codes: 0 report printed; 1 --strict and high findings; 2 usage or runtime error.
`;

/**
 * @param {string[]} argv
 */
export function parseDoctorArgs(argv) {
  /** @type {{ format: 'text' | 'markdown' | 'json' | 'sarif', hosts: string[], all: boolean, home?: string, project?: string, registry?: string | false, probeRemote: boolean, native: boolean, nativeHealth: boolean, nativeHealthTimeout?: number, timeout: number, strict: boolean, verbose: boolean, color?: boolean, help: boolean }} */
  const opts = { format: 'text', hosts: [], all: false, probeRemote: false, native: false, nativeHealth: false, timeout: 5000, strict: false, verbose: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const value = () => {
      const v = inline ?? argv[++i];
      if (v === undefined || (inline === undefined && v.startsWith('--'))) throw new UsageError(`${flag} needs a value`);
      return v;
    };
    switch (flag) {
      case '--json': opts.format = 'json'; break;
      case '--format': {
        const v = value().toLowerCase();
        if (v !== 'text' && v !== 'markdown' && v !== 'md' && v !== 'json' && v !== 'sarif') throw new UsageError(`--format needs text, markdown, json or sarif, not '${v}'`);
        opts.format = v === 'md' ? 'markdown' : v;
        break;
      }
      case '--host':
      case '--hosts': opts.hosts.push(...value().split(',').map((s) => s.trim()).filter(Boolean)); break;
      case '--all': opts.all = true; break;
      case '--home': opts.home = value(); break;
      case '--project': opts.project = value(); break;
      case '--registry': opts.registry = value(); break;
      case '--no-registry': opts.registry = false; break;
      case '--probe-remote': opts.probeRemote = true; break;
      case '--native': opts.native = true; break;
      case '--native-health': opts.nativeHealth = true; break;
      case '--native-timeout': {
        const n = Number(value());
        if (!Number.isSafeInteger(n) || n < 1 || n > 2_147_483_647) {
          throw new UsageError('--native-timeout needs a positive whole number of milliseconds within the Node timer range');
        }
        opts.nativeHealthTimeout = n;
        break;
      }
      case '--timeout': {
        const n = Number(value());
        if (!Number.isSafeInteger(n) || n < 1 || n > 2_147_483_647) {
          throw new UsageError('--timeout needs a positive whole number of milliseconds within the Node timer range');
        }
        opts.timeout = n;
        break;
      }
      case '--strict': opts.strict = true; break;
      case '--verbose': case '-v': opts.verbose = true; break;
      case '--color': opts.color = true; break;
      case '--no-color': opts.color = false; break;
      case '-h': case '--help': opts.help = true; break;
      default: throw new UsageError(`unknown option '${arg}'`);
    }
  }
  return opts;
}

export class UsageError extends Error {}

/**
 * The help text with the name the user typed (doctor or audit).
 * @param {string} command
 */
export function helpFor(command) {
  return command === 'doctor' ? DOCTOR_HELP : DOCTOR_HELP.replace(/^agenthub doctor \(alias: agenthub audit\)/, 'agenthub audit (alias of agenthub doctor)').replace(/Run 'agenthub doctor/g, `Run 'agenthub ${command}`);
}

/**
 * @param {string[]} argv
 * @param {{ stdout?: NodeJS.WritableStream & { isTTY?: boolean }, stderr?: NodeJS.WritableStream, env?: NodeJS.ProcessEnv, cwd?: string, command?: 'doctor' | 'audit' }} [io]
 *   `command` is the name the user ran; audit is an alias of doctor and only changes the labels.
 * @returns {Promise<number>}
 */
export async function main(argv, io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;
  const command = io.command ?? 'doctor';
  let opts;
  try {
    opts = parseDoctorArgs(argv);
  } catch (error) {
    stderr.write(`agenthub ${command}: ${error instanceof Error ? error.message : String(error)}\nRun 'agenthub ${command} --help' for options.\n`);
    return 2;
  }
  if (opts.help) {
    stdout.write(helpFor(command));
    return 0;
  }
  try {
    const report = await runDoctor({
      home: opts.home,
      project: opts.project,
      env,
      cwd: io.cwd,
      registry: opts.registry,
      hosts: opts.hosts,
      includeMissing: opts.all,
      probeRemote: opts.probeRemote,
      native: opts.native,
      nativeHealth: opts.nativeHealth,
      nativeHealthTimeoutMs: opts.nativeHealthTimeout,
      probeTimeoutMs: opts.timeout,
    });
    if (opts.format === 'json') stdout.write(JSON.stringify(report, null, 2) + '\n');
    else if (opts.format === 'sarif') stdout.write(renderSarif(report, { root: io.cwd ?? process.cwd() }));
    else if (opts.format === 'markdown') stdout.write(renderMarkdown(report, { all: opts.all, command }));
    else stdout.write(renderText(report, { color: colorEnabled(stdout, env, opts.color), verbose: opts.verbose, all: opts.all, command }));
    return opts.strict && report.summary.high > 0 ? 1 : 0;
  } catch (error) {
    stderr.write(`agenthub ${command}: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}
