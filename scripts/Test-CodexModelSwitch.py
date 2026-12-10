#!/usr/bin/env python3
"""Prove in the real Codex client that each catalog model survives a thread and a mid-thread model switch.

For an ordered list of models M1..Mn this runs one thread per model with `codex exec --json` and
`codex exec resume`:

    turn a  fresh thread on Mi, one short prompt                       -> case (a) for Mi
    turn b  same thread, same model, one shell tool call              -> case (b) for Mi
    turn s  same thread switched to M(i+1), "continue" + a tool call  -> case (d) for Mi, case (c) for M(i+1)

The list wraps around, so every model is switched into once and out of once. Put models from different
provider families next to each other (--order or the catalog order) so each switch crosses families.
A turn passes when it completes with no error event, the reply holds a per-run token that only a file in
the work folder contains, and (b, s) a shell command finished with exit code 0.

    python -I scripts/Test-CodexModelSwitch.py --models a b c                  # ring a>b>c>a
    python -I scripts/Test-CodexModelSwitch.py --catalog ~/.codex/models.json --workers 4 --json-out r.json
    python -I scripts/Test-CodexModelSwitch.py --models m --drill rate-limit    # forced failure, fresh turn only
    python -I scripts/Test-CodexModelSwitch.py --selftest

--drill sends `x-agenthub-drill: <kind>` through a copy of the chosen model provider (same base URL and key
variable) on turns a and b (no switch), which the gateway's reasoning_normalizer turns into a failure of the
requested model on every request, so the router's fallback answers; the gateway log shows which one did.
--codex-home runs Codex with another CODEX_HOME, e.g. one holding only the provider and catalog, to cut the
tokens a paid model reads per turn.
--codex picks the Codex binary (the desktop app ships its own). It spends real model calls: never run it
from the test suite except with --selftest. Exit 0 when every case passes, 1 otherwise, 2 on usage errors.
Nothing here names a provider, account or key: the user's Codex config decides the route.
"""
import argparse
import concurrent.futures
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

PROMPT_A = 'Reply with exactly this word and nothing else: {token}'
PROMPT_B = ('Use a shell command to print the contents of the file note.txt in the current directory, '
            'then reply with exactly the text it holds and nothing else.')
PROMPT_S = ('continue: use a shell command to print the contents of the file next.txt in the current directory, '
            'then reply with exactly the text it holds and nothing else.')
TURN_TIMEOUT = 300


def parse_events(stdout):
    events = []
    for line in stdout.splitlines():
        line = line.strip()
        if line.startswith('{'):
            try:
                events.append(json.loads(line))
            except ValueError:
                pass
    return events


BENIGN_NOTICES = (
    'skills context budget',
    'failed to load skill',
    'This session was recorded with model',  # Codex's notice on every resume with another model
    'Codex could not update marketplace',  # plugin auto-upgrade race between parallel Codex processes
)


def _benign(message):
    return any(notice in message for notice in BENIGN_NOTICES)


def judge(events, token, needs_tool):
    """Return (passed, detail) for one finished turn."""
    for event in events:
        kind = event.get('type')
        item = event.get('item') or {}
        if kind == 'turn.failed':
            return False, str((event.get('error') or {}).get('message') or event)[:600]
        if kind == 'error' and not _benign(str(event.get('message'))):
            return False, str(event.get('message'))[:600]
        if kind == 'item.completed' and item.get('type') == 'error' and not _benign(str(item.get('message'))):
            return False, str(item.get('message'))[:600]
    if not any(e.get('type') == 'turn.completed' for e in events):
        return False, 'turn did not complete'
    replies = [e['item'].get('text') or '' for e in events
               if e.get('type') == 'item.completed' and (e.get('item') or {}).get('type') == 'agent_message']
    if not any(token in reply for reply in replies):
        return False, 'reply lacks the token: ' + (replies[-1][:200] if replies else '(no reply)')
    if needs_tool and not any(e.get('type') == 'item.completed' and (e.get('item') or {}).get('type') == 'command_execution'
                              and (e['item'].get('exit_code') == 0) for e in events):
        return False, 'no shell command finished with exit code 0'
    return True, 'ok'


def provider_overrides(drill, config_path):
    """-c override adding the drill header to the active model provider.

    The provider id stays the same: Codex refuses to resume a thread under another provider id.
    """
    if not drill:
        return []
    import tomllib
    with open(config_path, 'rb') as handle:
        config = tomllib.load(handle)
    name = config.get('model_provider')
    source = (config.get('model_providers') or {}).get(name)
    if not source:
        raise SystemExit(f'--drill: provider {name!r} is not defined in {config_path}')
    headers = dict(source.get('http_headers') or {})
    headers['x-agenthub-drill'] = drill
    return ['-c', f'model_providers.{name}.http_headers={_inline(headers)}']


def _inline(table):
    return '{' + ', '.join(f'{json.dumps(k)} = {json.dumps(v)}' for k, v in table.items()) + '}'


CODEX_ENV = None  # set from --codex-home


def run_turn(codex, args, cwd, timeout=TURN_TIMEOUT):
    started = time.time()
    try:
        done = subprocess.run([codex, *args], cwd=cwd, capture_output=True, text=True, encoding='utf-8',
                              errors='replace', timeout=timeout, stdin=subprocess.DEVNULL, env=CODEX_ENV)
        events = parse_events(done.stdout)
        tail = (done.stderr or '').strip().splitlines()[-3:]
    except subprocess.TimeoutExpired:
        events, tail = [], [f'timed out after {timeout}s']
    thread = next((e.get('thread_id') for e in events if e.get('type') == 'thread.started'), None)
    usage = next((e.get('usage') for e in events if e.get('type') == 'turn.completed'), None) or {}
    return events, thread, usage, round(time.time() - started), tail


def run_thread(codex, model, next_model, extra, drill_extra, drill_switch=False):
    """One thread: a and b on model, then the switch turn on next_model (skipped when next_model is None).

    drill_extra applies to turns a and b, or with drill_switch only to the switch turn.
    """
    drill_ab = [] if drill_switch else drill_extra
    work = tempfile.mkdtemp(prefix='codex_switch_')
    tokens = {kind: 'T' + uuid.uuid4().hex[:10].upper() for kind in ('a', 'b', 's')}
    with open(os.path.join(work, 'note.txt'), 'w', encoding='utf-8') as handle:
        handle.write(tokens['b'] + '\n')
    with open(os.path.join(work, 'next.txt'), 'w', encoding='utf-8') as handle:
        handle.write(tokens['s'] + '\n')
    rows = []

    def record(case, turn_model, events, thread, usage, seconds, tail, token, needs_tool):
        passed, detail = judge(events, token, needs_tool)
        if not passed and detail == 'turn did not complete' and tail:
            detail = ' | '.join(tail)[:600]
        rows.append({'case': case, 'model': turn_model, 'thread': thread, 'passed': passed, 'detail': detail,
                     'seconds': seconds, 'input_tokens': usage.get('input_tokens'),
                     'cached_input_tokens': usage.get('cached_input_tokens')})
        return passed

    fresh = ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-C', work, '-m', model,
             *extra, *drill_ab]
    events, thread, usage, seconds, tail = run_turn(codex, fresh + [PROMPT_A.format(token=tokens['a'])], work)
    ok = record('a', model, events, thread, usage, seconds, tail, tokens['a'], False)
    if thread and ok:
        resume = ['exec', 'resume', thread, '--json', '--skip-git-repo-check', *extra]
        events, _, usage, seconds, tail = run_turn(codex, resume + [*drill_ab, '-m', model, PROMPT_B], work)
        ok = record('b', model, events, thread, usage, seconds, tail, tokens['b'], True)
        if next_model and (drill_switch or not drill_extra):
            switch = resume + ([*drill_extra] if drill_switch else [])
            events, _, usage, seconds, tail = run_turn(codex, switch + ['-m', next_model, PROMPT_S], work)
            record(f'switch {model} > {next_model}', next_model, events, thread, usage, seconds, tail,
                   tokens['s'], True)
    shutil.rmtree(work, ignore_errors=True)
    return rows


def summarize(models, rows):
    """Per model: a, b, c (switched into), d (switched out of)."""
    table = {m: {'a': None, 'b': None, 'c': None, 'd': None} for m in models}
    for row in rows:
        if row['case'] in ('a', 'b'):
            table[row['model']][row['case']] = row
        elif row['case'].startswith('switch '):
            source, target = row['case'][7:].split(' > ')
            table[target]['c'] = row
            table[source]['d'] = row
    return table


def selftest():
    failures = []
    done = [{'type': 'thread.started', 'thread_id': 't'}, {'type': 'turn.completed', 'usage': {}}]
    reply = {'type': 'item.completed', 'item': {'type': 'agent_message', 'text': 'TOK'}}
    shell = {'type': 'item.completed', 'item': {'type': 'command_execution', 'exit_code': 0}}
    if judge(done + [reply], 'TOK', False) != (True, 'ok'):
        failures.append('a plain reply with the token passes')
    if judge(done + [reply], 'TOK', True)[0]:
        failures.append('a tool case without a shell command fails')
    if not judge(done + [reply, shell], 'TOK', True)[0]:
        failures.append('a tool case with a shell command passes')
    failed = [{'type': 'turn.failed', 'error': {'message': "Invalid 'input[30].id'"}}]
    if judge(failed + [reply], 'TOK', False)[0]:
        failures.append('turn.failed fails the turn')
    switched = {'type': 'item.completed', 'item': {'type': 'error', 'message': 'This session was recorded with model `a`'}}
    if not judge(done + [switched, reply], 'TOK', False)[0]:
        failures.append('the model-switch notice is not a failure')
    skills = {'type': 'item.completed', 'item': {'type': 'error', 'message': 'skills context budget exceeded'}}
    if not judge(done + [skills, reply], 'TOK', False)[0]:
        failures.append('the skills budget warning is not a failure')
    table = summarize(['x', 'y'], [{'case': 'switch x > y', 'model': 'y'}, {'case': 'a', 'model': 'x'}])
    if table['y']['c'] is None or table['x']['d'] is None or table['x']['a'] is None:
        failures.append('a switch row is case c for the target and d for the source')
    for failure in failures:
        print('FAIL', failure)
    print('selftest', 'failed' if failures else 'passed')
    return 1 if failures else 0


def default_codex():
    return shutil.which('codex') or 'codex'


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--models', nargs='*', default=[], help='ring order of model slugs')
    parser.add_argument('--pairs', nargs='*', default=[], metavar='FROM>TO',
                        help='instead of a ring: one thread per pair, a and b on FROM, then the switch to TO (with --drill, only the switch is drilled)')
    parser.add_argument('--catalog', help='take the ring from this models.json (visibility list, catalog order)')
    parser.add_argument('--skip', nargs='*', default=[], help='drop slugs starting with any prefix')
    parser.add_argument('--codex', default=default_codex())
    parser.add_argument('--workers', type=int, default=3)
    parser.add_argument('--drill', choices=['rate-limit', 'rate-limit-first', 'flat-down', 'unavailable'])
    parser.add_argument('--drill-after', metavar='MODEL',
                        help='with --drill: run a and b on MODEL undrilled, then switch into each --models entry drilled')
    parser.add_argument('--codex-home', help='run Codex with this CODEX_HOME (a pared-down home cuts tokens)')
    parser.add_argument('--config', default=os.path.join(os.path.expanduser('~'), '.codex', 'config.toml'))
    parser.add_argument('-c', dest='overrides', action='append', default=[], help='extra codex -c override')
    parser.add_argument('--json-out')
    parser.add_argument('--selftest', action='store_true')
    options = parser.parse_args()
    if options.selftest:
        return selftest()
    models = list(options.models)
    if options.catalog:
        try:
            with open(os.path.expanduser(options.catalog), encoding='utf-8') as handle:
                catalog = json.load(handle)
        except (OSError, ValueError) as error:
            parser.error(f'cannot read the catalog {options.catalog}: {error}')
        models += [m['slug'] for m in catalog.get('models', catalog) if m.get('visibility') == 'list']
    models = [m for m in models if not m.startswith(tuple(options.skip))] if options.skip else models
    pairs = []
    for pair in options.pairs:
        source, _, target = pair.partition('>')
        if not source or not target:
            parser.error(f'--pairs takes FROM>TO, got {pair!r}')
        pairs.append((source, target))
    if pairs:
        models = list(dict.fromkeys(m for pair in pairs for m in pair))
    if not models:
        parser.error('no models: give --models, --pairs or --catalog')
    if options.codex_home:
        global CODEX_ENV
        CODEX_ENV = dict(os.environ, CODEX_HOME=os.path.abspath(os.path.expanduser(options.codex_home)))
    extra = [item for pair in options.overrides for item in ('-c', pair)]
    drill_extra = provider_overrides(options.drill, options.config)
    rows = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, options.workers)) as pool:
        if pairs:
            # With --drill, a pair drills only its switch turn: the thread switches into a failing model.
            futures = {pool.submit(run_thread, options.codex, source, target, extra, drill_extra, bool(options.drill)): source
                       for source, target in pairs}
        elif options.drill_after:
            futures = {pool.submit(run_thread, options.codex, options.drill_after, m, extra, drill_extra, True): m
                       for m in models}
        else:
            ring = {m: (models[(i + 1) % len(models)] if len(models) > 1 and not options.drill else None)
                    for i, m in enumerate(models)}
            futures = {pool.submit(run_thread, options.codex, m, ring[m], extra, drill_extra): m for m in models}
        for future in concurrent.futures.as_completed(futures):
            for row in future.result():
                rows.append(row)
                mark = 'PASS' if row['passed'] else 'FAIL'
                print(f"{mark} {row['case']:<60} {row['model']:<40} {row['seconds']:>4}s {row['thread']} {row['detail'][:160]}",
                      flush=True)
    if options.json_out:
        with open(options.json_out, 'w', encoding='utf-8') as handle:
            json.dump({'models': models, 'drill': options.drill, 'rows': rows}, handle, indent=1)
    failed = [r for r in rows if not r['passed']]
    print(f'{len(rows) - len(failed)}/{len(rows)} turns passed')
    return 1 if failed else 0


if __name__ == '__main__':
    sys.exit(main())
