#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { access, link, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const exactPackage = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@(\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?)$/;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parsePackage(spec) {
  const match = exactPackage.exec(spec || '');
  if (!match) throw new Error('An exact npm package version is required, such as appium-mcp@1.97.1');
  return { name: match[1], version: match[2], spec };
}

function runtimeRoot() {
  const base = process.env.LOCALAPPDATA || process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'AgentHub', 'runtime', 'pinned-mcp');
}

async function resolveEntry(directory, pkg) {
  try {
    const packageRoot = path.join(directory, 'node_modules', ...pkg.name.split('/'));
    const metadata = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
    if (metadata.name !== pkg.name || metadata.version !== pkg.version) return null;
    const binName = pkg.name.split('/').at(-1);
    const declaredBins = metadata.bin && typeof metadata.bin === 'object' ? Object.values(metadata.bin) : [];
    const bin = typeof metadata.bin === 'string' ? metadata.bin : metadata.bin?.[binName] || (declaredBins.length === 1 ? declaredBins[0] : null);
    if (typeof bin !== 'string' || !bin || path.isAbsolute(bin)) return null;
    const entry = path.resolve(packageRoot, bin);
    if (!entry.startsWith(`${packageRoot}${path.sep}`)) return null;
    await access(entry);
    return entry;
  } catch {
    return null;
  }
}

async function findNpmCli() {
  const candidates = [];
  if (process.env.npm_execpath) candidates.push(process.env.npm_execpath);
  const nodeDir = path.dirname(process.execPath);
  candidates.push(path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  candidates.push(path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  candidates.push(path.resolve(nodeDir, '..', 'share', 'nodejs', 'npm', 'bin', 'npm-cli.js'));
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    candidates.push(path.join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    candidates.push(path.resolve(directory, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
    candidates.push(path.resolve(directory, '..', 'share', 'nodejs', 'npm', 'bin', 'npm-cli.js'));
  }
  for (const candidate of candidates) {
    if (!candidate.endsWith('npm-cli.js')) continue;
    try { await access(candidate); return candidate; } catch { /* Try the next installation. */ }
  }
  throw new Error('npm is required to install the pinned MCP server');
}

function install(npmCli, directory, spec) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [npmCli, 'install', '--prefix', directory, '--no-audit', '--no-fund', '--save-exact', spec], {
      stdio: ['ignore', 'ignore', 'inherit'],
      windowsHide: true,
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`npm install failed (${signal || code})`));
    });
  });
}

async function acquireLock(lockPath) {
  await mkdir(lockPath, { recursive: true });
  const candidate = path.join(lockPath, `candidate-${randomUUID()}`);
  await writeFile(candidate, JSON.stringify({ pid: process.pid }), { flag: 'wx' });
  try {
    // Each generation is immutable. A dead owner's slot is never removed or
    // reused, so a stale observer cannot remove a successor's active lock.
    for (let generation = 0; ; generation += 1) {
      const slot = path.join(lockPath, `generation-${generation}`);
      const released = `${slot}.released`;
      try {
        await link(candidate, slot);
        return async () => { await writeFile(released, '', { flag: 'wx' }); };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      for (;;) {
        try { await access(released); break; } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        const owner = JSON.parse(await readFile(slot, 'utf8'));
        if (!Number.isInteger(owner.pid) || owner.pid <= 0) throw new Error('Invalid MCP install lock owner');
        try { process.kill(owner.pid, 0); } catch (error) {
          if (error.code === 'ESRCH') break;
          if (error.code !== 'EPERM') throw error;
        }
        await delay(250);
      }
    }
  } finally {
    await rm(candidate, { force: true });
  }
}

export async function preparePackage(spec, options = {}) {
  const pkg = parsePackage(spec);
  const root = options.root || runtimeRoot();
  const directory = path.join(root, `${pkg.name.replace('/', '__')}@${pkg.version}`);
  await mkdir(root, { recursive: true });
  let entry = await resolveEntry(directory, pkg);
  if (entry) return entry;
  const release = await acquireLock(`${directory}.lock`);
  let stage;
  try {
    entry = await resolveEntry(directory, pkg);
    if (entry) return entry;
    stage = `${directory}.staging-${randomUUID()}`;
    await mkdir(stage);
    await install(options.npmCli || await findNpmCli(), stage, spec);
    if (!await resolveEntry(stage, pkg)) throw new Error(`Installed package does not match ${spec} or has no matching executable`);
    // Preserve a usable destination if it appeared during installation.
    entry = await resolveEntry(directory, pkg);
    if (entry) return entry;
    let invalid;
    try {
      invalid = `${directory}.invalid-${randomUUID()}`;
      await rename(directory, invalid);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      invalid = undefined;
    }
    try { await rename(stage, directory); } catch (error) {
      if (invalid) await rename(invalid, directory);
      throw error;
    }
    stage = undefined;
    if (invalid) await rm(invalid, { recursive: true, force: true });
    return await resolveEntry(directory, pkg);
  } finally {
    try {
      if (stage) await rm(stage, { recursive: true, force: true });
    } finally {
      await release();
    }
  }
}

async function main() {
  const installOnly = process.argv[2] === '--install-only';
  const spec = process.argv[installOnly ? 3 : 2];
  if (installOnly && process.argv.length !== 4) throw new Error('--install-only requires one exact package specification');
  const entry = await preparePackage(spec);
  if (installOnly) return;
  process.argv = [process.execPath, entry, ...process.argv.slice(3)];
  await import(pathToFileURL(entry).href);
}

function isLauncherEntrypoint(entry) {
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch (error) {
    // Test and library imports can have a virtual entry point such as `-`.
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

if (isLauncherEntrypoint(process.argv[1])) {
  main().catch((error) => {
    console.error(`MCP launcher: ${error.message}`);
    process.exitCode = 1;
  });
}
