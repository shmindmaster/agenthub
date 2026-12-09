// The decision for one PreToolUse event. Pure: no files, no environment.
//
// Order: deny, then write, then read, then `unmatched`. Anything the gate cannot
// classify goes to a person. It never returns "allow": a read is left to Claude
// Code's own permission flow, so this plugin cannot widen what you permit.
import { createHash } from 'node:crypto';

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// For read rules "*" does not cross "__", so "mcp__*__get_*" cannot be satisfied
// by a tool called "delete__get_all". For write and deny rules it matches
// anything. Both directions err towards asking.
export function matches(pattern, name, { crossSeparator = true } = {}) {
  // A wildcard read rule also needs a name that is plainly mcp__server__tool. With
  // more "__" than that, where the server name ends is a guess: a server called
  // "gh__get" would make every tool it has look like a get_.
  if (!crossSeparator && pattern.includes('*') && name.split('__').length !== 3) return false;
  const any = crossSeparator ? '[\\s\\S]*' : '(?:(?!__)[\\s\\S])*';
  return new RegExp(`^${pattern.split('*').map(escapeRegExp).join(any)}$`).test(name);
}

// Strict equality: "false" and 0 are not false, and a missing argument matches nothing.
function readMatches(entry, name, args) {
  if (typeof entry === 'string') return matches(entry, name, { crossSeparator: false });
  return (
    matches(entry.tool, name, { crossSeparator: false }) &&
    Object.entries(entry.args).every(([key, expected]) => Object.hasOwn(args, key) && args[key] === expected)
  );
}

export function classify(rules, name, args) {
  const denied = rules.deny.find((pattern) => matches(pattern, name));
  if (denied) return { kind: 'deny', pattern: denied };
  const written = rules.write.find((pattern) => matches(pattern, name));
  if (written) return { kind: 'write', pattern: written };
  const plain = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (rules.read.some((entry) => readMatches(entry, name, plain))) return { kind: 'read' };
  return { kind: 'unmatched' };
}

// Characters that can hide or reorder what a person reads: controls, format
// characters (bidi overrides, zero-width, tags), private use, unassigned, line
// separators, variation selectors, blank fillers and non-ASCII spaces.
const HIDDEN = /[^\n\P{C}]|[\p{Zl}\p{Zp}\p{Variation_Selector}\p{Default_Ignorable_Code_Point}\u115F\u1160\u3164\uFFA0\u2800]|(?! )\p{Zs}/gu;
export const visible = (text) => text.replace(HIDDEN, (char) => `\\u{${char.codePointAt(0).toString(16)}}`);

export const TOTAL_LIMIT = 6000;
const MIN_SHARE = 120; // the least room a cut value gets
const NAME_LIMIT = 200;

const digest = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const json = (value) => visible(JSON.stringify(value) ?? 'null');
const sizeOf = ([key, item]) => json(key).length + json(item).length + 4;

// Can every entry be named and get some room?
const fits = (entries, budget) =>
  entries.every(([key]) => json(key).length <= NAME_LIMIT) &&
  entries.reduce((sum, entry) => sum + Math.min(sizeOf(entry), MIN_SHARE), 0) <= budget;

// The start and the end of a value too long to show, with its length and hash.
function clip(value, budget) {
  const text = json(value);
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  const room = Math.max(budget, MIN_SHARE) - 90;
  const head = Math.ceil(room * 0.7);
  return `${text.slice(0, head)} [... cut: the whole value is ${raw.length} characters, sha256 ${digest(raw)} ...] ${text.slice(head - room)}`;
}

// Short entries are shown whole and leave their unused room to long ones, so a
// long value cannot push another (the recipient, say) out of view.
function renderEntries(value, budget, note, indent) {
  const entries = Object.entries(value);
  const sizes = entries.map(sizeOf);
  const rooms = [];
  let left = budget;
  [...sizes.keys()]
    .sort((a, b) => sizes[a] - sizes[b])
    .forEach((index, done) => {
      rooms[index] = Math.min(sizes[index], Math.floor(left / (sizes.length - done)));
      left -= rooms[index];
    });
  const inner = `${indent}  `;
  const lines = entries.map(([key, item], index) => {
    const label = Array.isArray(value) ? '' : `${json(key)}: `;
    return `${inner}${label}${render(item, rooms[index] - label.length, note, inner)}`;
  });
  const [open, close] = Array.isArray(value) ? ['[', ']'] : ['{', '}'];
  return `${open}\n${lines.join(',\n')}\n${indent}${close}`;
}

function render(value, budget, note, indent) {
  const compact = json(value);
  if (compact.length <= budget) return compact;
  if (value && typeof value === 'object' && fits(Object.entries(value), budget)) {
    return renderEntries(value, budget, note, indent);
  }
  note.cut = true;
  return clip(value, budget);
}

/** The call as a person will read it, or null when its arguments cannot all be named. */
export function describe(name, args) {
  const input = args ?? {};
  const note = { cut: false };
  let body = visible(JSON.stringify(input, null, 2));
  if (body.length > TOTAL_LIMIT) {
    if (typeof input !== 'object') body = render(input, TOTAL_LIMIT, note, '');
    else if (fits(Object.entries(input), TOTAL_LIMIT)) body = renderEntries(input, TOTAL_LIMIT, note, '');
    else return null;
  }
  const warning = note.cut ? '\nNOT EVERYTHING IS SHOWN. Read the full tool input before approving.' : '';
  return `Tool: ${visible(name)}\nArguments:\n${body}${warning}`;
}

// Text from a rules file or an error, kept to one short line so it cannot pose as
// part of the call being approved.
const oneLine = (text) => visible(String(text).replace(/\s+/g, ' ')).slice(0, 300);

/** Returns a hookSpecificOutput body, or null to leave the call to Claude Code's own permission flow. */
export function decide(event, rules) {
  const name = event.tool_name;
  if (!name.startsWith('mcp__')) return null;
  const args = event.tool_input;
  const bypass = event.permission_mode === 'bypassPermissions';

  const deny = (reason) => ({ permissionDecision: 'deny', permissionDecisionReason: reason });
  const ask = (reason, bypassSetting, after = '') => {
    const call = describe(name, args);
    if (call === null) {
      return deny(`ask-before-write: ${visible(name)} has more arguments than a person can be shown, so it is refused.`);
    }
    if (bypass && bypassSetting !== 'ask') {
      return deny(`ask-before-write: this needs a person's approval, and the session is in bypassPermissions mode, so it is refused. Run it from a session that can prompt.\n${call}${after}`);
    }
    return { permissionDecision: 'ask', permissionDecisionReason: `${reason}\n${call}${after}` };
  };

  // Without your own file nothing can tell what you meant to deny.
  if (rules.userError) {
    return deny(`ask-before-write: your rules file cannot be used, so every MCP call is refused until you fix it. ${oneLine(rules.userError)}`);
  }

  const { kind, pattern } = classify(rules, name, args);
  if (kind === 'deny') return deny(`ask-before-write: ${visible(name)} is denied by the rule ${pattern}.`);
  if (kind === 'unmatched' && rules.unmatched === 'deny') {
    return deny(`ask-before-write: ${visible(name)} matches no rule, and unmatched tools are denied.`);
  }
  if (rules.projectError) {
    return ask("This project's rules file cannot be used, so every MCP call needs approval.", rules.bypass, `\nProblem: ${oneLine(rules.projectError)}`);
  }
  if (kind === 'read') return null;
  const why = kind === 'write' ? `Write (rule ${pattern}).` : 'No rule says this only reads, so it is treated as a write.';
  return ask(`${why} Approve only if this exact call is what you want.`, rules.bypass);
}
