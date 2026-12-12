// @ts-check
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Preview replacement of an explicitly owned instruction block. Writes remain
 * disabled until safe concurrent-write and metadata guarantees are available.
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

  if (!options.journal) throw new Error('--journal is required with --apply so this migration can be rolled back');
  const journal = resolve(options.journal);
  if (samePath(file, journal)) throw new Error('the journal path must not be the target file');
  assertSafeMutationAvailable();
}

/**
 * Preview rollback of an owned block from a journal. Writes remain disabled
 * until safe concurrent-write and metadata guarantees are available.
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

  assertNoOwnedMarkerLines(record.beforeBlock);
  const restored = current.slice(0, block.start) + record.beforeBlock + current.slice(block.end);
  locateBlock(restored, record.owner);
  if (!options.apply) {
    return { status: 'preview', file: record.file, owner: record.owner, content: restored, before: block.content, after: record.beforeBlock };
  }

  assertSafeMutationAvailable();
}

/** @returns {never} */
function assertSafeMutationAvailable() {
  throw new Error('apply is unavailable: portable Node filesystem APIs cannot prevent non-cooperating concurrent writes or guarantee preservation of ACLs and file metadata; use preview only');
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
  assertNoOwnedMarkerLines(replacement);
  return replacement;
}

/** @param {string} text */
function assertNoOwnedMarkerLines(text) {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (findOwnedMarkers(normalized + '\n').length) {
    throw new Error('replacement content must not include ownership markers');
  }
}

/** @param {string} text @param {string} owner */
function locateBlock(text, owner) {
  const markers = findOwnedMarkers(text).filter((entry) => entry.owner === owner);
  const opens = markers.filter((entry) => !entry.closing);
  const closes = markers.filter((entry) => entry.closing);
  if (opens.length !== 1 || closes.length !== 1) {
    throw new Error(`expected exactly one ownership marker pair for '${owner}'; unknown state was left unchanged`);
  }
  const start = opens[0].end;
  const end = closes[0].start;
  if (end < start) throw new Error(`ownership markers for '${owner}' are out of order; target was left unchanged`);
  if (!findUnambiguousOwnedBlocks(text).some((block) => block.owner === owner)) {
    throw new Error(`ownership markers for '${owner}' are ambiguous or overlap other markers; target was left unchanged`);
  }
  return { start, end, content: text.slice(start, end) };
}

/**
 * Find non-overlapping pairs with exactly one open and close per owner.
 * @param {string} text
 * @returns {{ owner: string, start: number, end: number }[]}
 */
export function findUnambiguousOwnedBlocks(text) {
  const markers = findOwnedMarkers(text);
  /** @type {Map<string, number[]>} */
  const positions = new Map();
  markers.forEach((entry, index) => {
    const indexes = positions.get(entry.owner) ?? [];
    indexes.push(index);
    positions.set(entry.owner, indexes);
  });
  const boundaries = Array(markers.length + 1).fill(0);
  // An unmatched opener may enclose any later pair; an unmatched closer any earlier pair.
  let firstUnmatchedOpen = Infinity;
  let lastUnmatchedClose = -1;
  for (const indexes of positions.values()) {
    if (indexes.length > 1) {
      boundaries[indexes[0] + 1]++;
      boundaries[indexes[indexes.length - 1]]--;
    }
    /** @type {number[]} */
    const opens = [];
    for (const index of indexes) {
      if (!markers[index].closing) opens.push(index);
      else if (opens.length) opens.pop();
      else lastUnmatchedClose = Math.max(lastUnmatchedClose, index);
    }
    if (opens.length) firstUnmatchedOpen = Math.min(firstUnmatchedOpen, opens[0]);
  }
  /** @type {{ owner: string, start: number, end: number }[]} */
  const blocks = [];
  let enclosing = 0;
  for (let i = 0; i + 1 < markers.length; i++) {
    enclosing += boundaries[i];
    const open = markers[i];
    const close = markers[i + 1];
    if (!open.closing && close.closing && open.owner === close.owner &&
        positions.get(open.owner)?.length === 2 && enclosing === 0 &&
        i < firstUnmatchedOpen && i + 1 > lastUnmatchedClose) {
      blocks.push({ owner: open.owner, start: open.end, end: close.start });
    }
  }
  return blocks;
}

/**
 * Find marker lines using the same owner and newline syntax as migration.
 * @param {string} text
 * @returns {{ owner: string, closing: boolean, start: number, end: number }[]}
 */
export function findOwnedMarkers(text) {
  const offset = text.startsWith('\uFEFF') ? 1 : 0;
  const markerText = text.slice(offset);
  const pattern = /^[\t ]*<!-- (\/?)agenthub:owned:([a-zA-Z0-9._-]+) -->[\t ]*(\r?\n|$)/gm;
  return [...markerText.matchAll(pattern)]
    .filter((match) => match[1] === '/' || match[3] !== '')
    .map((match) => ({
      owner: match[2], closing: match[1] === '/', start: offset + match.index, end: offset + match.index + match[0].length,
    }));
}

/** @param {string} owner @param {boolean} closing */
function marker(owner, closing) {
  return closing ? `<!-- /agenthub:owned:${owner} -->` : `<!-- agenthub:owned:${owner} -->`;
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

/** @param {string} file */
function readJournal(file) {
  const record = JSON.parse(readUtf8File(file).replace(/^\uFEFF/, ''));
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
