"""Offline synthetic fixtures only. Never contact a provider or the real ledger."""
import contextlib
import io
import json
import os
import pathlib
import tempfile
import time
import unittest
from unittest import mock

import content_control
import governed_deepgram as adapter
from test_governed_deepgram import audio

# The content ledger refuses linked directories by design; resolve the temp root once.
tempfile.tempdir = os.path.realpath(tempfile.gettempdir())

TEXTS = ("First stuck scene.", "Second stuck scene.", "Third stuck scene.")


def sender(receipt):
    def send(request, credential, received):
        headers = {"dg-request-id": receipt, "content-type": "audio/wav"}
        received(headers)
        return headers, audio()
    return send


def plan(text):
    return adapter.quote(text, workspace="synthetic-test", revision="test-1",
                         dictionary_revision="literal-1", expressivity=0)


class AbandonUnknownTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.runtime = adapter.runtime_module()
        self.ledger = self.runtime.Ledger(pathlib.Path(self.tmp.name) / "isolated-test-ledger")
        self.ledger.namespace("fake", "synthetic-test")
        self.ledger.configure(adapter.BUCKET, 3_000_000)
        self.namespace = self.ledger.namespace("fake", "synthetic-test")

    def kill_midflight(self, text):
        planned = plan(text)

        def killed(request, credential, received):
            raise TimeoutError("killed mid-flight")
        with self.assertRaisesRegex(RuntimeError, "unresolved"):
            adapter._generate(self.ledger, planned, "synthetic-test", "fake", killed)
        return planned

    def age(self, seconds):
        """Move every lease into the past so rows look `seconds` old."""
        with self.ledger.connect(True) as con:
            con.execute("UPDATE requests SET lease=?", (time.time() - seconds,))

    def stuck(self, count=3, age=3600):
        plans = [self.kill_midflight(text) for text in TEXTS[:count]]
        self.age(age)
        return plans, [(self.namespace, p["cache_key"]) for p in plans]

    def committed(self):
        return self.ledger.status()["budgets"][0]["committed"]

    def abandon(self, pairs, plans, **changes):
        args = dict(ack_total=sum(p["maximum_usd_micros"] for p in plans), reason="owner abandoned stuck rows")
        args.update(changes)
        return self.ledger.abandon_unknown(pairs, **args)

    def test_wrong_state_refused(self):
        planned = plan(TEXTS[0])
        adapter._generate(self.ledger, planned, "synthetic-test", "fake",
                          sender("ok-1"))
        pair = [(self.namespace, planned["cache_key"])]
        self.age(3600)
        with self.assertRaisesRegex(RuntimeError, "state unknown"):
            self.abandon(pair, [planned])
        claim = self.ledger.claim(self.namespace, plan(TEXTS[1])["cache_key"], adapter.BUCKET, 100)
        self.age(3600)
        with self.assertRaisesRegex(RuntimeError, "state unknown"):
            self.ledger.abandon_unknown([(self.namespace, claim["key"])], 100, "prepared row")
        with self.assertRaisesRegex(RuntimeError, "state unknown"):
            self.ledger.abandon_unknown([(self.namespace, "f" * 64)], 0, "missing row")

    def test_too_young_refused_and_floor_enforced(self):
        plans, pairs = self.stuck(1, age=60)
        before = self.committed()
        with self.assertRaisesRegex(RuntimeError, "younger"):
            self.abandon(pairs, plans)
        with self.assertRaisesRegex(ValueError, "Minimum age"):
            self.abandon(pairs, plans, min_age_seconds=0)
        self.assertEqual(self.ledger.lookup(*pairs[0])["state"], "unknown")
        self.assertEqual(self.committed(), before)

    def test_ack_mismatch_refused_and_nothing_changes(self):
        plans, pairs = self.stuck()
        total = sum(p["maximum_usd_micros"] for p in plans)
        for wrong in (total - 1, total + 1, 0, plans[0]["maximum_usd_micros"]):
            with self.assertRaisesRegex(RuntimeError, "does not match"):
                self.abandon(pairs, plans, ack_total=wrong)
        self.assertEqual({self.ledger.lookup(*pair)["state"] for pair in pairs}, {"unknown"})

    def test_ids_must_be_explicit(self):
        plans, pairs = self.stuck(1)
        for bad in ([], [("*", "*")], [(self.namespace, "all")], [pairs[0], pairs[0]], [(self.namespace,)]):
            with self.assertRaises((ValueError, RuntimeError)):
                self.abandon(bad, plans)
        with self.assertRaises(ValueError):
            self.abandon(pairs, plans, reason=" ")

    def test_all_or_nothing_when_one_row_is_ineligible(self):
        plans, pairs = self.stuck(2)
        with self.ledger.connect(True) as con:
            con.execute("UPDATE requests SET lease=? WHERE key=?", (time.time() + 600, plans[1]["cache_key"]))
        with self.assertRaisesRegex(RuntimeError, "younger"):
            self.abandon(pairs, plans)
        self.assertEqual({self.ledger.lookup(*pair)["state"] for pair in pairs}, {"unknown"})

    def test_dry_run_prints_plan_and_changes_nothing(self):
        plans, pairs = self.stuck()
        result = self.abandon(pairs, plans, dry_run=True)
        self.assertTrue(result["dry_run"])
        self.assertEqual(len(result["abandoned"]), 3)
        self.assertEqual({self.ledger.lookup(*pair)["state"] for pair in pairs}, {"unknown"})
        # A dry run still enforces the acknowledgement.
        with self.assertRaisesRegex(RuntimeError, "does not match"):
            self.abandon(pairs, plans, dry_run=True, ack_total=1)

    def test_happy_path_moves_to_terminal_state_with_record_and_keeps_rows(self):
        plans, pairs = self.stuck()
        total = sum(p["maximum_usd_micros"] for p in plans)
        result = self.abandon(pairs, plans, now=time.time())
        self.assertEqual((result["dry_run"], result["total_reserved"]), (False, total))
        with self.ledger.connect() as con:
            rows = [dict(r) for r in con.execute("SELECT * FROM requests WHERE state='abandoned'")]
        self.assertEqual(len(rows), 3)
        for row in rows:
            record = json.loads(row["acceptance"])
            self.assertEqual(record["reason"], "owner abandoned stuck rows")
            self.assertIn("T", record["abandoned_at"])
            self.assertTrue(row["key"].startswith("abandoned-" + record["original_key"]))
            self.assertIn(record["original_key"], [p["cache_key"] for p in plans])
        # The original ids are gone from the unknown set, and the terminal state cannot be accepted or read.
        self.assertEqual(self.ledger.list_unknown(), [])
        with self.assertRaises(RuntimeError):
            self.ledger.accept(rows[0]["namespace"], rows[0]["key"], {})
        with self.assertRaisesRegex(RuntimeError, "state unknown"):
            self.abandon(pairs, plans)

    def test_repurchase_allowed_after_abandon_and_unabandoned_rows_stay_fenced(self):
        plans, pairs = self.stuck(2)
        self.abandon(pairs[:1], plans[:1])
        sent = []

        def fresh(request, credential, received):
            sent.append(request["text"])
            return sender("fresh-1")(request, credential, received)
        raw, info = adapter._generate(self.ledger, plans[0], "synthetic-test", "fake", fresh)
        self.assertEqual(sent, [TEXTS[0]])
        self.assertFalse(info["reused"])
        self.assertTrue(raw)
        with self.assertRaisesRegex(RuntimeError, "no repeat purchase"):
            adapter._generate(self.ledger, plans[1], "synthetic-test", "fake",
                              lambda *a: self.fail("unabandoned unknown repurchased"))

    def test_totals_still_include_abandoned_amount(self):
        plans, pairs = self.stuck()
        total = sum(p["maximum_usd_micros"] for p in plans)
        self.assertEqual(self.committed(), total)
        self.abandon(pairs, plans)
        self.assertEqual(self.committed(), total)
        status = self.ledger.status()
        self.assertEqual(status["request_states"], {"abandoned": 3})
        # A repurchase adds a new reservation on top of the retained write-off.
        adapter._generate(self.ledger, plans[0], "synthetic-test", "fake",
                          sender("fresh-2"))
        self.assertEqual(self.committed(), total + plans[0]["maximum_usd_micros"])
        # The ceiling can never be configured below the retained amount.
        with self.assertRaisesRegex(RuntimeError, "cannot be lower"):
            self.ledger.configure(adapter.BUCKET, total - 1)

    def test_response_evidence_is_kept_out_of_the_way(self):
        plans, pairs = self.stuck(1)
        old = self.ledger.root / "response-evidence" / self.namespace / plans[0]["cache_key"]
        self.assertTrue((old / "diagnostic.json").is_file())
        self.abandon(pairs, plans)
        self.assertFalse(old.exists())
        moved = list(old.parent.glob("abandoned-*"))
        self.assertEqual(len(moved), 1)

    def test_failed_evidence_move_keeps_every_row_fenced(self):
        plans, pairs = self.stuck(2)
        old = self.ledger.root / "response-evidence" / self.namespace / plans[1]["cache_key"]
        before = (old / "diagnostic.json").read_bytes()
        real_rename = os.rename
        def fail_second(source, target):
            if pathlib.Path(source) == old:
                raise OSError("simulated rename failure")
            return real_rename(source, target)
        with mock.patch.object(self.runtime.os, "rename", side_effect=fail_second):
            with self.assertRaisesRegex(OSError, "simulated rename failure"):
                self.abandon(pairs, plans)
        self.assertEqual({self.ledger.lookup(*pair)["state"] for pair in pairs}, {"unknown"})
        self.assertEqual((old / "diagnostic.json").read_bytes(), before)
        # Evidence moved before a rollback stays safe, even through a retry.
        self.assertEqual(len(list(old.parent.glob("abandoned-*"))), 1)
        with self.assertRaisesRegex(RuntimeError, "no repeat purchase"):
            adapter._generate(self.ledger, plans[1], "synthetic-test", "fake",
                              lambda *a: self.fail("unknown repurchased"))
        self.abandon(pairs, plans)
        self.assertEqual(len(list(old.parent.glob("abandoned-*"))), 2)

    def run_cli(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = content_control.main(list(args))
        return code, out.getvalue()

    def test_cli_list_dry_run_and_apply(self):
        plans, pairs = self.stuck()
        total = sum(p["maximum_usd_micros"] for p in plans)
        root = str(self.ledger.root)
        code, out = self.run_cli("list-unknown", "--root", root)
        self.assertEqual(code, 0)
        self.assertEqual(len(json.loads(out)["unknown"]), 3)
        base = ["abandon-unknown", "--root", root, "--reason", "owner abandoned stuck rows"]
        for pair in pairs:
            base += ["--request", ":".join(pair)]
        code, out = self.run_cli(*base, "--acknowledge-reserved-usd-micros", str(total), "--dry-run")
        self.assertEqual((code, json.loads(out)["dry_run"]), (0, True))
        self.assertEqual(len(self.ledger.list_unknown()), 3)
        self.assertEqual(self.run_cli(*base, "--acknowledge-reserved-usd-micros", str(total - 1))[0], 2)
        self.assertEqual(len(self.ledger.list_unknown()), 3)
        code, out = self.run_cli(*base, "--acknowledge-reserved-usd-micros", str(total))
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["status"]["request_states"], {"abandoned": 3})

    def test_cli_refuses_a_missing_root_instead_of_creating_a_ledger(self):
        missing = pathlib.Path(self.tmp.name) / "no-such-ledger"
        code, _ = self.run_cli("list-unknown", "--root", str(missing))
        self.assertEqual(code, 2)
        self.assertFalse(missing.exists())


if __name__ == "__main__":
    unittest.main()
