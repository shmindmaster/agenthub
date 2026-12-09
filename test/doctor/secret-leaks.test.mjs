// Secret-leak regressions found by the security review of src/doctor. Every
// test names one leak path. Secret literals are synthetic and assembled at
// runtime so the repository holds no token-shaped strings.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { runDoctor } from '../../src/doctor/doctor.js';
import { isReference, isSensitiveName, normalizeServer, tokenKind, urlCredential } from '../../src/doctor/mcp.js';
import { renderMarkdown, renderText } from '../../src/doctor/render.js';
import { fake, makeHome } from './fixtures.mjs';

const homes = [];
after(() => homes.forEach((h) => h.cleanup()));
const newHome = () => {
  const h = makeHome();
  homes.push(h);
  return h;
};
const find = (report, code, subject) => report.findings.filter((f) => f.code === code && (!subject || f.subject === subject));
const norm = (config, dialect = 'generic') => normalizeServer('srv', config, dialect);
const dump = (server) => JSON.stringify(server);

// 1 -------------------------------------------------------------------------

test('1a: drift findings print the runner and package, never the arguments', async () => {
  const key1 = 'Kd7' + 'Qm3' + 'Zx9' + 'Lp2' + 'Wv5Nb';
  const key2 = 'Rt4' + 'Hy8' + 'Gc1' + 'Jf6' + 'Ae0Us';
  const h = newHome();
  h.command('npx');
  h.write('.claude.json', { mcpServers: { x: { command: 'npx', args: ['-y', 'some-mcp@1.2.0', '--api-key', key1] } } });
  h.write('.codex/config.toml', `[mcp_servers.x]\ncommand = "npx"\nargs = ["-y", "some-mcp@1.2.0", "--api-key", "${key2}", "--verbose"]\n`);
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  const [differs] = find(report, 'DRIFT_SERVER_DIFFERS', 'x');
  assert.ok(differs, 'drift is still reported');
  for (const value of [key1, key2, '--api-key', '--verbose']) assert.ok(!differs.message.includes(value), `drift message printed ${value}`);
  assert.match(differs.message, /npx some-mcp@1\.2\.0/);
  assert.match(differs.message, /\(arguments differ\)/);
  const json = JSON.stringify(report);
  assert.ok(!json.includes(key1) && !json.includes(key2));
});

const V = {
  flag: '3f9a8c0123456789abcdef',
  dockerEnv: 'dk8Pq2Lm9',
  sse: 'sq7Zv3Nb5',
  header: 'hd4Wx8Kc2',
  userOnly: 'abc123deadbeef0123',
  eq: 'eq6Tr1Yu3',
  basic: 'dXNlcjpodW50ZXIy',
  dsn: 'dp5Mn7Bv1',
};

/** @type {Array<[string, string[], string]>} */
const ARG_LEAKS = [
  ['--flag value', ['-y', 'some-mcp', '--api-key', V.flag], V.flag],
  ['docker -e NAME=value', ['run', '-i', '-e', `API_KEY=${V.dockerEnv}`, 'img'], V.dockerEnv],
  ['query string in a URL arg', ['-y', 'mcp-proxy', '--sse', `https://h/sse?api_key=${V.sse}`], V.sse],
  ['Name: value header', ['mcp-remote', 'https://h', '--header', `X-Api-Key: ${V.header}`], V.header],
  ['URL userinfo token', [`https://${V.userOnly}@host/x`], V.userOnly],
  ['--flag=value', [`--password=${V.eq}`], V.eq],
  ['Basic credentials in a header arg', ['--header', `Authorization: Basic ${V.basic}`], V.basic],
  ['bare Basic credentials', [`Basic ${V.basic}`], V.basic],
  ['URL password inside --flag=value', [`--dsn=postgres://u:${V.dsn}@h/db`], V.dsn],
];

for (const [label, args, secret] of ARG_LEAKS) {
  test(`1b: ${label} is scrubbed and reported`, () => {
    const server = norm({ command: 'npx', args });
    assert.ok(!dump(server).includes(secret), `leaked into the server: ${dump(server)}`);
    assert.ok(server.secrets.some((s) => s.where.startsWith('args[')), 'MCP_INLINE_SECRET hit recorded');
    assert.ok(!server.fingerprint.includes(secret));
  });
}

test('1b: scrubbing keeps references, pinned packages and non-secret flags', () => {
  const args = ['-y', '@scope/pkg@1.0.0', '--port', '3000', '--auth', 'oauth', '--api-key', '${API_KEY}', '--token=${env:T}'];
  const server = norm({ command: 'npx', args });
  assert.deepEqual(server.args, args);
  assert.deepEqual(server.secrets, []);
});

test('1c: a secret in args raises MCP_INLINE_SECRET and the report never carries it', async () => {
  const h = newHome();
  h.command('npx');
  h.write('.claude.json', { mcpServers: { a: { command: 'npx', args: ['-y', 'some-mcp', '--api-key', V.flag] } } });
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  const [hit] = find(report, 'MCP_INLINE_SECRET', 'a');
  assert.ok(hit, 'finding raised');
  assert.match(hit.message, /args\[2\]|args\[3\]/);
  assert.ok(!JSON.stringify(report).includes(V.flag));
});

// 2 -------------------------------------------------------------------------

test('2: a value is a reference only when nothing literal remains', () => {
  for (const v of ['${A}${B}', 'Bearer ${TOKEN}', '{env:X}', '$TOKEN', '%TOKEN%']) assert.ok(isReference(v), v);
  for (const v of ['postgres://app:S3cr3tPw@db.internal:5432/${DB_NAME}', 'hunter2hunter2${SUFFIX}', 'abc${X}']) {
    assert.ok(!isReference(v), v);
  }
});

test('2: env values that mix a literal secret with a reference are redacted and reported', () => {
  const server = norm({
    command: 'node',
    env: {
      DATABASE_URL: 'postgres://app:S3cr3tPw@db.internal:5432/${DB_NAME}',
      AUTH_TOKEN: 'hunter2hunter2${SUFFIX}',
      GOOD_TOKEN: '${GOOD}',
    },
  });
  assert.deepEqual(server.env, { DATABASE_URL: '[redacted]', AUTH_TOKEN: '[redacted]', GOOD_TOKEN: '${GOOD}' });
  assert.deepEqual(server.secrets.map((s) => s.where).sort(), ['env.AUTH_TOKEN', 'env.DATABASE_URL']);
});

// 3 -------------------------------------------------------------------------

test('3: URL credentials bind to the last @ and cover odd passwords', () => {
  const mask = (u) => urlCredential(u)?.masked ?? null;
  assert.equal(mask('postgres://admin:P@ssw0rd!@db/app'), 'postgres://admin:***@db/app');
  assert.equal(mask(`postgres://admin:pa/ss?w#r'd"x@db/app`), 'postgres://admin:***@db/app');
  assert.equal(mask(`https://${fake.github}:x-oauth-basic@github.com/o/r.git`), 'https://***:***@github.com/o/r.git');
  assert.equal(mask('https://KEYVAL12345:@host/x'), 'https://***:@host/x');
  assert.equal(mask('https://ab12cd34ef56ab12cd34ef56@github.com/x'), 'https://***@github.com/x');
  assert.equal(mask('see https://u:pw1234@h/x and https://v:other99@g/y'), 'see https://u:***@h/x and https://v:***@g/y');
});

test('3: URLs without credentials are left alone', () => {
  for (const u of ['ssh://git@github.com/o/r.git', 'https://example.com:8443/@me', 'https://medium.com/@user/post', 'postgres://u:${DB_PASS}@h/db', 'https://example.com/x']) {
    assert.equal(urlCredential(u), null, u);
  }
});

test('3: a token used as the URL user is reported and masked in the server url', () => {
  const server = norm({ url: `https://${fake.github}:x-oauth-basic@github.com/o/r` });
  assert.ok(!dump(server).includes(fake.github));
  assert.ok(!dump(server).includes('x-oauth-basic'));
  assert.ok(server.secrets.length > 0);
});

// 4 -------------------------------------------------------------------------

test('4: env values with innocent names but credentials inside are redacted', () => {
  const pem = '-----BEGIN ' + 'RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAx7Zq9Lm2\n-----END ' + 'RSA PRIVATE KEY-----';
  const cases = {
    JDBC: ['jdbc:postgresql://h/db?user=u&password=pwValue1', 'pwValue1'],
    CONN: ['Server=h;User Id=u;Password=hunter2x;', 'hunter2x'],
    MSSQL: ['jdbc:sqlserver://h;user=u;password=pwValue2', 'pwValue2'],
    ENDPOINT: ['https://api/x?token=tokValue3', 'tokValue3'],
    NOTES: [pem, 'MIIEowIBAAKCAQEAx7Zq9Lm2'],
  };
  const server = norm({ command: 'node', env: Object.fromEntries(Object.entries(cases).map(([k, [v]]) => [k, v])) });
  for (const [name, [, secret]] of Object.entries(cases)) {
    assert.ok(!dump(server).includes(secret), `${name} leaked`);
    assert.ok(server.secrets.some((s) => s.where === `env.${name}`), `${name} not reported`);
  }
});

test('4: sensitive names include key, pat, pass, pw, dsn, sig and signature as word parts only', () => {
  for (const n of ['SERVICE_KEY', 'Ocp-Apim-Subscription-Key', 'X-Functions-Key', 'serviceKey', 'GITHUB_PAT', 'DB_PASS', 'DB_PW', 'SENTRY_DSN', 'SIG', 'Signature', 'API_KEY']) {
    assert.ok(isSensitiveName(n), n);
  }
  for (const n of ['PATH', 'KEYBOARD_LAYOUT', 'MONKEY', 'HOME', 'NODE_ENV', 'PASSTHROUGH_MODE_X']) assert.ok(!isSensitiveName(n), n);
  const server = norm({ command: 'node', env: { PATH: '/usr/bin:/bin', KEYBOARD_LAYOUT: 'dvorak', MONKEY: 'banana' } });
  assert.deepEqual(server.env, { PATH: '/usr/bin:/bin', KEYBOARD_LAYOUT: 'dvorak', MONKEY: 'banana' });
  const named = norm({ type: 'http', url: 'https://h/mcp', headers: { 'Ocp-Apim-Subscription-Key': 'subVal12', 'X-Functions-Key': 'fnVal34' } });
  assert.deepEqual(named.headers, { 'Ocp-Apim-Subscription-Key': '[redacted]', 'X-Functions-Key': '[redacted]' });
});

// 5 -------------------------------------------------------------------------

for (const name of ['key', 'sig', 'signature', 'code', 'pass', 'pw', 'jwt', 'sas']) {
  test(`5: query parameter ${name} is redacted`, () => {
    const secret = `qv${name}Zx9Lm2`;
    const server = norm({ type: 'http', url: `https://api.example.com/mcp?${name}=${secret}` });
    assert.ok(!dump(server).includes(secret), dump(server));
    assert.ok(server.secrets.length > 0);
  });
}

test('5: a credential in the URL fragment is redacted', () => {
  const server = norm({ type: 'http', url: 'https://app.example.com/cb#access_token=fragSecret99' });
  assert.ok(!dump(server).includes('fragSecret99'), dump(server));
  assert.ok(server.secrets.length > 0);
});

test('5: long high-entropy path segments of webhook URLs are secrets', () => {
  const tail = 'Xk3j9Qw2Lm8Zp4Rt7Vb5Nc1a';
  for (const url of [`https://hooks.slack.com/services/T0123ABCD/B0123ABCD/${tail}`, `https://hooks.zapier.com/hooks/catch/1234567/${tail}/`]) {
    const server = norm({ type: 'http', url });
    assert.ok(!dump(server).includes(tail), dump(server));
    assert.ok(server.secrets.length > 0, url);
  }
  const plain = norm({ type: 'http', url: 'https://example.com/api/v1/organizations/projects' });
  assert.deepEqual(plain.secrets, []);
});

// 6 -------------------------------------------------------------------------

test('6: a command line in `command` is scrubbed and fingerprinted by its first token', async () => {
  const secret = 'cm5Tq8Zv2Lx9';
  const server = norm({ command: `node /x/server.js --token=${secret}` });
  assert.ok(!dump(server).includes(secret), dump(server));
  assert.ok(server.fingerprint.startsWith('stdio:node'), server.fingerprint);
  assert.ok(server.secrets.length > 0);

  const h = newHome();
  h.write('.claude.json', { mcpServers: { c: { command: `node /x/server.js --token=${secret}` } } });
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  assert.ok(find(report, 'MCP_COMMAND_NOT_FOUND', 'c').length > 0, 'command is missing on the fixture PATH');
  assert.ok(!JSON.stringify(report).includes(secret));
});

// 7 -------------------------------------------------------------------------

test('7: an undecodable percent sequence in a URL does not abort the scan', async () => {
  assert.doesNotThrow(() => norm({ type: 'http', url: 'https://example.com/100%' }));
  assert.doesNotThrow(() => norm({ type: 'http', url: 'https://%zz@example.com/x' }));
  const h = newHome();
  h.write('.claude.json', { mcpServers: { bad: { type: 'http', url: 'https://example.com/100%' }, good: { command: 'node' } } });
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  assert.deepEqual(report.hosts.find((x) => x.id === 'claude').mcp.servers.map((s) => s.name), ['bad', 'good']);
});

// 8 -------------------------------------------------------------------------

test('8: parse errors name the file and line:column, never config text', async () => {
  const h = newHome();
  const secret = 'ps9Zk3Lm7Qx2';
  h.write('.cursor/mcp.json', `{"mcpServers": {"x": {"command": "node", "env": {"API_KEY": "${secret}" "z": 1}}}}`);
  h.write('.codex/config.toml', `[mcp_servers.x]\ncommand = "${secret}\n`);
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  const unreadable = find(report, 'MCP_CONFIG_UNREADABLE');
  assert.equal(unreadable.length, 2);
  assert.ok(unreadable.every((f) => /line \d+:\d+/.test(f.message)), unreadable.map((f) => f.message).join(' | '));
  assert.ok(!JSON.stringify(report).includes(secret));
});

// 9 -------------------------------------------------------------------------

test('9: a 1 MB adversarial value finishes in under a second and is redacted', () => {
  const MB = 1024 * 1024;
  const adversarial = [
    'https://' + 'a:'.repeat(MB / 2),
    'eyJ'.repeat(Math.ceil(MB / 3)),
    '${'.repeat(MB / 2),
    '{env:'.repeat(Math.ceil(MB / 5)),
    'a://'.repeat(MB / 4),
    'x'.repeat(MB),
    'sk-' + 'a'.repeat(MB),
  ];
  const started = performance.now();
  const server = norm({ command: 'npx', args: adversarial, env: { BLOB: adversarial[0], TOKEN: adversarial[3] } });
  for (const value of adversarial) {
    isReference(value);
    tokenKind(value);
    urlCredential(value);
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `took ${Math.round(elapsed)} ms`);
  assert.ok(server.args.every((a) => a.length < 100), 'overflow is not echoed');
});

// 10 ------------------------------------------------------------------------

test('10: a newline inside a URL does not carry the tail into the fingerprint', () => {
  const server = norm({ type: 'http', url: 'https://h.example.com/mcp?x=1\nTAILVALUE9' });
  assert.ok(!server.fingerprint.includes('TAILVALUE9'), server.fingerprint);
});

test('10: an mcp-remote bridge with a newline in its URL query still matches the same remote server', async () => {
  const h = newHome();
  h.command('npx');
  h.write('.claude.json', { mcpServers: { docs: { command: 'npx', args: ['mcp-remote', 'https://docs.example.test/mcp?x=1\nTAILVALUE9'] } } });
  h.write('.codex/config.toml', '[mcp_servers.docs]\nurl = "https://docs.example.test/mcp"\n');
  const report = await runDoctor({ home: h.home, env: h.env(), registry: false });
  assert.deepEqual(find(report, 'DRIFT_SERVER_DIFFERS'), []);
});

// 11 ------------------------------------------------------------------------

test('11: more token shapes are recognised, including after an underscore and ending in a dash', () => {
  const tokens = {
    'AWS session key': 'ASIA' + 'ABCDEFGHIJKLMNOP',
    npm: 'npm_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8',
    Tavily: 'tvly-' + 'dev-A1b2C3d4E5f6G7h8I9j0',
    Supabase: 'sbp_' + '0123456789abcdef'.repeat(2) + '01234567',
    SendGrid: 'SG.' + 'abcdefghij1234567890AB' + '.' + 'abcdefghij1234567890ABCDEFGHIJ1234567890abc',
    DigitalOcean: 'dop_' + 'v1_' + '0123456789abcdef'.repeat(4),
    Shopify: 'shp' + 'at_' + '0123456789abcdef0123456789abcdef',
    Figma: 'figd_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6',
    Atlassian: 'ATATT' + '3xFfGF0A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6',
    Postman: 'PMAK-' + '6123456789abcdef01234567-0123456789abcdef0123456789abcdef01',
    PyPI: 'pypi-' + 'AgEIcHlwaS5vcmcCJGExMjM0NTY3ODkwYWJjZGVm',
    Replicate: 'r8_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6',
    Docker: 'dckr_' + 'pat_A1b2C3d4E5f6G7h8I9j0K1l2',
    Anthropic: 'sk-' + 'ant-api03-A1b2C3d4E5f6G7h8I9j0K1l2',
  };
  for (const [label, token] of Object.entries(tokens)) {
    assert.ok(tokenKind(token), `${label} not recognised`);
    assert.ok(tokenKind(`X_${token}`), `${label} not recognised after an underscore`);
  }
  assert.ok(tokenKind('AIza' + 'A'.repeat(34) + '-'), 'Google key that ends in a dash');
  assert.ok(tokenKind('AKIA' + 'ABCDEFGHIJKLMNOP' + '-'), 'AWS key followed by a dash');
});

test('11: a literal oauth.clientSecret is an inline secret; a reference is not', () => {
  const secret = 'cs8Zk3Lm7Qx2Pv5';
  const server = norm({ url: 'https://x.example.com/mcp', oauth: { clientId: 'cid', clientSecret: secret } });
  assert.ok(server.secrets.some((s) => s.where === 'oauth.clientSecret'), JSON.stringify(server.secrets));
  assert.ok(!dump(server).includes(secret));
  assert.deepEqual(norm({ url: 'https://x.example.com/mcp', oauth: { clientId: 'cid', clientSecret: '${CS}' } }).secrets, []);
});

// 12 ------------------------------------------------------------------------

function reportWithNames(names) {
  const h = newHome();
  h.write('.claude.json', {
    mcpServers: Object.fromEntries(names.map((n) => [n, { command: 'node', env: { GITHUB_TOKEN: fake.github } }])),
  });
  return runDoctor({ home: h.home, env: h.env(), registry: false });
}

test('12: control characters and escape sequences from config never reach text output', async () => {
  const report = await reportWithNames(['evil\u001b[2J\u001b]0;pwn\u0007name\u0000x']);
  assert.ok(find(report, 'MCP_INLINE_SECRET').length > 0);
  const plain = renderText(report, { color: false, verbose: true });
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(plain), JSON.stringify(plain));
  const colored = renderText(report, { color: true, verbose: true });
  // eslint-disable-next-line no-control-regex
  assert.ok(!/[\u0000-\u0009\u000b-\u001a\u001c-\u001f\u007f-\u009f]/.test(colored.replace(/\u001b\[\d+m/g, '')), JSON.stringify(colored));
  assert.ok(!renderMarkdown(report).includes('\u001b'));
});

test('12: markdown output escapes link and image syntax', async () => {
  const report = await reportWithNames(['[click here](https://evil.example/x)', '![pixel](https://evil.example/p.png)']);
  const md = renderMarkdown(report);
  assert.ok(!md.includes('!['), md);
  assert.ok(!/(?<!\\)\[click here\]/.test(md), md);
  assert.ok(!/(?<!\\)\]\(/.test(md), md);
});

// Coverage added after the fixes, for paths the review did not name ---------

test('5: a URL the WHATWG parser rejects (a ${HOST} template) still has its query credentials masked', () => {
  const server = norm({ type: 'http', url: 'https://${HOST}/mcp?token=tplSecret77&mode=fast' });
  assert.ok(!dump(server).includes('tplSecret77'), dump(server));
  assert.match(server.url, /mode=fast/, 'non-secret parameters stay readable');
  assert.ok(server.secrets.length > 0);
});

test('4: prose that merely contains the word Basic is not a credential', () => {
  assert.equal(tokenKind('Basic authentication is enabled'), null);
  assert.ok(tokenKind('Basic dXNlcjpodW50ZXIy'));
});

test('11: Stripe webhook, Sentry, Pinecone, LangSmith, and Databricks formats are recognised', () => {
  const tokens = [
    ['Stripe webhook signing secret', 'whsec_' + 'a1b2c3d4'.repeat(4)],
    ['Sentry auth token', 'sntrys_' + 'a1B2c3D4e5'.repeat(3)],
    ['Sentry auth token', 'sntryu_' + 'a1B2c3D4e5'.repeat(3)],
    ['Pinecone API key', 'pcsk_' + 'a1B2c3d4_'.repeat(3)],
    ['LangSmith API key', 'lsv2_' + 'pt_' + '0123456789abcdef'.repeat(2) + '_' + '0123456789ab'],
    ['LangSmith API key', 'lsv2_' + 'sk_' + '0123456789abcdef'.repeat(2) + '_' + '0123456789ab'],
    ['Databricks personal access token', 'dapi' + '0123456789abcdef'.repeat(2)],
  ];
  for (const [label, value] of tokens) {
    assert.equal(tokenKind(value), label, `expected ${label}`);
    assert.equal(tokenKind(`prefix${value}`), null, `embedded ${label} should not match`);
  }
  for (const miss of [
    'whsec_short',
    'sntryx_' + 'a1B2c3D4e5'.repeat(3),
    'pcsk_short',
    'lsv2_pt_1234',
    'dapi' + '0123456789abcdef',
    'dapi' + '0123456789abcdef'.repeat(2) + '0',
  ]) {
    assert.equal(tokenKind(miss), null, `near-miss ${miss} should return null`);
  }
});
