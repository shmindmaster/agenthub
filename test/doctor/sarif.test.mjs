import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, parseDoctorArgs } from '../../src/doctor/cli.js';
import { runDoctor } from '../../src/doctor/doctor.js';
import { renderSarif } from '../../src/doctor/sarif.js';
import { fake, makeHome } from './fixtures.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const homes = [];
after(() => homes.forEach((h) => h.cleanup()));

/** A project directory with findings of each severity, plus a separate fake home. */
function project() {
  const h = makeHome();
  homes.push(h);
  h.write('.mcp.json', {
    mcpServers: {
      gh: { command: 'npx', args: ['-y', 'some-pkg@latest'], env: { GITHUB_TOKEN: fake.github } },
      web: { url: 'http://example.test/mcp' },
      gone: { command: 'definitely-not-installed-cmd' },
    },
  });
  h.command('npx');
  h.write('.cursor/mcp.json', { mcpServers: { ok: { command: 'npx', args: ['pkg@1.0.0'] } } });
  h.write('.claude/skills/bad/SKILL.md', 'no frontmatter\n');
  h.write('AGENTS.md', '# Rules\n');
  return h;
}
const run = (h, extra = {}) => runDoctor({ project: h.home, env: h.env(), ...extra });
const sarifOf = async (h, extra) => JSON.parse(renderSarif(await run(h, extra)));

test('SARIF has the 2.1.0 envelope, one rule per code and mapped levels', async () => {
  const h = project();
  const report = await run(h);
  const sarif = JSON.parse(renderSarif(report));
  assert.equal(sarif.$schema, 'https://json.schemastore.org/sarif-2.1.0.json');
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs.length, 1);
  const { driver } = sarif.runs[0].tool;
  assert.equal(driver.name, 'agenthub doctor');
  assert.equal(driver.version, report.version);
  const ids = driver.rules.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, 'rule ids are unique');
  assert.deepEqual([...ids].sort(), [...new Set(report.findings.map((f) => f.code))].sort());
  const results = sarif.runs[0].results;
  assert.equal(results.length, report.findings.length);
  const levels = { high: 'error', warn: 'warning', info: 'note' };
  results.forEach((result, i) => {
    assert.equal(result.level, levels[report.findings[i].severity]);
    assert.equal(driver.rules[result.ruleIndex].id, result.ruleId);
    assert.ok(result.message.text.includes('Fix: '), `${result.ruleId} message carries the fix`);
  });
  for (const level of ['error', 'warning', 'note']) assert.ok(results.some((r) => r.level === level), `has a ${level} result`);
  const secret = results.find((r) => r.ruleId === 'MCP_INLINE_SECRET');
  assert.equal(secret.level, 'error');
  assert.match(secret.message.text, /env\.GITHUB_TOKEN/);
  assert.ok(driver.rules.find((r) => r.id === 'MCP_INLINE_SECRET').properties.tags.includes('security'));
});

test('locations are project-relative, never absolute, and never leak the home path or secrets', async () => {
  const h = project();
  const text = renderSarif(await run(h));
  const sarif = JSON.parse(text);
  const uris = sarif.runs[0].results.map((r) => r.locations[0].physicalLocation.artifactLocation.uri);
  for (const uri of uris) {
    assert.ok(!/^([a-z]:|\/|\\|file:)/i.test(uri), `${uri} is relative`);
    assert.ok(!uri.includes('\\'), `${uri} uses forward slashes`);
    assert.ok(!uri.includes('..'));
  }
  assert.ok(uris.includes('.mcp.json'));
  assert.ok(uris.includes('.claude/skills/bad/SKILL.md'));
  const everywhere = text.replace(/\\\\/g, '/');
  assert.ok(!everywhere.includes(h.home.replace(/\\/g, '/')), 'no absolute project path anywhere in the SARIF');
  for (const value of Object.values(fake)) assert.ok(!text.includes(value), 'no secret value');
  assert.doesNotMatch(text, /SaroshHussain|Users[\\/]/i);
});

test('findings with no config file use a fixed fallback location', () => {
  const report = {
    version: '9.9.9',
    platform: 'linux',
    scope: 'home',
    home: '/home/someone',
    findings: [
      { severity: 'info', code: 'DRIFT_INSTRUCTIONS', hosts: ['a', 'b'], subject: 'global instructions', message: 'Differ.', fix: 'Make them match.' },
      { severity: 'warn', code: 'MCP_CONFIG_UNREADABLE', hosts: ['a'], subject: '/home/someone/.cursor/mcp.json', message: 'Bad: /home/someone/.cursor/mcp.json', fix: 'Edit /home/someone/.cursor/mcp.json', path: '/home/someone/.cursor/mcp.json' },
      { severity: 'warn', code: 'MCP_CONFIG_UNREADABLE', hosts: ['a'], subject: '/srv/app/.mcp.json', message: 'Bad', fix: 'Edit /srv/app/.mcp.json', path: '/srv/app/.mcp.json' },
      { severity: 'warn', code: 'MCP_CONFIG_UNREADABLE', hosts: ['a'], subject: '/etc/other.json', message: 'Bad', fix: 'Edit it', path: '/etc/other.json' },
    ],
  };
  const sarif = JSON.parse(renderSarif(report, { root: '/srv/app' }));
  const uris = sarif.runs[0].results.map((r) => r.locations[0].physicalLocation.artifactLocation.uri);
  assert.deepEqual(uris, ['agenthub-doctor', '~/.cursor/mcp.json', '.mcp.json', 'external/other.json']);
  const text = JSON.stringify(sarif);
  assert.doesNotMatch(text, /\/home\/someone|\/srv\/app|\/etc\//);
  assert.equal(sarif.runs[0].results[1].message.text, 'Bad: ~/.cursor/mcp.json Fix: Edit ~/.cursor/mcp.json');
});

test('--format sarif prints SARIF on stdout, and --strict still sets the exit code', async () => {
  const h = project();
  const out = [];
  const stdout = { write: (s) => out.push(s) };
  const code = await main(['--project', h.home, '--format', 'sarif', '--strict'], { stdout, stderr: { write() {} }, env: h.env() });
  assert.equal(code, 1);
  const sarif = JSON.parse(out.join(''));
  assert.equal(sarif.version, '2.1.0');
  assert.ok(sarif.runs[0].results.some((r) => r.level === 'error'));

  const clean = makeHome();
  homes.push(clean);
  clean.write('AGENTS.md', '# Rules\n');
  const out2 = [];
  const code2 = await main(['--project', clean.home, '--format', 'sarif', '--strict'], { stdout: { write: (s) => out2.push(s) }, stderr: { write() {} }, env: clean.env() });
  assert.equal(code2, 0);
  assert.deepEqual(JSON.parse(out2.join('')).runs[0].results.filter((r) => r.level === 'error'), []);
});

test('--project audits only that directory and rejects conflicting options', async () => {
  const h = project();
  const report = await run(h);
  assert.equal(report.scope, 'project');
  assert.equal(report.registry.mode, 'host-vs-host');
  assert.deepEqual(report.hosts.map((x) => x.id).sort(), ['claude', 'codex', 'cursor']);
  assert.ok(report.findings.every((f) => !f.path || f.path.startsWith(h.home)));
  assert.equal(report.findings.some((f) => f.code === 'DRIFT_INSTRUCTIONS'), false);

  const empty = makeHome();
  homes.push(empty);
  const none = await run(empty);
  assert.equal(none.summary.agents, 0);

  assert.equal(parseDoctorArgs(['--project', 'x', '--format', 'sarif']).format, 'sarif');
  await assert.rejects(runDoctor({ project: h.home, home: h.home }), /--project/);
  await assert.rejects(runDoctor({ project: join(h.home, 'missing') }), /not a directory/);
  const errors = [];
  const code = await main(['--project', h.home, '--format', 'nope'], { stdout: { write() {} }, stderr: { write: (s) => errors.push(s) } });
  assert.equal(code, 2);
  assert.match(errors.join(''), /sarif/);
});

test('--project does not read the real home directory', async () => {
  const projectDir = makeHome();
  const realHome = makeHome();
  homes.push(projectDir, realHome);
  realHome.write('.cursor/mcp.json', { mcpServers: { leak: { command: 'npx', env: { GITHUB_TOKEN: fake.github } } } });
  const report = await runDoctor({ project: projectDir.home, env: { ...projectDir.env(), HOME: realHome.home, USERPROFILE: realHome.home } });
  assert.equal(report.summary.agents, 0);
  assert.deepEqual(report.findings, []);
});

test('action.yml defaults match the package and the documented inputs', () => {
  const action = readFileSync(join(repoRoot, 'action.yml'), 'utf8').split(String.fromCharCode(13)).join(''); // Windows checkouts may use CRLF
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const input = (name) => new RegExp(`^  ${name}:\\n(?:    .*\\n)*?    default: '?([^'\\n]*)'?\\n`, 'm').exec(action)?.[1];
  assert.equal(input('version'), pkg.version, 'action version default must follow package.json');
  assert.equal(input('strict'), 'false');
  assert.equal(input('sarif-file'), 'agenthub-doctor.sarif');
  assert.equal(input('cli'), 'npx');
  assert.match(action, /using: composite/);
  assert.match(action, /npx -y "@shmindmaster\/agenthub@\$AH_VERSION"/);
});
