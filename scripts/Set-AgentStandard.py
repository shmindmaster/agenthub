#!/usr/bin/env python3
"""Apply one default/escalation standard to every coding host's config.

registry/agent-standard.json holds the neutral rows. The values (provider id, model ladder, retired
ids) and any owner-specific rows live in the private overlay file privacy/agent-standard.json,
located with scripts/lib/agenthub_overlay.py or named with --overlay-file. With no overlay this
prints a placeholder line and changes nothing. Audit is the default; --apply writes.

    Set-AgentStandard.py [--apply | --check] [--home DIR] [--registry FILE]
                         [--overlay-file FILE] [--only HOST ...]

Exit codes: 0 ok, 1 drift under --check, 2 usage, validation or row errors.

Overlay file (schemaVersion 1):
    {"schemaVersion":1, "provider":"<id>", "ladder":{"<role>":"<model alias>"},
     "retiredModels":["id"], "retiredProviders":["id"], "linkedRoots":["<absolute dir>"],
     "settings":[<rows>], "deleteFiles":[<entries>]}      (settings/deleteFiles optional)
Every file a row edits and every file deleteFiles removes must be under home, APPDATA or
LOCALAPPDATA both as written and after links and junctions in its directory are resolved. A host
directory relocated by a junction (for example to another drive) is edited only when the overlay
names its real location in linkedRoots; otherwise the row is refused.
Overlay rows are appended after the registry rows and validated the same way. When
inference-providers.json sits in the overlay file's directory, every ladder value must be an id in
its `models` array and `provider` must equal its `provider.id`.

Rows ("host", "file", "format" json|jsonc|toml|yaml, then one op):
    set          key, value [, onlyIfPresent]  `*` in a non-final key part expands over existing
                 children; missing tables are created (json, yaml) or reported as table-missing
                 (toml). onlyIfPresent never creates a key: a missing key reports key-missing and
                 is not drift.
    delete       key                           remove the key (toml: also a whole table).
    prune        key, by key|field, [field], retired "models"|"providers"|[ids],
                 [matchPrefix], [stripPrefix]  drop dict children or list items that are retired.
    prune-tables key, retired, ...             toml only: remove [key.<name>] tables and sub-tables.
    upsert       key, value (object), matchField, [entryKey]
                 json/jsonc/yaml only. A list item whose matchField equals the value's is replaced
                 (else the value is appended); a dict gets dict[entryKey or value[matchField]].
                 yaml supports dict entries under an existing mapping only; toml is not supported
                 (use set rows on an existing table).
    edit-items   key, [where], [set], [delete]   json/jsonc only. Edit the dict items of the list at
                 key. where {"field", "equals" and/or "prefix"} (a string or a list of strings) picks
                 the items whose string field equals or starts with one of them; without where every
                 item is edited. set writes those fields (added when absent); delete removes fields.
Strings anywhere in `value`, `set` and `entryKey` may use {provider} and {ladder.<role>}. Key parts
are never substituted.
deleteFiles entries: {"host","glob","why"[, "dirs":true, "recursive":true]}.

Output never shows file contents beyond what the registry or overlay names: before-values print
only for bool/number/null or short id-like strings under keys that do not look like secrets
(key, token, secret, password, auth, credential, bearer); everything else prints `set`.

Editing limits, by design (the script refuses rather than corrupts, and every edit is re-parsed and
compared with the intended data before anything is written):
  json    re-serialised with indent=2 only when something changes; key order kept.
  jsonc   comments are removed only to parse. A row that would change a file holding comments is
          refused unless it has "allowCommentLoss": true (then the file becomes plain JSON).
  toml    line/block edits: comments, order and untouched bytes stay. Tables are never created.
          Values inside inline tables or multi-line arrays are not edited in place.
  yaml    line edits for block mappings with space indentation. Not supported (clear error): tabs,
          multiple documents, multi-line flow collections, root sequences, keys under sequences.
          Comments on a replaced value's line are kept; blocks removed take their own lines only.
Newline style, trailing-newline state and a UTF-8 BOM are preserved. Writes are atomic (temp file in
the target's directory, then os.replace). No backup files; changes print before/after hashes.
"""
from __future__ import annotations

import argparse
import bisect
import collections
import copy
import glob
import hashlib
import json
import ntpath
import os
import posixpath
import re
import shutil
import stat
import sys
import tempfile
import tomllib
from pathlib import Path

try:
    import yaml
except ImportError:  # reported per row; json, jsonc and toml rows still run
    yaml = None

ROOT = Path(__file__).resolve().parent.parent
FORMATS = ('json', 'jsonc', 'toml', 'yaml')
OPS = ('set', 'delete', 'prune', 'prune-tables', 'upsert', 'edit-items')
ABSENT = object()
DRIFT_STATES = {'drift', 'added', 'key-missing', 'table-missing', 'stale-file', 'stale-dir'}
ERROR_STATES = {'error', 'refused'}
SECRET_KEY_RE = re.compile(r'key|token|secret|password|auth|credential|bearer', re.I)
ID_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._:/@+\-]{0,63}$')
CRED_RE = re.compile(r'^(sk[-_]|gh[pousr]_|github_pat_|xox[abpr]-|AKIA|AIza|ya29\.|eyJ)|^[0-9a-fA-F]{32,}$')
TOKEN_RE = re.compile(r'\{(provider|ladder\.[A-Za-z0-9_]+)\}')  # all other brace text stays literal
BOM = b'\xef\xbb\xbf'

USERINFO_RE = re.compile(r':[^/@]*@')


class RowError(Exception):
    """A problem with one row or file; reported as an error row."""


class Refusal(RowError):
    """The engine declines to make this edit; reported as a refused row."""


# --------------------------------------------------------------------------------------- output

class Report:
    def __init__(self):
        self.states = collections.Counter()
        self.drift = 0
        self.errors = 0

    def row(self, host, label, state, detail=None, drift=None):
        print(f'[{host}] {label}: {state}' + (f' ({detail})' if detail else ''), flush=True)
        self.states[state] += 1
        if state in ERROR_STATES:
            self.errors += 1
        elif state in DRIFT_STATES if drift is None else drift:
            self.drift += 1

    def note(self, text):
        print(text, flush=True)


def shown_value(value, secretish):
    if value is ABSENT:
        return 'absent'
    if value is None:
        return 'null'
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, (int, float)):
        return str(value)
    if (isinstance(value, str) and not secretish and ID_RE.match(value) and not CRED_RE.match(value)
            and not USERINFO_RE.search(value)):  # user:password@host, with or without a scheme
        return value
    return 'set'


def shown_target(value, secretish):
    if isinstance(value, str):
        if secretish:
            return 'set'
        return value if len(value) <= 80 else value[:77] + '...'
    if value is None or isinstance(value, (bool, int, float)):
        return shown_value(value, secretish)
    text = json.dumps(value, ensure_ascii=False)
    return 'set' if secretish else (text if len(text) <= 80 else text[:77] + '...')


def is_secretish(key):
    return any(SECRET_KEY_RE.search(part) for part in key if part != '*')


# ------------------------------------------------------------------------------------ data model

def same(a, b):
    """Equality that keeps booleans apart from numbers and ignores dict order."""
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a == b
    if isinstance(a, dict):
        return isinstance(b, dict) and a.keys() == b.keys() and all(same(a[k], b[k]) for k in a)
    if isinstance(a, (list, tuple)):
        return isinstance(b, (list, tuple)) and len(a) == len(b) and all(same(x, y) for x, y in zip(a, b))
    return a == b


class Res:
    """Outcome of one row against one document: a state, the changes it needs, and what to show."""

    def __init__(self, state, befores=(), changes=(), detail='', drift=None):
        self.state = state
        self.befores = list(befores)
        self.changes = list(changes)
        self.detail = detail
        self.drift = (state in DRIFT_STATES) if drift is None else drift


def walk(root, parts, create):
    """Dict nodes reached by following parts from root; '*' expands over existing dict children."""
    current = [((), root)]
    for part in parts:
        nxt = []
        for path, node in current:
            if part == '*':
                nxt.extend((path + (k,), v) for k, v in node.items() if isinstance(v, dict))
            elif part in node:
                if isinstance(node[part], dict):
                    nxt.append((path + (part,), node[part]))
                elif create:
                    raise RowError(f"'{part}' exists but is not a table")
            elif create:
                node[part] = {}
                nxt.append((path + (part,), node[part]))
        current = nxt
    return current


class Retired:
    def __init__(self, items, match_prefix=False, strip_prefix=''):
        self.items = list(items)
        self.set = set(self.items)
        self.prefix = bool(match_prefix)
        self.strip = strip_prefix or ''

    def match(self, value):
        if not isinstance(value, str):
            return None
        if self.strip and value.startswith(self.strip):
            value = value[len(self.strip):]
        if self.prefix:
            hits = [r for r in self.items if value.startswith(r)]
            return max(hits, key=len) if hits else None
        return value if value in self.set else None


def dm_set(root, key, value, create, only_if_present):
    star = '*' in key[:-1]
    parents = walk(root, key[:-1], create and not only_if_present)
    if not parents:
        if star:
            return Res('no-match', detail='no matching entries', drift=False)
        if only_if_present:
            return Res('key-missing', detail='absent, onlyIfPresent skips it', drift=False)
        return Res('table-missing', detail='table missing; this engine does not create toml tables')
    last = key[-1]
    befores, changes, skipped, differ = [], [], 0, False
    for path, node in parents:
        if last in node:
            befores.append(node[last])
            if same(node[last], value):
                continue
            differ = True
        else:
            befores.append(ABSENT)
            if only_if_present:
                skipped += 1
                continue
        node[last] = copy.deepcopy(value)
        changes.append(('set', path + (last,), value))
    if differ:
        return Res('drift', befores, changes)
    if changes:
        return Res('key-missing', befores, changes)
    if skipped:
        return Res('key-missing', befores, detail='absent, onlyIfPresent skips it', drift=False)
    return Res('current', befores)


def dm_delete(root, key):
    changes = []
    for path, node in walk(root, key[:-1], False):
        if key[-1] in node:
            del node[key[-1]]
            changes.append(('del', path + (key[-1],)))
    return Res('drift' if changes else 'current', changes=changes, detail='present -> removed' if changes else 'absent')


def dm_prune(root, key, row, retired, tables_only=False):
    field = row.get('field')
    by = row.get('by') or ('field' if field else 'key')
    containers = []
    for path, node in walk(root, key[:-1], False):
        last = key[-1]
        if last == '*':
            containers.extend((path + (k,), v) for k, v in node.items() if isinstance(v, (dict, list)))
        elif isinstance(node.get(last), (dict, list)):
            containers.append((path + (last,), node[last]))
    changes, removed = [], set()
    for path, container in containers:
        if isinstance(container, dict):
            for name in list(container):
                child = container[name]
                probe = str(name) if by == 'key' else (child.get(field) if isinstance(child, dict) else None)
                hit = retired.match(probe)
                if hit is not None:
                    del container[name]
                    removed.add(hit)
                    changes.append(('del', path + (name,)))
        elif not tables_only:
            keep, gone = [], []
            for index, item in enumerate(container):
                probe = item if isinstance(item, str) else (item.get(field) if isinstance(item, dict) and field else None)
                hit = retired.match(probe)
                if hit is None:
                    keep.append(item)
                else:
                    gone.append(index)
                    removed.add(hit)
            if gone:
                container[:] = keep
                changes.append(('list', path, list(keep), gone))
    detail = ('removed: ' + ', '.join(sorted(removed))) if removed else 'none present'
    return Res('drift' if changes else 'current', changes=changes, detail=detail)


def item_matches(item, where):
    """True when a list item is a dict whose where.field equals one of where.equals or starts with one of where.prefix."""
    if not isinstance(item, dict):
        return False
    if not where:
        return True
    probe = item.get(where['field'])
    if not isinstance(probe, str):
        return False
    if probe in where.get('equals', ()):
        return True
    return any(probe.startswith(prefix) for prefix in where.get('prefix', ()))


def dm_edit_items(root, key, row, value):
    """Set and delete fields on the dict items of a list that match row.where (all items without one)."""
    where = row.get('where')
    if where:
        where = {'field': where['field'], **{name: [where[name]] if isinstance(where[name], str) else list(where[name])
                                             for name in ('equals', 'prefix') if name in where}}
    drops = row.get('delete') or []
    lists = [(path + (key[-1],), node[key[-1]]) for path, node in walk(root, key[:-1], False)
             if isinstance(node.get(key[-1]), list)]
    if not lists:
        return Res('no-match', detail='no such list', drift=False)
    changes, matched, edited = [], 0, 0
    for path, items in lists:
        for index, item in enumerate(items):
            if not item_matches(item, where):
                continue
            matched += 1
            touched = False
            for name, wanted in (value or {}).items():
                if name not in item or not same(item[name], wanted):
                    item[name] = copy.deepcopy(wanted)
                    touched = True
            for name in drops:
                if name in item:
                    del item[name]
                    touched = True
            if touched:
                edited += 1
                changes.append(('edit', path, index))
    if not matched:
        return Res('current', detail='no matching items', drift=False)
    return Res('drift' if changes else 'current', changes=changes, detail=f'{edited} of {matched} matching items changed' if edited else f'{matched} matching items')


def dm_upsert(root, key, row, value, entry_key, fmt):
    match_field = row.get('matchField')
    star = '*' in key[:-1]
    parents = walk(root, key[:-1], fmt != 'yaml')
    if not parents:
        if star:
            return Res('no-match', detail='no matching entries', drift=False)
        raise RowError('yaml upsert needs the container mapping to exist')
    last = key[-1]
    changes, drifted, added, shown = [], False, False, ''
    for path, node in parents:
        container = node.get(last, ABSENT)
        if container is ABSENT:
            if fmt == 'yaml':
                raise RowError('yaml upsert needs the container mapping to exist')
            container = {} if entry_key is not None else []
            node[last] = container
        if isinstance(container, dict):
            name = entry_key if entry_key is not None else (value.get(match_field) if match_field else None)
            if not isinstance(name, str) or not name:
                raise RowError('dict upsert needs entryKey, or a matchField present in the value')
            existed = name in container
            shown = f'entry {name}'
            if existed and same(container[name], value):
                continue
            container[name] = copy.deepcopy(value)
            changes.append(('upsert-dict', path + (last,), name, value, existed))
            drifted, added = drifted or existed, added or not existed
        elif isinstance(container, list):
            if fmt == 'yaml':
                raise RowError('yaml upsert supports dict entries only')
            if not match_field or match_field not in value:
                raise RowError('list upsert needs a matchField present in the value')
            wanted = value[match_field]
            shown = f'{match_field}={wanted}'
            index = next((i for i, item in enumerate(container) if isinstance(item, dict) and same(item.get(match_field), wanted)), None)
            if index is None:
                container.append(copy.deepcopy(value))
                changes.append(('upsert-list', path + (last,), None, value, False))
                added = True
            elif not same(container[index], value):
                container[index] = copy.deepcopy(value)
                changes.append(('upsert-list', path + (last,), index, value, True))
                drifted = True
        else:
            raise RowError('upsert target is neither a list nor a table')
    state = 'drift' if drifted else 'added' if added else 'current'
    return Res(state, changes=changes, detail=shown)


# ---------------------------------------------------------------------------------- text helpers

def split_lines(text):
    return re.findall(r'[^\n]*\n|[^\n]+', text)


def insert_lines(lines, index, new, newline):
    """Insert terminator-less lines before lines[index], first ending an unterminated last line."""
    if 0 < index <= len(lines) and not lines[index - 1].endswith('\n'):
        lines[index - 1] += newline
    lines[index:index] = [item + newline for item in new]


def merge_ranges(ranges):
    merged = []
    for start, end in sorted(ranges):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return merged


def drop_ranges(lines, ranges):
    for start, end in reversed(merge_ranges(ranges)):
        del lines[start:end]


# ------------------------------------------------------------------------------------------ jsonc

def strip_jsonc(text):
    """(plain JSON text, whether comments were present). Comments and trailing commas go; strings stay."""
    out, i, n, comments, in_string = [], 0, len(text), False, False
    while i < n:
        c = text[i]
        if in_string:
            out.append(c)
            if c == '\\' and i + 1 < n:
                out.append(text[i + 1])
                i += 2
                continue
            in_string = c != '"'
            i += 1
        elif c == '"':
            in_string = True
            out.append(c)
            i += 1
        elif text.startswith('//', i):
            comments = True
            end = text.find('\n', i)
            i = n if end < 0 else end
        elif text.startswith('/*', i):
            comments = True
            end = text.find('*/', i + 2)
            if end < 0:
                raise RowError('unterminated block comment')
            out.append(' ')
            i = end + 2
        else:
            out.append(c)
            i += 1
    clean, final, in_string, i = ''.join(out), [], False, 0
    while i < len(clean):
        c = clean[i]
        if in_string:
            final.append(c)
            if c == '\\' and i + 1 < len(clean):
                final.append(clean[i + 1])
                i += 2
                continue
            in_string = c != '"'
        elif c == '"':
            in_string = True
            final.append(c)
        elif c == ',' and re.match(r'\s*[}\]]', clean[i + 1:]):
            pass
        else:
            final.append(c)
        i += 1
    return ''.join(final), comments


# ------------------------------------------------------------------------------------------ toml

TStmt = collections.namedtuple('TStmt', 'kind parts aot first last vspan')
BARE_RE = re.compile(r'[A-Za-z0-9_-]+')


def toml_key(part):
    return part if BARE_RE.fullmatch(part) else json.dumps(part, ensure_ascii=False)


def toml_literal(value):
    if value is None:
        raise RowError('toml cannot store null')
    if value is True:
        return 'true'
    if value is False:
        return 'false'
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return 'nan' if value != value else ('inf' if value > 0 else '-inf') if value in (float('inf'), float('-inf')) else repr(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return '[' + ', '.join(toml_literal(item) for item in value) + ']'
    if isinstance(value, dict):
        return '{ ' + ', '.join(f'{toml_key(k)} = {toml_literal(v)}' for k, v in value.items()) + ' }' if value else '{}'
    raise RowError('value type cannot be written as toml')


def toml_parse_key(text, i):
    parts, n = [], len(text)
    while True:
        while i < n and text[i] in ' \t':
            i += 1
        if i >= n:
            raise ValueError('unterminated key')
        c = text[i]
        if c == '"':
            j = i + 1
            while j < n and text[j] != '"':
                j += 2 if text[j] == '\\' else 1
            if j >= n:
                raise ValueError('unterminated quoted key')
            token = text[i:j + 1]
            try:
                parts.append(json.loads(token))
            except ValueError:
                parts.append(token[1:-1])
            i = j + 1
        elif c == "'":
            j = text.find("'", i + 1)
            if j < 0:
                raise ValueError('unterminated quoted key')
            parts.append(text[i + 1:j])
            i = j + 1
        else:
            m = BARE_RE.match(text, i)
            if not m:
                raise ValueError('unexpected character in key')
            parts.append(m.group())
            i = m.end()
        while i < n and text[i] in ' \t':
            i += 1
        if i < n and text[i] == '.':
            i += 1
            continue
        return parts, i


def toml_scan_value(text, a):
    """End offset of the TOML value starting at text[a]."""
    n = len(text)
    if a >= n:
        raise ValueError('missing value')
    if text.startswith('"""', a) or text.startswith("'''", a):
        quote, j = text[a:a + 3], a + 3
        while True:
            k = text.find(quote, j)
            if k < 0:
                raise ValueError('unterminated multi-line string')
            if quote == '"""':
                slashes, b = 0, k
                while b - 1 >= a + 3 and text[b - 1] == '\\':
                    slashes, b = slashes + 1, b - 1
                if slashes % 2:
                    j = k + 1
                    continue
            end = k + 3
            while end < n and text[end] == quote[0] and end < k + 5:
                end += 1
            return end
    c = text[a]
    if c == '"':
        j = a + 1
        while j < n and text[j] not in '"\n':
            j += 2 if text[j] == '\\' else 1
        if j >= n or text[j] != '"':
            raise ValueError('unterminated string')
        return j + 1
    if c == "'":
        j = text.find("'", a + 1)
        if j < 0 or '\n' in text[a:j]:
            raise ValueError('unterminated string')
        return j + 1
    if c in '[{':
        depth, j = 0, a
        while j < n:
            ch = text[j]
            if ch in '[{':
                depth += 1
                j += 1
            elif ch in ']}':
                depth -= 1
                j += 1
                if depth == 0:
                    return j
            elif ch == '#':
                j = text.find('\n', j)
                j = n if j < 0 else j
            elif ch in '"\'':
                j = toml_scan_value(text, j)
            else:
                j += 1
        raise ValueError('unterminated array or inline table')
    j = a
    while j < n and text[j] not in '\n#':
        j += 1
    while j > a and text[j - 1] in ' \t\r':
        j -= 1
    if j == a:
        raise ValueError('missing value')
    return j


class TomlEditor:
    """Line/block edits on TOML text. Statements are located with a small scanner, never by guessing."""

    def __init__(self, text, newline):
        self.text = text
        self.nl = newline

    def index(self):
        text = self.text
        lines = split_lines(text)
        offsets = [0]
        for line in lines:
            offsets.append(offsets[-1] + len(line))
        stmts, table, i = [], (), 0
        try:
            while i < len(lines):
                line = lines[i]
                body = line.lstrip(' \t')
                if not body.strip() or body.startswith('#'):
                    i += 1
                    continue
                lead = len(line) - len(body)
                if body.startswith('['):
                    aot = body.startswith('[[')
                    parts, j = toml_parse_key(body, 2 if aot else 1)
                    if not body.startswith(']]' if aot else ']', j):
                        raise ValueError('malformed table header')
                    table = tuple(parts)
                    stmts.append(TStmt('header', table, aot, i, i, None))
                    i += 1
                    continue
                parts, j = toml_parse_key(body, 0)
                if j >= len(body) or body[j] != '=':
                    raise ValueError('expected =')
                j += 1
                while j < len(body) and body[j] in ' \t':
                    j += 1
                start = offsets[i] + lead + j
                end = toml_scan_value(text, start)
                last = max(i, bisect.bisect_right(offsets, end - 1) - 1)
                stmts.append(TStmt('kv', table + tuple(parts), False, i, last, (start, end)))
                i = last + 1
        except ValueError as error:
            raise RowError(f'toml text scan failed at line {i + 1}: {error}')
        return lines, stmts

    def apply(self, change):
        if change[0] == 'set':
            self.set_path(change[1], change[2])
        elif change[0] == 'del':
            self.delete_path(change[1])
        elif change[0] == 'list':
            self.list_prune(change[1], change[2])
        else:
            raise RowError(f'toml does not support {change[0]}')

    def set_path(self, path, value):
        path = tuple(path)
        lines, stmts = self.index()
        if isinstance(value, dict) and value and len(path) > 1:
            headers = [s for s in stmts if s.kind == 'header']
            own = [s for s in headers if not s.aot and s.parts == path]
            parent = any(not s.aot and s.parts == path[:-1] for s in headers)
            inline = any(s.kind == 'kv' and path[:len(s.parts)] == s.parts for s in stmts)
            if own or not (parent or inline):
                self.set_table(path, value, lines, stmts, headers, own)
                return
        literal = toml_literal(value)
        for stmt in stmts:
            if stmt.kind == 'kv' and stmt.parts == path:
                start, end = stmt.vspan
                self.text = self.text[:start] + literal + self.text[end:]
                return
        for stmt in stmts:
            if stmt.kind == 'kv' and len(stmt.parts) < len(path) and path[:len(stmt.parts)] == stmt.parts:
                raise RowError('key sits inside an inline value that cannot be edited safely')
            if stmt.kind == 'header' and stmt.parts[:len(path)] == path:
                raise RowError('target is a table, not a value')
        new = [f'{toml_key(path[-1])} = {literal}']
        table = path[:-1]
        headers = [s for s in stmts if s.kind == 'header']
        if not table:
            before_first = [s for s in stmts if s.kind == 'kv' and (not headers or s.first < headers[0].first)]
            if before_first:
                at = before_first[-1].last + 1
            elif headers:
                at = headers[0].first
                while at > 0 and lines[at - 1].lstrip().startswith('#'):
                    at -= 1
                new.append('')
            else:
                at = len(lines)
        else:
            found = [s for s in headers if not s.aot and s.parts == table]
            if not found:
                raise RowError('table is not defined by a [table] header; cannot insert safely')
            header = found[0]
            following = [s for s in headers if s.first > header.first]
            limit = following[0].first if following else None
            body = [s for s in stmts if s.kind == 'kv' and s.first > header.first and (limit is None or s.first < limit)]
            at = body[-1].last + 1 if body else header.first + 1
        insert_lines(lines, at, new, self.nl)
        self.text = ''.join(lines)

    def set_table(self, path, value, lines, stmts, headers, own):
        """Write a dict whose parent has no [table] header as its own [a.b] table.

        An existing [a.b] table ends up holding exactly these keys. A new one goes after the last table that
        shares its parent, or at the end of the file. Sub-tables, dotted keys and arrays of tables are refused,
        because replacing them in place could leave a key defined twice."""
        if any(s.kind == 'header' and (s.aot and s.parts == path or len(s.parts) > len(path) and s.parts[:len(path)] == path)
               for s in stmts):
            raise RowError('target table has sub-tables or is an array of tables; cannot replace it safely')
        if own:
            header = own[0]
            following = [s for s in headers if s.first > header.first]
            limit = following[0].first if following else len(lines)
            body = [s for s in stmts if s.kind == 'kv' and header.first < s.first < limit]
            outside = [s for s in stmts if s.kind == 'kv' and s.parts[:len(path)] == path and s not in body]
            if outside or any(len(s.parts) != len(path) + 1 for s in body):
                raise RowError('target table is also defined by dotted keys; cannot replace it safely')
            for key, item in value.items():
                self.set_path(path + (key,), item)
            for stale in [s.parts for s in body if s.parts[-1] not in value]:
                self.delete_path(stale)
            return
        if any(s.parts[:len(path)] == path for s in stmts):
            raise RowError('target is partly defined elsewhere; cannot insert a table safely')
        block = [f'[{".".join(toml_key(p) for p in path)}]'] + [f'{toml_key(k)} = {toml_literal(v)}' for k, v in value.items()]
        siblings = [s for s in headers if len(s.parts) >= len(path) and s.parts[:len(path) - 1] == path[:-1]]
        if siblings:
            last = siblings[-1]
            following = [s for s in headers if s.first > last.first]
            limit = following[0].first if following else len(lines)
            body = [s for s in stmts if s.kind == 'kv' and last.first < s.first < limit]
            at = body[-1].last + 1 if body else last.first + 1
        else:
            at = len(lines)
        if at > 0 and lines[at - 1].strip():
            block.insert(0, '')
        insert_lines(lines, at, block, self.nl)
        self.text = ''.join(lines)

    def delete_path(self, path):
        path = tuple(path)
        lines, stmts = self.index()
        headers = [s for s in stmts if s.kind == 'header']
        ranges = []
        for n, header in enumerate(headers):
            if header.parts[:len(path)] == path:
                start = header.first
                if n + 1 < len(headers):
                    end = headers[n + 1].first
                    while end - 1 > start and lines[end - 1].lstrip().startswith('#'):
                        end -= 1  # comments directly above the next table belong to it
                else:
                    end = len(lines)
                    while start > 0 and not lines[start - 1].strip():
                        start -= 1
                ranges.append((start, end))
        for stmt in stmts:
            if stmt.kind != 'kv':
                continue
            if stmt.parts[:len(path)] == path:
                ranges.append((stmt.first, stmt.last + 1))
            elif len(stmt.parts) < len(path) and path[:len(stmt.parts)] == stmt.parts:
                raise RowError('key sits inside an inline value that cannot be edited safely')
        if not ranges:
            raise RowError('the key is in the data but not locatable in the file text')
        drop_ranges(lines, ranges)
        self.text = ''.join(lines)

    def list_prune(self, path, new_list):
        path = tuple(path)
        _, stmts = self.index()
        for stmt in stmts:
            if stmt.kind == 'kv' and stmt.parts == path:
                start, end = stmt.vspan
                if '\n' in self.text[start:end]:
                    raise RowError('multi-line toml array; refusing to rewrite it')
                self.text = self.text[:start] + toml_literal(new_list) + self.text[end:]
                return
        raise RowError('toml list prune needs a plain key = [..] array')


# ------------------------------------------------------------------------------------------ yaml

YKEY_RE = re.compile(
    r'''^(?P<key>"(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s:#'"\[\]{},&*!|>%@`?-][^:#]*?)[ \t]*:(?=[ \t]|$)(?P<sp>[ \t]*)(?P<val>.*)$''')


class YEntry:
    __slots__ = ('indent', 'key', 'first', 'end', 'path', 'kind', 'va', 'vb', 'colon', 'has_children', 'seq_indent')

    def __init__(self, indent, key, first, path):
        self.indent, self.key, self.first, self.path = indent, key, first, path
        self.end = first + 1
        self.kind = None
        self.va = self.vb = self.colon = 0
        self.has_children = False
        self.seq_indent = None


def y_is_seq(stripped):
    return stripped.startswith('-') and (len(stripped) == 1 or stripped[1] in ' \t')


def y_unquote(token):
    if token.startswith('"'):
        return json.loads(token)
    if token.startswith("'"):
        return token[1:-1].replace("''", "'")
    return token.strip()


def y_plain_ok(text):
    return bool(re.fullmatch(r'[A-Za-z0-9_./][A-Za-z0-9_./@+: -]*', text)) and ': ' not in text \
        and text == text.strip() and not text.endswith(':') and yaml.safe_load(text) == text


def y_key(part):
    plain = re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]*', part) and yaml.safe_load(part) == part
    return part if plain else json.dumps(part, ensure_ascii=False)


def y_literal(value, kind):
    if value is None:
        return 'null'
    if value is True:
        return 'true'
    if value is False:
        return 'false'
    if isinstance(value, float):
        if value != value:
            return '.nan'
        if value in (float('inf'), float('-inf')):
            return '.inf' if value > 0 else '-.inf'
        return repr(value)
    if isinstance(value, int):
        return str(value)
    if isinstance(value, str):
        if kind == 'sq' and not any(ord(c) < 32 for c in value):
            return "'" + value.replace("'", "''") + "'"
        if kind in (None, 'plain') and y_plain_ok(value):
            return value
    return json.dumps(value, ensure_ascii=False)


def y_block(key, value, indent):
    pad = ' ' * indent
    if isinstance(value, dict) and value:
        out = [pad + y_key(key) + ':']
        for name, child in value.items():
            out.extend(y_block(name, child, indent + 2))
        return out
    return [pad + y_key(key) + ': ' + y_literal(value, None)]


def y_scan_scalar(val, index):
    """Classify the value text after `key:` on one line: (kind, end column within val)."""
    if val.startswith('"'):
        j = 1
        while j < len(val) and val[j] != '"':
            j += 2 if val[j] == '\\' else 1
        if j >= len(val):
            raise ValueError('multi-line quoted scalar')
        end, kind = j + 1, 'dq'
    elif val.startswith("'"):
        j = 1
        while True:
            k = val.find("'", j)
            if k < 0:
                raise ValueError('multi-line quoted scalar')
            if val[k + 1:k + 2] == "'":
                j = k + 2
                continue
            end, kind = k + 1, 'sq'
            break
    elif val[0] in '|>':
        return 'block', len(val.rstrip())
    elif val[0] in '[{':
        depth, j, quote = 0, 0, ''
        while j < len(val):
            ch = val[j]
            if quote:
                if ch == '\\' and quote == '"':
                    j += 1
                elif ch == quote:
                    quote = ''
            elif ch in '"\'':
                quote = ch
            elif ch in '[{':
                depth += 1
            elif ch in ']}':
                depth -= 1
                if depth == 0:
                    break
            j += 1
        if depth != 0:
            raise ValueError('multi-line flow collection')
        end, kind = j + 1, 'flow'
    elif val[0] in '&*!':
        mm = re.search(r'\s#', val)
        return 'special', len(val[:mm.start()] if mm else val.rstrip())
    else:
        mm = re.search(r'\s#', val)
        return 'plain', len((val[:mm.start()] if mm else val).rstrip())
    rest = val[end:].strip()
    if rest and not rest.startswith('#'):
        raise ValueError('unexpected text after a quoted scalar')
    return kind, end


class YamlEditor:
    """Line edits on a block-style YAML mapping. Anything it cannot place exactly is refused."""

    def __init__(self, text, newline):
        self.text = text
        self.nl = newline

    def index(self):
        lines = split_lines(self.text)
        entries, stack, by_path = [], [], {}
        skip_deeper = seq_indent = None
        last_content, seen = -1, False
        try:
            for i, line in enumerate(lines):
                body = line.rstrip('\r\n')
                stripped = body.lstrip(' ')
                if not stripped.strip() or stripped.startswith('#'):
                    continue
                if stripped.startswith('\t'):
                    raise ValueError('tab indentation')
                indent = len(body) - len(stripped)
                if indent == 0 and stripped.startswith('---') and (len(stripped) == 3 or stripped[3] in ' \t'):
                    if seen or (stripped[3:].strip() and not stripped[3:].strip().startswith('#')):
                        raise ValueError('multiple documents or content after ---')
                    continue
                if indent == 0 and (stripped.startswith('...') or (stripped.startswith('%') and not seen)):
                    if stripped.startswith('...'):
                        raise ValueError('document end marker')
                    continue
                if skip_deeper is not None:
                    if indent > skip_deeper:
                        last_content = i
                        continue
                    skip_deeper = None
                if seq_indent is not None:
                    if indent > seq_indent or (indent == seq_indent and y_is_seq(stripped)):
                        last_content = i
                        continue
                    seq_indent = None
                seen = True
                if y_is_seq(stripped):
                    if not stack or stack[-1].indent > indent:
                        raise ValueError('sequence without a parent key')
                    stack[-1].kind, stack[-1].seq_indent = 'seq', indent
                    seq_indent, last_content = indent, i
                    continue
                match = YKEY_RE.match(stripped)
                if not match:
                    raise ValueError('unsupported syntax')
                while stack and stack[-1].indent >= indent:
                    stack.pop().end = last_content + 1
                key = y_unquote(match.group('key'))
                entry = YEntry(indent, key, i, tuple(e.key for e in stack) + (key,))
                if stack:
                    stack[-1].has_children = True
                entry.colon = indent + match.start('sp')
                val = match.group('val')
                entry.va = entry.vb = entry.colon
                if val and not val.startswith('#'):
                    entry.va = indent + match.start('val')
                    entry.kind, length = y_scan_scalar(val, i)
                    entry.vb = entry.va + length
                    if entry.kind != 'special':
                        skip_deeper = indent
                stack.append(entry)
                entries.append(entry)
                by_path[entry.path] = entry
                last_content = i
        except ValueError as error:
            raise RowError(f'yaml text scan failed at line {i + 1}: {error}')
        while stack:
            stack.pop().end = last_content + 1
        return lines, entries, by_path

    def apply(self, change):
        kind = change[0]
        if kind == 'set':
            self.set_path(change[1], change[2])
        elif kind == 'del':
            self.delete_path(change[1])
        elif kind == 'list':
            self.list_prune(change[1], change[2], change[3])
        elif kind == 'upsert-dict':
            self.upsert_dict(change[1], change[2], change[3], change[4])
        else:
            raise RowError(f'yaml does not support {kind}')

    def check_parent(self, parent):
        if parent.kind in ('plain', 'dq', 'sq', 'flow', 'block', 'special', 'seq'):
            raise RowError('the parent key holds a value, not a block mapping; refusing to edit it')

    def set_path(self, path, value):
        path = tuple(path)
        lines, entries, by_path = self.index()
        entry = by_path.get(path)
        if entry is not None and isinstance(value, dict) and value and entry.kind in (None, 'flow'):
            # A mapping is written in block style: hosts that round-trip their config (Hermes) re-wrap a long
            # flow mapping across lines, which this scanner cannot read back.
            if len(path) > 1:
                self.check_parent(by_path[path[:-1]])
            del lines[entry.first:entry.end]
            insert_lines(lines, entry.first, y_block(path[-1], value, entry.indent), self.nl)
            self.text = ''.join(lines)
            return
        if entry is not None:
            if entry.has_children or entry.kind in ('seq', 'block', 'special'):
                raise RowError('the key holds a collection or a special scalar; refusing to overwrite it')
            literal = y_literal(value, entry.kind)
            line = lines[entry.first]
            if entry.kind is None:
                lines[entry.first] = line[:entry.colon] + ' ' + literal + line[entry.colon:]
            else:
                lines[entry.first] = line[:entry.va] + literal + line[entry.vb:]
            self.text = ''.join(lines)
            return
        depth = len(path) - 1
        while depth > 0 and path[:depth] not in by_path:
            depth -= 1
        data = yaml.safe_load(self.text)
        probe = data
        for part in path[:depth + 1]:
            probe = probe.get(part, ABSENT) if isinstance(probe, dict) else ABSENT
            if probe is ABSENT:
                break
        if probe is not ABSENT:
            raise RowError('the key is in the data but not locatable in the file text')
        if depth > 0:
            parent = by_path[path[:depth]]
            self.check_parent(parent)
            children = [e for e in entries if e.path[:-1] == parent.path]
            indent = children[0].indent if children else parent.indent + 2
            at = parent.end
        else:
            tops = [e for e in entries if len(e.path) == 1]
            indent = tops[0].indent if tops else 0
            at = max((e.end for e in tops), default=len(lines))
        new = []
        for offset, part in enumerate(path[depth:]):
            if offset == len(path) - depth - 1 and isinstance(value, dict) and value:
                new.extend(y_block(part, value, indent + 2 * offset))
                continue
            tail = (' ' + y_literal(value, None)) if offset == len(path) - depth - 1 else ''
            new.append(' ' * (indent + 2 * offset) + y_key(part) + ':' + tail)
        insert_lines(lines, at, new, self.nl)
        self.text = ''.join(lines)

    def delete_path(self, path):
        lines, _, by_path = self.index()
        entry = by_path.get(tuple(path))
        if entry is None:
            raise RowError('the key is in the data but not locatable in the file text')
        del lines[entry.first:entry.end]
        self.text = ''.join(lines)

    def list_prune(self, path, new_list, removed):
        lines, _, by_path = self.index()
        entry = by_path.get(tuple(path))
        if entry is None:
            raise RowError('the list is in the data but not locatable in the file text')
        if entry.kind == 'flow':
            return self.set_path(path, new_list)
        if entry.kind != 'seq':
            raise RowError('yaml list prune needs a block sequence or a one-line flow list')
        starts = [i for i in range(entry.first + 1, entry.end)
                  if lines[i].strip() and not lines[i].lstrip().startswith('#')
                  and len(lines[i]) - len(lines[i].lstrip(' ')) == entry.seq_indent and y_is_seq(lines[i].strip())]
        if len(starts) != len(new_list) + len(removed):
            raise RowError('cannot align the list items with the file text')
        ranges = []
        for index in removed:
            end = starts[index + 1] if index + 1 < len(starts) else entry.end
            if index + 1 < len(starts):
                while end - 1 > starts[index] and lines[end - 1].lstrip().startswith('#'):
                    end -= 1
            ranges.append((starts[index], end))
        drop_ranges(lines, ranges)
        self.text = ''.join(lines)

    def upsert_dict(self, container, name, value, existed):
        lines, entries, by_path = self.index()
        parent = by_path.get(tuple(container))
        if parent is None:
            raise RowError('the container mapping is not locatable in the file text')
        self.check_parent(parent)
        if existed:
            entry = by_path.get(tuple(container) + (name,))
            if entry is None:
                raise RowError('the entry is in the data but not locatable in the file text')
            new = y_block(name, value, entry.indent)
            del lines[entry.first:entry.end]
            insert_lines(lines, entry.first, new, self.nl)
        else:
            children = [e for e in entries if e.path[:-1] == parent.path]
            indent = children[0].indent if children else parent.indent + 2
            insert_lines(lines, parent.end, y_block(name, value, indent), self.nl)
        self.text = ''.join(lines)


# --------------------------------------------------------------------------------------- documents

def parse_text(fmt, text):
    """Parse text of the given format to plain data; messages never quote the file."""
    try:
        if fmt in ('json', 'jsonc'):
            clean = strip_jsonc(text)[0] if fmt == 'jsonc' else text
            data = json.loads(clean) if clean.strip() else {}
        elif fmt == 'toml':
            data = tomllib.loads(text)
        else:
            if yaml is None:
                raise RowError('PyYAML is not importable; yaml rows cannot run')
            data = yaml.safe_load(text)
            data = {} if data is None else data
    except json.JSONDecodeError as error:
        raise RowError(f'json parse error: {error.msg} (line {error.lineno}, column {error.colno})')
    except tomllib.TOMLDecodeError as error:
        raise RowError(f'toml parse error: {error}')
    except Exception as error:
        if yaml is not None and isinstance(error, yaml.YAMLError):
            mark = getattr(error, 'problem_mark', None)
            where = f' (line {mark.line + 1}, column {mark.column + 1})' if mark else ''
            raise RowError(f'yaml parse error: {getattr(error, "problem", None) or "invalid yaml"}{where}')
        raise
    if not isinstance(data, dict):
        raise RowError('the document root is not an object or table')
    return data


class Doc:
    def __init__(self, path, fmt):
        self.path, self.fmt = path, fmt
        with open(path, 'rb') as handle:
            self.raw = handle.read()
        self.bom = self.raw.startswith(BOM)
        try:
            self.text = (self.raw[3:] if self.bom else self.raw).decode('utf-8')
        except UnicodeDecodeError:
            raise RowError('file is not valid UTF-8')
        crlf = self.text.count('\r\n')
        self.newline = '\r\n' if crlf and crlf >= self.text.count('\n') - crlf else '\n'
        self.trailing = self.text.endswith('\n')
        self.was_empty = not self.text
        self.dirty = False
        self.lose_comments = False
        self.comments = fmt == 'jsonc' and strip_jsonc(self.text)[1]
        self.data = parse_text(fmt, self.text)

    def run(self, row, value, entry_key, retired):
        op, key, fmt = row['op'], row['key'], self.fmt
        work = copy.deepcopy(self.data)
        if op == 'set':
            res = dm_set(work, key, value, fmt != 'toml', bool(row.get('onlyIfPresent')))
        elif op == 'delete':
            res = dm_delete(work, key)
        elif op == 'upsert':
            res = dm_upsert(work, key, row, value, entry_key, fmt)
        elif op == 'edit-items':
            res = dm_edit_items(work, key, row, value)
        else:
            res = dm_prune(work, key, row, retired, tables_only=(op == 'prune-tables'))
        if not res.changes:
            return res
        if fmt in ('json', 'jsonc'):
            if self.comments and not row.get('allowCommentLoss'):
                return Res('refused', detail='the file has comments; the row needs allowCommentLoss', drift=False)
            self.lose_comments = self.lose_comments or self.comments
            self.data, self.dirty = work, True
            return res
        editor = TomlEditor(self.text, self.newline) if fmt == 'toml' else YamlEditor(self.text, self.newline)
        for change in res.changes:
            editor.apply(change)
        text = self.fix_trailing(editor.text)
        parsed = parse_text(fmt, text)
        if not same(parsed, work):
            raise RowError('edit verification failed; the file was left unchanged')
        self.text, self.data, self.dirty = text, parsed, True
        return res

    def fix_trailing(self, text):
        if not text:
            return text
        if (self.trailing or self.was_empty) and not text.endswith('\n'):
            return text + self.newline
        if not self.trailing and not self.was_empty and text.endswith('\n'):
            return text[:-2] if text.endswith('\r\n') else text[:-1]
        return text

    def render(self):
        """Final bytes, verified to parse. Raises RowError when they would not."""
        if self.fmt in ('json', 'jsonc'):
            text = json.dumps(self.data, indent=2, ensure_ascii=False)
            if self.newline != '\n':
                text = text.replace('\n', self.newline)
            if self.trailing or self.was_empty:
                text += self.newline
        else:
            text = self.text
        parse_text('json' if self.fmt == 'jsonc' else self.fmt, text)
        return (BOM if self.bom else b'') + text.encode('utf-8')


# ----------------------------------------------------------------------------------- paths, files

class Env:
    def __init__(self, home_arg, linked_roots=()):
        # entries written for another OS (a Windows drive path on Linux) cannot match here and are dropped
        self.linked = [os.path.abspath(r) for r in linked_roots if os.path.isabs(r)]
        if home_arg:
            self.home = os.path.abspath(home_arg)
            self.appdata = os.path.join(self.home, 'AppData', 'Roaming')
            self.local = os.path.join(self.home, 'AppData', 'Local')
        else:
            self.home = os.path.expanduser('~')
            self.appdata = os.environ.get('APPDATA', '')
            self.local = os.environ.get('LOCALAPPDATA', '')

    def roots(self):
        return [r for r in (self.home, self.appdata, self.local) if r]

    def split(self, template):
        """(root, rest) for a leading ~ or %APPDATA% / %LOCALAPPDATA%, else (None, template)."""
        for token, root in (('%LOCALAPPDATA%', self.local), ('%APPDATA%', self.appdata)):
            if template.upper().startswith(token):
                if not root:
                    raise RowError(f'{token} is not set')
                return root, template[len(token):]
        if template == '~' or template.startswith(('~/', '~\\')):
            return self.home, template[1:]
        return None, template

    def resolve(self, template):
        root, rest = self.split(template)
        if root is None:
            return os.path.normpath(template)
        return os.path.normpath(os.path.join(root, rest.lstrip('/\\')))

    @staticmethod
    def _under(path, root, strict):
        p, r = os.path.normcase(path), os.path.normcase(root).rstrip('\\/')
        return p.startswith(r + os.sep) or (not strict and p == r)

    def inside(self, path, strict=False):
        """True when path is lexically under home, APPDATA or LOCALAPPDATA."""
        full = os.path.abspath(path)
        return any(self._under(full, os.path.abspath(r), strict) for r in self.roots())

    def really_inside(self, path):
        """Strictly inside a root, and the real (link-resolved) parent directory is inside a root or a linked root."""
        if not self.inside(path, strict=True):
            return False
        parent = os.path.realpath(os.path.dirname(os.path.abspath(path)))
        return any(self._under(parent, os.path.realpath(r), False) for r in self.roots() + self.linked)

    def expand_glob(self, template):
        root, rest = self.split(template)
        pattern = template if root is None else os.path.join(glob.escape(root), rest.lstrip('/\\'))
        return sorted(os.path.normpath(p) for p in glob.glob(pattern, recursive=True, include_hidden=True))


def is_link(st):
    return stat.S_ISLNK(st.st_mode) or bool(getattr(st, 'st_file_attributes', 0) & 0x400)


def scan_tree(path):
    """(files, dirs, links) under path without following any link or junction."""
    files, dirs, links = [], [], []
    for entry in os.scandir(path):
        st = entry.stat(follow_symlinks=False)
        if is_link(st):
            links.append(entry.path)
        elif stat.S_ISDIR(st.st_mode):
            dirs.append(entry.path)
            sub_files, sub_dirs, sub_links = scan_tree(entry.path)
            files += sub_files
            dirs += sub_dirs
            links += sub_links
        else:
            files.append(entry.path)
    return files, dirs, links


def remove_file(path):
    try:
        os.remove(path)
    except PermissionError:
        os.chmod(path, stat.S_IWRITE)
        os.remove(path)


def write_atomic(path, data):
    directory = os.path.dirname(path)
    fd, temp = tempfile.mkstemp(prefix='.agent-standard-', suffix='.tmp', dir=directory)
    try:
        with os.fdopen(fd, 'wb') as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        shutil.copymode(path, temp)
        os.replace(temp, path)
    except BaseException:
        try:
            os.remove(temp)
        except OSError:
            pass
        raise


def digest(data):
    return hashlib.sha256(data).hexdigest()[:12]


# --------------------------------------------------------------------------- registry and overlay

def find_tokens(value):
    """Yield every {provider}/{ladder...} token text inside a string, list or dict value."""
    if isinstance(value, str):
        yield from TOKEN_RE.findall(value)
    elif isinstance(value, list):
        for item in value:
            yield from find_tokens(item)
    elif isinstance(value, dict):
        for item in value.values():
            yield from find_tokens(item)


def render_template(value, overlay):
    if isinstance(value, str):
        def swap(match):
            token = match.group(1)
            return overlay['provider'] if token == 'provider' else overlay['ladder'][token[len('ladder.'):]]
        return TOKEN_RE.sub(swap, value)
    if isinstance(value, list):
        return [render_template(item, overlay) for item in value]
    if isinstance(value, dict):
        return {k: render_template(v, overlay) for k, v in value.items()}
    return value


def validate_retired(retired, where, errors):
    if retired in ('models', 'providers'):
        return
    if not (isinstance(retired, list) and retired and all(isinstance(i, str) and i for i in retired)):
        errors.append(f'{where}: retired must be "models", "providers" or a non-empty list of ids')


def validate_edit_items(row, fmt, key, where, errors):
    if fmt not in ('json', 'jsonc'):
        errors.append(f'{where}: edit-items is json/jsonc only')
    if key[-1] == '*':
        errors.append(f'{where}: * is not allowed as the last key part of edit-items')
    values, drops, match = row.get('set'), row.get('delete'), row.get('where')
    if not (isinstance(values, dict) and values) and not (isinstance(drops, list) and drops):
        errors.append(f'{where}: edit-items needs a non-empty set object, a non-empty delete list, or both')
    if values is not None and not isinstance(values, dict):
        errors.append(f'{where}: set must be an object')
    if drops is not None and not (isinstance(drops, list) and all(isinstance(n, str) and n for n in drops)):
        errors.append(f'{where}: delete must be a list of field names')
    if isinstance(values, dict) and isinstance(drops, list) and set(values) & set(drops):
        errors.append(f'{where}: a field is both set and deleted')
    if match is not None:
        def names(spec):
            return isinstance(spec, str) and spec or isinstance(spec, list) and spec and all(isinstance(i, str) and i for i in spec)
        if not (isinstance(match, dict) and isinstance(match.get('field'), str) and match['field']
                and (match.get('equals') or match.get('prefix'))
                and set(match) <= {'field', 'equals', 'prefix'}
                and all(names(match[n]) for n in ('equals', 'prefix') if n in match)):
            errors.append(f'{where}: where needs field and equals and/or prefix (a string or a list of strings)')


def validate_rows(rows, label, errors):
    if not isinstance(rows, list):
        errors.append(f'{label}settings must be an array')
        return
    for index, row in enumerate(rows):
        where = f'{label}settings[{index}]'
        if not isinstance(row, dict):
            errors.append(f'{where}: not an object')
            continue
        for field in ('host', 'file'):
            if not (isinstance(row.get(field), str) and row[field].strip()):
                errors.append(f'{where}: {field} must be a non-empty string')
        fmt, op, key = row.get('format'), row.get('op'), row.get('key')
        if fmt not in FORMATS:
            errors.append(f'{where}: format must be one of {", ".join(FORMATS)}')
        if op not in OPS:
            errors.append(f'{where}: op must be one of {", ".join(OPS)}')
            continue
        if not (isinstance(key, list) and key and all(isinstance(p, str) and p for p in key)):
            errors.append(f'{where}: key must be a non-empty list of non-empty strings')
            continue
        if any(TOKEN_RE.search(part) for part in key):
            errors.append(f'{where}: tokens are substituted in values only, not in key parts')
        if op in ('set', 'delete') and key[-1] == '*':
            errors.append(f'{where}: * is not allowed as the last key part of {op}')
        if op == 'set' and 'value' not in row:
            errors.append(f'{where}: set needs a value')
        if op != 'set' and row.get('onlyIfPresent'):
            errors.append(f'{where}: onlyIfPresent applies to set only')
        if op in ('prune', 'prune-tables'):
            validate_retired(row.get('retired'), where, errors)
            if row.get('by') not in (None, 'key', 'field') or (row.get('by') == 'field' and not row.get('field')):
                errors.append(f'{where}: by must be key or field, and field needs a field name')
            if op == 'prune-tables' and fmt != 'toml':
                errors.append(f'{where}: prune-tables is toml only')
        if op == 'edit-items':
            validate_edit_items(row, fmt, key, where, errors)
        if op == 'upsert':
            if fmt == 'toml':
                errors.append(f'{where}: upsert is not supported for toml (use set rows on an existing table)')
            if not isinstance(row.get('value'), dict):
                errors.append(f'{where}: upsert needs an object value')
            if not (isinstance(row.get('matchField'), str) or isinstance(row.get('entryKey'), str)):
                errors.append(f'{where}: upsert needs matchField, entryKey, or both')
            if key[-1] == '*':
                errors.append(f'{where}: * is not allowed as the last key part of upsert')


def validate_delete_files(entries, label, errors):
    if not isinstance(entries, list):
        errors.append(f'{label}deleteFiles must be an array')
        return
    for index, entry in enumerate(entries):
        where = f'{label}deleteFiles[{index}]'
        if not isinstance(entry, dict):
            errors.append(f'{where}: not an object')
            continue
        for field in ('host', 'glob', 'why'):
            if not (isinstance(entry.get(field), str) and entry[field].strip()):
                errors.append(f'{where}: {field} must be a non-empty string')
        if entry.get('dirs') and 'recursive' in entry and not isinstance(entry['recursive'], bool):
            errors.append(f'{where}: recursive must be true or false')


def validate_tokens(rows, label, overlay, errors):
    ladder = overlay['ladder']
    for index, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        where = f'{label}settings[{index}]'
        for source in (row.get('value'), row.get('entryKey'), row.get('set')):
            for token in find_tokens(source):
                if token == 'provider':
                    if not overlay.get('provider'):
                        errors.append(f'{where}: {{provider}} used but the overlay has no provider')
                elif token[len('ladder.'):] not in ladder:
                    errors.append(f"{where}: unknown ladder role '{token[len('ladder.'):]}'")


def load_json(path):
    with open(path, encoding='utf-8-sig') as handle:
        return json.load(handle)


def load_overlay(args):
    """(overlay dict, its path) or (None, None) when there is no standard file. Raises RowError if bad."""
    if args.overlay_file:
        path = Path(args.overlay_file)
        if not path.is_file():
            raise RowError(f'overlay file not found: {path}')
    else:
        try:
            sys.path.append(str(ROOT / 'scripts' / 'lib'))
            from agenthub_overlay import overlay_file
            path = overlay_file(ROOT, 'agent-standard.json')
        except ImportError:
            path = None
        except RuntimeError as error:
            raise RowError(str(error))
    if path is None:
        return None, None
    try:
        overlay = load_json(path)
    except (OSError, ValueError) as error:
        raise RowError(f'overlay {path.name} cannot be read: {error.__class__.__name__}')
    errors = []
    if not isinstance(overlay, dict):
        raise RowError('overlay is not a JSON object')
    if overlay.get('schemaVersion') != 1:
        errors.append('overlay schemaVersion must be 1')
    if 'provider' in overlay and not (isinstance(overlay['provider'], str) and overlay['provider']):
        errors.append('overlay provider must be a non-empty string')
    ladder = overlay.get('ladder')
    if not (isinstance(ladder, dict) and ladder):
        errors.append('overlay ladder must be a non-empty object')
    else:
        for role, model in ladder.items():
            if not (isinstance(role, str) and re.fullmatch(r'[A-Za-z0-9_]+', role) and isinstance(model, str) and model):
                errors.append('overlay ladder needs roles of letters, digits or _ and non-empty string values')
                break
    for name in ('retiredModels', 'retiredProviders'):
        if name in overlay and not (isinstance(overlay[name], list) and all(isinstance(i, str) and i for i in overlay[name])):
            errors.append(f'overlay {name} must be a list of non-empty strings')
    if 'linkedRoots' in overlay and not (isinstance(overlay['linkedRoots'], list)
                                         and all(isinstance(i, str) and (ntpath.isabs(i) or posixpath.isabs(i))
                                                 for i in overlay['linkedRoots'])):
        errors.append('overlay linkedRoots must be a list of absolute directory paths')
    validate_rows(overlay.get('settings', []), 'overlay ', errors)
    validate_delete_files(overlay.get('deleteFiles', []), 'overlay ', errors)
    if errors:
        raise RowError('; '.join(errors))
    sibling = path.parent / 'inference-providers.json'
    if sibling.is_file():
        try:
            catalog = load_json(sibling)
        except (OSError, ValueError):
            raise RowError('inference-providers.json beside the overlay cannot be read, so the ladder cannot be validated')
        known = {m['id'] if isinstance(m, dict) else m for m in catalog.get('models', []) if isinstance(m, (dict, str))
                 and (not isinstance(m, dict) or isinstance(m.get('id'), str))} if isinstance(catalog, dict) else set()
        if isinstance(catalog, dict) and isinstance(catalog.get('models'), list):
            for role, model in ladder.items():
                if model not in known:
                    errors.append(f"ladder role '{role}' names '{model}', which is not an id in inference-providers.json models")
        provider = catalog.get('provider') if isinstance(catalog, dict) else None
        if isinstance(provider, dict) and isinstance(provider.get('id'), str) and overlay.get('provider') not in (None, provider['id']):
            errors.append(f"overlay provider '{overlay['provider']}' is not the provider.id in inference-providers.json")
        if errors:
            raise RowError('; '.join(errors))
    return overlay, path


# ------------------------------------------------------------------------------------------ rows

def process_settings(rows, env, overlay, args, report):
    docs = {}
    for source, row in rows:
        host, op, key = row['host'], row['op'], row['key']
        label = '.'.join(key) if op == 'set' else f"{op} {'.'.join(key)}"
        secretish = is_secretish(key)
        try:
            path = env.resolve(row['file'])
            if not env.inside(path):
                raise Refusal('file is outside home, APPDATA and LOCALAPPDATA')
            if not env.really_inside(path):
                raise Refusal('file is reached through a link to a directory outside home, APPDATA, LOCALAPPDATA and linkedRoots')
            if not os.path.lexists(path):
                report.row(host, label, 'missing-file')
                continue
            if os.path.islink(path):
                raise Refusal('target is a symlink; edit its source instead')
            if not os.path.isfile(path):
                raise RowError('target is not a regular file')
            cache_key = os.path.normcase(os.path.abspath(path))
            if cache_key not in docs:
                try:
                    docs[cache_key] = Doc(path, row['format'])
                except RowError as error:
                    docs[cache_key] = error
            doc = docs[cache_key]
            if isinstance(doc, RowError):
                raise doc
            if doc.fmt != row['format']:
                raise RowError('the same file is listed with two formats')
            value = render_template(row.get('value'), overlay) if op in ('set', 'upsert') else render_template(row.get('set'), overlay) if op == 'edit-items' else None
            entry_key = render_template(row.get('entryKey'), overlay)
            retired = None
            if op in ('prune', 'prune-tables'):
                spec = row['retired']
                items = overlay.get('retiredModels', []) if spec == 'models' else overlay.get('retiredProviders', []) if spec == 'providers' else spec
                retired = Retired(items, row.get('matchPrefix'), row.get('stripPrefix'))
            res = doc.run(row, value, entry_key, retired)
        except Refusal as error:
            report.row(host, label, 'refused', str(error))
            continue
        except RowError as error:
            report.row(host, label, 'error', str(error))
            continue
        except Exception as error:  # keep the run going; never echo content
            report.row(host, label, 'error', f'internal {error.__class__.__name__}')
            continue
        if op == 'set':
            if res.state in ('current', 'drift', 'key-missing') and not res.detail:
                before = ', '.join(sorted({shown_value(b, secretish) for b in res.befores}))
                detail = f'{before} -> {shown_target(value, secretish)}'
            else:
                detail = res.detail
        else:
            detail = res.detail
        report.row(host, label, res.state, detail, res.drift)
    return docs


def write_documents(docs, env, apply, report):
    written = 0
    for path, doc in docs.items():
        if isinstance(doc, RowError) or not doc.dirty:
            continue
        rel = os.path.relpath(doc.path, env.home).replace('\\', '/') if os.path.splitdrive(doc.path)[0].lower() == os.path.splitdrive(env.home)[0].lower() else doc.path
        try:
            out = doc.render()
        except RowError as error:
            report.row('file', rel, 'error', str(error))
            continue
        if out == doc.raw:
            continue
        verb = 'changed' if apply else 'would change'
        report.note(f'{verb} {rel} sha256 {digest(doc.raw)} -> {digest(out)}')
        if apply:
            try:
                write_atomic(doc.path, out)
            except OSError as error:
                report.row('file', rel, 'error', f'cannot write: {error.__class__.__name__}')
                continue
            written += 1
    return written


def process_delete_files(entries, env, apply, report):
    deleted = 0
    for entry in entries:
        host, template = entry['host'], entry['glob']
        try:
            matches = env.expand_glob(template)
        except RowError as error:
            report.row(host, template, 'error', str(error))
            continue
        for match in matches:
            if not env.really_inside(match):
                report.row(host, match, 'refused', 'outside home, APPDATA and LOCALAPPDATA')
                continue
            try:
                st = os.lstat(match)
            except OSError:
                continue
            if is_link(st):
                report.note(f'skipped: {match} is a link')
            elif stat.S_ISDIR(st.st_mode):
                deleted += handle_dir(entry, match, apply, report)
            elif stat.S_ISREG(st.st_mode):
                print(f'stale file: {match} ({st.st_size} bytes)', flush=True)
                if not apply:
                    report.states['stale-file'] += 1
                    report.drift += 1
                    continue
                try:
                    remove_file(match)
                except OSError as error:
                    report.row(host, match, 'error', f'cannot delete: {error.__class__.__name__}')
                    continue
                report.states['deleted'] += 1
                print(f'deleted {match}', flush=True)
                deleted += 1
    return deleted


def handle_dir(entry, match, apply, report):
    host = entry['host']
    if not entry.get('dirs'):
        report.note(f'skipped: {match} is a directory')
        return 0
    try:
        files, dirs, links = scan_tree(match)
    except OSError as error:
        report.row(host, match, 'error', f'cannot read directory: {error.__class__.__name__}')
        return 0
    if links:
        report.row(host, match, 'refused', 'the directory contains a link or junction')
        return 0
    if (files or dirs) and not entry.get('recursive'):
        report.note(f'skipped: {match} is not empty and the row lacks recursive')
        return 0
    print(f'stale dir: {match} ({len(files)} files)', flush=True)
    if not apply:
        report.states['stale-dir'] += 1
        report.drift += 1
        return 0
    try:
        for item in files:
            remove_file(item)
        for item in sorted(dirs, key=len, reverse=True):
            os.rmdir(item)
        os.rmdir(match)
    except OSError as error:
        report.row(host, match, 'error', f'cannot delete: {error.__class__.__name__}')
        return 0
    report.states['deleted'] += 1
    print(f'deleted {match}', flush=True)
    return 1


# ----------------------------------------------------------------------------------------- main

def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors='backslashreplace')
        except (AttributeError, ValueError):
            pass
    parser = argparse.ArgumentParser(prog='Set-AgentStandard.py', description='Apply the agent standard to every coding host.')
    parser.add_argument('--apply', action='store_true', help='write changes (default is a read-only audit)')
    parser.add_argument('--check', action='store_true', help='audit and exit 1 if anything drifted')
    parser.add_argument('--home', help='run against this folder instead of the real home')
    parser.add_argument('--registry', default=str(ROOT / 'registry' / 'agent-standard.json'))
    parser.add_argument('--overlay-file', help='standard file to use instead of the overlay\'s privacy/agent-standard.json')
    parser.add_argument('--only', nargs='+', metavar='HOST', help='limit to these hosts')
    args = parser.parse_args(argv)
    if args.apply and args.check:
        print('agent-standard: --apply and --check cannot be combined')
        return 2
    try:
        registry = load_json(args.registry)
    except (OSError, ValueError) as error:
        print(f'agent-standard: cannot read registry {args.registry}: {error.__class__.__name__}')
        return 2
    errors = []
    if not isinstance(registry, dict):
        errors.append('registry is not a JSON object')
    else:
        if registry.get('schemaVersion') != 1:
            errors.append('registry schemaVersion must be 1')
        validate_rows(registry.get('settings', []), '', errors)
        validate_delete_files(registry.get('deleteFiles', []), '', errors)
    if errors:
        for message in errors:
            print(f'agent-standard: registry error: {message}')
        return 2
    try:
        overlay, _ = load_overlay(args)
    except RowError as error:
        print(f'agent-standard: overlay error: {error}')
        return 2
    if overlay is None:
        print('agent-standard: no overlay standard (public tree only); nothing to apply')
        return 0
    settings = [('registry', r) for r in registry.get('settings', [])] + [('overlay', r) for r in overlay.get('settings', [])]
    deletes = list(registry.get('deleteFiles', [])) + list(overlay.get('deleteFiles', []))
    validate_tokens(registry.get('settings', []), '', overlay, errors)
    validate_tokens(overlay.get('settings', []), 'overlay ', overlay, errors)
    if errors:
        for message in errors:
            print(f'agent-standard: registry error: {message}')
        return 2
    if args.only:
        only = {h.lower() for h in args.only}
        settings = [(s, r) for s, r in settings if r['host'].lower() in only]
        deletes = [d for d in deletes if d['host'].lower() in only]
    env = Env(args.home, overlay.get('linkedRoots', []))
    report = Report()
    docs = process_settings(settings, env, overlay, args, report)
    deleted = process_delete_files(deletes, env, args.apply, report)
    written = write_documents(docs, env, args.apply, report)
    print(f'agent-standard: {dict(sorted(report.states.items()))} files written={written} deleted={deleted}', flush=True)
    if report.errors:
        return 2
    if args.check and report.drift:
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
