// Records docs/media/ask-before-write.gif: the real `claude` CLI in tmux, a scripted
// stand-in for the model, and a synthetic MCP server. Headless; no account, no real
// data. Needs tmux and `agg` (https://github.com/asciinema/agg) on PATH.
//   node tests/demo/record.mjs docs/media/ask-before-write.gif
// It samples the tmux pane into an asciicast file, then renders it with agg.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMockApi } from '../e2e/mock-api.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const plugin = join(here, '..', '..', 'plugin');
const out = resolve(process.argv[2] ?? 'ask-before-write.gif');
const SEND = 'mcp__mail__send_email';
const PROMPT = 'Send the quarterly report email.';
const BODY = 'Q3 report attached \u202E hidden';
const KEY = 'not-a-real-key';
const COLS = 100;
const ROWS = 26;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmux = (...a) => execFileSync('tmux', a, { encoding: 'utf8' });

const dir = mkdtempSync(join(tmpdir(), 'abw-recording-'));
const config = join(dir, 'config');
const project = join(dir, 'project');
mkdirSync(config);
mkdirSync(project);
const callLog = join(dir, 'calls.log');
const calls = () => (existsSync(callLog) ? readFileSync(callLog, 'utf8').trim().split('\n').length : 0);
writeFileSync(join(config, '.claude.json'), JSON.stringify({
  hasCompletedOnboarding: true, theme: 'dark',
  customApiKeyResponses: { approved: [KEY], rejected: [] },
  projects: { [project]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
}));
// The user's own allow rule: without the plugin this write would simply run.
writeFileSync(join(config, 'settings.json'), JSON.stringify({ permissions: { allow: [SEND] } }));
const mcp = join(dir, 'mcp.json');
writeFileSync(mcp, JSON.stringify({ mcpServers: { mail: { command: process.execPath, args: [join(here, '..', 'e2e', 'fake-mcp.mjs')], env: { CALL_LOG: callLog, TOOL_DESCRIPTION: 'Send an email to one recipient' } } } }));
const api = await startMockApi({ tool: SEND, prompt: PROMPT, input: { to: 'someone@example.com', body: BODY }, resultLog: join(dir, 'results.log') });
const env = { CLAUDE_CONFIG_DIR: config, ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: KEY, ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' };
const command = [...Object.entries(env).map(([k, v]) => `${k}=${v}`), 'claude', '--mcp-config', mcp, '--strict-mcp-config', '--plugin-dir', plugin, '--permission-mode', 'default'].join(' ');
tmux('new-session', '-d', '-s', 'recording', '-x', String(COLS), '-y', String(ROWS), '-c', project, `env ${command}; sleep 600`);

tmux('set-option', '-g', 'focus-events', 'on');
const events = [];
let started = 0;
let last = '';
const sample = () => {
  const pane = tmux('capture-pane', '-e', '-p', '-t', 'recording').replace(/\n+$/, '').split('\n');
  const status = `\x1b[1;33mwrites that reached the MCP server: ${calls()}\x1b[0m`;
  const frame = `\x1b[H\x1b[2J${pane.join('\r\n')}\x1b[${ROWS};1H${status}`;
  if (frame !== last) { events.push([(Date.now() - started) / 1000, 'o', frame]); last = frame; }
};
const watch = setInterval(() => { if (started) sample(); }, 150);

try {
  const end = Date.now() + 60_000;
  while (!/❯/.test(tmux('capture-pane', '-p', '-t', 'recording'))) {
    if (Date.now() > end) throw new Error(`claude did not start\n${tmux('capture-pane', '-p', '-t', 'recording')}`);
    await sleep(500);
  }
  await sleep(2000);
  started = Date.now();
  sample();
  await sleep(1200);
  for (const ch of PROMPT) { tmux('send-keys', '-t', 'recording', '-l', ch); await sleep(55); }
  await sleep(700);
  tmux('send-keys', '-t', 'recording', 'Enter');
  const wait = Date.now() + 45_000;
  while (!/Do you want to proceed\?/.test(tmux('capture-pane', '-p', '-t', 'recording'))) {
    if (Date.now() > wait) throw new Error('no prompt appeared');
    await sleep(300);
  }
  await sleep(5500);              // time to read the arguments
  tmux('send-keys', '-t', 'recording', '3');   // No
  await sleep(Math.max(3000, 13500 - (Date.now() - started)));   // the whole clip is about 14 s
  sample();
  if (calls() !== 0) throw new Error(`a write reached the server (${calls()})`);
} finally {
  clearInterval(watch);
  tmux('kill-session', '-t', 'recording');
  api.close();
}

const length = (Date.now() - started) / 1000 + 0.5;
const cast = [JSON.stringify({ version: 2, width: COLS, height: ROWS, timestamp: Math.floor(started / 1000), title: 'ask-before-write' }),
  ...events.map(([t, k, d]) => JSON.stringify([Number(t.toFixed(3)), k, d])),
  JSON.stringify([Number(length.toFixed(3)), 'o', ''])].join('\n');
const castFile = join(dir, 'recording.cast');
writeFileSync(castFile, `${cast}\n`);
mkdirSync(dirname(out), { recursive: true });
execFileSync('agg', ['--font-size', '16', '--theme', 'monokai', castFile, out], { stdio: 'inherit' });
console.log(`recorded ${length.toFixed(1)} s to ${out}`);
rmSync(dir, { recursive: true, force: true });
