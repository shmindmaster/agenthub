import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { preparePackage } from '../scripts/launch-pinned-mcp.mjs';

const launcher = fileURLToPath(new URL('../scripts/launch-pinned-mcp.mjs', import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agenthub-pinned-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const npmCli = path.join(root, 'npm-cli.js');
  await writeFile(npmCli, `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const prefix = args[args.indexOf('--prefix') + 1];
    const spec = args.at(-1);
    const split = spec.lastIndexOf('@');
    const name = spec.slice(0, split);
    const version = spec.slice(split + 1);
    fs.appendFileSync(${JSON.stringify(path.join(root, 'installs'))}, spec + '\\n');
    if (name === 'failed') process.exit(9);
    const packageRoot = path.join(prefix, 'node_modules', ...name.split('/'));
    fs.mkdirSync(packageRoot, { recursive: true });
    fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name, version, bin: { 'server-cli': 'server.cjs' } }));
    fs.writeFileSync(path.join(packageRoot, 'server.cjs'), 'console.log(JSON.stringify({ argv: process.argv.slice(2), marker: process.env.LAUNCH_TEST_MARKER, cwd: process.cwd(), pid: process.pid }));');
  `);
  return { root, npmCli, cache: path.join(root, 'cache') };
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, pid: child.pid }));
  });
}

test('cold and concurrent calls install once, and warm launch reuses the exact package', async (t) => {
  const { root, cache, npmCli } = await fixture(t);
  const options = { root: cache, npmCli };
  const entries = await Promise.all(Array.from({ length: 4 }, () => preparePackage('@example/server@1.2.3', options)));
  assert.ok(entries.every((entry) => entry === entries[0]));
  assert.deepEqual((await readFile(path.join(root, 'installs'), 'utf8')).trim().split('\n'), ['@example/server@1.2.3']);
  assert.equal(await preparePackage('@example/server@1.2.3', options), entries[0]);
  assert.deepEqual((await readFile(path.join(root, 'installs'), 'utf8')).trim().split('\n'), ['@example/server@1.2.3']);
});

test('failed or invalid installation does not become a usable cache entry', async (t) => {
  const { cache, npmCli } = await fixture(t);
  await assert.rejects(preparePackage('failed@1.0.0', { root: cache, npmCli }), /npm install failed/);
  await assert.rejects(preparePackage('failed@latest', { root: cache, npmCli }), /exact npm package version/);
  await assert.rejects(preparePackage('../server@1.0.0', { root: cache, npmCli }), /exact npm package version/);
  assert.ok(await preparePackage('working@1.0.0', { root: cache, npmCli }));
});

test('an abandoned install lock is recovered', async (t) => {
  const { root, cache, npmCli } = await fixture(t);
  const spec = 'recovered@1.0.0';
  const lock = path.join(cache, `${spec}.lock`);
  await mkdir(lock, { recursive: true });
  await writeFile(path.join(lock, 'generation-0'), JSON.stringify({ pid: 2147483647 }));
  const entries = await Promise.all(Array.from({ length: 6 }, () => preparePackage(spec, { root: cache, npmCli })));
  assert.ok(entries.every((entry) => entry === entries[0]));
  assert.deepEqual((await readFile(path.join(root, 'installs'), 'utf8')).trim().split('\n'), [spec]);
});

test('an invalid destination is replaced after the new package is validated', async (t) => {
  const { root, cache, npmCli } = await fixture(t);
  const spec = 'reinstall@1.0.0';
  const broken = path.join(cache, spec, 'node_modules', 'reinstall');
  await mkdir(broken, { recursive: true });
  await writeFile(path.join(broken, 'package.json'), JSON.stringify({ name: 'reinstall', version: '0.9.0' }));
  const entries = await Promise.all(Array.from({ length: 4 }, () => preparePackage(spec, { root: cache, npmCli })));
  assert.ok(entries.every((entry) => entry === entries[0]));
  assert.deepEqual((await readFile(path.join(root, 'installs'), 'utf8')).trim().split('\n'), [spec]);
  assert.equal(JSON.parse(await readFile(path.join(broken, 'package.json'), 'utf8')).version, '1.0.0');
});

test('CLI imports the executable in its own process and preserves flags, environment and cwd', async (t) => {
  const { root, npmCli } = await fixture(t);
  const cache = path.join(root, 'AgentHub', 'runtime', 'pinned-mcp');
  await preparePackage('demo@1.2.3', { root: cache, npmCli });
  const prime = await run(process.execPath, [launcher, '--install-only', 'demo@1.2.3'], {
    cwd: root,
    env: { ...process.env, LOCALAPPDATA: root },
  });
  assert.equal(prime.code, 0, prime.stderr);
  assert.equal(prime.stdout, '');
  const result = await run(process.execPath, [launcher, 'demo@1.2.3', '--example', 'value'], {
    cwd: root,
    env: { ...process.env, LOCALAPPDATA: root, LAUNCH_TEST_MARKER: 'kept' },
  });
  assert.equal(result.code, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.argv, ['--example', 'value']);
  assert.equal(output.marker, 'kept');
  assert.equal(output.cwd, root);
  assert.equal(output.pid, result.pid);
});

test('native plugin manifests resolve a linked plugin root for all four host routes', async (t) => {
  const { root, npmCli } = await fixture(t);
  const packageRoot = fileURLToPath(new URL('../', import.meta.url));
  const linkedRoot = path.join(root, 'linked-plugin');
  await symlink(packageRoot, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const cache = path.join(root, 'AgentHub', 'runtime', 'pinned-mcp');
  const hosts = [
    ['Codex', 'mcp.json', 'PLUGIN_ROOT'],
    ['Claude', '.mcp.json', 'CLAUDE_PLUGIN_ROOT'],
    ['Cursor', 'mcp.json', 'CURSOR_PLUGIN_ROOT'],
    ['Grok', 'mcp.json', 'CURSOR_PLUGIN_ROOT'],
  ];
  for (const [host, manifestPath, variable] of hosts) {
    const manifest = JSON.parse(await readFile(path.join(packageRoot, manifestPath), 'utf8'));
    const options = { cwd: root, env: { ...process.env, LOCALAPPDATA: root } };
    for (const [name, server] of Object.entries(manifest.mcpServers)) {
      assert.equal(server.command, 'node', `${host}/${name}`);
      await preparePackage(server.args.at(-1), { root: cache, npmCli });
      const placeholder = '${' + variable + '}';
      const args = server.args.map((arg) => arg.replace(placeholder, linkedRoot));
      const result = await run(process.execPath, args, options);
      assert.equal(result.code, 0, `${host}/${name}: ${result.stderr}`);
      assert.equal(JSON.parse(result.stdout).pid, result.pid, `${host}/${name}`);
    }
  }
});
