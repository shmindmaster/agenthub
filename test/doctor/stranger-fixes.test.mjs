// Regressions from the first run by someone outside the fleet: a secret that
// went unreported, a doubled variable name, a wrong file in a fix, one config
// counted as two agents, the private agent list printed by default, and a fix
// that pointed at the owner's sync tool. Fixtures are synthetic.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runDoctor } from '../../src/doctor/doctor.js';
import { normalizeServer } from '../../src/doctor/mcp.js';
import { renderMarkdown, renderText } from '../../src/doctor/render.js';
import { fake, makeHome } from './fixtures.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const cli = join(repoRoot, 'scripts', 'agenthub-cli.mjs');
const homes = [];
after(() => homes.forEach((h) => h.cleanup()));
const newHome = () => {
  const h = makeHome();
  homes.push(h);
  return h;
};
const find = (report, code, subject) => report.findings.filter((f) => f.code === code && (!subject || f.subject === subject));
const run = (command, args, h) =>
  spawnSync(process.execPath, [cli, command, ...args], { cwd: tmpdir(), env: { ...h.env(), NO_COLOR: '1' }, encoding: 'utf8' });

const PASSWORD = 'hunter' + '2';
const dbUrl = (scheme) => `${scheme}://admin:${PASSWORD}@db.example.com/prod`;

// D1 ------------------------------------------------------------------------

test('D1: a password inside a URL argument is a HIGH finding and is never printed', async () => {
  const h = newHome();
  h.command('npx');
  h.write('.cursor/mcp.json', {
    mcpServers: { postgres: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres', dbUrl('postgresql')] } },
  });
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  const hits = find(report, 'MCP_INLINE_SECRET', 'postgres');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].severity, 'high');
  assert.match(hits[0].message, /password in a postgresql:\/\/ URL written into args\[2\]/);
  assert.match(hits[0].fix, /\$\{env:POSTGRES_URL\}/, 'uses Cursor variable syntax');
  assert.match(hits[0].fix, /rotate/);
  const server = report.hosts.find((x) => x.id === 'cursor').mcp.servers[0];
  assert.equal(server.args[2], 'postgresql://admin:***@db.example.com/prod');
  assert.ok(!JSON.stringify(report).includes(PASSWORD), 'password leaked into JSON');
  assert.ok(!renderText(report, { color: false, verbose: true }).includes(PASSWORD), 'password leaked into text');
  assert.ok(!renderMarkdown(report).includes(PASSWORD), 'password leaked into markdown');
});

test('D1: credentials in URLs are found for any scheme and in env values, headers and urls', async () => {
  const h = newHome();
  h.command('node');
  h.write('.claude.json', {
    mcpServers: {
      mysql: { command: 'node', args: ['s.js', `--dsn=${dbUrl('mysql')}`] },
      mongo: { command: 'node', args: ['s.js'], env: { MONGO_URI: `mongodb+srv://admin:${PASSWORD}@cluster.example.com/db` } },
      cache: { command: 'node', args: ['s.js'], env: { REDIS_URL: dbUrl('redis') } },
      queue: { command: 'node', args: ['s.js'], env: { AMQP: dbUrl('amqp') } },
      proxy: { type: 'http', url: 'https://mcp.example.test/mcp', headers: { 'X-Upstream': `https://svc:${PASSWORD}@up.example.test/` } },
      basic: { type: 'http', url: `https://admin:${PASSWORD}@mcp.example.test/mcp` },
      pg: { type: 'http', url: dbUrl('postgres') },
    },
  });
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  assert.deepEqual(find(report, 'MCP_INLINE_SECRET').map((f) => f.subject).sort(), ['basic', 'cache', 'mongo', 'mysql', 'pg', 'proxy', 'queue']);
  assert.ok(find(report, 'MCP_INLINE_SECRET').every((f) => f.severity === 'high'));
  assert.ok(!JSON.stringify(report).includes(PASSWORD), 'password leaked into JSON');
});

test('D1: token-looking arguments are flagged and references and placeholders are not', async () => {
  const h = newHome();
  h.command('node');
  const aws = 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP';
  const slack = 'xox' + 'b-' + '1234567890-abcdefghij';
  const bearer = 'Bearer ' + 'Zq8Lm2Xp9Wx4Kc7Vb3Nt5Rs6';
  h.write('.claude.json', {
    mcpServers: {
      aws: { command: 'node', args: ['s.js', '--key', aws] },
      slack: { command: 'node', args: ['s.js', `--token=${slack}`] },
      gh: { command: 'node', args: ['s.js', fake.github] },
      bearer: { command: 'node', args: ['s.js', '--header', `Authorization: ${bearer}`] },
      ref: { command: 'node', args: ['s.js', 'postgres://admin:${DB_PASSWORD}@db.example.com/prod', 'Authorization: Bearer ${TOKEN}'] },
      placeholder: { command: 'node', args: ['s.js', 'postgres://user:<password>@db.example.com/prod'] },
      plain: { command: 'node', args: ['s.js', 'postgres://db.example.com:5432/prod', 'https://example.com:8080/a@b'] },
    },
  });
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  assert.deepEqual(find(report, 'MCP_INLINE_SECRET').map((f) => f.subject).sort(), ['aws', 'bearer', 'gh', 'slack']);
  const json = JSON.stringify(report);
  for (const value of [aws, slack, bearer.slice(7), fake.github]) assert.ok(!json.includes(value), 'token leaked');
});

test('D1: normalizeServer masks only the password of a URL argument', () => {
  const server = normalizeServer('db', { command: 'npx', args: ['-y', 'pkg', `--url=${dbUrl('postgres')}`] }, 'generic');
  assert.deepEqual(server.args, ['-y', 'pkg', '--url=postgres://admin:***@db.example.com/prod']);
  assert.deepEqual(server.secrets, [{ where: 'args[2]', kind: 'password in a postgres:// URL' }]);
});

// D2 ------------------------------------------------------------------------

test('D2: the suggested variable name never repeats the server name', async () => {
  const h = newHome();
  h.command('node');
  h.write('.claude.json', {
    mcpServers: {
      github: { command: 'node', env: { GITHUB_PERSONAL_ACCESS_TOKEN: fake.github } },
      slack: { command: 'node', env: { BOT_TOKEN: fake.github } },
      'my-github': { command: 'node', env: { GITHUB_TOKEN: fake.github } },
      git: { command: 'node', env: { GITHUB_TOKEN: fake.github } },
    },
  });
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  const fix = (name) => find(report, 'MCP_INLINE_SECRET', name)[0].fix;
  assert.match(fix('github'), /for example GITHUB_PERSONAL_ACCESS_TOKEN,/);
  assert.doesNotMatch(fix('github'), /GITHUB_GITHUB/);
  assert.match(fix('slack'), /for example SLACK_BOT_TOKEN,/);
  assert.match(fix('my-github'), /for example MY_GITHUB_GITHUB_TOKEN,/, 'a different name still gets its prefix');
  assert.match(fix('git'), /for example GIT_GITHUB_TOKEN,/, 'a partial word is not the server name');
});

// D3 / D4 / D6 fixture ------------------------------------------------------

function driftHome() {
  const h = newHome();
  h.command('npx');
  h.write('.claude.json', { mcpServers: { github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] } } });
  h.write('.codex/config.toml', '[mcp_servers.github]\ncommand = "npx"\nargs = ["-y", "@modelcontextprotocol/server-github@2025.4.8"]\n');
  h.write('.cursor/mcp.json', { mcpServers: { fetch: { command: 'npx', args: ['-y', 'mcp-fetch@1.0.0'] } } });
  return h;
}

test('D3: a drift fix lists only the files that define the server', async () => {
  const h = driftHome();
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  const [differs] = find(report, 'DRIFT_SERVER_DIFFERS', 'github');
  assert.ok(differs.fix.includes('.claude.json'));
  assert.ok(differs.fix.includes(join('.codex', 'config.toml')));
  assert.ok(!differs.fix.includes('.cursor'), `fix names a file without the entry: ${differs.fix}`);
});

// D4 ------------------------------------------------------------------------

test('D4: agents that read the same config file count and print as one', async () => {
  const h = driftHome();
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  const byId = Object.fromEntries(report.hosts.map((x) => [x.id, x]));
  assert.deepEqual(byId.cursor.sharesConfigWith, ['cursor-agent']);
  assert.deepEqual(byId['cursor-agent'].sharesConfigWith, ['cursor']);
  assert.deepEqual(byId.claude.sharesConfigWith, []);
  assert.equal(report.summary.hostsFound, 4, 'host ids found is unchanged');
  assert.equal(report.summary.agents, 3, 'agents counts distinct configs');

  const text = renderText(report, { color: false });
  assert.match(text.split('\n').find((l) => l.startsWith('AgentHub doctor:')), /3 agents/);
  assert.equal(text.split('\n').filter((l) => /^Cursor/.test(l)).length, 1, 'one row for Cursor');
  assert.match(text, /^Cursor \+ Cursor Agent CLI/m);
  assert.ok(!/cursor, cursor-agent/.test(text), 'never lists the two ids as separate agents');

  const [partial] = find(report, 'DRIFT_SERVER_PARTIAL', 'fetch');
  assert.match(partial.message, /set up in 1 of 3 agents; missing from claude, codex/);
  const [github] = find(report, 'DRIFT_SERVER_PARTIAL', 'github');
  assert.match(github.message, /set up in 2 of 3 agents; missing from cursor \(shares its config with cursor-agent\)\./);
  assert.match(renderMarkdown(report), /\| Cursor \+ Cursor Agent CLI \|/);
});

// D5 ------------------------------------------------------------------------

test('D5: the not-found list prints only with --all', async () => {
  const h = driftHome();
  const plain = run('doctor', ['--home', h.home], h);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /\d+ other supported agents not found \(use --all to list\)/);
  assert.doesNotMatch(plain.stdout, /Not found \(/);
  assert.doesNotMatch(plain.stdout, /zcode|autoclaw|grokbot|manus/);
  const all = run('doctor', ['--home', h.home, '--all'], h);
  assert.match(all.stdout, /Not found \(\d+\): .*zcode/);
  assert.doesNotMatch(all.stdout, /other supported agents not found/);
  const json = JSON.parse(run('doctor', ['--home', h.home, '--json'], h).stdout);
  assert.ok(json.notFound.includes('zcode'), 'JSON keeps the list');
  const md = run('doctor', ['--home', h.home, '--format', 'markdown'], h).stdout;
  assert.doesNotMatch(md, /zcode|autoclaw/);
  assert.match(md, /other supported agents not found \(use --all to list\)/);
  assert.match(run('doctor', ['--home', h.home, '--all', '--format', 'markdown'], h).stdout, /Not found \(\d+\): .*zcode/);
});

// D6 ------------------------------------------------------------------------

test('D6: drift fixes are manual edits and never point at sync', async () => {
  const h = driftHome();
  const body = 'Always run the tests.\n'.repeat(20);
  h.write('.claude/CLAUDE.md', `# Claude\n\n${body}`);
  h.write('.codex/AGENTS.md', '# Codex\n\nSomething else.\n');
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  for (const code of ['DRIFT_SERVER_DIFFERS', 'DRIFT_SERVER_PARTIAL', 'DRIFT_INSTRUCTIONS']) {
    const findings = find(report, code);
    assert.ok(findings.length, `${code} present`);
    for (const f of findings) assert.doesNotMatch(f.fix, /sync/i, `${code} fix: ${f.fix}`);
  }
  const text = renderText(report, { color: false, verbose: true });
  assert.doesNotMatch(text, /sync --apply/);
});

// audit alias ---------------------------------------------------------------

test('audit is an alias of doctor with the same output, flags and exit codes', () => {
  const h = driftHome();
  h.write('.claude/CLAUDE.md', '# Claude\n');
  h.write('.cursor/mcp.json', { mcpServers: { db: { command: 'npx', args: [dbUrl('postgres')] } } });
  const doctor = run('doctor', ['--home', h.home], h);
  const audit = run('audit', ['--home', h.home], h);
  assert.equal(audit.status, 0, audit.stderr);
  assert.match(doctor.stdout, /^AgentHub doctor: /m);
  assert.match(doctor.stdout, /^AgentHub doctor \d/m);
  assert.match(audit.stdout, /^AgentHub audit: /m);
  assert.match(audit.stdout, /^AgentHub audit \d/m);
  assert.equal(audit.stdout.replaceAll('audit', 'doctor'), doctor.stdout);
  assert.equal(run('audit', ['--home', h.home, '--strict'], h).status, 1);
  assert.equal(run('doctor', ['--home', h.home, '--strict'], h).status, 1);
  const bad = run('audit', ['--bogus'], h);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /agenthub audit: unknown option '--bogus'/);
  assert.match(run('audit', ['--help'], h).stdout, /agenthub audit/);
  assert.equal(JSON.parse(run('audit', ['--home', h.home, '--json'], h).stdout).tool, 'agenthub doctor');
});
