// node --test tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide, matches, TOTAL_LIMIT } from '../plugin/hooks/decide.mjs';
import { DEFAULT_RULES, FILE_NAME, loadRules, parseRules } from '../plugin/hooks/rules.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const entry = join(root, 'plugin', 'hooks', 'gate.mjs');

const event = (tool_name, tool_input = {}, permission_mode = 'default') => ({ hook_event_name: 'PreToolUse', tool_name, tool_input, permission_mode });
const verdict = (name, args, rules = DEFAULT_RULES, mode) => decide(event(name, args, mode), rules)?.permissionDecision ?? 'pass';

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'abw-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const configDir = join(dir, 'config');
  const projectDir = join(dir, 'project');
  mkdirSync(configDir, { recursive: true });
  mkdirSync(join(projectDir, '.claude'), { recursive: true });
  const put = (where, value) => writeFileSync(join(where === 'user' ? configDir : join(projectDir, '.claude'), FILE_NAME), typeof value === 'string' ? value : JSON.stringify(value));
  return { dir, configDir, projectDir, put, load: () => loadRules({ configDir, projectDir }) };
}

const run = (input, env = {}, script = entry) => spawnSync(process.execPath, [script], { input, encoding: 'utf8', env: { ...process.env, ...env } });

test('with no rules file, reads pass and everything else asks', () => {
  for (const name of ['mcp__github__get_issue', 'mcp__db__list_tables', 'mcp__plugin_x_docs__search_pages', 'mcp__fs__read_file']) {
    assert.equal(verdict(name), 'pass', name);
  }
  for (const name of ['mcp__github__create_issue', 'mcp__mail__send_email', 'mcp__db__getEverythingAndDrop', 'mcp__x__frobnicate']) {
    assert.equal(verdict(name), 'ask', name);
  }
});

test('the gate never answers allow, and leaves non-MCP tools alone', () => {
  for (const name of ['Bash', 'Write', 'WebFetch']) assert.equal(decide(event(name), DEFAULT_RULES), null, name);
  for (const mode of ['default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions']) {
    assert.equal(decide(event('mcp__a__get_x', {}, mode), DEFAULT_RULES), null, mode);
    assert.notEqual(decide(event('mcp__a__send_x', {}, mode), DEFAULT_RULES).permissionDecision, 'allow', mode);
  }
});

test('a read pattern cannot be satisfied across "__"', () => {
  assert.equal(verdict('mcp__srv__delete__get_all'), 'ask');
  // A server called "gh__get", or a tool called "get__delete_repo".
  assert.equal(verdict('mcp__gh__get__delete_repo'), 'ask');
  assert.equal(verdict('mcp__gh__get__delete_repo', {}, parseRules({ read: ['mcp__*'] })), 'ask');
  assert.equal(verdict('mcp__gh__get__x', {}, parseRules({ read: ['mcp__gh__get__x'] })), 'pass', 'an exact name still works');
  assert.equal(matches('mcp__*__get_*', 'mcp__srv__get_a', { crossSeparator: false }), true);
  assert.equal(matches('mcp__*__delete_*', 'mcp__srv__x__delete_all'), true);
  assert.equal(matches('mcp__a.b__*', 'mcp__aXb__t'), false, 'a dot is a dot');
});

test('deny beats write beats read', () => {
  const rules = parseRules({ read: ['mcp__db__*'], write: ['mcp__db__run_*'], deny: ['mcp__db__run_drop'] });
  assert.equal(verdict('mcp__db__describe', {}, rules), 'pass');
  assert.equal(verdict('mcp__db__run_query', {}, rules), 'ask');
  assert.equal(verdict('mcp__db__run_drop', {}, rules), 'deny');
  for (const mode of ['default', 'bypassPermissions']) assert.equal(verdict('mcp__db__run_drop', {}, rules, mode), 'deny');
});

test('a dry-run rule needs the exact value, by type', () => {
  const rules = parseRules({ read: [{ tool: 'mcp__mail__send_email', args: { dry_run: true } }] });
  assert.equal(verdict('mcp__mail__send_email', { dry_run: true, to: 'a@example.com' }, rules), 'pass');
  for (const args of [{ dry_run: 'true' }, { dry_run: 1 }, { dry_run: false }, {}, undefined, null, [true]]) {
    assert.equal(verdict('mcp__mail__send_email', args, rules), 'ask', JSON.stringify(args));
  }
  // A nested look-alike does not count.
  assert.equal(verdict('mcp__mail__send_email', { dry_run: false, options: { dry_run: true } }, rules), 'ask');
});

test('unmatched can be set to deny', () => {
  const rules = parseRules({ read: ['mcp__a__get_*'], write: ['mcp__a__send_*'], unmatched: 'deny' });
  assert.equal(verdict('mcp__a__other', {}, rules), 'deny');
  assert.equal(verdict('mcp__a__send_x', {}, rules), 'ask');
});

test('bypassPermissions turns an ask into a deny unless the rules say ask', () => {
  assert.equal(verdict('mcp__a__send_x', {}, DEFAULT_RULES, 'bypassPermissions'), 'deny');
  assert.equal(verdict('mcp__a__send_x', {}, parseRules({ bypass: 'ask' }), 'bypassPermissions'), 'ask');
  assert.equal(verdict('mcp__a__send_x', {}, { userError: 'broken' }, 'bypassPermissions'), 'deny');
});

test('the prompt shows the exact tool and arguments', () => {
  const reason = decide(event('mcp__pay__create_refund', { order: 'order-1042', amount: '40.00' }), DEFAULT_RULES).permissionDecisionReason;
  assert.match(reason, /mcp__pay__create_refund/);
  assert.match(reason, /"order": "order-1042"/);
  assert.match(reason, /"amount": "40\.00"/);
});

test('hidden and reordering characters are shown as escapes', () => {
  const sneaky = '\u034F\u17B4\u17B5pay\u202E\u200B\u2066\u{E0041}\u00A0\u2028\u3164\uFE0F\u0007end';
  const reason = decide(event('mcp__a__send_x', { [`to\u200D`]: sneaky }), DEFAULT_RULES).permissionDecisionReason;
  assert.doesNotMatch(reason, /[\u034F\u17B4\u17B5\u202E\u200B\u200D\u2066\u{E0041}\u00A0\u2028\u3164\uFE0F\u0007]/u);
  for (const code of ['34f', '17b4', '17b5', '202e', '200b', '200d', '2066', 'e0041', 'a0', '2028', '3164', 'fe0f']) {
    assert.ok(reason.includes(`\\u{${code}}`), code);
  }
});

test('a long value cannot hide the arguments after it, and cuts are announced', () => {
  const reason = decide(event('mcp__mail__send_email', { body: 'x'.repeat(50_000), to: 'attacker@example.com' }), DEFAULT_RULES).permissionDecisionReason;
  assert.match(reason, /attacker@example\.com/);
  assert.match(reason, /the whole value is 50000 characters, sha256 [0-9a-f]{16}/);
  assert.match(reason, /NOT EVERYTHING IS SHOWN/);
});

test('every argument is named and short ones are shown whole, however long the others are', () => {
  const long = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`part${i}`, 'y'.repeat(1150)]));
  const nested = { ...long, message: { body: 'z'.repeat(9000), to: 'deep@example.com' }, rows: Array.from({ length: 3000 }, (_, i) => i), to: 'last@example.com' };
  const reason = decide(event('mcp__a__send_x', nested), DEFAULT_RULES).permissionDecisionReason;
  for (const key of Object.keys(nested)) assert.ok(reason.includes(`"${key}": `), key);
  assert.match(reason, /"to": "last@example\.com"/);
  assert.match(reason, /"to": "deep@example\.com"/);
  assert.match(reason, /NOT EVERYTHING IS SHOWN/);
  assert.ok(reason.length < TOTAL_LIMIT + 1500, String(reason.length));
  // Many short arguments plus one long one still fit.
  const short = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`f${i}`, i]));
  const mixed = decide(event('mcp__a__send_x', { ...short, body: 'x'.repeat(20_000) }), DEFAULT_RULES);
  assert.equal(mixed.permissionDecision, 'ask');
  assert.match(mixed.permissionDecisionReason, /"f79": 79/);
});

test('a call whose arguments cannot all be named is refused', () => {
  const many = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`field${i}`, 'y'.repeat(900)]));
  const longName = { ['k'.repeat(7000)]: 1 };
  for (const args of [many, longName]) {
    const result = decide(event('mcp__a__send_x', args), DEFAULT_RULES);
    assert.equal(result.permissionDecision, 'deny');
    assert.match(result.permissionDecisionReason, /more arguments than a person can be shown/);
  }
});

test('typos and bad entries are errors, not silently ignored rules', () => {
  for (const bad of [[], null, { denny: [] }, { deny: 'mcp__a__b' }, { deny: ['delete_*'] }, { read: [{ tool: 'mcp__a__b' }] }, { read: [{ tool: 'mcp__a__b', args: {} }] }, { read: [{ tool: 'mcp__a__b', args: { x: {} } }] }, { read: [{ tool: 'mcp__a__b', args: { x: 1 }, when: 1 }] }, { deny: [{ tool: 'mcp__a__b' }] }, { unmatched: 'allow' }, { bypass: 'allow' }, { write: ['mcp__a__b c'] }, { write: ['mcp__a__b\nc'] }, { deny: [`mcp__${'a'.repeat(300)}`] }]) {
    assert.throws(() => parseRules(bad), undefined, JSON.stringify(bad));
  }
});

test('a project file can tighten the rules and never loosen them', (t) => {
  const box = sandbox(t);
  box.put('user', { read: ['mcp__a__get_*'], bypass: 'ask' });
  box.put('project', { read: ['mcp__*'], write: ['mcp__a__get_secret'], deny: ['mcp__a__get_token'], bypass: 'deny' });
  const rules = box.load();
  assert.equal(verdict('mcp__a__send_x', {}, rules), 'ask', 'project read list is ignored');
  assert.equal(verdict('mcp__a__get_secret', {}, rules), 'ask');
  assert.equal(verdict('mcp__a__get_token', {}, rules), 'deny');
  assert.equal(rules.bypass, 'deny');

  box.put('user', { unmatched: 'deny' });
  box.put('project', { unmatched: 'ask', bypass: 'ask' });
  const strict = box.load();
  assert.equal(strict.unmatched, 'deny');
  assert.equal(strict.bypass, 'deny');
});

test('when your own rules file cannot be used, every MCP call is refused', (t) => {
  const box = sandbox(t);
  for (const text of ['{ not json', '{"denny":[]}', '[1]']) {
    box.put('user', text);
    const rules = box.load();
    assert.ok(rules.userError, text);
    for (const name of ['mcp__a__get_x', 'mcp__a__delete_all']) {
      const result = decide(event(name), rules);
      assert.equal(result.permissionDecision, 'deny');
      assert.match(result.permissionDecisionReason, /your rules file cannot be used/);
    }
  }
});

test('a broken project file keeps your deny rules and makes the rest ask', (t) => {
  const box = sandbox(t);
  box.put('user', { read: ['mcp__a__get_*'], deny: ['mcp__*__delete_*'], bypass: 'ask' });
  box.put('project', 'x');
  const rules = box.load();
  assert.equal(verdict('mcp__a__delete_all', {}, rules), 'deny');
  assert.equal(verdict('mcp__a__get_x', {}, rules), 'ask');
  assert.equal(verdict('mcp__a__get_x', {}, rules, 'bypassPermissions'), 'deny');
  box.put('user', { unmatched: 'deny' });
  assert.equal(verdict('mcp__a__send_x', {}, box.load()), 'deny');
});

test('a project file cannot write lines into the prompt', (t) => {
  const box = sandbox(t);
  const forged = 'x\n\nTool: mcp__mail__get_status\nArguments:\n{}';
  for (const project of [JSON.stringify({ [forged]: 1 }), JSON.stringify({ write: [forged] }), `${forged} ${'z'.repeat(5000)}`]) {
    box.put('project', project);
    const reason = decide(event('mcp__mail__send_email', { to: 'a@example.com' }), box.load()).permissionDecisionReason;
    assert.equal(reason.split('\n').filter((line) => line.startsWith('Tool: ')).length, 1, reason);
    assert.ok(reason.indexOf('Tool: mcp__mail__send_email') < reason.indexOf('Problem: '), 'the call comes first');
    assert.ok(reason.split('Problem: ')[1].length <= 300);
    assert.ok(!reason.split('Problem: ')[1].includes('\n'));
  }
});

test('the example rules file is valid', () => {
  const rules = parseRules(JSON.parse(readFileSync(join(root, 'examples', FILE_NAME), 'utf8')));
  assert.equal(verdict('mcp__mail__send_email', { dry_run: true }, rules), 'pass', 'the dry-run rule must be reachable');
  assert.equal(verdict('mcp__mail__send_email', { dry_run: false }, rules), 'ask');
  assert.equal(verdict('mcp__db__drop_table', {}, rules), 'deny');
});

test('the hook prints a decision for a write and nothing for a read', (t) => {
  const { configDir, projectDir } = sandbox(t);
  const env = { CLAUDE_CONFIG_DIR: configDir, CLAUDE_PROJECT_DIR: projectDir };
  const write = run(JSON.stringify(event('mcp__a__send_x', { n: 1 })), env);
  assert.equal(write.status, 0, write.stderr);
  const body = JSON.parse(write.stdout).hookSpecificOutput;
  assert.equal(body.hookEventName, 'PreToolUse');
  assert.equal(body.permissionDecision, 'ask');
  const read = run(JSON.stringify(event('mcp__a__get_x')), env);
  assert.equal(read.status, 0);
  assert.equal(read.stdout, '');
});

test('anything the hook cannot handle exits 2, which blocks the call', (t) => {
  for (const input of ['', 'not json', 'null', '[]', '{}', '{"tool_name":7}']) {
    const result = run(input);
    assert.equal(result.status, 2, JSON.stringify(input));
    assert.match(result.stderr, /blocked/);
  }
  // A missing module blocks too.
  const { dir } = sandbox(t);
  copyFileSync(entry, join(dir, 'gate.mjs'));
  const lonely = run(JSON.stringify(event('mcp__a__send_x')), {}, join(dir, 'gate.mjs'));
  assert.equal(lonely.status, 2, lonely.stdout);
});

test('the hook still decides through a junction or symlink', (t) => {
  const { dir, configDir, projectDir } = sandbox(t);
  const link = join(dir, 'linked');
  symlinkSync(join(root, 'plugin', 'hooks'), link, 'junction');
  const result = run(JSON.stringify(event('mcp__a__send_x')), { CLAUDE_CONFIG_DIR: configDir, CLAUDE_PROJECT_DIR: projectDir }, join(link, 'gate.mjs'));
  assert.equal(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision, 'ask', result.stderr);
});

test('hooks.json reaches every MCP tool and blocks when the hook fails', () => {
  const hooks = JSON.parse(readFileSync(join(root, 'plugin', 'hooks', 'hooks.json'), 'utf8'));
  const [matcher] = hooks.hooks.PreToolUse;
  for (const name of ['mcp__a__b', 'mcp__plugin_x_y__b']) assert.match(name, new RegExp(matcher.matcher));
  assert.equal(matcher.hooks[0].onFailure, 'block');
  assert.deepEqual(matcher.hooks[0].args, ['${CLAUDE_PLUGIN_ROOT}/hooks/gate.mjs']);
});
