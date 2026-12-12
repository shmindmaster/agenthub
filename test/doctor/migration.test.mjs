import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { migrateOwnedBlock, rollbackOwnedBlock } from '../../src/migration/owned-block.js';

const owner = 'legacy-policy';
const replacementSha256 = sha256('new optional note\n');
const original = [
  '# Native instructions',
  'keep this user-owned line',
  `<!-- agenthub:owned:${owner} -->`,
  'old AgentHub text',
  `<!-- /agenthub:owned:${owner} -->`,
  'keep this vendor-owned line',
  '',
].join('\n');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agenthub-migration-'));
  const file = join(dir, 'instructions.md');
  const replacementFile = join(dir, 'replacement.md');
  const journal = join(dir, 'migration.json');
  writeFileSync(file, original);
  writeFileSync(replacementFile, 'new optional note\n');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file, replacementFile, journal };
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

test('migration preview is read-only and refuses unknown ownership', (t) => {
  const f = fixture(t);
  const result = migrateOwnedBlock({ file: f.file, owner, replacementFile: f.replacementFile });
  assert.equal(result.status, 'preview');
  assert.equal(readFileSync(f.file, 'utf8'), original);
  assert.match(result.content, /keep this user-owned line/);
  assert.match(result.content, /keep this vendor-owned line/);
  assert.throws(() => migrateOwnedBlock({
    file: f.file,
    owner: 'not-owned',
    replacementFile: f.replacementFile,
    apply: true,
    expectedSha256: sha256(original),
    expectedReplacementSha256: replacementSha256,
    journal: f.journal,
  }), /ownership marker pair/);
  assert.equal(readFileSync(f.file, 'utf8'), original);
});

test('apply requires matching hashes and refuses unsafe mutation', (t) => {
  const f = fixture(t);
  const before = statSync(f.file);
  const entriesBefore = readdirSync(f.dir).sort();
  assert.throws(() => migrateOwnedBlock({
    file: f.file,
    owner,
    replacementFile: f.replacementFile,
    apply: true,
    expectedSha256: '0'.repeat(64),
    expectedReplacementSha256: replacementSha256,
    journal: f.journal,
  }), /input changed/);
  assert.equal(readFileSync(f.file, 'utf8'), original);

  assert.throws(() => migrateOwnedBlock({
    file: f.file,
    owner,
    replacementFile: f.replacementFile,
    apply: true,
    expectedSha256: sha256(original),
    expectedReplacementSha256: replacementSha256,
    journal: f.journal,
  }), /apply is unavailable/);
  assert.equal(readFileSync(f.file, 'utf8'), original);
  assert.equal(statSync(f.file).mode, before.mode);
  assert.deepEqual(readdirSync(f.dir).sort(), entriesBefore);
  assert.equal(existsSync(f.journal), false);
});

test('apply rejects a changed preview input without replacing the newer file', (t) => {
  const f = fixture(t);
  const preview = migrateOwnedBlock({ file: f.file, owner, replacementFile: f.replacementFile });
  const newer = original.replace('keep this user-owned line', 'concurrent native edit');
  writeFileSync(f.file, newer);
  const modeBeforeApply = statSync(f.file).mode;

  assert.throws(() => migrateOwnedBlock({
    file: f.file,
    owner,
    replacementFile: f.replacementFile,
    apply: true,
    expectedSha256: preview.sha256,
    expectedReplacementSha256: preview.replacementSha256,
    journal: f.journal,
  }), /input changed/);
  assert.equal(readFileSync(f.file, 'utf8'), newer);
  assert.equal(statSync(f.file).mode, modeBeforeApply);
  assert.equal(existsSync(f.journal), false);
  assert.deepEqual(readdirSync(f.dir).sort(), ['instructions.md', 'replacement.md']);
});

function existingJournal(f) {
  const beforeBlock = 'old AgentHub text\n';
  const afterBlock = 'new optional note\n';
  writeFileSync(f.journal, JSON.stringify({
    version: 1, file: f.file, owner, beforeBlock, afterBlock,
    beforeBlockSha256: sha256(beforeBlock), afterBlockSha256: sha256(afterBlock),
  }));
  const current = original.replace(beforeBlock, afterBlock).replace('keep this user-owned line', 'later user edit');
  writeFileSync(f.file, current);
  return current;
}

test('rollback previews existing journals but refuses unsafe mutation', (t) => {
  const f = fixture(t);
  const current = existingJournal(f);
  const preview = rollbackOwnedBlock({ journal: f.journal });
  assert.equal(preview.status, 'preview');
  assert.match(preview.content, /later user edit/);
  assert.match(preview.content, /old AgentHub text/);
  assert.throws(() => rollbackOwnedBlock({ journal: f.journal, apply: true }), /apply is unavailable/);
  assert.equal(readFileSync(f.file, 'utf8'), current);
});

test('rollback CLI preview reports that applying is unavailable', (t) => {
  const f = fixture(t);
  const current = existingJournal(f);
  const cli = join(process.cwd(), 'scripts', 'agenthub-cli.mjs');
  const result = spawnSync(process.execPath, [cli, 'rollback', '--journal', f.journal], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Rollback apply remains unavailable/);
  assert.doesNotMatch(result.stdout, /Re-run with --apply/);
  assert.equal(readFileSync(f.file, 'utf8'), current);
});

test('rollback reports a conflict rather than overwriting a changed owned block', (t) => {
  const f = fixture(t);
  const edited = existingJournal(f).replace('new optional note', 'native host edit');
  writeFileSync(f.file, edited);
  assert.throws(() => rollbackOwnedBlock({ journal: f.journal, apply: true }), /rollback conflict/);
  assert.equal(readFileSync(f.file, 'utf8'), edited);
});

test('apply rejects an altered replacement and requires its preview digest', (t) => {
  const f = fixture(t);
  const preview = migrateOwnedBlock({ file: f.file, owner, replacementFile: f.replacementFile });
  assert.equal(preview.replacementSha256, replacementSha256);
  assert.throws(() => migrateOwnedBlock({
    file: f.file, owner, replacementFile: f.replacementFile, apply: true,
    expectedSha256: preview.sha256, journal: f.journal,
  }), /expected-replacement-sha256 is required/);
  writeFileSync(f.replacementFile, 'different replacement\n');
  assert.throws(() => migrateOwnedBlock({
    file: f.file, owner, replacementFile: f.replacementFile, apply: true,
    expectedSha256: preview.sha256, expectedReplacementSha256: preview.replacementSha256, journal: f.journal,
  }), /replacement changed/);
  assert.equal(readFileSync(f.file, 'utf8'), original);
  assert.equal(existsSync(f.journal), false);
});

test('replacement digest binds the exact normalized block for the target newline convention', (t) => {
  const f = fixture(t);
  writeFileSync(f.file, original.replace(/\n/g, '\r\n'));
  const preview = migrateOwnedBlock({ file: f.file, owner, replacementFile: f.replacementFile });
  assert.equal(preview.replacementSha256, sha256('new optional note\r\n'));
  assert.match(preview.content, /new optional note\r\n/);
});

test('migration accepts exact marker lines with adjacent, empty blocks and rejects duplicates', (t) => {
  const f = fixture(t);
  const marked = '\t<!-- agenthub:owned:policy.v1_2 --> \r\n<!-- /agenthub:owned:policy.v1_2 -->';
  writeFileSync(f.file, marked);
  const preview = migrateOwnedBlock({ file: f.file, owner: 'policy.v1_2', replacementFile: f.replacementFile });
  assert.equal(preview.before, '');
  assert.equal(preview.content, marked.replace('\r\n', '\r\nnew optional note\r\n'));
  writeFileSync(f.file, `${marked}\n${marked}`);
  assert.throws(() => migrateOwnedBlock({
    file: f.file, owner: 'policy.v1_2', replacementFile: f.replacementFile,
  }), /expected exactly one ownership marker pair/);
});

test('BOM-prefixed files preserve bytes across multi-owner migration and rollback previews', (t) => {
  const f = fixture(t);
  for (const newline of ['\n', '\r\n']) {
    const text = '\uFEFF' + [
      '<!-- agenthub:owned:first -->', 'first content', '<!-- /agenthub:owned:first -->',
      'user content', '<!-- agenthub:owned:second -->', 'second content', '<!-- /agenthub:owned:second -->', '',
    ].join(newline);
    writeFileSync(f.file, text);
    const bytes = readFileSync(f.file);
    for (const target of ['first', 'second']) {
      writeFileSync(f.replacementFile, `${target} content${newline}`);
      const unchanged = migrateOwnedBlock({ file: f.file, owner: target, replacementFile: f.replacementFile });
      assert.equal(unchanged.status, 'unchanged');
      assert.equal(unchanged.content, text);
      assert.equal(unchanged.sha256, sha256(text));
      writeFileSync(f.replacementFile, 'new content\n');
      const preview = migrateOwnedBlock({ file: f.file, owner: target, replacementFile: f.replacementFile });
      assert.equal(preview.content, text.replace(`${target} content${newline}`, `new content${newline}`));
      assert.deepEqual(readFileSync(f.file), bytes);
      const beforeBlock = `${target} content${newline}`;
      const afterBlock = `new content${newline}`;
      writeFileSync(f.journal, '\uFEFF' + JSON.stringify({
        version: 1, file: f.file, owner: target, beforeBlock, afterBlock,
        beforeBlockSha256: sha256(beforeBlock), afterBlockSha256: sha256(afterBlock),
      }));
      const alreadyRestored = rollbackOwnedBlock({ journal: f.journal });
      assert.equal(alreadyRestored.status, 'unchanged');
      assert.equal(alreadyRestored.content, text);
      writeFileSync(f.file, preview.content);
      const previewBytes = readFileSync(f.file);
      assert.equal(rollbackOwnedBlock({ journal: f.journal }).content, text);
      assert.deepEqual(readFileSync(f.file), previewBytes);
      writeFileSync(f.file, text);
      assert.deepEqual(readFileSync(f.file), bytes);
    }
  }
});

test('a BOM cannot hide an overlapping or replacement ownership marker', (t) => {
  const f = fixture(t);
  const text = '\uFEFF<!-- agenthub:owned:first -->\n<!-- agenthub:owned:second -->\ntext\n<!-- /agenthub:owned:second -->\n<!-- /agenthub:owned:first -->\n';
  writeFileSync(f.file, text);
  assert.throws(() => migrateOwnedBlock({ file: f.file, owner: 'second', replacementFile: f.replacementFile }), /ambiguous|overlap/);
  writeFileSync(f.file, original);
  writeFileSync(f.replacementFile, '\uFEFF<!-- agenthub:owned:foreign -->\ntext\n<!-- /agenthub:owned:foreign -->');
  assert.throws(() => migrateOwnedBlock({ file: f.file, owner, replacementFile: f.replacementFile }), /ownership markers/);
});

test('migration and rollback reject nested and crossed blocks for either owner', (t) => {
  const f = fixture(t);
  const open = (id) => `<!-- agenthub:owned:${id} -->`;
  const close = (id) => `<!-- /agenthub:owned:${id} -->`;
  for (const newline of ['\n', '\r\n']) {
    for (const lines of [
      [open('a'), open('b'), 'content', close('b'), close('a')],
      [open('a'), open('b'), 'content', close('a'), close('b')],
    ]) {
      const current = lines.join(newline) + newline;
      writeFileSync(f.file, current);
      for (const target of ['a', 'b']) {
        assert.throws(() => migrateOwnedBlock({
          file: f.file, owner: target, replacementFile: f.replacementFile,
        }), /ambiguous|overlap/);
        const beforeBlock = `before${newline}`;
        const afterBlock = `after${newline}`;
        writeFileSync(f.journal, JSON.stringify({
          version: 1, file: f.file, owner: target, beforeBlock, afterBlock,
          beforeBlockSha256: sha256(beforeBlock), afterBlockSha256: sha256(afterBlock),
        }));
        assert.throws(() => rollbackOwnedBlock({ journal: f.journal }), /ambiguous|overlap/);
        assert.equal(readFileSync(f.file, 'utf8'), current);
      }
    }
  }
});

test('migration and rollback reject pairs potentially enclosed by unmatched markers', (t) => {
  const f = fixture(t);
  const open = (id) => `<!-- agenthub:owned:${id} -->`;
  const close = (id) => `<!-- /agenthub:owned:${id} -->`;
  for (const newline of ['\n', '\r\n']) {
    const block = (id) => [open(id), 'after', close(id)];
    for (const lines of [
      [...block('safe'), open('a'), ...block('b')],
      [...block('b'), close('a'), ...block('safe')],
    ]) {
      const current = lines.join(newline) + newline;
      writeFileSync(f.file, current);
      for (const target of ['b', 'safe']) {
        const beforeBlock = `before${newline}`;
        const afterBlock = `after${newline}`;
        writeFileSync(f.journal, JSON.stringify({
          version: 1, file: f.file, owner: target, beforeBlock, afterBlock,
          beforeBlockSha256: sha256(beforeBlock), afterBlockSha256: sha256(afterBlock),
        }));
        const migrate = () => migrateOwnedBlock({ file: f.file, owner: target, replacementFile: f.replacementFile });
        const rollback = () => rollbackOwnedBlock({ journal: f.journal });
        if (target === 'b') {
          assert.throws(migrate, /ambiguous|overlap/);
          assert.throws(rollback, /ambiguous|overlap/);
        } else {
          assert.equal(migrate().status, 'preview');
          assert.equal(rollback().status, 'preview');
        }
        assert.equal(readFileSync(f.file, 'utf8'), current);
      }
    }
  }
});

test('replacement and rollback refuse marker lines for any owner after newline normalization', (t) => {
  const f = fixture(t);
  for (const newline of ['\n', '\r\n']) {
    writeFileSync(f.file, original.replace(/\n/g, newline));
    for (const replacement of [
      `<!-- agenthub:owned:foreign -->${newline}foreign${newline}<!-- /agenthub:owned:foreign -->`,
      '<!-- agenthub:owned:foreign -->',
      '\t<!-- /agenthub:owned:foreign --> ',
      '<!-- agenthub:owned:foreign -->\rforeign',
    ]) {
      writeFileSync(f.replacementFile, replacement);
      assert.throws(() => migrateOwnedBlock({
        file: f.file, owner, replacementFile: f.replacementFile,
      }), /replacement content must not include ownership markers/);
    }
  }
  const current = existingJournal(f);
  const beforeBlock = '<!-- agenthub:owned:foreign -->\nforeign\n<!-- /agenthub:owned:foreign -->\n';
  const afterBlock = 'new optional note\n';
  writeFileSync(f.journal, JSON.stringify({
    version: 1, file: f.file, owner, beforeBlock, afterBlock,
    beforeBlockSha256: sha256(beforeBlock), afterBlockSha256: sha256(afterBlock),
  }));
  assert.throws(() => rollbackOwnedBlock({ journal: f.journal }), /replacement content must not include ownership markers/);
  assert.equal(readFileSync(f.file, 'utf8'), current);
});

test('migration and rollback preserve disjoint owned blocks and user content', (t) => {
  const f = fixture(t);
  for (const newline of ['\n', '\r\n']) {
    const other = ['<!-- agenthub:owned:other -->', 'other content', '<!-- /agenthub:owned:other -->'].join(newline);
    const current = `${other}${newline}user text${newline}${original.replace(/\n/g, newline)}`;
    writeFileSync(f.file, current);
    const preview = migrateOwnedBlock({ file: f.file, owner, replacementFile: f.replacementFile });
    assert.ok(preview.content.startsWith(`${other}${newline}user text${newline}`));
    assert.equal(readFileSync(f.file, 'utf8'), current);
    const beforeBlock = `old AgentHub text${newline}`;
    const afterBlock = `new optional note${newline}`;
    writeFileSync(f.file, preview.content);
    writeFileSync(f.journal, JSON.stringify({
      version: 1, file: f.file, owner, beforeBlock, afterBlock,
      beforeBlockSha256: sha256(beforeBlock), afterBlockSha256: sha256(afterBlock),
    }));
    assert.equal(rollbackOwnedBlock({ journal: f.journal }).content, current);
    assert.throws(() => rollbackOwnedBlock({ journal: f.journal, apply: true }), /apply is unavailable/);
    assert.equal(readFileSync(f.file, 'utf8'), preview.content);
  }
});

test('migration CLI rejects valued flags, unknown options, duplicates, and mixed help without writing', (t) => {
  const f = fixture(t);
  const cli = join(process.cwd(), 'scripts', 'agenthub-cli.mjs');
  const base = [
    cli, 'migrate', '--file', f.file, '--owner', owner, '--replacement-file', f.replacementFile,
    '--expected-sha256', sha256(original), '--journal', f.journal,
  ];
  const cases = [
    { args: [...base, '--apply=false'], message: /--apply does not accept a value/ },
    { args: [...base, '--bogus'], message: /unknown option '--bogus' for migrate/ },
    { args: [...base, '--apply', '--apply'], message: /--apply may be specified only once/ },
    { args: [cli, 'rollback', '--journal', f.journal, '--file', f.file], message: /unknown option '--file' for rollback/ },
    { args: [cli, 'migrate', '--help', '--apply'], message: /--help must be used alone/ },
  ];
  for (const { args, message } of cases) {
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, message);
    assert.equal(readFileSync(f.file, 'utf8'), original);
    assert.equal(existsSync(f.journal), false, 'invalid options must not create a journal');
  }
});

test('migration and rollback CLI sanitize file content and errors before terminal output', (t) => {
  const f = fixture(t);
  const cli = join(process.cwd(), 'scripts', 'agenthub-cli.mjs');
  const dangerous = '\x1b[2J\x1b]0;title\x07\x00\x7f\u009b\u202e';
  const before = `before${dangerous} text\n`;
  const after = `after${dangerous} text\n`;
  const source = original.replace('old AgentHub text\n', before);
  writeFileSync(f.file, source);
  writeFileSync(f.replacementFile, after);
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', windowsHide: true });
  const safeOutput = (result) => {
    assert.doesNotMatch(result.stdout + result.stderr, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
  };
  const preview = run(['migrate', '--file', f.file, '--owner', owner, '--replacement-file', f.replacementFile]);
  assert.equal(preview.status, 0, preview.stderr);
  safeOutput(preview);
  assert.match(preview.stdout, /-before/);
  assert.match(preview.stdout, /\+after/);
  assert.equal(readFileSync(f.file, 'utf8'), source);
  const current = original.replace('old AgentHub text\n', after);
  writeFileSync(f.file, current);
  writeFileSync(f.journal, JSON.stringify({
    version: 1, file: f.file, owner, beforeBlock: before, afterBlock: after,
    beforeBlockSha256: sha256(before), afterBlockSha256: sha256(after),
  }));
  const rollback = run(['rollback', '--journal', f.journal]);
  assert.equal(rollback.status, 0, rollback.stderr);
  safeOutput(rollback);
  assert.match(rollback.stdout, /-after/);
  assert.match(rollback.stdout, /\+before/);
  assert.equal(readFileSync(f.file, 'utf8'), current);
  const error = run(['migrate', `--invalid${dangerous.replace('\x00', '')}`]);
  assert.equal(error.status, 2);
  safeOutput(error);
  writeFileSync(f.journal, `{"bad": "${dangerous}"}`);
  const journalError = run(['rollback', '--journal', f.journal]);
  assert.equal(journalError.status, 2);
  safeOutput(journalError);
});

test('the published Node CLI previews and refuses unsafe apply', (t) => {
  const f = fixture(t);
  const cli = join(process.cwd(), 'scripts', 'agenthub-cli.mjs');
  const preview = spawnSync(process.execPath, [
    cli, 'migrate', '--file', f.file, '--owner', owner, '--replacement-file', f.replacementFile,
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /No files changed/);
  assert.equal(readFileSync(f.file, 'utf8'), original);

  const apply = spawnSync(process.execPath, [
    cli, 'migrate', '--file', f.file, '--owner', owner, '--replacement-file', f.replacementFile,
    '--expected-sha256', sha256(original), '--expected-replacement-sha256', replacementSha256,
    '--journal', f.journal, '--apply',
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(apply.status, 2, apply.stderr);
  assert.match(apply.stderr, /apply is unavailable/);
  assert.equal(readFileSync(f.file, 'utf8'), original);
  assert.equal(existsSync(f.journal), false);
});
