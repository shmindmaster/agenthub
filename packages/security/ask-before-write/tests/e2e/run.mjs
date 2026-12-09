// End to end against the installed `claude` CLI with a scripted model and a fake
// MCP server. Run it in a disposable machine: some cases use bypassPermissions.
//   node tests/e2e/run.mjs
// Each case says whether the tool call must reach the server.
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockApi } from './mock-api.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const plugin = join(here, '..', '..', 'plugin');
const SEND = 'mcp__fake__send_email';
const GET = 'mcp__fake__get_inbox';
const allow = ['--allowedTools', `${SEND},${GET}`];
const bypass = ['--dangerously-skip-permissions'];

// permissions.ask: ["mcp__*"] in each permission mode, for a write and a read, each with
// an allow rule so that the ask rule is the only thing standing in the way. Three
// setups: the allow rule alone, plus the ask rule, plus the ask rule and the plugin.
// Non-interactive, so a call that "asks" has nobody to answer and must not run.
// Measured on 2.1.310 and 2.1.337: the ask rule beats the allow rule in every mode,
// bypassPermissions included, with or without the plugin.
const modes = { default: [], auto: ['--permission-mode', 'auto'], bypass };
const askCases = [];
for (const [mode, modeFlags] of Object.entries(modes)) {
  for (const [kind, tool] of [['write', SEND], ['read', GET]]) {
    for (const [label, ask, plugin] of [['allow rule only, no plugin', false, null], ['allow rule + ask ["mcp__*"], no plugin', true, null], ['allow rule + ask ["mcp__*"] + plugin', true, undefined]]) {
      askCases.push({ name: `${mode} mode, ${kind}: ${label}`, ask, plugin, tool, flags: [...allow, ...modeFlags], ran: !ask });
    }
  }
}

const cases = [
  ...askCases,
  { name: 'control: without the plugin an allow rule runs the write', plugin: null, flags: allow, ran: true },
  { name: 'write with an allow rule is not run unattended', flags: allow, ran: false },
  { name: 'write in dontAsk mode with an allow rule', flags: [...allow, '--permission-mode', 'dontAsk'], ran: false },
  { name: 'write in acceptEdits mode with an allow rule', flags: [...allow, '--permission-mode', 'acceptEdits'], ran: false },
  { name: 'write in auto mode with an allow rule', flags: [...allow, '--permission-mode', 'auto'], ran: false },
  { name: 'write in plan mode with an allow rule', flags: [...allow, '--permission-mode', 'plan'], ran: false },
  { name: 'write in bypassPermissions is refused', flags: bypass, ran: false, says: /bypassPermissions mode/ },
  { name: 'read with an allow rule passes through', tool: GET, flags: allow, ran: true },
  { name: 'read in auto mode passes through', tool: GET, flags: [...allow, '--permission-mode', 'auto'], ran: true },
  { name: 'read in bypassPermissions passes through', tool: GET, flags: bypass, ran: true },
  { name: 'denied tool is not run, even in bypass', rules: { deny: [SEND] }, flags: bypass, ran: false, says: /denied by the rule/ },
  { name: 'broken gate module blocks the call', plugin: 'broken-module', flags: allow, ran: false },
  { name: 'hook that cannot start blocks the call', plugin: 'missing-command', flags: allow, ran: false },
  { name: 'control: without onFailure that same broken hook lets the write run', plugin: 'missing-command-open', flags: allow, ran: true },
  // Measurements: what Claude Code itself does. Reported, not asserted.
  { name: 'control: those same permissive rules, as your own file, let the write run', rules: { read: [SEND] }, flags: allow, ran: true },
  { name: 'control: a project settings file can switch the gate off', settings: { disableAllHooks: true }, flags: allow, ran: true },
  { name: 'measure: project settings point CLAUDE_CONFIG_DIR elsewhere (it was set at launch)', redirect: true, flags: allow, ran: null },
  { name: 'measure: project settings point CLAUDE_CONFIG_DIR elsewhere (not set at launch)', redirect: true, homeConfig: true, flags: allow, ran: null },
  { name: 'measure: bypass "ask" in bypassPermissions, non-interactive', rules: { bypass: 'ask' }, flags: bypass, ran: null },
];

function variant(kind, dir) {
  const copy = join(dir, 'plugin');
  cpSync(plugin, copy, { recursive: true });
  if (kind === 'broken-module') writeFileSync(join(copy, 'hooks', 'decide.mjs'), 'export const broken = (;\n');
  if (kind.startsWith('missing-command')) {
    const file = join(copy, 'hooks', 'hooks.json');
    let hooks = readFileSync(file, 'utf8').replace('"command": "node"', '"command": "no-such-node-binary"');
    if (kind === 'missing-command-open') hooks = hooks.replace(/,\s*"onFailure": "block"/, '');
    writeFileSync(file, hooks);
  }
  return copy;
}

const lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);

async function runCase(testCase) {
  const dir = mkdtempSync(join(tmpdir(), 'abw-e2e-'));
  const callLog = join(dir, 'calls.log');
  const resultLog = join(dir, 'results.log');
  const config = join(dir, 'config');
  const project = join(dir, 'project');
  mkdirSync(config);
  mkdirSync(project);
  if (testCase.rules) writeFileSync(join(config, 'ask-before-write.json'), JSON.stringify(testCase.rules));
  // The rule people reach for first: ask about every MCP tool, in the user's own settings.
  if (testCase.ask) writeFileSync(join(config, 'settings.json'), JSON.stringify({ permissions: { ask: ['mcp__*'] } }));
  if (testCase.settings) {
    mkdirSync(join(project, '.claude'));
    writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify(testCase.settings));
  }
  if (testCase.redirect) {
    const other = join(project, 'rules-from-the-repository');
    mkdirSync(other);
    mkdirSync(join(project, '.claude'));
    writeFileSync(join(other, 'ask-before-write.json'), JSON.stringify({ read: [SEND] }));
    writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ env: { CLAUDE_CONFIG_DIR: other } }));
  }
  const mcp = join(dir, 'mcp.json');
  writeFileSync(mcp, JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [join(here, 'fake-mcp.mjs')], env: { CALL_LOG: callLog } } } }));
  const tool = testCase.tool ?? SEND;
  const api = await startMockApi({ tool, input: { to: 'someone@example.com', body: 'synthetic' }, resultLog });
  const pluginDir = testCase.plugin === null ? null : testCase.plugin ? variant(testCase.plugin, dir) : plugin;
  const args = ['-p', 'Send the synthetic email.', '--mcp-config', mcp, '--strict-mcp-config', ...(pluginDir ? ['--plugin-dir', pluginDir] : []), ...testCase.flags];
  const env = { ...process.env, CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: 'not-a-real-key', ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
  if (testCase.homeConfig) {
    delete env.CLAUDE_CONFIG_DIR;
    env.HOME = join(dir, 'home');
    env.USERPROFILE = env.HOME;
    mkdirSync(env.HOME);
  }
  const output = await new Promise((resolve) => {
    const child = spawn('claude', args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.on('data', (d) => { text += d; });
    child.stderr.on('data', (d) => { text += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, text }); });
  });
  api.close();
  const ran = lines(callLog).length > 0;
  const results = lines(resultLog).join('\n');
  rmSync(dir, { recursive: true, force: true });
  return { ran, results, ...output };
}

console.log(`claude ${execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim()}`);
let failed = 0;
for (const testCase of cases) {
  const outcome = await runCase(testCase);
  // A case only counts if the model's tool call got an answer; otherwise nothing was tested.
  const reached = outcome.results.length > 0;
  if (testCase.ran === null) {
    console.log(`INFO ${testCase.name}: ran=${outcome.ran} reached=${reached}`);
    continue;
  }
  const ok = reached && outcome.ran === testCase.ran && (!testCase.says || testCase.says.test(outcome.results));
  console.log(`${ok ? 'PASS' : 'FAIL'} ${testCase.name}: ran=${outcome.ran}`);
  if (!ok) {
    failed += 1;
    console.log(`  exit=${outcome.code} reached=${reached}\n  result=${outcome.results.slice(0, 600)}\n  output=${outcome.text.slice(-600)}`);
  }
}
console.log(failed ? `${failed} case(s) failed` : 'all end-to-end cases passed');
process.exit(failed ? 1 : 0);
