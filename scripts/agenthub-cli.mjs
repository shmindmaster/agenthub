#!/usr/bin/env node
/**
 * Thin cross-platform entry for AgentHub. Doctor and explicit owned-block
 * migration commands run in Node without PowerShell. Legacy lifecycle
 * commands delegate to scripts/AgentHub.ps1 when run from a clone.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..");
const agentHubPs1 = join(repoRoot, "scripts", "AgentHub.ps1");

const HELP = `AgentHub — native-first diagnostics and optional tools

Usage:
  agenthub <command> [options]
  npx @shmindmaster/agenthub <command> [options]

Commands:
  doctor               Show every agent's MCP servers, skills and instructions,
                       and what's broken. Read-only, no PowerShell needed.
                       Run 'agenthub doctor --help' for options.
  audit                Same as doctor.
  mcp                  Serve doctor as a read-only MCP tool over stdio.
  migrate              Preview or explicitly change one marked AgentHub-owned
                       instruction block. Read 'agenthub migrate --help'.
  rollback             Preview or explicitly restore a journaled owned block.
                       Read 'agenthub rollback --help'.

  Legacy repository utilities (clone + PowerShell 7+):
  init                 Create local overlay + profile from examples (no host writes)
  validate             Run registry validation
  sync                 Read-only drift audit (default)
  sync --apply         Skipped with exit 2; does not write host state
  sync --apply --legacy-managed-sync
                       Explicit legacy deployment after validation
  drift                Same as sync without --apply
  inventory            List registered hosts / capabilities

The normal install, update and doctor paths do not apply global instructions,
model defaults, integration suppression or AgentHub browser/worktree gates.
Legacy deployment utilities remain opt-in and may write host configuration.

Options:
  --apply              Only for sync; alone it is non-writing
  --legacy-managed-sync
                       Required with --apply to opt into legacy writers
  -v, --version        Show the installed package version
  -h, --help           Show this help

Docs: https://github.com/shmindmaster/agenthub#readme
`;

const CLONE_HINT = `This legacy command ships with the repository, not the npm package:

  git clone https://github.com/shmindmaster/agenthub
  cd agenthub
  npm run init

'npx @shmindmaster/agenthub doctor' works from anywhere without it.
`;

function isExecutableOnPath(dir, name, isWin, pathExts) {
  const names = isWin && !extname(name) ? [name, ...pathExts.map((ext) => `${name}${ext}`)] : [name];
  for (const entry of names) {
    const full = join(dir, entry);
    try {
      if (!statSync(full).isFile()) continue;
      if (!isWin) accessSync(full, constants.X_OK);
      return true;
    } catch {
      // Not present or not executable; keep scanning PATH.
    }
  }
  return false;
}

function findShell() {
  // The sync engine requires PowerShell 7+ features, so only pwsh variants are
  // supported; legacy Windows PowerShell 5.1 (powershell.exe) is intentionally omitted.
  const isWin = process.platform === "win32";
  const candidates = isWin ? ["pwsh.exe", "pwsh"] : ["pwsh"];
  const pathDirs = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
  const pathExts = isWin
    ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [];

  for (const candidate of candidates) {
    for (const dir of pathDirs) {
      if (isExecutableOnPath(dir, candidate, isWin, pathExts)) {
        return candidate;
      }
    }
  }
  return candidates[0];
}

const ENGINE_COMMANDS = new Set(["init", "validate", "sync", "drift", "inventory"]);

// -NonInteractive makes any prompt in a delegated script fail instead of
// waiting on stdin, so an unattended or piped run cannot hang.
function run(shell, args) {
  return new Promise((resolve) => {
    const child = spawn(shell, ["-NonInteractive", ...args], {
      stdio: "inherit",
      shell: false,
      windowsHide: true,
      cwd: repoRoot,
      env: process.env,
    });
    child.on("error", (err) => {
      if (err.code === "ENOENT") {
        console.error(
          `Could not find '${shell}'. Install PowerShell 7+ (https://aka.ms/powershell) and ensure 'pwsh' is on PATH.`
        );
        resolve(127);
        return;
      }
      console.error(err.message);
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  if (argv[0] === "doctor" || argv[0] === "audit") {
    const { main: doctor } = await import("../src/doctor/cli.js");
    process.exitCode = await doctor(argv.slice(1), { command: argv[0] });
    return;
  }
  if (argv[0] === "migrate" || argv[0] === "rollback") {
    const { runMigrationCommand } = await import("../src/migration/cli.js");
    process.exitCode = runMigrationCommand(argv[0], argv.slice(1));
    return;
  }
  if (argv.length === 1 && argv[0] === "mcp") {
    const { serve } = await import("../src/doctor/mcp-server.js");
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    await serve({ version: pkg.version });
    return;
  }
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write(HELP);
    process.exit(0);
  }

  const command = argv[0];
  const rest = argv.slice(1);
  const apply = rest.includes("--apply");
  const legacyManagedSync = rest.includes("--legacy-managed-sync");

  if (!ENGINE_COMMANDS.has(command)) {
    console.error(`Unknown command '${command}'. Run 'agenthub --help' for the list.`);
    process.exit(2);
  }
  if (legacyManagedSync && (command !== "sync" || !apply)) {
    console.error("--legacy-managed-sync requires 'sync --apply'.");
    process.exit(2);
  }

  if (!existsSync(agentHubPs1)) {
    process.stderr.write(CLONE_HINT);
    process.exit(1);
  }

  const shell = findShell();

  const psArgs = ["-NoProfile", "-File", agentHubPs1, command];
  if (apply && (command === "sync" || command === "drift")) {
    psArgs.push("-Apply");
  }
  if (legacyManagedSync) psArgs.push("-LegacyManagedSync");
  // Forward unknown flags that look like PowerShell switches for future use
  for (const arg of rest) {
    if (arg === "--apply" || arg === "--legacy-managed-sync") continue;
    if (arg.startsWith("-")) psArgs.push(arg);
  }

  const code = await run(shell, psArgs);
  process.exit(code);
}

main();
