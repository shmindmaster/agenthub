#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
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
  const token = randomUUID();
  for (;;) {
    try {
      await mkdir(lockPath);
      try {
        await writeFile(path.join(lockPath, 'owner'), JSON.stringify({ token, pid: process.pid }));
      } catch (error) {
        await rm(lockPath, { recursive: true, force: true });
        throw error;
      }
      const heartbeat = setInterval(() => utimes(lockPath, new Date(), new Date()).catch(() => {}), 10_000);
      heartbeat.unref();
      return async () => {
        clearInterval(heartbeat);
        try {
          if (JSON.parse(await readFile(path.join(lockPath, 'owner'), 'utf8')).token === token) {
            await rm(lockPath, { recursive: true, force: true });
          }
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const info = await stat(lockPath);
        let abandoned = Date.now() - info.mtimeMs > 600_000;
        try {
          const owner = JSON.parse(await readFile(path.join(lockPath, 'owner'), 'utf8'));
          if (Number.isInteger(owner.pid) && owner.pid > 0) {
            try { process.kill(owner.pid, 0); } catch (probeError) {
              if (probeError.code === 'ESRCH') abandoned = true;
            }
          }
        } catch (readError) {
          if (readError.code && readError.code !== 'ENOENT') throw readError;
        }
        if (abandoned) {
          const stale = `${lockPath}.stale-${randomUUID()}`;
          try { await rename(lockPath, stale); await rm(stale, { recursive: true, force: true }); } catch (moveError) {
            if (!['ENOENT', 'EEXIST', 'ENOTEMPTY'].includes(moveError.code)) throw moveError;
          }
        }
      } catch (statError) {
        if (statError.code !== 'ENOENT') throw statError;
      }
      await delay(250);
    }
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
    try {
      await rename(stage, directory);
    } catch (error) {
      // Another process may have finished while an old lock was being
      // recovered. Never remove or overwrite a published dependency tree.
      entry = await resolveEntry(directory, pkg);
      if (entry) return entry;
      throw error;
    }
    stage = undefined;
    return await resolveEntry(directory, pkg);
  } finally {
    if (stage) await rm(stage, { recursive: true, force: true });
    await release();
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

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`MCP launcher: ${error.message}`);
    process.exitCode = 1;
  });
}
