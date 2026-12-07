#!/usr/bin/env node
// Explicitly paused, resumable E2B coding sessions. No credentials are copied.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const sdkRoot = join(process.env.LOCALAPPDATA || tmpdir(), 'AgentHub', 'e2b', 'sdk-2.67.1');
const quote = value => `'${value.replaceAll("'", "'\"'\"'")}'`;

function parse(argv) {
  const action = argv.shift();
  if (!['setup', 'start', 'run', 'export', 'finish'].includes(action)) throw Error('Expected setup, start, run, export, or finish');
  if (action === 'setup') {
    if (argv.length) throw Error('setup does not accept options');
    return { action };
  }
  const opts = { action, minutes: 120, put: [], get: [] };
  while (argv.length) {
    const flag = argv.shift();
    if (flag === '--pause' || flag === '--finish') { opts[flag.slice(2)] = true; continue; }
    if (!flag.startsWith('--') || !argv.length) throw Error(`Invalid argument ${flag}`);
    const key = flag.slice(2);
    const value = argv.shift();
    if (key === 'put' || key === 'get') {
      const split = value.lastIndexOf('=');
      if (split < 1 || split === value.length - 1) throw Error(`${flag} requires source=destination`);
      opts[key].push([value.slice(0, split), value.slice(split + 1)]);
    } else if (['owner', 'run', 'id', 'template', 'repo', 'script', 'minutes'].includes(key)) opts[key] = value;
    else throw Error(`Unknown option ${flag}`);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(opts.owner || '') || !/^[a-z0-9][a-z0-9-]*$/.test(opts.run || '')) throw Error('--owner and --run must be lowercase identifiers');
  opts.minutes = Number(opts.minutes);
  if (!Number.isFinite(opts.minutes) || opts.minutes <= 0 || opts.minutes > 120) throw Error('--minutes must be above 0 and at most 120');
  if (action === 'start' && (!opts.pause || opts.finish || !opts.template || !opts.repo)) throw Error('start requires --repo, --template and --pause');
  if (action !== 'start' && !opts.id) throw Error(`${action} requires --id`);
  if (action === 'run' && (!opts.script || opts.pause === opts.finish)) throw Error('run requires --script and exactly one of --pause or --finish');
  if (action === 'export' && (!opts.get.length || opts.script || opts.put.length || opts.pause === opts.finish)) throw Error('export requires --get and exactly one of --pause or --finish');
  if (action === 'finish' && (opts.pause || opts.finish || opts.script || opts.put.length || opts.get.length)) throw Error('finish only accepts identity and timeout options');
  return opts;
}

async function command(box, text, options = {}) {
  try { return await box.commands.run(text, options); }
  catch (error) {
    if (error.name === 'CommandExitError' && Number.isInteger(error.exitCode)) return error;
    throw error;
  }
}

export function shouldPause(opts, completed) {
  return opts.pause || !completed;
}

export async function downloadArtifacts(box, artifacts) {
  for (const [from, to] of artifacts) {
    const remoteHash = await command(box, `sha256sum ${quote(from)}`);
    if (remoteHash.exitCode) throw Error(`Cannot read ${from}`);
    const data = await box.files.read(from, { format: 'bytes' });
    const digest = createHash('sha256').update(data).digest('hex');
    if (digest !== remoteHash.stdout.trim().split(/\s+/)[0]) throw Error(`Hash mismatch for ${from}`);
    const path = resolve(to);
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      if (createHash('sha256').update(readFileSync(path)).digest('hex') !== digest) throw Error(`Destination already exists with different contents: ${path}`);
      continue;
    }
    const temporary = `${path}.${randomUUID()}.part`;
    try {
      writeFileSync(temporary, data, { flag: 'wx' });
      linkSync(temporary, path);
    } finally { rmSync(temporary, { force: true }); }
  }
}

async function main() {
  const opts = parse(process.argv.slice(2));
  if (!existsSync(join(sdkRoot, 'node_modules', 'e2b', 'package.json'))) {
    mkdirSync(sdkRoot, { recursive: true });
    if (!existsSync(join(sdkRoot, 'package.json'))) writeFileSync(join(sdkRoot, 'package.json'), '{"private":true}\n');
    const npm = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', 'npm']] : ['npm', []];
    execFileSync(npm[0], [...npm[1], 'install', '--no-audit', '--no-fund', '--silent', 'e2b@2.67.1'], { cwd: sdkRoot, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
  }
  if (opts.action === 'setup') { process.stdout.write('E2B SDK ready.\n'); return; }
  if (!process.env.E2B_API_KEY) throw Error('E2B_API_KEY is required');
  const { Sandbox } = createRequire(pathToFileURL(join(sdkRoot, 'package.json')))('e2b');
  const timeoutMs = opts.minutes * 60000;
  let box;
  if (opts.action === 'start') {
    const repo = resolve(opts.repo);
    const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
    const revision = git('rev-parse', 'HEAD');
    if (git('status', '--porcelain')) process.stderr.write('Working tree changes are not sent.\n');
    const temp = mkdtempSync(join(tmpdir(), 'e2b-session-'));
    try {
      const bundle = join(temp, 'source.bundle');
      git('bundle', 'create', '-q', bundle, 'HEAD');
      box = await Sandbox.create(opts.template, { timeoutMs, metadata: { owner: opts.owner, run: opts.run, revision } });
      await box.files.write('/tmp/source.bundle', createReadStream(bundle));
      const setup = await command(box, `git clone -q /tmp/source.bundle /home/user/repo && git -C /home/user/repo checkout -q ${quote(revision)} && git -C /home/user/repo rev-parse HEAD`);
      if (setup.exitCode || setup.stdout.trim().split('\n').pop() !== revision) throw Error('Source checkout failed');
      if (!await box.pause()) throw Error('Sandbox pause failed');
      process.stdout.write(`${JSON.stringify({ id: box.sandboxId, owner: opts.owner, run: opts.run, revision, state: 'paused' })}\n`);
      box = null;
    } finally {
      if (box) await box.kill();
      rmSync(temp, { recursive: true, force: true });
    }
    return;
  }
  const info = await Sandbox.getInfo(opts.id);
  if (info.metadata?.owner !== opts.owner || info.metadata?.run !== opts.run) throw Error('Sandbox owner or run metadata does not match');
  if (opts.action === 'finish') {
    if (!await Sandbox.kill(opts.id)) throw Error('Sandbox was not found');
    process.stdout.write('Sandbox terminated.\n');
    return;
  }
  box = await Sandbox.connect(opts.id, { timeoutMs });
  let result = { exitCode: 0 };
  let completed = false;
  try {
    if (opts.action === 'run') {
      for (const [from, to] of opts.put) await box.files.write(to, createReadStream(resolve(from)));
      const script = readFileSync(resolve(opts.script), 'utf8').replaceAll('\r\n', '\n');
      const remoteScript = `/tmp/agenthub-session-${randomUUID()}.sh`;
      await box.files.write(remoteScript, script);
      result = await command(box, `cd /home/user/repo && bash ${quote(remoteScript)}`, {
        timeoutMs, envs: { E2B_SOURCE_REVISION: info.metadata.revision, E2B_SANDBOX_ID: opts.id },
        onStdout: data => process.stdout.write(data), onStderr: data => process.stderr.write(data),
      });
    }
    await downloadArtifacts(box, opts.get);
    completed = true;
  } finally {
    if (shouldPause(opts, completed)) {
      if (!await box.pause()) throw Error(`Pause failed for ${opts.id}; sandbox may still be running`);
      process.stderr.write(`Sandbox ${opts.id} paused.\n`);
    } else {
      if (!await box.kill()) throw Error(`Termination failed for ${opts.id}`);
      process.stderr.write(`Sandbox ${opts.id} terminated.\n`);
    }
  }
  process.exitCode = result.exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 2; });
}
