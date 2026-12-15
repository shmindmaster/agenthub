#!/usr/bin/env node
// Run a command against committed HEAD in a disposable E2B Linux sandbox.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRunRecord, handleExportOutcome, reconcileCleanup, sanitizeText } from './remote-lifecycle.mjs';

const SDK = '2.67.1';
const quote = (s) => `'${s.split("'").join("'\"'\"'")}'`;

export function parseArgs(argv) {
  const cut = argv.indexOf('--');
  const options = { repo: '.', minutes: 60, put: [], get: [], command: '', preserveOnExportFailure: false };
  const head = cut < 0 ? argv : argv.slice(0, cut);
  const words = cut < 0 ? [] : argv.slice(cut + 1);
  options.command = words.length === 1 ? words[0] : words.map(quote).join(' ');
  for (let i = 0; i < head.length; i += 2) {
    const key = head[i].replace(/^--/, '');
    if (key === 'archive' || key === 'openwiki') { options[key] = true; i--; continue; }
    if (key === 'preserve-on-export-failure') { options.preserveOnExportFailure = true; i--; continue; }
    const value = head[i + 1];
    if (!head[i].startsWith('--') || value === undefined) throw new Error(`unexpected argument ${head[i]}`);
    if (key === 'put' || key === 'get') {
      const at = value.lastIndexOf('=');
      if (at < 1 || at === value.length - 1) throw new Error(`--${key} needs <from>=<to>`);
      options[key].push([value.slice(0, at), value.slice(at + 1)]);
    } else if (key === 'minutes') {
      options.minutes = Number(value);
      if (!Number.isFinite(options.minutes) || options.minutes <= 0 || options.minutes > 1440) throw new Error('--minutes must be above 0 and at most 1440');
    } else if (['owner', 'repo', 'template', 'script', 'run-record', 'checkpoint', 'task-id', 'policy-revision'].includes(key)) {
      const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      options[camel] = value;
    } else throw new Error(`unknown option --${key}`);
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(options.owner || '')) throw new Error('--owner <project> is required');
  if (options.script && options.command.trim()) throw new Error('give --script or a command after --, not both');
  if (!options.script && !options.command.trim()) throw new Error('a command or --script is required');
  return options;
}

export function loadSdk() {
  let root = join(process.env.LOCALAPPDATA || tmpdir(), 'AgentHub');
  if (existsSync(root)) root = realpathSync(root);
  root = join(root, 'e2b', `sdk-${SDK}`);
  if (!existsSync(join(root, 'node_modules', 'e2b', 'package.json'))) {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"private":true}\n');
    const npm = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', 'npm']] : ['npm', []];
    execFileSync(npm[0], [...npm[1], 'install', '--no-audit', '--no-fund', '--silent', `e2b@${SDK}`], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
  }
  return createRequire(pathToFileURL(join(root, 'package.json')))('e2b');
}

export async function runCommand(box, command, options = {}) {
  try { return await box.commands.run(command, options); }
  catch (error) {
    if (error.name === 'CommandExitError' && Number.isInteger(error.exitCode)) return error;
    throw error;
  }
}

export async function main(argv) {
  const options = parseArgs(argv);
  if (!process.env.E2B_API_KEY) throw new Error('E2B_API_KEY is not set');
  const repo = resolve(options.repo);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true }).trim();
  const revision = git('rev-parse', 'HEAD');
  if (git('status', '--porcelain')) process.stderr.write('Working tree changes are not sent.\n');
  const command = (options.script ? readFileSync(resolve(options.script), 'utf8') : options.command).replace(/\r\n/g, '\n');
  const temp = mkdtempSync(join(tmpdir(), 'e2b-run-'));
  let box;
  let creation;
  let stopping = false;
  let preserveSandbox = false;
  const runRecord = createRunRecord({
    runId: `${options.owner}-${Date.now().toString(36)}`,
    taskId: options.taskId || null,
    parentOwner: options.owner,
    policyRevision: options.policyRevision || 'unspecified',
    provider: 'e2b',
    sourceRevision: revision,
    templateRevision: options.template || 'default',
    timeoutSeconds: Math.round(options.minutes * 60),
    persistenceMode: options.preserveOnExportFailure ? 'bounded_recovery' : 'ephemeral',
  });
  const writeRecord = () => {
    const targets = [options.runRecord, options.checkpoint].filter(Boolean);
    for (const target of targets) {
      const out = resolve(target);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify(runRecord, null, 2) + '\n');
    }
  };
  const cleanup = async () => {
    if (creation && !box) {
      try { box = await creation; } catch { /* Creation failed without a sandbox to clean up. */ }
    }
    if (box && !preserveSandbox) {
      const sandbox = box;
      box = null;
      reconcileCleanup(runRecord, { requested: true, providerConfirmed: false, state: 'delete_requested' });
      try {
        await sandbox.kill();
        reconcileCleanup(runRecord, { requested: true, providerConfirmed: true, guestStopped: true, state: 'deleted' });
      } catch (error) {
        process.stderr.write(`Sandbox cleanup failed: ${sanitizeText(error.message)}\n`);
      }
    }
    writeRecord();
    rmSync(temp, { recursive: true, force: true });
  };
  const stop = async () => { if (stopping) return; stopping = true; await cleanup(); process.exit(130); };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop);
  try {
    const sourceFile = join(temp, options.archive ? 'src.tar' : 'src.bundle');
    if (options.archive) git('archive', '--format=tar', `--output=${sourceFile}`, 'HEAD');
    else git('bundle', 'create', '-q', sourceFile, 'HEAD');
    const { Sandbox } = loadSdk();
    const createOptions = { timeoutMs: Math.round(options.minutes * 60000), metadata: { owner: options.owner } };
    creation = options.template ? Sandbox.create(options.template, createOptions) : Sandbox.create(createOptions);
    box = await creation;
    runRecord.resourceIds.sandboxId = box.sandboxId;
    if (stopping) return 130;
    process.stderr.write(`E2B sandbox ${box.sandboxId}, revision ${revision.slice(0, 12)}, limit ${options.minutes} minutes\n`);
    const remoteSource = options.archive ? '/home/user/src.tar' : '/home/user/src.bundle';
    await box.files.write(remoteSource, createReadStream(sourceFile));
    for (const [from, to] of options.put) await box.files.write(to, createReadStream(resolve(from)));
    const setupCommand = options.archive
      ? 'mkdir -p /home/user/repo && tar -xf /home/user/src.tar -C /home/user/repo'
      : `git clone -q /home/user/src.bundle /home/user/repo && git -C /home/user/repo checkout -q ${quote(revision)} && git -C /home/user/repo rev-parse HEAD`;
    const setup = await runCommand(box, setupCommand);
    if (setup.exitCode !== 0 || (!options.archive && setup.stdout.trim().split('\n').pop() !== revision)) throw new Error(`checkout failed: ${setup.stderr || setup.stdout}`);
    if (options.openwiki) {
      const installer = join(dirname(fileURLToPath(import.meta.url)), 'setup-openwiki-remote.sh');
      await box.files.write('/home/user/setup-openwiki.sh', readFileSync(installer, 'utf8').replace(/\r\n/g, '\n'));
      const installation = await runCommand(box, 'bash /home/user/setup-openwiki.sh', {
        timeoutMs: Math.round(options.minutes * 60000),
        envs: { E2B_SANDBOX_ID: box.sandboxId },
        onStdout: (data) => process.stdout.write(data),
        onStderr: (data) => process.stderr.write(data),
      });
      if (installation.exitCode !== 0) throw new Error(`OpenWiki setup failed with exit code ${installation.exitCode}`);
    }
    await box.files.write('/home/user/command.sh', `export TERM=dumb\n${options.openwiki ? 'export PATH="$HOME/.local/bin:$PATH"\n' : ''}cd /home/user/repo\n${command}\n`);
    const result = await runCommand(box, 'bash /home/user/command.sh', { timeoutMs: Math.round(options.minutes * 60000), envs: { E2B_SANDBOX_ID: box.sandboxId, E2B_SOURCE_REVISION: revision }, onStdout: (data) => process.stdout.write(data), onStderr: (data) => process.stderr.write(data) });
    let code = result.exitCode;
    const artifacts = [];
    const exportErrors = [];
    for (const [from, to] of options.get) {
      try {
        const remote = await runCommand(box, `sha256sum ${quote(from)}`);
        if (remote.exitCode !== 0) throw new Error(remote.stderr || 'remote file missing');
        const data = await box.files.read(from, { format: 'bytes' });
        const sha256 = createHash('sha256').update(data).digest('hex');
        if (sha256 !== remote.stdout.trim().split(/\s+/)[0]) throw new Error('download hash mismatch');
        const local = resolve(to);
        mkdirSync(dirname(local), { recursive: true });
        const part = `${local}.part`;
        try { writeFileSync(part, data); renameSync(part, local); } finally { rmSync(part, { force: true }); }
        artifacts.push({ remotePath: from, localPath: local, sha256, sizeBytes: data.length, verified: true });
      } catch (error) {
        code ||= 1;
        exportErrors.push(`${from}: ${error.message}`);
        process.stderr.write(`${from}: ${error.message}\n`);
      }
    }
    if (options.get.length > 0) {
      if (exportErrors.length > 0) {
        preserveSandbox = Boolean(options.preserveOnExportFailure);
        handleExportOutcome(runRecord, {
          ok: false,
          error: exportErrors.join('; '),
          checkpointPath: options.checkpoint || options.runRecord || null,
          preserveOnFailure: options.preserveOnExportFailure,
        });
      } else {
        handleExportOutcome(runRecord, {
          ok: true,
          artifacts,
          checkpointPath: options.checkpoint || options.runRecord || null,
        });
      }
    }
    return code;
  } finally {
    if (!stopping) await cleanup();
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(signal, stop);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 2; });
}
