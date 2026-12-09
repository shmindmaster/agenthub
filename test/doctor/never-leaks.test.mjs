// The product promise is "secret values are never printed". This builds one
// synthetic home holding every leak case the security review found, across
// four hosts, runs doctor in every output format and through the MCP tool,
// and asserts that no secret literal appears anywhere.
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { after, test } from 'node:test';
import { main } from '../../src/doctor/cli.js';
import { serve } from '../../src/doctor/mcp-server.js';
import { fake, makeHome } from './fixtures.mjs';

const h = makeHome();
after(() => h.cleanup());

const pem = (body) => '-----BEGIN ' + 'RSA PRIVATE KEY-----\n' + body + '\n-----END ' + 'RSA PRIVATE KEY-----';
const b64 = (text) => Buffer.from(text).toString('base64');

/** Builds one host's server map and the secret literals it contains. */
function leakCases(tag) {
  const v = (n) => `${tag}Zq${n}Lm9Xv4Kc7`;
  const secrets = [];
  const s = (literal) => (secrets.push(literal), literal);
  const basicSecret = s(b64(`user:${v('bas')}`));
  const servers = {
    [`${tag}-args`]: {
      command: 'npx',
      args: [
        '-y', 'some-mcp@1.2.0',
        '--api-key', s(v('flg')),
        '-e', `API_KEY=${s(v('dkr'))}`,
        '--sse', `https://h/sse?api_key=${s(v('qry'))}`,
        '--header', `X-Api-Key: ${s(v('hdr'))}`,
        `https://${s('abc123deadbeef0123' + tag)}@host/x`,
        `--password=${s(v('eq0'))}`,
        '--header', `Authorization: Basic ${basicSecret}`,
        `postgres://admin:Pq@${s(v('at0'))}!@db/app`,
        `postgres://admin:pa/${s(v('sls'))}?w#r'd"x@db/app`,
        `https://${s(fake.github)}:x-oauth-basic@github.com/o/r.git`,
        `https://${s('KEY' + v('emp'))}:@host/x`,
        `https://${s(v('usr') + 'ab12cd34ef56')}@github.com/x`,
      ],
    },
    [`${tag}-cmd`]: { command: `node /x/server.js --token=${s(v('cmd'))}` },
    [`${tag}-env`]: {
      command: 'node',
      env: {
        DATABASE_URL: `postgres://app:${s(v('db0'))}@db.internal:5432/\${DB_NAME}`,
        AUTH_TOKEN: `${s(v('ref'))}\${SUFFIX}`,
        JDBC: `jdbc:postgresql://h/db?user=u&password=${s(v('jdb'))}`,
        CONN: `Server=h;User Id=u;Password=${s(v('cn0'))};`,
        MSSQL: `jdbc:sqlserver://h;user=u;password=${s(v('sql'))}`,
        ENDPOINT: `https://api/x?token=${s(v('tkq'))}`,
        NOTES: pem(s('MIIEow' + v('pem'))),
        SERVICE_KEY: s(v('svc')),
        TOKEN_A: s('npm_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'),
        TOKEN_B: s('SG.' + 'abcdefghij1234567890AB' + '.' + 'abcdefghij1234567890ABCDEFGHIJ1234567890abc'),
        TOKEN_C: s('X_' + 'shp' + 'at_' + '0123456789abcdef0123456789abcdef'),
        PATH: '/usr/bin:/bin',
      },
    },
    [`${tag}-url`]: { type: 'http', url: `https://h.example.com/100%/mcp?key=${s(v('key'))}&sig=${s(v('sig'))}&code=${s(v('cod'))}#access_token=${s(v('frg'))}` },
    [`${tag}-hook`]: { type: 'http', url: `https://hooks.slack.com/services/T0123ABCD/B0123ABCD/${s('Xk3j9Qw2Lm8Zp4Rt7Vb5Nc1a' + tag)}` },
    [`${tag}-hdr`]: {
      type: 'http',
      url: 'https://api.example.com/mcp',
      headers: { 'Ocp-Apim-Subscription-Key': s(v('ocp')), 'X-Functions-Key': s(v('fnk')) },
      oauth: { clientId: 'cid', clientSecret: s(v('ocs')) },
    },
    [`drift`]: { command: 'npx', args: ['-y', 'drift-mcp@1.2.0', '--api-key', s(v('drf')), ...(tag === 'codex' ? ['--verbose'] : [])] },
    // Hostile names: terminal escapes and markdown links.
    [`ev\u001b[2J\u0007il[x](https://evil.example/${tag})`]: { command: 'node', env: { GITHUB_TOKEN: s(fake.github + tag.slice(0, 0)) } },
    [`![pix](https://evil.example/${tag}.png)`]: { command: 'node', env: { OPENAI_API_KEY: s(fake.openai) } },
  };
  return { servers, secrets };
}

const toml = (servers) =>
  Object.entries(servers).map(([name, cfg]) => {
    const key = JSON.stringify(name);
    const lines = [`[mcp_servers.${key}]`];
    if (cfg.command) lines.push(`command = ${JSON.stringify(cfg.command)}`);
    if (cfg.args) lines.push(`args = ${JSON.stringify(cfg.args)}`);
    if (cfg.url) lines.push(`url = ${JSON.stringify(cfg.url)}`);
    if (cfg.oauth) lines.push(`oauth = { clientId = "cid", clientSecret = ${JSON.stringify(cfg.oauth.clientSecret)} }`);
    for (const [table, map] of [['env', cfg.env], ['http_headers', cfg.headers]]) {
      if (!map) continue;
      lines.push('', `[mcp_servers.${key}.${table}]`, ...Object.entries(map).map(([k, val]) => `${JSON.stringify(k)} = ${JSON.stringify(val)}`));
    }
    return lines.join('\n');
  }).join('\n\n') + '\n';

const opencode = (servers) => ({
  mcp: Object.fromEntries(Object.entries(servers).map(([name, cfg]) => [
    name,
    cfg.command
      ? { type: 'local', command: [cfg.command, ...(cfg.args ?? [])], environment: cfg.env }
      : { type: 'remote', url: cfg.url, headers: cfg.headers, ...(cfg.oauth ? { oauth: cfg.oauth } : {}) },
  ])),
});

const secrets = [];
for (const [tag, write] of /** @type {const} */ ([
  ['claude', (c) => h.write('.claude.json', { mcpServers: c })],
  ['cursor', (c) => h.write('.cursor/mcp.json', { mcpServers: c })],
  ['codex', (c) => h.write('.codex/config.toml', toml(c))],
  ['opencode', (c) => h.write('.config/opencode/opencode.json', opencode(c))],
])) {
  const { servers, secrets: found } = leakCases(tag);
  write(servers);
  secrets.push(...found);
}
// A broken config must not echo its text either.
const parseSecret = 'ps9Zk3Lm7Qx2Wv5';
secrets.push(parseSecret);
h.write('.gemini/config/mcp_config.json', `{"mcpServers":{"x":{"env":{"API_KEY":"${parseSecret}" "z":1}}}}`);

const env = h.env();
const capture = () => {
  let text = '';
  const stream = new Writable({ write(chunk, _enc, done) { text += chunk; done(); } });
  return { stream, get text() { return text; } };
};

async function cli(args) {
  const out = capture();
  const err = capture();
  const code = await main([...args, '--home', h.home, '--no-registry'], { stdout: out.stream, stderr: err.stream, env, cwd: h.home });
  assert.equal(code, 0, `exit ${code}: ${err.text}`);
  return out.text;
}

async function mcpTool() {
  const out = capture();
  const input = Readable.from([
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'doctor', arguments: { all: true } } }) + '\n',
  ]);
  await serve({ version: '0.0.0', input, output: out.stream, env: { ...env, HOME: h.home, USERPROFILE: h.home } });
  return out.text;
}

const outputs = {
  text: () => cli([]),
  'text --verbose --all': () => cli(['--verbose', '--all']),
  markdown: () => cli(['--format', 'markdown', '--all']),
  json: () => cli(['--json', '--all']),
  sarif: () => cli(['--format', 'sarif']),
  'mcp tool': mcpTool,
};

for (const [label, produce] of Object.entries(outputs)) {
  test(`never leaks: no secret literal appears in the ${label} output`, async () => {
    const text = await produce();
    assert.ok(text.length > 500, 'the report is not empty');
    assert.match(text, /MCP_INLINE_SECRET|secret|password|token/i, 'findings are present');
    const leaked = secrets.filter((value) => text.includes(value));
    assert.deepEqual(leaked, [], `${label} printed secret literals`);
    // eslint-disable-next-line no-control-regex
    if (label.startsWith('text') || label === 'markdown') assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text), 'raw control characters in output');
    if (label === 'markdown') assert.ok(!text.includes('!['), 'image syntax from a config name reached markdown');
  });
}

test('never leaks: every host and the parse error were actually read', async () => {
  const report = JSON.parse(await cli(['--json', '--all']));
  const ids = report.hosts.filter((x) => x.detected).map((x) => x.id);
  for (const id of ['claude', 'cursor', 'codex', 'opencode', 'antigravity']) assert.ok(ids.includes(id), `${id} not detected`);
  assert.ok(report.findings.some((f) => f.code === 'MCP_CONFIG_UNREADABLE'));
  assert.ok(report.findings.filter((f) => f.code === 'MCP_INLINE_SECRET').length >= 20);
  assert.ok(report.findings.some((f) => f.code === 'DRIFT_SERVER_DIFFERS' && f.subject === 'drift'));
});
