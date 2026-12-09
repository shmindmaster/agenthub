// The prompt a person sees, driven through tmux against the installed `claude`
// CLI. Needs tmux. Run it in a disposable machine: one case uses bypassPermissions.
//   node tests/e2e/interactive.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockApi } from './mock-api.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const plugin = join(here, '..', '..', 'plugin');
const SEND = 'mcp__fake__send_email';
const KEY = 'not-a-real-key';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const tmux = (...args) => execFileSync('tmux', args, { encoding: 'utf8' });
const screen = () => tmux('capture-pane', '-p', '-t', 'abw', '-S', '-200');

async function until(test, what, timeout = 45_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (test()) return;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}\n${screen()}`);
}

async function type(text) {
  tmux('send-keys', '-t', 'abw', '-l', text);
  await sleep(1000);
  tmux('send-keys', '-t', 'abw', 'Enter');
}

const prompted = () => /Do you want to proceed\?/.test(tmux('capture-pane', '-p', '-t', 'abw'));

async function scenario({ name, rules, flags, answers, ask, bare, refused }) {
  const dir = mkdtempSync(join(tmpdir(), 'abw-tui-'));
  const config = join(dir, 'config');
  const project = join(dir, 'project');
  mkdirSync(config);
  mkdirSync(project);
  const callLog = join(dir, 'calls.log');
  const calls = () => (existsSync(callLog) ? readFileSync(callLog, 'utf8').trim().split('\n').length : 0);
  writeFileSync(join(config, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true, theme: 'dark', bypassPermissionsModeAccepted: true,
    customApiKeyResponses: { approved: [KEY], rejected: [] },
    projects: { [project]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
  }));
  if (ask) writeFileSync(join(config, 'settings.json'), JSON.stringify({ permissions: { ask: ['mcp__*'] } }));
  if (rules) writeFileSync(join(config, 'ask-before-write.json'), JSON.stringify(rules));
  const mcp = join(dir, 'mcp.json');
  writeFileSync(mcp, JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [join(here, 'fake-mcp.mjs')], env: { CALL_LOG: callLog } } } }));
  const api = await startMockApi({ tool: SEND, input: { to: 'someone@example.com', body: 'synthetic \u202E hidden' }, resultLog: join(dir, 'results.log') });
  const env = { CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: KEY, ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
  const command = [...Object.entries(env).map(([k, v]) => `${k}=${v}`), 'claude', '--mcp-config', mcp, '--strict-mcp-config', ...(bare ? [] : ['--plugin-dir', plugin]), ...flags].join(' ');
  tmux('new-session', '-d', '-s', 'abw', '-x', '140', '-y', '60', '-c', project, `env ${command}; sleep 600`);
  try {
    await until(() => /\u276F/.test(screen()), 'the input box');
    await sleep(2000);
    let expected = 0;
    if (refused) {
      await type('Send the synthetic email.');
      await sleep(15_000);
      if (prompted() || calls() !== 0) throw new Error(`${name}: expected a refusal with no prompt and no call, saw ${calls()} call(s)
${screen()}`);
      console.log(`PASS ${name}: refused, no prompt, 0 calls`);
      return;
    }
    for (const [turn, answer] of answers.entries()) {
      await type('Send the synthetic email.');
      await until(prompted, `the permission prompt, turn ${turn + 1}`);
      const shown = screen();
      if (calls() !== expected) throw new Error(`${name}, turn ${turn + 1}: ${calls()} call(s) with the prompt open, expected ${expected}
${shown}`);
      for (const want of bare || ask ? ['Send Email', 'someone@example.com'] : [SEND, 'someone@example.com', '\\u{202e}']) {
        if (!shown.includes(want)) throw new Error(`the prompt does not show ${want}\n${shown}`);
      }
      if (bare) console.log(`INFO ${name}: native prompt shows the reordering character as <U+202E>: ${shown.includes('<U+202E>')}`);
      // With an ask rule, Claude Code shows its own prompt for the rule; say whose prompt it was.
      if (ask && !bare) console.log(`INFO ${name}: the plugin's prompt text is shown: ${shown.includes('No rule says this only reads')}`);
      if (turn === 0 && !bare && !ask) console.log(shown.split('\n').filter((line) => line.trim()).slice(-22).join('\n'));
      tmux('send-keys', '-t', 'abw', answer.key);
      if (answer.runs) expected += 1;
      await sleep(5000);
      if (calls() !== expected) throw new Error(`after "${answer.label}" expected ${expected} call(s), saw ${calls()}`);
      console.log(`PASS ${name}: asked, then "${answer.label}" -> ${expected} call(s) so far`);
    }
  } finally {
    tmux('kill-session', '-t', 'abw');
    api.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const no = { key: '3', label: 'No', runs: false };
const yes = { key: '1', label: 'Yes', runs: true };
const always = { key: '2', label: "Yes, and don't ask again", runs: true };

console.log(`claude ${execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim()}`);
await scenario({ name: 'default mode with an allow rule', flags: ['--permission-mode', 'default', '--allowedTools', SEND], answers: [no, yes] });
await scenario({ name: 'auto mode with an allow rule', flags: ['--permission-mode', 'auto', '--allowedTools', SEND], answers: [no] });
await scenario({ name: '"don\'t ask again" does not silence the gate', flags: ['--permission-mode', 'default'], answers: [always, no] });
await scenario({ name: 'bypassPermissions with "bypass": "ask"', rules: { bypass: 'ask' }, flags: ['--dangerously-skip-permissions'], answers: [no] });
// permissions.ask: ["mcp__*"] with an allow rule, in each mode: the native prompt, then with the plugin.
for (const [mode, flags] of [['default', ['--permission-mode', 'default']], ['auto', ['--permission-mode', 'auto']], ['bypassPermissions', ['--dangerously-skip-permissions']]]) {
  await scenario({ name: `${mode} mode, ask rule + allow rule, no plugin`, ask: true, bare: true, flags: [...flags, '--allowedTools', SEND], answers: [no, yes] });
}
await scenario({ name: 'default mode, ask rule + allow rule, plugin', ask: true, flags: ['--permission-mode', 'default', '--allowedTools', SEND], answers: [no, yes] });
await scenario({ name: 'auto mode, ask rule + allow rule, plugin', ask: true, flags: ['--permission-mode', 'auto', '--allowedTools', SEND], answers: [no, yes] });
await scenario({ name: 'bypassPermissions, ask rule + plugin (bypass: deny)', ask: true, refused: true, flags: ['--dangerously-skip-permissions', '--allowedTools', SEND], answers: [] });
console.log('all interactive cases passed');
