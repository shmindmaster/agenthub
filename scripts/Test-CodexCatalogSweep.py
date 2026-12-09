#!/usr/bin/env python3
"""Run one real Codex turn per model in a model catalog and report which models can use tools.

For each catalog slug this runs `codex exec --json` in an empty temp directory with a prompt that asks
for two tool uses: write a file holding an unguessable token (apply_patch when the model has it, any
file-writing method otherwise), then run a shell command that copies it. A model passes when the copy
exists, holds the token, and at least one shell command finished with exit code 0. The token is made
per run, so a model cannot pass by echoing the prompt.

    python -I scripts/Test-CodexCatalogSweep.py                        # every listed model of ~/.codex/models.json
    python -I scripts/Test-CodexCatalogSweep.py --only llm- gpt-6      # slugs starting with any prefix
    python -I scripts/Test-CodexCatalogSweep.py --skip cf- --workers 4 --json-out sweep.json
    python -I scripts/Test-CodexCatalogSweep.py --selftest             # offline check of the verifier

Models the private overlay marks `serving.deferred` (own-GPU Spot workers, where every call resets an idle guard
and keeps paid hardware running) are skipped unless --include-deferred is given, even when --only names them.
It spends real model calls (one short agent turn per model), so it never runs from the test suite
except with --selftest. Exit code 0 when every tested model passes, 1 otherwise, 2 on usage errors.
Nothing here names a provider, account or key: the catalog and the user's Codex config decide the route.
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

PROMPT = (
    'Create a file named note.txt in the current directory containing exactly this one line: {token} '
    '(use the apply_patch tool if you have one, otherwise any way of writing a file). '
    'Then use the shell to copy note.txt to done.txt. Then reply with the single word DONE.'
)


def judge(directory, token, events):
    """Return (passed, detail, apply_patch_used) from the finished run's files and JSON events."""
    done = os.path.join(directory, 'done.txt')
    shell_ok = any(e.get('item', {}).get('type') == 'command_execution' and e.get('type') == 'item.completed'
                   and e['item'].get('exit_code') == 0 for e in events)
    patched = any(e.get('item', {}).get('type') == 'file_change' for e in events)
    if not os.path.isfile(done):
        return False, 'done.txt missing', patched
    with open(done, encoding='utf-8-sig', errors='replace') as handle:
        text = handle.read().strip()
    if text != token:
        return False, 'done.txt holds the wrong content', patched
    if not shell_ok:
        return False, 'no shell command finished with exit 0', patched
    return True, 'ok', patched


def parse_events(stdout):
    events = []
    for line in stdout.splitlines():
        if line.startswith('{'):
            try:
                events.append(json.loads(line))
            except ValueError:
                pass
    return events


def failure_reason(events, stdout):
    for event in events:
        item = event.get('item', {})
        if item.get('type') == 'error' and 'skills context budget' not in item.get('message', ''):
            return item['message'][:160]
        if event.get('type') in ('error', 'turn.failed'):
            return str(event.get('message') or event.get('error'))[:160]
    for line in stdout.splitlines():
        if ' ERROR ' in line and 'failed to load skill' not in line:
            return line.split(' ERROR ', 1)[1][:160]
    return ''


def run_one(codex, slug, timeout, extra):
    directory = tempfile.mkdtemp(prefix='sweep_')
    token = 'T' + uuid.uuid4().hex[:12]
    command = [codex, 'exec', '--json', '--ephemeral', '--skip-git-repo-check', '-s', 'workspace-write',
               '-C', directory, '-m', slug, *extra, PROMPT.format(token=token)]
    started = time.time()
    try:
        done = subprocess.run(command, capture_output=True, text=True, encoding='utf-8', errors='replace',
                              timeout=timeout, stdin=subprocess.DEVNULL)
        events = parse_events(done.stdout)
        passed, detail, patched = judge(directory, token, events)
        usage = next((e.get('usage') for e in events if e.get('type') == 'turn.completed'), None) or {}
        if not passed:
            detail = failure_reason(events, done.stdout + done.stderr) or detail
        row = {'slug': slug, 'passed': passed, 'detail': detail, 'apply_patch': patched,
               'input_tokens': usage.get('input_tokens'), 'seconds': round(time.time() - started)}
    except subprocess.TimeoutExpired:
        row = {'slug': slug, 'passed': False, 'detail': f'timed out after {timeout}s', 'apply_patch': False,
               'input_tokens': None, 'seconds': timeout}
    shutil.rmtree(directory, ignore_errors=True)
    return row


class OverlayUnreadable(Exception):
    pass


def deferred_slugs():
    """Ids the overlay's inference-providers.json marks serving.deferred; empty only when there is no overlay.

    An overlay that exists but whose catalog is missing or cannot be read raises OverlayUnreadable,
    so a broken overlay never turns into "nothing is deferred" and wakes a paid GPU."""
    try:
        sys.path.append(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'lib'))
        from agenthub_overlay import overlay_root
    except ImportError as error:
        raise OverlayUnreadable(f'scripts/lib/agenthub_overlay.py cannot be imported ({error.__class__.__name__})')
    from pathlib import Path
    try:
        root = overlay_root(Path(__file__).resolve().parent.parent)
    except RuntimeError as error:
        raise OverlayUnreadable(str(error))
    if root is None:
        return set()
    path = root / 'privacy' / 'inference-providers.json'
    if not path.is_file():
        raise OverlayUnreadable('the overlay has no privacy/inference-providers.json')
    try:
        with open(path, encoding='utf-8') as handle:
            data = json.load(handle)
        return {m['id'] for m in data.get('models', []) if isinstance(m, dict) and (m.get('serving') or {}).get('deferred')}
    except (OSError, ValueError, AttributeError, KeyError, TypeError) as error:
        raise OverlayUnreadable(f'{path.name}: {error.__class__.__name__}')


def select_slugs(models, only, skip, include_hidden, deferred):
    """Pick the catalog slugs to test; deferred ones are always dropped (the caller opts in by passing none)."""
    slugs = [m['slug'] for m in models if include_hidden or m.get('visibility') == 'list']
    if only:
        slugs = [s for s in slugs if s.startswith(tuple(only))]
    if skip:
        slugs = [s for s in slugs if not s.startswith(tuple(skip))]
    return [s for s in slugs if s not in deferred]


def selftest():
    failures = []
    catalog = [{'slug': 'a-1', 'visibility': 'list'}, {'slug': 'gpu-1', 'visibility': 'list'}, {'slug': 'h-1', 'visibility': 'hide'}]
    if select_slugs(catalog, [], [], False, {'gpu-1'}) != ['a-1']:
        failures.append('a deferred model must be dropped')
    if select_slugs(catalog, ['gpu-'], [], True, {'gpu-1'}) != []:
        failures.append('naming a deferred model with --only must not wake it')
    if select_slugs(catalog, [], [], True, set()) != ['a-1', 'gpu-1', 'h-1']:
        failures.append('with no deferred set and --include-hidden every slug is selected')
    saved = os.environ.get('AGENTHUB_OVERLAY')
    try:
        os.environ['AGENTHUB_OVERLAY'] = os.path.join(tempfile.gettempdir(), 'no-such-overlay-' + uuid.uuid4().hex)
        try:
            deferred_slugs()
            failures.append('an overlay path that does not exist must stop the sweep, not skip nothing')
        except OverlayUnreadable:
            pass
        with tempfile.TemporaryDirectory() as broken:
            os.makedirs(os.path.join(broken, 'privacy'))
            with open(os.path.join(broken, 'privacy', 'inference-providers.json'), 'w', encoding='utf-8') as handle:
                handle.write('{"models": [')
            os.environ['AGENTHUB_OVERLAY'] = broken
            try:
                deferred_slugs()
                failures.append('an overlay catalog that does not parse must stop the sweep')
            except OverlayUnreadable:
                pass
        with tempfile.TemporaryDirectory() as bare:
            os.environ['AGENTHUB_OVERLAY'] = bare
            try:
                deferred_slugs()
                failures.append('an overlay without a catalog must stop the sweep')
            except OverlayUnreadable:
                pass
        os.environ['AGENTHUB_OVERLAY'] = 'off'
        if deferred_slugs() != set():
            failures.append('with the overlay turned off nothing is deferred')
    finally:
        if saved is None:
            os.environ.pop('AGENTHUB_OVERLAY', None)
        else:
            os.environ['AGENTHUB_OVERLAY'] = saved
    with tempfile.TemporaryDirectory() as directory:
        shell = [{'type': 'item.completed', 'item': {'type': 'command_execution', 'exit_code': 0}}]
        with open(os.path.join(directory, 'done.txt'), 'w', encoding='utf-8') as handle:
            handle.write('Tabc\r\n')
        if judge(directory, 'Tabc', shell)[0] is not True:
            failures.append('matching copy plus a finished shell command must pass')
        if judge(directory, 'Tabc', [])[0] is not False:
            failures.append('no shell command must fail')
        if judge(directory, 'Tother', shell)[0] is not False:
            failures.append('wrong content must fail')
        os.remove(os.path.join(directory, 'done.txt'))
        if judge(directory, 'Tabc', shell)[1] != 'done.txt missing':
            failures.append('a missing copy must be reported')
    if parse_events('noise\n{"type":"turn.completed"}\n{bad')[0].get('type') != 'turn.completed':
        failures.append('parse_events must skip non-JSON lines')
    if failure_reason([{'type': 'item.completed', 'item': {'type': 'error', 'message': 'Exceeded skills context budget'}}], '') != '':
        failures.append('the skills budget notice is not a failure')
    print('selftest: ' + ('FAILED ' + '; '.join(failures) if failures else 'ok'))
    return 1 if failures else 0


def main():
    parser = argparse.ArgumentParser(description=__doc__.split('\n', 1)[0])
    parser.add_argument('--catalog', default=os.path.join(os.path.expanduser('~'), '.codex', 'models.json'))
    parser.add_argument('--codex', default=shutil.which('codex'), help='codex executable (default: first on PATH)')
    parser.add_argument('--only', nargs='*', default=[], help='keep slugs starting with any of these prefixes')
    parser.add_argument('--skip', nargs='*', default=[], help='drop slugs starting with any of these prefixes')
    parser.add_argument('--include-hidden', action='store_true', help="also test visibility != 'list'")
    parser.add_argument('--include-deferred', action='store_true', help='also call models the overlay marks deferred (each call keeps a paid GPU running)')
    parser.add_argument('--workers', type=int, default=4)
    parser.add_argument('--timeout', type=int, default=300, help='seconds per model')
    parser.add_argument('--json-out', help='write the per-model results here')
    parser.add_argument('--selftest', action='store_true')
    parser.add_argument('--codex-arg', action='append', default=[], help='extra argument for every codex exec (repeatable)')
    args = parser.parse_args()
    if args.selftest:
        return selftest()
    if not args.codex:
        print('error: codex not found; pass --codex', file=sys.stderr)
        return 2
    try:
        with open(args.catalog, encoding='utf-8') as handle:
            models = json.load(handle)['models']
    except (OSError, ValueError, KeyError) as error:
        print(f'error: cannot read the catalog {args.catalog}: {error}', file=sys.stderr)
        return 2
    try:
        parked = set() if args.include_deferred else deferred_slugs()
    except OverlayUnreadable as error:
        print(f'error: the overlay cannot be read ({error}), so deferred own-GPU models cannot be skipped; '
              'fix it, or pass --include-deferred to test them anyway', file=sys.stderr)
        return 2
    slugs = select_slugs(models, args.only, args.skip, args.include_hidden, parked)
    skipped = sorted(s for s in parked if any(m['slug'] == s for m in models))
    if skipped:
        print(f"skipped deferred own-GPU models (pass --include-deferred to wake them): {', '.join(skipped)}", flush=True)
    if not slugs:
        print('error: no models selected', file=sys.stderr)
        return 2
    results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = [pool.submit(run_one, args.codex, slug, args.timeout, args.codex_arg) for slug in slugs]
        for future in concurrent.futures.as_completed(futures):
            row = future.result()
            results.append(row)
            print(f"{'PASS' if row['passed'] else 'FAIL'} {row['slug']:42} {row['seconds']:>4}s in={row['input_tokens']} "
                  f"patch={'y' if row['apply_patch'] else 'n'} {'' if row['passed'] else row['detail']}", flush=True)
    results.sort(key=lambda r: slugs.index(r['slug']))
    passed = sum(1 for r in results if r['passed'])
    print(f'sweep: {passed}/{len(results)} passed, {len(results) - passed} failed')
    if args.json_out:
        with open(args.json_out, 'w', encoding='utf-8') as handle:
            json.dump(results, handle, indent=2)
    return 0 if passed == len(results) else 1


if __name__ == '__main__':
    sys.exit(main())
