import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { main, parseDoctorArgs, UsageError } from '../../src/doctor/cli.js';
import { runDoctor } from '../../src/doctor/doctor.js';
import { renderMarkdown, renderText } from '../../src/doctor/render.js';
import { fake, makeHome } from './fixtures.mjs';

const homes = [];
after(() => homes.forEach((h) => h.cleanup()));

/** A home with one finding of each common kind, using fake credentials. */
function brokenHome() {
  const h = makeHome();
  homes.push(h);
  h.write('.cursor/mcp.json', {
    mcpServers: {
      gh: { command: 'npx', args: ['-y', 'some-pkg@latest'], env: { GITHUB_TOKEN: fake.github } },
      web: { url: 'http://example.test/mcp' },
      'a|b': { command: 'definitely-not-installed-cmd' },
    },
  });
  h.command('npx');
  h.write('.claude/skills/bad/SKILL.md', 'no frontmatter here\n');
  h.write('.claude/CLAUDE.md', '# rules\n');
  h.write('.cursor/rules/one.mdc', '# rule\n');
  return h;
}
const run = (h, extra = {}) => runDoctor({ home: h.home, env: h.env(), registry: false, ...extra });
const fixOf = (report, code) => report.findings.find((f) => f.code === code).fix;

test('every finding carries a fix, and fixes name the file and the edit', async () => {
  const h = brokenHome();
  const report = await run(h);
  assert.ok(report.findings.length >= 5);
  for (const finding of report.findings) {
    assert.ok(finding.fix && finding.fix.length > 20, `${finding.code} has no concrete fix`);
  }
  const secret = report.findings.find((f) => f.code === 'MCP_INLINE_SECRET');
  assert.ok(secret.fix.includes(secret.path), 'secret fix names the config file');
  assert.match(secret.fix, /env\.GITHUB_TOKEN/);
  assert.match(secret.fix, /environment variable/);
  assert.match(secret.fix, /rotate/);
  assert.match(fixOf(report, 'MCP_PLAINTEXT_REMOTE'), /from http:\/\/ to https:\/\//);
  const frontmatter = report.findings.find((f) => f.code === 'SKILL_FRONTMATTER');
  assert.ok(frontmatter.fix.includes(frontmatter.path));
  assert.match(frontmatter.fix, /name: bad/);
  const missing = report.findings.find((f) => f.code === 'MCP_COMMAND_NOT_FOUND');
  assert.match(missing.fix, /definitely-not-installed-cmd/);
  assert.ok(missing.fix.includes(missing.path));
  assert.match(fixOf(report, 'MCP_UNPINNED_PACKAGE'), /some-pkg@<version>/);
});

test('fixes never contain secret values or maintainer-specific text', async () => {
  const h = brokenHome();
  const report = await run(h);
  const all = JSON.stringify(report.findings.map((f) => f.fix)).split(JSON.stringify(h.home).slice(1, -1)).join('<home>');
  for (const value of Object.values(fake)) assert.ok(!all.includes(value));
  assert.doesNotMatch(all, /Sarosh|SaroshHussain|shmindmaster|MahumTech|C:\\Repos/i);
});

test('unreadable config fix names the file', async () => {
  const h = makeHome();
  homes.push(h);
  h.write('.cursor/mcp.json', '{ "mcpServers": { oops }');
  const report = await run(h);
  const finding = report.findings.find((f) => f.code === 'MCP_CONFIG_UNREADABLE');
  assert.ok(finding.fix.includes(finding.path));
  assert.match(finding.fix, /syntax error/);
});

test('text output prints fixes for info findings too', async () => {
  const h = brokenHome();
  const report = await run(h);
  const text = renderText(report, { verbose: true });
  assert.match(text, /fix: In .*change the args of 'gh' to pin an exact version/);
});

test('--format markdown parses; --json and --format json agree; bad values fail', () => {
  assert.equal(parseDoctorArgs(['--format', 'markdown']).format, 'markdown');
  assert.equal(parseDoctorArgs(['--format=md']).format, 'markdown');
  assert.equal(parseDoctorArgs(['--format', 'json']).format, 'json');
  assert.equal(parseDoctorArgs(['--json']).format, 'json');
  assert.equal(parseDoctorArgs([]).format, 'text');
  assert.throws(() => parseDoctorArgs(['--format', 'yaml']), UsageError);
  assert.throws(() => parseDoctorArgs(['--format']), UsageError);
});
test('--timeout validates whole ms within the timer range', () => {
  assert.equal(parseDoctorArgs(['--timeout', '5000']).timeout, 5000);
  assert.equal(parseDoctorArgs(['--timeout=5000']).timeout, 5000);
  for (const bad of ['0', '-1', '0.5', '1e12', 'abc', '']) {
    assert.throws(() => parseDoctorArgs(['--timeout', bad]), UsageError);
  }
  assert.throws(() => parseDoctorArgs(['--timeout']), UsageError);
});

test('markdown report has headline counts, grouped findings, an agent table and the context method', async () => {
  const h = brokenHome();
  const report = await run(h);
  const md = renderMarkdown(report);
  assert.match(md, /^# AgentHub doctor \d+\.\d+\.\d+/);
  assert.match(md, /\*\*\d+ agents?\*\* · \*\*\d+ MCP servers?\*\* · \*\*\d+ skills?\*\*/);
  assert.match(md, /Findings: \*\*2 high\*\* · \*\*\d+ warn\*\* · \*\*\d+ info\*\*/);
  const high = md.indexOf('### High (2)');
  const warn = md.indexOf('### Warnings');
  const info = md.indexOf('### Info');
  assert.ok(high > 0 && warn > high && info > warn, 'severity groups appear in order');
  assert.match(md, /\| Agent \| MCP servers \| Skills \| Instructions \| High \| Warn \|/);
  assert.match(md, /\| Claude Code \| 0 \| 1 \|/);
  assert.match(md, /## Context cost/);
  assert.ok(md.includes(`Method: ${report.summary.alwaysOnContext.method}.`));
  assert.ok(md.includes('Estimated tokens'));
  for (const value of Object.values(fake)) assert.ok(!md.includes(value));
  assert.ok(!md.includes(h.home), 'home directory is shown as ~');
});

test('markdown tables stay well formed: pipes in cells are escaped', async () => {
  const h = brokenHome();
  const md = renderMarkdown(await run(h));
  const rows = md.split(String.fromCharCode(10)).filter((l) => l.startsWith('| `MCP_COMMAND_NOT_FOUND`'));
  assert.equal(rows.length, 1);
  assert.match(rows[0], /'a\\\|b'/);
  const unescaped = (line) => line.replace(/\\\|/g, '').split('|').length;
  const header = md.split('\n').find((l) => l.startsWith('| Code | Agents'));
  assert.equal(unescaped(rows[0]), unescaped(header));
});

test('markdown for a home with no agents says so', async () => {
  const h = makeHome();
  homes.push(h);
  const md = renderMarkdown(await run(h));
  assert.match(md, /No findings\./);
  assert.match(md, /No coding agents found/);
});

test('cli writes markdown to stdout and keeps --json working', async () => {
  const h = brokenHome();
  const capture = () => {
    let out = '';
    return { stream: { write: (s) => { out += s; return true; }, isTTY: false }, get: () => out };
  };
  const md = capture();
  const code = await main(['--home', h.home, '--no-registry', '--format', 'markdown'], { stdout: md.stream, stderr: capture().stream, env: h.env() });
  assert.equal(code, 0);
  assert.match(md.get(), /^# AgentHub doctor/);
  const json = capture();
  await main(['--home', h.home, '--no-registry', '--json'], { stdout: json.stream, stderr: capture().stream, env: h.env() });
  const parsed = JSON.parse(json.get());
  assert.equal(parsed.tool, 'agenthub doctor');
  const alias = capture();
  await main(['--home', h.home, '--no-registry', '--format', 'json'], { stdout: alias.stream, stderr: capture().stream, env: h.env() });
  assert.deepEqual(JSON.parse(alias.get()).summary, parsed.summary);
  const help = capture();
  await main(['--help'], { stdout: help.stream });
  assert.match(help.get(), /--format <name>/);
});
