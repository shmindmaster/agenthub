#!/usr/bin/env node
// Run one headless coding agent on one task file in a disposable E2B sandbox, against an
// OpenAI-compatible inference gateway, then bring its commits home as a verified git bundle,
// push the branch and open a draft pull request. The gateway key goes only to a relay process
// inside the sandbox (scripts/e2b-lane-proxy.mjs); no GitHub credential enters the sandbox.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSdk } from './e2b-run.mjs';
import { createRunRecord, reconcileCleanup, sanitizeText } from './remote-lifecycle.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = '/home/user';
const LANE = `${HOME}/lane`;
const REPO = `${HOME}/repo`;
const RELAY_PORT = 4141;
const RELAY_PLACEHOLDER_KEY = 'lane-relay-placeholder';
export const AGENT_VERSIONS = { codex: '0.175.0', opencode: '2.5.0' };
const quote = (s) => `'${String(s).split("'").join("'\"'\"'")}'`;

export function parseArgs(argv) {
  const options = { minutes: 60, testMinutes: 20, keyEnv: 'AGENTHUB_BUILDER_KEY', template: 'agenthub-work-v1', pr: true, publishOnTestFailure: false };
  const valued = ['owner', 'repo', 'base', 'branch', 'task', 'agent', 'model', 'template', 'test', 'gateway-url', 'key-env', 'pr-base', 'run-record', 'agent-version', 'title', 'minutes', 'test-minutes'];
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--no-pr') { options.pr = false; continue; }
    if (flag === '--publish-on-test-failure') { options.publishOnTestFailure = true; continue; }
    const key = flag.replace(/^--/, '');
    if (!flag.startsWith('--') || !valued.includes(key)) throw new Error(`unknown option ${flag}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    options[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
  }
  options.minutes = Number(options.minutes);
  options.testMinutes = Number(options.testMinutes);
  options.gatewayUrl ||= process.env.AGENTHUB_GATEWAY_URL;
  for (const name of ['owner', 'repo', 'base', 'branch', 'task', 'agent', 'model']) if (!options[name]) throw new Error(`--${name} is required`);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(options.owner)) throw new Error('--owner must be a lowercase project name');
  if (!(options.agent in AGENT_VERSIONS)) throw new Error(`--agent must be one of ${Object.keys(AGENT_VERSIONS).join(', ')}`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(options.model)) throw new Error('--model has unexpected characters');
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(options.branch) || options.branch.includes('..')) throw new Error('--branch is not a safe branch name');
  if (!Number.isFinite(options.minutes) || options.minutes < 10 || options.minutes > 240) throw new Error('--minutes must be between 10 and 240');
  if (!Number.isFinite(options.testMinutes) || options.testMinutes < 1 || options.testMinutes > options.minutes - 5) throw new Error('--test-minutes must leave at least 5 minutes for the agent');
  if (!options.gatewayUrl || !/^https?:\/\//.test(options.gatewayUrl)) throw new Error('--gateway-url or AGENTHUB_GATEWAY_URL is required');
  if (!/^[A-Z_][A-Z0-9_]*$/.test(options.keyEnv)) throw new Error('--key-env must be an environment variable name');
  options.agentVersion ||= AGENT_VERSIONS[options.agent];
  if (!/^[0-9][0-9A-Za-z.-]*$/.test(options.agentVersion)) throw new Error('--agent-version is not a version');
  return options;
}

export function parseTask(text, fileName = '') {
  const source = String(text).replace(/\r\n/g, '\n');
  const heading = source.match(/^#\s+(.+)$/m);
  const title = heading ? heading[1].trim() : basename(fileName).replace(/\.md$/, '');
  const issue = (title.match(/\b[A-Z][A-Z0-9]+-\d+\b/) || basename(fileName).match(/\b[A-Z][A-Z0-9]+-\d+\b/) || [null])[0];
  const testSection = source.split(/^##\s+/m).find((part) => /^Test\b/i.test(part));
  const fenced = testSection && testSection.match(/```[a-z]*\n([\s\S]*?)```/);
  const testCommand = fenced ? fenced[1].trim() : null;
  return { title, issue, testCommand };
}

export function prompt({ task, branch, base, baseSha, issue }) {
  return `${task.replace(/\r\n/g, '\n').trim()}\n\n---\nRunner notes (from the lane runner, not the task author):\n`
    + `- You are running headless in a disposable Linux sandbox. The repository is at ${REPO}, on branch ${branch}, based on ${base} (${baseSha.slice(0, 12)}).\n`
    + '- Nothing in this sandbox can push to GitHub or open pull requests. Do not try; the runner exports your commits and opens the draft pull request.\n'
    + `- When the work is done and the tests pass, commit on the current branch with a message that starts with "${issue ? `${issue}:` : 'a short summary'}". Leave no uncommitted changes.\n`
    + '- Use synthetic data only. Do not print environment variables or credentials.\n';
}

export function agentPlan({ agent, model, version }) {
  const relay = `http://127.0.0.1:${RELAY_PORT}/v1`;
  if (agent === 'codex') {
    return {
      bin: `${HOME}/.lane-npm/bin/codex`,
      install: `npm i -g --prefix ${HOME}/.lane-npm --no-audit --no-fund --silent @openai/codex@${version}`,
      files: [[`${HOME}/.codex/config.toml`, [
        `model = ${JSON.stringify(model)}`, 'model_provider = "lane"', 'approval_policy = "never"', 'sandbox_mode = "danger-full-access"', '',
        '[model_providers.lane]', 'name = "Lane gateway relay"', `base_url = "${relay}"`, 'env_key = "LANE_RELAY_KEY"', 'wire_api = "responses"', '',
      ].join('\n')]],
      run: `LANE_RELAY_KEY=${RELAY_PLACEHOLDER_KEY} ${HOME}/.lane-npm/bin/codex exec -C ${REPO} -m ${quote(model)} -s danger-full-access -c approval_policy=never --skip-git-repo-check --json -o ${LANE}/agent-last.txt - < ${LANE}/prompt.md`,
    };
  }
  const config = {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    enabled_providers: ['lane'],
    model: `lane/${model}`,
    small_model: `lane/${model}`,
    provider: { lane: { npm: '@ai-sdk/openai-compatible', name: 'Lane gateway relay', options: { baseURL: relay, apiKey: RELAY_PLACEHOLDER_KEY }, models: { [model]: { name: model } } } },
    permission: { edit: 'allow', bash: 'allow', webfetch: 'allow' },
  };
  return {
    bin: `${HOME}/.lane-bin/opencode`,
    install: `mkdir -p ${HOME}/.lane-bin ${HOME}/.lane-dl && curl -fsSL -o ${HOME}/.lane-dl/opencode.tgz https://github.com/anomalyco/opencode/releases/download/v${version}/opencode-linux-x64.tar.gz && tar -xzf ${HOME}/.lane-dl/opencode.tgz -C ${HOME}/.lane-dl && ln -sf "$(find ${HOME}/.lane-dl -type f -name opencode | head -1)" ${HOME}/.lane-bin/opencode`,
    files: [[`${HOME}/.config/opencode/opencode.json`, JSON.stringify(config, null, 2) + '\n']],
    run: `cd ${REPO} && ${HOME}/.lane-bin/opencode run --format json --auto -m ${quote(`lane/${model}`)} "$(cat ${LANE}/prompt.md)" < /dev/null`,
  };
}

export function summarizeRoutes(text) {
  const entries = String(text || '').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
  const byDeployment = {};
  let cost = 0;
  let errors = 0;
  for (const entry of entries) {
    const name = entry.deployment || `(none, HTTP ${entry.status})`;
    byDeployment[name] = (byDeployment[name] || 0) + 1;
    if (Number.isFinite(Number(entry.cost))) cost += Number(entry.cost);
    if (entry.status >= 400) errors++;
  }
  const azureRequests = entries.filter((entry) => /azure/i.test(`${entry.deployment || ''} ${entry.apiBase || ''}`)).length;
  return { requests: entries.length, byDeployment, azureRequests, errorResponses: errors, reportedCost: Math.round(cost * 1e6) / 1e6 };
}

export function summarizeTests(output, exitCode) {
  const text = String(output || '');
  const count = (word) => { const m = [...text.matchAll(new RegExp(`(\\d+) ${word}`, 'g'))].pop(); return m ? Number(m[1]) : 0; };
  const failedLines = (text.match(/^(FAILED|ERROR)\b.*$/gm) || []).length;
  const summary = (text.trim().split('\n').reverse().find((line) => /\b(passed|failed|error|OK|FAILED)\b/.test(line)) || '').trim().slice(0, 200);
  return { exitCode, ok: exitCode === 0 && failedLines === 0, passed: count('passed'), failed: count('failed'), errors: count('errors?'), failedLines, summary };
}

export function agentUsage(agent, text) {
  const usage = { input: 0, cachedInput: 0, output: 0, reportedCost: 0 };
  for (const line of String(text || '').split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (agent === 'codex' && event.type === 'turn.completed' && event.usage) {
      usage.input += event.usage.input_tokens || 0;
      usage.cachedInput += event.usage.cached_input_tokens || 0;
      usage.output += event.usage.output_tokens || 0;
    }
    const part = event.part || event;
    if (agent === 'opencode' && /step[-_]finish/.test(part.type || event.type || '') && part.tokens) {
      usage.input += part.tokens.input || 0;
      usage.cachedInput += part.tokens.cache?.read || 0;
      usage.output += (part.tokens.output || 0) + (part.tokens.reasoning || 0);
      usage.reportedCost += Number(part.cost) || 0;
    }
  }
  return usage;
}

export function lastAgentMessage(agent, out, lastFile) {
  if (agent === 'codex') return String(lastFile || '').trim();
  let last = '';
  for (const line of String(out || '').split('\n')) {
    try { const event = JSON.parse(line); const part = event.part || event; if (part.type === 'text' && part.text) last = part.text; } catch { /* not JSON */ }
  }
  return last.trim();
}

export function prBody(lane) {
  const hops = Object.entries(lane.routes.byDeployment).map(([name, n]) => `${name} ×${n}`).join(', ') || 'none recorded';
  const t = lane.test;
  return [
    `Built headless by the E2B lane runner from task file \`${lane.taskFile}\`.`,
    '',
    `- Agent: ${lane.agent} ${lane.agentVersion}, model group \`${lane.model}\`. Commits by: ${lane.committedBy}.`,
    `- Gateway deployments that served it: ${hops}. Azure requests: ${lane.routes.azureRequests}.`,
    `- Tokens: ${lane.tokens.input} in (${lane.tokens.cachedInput} cached), ${lane.tokens.output} out. Key spend change: ${lane.keySpend.delta ?? 'unknown'} USD.`,
    `- Agent time ${lane.agentSeconds} s, CLI install ${lane.installSeconds} s.`,
    `- Test: \`${t.command}\` exit ${t.exitCode}${t.summary ? `, \`${t.summary}\`` : ''}.`,
    `- Base ${lane.base} @ ${lane.baseSha.slice(0, 12)}; bundle sha256 ${lane.bundle?.sha256 || 'none'}.`,
    '',
    '### Agent summary',
    '',
    lane.agentSummary ? lane.agentSummary.slice(0, 3000) : '(none)',
  ].join('\n');
}

export async function runCommand(box, command, options = {}) {
  try { return await box.commands.run(command, { timeoutMs: 10 * 60000, ...options }); }
  catch (error) {
    if (error.name === 'CommandExitError' && Number.isInteger(error.exitCode)) return error;
    if (/timeout/i.test(error.name || '') || /timed? ?out/i.test(error.message || '')) return { exitCode: 124, stdout: '', stderr: 'timed out', timedOut: true };
    throw error;
  }
}

async function readText(box, path) {
  try { return String(await box.files.read(path)); } catch { return ''; }
}

async function downloadVerified(box, remote, local) {
  const sum = await runCommand(box, `sha256sum ${quote(remote)}`);
  if (sum.exitCode !== 0) throw new Error(`${remote} missing`);
  const data = Buffer.from(await box.files.read(remote, { format: 'bytes' }));
  const sha256 = createHash('sha256').update(data).digest('hex');
  if (sha256 !== sum.stdout.trim().split(/\s+/)[0]) throw new Error('bundle download hash mismatch');
  mkdirSync(dirname(local), { recursive: true });
  writeFileSync(`${local}.part`, data);
  renameSync(`${local}.part`, local);
  return { sha256, sizeBytes: data.length };
}

export async function keySpend(gatewayUrl, key, fetchImpl = globalThis.fetch) {
  try {
    const url = new URL(gatewayUrl);
    url.pathname = `${url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')}/key/info`;
    const response = await fetchImpl(url.href, { headers: { authorization: `Bearer ${key}` } });
    if (!response.ok) return null;
    const body = await response.json();
    const spend = Number(body?.info?.spend);
    return Number.isFinite(spend) ? spend : null;
  } catch { return null; }
}

function githubSlug(url) {
  const match = String(url).match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?\/?$/);
  if (!match) throw new Error('origin is not a GitHub repository');
  return match[1];
}

export async function runLane(options, deps) {
  const { Sandbox, env = process.env, out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s), exec = execFileSync, fetchImpl = globalThis.fetch } = deps;
  const key = env[options.keyEnv];
  if (!key) throw new Error(`${options.keyEnv} is not set`);
  const clean = (text) => sanitizeText(text, [key]);
  const say = (text) => err(clean(text) + '\n');
  const repo = resolve(options.repo);
  const git = (...args) => String(exec('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })).trim();
  const taskText = readFileSync(resolve(options.task), 'utf8');
  if (taskText.includes(key)) throw new Error('the task file contains the gateway key');
  const task = parseTask(taskText, options.task);
  const testCommand = options.test || task.testCommand;
  if (!testCommand) throw new Error('no test command: give --test or a fenced block under "## Test" in the task file');
  const baseSha = git('rev-parse', '--verify', `${options.base}^{commit}`);
  const localBranch = (() => { try { return git('rev-parse', '--verify', '--quiet', `refs/heads/${options.branch}`); } catch { return ''; } })();
  if (localBranch && localBranch !== baseSha) throw new Error(`local branch ${options.branch} exists at another commit`);
  const remoteLine = git('ls-remote', '--heads', 'origin', options.branch);
  if (remoteLine && remoteLine.split(/\s+/)[0] !== baseSha) throw new Error(`origin/${options.branch} exists at another commit; base the lane on it or pick a new branch`);
  const slug = githubSlug(git('remote', 'get-url', 'origin'));
  const identity = { name: git('config', 'user.name'), email: git('config', 'user.email') };

  const temp = mkdtempSync(join(tmpdir(), 'e2b-lane-'));
  const record = createRunRecord({
    runId: `${options.owner}-lane-${Date.now().toString(36)}`,
    taskId: task.issue,
    parentOwner: options.owner,
    provider: 'e2b',
    sourceRevision: baseSha,
    templateRevision: options.template,
    timeoutSeconds: Math.round(options.minutes * 60),
  });
  const lane = {
    agent: options.agent, agentVersion: options.agentVersion, model: options.model, taskFile: basename(options.task),
    taskSha256: createHash('sha256').update(taskText).digest('hex'), issue: task.issue, title: options.title || task.title,
    base: options.base, baseSha, branch: options.branch, repository: slug, credential: { env: options.keyEnv, last4: key.slice(-4) },
    installSeconds: null, agentSeconds: null, agentExit: null, committedBy: 'none', commits: 0, headSha: null, files: [],
    test: { command: testCommand }, routes: { requests: 0, byDeployment: {}, azureRequests: 0, errorResponses: 0, reportedCost: 0 },
    tokens: { input: 0, cachedInput: 0, output: 0, reportedCost: 0 }, keySpend: { before: null, after: null, delta: null },
    bundle: null, pr: { url: null, created: false, skipped: null }, agentSummary: '',
  };
  record.lane = lane;
  const writeRecord = () => {
    if (!options.runRecord) return;
    const text = clean(JSON.stringify(record, null, 2)) + '\n';
    if (text.includes(key)) throw new Error('run record would contain the gateway key');
    mkdirSync(dirname(resolve(options.runRecord)), { recursive: true });
    writeFileSync(resolve(options.runRecord), text);
  };

  let box;
  try {
    lane.keySpend.before = await keySpend(options.gatewayUrl, key, fetchImpl);
    const bundleFile = join(temp, 'src.bundle');
    git('bundle', 'create', '-q', bundleFile, options.base);
    box = await Sandbox.create(options.template, { timeoutMs: Math.round(options.minutes * 60000), metadata: { owner: options.owner, purpose: 'lane', lane: task.issue || 'none' } });
    record.resourceIds.sandboxId = box.sandboxId;
    say(`E2B sandbox ${box.sandboxId}: ${options.agent} on ${options.model}, base ${baseSha.slice(0, 12)}, limit ${options.minutes} minutes`);
    await box.files.write(`${HOME}/src.bundle`, createReadStream(bundleFile));
    await box.files.write(`${LANE}/prompt.md`, prompt({ task: taskText, branch: options.branch, base: options.base, baseSha, issue: task.issue }));
    await box.files.write(`${LANE}/relay.mjs`, readFileSync(join(HERE, 'e2b-lane-proxy.mjs'), 'utf8'));
    const setup = await runCommand(box, [
      `git init -q ${REPO}`,
      `git -C ${REPO} fetch -q --no-tags ${HOME}/src.bundle '+refs/*:refs/lane-base/*'`,
      `git -C ${REPO} checkout -q -B ${quote(options.branch)} ${baseSha}`,
      `git -C ${REPO} config user.name ${quote(identity.name)}`,
      `git -C ${REPO} config user.email ${quote(identity.email)}`,
      `git -C ${REPO} rev-parse HEAD`,
    ].join(' && '));
    if (setup.exitCode !== 0 || setup.stdout.trim().split('\n').pop() !== baseSha) throw new Error(`checkout failed: ${clean(setup.stderr || setup.stdout)}`);

    await box.commands.run(`node ${LANE}/relay.mjs`, { background: true, user: 'root', envs: { LANE_UPSTREAM: options.gatewayUrl, LANE_GATEWAY_KEY: key, LANE_ROUTE_LOG: `${LANE}/route.jsonl`, LANE_PORT: String(RELAY_PORT) } });
    const health = await runCommand(box, `for i in $(seq 1 50); do node -e "fetch('http://127.0.0.1:${RELAY_PORT}/lane-healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" && exit 0; sleep 0.2; done; exit 1`);
    if (health.exitCode !== 0) throw new Error('the gateway relay did not start');

    const plan = agentPlan({ agent: options.agent, model: options.model, version: options.agentVersion });
    let started = Date.now();
    const install = await runCommand(box, `test -x ${plan.bin} || (${plan.install})`, { timeoutMs: 10 * 60000 });
    lane.installSeconds = Math.round((Date.now() - started) / 1000);
    if (install.exitCode !== 0) throw new Error(`agent install failed: ${clean(install.stderr).slice(-500)}`);
    for (const [path, content] of plan.files) await box.files.write(path, content);

    say(`Agent installed in ${lane.installSeconds} s; running it.`);
    started = Date.now();
    const agentMs = Math.round((options.minutes - options.testMinutes - 3) * 60000);
    const run = await runCommand(box, `${plan.run} > ${LANE}/agent.out 2> ${LANE}/agent.err`, { timeoutMs: agentMs });
    lane.agentSeconds = Math.round((Date.now() - started) / 1000);
    lane.agentExit = run.timedOut ? 'timeout' : run.exitCode;
    const agentOut = await readText(box, `${LANE}/agent.out`);
    lane.tokens = agentUsage(options.agent, agentOut);
    lane.agentSummary = clean(lastAgentMessage(options.agent, agentOut, await readText(box, `${LANE}/agent-last.txt`)));
    if (lane.agentExit !== 0) say(`Agent exit ${lane.agentExit}: ${clean((await readText(box, `${LANE}/agent.err`)).slice(-800))}`);

    const agentCommits = Number((await runCommand(box, `git -C ${REPO} rev-list --count ${baseSha}..HEAD`)).stdout.trim() || 0);
    await box.files.write(`${LANE}/commit-message.txt`, `${task.issue ? `${task.issue}: ` : ''}${lane.title}\n\nCommitted by the lane runner: the agent left these changes uncommitted.\n`);
    const leftover = await runCommand(box, `cd ${REPO} && if [ -n "$(git status --porcelain)" ]; then git add -A && git commit -q -F ${LANE}/commit-message.txt && echo committed; fi`);
    const runnerCommitted = leftover.stdout.includes('committed');
    lane.committedBy = agentCommits > 0 ? (runnerCommitted ? 'agent and runner' : 'agent') : (runnerCommitted ? 'runner' : 'none');

    say('Running the test command.');
    started = Date.now();
    const test = await runCommand(box, `cd ${REPO} && (${testCommand}) > ${LANE}/test.out 2>&1`, { timeoutMs: Math.round(options.testMinutes * 60000) });
    const testOut = clean(await readText(box, `${LANE}/test.out`));
    lane.test = { command: testCommand, seconds: Math.round((Date.now() - started) / 1000), ...summarizeTests(testOut, test.timedOut ? 'timeout' : test.exitCode) };
    out(testOut.split('\n').slice(-25).join('\n') + '\n');

    lane.commits = Number((await runCommand(box, `git -C ${REPO} rev-list --count ${baseSha}..HEAD`)).stdout.trim() || 0);
    lane.headSha = (await runCommand(box, `git -C ${REPO} rev-parse HEAD`)).stdout.trim();
    lane.files = (await runCommand(box, `git -C ${REPO} diff --name-only ${baseSha}..HEAD`)).stdout.trim().split('\n').filter(Boolean);
    lane.routes = summarizeRoutes(await readText(box, `${LANE}/route.jsonl`));
    if (lane.commits > 0) {
      const made = await runCommand(box, `git -C ${REPO} bundle create -q ${LANE}/lane.bundle refs/heads/${options.branch} ^${baseSha} && git -C ${REPO} bundle verify -q ${LANE}/lane.bundle`);
      if (made.exitCode !== 0) throw new Error(`bundle failed: ${clean(made.stderr)}`);
      lane.bundle = await downloadVerified(box, `${LANE}/lane.bundle`, join(temp, 'lane.bundle'));
      record.artifactManifest.push({ remotePath: `${LANE}/lane.bundle`, localPath: null, ...lane.bundle, verified: true });
      record.exportState = { status: 'completed', checkpointPath: options.runRecord || null, error: null };
    } else record.exportState = { status: 'completed', checkpointPath: options.runRecord || null, error: 'no commits to export' };
  } finally {
    if (box) {
      reconcileCleanup(record, { requested: true, providerConfirmed: false, state: 'delete_requested' });
      try { await box.kill(); reconcileCleanup(record, { requested: true, providerConfirmed: true, guestStopped: true, state: 'deleted' }); }
      catch (error) { say(`Sandbox cleanup failed: ${error.message}`); }
    }
  }

  try {
    lane.keySpend.after = await keySpend(options.gatewayUrl, key, fetchImpl);
    if (lane.keySpend.before !== null && lane.keySpend.after !== null) lane.keySpend.delta = Math.round((lane.keySpend.after - lane.keySpend.before) * 1e6) / 1e6;
    if (!lane.bundle) lane.pr.skipped = 'no commits';
    else {
      const local = join(temp, 'lane.bundle');
      git('fetch', '-q', '--no-tags', local, `refs/heads/${options.branch}:refs/heads/${options.branch}`);
      if (git('rev-parse', `refs/heads/${options.branch}`) !== lane.headSha) throw new Error('fetched branch does not match the sandbox head');
      if (!options.pr) lane.pr.skipped = '--no-pr';
      else if (!lane.test.ok && !options.publishOnTestFailure) lane.pr.skipped = 'tests failed; branch kept locally, not pushed';
      else {
        git('push', '-q', '-u', 'origin', `refs/heads/${options.branch}:refs/heads/${options.branch}`);
        const gh = (...args) => String(exec('gh', args, { encoding: 'utf8', windowsHide: true })).trim();
        const existing = gh('pr', 'list', '--repo', slug, '--head', options.branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url // ""');
        if (existing) lane.pr.url = existing;
        else {
          const bodyFile = join(temp, 'pr-body.md');
          const body = clean(prBody(lane));
          if (body.includes(key)) throw new Error('pull request body would contain the gateway key');
          writeFileSync(bodyFile, body);
          const title = `${task.issue && !lane.title.includes(task.issue) ? `${task.issue}: ` : ''}${lane.title}`;
          lane.pr.url = gh('pr', 'create', '--repo', slug, '--draft', '--base', options.prBase || options.base.replace(/^origin\//, ''), '--head', options.branch, '--title', title, '--body-file', bodyFile).split('\n').pop();
          lane.pr.created = true;
        }
      }
    }
  } finally {
    writeRecord();
    rmSync(temp, { recursive: true, force: true });
  }
  out(clean(`lane ${lane.issue || lane.taskFile}: agent ${lane.agent}/${lane.model} exit ${lane.agentExit}, commits ${lane.commits} (${lane.committedBy}), tests ${lane.test.ok ? 'passed' : 'FAILED'} (${lane.test.summary}), requests ${lane.routes.requests} via ${Object.keys(lane.routes.byDeployment).join(', ') || 'none'}, azure ${lane.routes.azureRequests}, key spend ${lane.keySpend.delta ?? 'unknown'}, PR ${lane.pr.url || lane.pr.skipped}\n`));
  return lane.test.ok && lane.commits > 0 ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  (async () => {
    const options = parseArgs(process.argv.slice(2));
    if (!process.env.E2B_API_KEY) throw new Error('E2B_API_KEY is not set');
    return runLane(options, { Sandbox: loadSdk().Sandbox });
  })().then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`${sanitizeText(error.message, [process.env.AGENTHUB_BUILDER_KEY])}\n`); process.exitCode = 2; });
}
