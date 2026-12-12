// @ts-check
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

/**
 * Replace only the content inside an explicitly owned instruction block.
 * Files without one unambiguous owner marker are deliberately not migrated.
 *
 * @param {{ file: string, owner: string, replacementFile: string, expectedSha256?: string, expectedReplacementSha256?: string, apply?: boolean, journal?: string }} options
 */
export function migrateOwnedBlock(options) {
  const file = resolve(options.file);
  const owner = validateOwner(options.owner);
  const original = readUtf8File(file);
  const replacement = normalizeReplacement(readUtf8File(resolve(options.replacementFile)), owner, original);
  const block = locateBlock(original, owner);
  const actualSha256 = hash(original);
  const expectedSha256 = options.expectedSha256?.toLowerCase();
  const replacementSha256 = hash(replacement);
  const expectedReplacementSha256 = options.expectedReplacementSha256?.toLowerCase();
  if (expectedSha256 && !/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw new Error('--expected-sha256 must be a 64-character SHA-256 hex digest');
  }
  if (options.apply && !expectedSha256) {
    throw new Error('--expected-sha256 is required with --apply');
  }
  if (expectedReplacementSha256 && !/^[a-f0-9]{64}$/.test(expectedReplacementSha256)) {
    throw new Error('--expected-replacement-sha256 must be a 64-character SHA-256 hex digest');
  }
  if (options.apply && !expectedReplacementSha256) {
    throw new Error('--expected-replacement-sha256 is required with --apply');
  }
  if (expectedReplacementSha256 && expectedReplacementSha256 !== replacementSha256) {
    throw new Error(`replacement changed: expected SHA-256 ${expectedReplacementSha256}, found ${replacementSha256}`);
  }
  if (block.content === replacement) {
    return { status: 'unchanged', file, owner, sha256: actualSha256, replacementSha256, content: original };
  }
  if (expectedSha256 && expectedSha256 !== actualSha256) {
    throw new Error(`input changed: expected SHA-256 ${expectedSha256}, found ${actualSha256}`);
  }

  const updated = original.slice(0, block.start) + replacement + original.slice(block.end);
  if (!options.apply) {
    return { status: 'preview', file, owner, sha256: actualSha256, replacementSha256, content: updated, before: block.content, after: replacement };
  }

  assertSafeMutationAvailable();
  if (!options.journal) throw new Error('--journal is required with --apply so this migration can be rolled back');
  const journal = resolve(options.journal);
  if (samePath(file, journal)) throw new Error('the journal path must not be the target file');
  const record = {
    version: 1,
    file,
    owner,
    beforeBlock: block.content,
    afterBlock: replacement,
    beforeBlockSha256: hash(block.content),
    afterBlockSha256: hash(replacement),
  };
  writeJournal(journal, record);

  // Recheck immediately before the atomic replacement to avoid overwriting a
  // native/user update that arrived after the first hash check.
  const latest = readUtf8File(file);
  const latestBlock = locateBlock(latest, owner);
  if (hash(latest) !== actualSha256 || latestBlock.content !== block.content) {
    throw new Error('input changed during migration; target was left unchanged (journal retained)');
  }
  atomicReplace(file, updated);
  return { status: 'applied', file, owner, sha256: hash(updated), journal };
}

/**
 * Restore the prior owned block only while the current owned block still
 * matches the migration receipt. Other edits outside the block are preserved.
 * @param {{ journal: string, apply?: boolean }} options
 */
export function rollbackOwnedBlock(options) {
  const journalPath = resolve(options.journal);
  const record = readJournal(journalPath);
  const current = readUtf8File(record.file);
  const block = locateBlock(current, record.owner);

  if (block.content === record.beforeBlock) {
    return { status: 'unchanged', file: record.file, owner: record.owner, content: current };
  }
  if (hash(block.content) !== record.afterBlockSha256) {
    throw new Error(`rollback conflict: the '${record.owner}' block changed after migration; target was left unchanged`);
  }

  const restored = current.slice(0, block.start) + record.beforeBlock + current.slice(block.end);
  if (!options.apply) {
    return { status: 'preview', file: record.file, owner: record.owner, content: restored, before: block.content, after: record.beforeBlock };
  }

  assertSafeMutationAvailable();
  const latest = readUtf8File(record.file);
  const latestBlock = locateBlock(latest, record.owner);
  if (hash(latestBlock.content) !== record.afterBlockSha256) {
    throw new Error(`rollback conflict: the '${record.owner}' block changed during rollback; target was left unchanged`);
  }
  atomicReplace(record.file, latest.slice(0, latestBlock.start) + record.beforeBlock + latest.slice(latestBlock.end));
  return { status: 'rolled-back', file: record.file, owner: record.owner };
}

function assertSafeMutationAvailable() {
  throw new Error('apply is unavailable: concurrent-write and file metadata preservation cannot be guaranteed; use preview only');
}

/** @param {string} owner */
function validateOwner(owner) {
  if (!/^[a-zA-Z0-9._-]+$/.test(owner)) throw new Error('owner must contain only letters, numbers, dot, underscore or hyphen');
  return owner;
}

/** @param {string} text @param {string} owner @param {string} original */
function normalizeReplacement(text, owner, original) {
  const open = marker(owner, false);
  const close = marker(owner, true);
  if (text.includes(open) || text.includes(close)) throw new Error('replacement content must not include ownership markers');
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  let replacement = text.replace(/\r\n?/g, '\n').replace(/\n/g, newline);
  if (replacement && !replacement.endsWith(newline)) replacement += newline;
  return replacement;
}

/** @param {string} text @param {string} owner */
function locateBlock(text, owner) {
  const openText = marker(owner, false);
  const closeText = marker(owner, true);
  const openPattern = new RegExp(`^[\\t ]*${escapeRegExp(openText)}[\\t ]*\\r?\\n`, 'gm');
  const closePattern = new RegExp(`^[\\t ]*${escapeRegExp(closeText)}[\\t ]*(?:\\r?\\n|$)`, 'gm');
  const opens = [...text.matchAll(openPattern)];
  const closes = [...text.matchAll(closePattern)];
  if (opens.length !== 1 || closes.length !== 1 || opens[0].index === undefined || closes[0].index === undefined) {
    throw new Error(`expected exactly one ownership marker pair for '${owner}'; unknown state was left unchanged`);
  }
  const start = opens[0].index + opens[0][0].length;
  const end = closes[0].index;
  if (end < start) throw new Error(`ownership markers for '${owner}' are out of order; target was left unchanged`);
  return { start, end, content: text.slice(start, end) };
}

/** @param {string} owner @param {boolean} closing */
function marker(owner, closing) {
  return closing ? `<!-- /agenthub:owned:${owner} -->` : `<!-- agenthub:owned:${owner} -->`;
}

/** @param {string} value */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @param {string} file */
function readUtf8File(file) {
  const stats = lstatSync(file);
  if (!stats.isFile() || stats.isSymbolicLink()) throw new Error(`not a regular owned file: ${file}`);
  const bytes = readFileSync(file);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error(`not valid UTF-8 text: ${file}`);
  return text;
}

/** @param {string} file @param {object} record */
function writeJournal(file, record) {
  if (existsSync(file)) throw new Error(`journal already exists: ${file}`);
  const payload = `${JSON.stringify(record, null, 2)}\n`;
  let descriptor;
  let created = false;
  try {
    descriptor = openSync(file, 'wx', 0o600);
    created = true;
    writeFileSync(descriptor, payload, 'utf8');
    fsyncSync(descriptor);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    if (created) rmSync(file, { force: true });
    throw error;
  }
  closeSync(descriptor);
}

/** @param {string} file */
function readJournal(file) {
  const record = JSON.parse(readUtf8File(file));
  if (
    record?.version !== 1 ||
    typeof record.file !== 'string' ||
    typeof record.owner !== 'string' ||
    typeof record.beforeBlock !== 'string' ||
    typeof record.afterBlock !== 'string' ||
    record.beforeBlockSha256 !== hash(record.beforeBlock) ||
    record.afterBlockSha256 !== hash(record.afterBlock)
  ) {
    throw new Error(`invalid or incomplete migration journal: ${file}`);
  }
  validateOwner(record.owner);
  return record;
}

/** @param {string} file @param {string} content */
function atomicReplace(file, content) {
  const stats = lstatSync(file);
  const temp = resolve(dirname(file), `.${basename(file)}.${randomUUID()}.agenthub-tmp`);
  let descriptor;
  try {
    descriptor = openSync(temp, 'wx', stats.mode);
    writeFileSync(descriptor, content, 'utf8');
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temp, file);
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    rmSync(temp, { force: true });
    throw error;
  }
}

/** @param {string} value */
function hash(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** @param {string} left @param {string} right */
function samePath(left, right) {
  const a = resolve(left);
  const b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
