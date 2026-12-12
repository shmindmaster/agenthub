// The npm package ships the doctor and owned-block migration, not the
// PowerShell deployment engine. Repository-only commands must fail fast with
// a clone hint. Each case runs with stdin closed under a hard timeout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TIMEOUT_MS = 15000;
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A copy of exactly what `npm pack` ships, per package.json "files". */
function packageShapedCopy() {
  const root = mkdtempSync(join(tmpdir(), 'agenthub-pkg-'));
  dirs.push(root);
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  for (const entry of [...pkg.files, 'package.json']) {
    cpSync(join(repoRoot, entry), join(root, entry), { recursive: true });
  }
  return root;
}

function runCli(root, args, env) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [join(root, 'scripts', 'agenthub-cli.mjs'), ...args], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    windowsHide: true,
    timeout: TIMEOUT_MS,
  });
  return { ...result, ms: Date.now() - started };
}

const emptyPath = () => {
  const bin = mkdtempSync(join(tmpdir(), 'agenthub-nopath-'));
  dirs.push(bin);
  return { PATH: bin, SystemRoot: process.env.SystemRoot ?? '' };
};

test('the npm package does not ship the PowerShell engine', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.name, '@shmindmaster/agenthub');
  assert.equal(pkg.bin.agenthub, './scripts/agenthub-cli.mjs');
  assert.equal(pkg.version, '0.5.1');
  assert.ok(pkg.files.includes('src/migration/'));
  const server = JSON.parse(readFileSync(join(repoRoot, 'server.json'), 'utf8'));
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.deepEqual([server.packages[0].identifier, server.packages[0].version], [pkg.name, pkg.version]);
  assert.ok(!pkg.files.some((f) => /AgentHub\.ps1|^scripts\/$/.test(f)));
});

test('the published package exposes migration help without PowerShell', () => {
  const root = packageShapedCopy();
  for (const command of ['migrate', 'rollback']) {
    const r = runCli(root, [command, '--help'], emptyPath());
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`agenthub ${command}`));
    assert.match(r.stdout, /preview/i);
    assert.match(r.stdout, /(?:unavailable|read-only)/i);
  }
});

test('help requires an explicit legacy flag for sync writers', () => {
  const r = runCli(packageShapedCopy(), ['--help'], emptyPath());
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /sync --apply\s+Skipped with exit 2; does not write host state/);
  assert.match(r.stdout, /sync --apply --legacy-managed-sync/);
  assert.match(r.stdout, /migrate\s+Preview changes/);
  assert.match(r.stdout, /rollback\s+Preview restoration/);
  assert.doesNotMatch(r.stdout, /explicitly (?:change|restore)/);
});

test('the legacy flag requires sync --apply', () => {
  const r = runCli(packageShapedCopy(), ['sync', '--legacy-managed-sync'], emptyPath());
  assert.equal(r.status, 2);
  assert.match(r.stderr, /requires 'sync --apply'/);
});

for (const command of ['sync', 'sync --apply', 'validate', 'init', 'drift', 'inventory']) {
  test(`'agenthub ${command}' from the npm package exits 1 at once with a clone hint`, () => {
    const root = packageShapedCopy();
    const r = runCli(root, command.split(' '), emptyPath());
    assert.equal(r.error, undefined, `did not exit within ${TIMEOUT_MS} ms`);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /git clone https:\/\/github\.com\/shmindmaster\/agenthub/);
    assert.match(r.stderr, /'npx @shmindmaster\/agenthub doctor' works from anywhere/);
  });
}

test('an unknown command exits 2 instead of pointing at the sync engine', () => {
  const r = runCli(packageShapedCopy(), ['frobnicate'], emptyPath());
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Unknown command 'frobnicate'/);
});

test('version reports the installed package version without PowerShell', () => {
  const root = packageShapedCopy();
  const expected = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  for (const option of ['--version', '-v']) {
    const result = runCli(root, [option], emptyPath());
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), expected);
    assert.equal(result.stderr, '');
  }
});

test('doctor runs from the npm package with no PowerShell on PATH', () => {
  const root = packageShapedCopy();
  const home = mkdtempSync(join(tmpdir(), 'agenthub-home-'));
  dirs.push(home);
  const r = runCli(root, ['doctor', '--home', home, '--json'], emptyPath());
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).readOnly, true);
});

test('native Devin inventory refuses a fixture home and reports an absent CLI explicitly', () => {
  const root = packageShapedCopy();
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agenthub-native-home-'))); // macOS: /var -> /private/var, and the stubs compare $PWD with $HOME
  dirs.push(home);
  const env = { ...emptyPath(), HOME: home, USERPROFILE: home };
  const r = runCli(root, ['doctor', '--native', '--host', 'devin', '--json'], env);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).native, { devin: { status: 'unavailable' } });
  const fixture = runCli(root, ['doctor', '--native', '--home', home], env);
  assert.equal(fixture.status, 2);
  assert.match(fixture.stderr, /--native requires the current user profile/);
});

test('native Devin discovery is opt-in and returns only inventory fields', { skip: process.platform === 'win32' && 'needs an executable POSIX CLI stub' }, () => {
  const root = packageShapedCopy();
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agenthub-native-home-'))); // macOS: /var -> /private/var, and the stubs compare $PWD with $HOME
  dirs.push(home);
  const env = { ...emptyPath(), HOME: home, USERPROFILE: home };
  const cli = join(env.PATH, 'devin');
  const firstBin = join(home, 'bin');
  mkdirSync(firstBin);
  const nonExecutable = join(firstBin, 'devin');
  writeFileSync(nonExecutable, 'not executable');
  chmodSync(nonExecutable, 0o644);
  env.PATH = [firstBin, env.PATH].join(delimiter);
  writeFileSync(cli, `#!/bin/sh
if [ "$PWD" != "$HOME" ] || [ "$2 $3 $4 $5" != "list --json --process-model in-process" ]; then exit 3; fi
case "$1" in
  mcp) printf '%s\\n' '[{"name":"native-search","enabled":true,"transport":"http","source":"plugin https://vendor.example/native-plugin","url":"https://vendor.example/mcp?key=private-value"}]' ;;
  skills) printf '%s\\n' '[{"name":"native-search:query","description":"private-value","base_dir":"/private-value"}]' ;;
  *) exit 4 ;;
esac
`);
  chmodSync(cli, 0o755);

  const options = ['doctor', '--host', 'devin', '--json'];
  const offline = runCli(root, options, env);
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(JSON.parse(offline.stdout).native, undefined);
  const listed = runCli(root, [...options, '--native'], env);
  assert.equal(listed.status, 0, listed.stderr);
  assert.doesNotMatch(listed.stdout, /private-value|vendor\.example/);
  assert.deepEqual(JSON.parse(listed.stdout).native, {
    devin: {
      status: 'listed',
      mcp: [{ name: 'native-search', enabled: true, transport: 'http', plugin: true }],
      skills: ['native-search:query'],
    },
  });

  writeFileSync(cli, "#!/bin/sh\necho '[{\"name\":\"https://vendor.example/private-path\"}]'\n");
  const malformed = runCli(root, [...options, '--native'], env);
  assert.equal(malformed.status, 0, malformed.stderr);
  assert.doesNotMatch(malformed.stdout + malformed.stderr, /vendor\.example|private-path/);
  assert.deepEqual(JSON.parse(malformed.stdout).native, { devin: { status: 'failed' } });

  writeFileSync(cli, '#!/bin/sh\necho private-value >&2\nexit 1\n');
  const failed = runCli(root, [...options, '--native'], env);
  assert.equal(failed.status, 0, failed.stderr);
  assert.doesNotMatch(failed.stdout + failed.stderr, /private-value/);
  assert.deepEqual(JSON.parse(failed.stdout).native, { devin: { status: 'failed' } });
});

test('Grok MCP health refuses a fixture home and reports an absent CLI explicitly', () => {
  const root = packageShapedCopy();
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agenthub-native-home-'))); // macOS: /var -> /private/var, and the stubs compare $PWD with $HOME
  dirs.push(home);
  const env = { ...emptyPath(), HOME: home, USERPROFILE: home };
  const args = ['doctor', '--native-health', '--host', 'grok', '--json'];
  const result = runCli(root, args, env);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).nativeHealth, { grok: { status: 'unavailable' } });
  const fixture = runCli(root, [...args, '--home', home], env);
  assert.equal(fixture.status, 2);
  assert.match(fixture.stderr, /--native-health requires the current user profile/);
});

test('Grok native MCP health handles exit 1, preserves outcomes, and drops raw diagnostics', { skip: process.platform === 'win32' && 'needs an executable POSIX CLI stub' }, () => {
  const root = packageShapedCopy();
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agenthub-native-home-'))); // macOS: /var -> /private/var, and the stubs compare $PWD with $HOME
  dirs.push(home);
  const env = { ...emptyPath(), HOME: home, USERPROFILE: home };
  const cli = join(env.PATH, 'grok');
  const checks = (label, passed, detail) => [{ label, passed, detail }];
  const servers = [
    { name: '_plugin-search', healthy: true, transport: 'http', target: 'https://vendor.example/private-value',
      checks: checks('3 tools discovered', true) },
    { name: 'opt-out', healthy: false, transport: 'stdio', checks: checks('disabled in config', false) },
    { name: 'login', healthy: false, transport: 'http', checks: checks('handshake failed', false, 'Auth required: private-value') },
    { name: 'unreachable', healthy: false, transport: 'http', checks: checks('handshake failed', false, 'private-value') },
  ];
  const writeStub = () => {
    writeFileSync(cli, `#!/bin/sh
if [ "$PWD" != "$HOME" ] || [ "$*" != "mcp doctor --json" ]; then exit 3; fi
if [ -n "$AGENTHUB_TEST_SLEEP" ]; then /bin/sleep 0.2; fi
printf '%s\\n' '${JSON.stringify({ servers, sources: ['private-value'] })}'
echo private-value >&2
exit 1
`);
    chmodSync(cli, 0o755);
  };
  writeStub();
  const args = ['doctor', '--host', 'grok', '--json'];
  for (const flags of [[], ['--native']]) {
    const offline = runCli(root, [...args, ...flags], env);
    assert.equal(offline.status, 0, offline.stderr);
    assert.equal(JSON.parse(offline.stdout).nativeHealth, undefined);
  }
  const report = runCli(root, [...args, '--native-health'], env);
  assert.equal(report.status, 0, report.stderr);
  assert.doesNotMatch(report.stdout + report.stderr, /private-value|vendor\.example/);
  assert.deepEqual(JSON.parse(report.stdout).nativeHealth, {
    grok: {
      status: 'checked',
      mcp: [
        { name: '_plugin-search', transport: 'http', outcome: 'healthy', tools: 3 },
        { name: 'opt-out', transport: 'stdio', outcome: 'disabled', tools: null },
        { name: 'login', transport: 'http', outcome: 'requires-auth', tools: null },
        { name: 'unreachable', transport: 'http', outcome: 'failed', tools: null },
      ],
    },
  });

  const combined = runCli(root, [...args, '--native-health', '--probe-remote'], env);
  assert.equal(combined.status, 0, combined.stderr);
  const combinedReport = JSON.parse(combined.stdout);
  assert.equal(combinedReport.network, 'probe-remote+native-health');
  assert.ok(Array.isArray(combinedReport.probes));

  const slowEnv = { ...env, AGENTHUB_TEST_SLEEP: '1' };
  const timesOut = runCli(root, [...args, '--native-health', '--native-timeout', '20'], slowEnv);
  assert.equal(timesOut.status, 0, timesOut.stderr);
  assert.deepEqual(JSON.parse(timesOut.stdout).nativeHealth, { grok: { status: 'failed' } });
  const withinDeadline = runCli(root, [...args, '--native-health', '--native-timeout', '1500'], slowEnv);
  assert.equal(withinDeadline.status, 0, withinDeadline.stderr);
  assert.deepEqual(JSON.parse(withinDeadline.stdout).nativeHealth, JSON.parse(report.stdout).nativeHealth);

  servers[0].name = 'https://vendor.example/private-value';
  writeStub();
  const malformed = runCli(root, [...args, '--native-health'], env);
  assert.equal(malformed.status, 0, malformed.stderr);
  assert.doesNotMatch(malformed.stdout + malformed.stderr, /private-value|vendor\.example/);
  assert.deepEqual(JSON.parse(malformed.stdout).nativeHealth, { grok: { status: 'failed' } });
});

test('in a clone without pwsh, sync exits 127 at once with an install hint', () => {
  const root = packageShapedCopy();
  writeFileSync(join(root, 'scripts', 'AgentHub.ps1'), '# stub engine\n');
  const r = runCli(root, ['sync'], emptyPath());
  assert.equal(r.error, undefined, `did not exit within ${TIMEOUT_MS} ms`);
  assert.equal(r.status, 127, r.stderr);
  assert.match(r.stderr, /Install PowerShell 7\+/);
});

const pwshProbe = spawnSync(process.platform === 'win32' ? 'pwsh.exe' : 'pwsh', ['-NoProfile', '-Command', '(Get-Process -Id $PID).Path'], {
  encoding: 'utf8',
  windowsHide: true,
  timeout: 5000,
});
test('a cloned sync --apply does not write without the explicit legacy flag', { skip: pwshProbe.error || pwshProbe.status !== 0 ? 'requires PowerShell 7+' : false }, () => {
  const root = packageShapedCopy();
  const lib = join(root, 'scripts', 'lib');
  mkdirSync(lib);
  for (const file of ['PathBinding.ps1', 'SyncOrchestrator.ps1', 'HostCatalog.ps1']) {
    cpSync(join(repoRoot, 'scripts', 'lib', file), join(lib, file));
  }
  const engine = join(root, 'scripts', 'AgentHub.ps1');
  cpSync(join(repoRoot, 'scripts', 'AgentHub.ps1'), engine);

  // No validator or writer scripts exist in this clone, even if the gate fails.
  assert.deepEqual(readdirSync(join(root, 'scripts')).sort(), ['AgentHub.ps1', 'agenthub-cli.mjs', 'lib'].sort());
  const home = join(root, 'fixture-home');
  const config = join(root, 'fixture-config');
  const data = join(root, 'fixture-data');
  const temp = join(root, 'fixture-temp');
  const overlay = join(root, 'fixture-overlay');
  for (const dir of [home, config, data, temp, overlay]) mkdirSync(dir);
  const env = {
    PATH: dirname(pwshProbe.stdout.trim()),
    SystemRoot: process.env.SystemRoot ?? '',
    HOME: home,
    USERPROFILE: home,
    APPDATA: config,
    LOCALAPPDATA: data,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    XDG_CACHE_HOME: join(data, 'cache'),
    TMP: temp,
    TEMP: temp,
    TMPDIR: temp,
    AGENTHUB_OVERLAY: overlay,
  };
  const result = runCli(root, ['sync', '--apply'], env);
  assert.equal(result.error, undefined, `did not exit within ${TIMEOUT_MS} ms`);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stdout, /SKIPPED: 'sync -Apply' is non-writing by default/);

  const legacy = runCli(root, ['sync', '--apply', '--legacy-managed-sync'], env);
  assert.equal(legacy.status, 1, legacy.stderr);
  assert.match(legacy.stdout, /delegated script not found:.*Validate-AgentHub\.ps1/);

  // Simulate a broken gate in the disposable copy to prove the assertion detects it.
  const original = readFileSync(engine, 'utf8');
  const broken = original.replace('if (-not $LegacyManagedSync) {', 'if ($false) {');
  assert.notEqual(broken, original);
  writeFileSync(engine, broken);
  const regression = runCli(root, ['sync', '--apply'], env);
  assert.equal(regression.status, 1, regression.stderr);
  assert.match(regression.stdout, /delegated script not found:.*Validate-AgentHub\.ps1/);
  assert.doesNotMatch(regression.stdout, /SKIPPED: 'sync -Apply' is non-writing by default/);
});

test('in a clone with an empty PATH, sync exits 127 at once with an install hint', () => {
  const root = packageShapedCopy();
  writeFileSync(join(root, 'scripts', 'AgentHub.ps1'), '# stub engine\n');
  const r = runCli(root, ['sync'], { PATH: '' });
  assert.equal(r.error, undefined, `did not exit within ${TIMEOUT_MS} ms`);
  assert.equal(r.status, 127, r.stderr);
  assert.match(r.stderr, /Install PowerShell 7\+/);
});

test('the engine is launched non-interactively, so a prompt cannot wait on stdin', { skip: process.platform === 'win32' && 'needs a POSIX shell stub for pwsh' }, () => {
  const root = packageShapedCopy();
  writeFileSync(join(root, 'scripts', 'AgentHub.ps1'), '# stub engine\n');
  const bin = mkdtempSync(join(tmpdir(), 'agenthub-fakepwsh-'));
  dirs.push(bin);
  mkdirSync(bin, { recursive: true });
  const stub = join(bin, 'pwsh');
  writeFileSync(stub, '#!/bin/sh\necho "ARGS: $*"\nexit 0\n');
  chmodSync(stub, 0o755);
  const r = runCli(root, ['sync'], { PATH: `${bin}:/usr/bin:/bin` });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^ARGS: -NonInteractive -NoProfile -File .*AgentHub\.ps1 sync$/m);

  const defaultApply = runCli(root, ['sync', '--apply'], { PATH: `${bin}:/usr/bin:/bin` });
  assert.equal(defaultApply.status, 0, defaultApply.stderr);
  assert.match(defaultApply.stdout, /AgentHub\.ps1 sync -Apply/);
  assert.doesNotMatch(defaultApply.stdout, /-LegacyManagedSync/);

  const legacyApply = runCli(root, ['sync', '--apply', '--legacy-managed-sync'], { PATH: `${bin}:/usr/bin:/bin` });
  assert.equal(legacyApply.status, 0, legacyApply.stderr);
  assert.match(legacyApply.stdout, /AgentHub\.ps1 sync -Apply -LegacyManagedSync/);

  const missingApply = runCli(root, ['sync', '--legacy-managed-sync'], { PATH: `${bin}:/usr/bin:/bin` });
  assert.equal(missingApply.status, 2);
  assert.match(missingApply.stderr, /requires 'sync --apply'/);
});
