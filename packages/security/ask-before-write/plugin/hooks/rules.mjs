// Load and check the rules. Two files:
//   user     ~/.claude/ask-before-write.json  (or $CLAUDE_CONFIG_DIR)
//   project  <project>/.claude/ask-before-write.json
// The project file can only make the gate stricter: its `read` list is ignored,
// because an agent, or a repository you cloned, can write it.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const FILE_NAME = 'ask-before-write.json';

/** Used when there is no user file. */
export const DEFAULT_RULES = Object.freeze({
  read: ['mcp__*__get_*', 'mcp__*__list_*', 'mcp__*__search_*', 'mcp__*__read_*'],
  write: [],
  deny: [],
  unmatched: 'ask',
  bypass: 'deny',
});

const KEYS = new Set(['$schema', 'read', 'write', 'deny', 'unmatched', 'bypass']);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkPattern(pattern, list) {
  // No spaces or control characters: a matched pattern is shown in the prompt.
  if (typeof pattern !== 'string' || !/^mcp__[^\s\p{C}]{0,195}$/u.test(pattern)) {
    throw new Error(`"${list}" entry ${JSON.stringify(pattern)} must be a tool pattern starting with "mcp__"`);
  }
}

/** Validate one rules object. A typo must not silently switch a rule off, so unknown keys throw. */
export function parseRules(value) {
  if (!isObject(value)) throw new Error('the rules must be a JSON object');
  for (const key of Object.keys(value)) {
    if (!KEYS.has(key)) throw new Error(`unknown key ${JSON.stringify(key)}`);
  }
  const rules = { read: [], write: [], deny: [], unmatched: 'ask', bypass: 'deny' };
  for (const list of ['read', 'write', 'deny']) {
    const entries = value[list] ?? [];
    if (!Array.isArray(entries)) throw new Error(`"${list}" must be a list`);
    for (const entry of entries) {
      if (list === 'read' && isObject(entry)) {
        checkPattern(entry.tool, list);
        const extra = Object.keys(entry).filter((key) => key !== 'tool' && key !== 'args');
        if (extra.length) throw new Error(`unknown key ${JSON.stringify(extra[0])} in a "read" entry`);
        if (!isObject(entry.args) || Object.keys(entry.args).length === 0) {
          throw new Error(`the "read" entry for ${entry.tool} needs a non-empty "args" object`);
        }
        for (const expected of Object.values(entry.args)) {
          if (expected !== null && typeof expected === 'object') {
            throw new Error(`"args" values must be a string, number, boolean or null (${entry.tool})`);
          }
        }
      } else {
        checkPattern(entry, list);
      }
      rules[list].push(entry);
    }
  }
  for (const [key, allowed] of [['unmatched', ['ask', 'deny']], ['bypass', ['deny', 'ask']]]) {
    if (value[key] === undefined) continue;
    if (!allowed.includes(value[key])) throw new Error(`"${key}" must be one of ${allowed.join(', ')}`);
    rules[key] = value[key];
  }
  return rules;
}

/** Project rules add `write` and `deny` entries and can only tighten `unmatched` and `bypass`. */
export function tighten(user, project, raw = {}) {
  return {
    read: user.read,
    write: [...user.write, ...project.write],
    deny: [...user.deny, ...project.deny],
    unmatched: user.unmatched === 'deny' || project.unmatched === 'deny' ? 'deny' : 'ask',
    bypass: user.bypass === 'deny' || (raw.bypass !== undefined && project.bypass === 'deny') ? 'deny' : 'ask',
  };
}

/** The parsed JSON of `path`, or undefined when there is no such file. */
function readJson(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined;
    throw new Error(`${path}: ${error.code ?? error.message}`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${path}: ${error.message}`);
  }
}

function parseFile(path) {
  const raw = readJson(path);
  if (raw === undefined) return {};
  try {
    return { raw, rules: parseRules(raw) };
  } catch (error) {
    throw new Error(`${path}: ${error.message}`);
  }
}

/**
 * The effective rules. `{ userError }` when your own file cannot be used. When a
 * project file cannot be used, your rules come back with `projectError`: deny
 * rules still apply and every other call needs a person.
 */
export function loadRules({ projectDir, configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude') } = {}) {
  let user;
  try {
    user = parseFile(join(configDir, FILE_NAME)).rules ?? { ...DEFAULT_RULES };
  } catch (error) {
    return { userError: error.message };
  }
  if (!projectDir) return user;
  try {
    const project = parseFile(join(projectDir, '.claude', FILE_NAME));
    return project.rules ? tighten(user, project.rules, project.raw) : user;
  } catch (error) {
    return { ...user, bypass: 'deny', projectError: error.message };
  }
}
