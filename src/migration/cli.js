// @ts-check
import { migrateOwnedBlock, rollbackOwnedBlock } from './owned-block.js';
import { stripControl } from '../doctor/scrub.js';

const MIGRATE_HELP = `agenthub migrate — preview replacement of one AgentHub-owned instruction block

Usage:
  agenthub migrate --file <path> --owner <id> --replacement-file <path> [--expected-sha256 <hash>]
  agenthub migrate --file <path> --owner <id> --replacement-file <path> --expected-sha256 <hash> --expected-replacement-sha256 <hash> --journal <path> --apply

The default is a read-only preview. Apply is unavailable because portable Node
filesystem APIs cannot prevent non-cooperating concurrent writes or guarantee
preservation of ACLs and file metadata. Hash checks and rename-based replacement
cannot close that race. Preview digests bind the input and normalized replacement,
but are not a concurrency guarantee. Files with missing or ambiguous ownership
markers are rejected.
`;

const ROLLBACK_HELP = `agenthub rollback — preview restoration of one journaled AgentHub-owned block

Usage:
  agenthub rollback --journal <path> [--apply]

Rollback is currently read-only for the same concurrency and metadata reasons.
It previews restoration only when the owned block matches the journal; later
edits to that block are reported as conflicts. Unrelated edits outside the block
are kept in the preview.
`;

/**
 * @param {'migrate' | 'rollback'} command
 * @param {string[]} argv
 */
export function runMigrationCommand(command, argv) {
  const help = command === 'migrate' ? MIGRATE_HELP : ROLLBACK_HELP;
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    process.stdout.write(help);
    return 0;
  }
  try {
    const options = parseOptions(argv, command);
    if (options.help) {
      process.stdout.write(help);
      return 0;
    }
    if (command === 'migrate') {
      requireOptions(options, ['file', 'owner', 'replacement-file']);
      const result = migrateOwnedBlock({
        file: options.file,
        owner: options.owner,
        replacementFile: options['replacement-file'],
        expectedSha256: options['expected-sha256'],
        expectedReplacementSha256: options['expected-replacement-sha256'],
        journal: options.journal,
        apply: options.apply,
      });
      if (result.status === 'preview') {
        process.stdout.write(`Preview: replace the '${stripControl(result.owner)}' block in ${stripControl(result.file)}\n`);
        process.stdout.write(`Input SHA-256: ${result.sha256}\n`);
        process.stdout.write(`Replacement SHA-256: ${result.replacementSha256}\n`);
        process.stdout.write(`--- owned block before\n${prefixLines(result.before, '-')}`);
        process.stdout.write(`+++ owned block after\n${prefixLines(result.after, '+')}`);
        process.stdout.write('No files changed. Apply remains unavailable until a supported OS-native path can enforce writer exclusion and preserve file metadata.\n');
      } else if (result.status === 'applied') {
        process.stdout.write(`Applied owned-block migration to ${stripControl(result.file)}\nJournal: ${stripControl(result.journal)}\nSHA-256: ${result.sha256}\n`);
      } else {
        process.stdout.write(`Unchanged: the '${stripControl(result.owner)}' block already matches; no write performed.\n`);
      }
      return 0;
    }

    requireOptions(options, ['journal']);
    const result = rollbackOwnedBlock({ journal: options.journal, apply: options.apply });
    if (result.status === 'preview') {
      process.stdout.write(`Preview: restore the '${stripControl(result.owner)}' block in ${stripControl(result.file)}\n`);
      process.stdout.write(`--- migrated block\n${prefixLines(result.before, '-')}`);
      process.stdout.write(`+++ original block\n${prefixLines(result.after, '+')}`);
      process.stdout.write('No files changed. Rollback apply remains unavailable until concurrent edits and file metadata can be protected.\n');
    } else if (result.status === 'rolled-back') {
      process.stdout.write(`Rolled back the '${stripControl(result.owner)}' block in ${stripControl(result.file)}\n`);
    } else {
      process.stdout.write(`Unchanged: the '${stripControl(result.owner)}' block is already restored.\n`);
    }
    return 0;
  } catch (error) {
    process.stderr.write(`${stripControl(error instanceof Error ? error.message : String(error))}\n`);
    return 2;
  }
}

/**
 * @param {string[]} argv
 * @param {'migrate' | 'rollback'} command
 */
function parseOptions(argv, command) {
  /** @type {Record<string, string | boolean>} */
  const options = {};
  const flags = new Set(['apply']);
  const allowed = command === 'migrate'
    ? new Set(['file', 'owner', 'replacement-file', 'expected-sha256', 'expected-replacement-sha256', 'journal', 'apply'])
    : new Set(['journal', 'apply']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      if (argv.length !== 1) throw new Error('--help must be used alone');
      options.help = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const split = arg.indexOf('=');
    const key = (split < 0 ? arg.slice(2) : arg.slice(2, split)).toLowerCase();
    if (!allowed.has(key)) throw new Error(`unknown option '--${key}' for ${command}`);
    if (Object.hasOwn(options, key)) throw new Error(`--${key} may be specified only once`);
    if (flags.has(key)) {
      if (split >= 0) throw new Error(`--${key} does not accept a value`);
      options[key] = true;
      continue;
    }
    const value = split < 0 ? argv[++i] : arg.slice(split + 1);
    if (!value || value.startsWith('--')) throw new Error(`--${key} needs a value`);
    options[key] = value;
  }
  return options;
}

/**
 * @param {Record<string, string | boolean>} options
 * @param {string[]} keys
 */
function requireOptions(options, keys) {
  for (const key of keys) {
    if (typeof options[key] !== 'string') throw new Error(`--${key} is required`);
  }
}

/** @param {string} text @param {string} prefix */
function prefixLines(text, prefix) {
  if (!text) return `${prefix}(empty)\n`;
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.map((line) => `${prefix}${stripControl(line)}\n`).join('');
}
