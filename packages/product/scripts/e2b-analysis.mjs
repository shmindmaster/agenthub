#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const sdkVersion = '2.9.1';

export function parseArgs(args) {
  const options = { scripts: [], inputs: [], outputs: [], language: 'python', minutes: 60 };
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (!value || !['--owner', '--script', '--input', '--get', '--output', '--language', '--template', '--minutes'].includes(name)) {
      throw new Error(`Invalid option ${name}`);
    }
    if (name === '--script') options.scripts.push(value);
    else if (name === '--input' || name === '--get') {
      const separator = value.lastIndexOf('=');
      if (separator < 1 || separator === value.length - 1) throw new Error(`${name} requires from=to`);
      (name === '--input' ? options.inputs : options.outputs).push([value.slice(0, separator), value.slice(separator + 1)]);
    } else options[name.slice(2)] = value;
  }
  options.minutes = Number(options.minutes);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(options.owner || '')) throw new Error('--owner is required');
  if (!options.scripts.length || !options.output) throw new Error('--script and --output are required');
  if (!Number.isFinite(options.minutes) || options.minutes <= 0 || options.minutes > 1440) throw new Error('--minutes must be above 0 and at most 1440');
  return options;
}

function loadSdk() {
  const root = join(process.env.LOCALAPPDATA || tmpdir(), 'AgentHub', 'e2b', `interpreter-${sdkVersion}`);
  if (!existsSync(join(root, 'node_modules', '@e2b', 'code-interpreter', 'package.json'))) {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'package.json'), '{"private":true}\n');
    const npm = process.platform === 'win32' ? ['cmd.exe', ['/d', '/s', '/c', 'npm']] : ['npm', []];
    execFileSync(npm[0], [...npm[1], 'install', '--no-audit', '--no-fund', '--silent', `@e2b/code-interpreter@${sdkVersion}`], {
      cwd: root, stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true,
    });
  }
  return createRequire(pathToFileURL(join(root, 'package.json')))('@e2b/code-interpreter');
}

export async function runAnalysis(options, Sandbox) {
  const output = resolve(options.output);
  mkdirSync(output, { recursive: true });
  const config = { timeoutMs: Math.round(options.minutes * 60000), metadata: { owner: options.owner } };
  const sandbox = options.template ? await Sandbox.create(options.template, config) : await Sandbox.create(config);
  try {
    for (const [local, remote] of options.inputs) await sandbox.files.write(remote, createReadStream(resolve(local)));
    const context = await sandbox.createCodeContext({ language: options.language, cwd: '/home/user' });
    const executions = [];
    let resultNumber = 0;
    for (const script of options.scripts) {
      const code = readFileSync(resolve(script), 'utf8');
      let execution;
      try {
        execution = await sandbox.runCode(code, {
          context,
          timeoutMs: Math.round(options.minutes * 60000),
          requestTimeoutMs: Math.round(options.minutes * 60000),
          onStdout: (data) => process.stdout.write(data.line),
          onStderr: (data) => process.stderr.write(data.line),
        });
      } catch (error) {
        executions.push({ script, results: [], error: { name: error.name, message: error.message } });
        break;
      }
      const results = [];
      for (const result of execution.results) {
        resultNumber += 1;
        const entry = { text: result.text, chart: result.chart };
        if (result.png) {
          entry.png = `result-${resultNumber}.png`;
          writeFileSync(join(output, entry.png), Buffer.from(result.png, 'base64'));
        }
        results.push(entry);
      }
      executions.push({ script, results, error: execution.error || null });
      if (execution.error) break;
    }
    writeFileSync(join(output, 'results.json'), `${JSON.stringify({ sandboxId: sandbox.sandboxId, executions }, null, 2)}\n`);
    for (const [remote, local] of options.outputs) {
      const target = resolve(output, local);
      if (!target.startsWith(`${output}${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error('--get destination must be inside output');
      const contents = await sandbox.files.read(remote, { format: 'bytes' });
      mkdirSync(resolve(target, '..'), { recursive: true });
      writeFileSync(target, contents);
    }
    return executions.some((execution) => execution.error) ? 1 : 0;
  } finally {
    await sandbox.kill();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!process.env.E2B_API_KEY) throw new Error('E2B_API_KEY is required');
  return runAnalysis(options, loadSdk().Sandbox);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
