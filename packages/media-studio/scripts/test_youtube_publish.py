"""youtube_publish.py: offline tests with a fake YouTube service. No network, no google libraries needed."""
import contextlib
import io
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import youtube_publish as yp

REAL_LEDGER = Path(r"D:\Media-Studio\jobs\youtube-upload-20261130\ledger.json")


class FakeHttpError(Exception):
    def __init__(self, status, reason=""):
        self.resp = mock.Mock(status=status)
        self.content = json.dumps({"error": {"errors": [{"reason": reason}]}}).encode()
        super().__init__(f"HttpError {status} {reason}")


class Req:
    def __init__(self, fake, name, fn):
        self.fake, self.name, self.fn = fake, name, fn

    def execute(self):
        self.fake.log.append(self.name)
        q = self.fake.fail.get(self.name)
        if q:
            raise q.pop(0)
        return self.fn()

    def next_chunk(self):
        self.fake.log.append(self.name + ".chunk")
        q = self.fake.fail.get(self.name + ".chunk")
        if q:
            raise q.pop(0)
        return None, self.fn()


class Res:
    def __init__(self, fake, prefix):
        self.fake, self.prefix = fake, prefix

    def __getattr__(self, method):
        def make(**kw):
            return Req(self.fake, f"{self.prefix}.{method}", lambda: self.fake.handle(self.prefix, method, kw))
        return make


class FakeYT:
    def __init__(self):
        self.log, self.fail = [], {}
        self.videos_db, self.pl_db, self.seq, self.captions_for = {}, {}, 0, set()

    def __getattr__(self, name):
        if name in ("videos", "playlistItems", "captions", "channels", "playlists"):
            return lambda: Res(self, name)
        raise AttributeError(name)

    def nid(self, p):
        self.seq += 1
        return f"{p}{self.seq:0>{11 - len(p)}}"[:11]

    def add_video(self, vid, privacy="public", caption=False):
        self.videos_db[vid] = {"id": vid, "snippet": {"title": "t", "description": "d", "categoryId": "22"},
                               "status": {"privacyStatus": privacy, "uploadStatus": "processed", "selfDeclaredMadeForKids": False},
                               "contentDetails": {"duration": "PT1M5S", "caption": "true" if caption else "false"}}

    def handle(self, res, method, kw):
        if (res, method) == ("videos", "insert"):
            vid = self.nid("V")
            self.add_video(vid, kw["body"]["status"]["privacyStatus"])
            if "categoryId" in kw["body"]["snippet"]:
                self.videos_db[vid]["snippet"]["categoryId"] = kw["body"]["snippet"]["categoryId"]
            return {"id": vid}
        if (res, method) == ("videos", "list"):
            ids = kw["id"].split(",")
            return {"items": [self.videos_db[i] for i in ids if i in self.videos_db]}
        if (res, method) == ("videos", "update"):
            v = self.videos_db[kw["body"]["id"]]
            if "status" in kw["body"]:
                v["status"].update(kw["body"]["status"])
            if "snippet" in kw["body"]:
                v["snippet"].update(kw["body"]["snippet"])
            return v
        if (res, method) == ("videos", "delete"):
            self.videos_db.pop(kw["id"], None)
            for pl in self.pl_db.values():
                pl[:] = [x for x in pl if x["videoId"] != kw["id"]]
            return {}
        if (res, method) == ("captions", "insert"):
            self.captions_for.add(kw["body"]["snippet"]["videoId"])
            self.videos_db[kw["body"]["snippet"]["videoId"]]["contentDetails"]["caption"] = "true"
            return {"id": "cap"}
        if res == "playlistItems":
            return self.playlist_item(method, kw)
        if (res, method) == ("channels", "list"):
            return {"items": [{"id": "UC123", "snippet": {"title": "Chan"},
                               "contentDetails": {"relatedPlaylists": {"uploads": "UPL"}}}]}
        if (res, method) == ("playlists", "list"):
            return {"items": [{"id": p, "snippet": {"title": p}} for p in self.pl_db if p != "UPL"]}
        raise AssertionError((res, method))

    def playlist_item(self, method, kw):
        if method == "list":
            pid = kw["playlistId"]
            items = self.pl_db.get(pid, [])
            if pid == "UPL":
                items = [{"id": f"u{i}", "videoId": v} for i, v in enumerate(self.videos_db)]
            if "videoId" in kw:
                items = [x for x in items if x["videoId"] == kw["videoId"]]
            return {"items": [{"id": x["id"], "snippet": {"position": i, "title": x["videoId"],
                                                          "resourceId": {"videoId": x["videoId"]}}}
                              for i, x in enumerate(items)]}
        if method == "insert":
            sn = kw["body"]["snippet"]
            pl = self.pl_db.setdefault(sn["playlistId"], [])
            it = {"id": self.nid("P"), "videoId": sn["resourceId"]["videoId"]}
            pl.insert(sn["position"] if sn.get("position") is not None else len(pl), it)
            return {"id": it["id"]}
        if method == "update":
            sn, iid = kw["body"]["snippet"], kw["body"]["id"]
            pl = self.pl_db[sn["playlistId"]]
            it = next(x for x in pl if x["id"] == iid)
            pl.remove(it)
            pl.insert(sn["position"], it)
            return {}
        if method == "delete":
            for pl in self.pl_db.values():
                pl[:] = [x for x in pl if x["id"] != kw["id"]]
            return {}
        raise AssertionError(method)


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.fake = FakeYT()
        self.sleeps = []
        self.ctx = yp.Ctx(self.fake, yp.Meter(None, today="2026-11-30"), sleep=self.sleeps.append)
        p = mock.patch.object(yp, "media_file", lambda *a, **k: object())
        p.start()
        self.addCleanup(p.stop)
        yp._SECRETS.clear()

    def tearDown(self):
        self.tmp.cleanup()

    def film(self, name, data=b"video"):
        p = self.dir / name
        p.write_bytes(data)
        return str(p)

    def manifest(self, items):
        p = self.dir / "manifest.json"
        p.write_text(json.dumps(items), encoding="utf-8")
        return str(p)

    def run_cli(self, argv, ctx=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = yp.main(argv + ["--profile-dir", str(self.dir / "prof")], ctx_factory=lambda: ctx or self.ctx)
        return code, out.getvalue(), err.getvalue()

    def item(self, n, **kw):
        base = {"n": n, "file": self.film(f"{n}.mp4", f"v{n}".encode()), "title": f"Film {n}", "description": "d", "privacy": "public"}
        base.update(kw)
        return base


class ManifestTests(Base):
    def test_valid_defaults(self):
        items = yp.load_manifest(self.manifest([self.item(1, replaces="abcdefghijk")]))
        self.assertFalse(items[0]["made_for_kids"])
        self.assertEqual(items[0]["old_action"], "keep")
        self.assertEqual(items[0]["n"], "1")

    def test_rejects_bad_input(self):
        bad = [
            [], [{"n": 1}],
            [self.item(1, privacy="secret")],
            [self.item(1, title="x" * 101)],
            [self.item(1, title="a<b")],
            [self.item(1), self.item(1)],
            [self.item(1, position=-1)],
            [self.item(1, replaces="short")],
            [self.item(1, old_action="delete")],
            [self.item(1, replaces="abcdefghijk", old_action="burn")],
            [self.item(1, file=str(self.dir / "missing.mp4"))],
            [self.item(1, srt=str(self.dir / "missing.srt"))],
        ]
        for m in bad:
            with self.subTest(m=m), self.assertRaises(yp.Usage):
                yp.load_manifest(self.manifest(m))


class QuotaTests(Base):
    def test_estimate_per_bucket(self):
        srt = self.film("a.srt", b"1")
        items = yp.load_manifest(self.manifest([
            self.item(1, srt=srt, playlist="PL1"),
            self.item(2, playlist="PL1", replaces="abcdefghijk", old_action="delete")]))
        est = yp.estimate(items, {})
        self.assertEqual(est["insert"], 2)
        self.assertEqual(est["shared"], (401 + 51) + (51 + 51 + 50))
        self.assertEqual(est["items"][0]["steps"], ["upload", "captions", "playlist"])

    def test_estimate_skips_done_steps(self):
        items = yp.load_manifest(self.manifest([self.item(1, srt=self.film("a.srt"), playlist="PL1")]))
        led = {"1": {"n": "1", "link": "https://youtu.be/AAAAAAAAAAA", "captions": True, "playlist_item_id": "p"}}
        est = yp.estimate(items, led)
        self.assertEqual((est["insert"], est["shared"]), (0, 0))

    def test_refuses_over_quota_unless_force(self):
        srt = self.film("a.srt")
        items = [self.item(i, srt=srt) for i in range(1, 30)]  # 29 * 400 > 10000
        led = self.dir / "l.json"
        code, _, err = self.run_cli(["publish", self.manifest(items), "--ledger", str(led)])
        self.assertEqual(code, 1)
        self.assertIn("exceeds", err)
        self.assertEqual(self.fake.log, [])

    def test_dry_run_makes_no_calls_and_no_ledger(self):
        led = self.dir / "l.json"
        code, out, _ = self.run_cli(["publish", self.manifest([self.item(1)]), "--ledger", str(led), "--dry-run"])
        self.assertEqual(code, 0)
        self.assertIn("Estimated quota", out)
        self.assertEqual(self.fake.log, [])
        self.assertFalse(led.exists())

    def test_meter_persists_and_resets_at_new_pacific_day(self):
        path = self.dir / "q.json"
        m = yp.Meter(path, today="2026-11-30")
        m.add("captions.insert")
        m.add("videos.insert")
        self.assertEqual(yp.Meter(path, today="2026-11-30").remaining(), {"shared": 9600, "insert": 99})
        self.assertEqual(yp.Meter(path, today="2026-12-01").remaining(), {"shared": 10000, "insert": 100})

    def test_quota_exceeded_stops_cleanly_and_reports_left(self):
        self.fake.fail["captions.insert"] = [FakeHttpError(403, "quotaExceeded")]
        srt = self.film("a.srt")
        led = self.dir / "l.json"
        items = [self.item(1, srt=srt), self.item(2)]
        code, out, _ = self.run_cli(["publish", self.manifest(items), "--ledger", str(led), "--json"])
        self.assertEqual(code, 3)
        res = json.loads(out)
        self.assertTrue(res["quota_stopped"])
        self.assertIn("quotaExceeded", res["quota_error"])
        self.assertEqual(res["left"], ["1", "2"])
        entry = json.loads(led.read_text())["1"]
        self.assertTrue(entry["link"].startswith("https://youtu.be/"))
        self.assertFalse(entry["captions"])
        self.assertEqual(self.fake.log.count("videos.insert.chunk"), 1)


class PublishFlowTests(Base):
    def test_category_is_sent_and_validated(self):
        led = self.dir / "c.json"
        m = self.manifest([self.item(1, category=27)])
        self.assertEqual(self.run_cli(["publish", m, "--ledger", str(led)])[0], 0)
        vid = json.loads(led.read_text())["1"]["link"].rsplit("/", 1)[1]
        self.assertEqual(self.fake.videos_db[vid]["snippet"]["categoryId"], "27")
        with self.assertRaises(yp.Usage):
            yp.load_manifest(self.manifest([self.item(2, category="edu")]))

    def test_full_item_flow_and_ledger_fields(self):
        srt = self.film("a.srt")
        led = self.dir / "l.json"
        led.write_text(json.dumps({"playlists": {"x": "y"}}))
        self.fake.add_video("OLDOLDOLD01", "unlisted")
        self.fake.pl_db["PL1"] = [{"id": "pold", "videoId": "OLDOLDOLD01"}]
        m = self.manifest([self.item(1, srt=srt, playlist="PL1", replaces="OLDOLDOLD01", old_action="unlist")])
        code, _, _ = self.run_cli(["publish", m, "--ledger", str(led)])
        self.assertEqual(code, 0)
        d = json.loads(led.read_text())
        self.assertEqual(d["playlists"], {"x": "y"})
        e = d["1"]
        vid = e["link"].rsplit("/", 1)[1]
        self.assertEqual((e["captions"], e["visibility"], e["old_visibility"]), (True, "Public", "Unlisted"))
        self.assertEqual(e["old_link"], "https://youtu.be/OLDOLDOLD01")
        self.assertEqual(e["title"], "Film 1")
        self.assertEqual([x["videoId"] for x in self.fake.pl_db["PL1"]], [vid])
        self.assertEqual(self.fake.videos_db["OLDOLDOLD01"]["status"]["privacyStatus"], "unlisted")
        self.assertIn(vid, self.fake.captions_for)

    def test_old_action_delete_and_keep(self):
        for action, vis in (("delete", "Deleted"), ("keep", "Public")):
            with self.subTest(action=action):
                fake = FakeYT()
                fake.add_video("OLDOLDOLD02", "public")
                ctx = yp.Ctx(fake, yp.Meter(None, today="2026-11-30"), sleep=lambda s: None)
                led = self.dir / f"{action}.json"
                m = self.manifest([self.item(1, replaces="OLDOLDOLD02", old_action=action)])
                self.assertEqual(self.run_cli(["publish", m, "--ledger", str(led)], ctx)[0], 0)
                self.assertEqual(json.loads(led.read_text())["1"]["old_visibility"], vis)
                self.assertEqual("OLDOLDOLD02" in fake.videos_db, action == "keep")

    def test_rerun_never_uploads_twice(self):
        led = self.dir / "l.json"
        m = self.manifest([self.item(1), self.item(2)])
        self.run_cli(["publish", m, "--ledger", str(led)])
        n_before = self.fake.log.count("videos.insert.chunk")
        code, _, _ = self.run_cli(["publish", m, "--ledger", str(led)])
        self.assertEqual((code, n_before, self.fake.log.count("videos.insert.chunk")), (0, 2, 2))

    def test_resume_after_crash_between_steps(self):
        led = self.dir / "l.json"
        srt = self.film("a.srt")
        m = self.manifest([self.item(1, srt=srt, playlist="PL1")])
        self.fake.fail["captions.insert"] = [RuntimeError("boom")]
        code, _, _ = self.run_cli(["publish", m, "--ledger", str(led)])
        self.assertEqual(code, 1)
        self.assertEqual(self.fake.log.count("videos.insert.chunk"), 1)
        code, _, _ = self.run_cli(["publish", m, "--ledger", str(led)])
        self.assertEqual(code, 0)
        self.assertEqual(self.fake.log.count("videos.insert.chunk"), 1)
        e = json.loads(led.read_text())["1"]
        self.assertTrue(e["captions"] and e["playlist_item_id"])
        self.assertEqual(len(self.fake.pl_db["PL1"]), 1)

    def test_changed_file_is_refused_not_reuploaded(self):
        led = self.dir / "l.json"
        it = self.item(1)
        self.run_cli(["publish", self.manifest([it]), "--ledger", str(led)])
        Path(it["file"]).write_bytes(b"different")
        code, _, err = self.run_cli(["publish", self.manifest([it]), "--ledger", str(led)])
        self.assertEqual(code, 1)
        self.assertIn("changed", err)
        self.assertEqual(self.fake.log.count("videos.insert.chunk"), 1)

    def test_same_file_under_other_key_refused(self):
        led = self.dir / "l.json"
        it = self.item(1)
        self.run_cli(["publish", self.manifest([it]), "--ledger", str(led)])
        dup = dict(it, n=2)
        code, _, err = self.run_cli(["publish", self.manifest([dup]), "--ledger", str(led)])
        self.assertEqual(code, 1)
        self.assertIn("already uploaded", err)

    def test_position_by_n_among_known_items(self):
        led = self.dir / "l.json"
        self.run_cli(["publish", self.manifest([self.item(1, playlist="PL"), self.item(3, playlist="PL")]), "--ledger", str(led)])
        self.run_cli(["publish", self.manifest([self.item(2, playlist="PL")]), "--ledger", str(led)])
        ids = {k: yp.video_id_from_link(v["link"]) for k, v in json.loads(led.read_text()).items()}
        self.assertEqual([x["videoId"] for x in self.fake.pl_db["PL"]], [ids["1"], ids["2"], ids["3"]])

    def test_legacy_ledger_entry_without_sha_is_not_reuploaded(self):
        led = self.dir / "l.json"
        led.write_text(json.dumps({"1": {"n": "1", "link": "https://youtu.be/LEGACYLEGAC", "captions": True, "visibility": "Public"}}))
        code, _, _ = self.run_cli(["publish", self.manifest([self.item(1, srt=self.film("a.srt"))]), "--ledger", str(led)])
        self.assertEqual(code, 0)
        self.assertEqual(self.fake.log, [])

    def test_resumable_upload_retries_5xx_with_backoff(self):
        self.fake.fail["videos.insert.chunk"] = [FakeHttpError(503), ConnectionResetError(), FakeHttpError(500)]
        led = self.dir / "l.json"
        code, _, _ = self.run_cli(["publish", self.manifest([self.item(1)]), "--ledger", str(led)])
        self.assertEqual(code, 0)
        self.assertEqual(self.sleeps, [2, 4, 8])

    def test_upload_gives_up_after_max_retries(self):
        self.fake.fail["videos.insert.chunk"] = [FakeHttpError(503) for _ in range(20)]
        led = self.dir / "l.json"
        code, _, err = self.run_cli(["publish", self.manifest([self.item(1)]), "--ledger", str(led)])
        self.assertEqual(code, 1)
        self.assertIn("retries", err)
        self.assertFalse(led.exists())

    def test_non_transient_error_does_not_retry(self):
        self.fake.fail["videos.insert.chunk"] = [FakeHttpError(400, "invalidTitle")]
        code, _, _ = self.run_cli(["publish", self.manifest([self.item(1)]), "--ledger", str(self.dir / "l.json")])
        self.assertEqual((code, self.sleeps), (1, []))


class RetryAndIdTests(Base):
    def test_transient_error_on_an_insert_is_not_resent(self):
        self.fake.fail["playlists.insert"] = [FakeHttpError(503)]
        with self.assertRaises(FakeHttpError):
            self.ctx.call("playlists.insert", Req(self.fake, "playlists.insert", lambda: {"id": "p1"}))
        self.assertEqual((self.fake.log.count("playlists.insert"), self.sleeps), (1, []))
    def test_transient_error_on_an_update_is_retried(self):
        self.fake.fail["videos.update"] = [FakeHttpError(503)]
        self.ctx.call("videos.update", Req(self.fake, "videos.update", lambda: {"id": "v1"}))
        self.assertEqual((self.fake.log.count("videos.update"), self.sleeps), (2, [2]))
    def test_video_ids_starting_with_a_dash_parse_in_place(self):
        parser = yp.build_parser()
        argv, ids = yp.protect_dash_ids(["thumbnail", "-abcDEF1234", "poster.jpg"], parser)
        args = yp.restore_dash_ids(parser.parse_args(argv), ids)
        self.assertEqual((args.video_id, args.image), ("-abcDEF1234", "poster.jpg"))
        argv, ids = yp.protect_dash_ids(["delete", "-xyz_-98765"], parser)
        self.assertEqual(yp.restore_dash_ids(parser.parse_args(argv), ids).video_id, "-xyz_-98765")
class ReorderTests(Base):
    def apply(self, current, moves):
        work = list(current)
        for k, pos in moves:
            work.remove(k)
            work.insert(pos, k)
        return work

    def test_plan_moves_is_correct_and_minimal(self):
        import itertools
        import random
        base = list("abcde")
        for perm in itertools.permutations(base):
            moves = yp.plan_moves(base, list(perm))
            self.assertEqual(self.apply(base, moves), list(perm))
            lis = len(yp.lis_indices([list(perm).index(k) for k in base]))
            self.assertEqual(len(moves), len(base) - lis)
        rnd = random.Random(7)
        big = list(range(30))
        tgt = big[:]
        rnd.shuffle(tgt)
        self.assertEqual(self.apply(big, yp.plan_moves(big, tgt)), tgt)

    def test_identity_needs_no_moves_and_one_move_cases(self):
        self.assertEqual(yp.plan_moves(list("abc"), list("abc")), [])
        self.assertEqual(len(yp.plan_moves(list("abcd"), list("bcda"))), 1)
        self.assertEqual(len(yp.plan_moves(list("abcd"), list("dabc"))), 1)

    def test_cli_reorders_playlist_with_ledger_keys(self):
        ids = []
        for i in range(4):
            vid = f"VID{i:0>8}"
            self.fake.add_video(vid)
            ids.append(vid)
        self.fake.pl_db["PL"] = [{"id": f"i{i}", "videoId": v} for i, v in enumerate(ids)]
        led = self.dir / "l.json"
        led.write_text(json.dumps({str(i): {"n": str(i), "link": f"https://youtu.be/{v}"} for i, v in enumerate(ids)}))
        code, _, _ = self.run_cli(["playlist-order", "PL", "3", "2", "1", "0", "--ledger", str(led)])
        self.assertEqual(code, 0)
        self.assertEqual([x["videoId"] for x in self.fake.pl_db["PL"]], ids[::-1])
        self.assertEqual(self.fake.log.count("playlistItems.update"), 3)


class UpdateDeleteVerifyTests(Base):
    def test_delete_requires_yes(self):
        self.fake.add_video("DELDELDEL01")
        code, _, err = self.run_cli(["delete", "DELDELDEL01"])
        self.assertEqual(code, 2)
        self.assertIn("DELDELDEL01", self.fake.videos_db)
        self.assertEqual(self.run_cli(["delete", "DELDELDEL01", "--yes"])[0], 0)
        self.assertNotIn("DELDELDEL01", self.fake.videos_db)

    def test_update_meta_preserves_other_fields(self):
        self.fake.add_video("UPDUPDUPD01", "private")
        code, _, _ = self.run_cli(["update-meta", "UPDUPDUPD01", "--title", "New", "--privacy", "unlisted"])
        v = self.fake.videos_db["UPDUPDUPD01"]
        self.assertEqual((code, v["snippet"]["title"], v["snippet"]["description"], v["status"]["privacyStatus"]),
                         (0, "New", "d", "unlisted"))
        self.assertEqual(self.run_cli(["update-meta", "UPDUPDUPD01"])[0], 2)

    def test_verify_pass_and_fail(self):
        self.fake.add_video("AAAAAAAAAA1", "public", caption=True)
        self.fake.add_video("BBBBBBBBBB2", "unlisted", caption=False)
        self.fake.pl_db["PL"] = [{"id": "p1", "videoId": "AAAAAAAAAA1"}, {"id": "p2", "videoId": "BBBBBBBBBB2"}]
        led = self.dir / "l.json"
        led.write_text(json.dumps({
            "playlists": {"a": "b"},
            "1": {"n": "1", "link": "https://youtu.be/AAAAAAAAAA1", "visibility": "Public", "captions": True},
            "2": {"n": "2", "link": "https://youtu.be/BBBBBBBBBB2", "visibility": "Unlisted", "captions": False}}))
        order = self.dir / "order.json"
        order.write_text(json.dumps(["1", "2"]))
        args = ["verify", "--ledger", str(led), "--playlist", f"PL={order}"]
        self.assertEqual(self.run_cli(args)[0], 0)
        order.write_text(json.dumps(["2", "1"]))
        self.assertEqual(self.run_cli(args)[0], 1)
        order.write_text(json.dumps(["1", "2"]))
        self.fake.videos_db["AAAAAAAAAA1"]["status"]["privacyStatus"] = "private"
        code, out, _ = self.run_cli(args + ["--json"])
        self.assertEqual(code, 1)
        self.assertIn("privacy private", out)
        del self.fake.videos_db["BBBBBBBBBB2"]
        self.assertIn("missing", self.run_cli(args + ["--json"])[1])

    def test_whoami_and_inventory(self):
        self.fake.add_video("AAAAAAAAAA1", caption=True)
        self.fake.pl_db["PL"] = [{"id": "p1", "videoId": "AAAAAAAAAA1"}]
        code, out, _ = self.run_cli(["whoami"])
        self.assertEqual((code, out.split()[0]), (0, "UC123"))
        outfile = self.dir / "inv.json"
        self.assertEqual(self.run_cli(["inventory", "--out", str(outfile)])[0], 0)
        inv = json.loads(outfile.read_text())
        self.assertEqual(inv["videos"][0]["duration_seconds"], 65)
        self.assertTrue(inv["videos"][0]["has_captions"])
        self.assertEqual(inv["playlists"][0]["items"][0]["videoId"], "AAAAAAAAAA1")


class SecretTests(Base):
    def test_registered_and_pattern_secrets_are_redacted(self):
        yp.register_secrets_from({"token": "tok-abcdef123456", "refresh_token": "1//refreshSECRET0123456789", "client_secret": "GOCSPX-abcDEF123"})
        text = ("Bearer ya29.a0AfH6SMBxxxx failed token tok-abcdef123456 refresh 1//refreshSECRET0123456789 "
                "https://x/y?key=AIzaSyABC&z=1 \"client_secret\": \"GOCSPX-abcDEF123\"")
        out = yp.redact(text)
        for leak in ("tok-abcdef123456", "refreshSECRET", "ya29.a0", "AIzaSyABC", "GOCSPX-abcDEF123"):
            self.assertNotIn(leak, out)

    def test_error_output_never_leaks_token(self):
        yp.register_secret("SUPER-SECRET-TOKEN-VALUE")
        self.fake.fail["videos.insert.chunk"] = [RuntimeError("Authorization: Bearer SUPER-SECRET-TOKEN-VALUE rejected")]
        code, out, err = self.run_cli(["publish", self.manifest([self.item(1)]), "--ledger", str(self.dir / "l.json"), "--json"])
        self.assertNotIn("SUPER-SECRET-TOKEN-VALUE", out + err)
        self.assertEqual(code, 1)

    def test_write_secret_file_and_profile_validation(self):
        p = self.dir / "sub" / "token.json"
        yp.write_secret_file(p, "{}")
        self.assertEqual(p.read_text(), "{}")
        if os.name != "nt":
            self.assertEqual(oct(p.stat().st_mode)[-3:], "600")
        for bad in ("../x", "a/b", "", "a b"):
            with self.assertRaises(yp.Usage):
                yp.profile_dir(bad)
        self.assertTrue(str(yp.profile_dir("example-health")).endswith(os.path.join("youtube", "example-health")))

    def test_gitignore_covers_credentials(self):
        root = Path(__file__).resolve().parents[3]
        text = (root / ".gitignore").read_text()
        for name in ("client_secret*.json", "token.json"):
            self.assertIn(name, text)


@unittest.skipUnless(REAL_LEDGER.exists(), "real ledger not present")
class RealLedgerShapeTests(Base):
    def test_reads_and_round_trips_a_copy_keeping_unknown_keys(self):
        copy = self.dir / "ledger.json"
        shutil.copy(REAL_LEDGER, copy)
        before = json.loads(copy.read_text(encoding="utf-8"))
        led = yp.Ledger(copy)
        self.assertTrue(led.films())
        self.assertNotIn("playlists", led.films())
        key = next(iter(led.films()))
        led.update(key, captions=True)
        after = json.loads(copy.read_text(encoding="utf-8"))
        self.assertEqual(after["playlists"], before["playlists"])
        self.assertEqual({k: v for k, v in after.items() if k != key}, {k: v for k, v in before.items() if k != key})
        self.assertEqual(led.resolve(key), yp.video_id_from_link(before[key]["link"]))


if __name__ == "__main__":
    unittest.main()
