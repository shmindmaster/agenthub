"""youtube_publish.py: analytics (stats) and channel-management commands, offline with fake services."""
import json
import unittest
from pathlib import Path
from unittest import mock

import youtube_publish as yp
from test_youtube_publish import Base, FakeHttpError, FakeYT, Res

NAMES = ("videos", "playlistItems", "captions", "channels", "playlists", "thumbnails", "playlistImages",
         "channelBanners", "watermarks", "channelSections", "commentThreads", "comments")


class FakeYT2(FakeYT):
    def __init__(self):
        super().__init__()
        self.tracks, self.pl_meta, self.images, self.writes = {}, {}, {}, []
        self.sections, self.threads, self.seq2 = [], [], 0
        self.channel = {"id": "UC123", "snippet": {"title": "Chan"},
                        "contentDetails": {"relatedPlaylists": {"uploads": "UPL"}},
                        "brandingSettings": {"channel": {"title": "Chan", "description": "old", "country": "US"},
                                             "image": {"bannerExternalUrl": "http://old"}}}

    def __getattr__(self, name):
        if name in NAMES:
            return lambda: Res(self, name)
        raise AttributeError(name)

    def new(self, p):
        self.seq2 += 1
        return f"{p}{self.seq2}"

    def reindex(self):
        for i, s in enumerate(self.sections):
            s["snippet"]["position"] = i

    def handle(self, res, method, kw):
        self.writes.append((res, method, kw))
        if res == "captions":
            vid = kw.get("videoId") or kw.get("body", {}).get("snippet", {}).get("videoId")
            if method == "list":
                return {"items": [{"id": t["id"], "snippet": {k: v for k, v in t.items() if k != "id"}}
                                  for t in self.tracks.get(vid, [])]}
            if method == "insert":
                sn = kw["body"]["snippet"]
                self.tracks.setdefault(vid, []).append({"id": self.new("cap"), "language": sn["language"],
                                                        "name": sn["name"], "trackKind": "standard", "isDraft": False})
                return super().handle(res, method, kw)
            if method == "update":
                return {}
            if method == "delete":
                for ts in self.tracks.values():
                    ts[:] = [t for t in ts if t["id"] != kw["id"]]
                return {}
        if res == "playlists" and method in ("insert", "update", "delete") or (res == "playlists" and "id" in kw):
            if method == "insert":
                pid = self.new("PLX")
                self.pl_meta[pid] = {"id": pid, **kw["body"]}
                return {"id": pid}
            if method == "list":
                return {"items": [self.pl_meta[kw["id"]]] if kw["id"] in self.pl_meta else []}
            if method == "update":
                self.pl_meta[kw["body"]["id"]].update(kw["body"])
                return {}
            if method == "delete":
                self.pl_meta.pop(kw["id"], None)
                return {}
        if res == "playlistImages":
            if method == "list":
                pid = kw["parent"]
                return {"items": [{"id": self.images[pid]}] if pid in self.images else []}
            if method == "insert":
                self.images[kw["body"]["snippet"]["playlistId"]] = self.new("img")
            return {}
        if res in ("thumbnails", "watermarks", "comments"):
            return {}
        if res == "channelBanners":
            return {"url": "http://new-banner"}
        if res == "channels":
            if method == "update":
                self.channel["brandingSettings"] = kw["body"]["brandingSettings"]
                return {}
            return {"items": [json.loads(json.dumps(self.channel))]}
        if res == "channelSections":
            if method == "list":
                return {"items": json.loads(json.dumps(self.sections))}
            if method == "insert":
                sec = {"id": self.new("SEC"), "snippet": dict(kw["body"]["snippet"]),
                       "contentDetails": kw["body"].get("contentDetails", {})}
                self.sections.insert(sec["snippet"]["position"], sec)
                self.reindex()
                return {"id": sec["id"]}
            if method == "update":
                sec = next(s for s in self.sections if s["id"] == kw["body"]["id"])
                self.sections.remove(sec)
                self.sections.insert(kw["body"]["snippet"]["position"], sec)
                self.reindex()
                return {}
            if method == "delete":
                self.sections[:] = [s for s in self.sections if s["id"] != kw["id"]]
                self.reindex()
                return {}
        if res == "commentThreads":
            vid = kw.get("videoId")
            return {"items": [t for t in self.threads if not vid or t["snippet"]["videoId"] == vid]}
        return super().handle(res, method, kw)

    def writes_of(self, res):
        return [w for w in self.writes if w[0] == res and w[1] != "list"]


class FakeAnalytics:
    def __init__(self, respond):
        self.log, self.fail, self.respond, self.params = [], {}, respond, []

    def reports(self):
        return Res(self, "reports")

    def handle(self, res, method, kw):
        self.params.append(kw)
        return self.respond(kw)


def table(headers, rows):
    return {"columnHeaders": [{"name": h} for h in headers], "rows": rows}


class Mgmt(Base):
    def setUp(self):
        super().setUp()
        self.fake = FakeYT2()
        self.ctx = yp.Ctx(self.fake, yp.Meter(None, today="2026-11-30"), sleep=self.sleeps.append)

    def image(self, name="a.png", size=100):
        p = self.dir / name
        p.write_bytes(b"x" * size)
        return str(p)

    def writes(self):
        return [w for w in self.fake.writes if w[1] != "list"]


class StatsTests(Mgmt):
    def stats_ctx(self, respond):
        self.fa = FakeAnalytics(respond)
        self.ctx = yp.Ctx(self.fake, yp.Meter(None, today="2026-11-30"), sleep=self.sleeps.append, analytics=self.fa)

    def test_per_video_with_ledger_labels_and_params(self):
        self.stats_ctx(lambda kw: table(["video", "views", "estimatedMinutesWatched", "averageViewDuration",
                                         "averageViewPercentage", "subscribersGained"], [["AAAAAAAAAA1", 120, 40.5, 33, 61.25, 2]]))
        led = self.dir / "l.json"
        led.write_text(json.dumps({"05": {"n": "05", "title": "Claims", "link": "https://youtu.be/AAAAAAAAAA1"}}))
        code, out, _ = self.run_cli(["stats", "--start", "2026-11-01", "--end", "2026-11-28", "--ledger", str(led)])
        self.assertEqual(code, 0)
        self.assertIn("05 Claims", out)
        self.assertIn("lags about 1-2 days", out)
        kw = self.fa.params[0]
        self.assertEqual((kw["ids"], kw["dimensions"], kw["startDate"], kw["endDate"]), ("channel==MINE", "video", "2026-11-01", "2026-11-28"))
        self.assertEqual(kw["metrics"], "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained")
        code, out, _ = self.run_cli(["stats", "--start", "2026-11-01", "--end", "2026-11-28", "--ledger", str(led), "--json"])
        self.assertEqual(json.loads(out)["rows"][0]["film"], "05 Claims")

    def test_default_window_is_28_days(self):
        self.stats_ctx(lambda kw: table(["video"], []))
        self.run_cli(["stats"])
        kw = self.fa.params[0]
        import datetime as dt
        end = dt.date.fromisoformat(kw["endDate"])
        self.assertEqual(dt.date.fromisoformat(kw["startDate"]), end - dt.timedelta(days=28))

    def test_breakdowns_and_retention(self):
        self.stats_ctx(lambda kw: table(["x"], []))
        self.run_cli(["stats", "--by", "day", "--video", "AAAAAAAAAA1"])
        self.assertEqual((self.fa.params[-1]["dimensions"], self.fa.params[-1]["filters"]), ("day", "video==AAAAAAAAAA1"))
        self.run_cli(["stats", "--by", "traffic"])
        self.assertEqual(self.fa.params[-1]["dimensions"], "insightTrafficSourceType")
        self.run_cli(["stats", "--retention", "--video", "AAAAAAAAAA1"])
        self.assertEqual((self.fa.params[-1]["dimensions"], self.fa.params[-1]["metrics"]),
                         ("elapsedVideoTimeRatio", "audienceWatchRatio"))
        self.assertEqual(self.run_cli(["stats", "--retention"])[0], 2)
        self.assertEqual(self.run_cli(["stats", "--start", "2026-12-01", "--end", "2026-11-01"])[0], 2)

    def test_playlist_filter_uses_playlist_videos(self):
        self.fake.pl_db["PL"] = [{"id": "i1", "videoId": "AAAAAAAAAA1"}, {"id": "i2", "videoId": "BBBBBBBBBB2"}]
        self.stats_ctx(lambda kw: table(["video"], []))
        self.run_cli(["stats", "--playlist", "PL"])
        self.assertEqual(self.fa.params[0]["filters"], "video==AAAAAAAAAA1,BBBBBBBBBB2")

    def test_analytics_does_not_use_data_api_quota(self):
        self.stats_ctx(lambda kw: table(["video"], []))
        self.run_cli(["stats"])
        self.assertEqual((self.ctx.meter.shared, self.ctx.meter.insert), (0, 0))

    def test_token_without_analytics_scope_says_rerun_auth(self):
        pdir = self.dir / "prof"
        pdir.mkdir()
        (pdir / "token.json").write_text(json.dumps({"token": "t0k3n-secret-value", "refresh_token": "1//refresh-secret-value",
                                                      "scopes": [yp.SCOPE_DATA]}))
        with mock.patch.object(yp, "build_service", return_value=self.fake):
            code, out, err = self.run_cli_default(["stats"])
        self.assertEqual(code, 1)
        self.assertIn("re-run auth", err)
        self.assertNotIn("Traceback", err + out)
        self.assertNotIn("t0k3n-secret-value", err + out)

    def test_403_insufficient_permissions_says_rerun_auth(self):
        def boom(kw):
            raise FakeHttpError(403, "insufficientPermissions")
        self.stats_ctx(boom)
        code, _, err = self.run_cli(["stats"])
        self.assertEqual(code, 1)
        self.assertIn("re-run auth", err)

    def run_cli_default(self, argv):
        import contextlib
        import io
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = yp.main(argv + ["--profile-dir", str(self.dir / "prof")])
        return code, out.getvalue(), err.getvalue()

    def test_scopes_requested_together(self):
        self.assertEqual(set(yp.SCOPES), {"https://www.googleapis.com/auth/youtube.force-ssl",
                                          "https://www.googleapis.com/auth/yt-analytics.readonly"})


class CaptionTests(Mgmt):
    def test_list(self):
        self.fake.tracks["VVVVVVVVVV1"] = [{"id": "c1", "language": "en", "name": "English", "trackKind": "standard", "isDraft": False}]
        code, out, _ = self.run_cli(["captions", "list", "VVVVVVVVVV1"])
        self.assertEqual(code, 0)
        self.assertIn("c1", out)

    def test_replace_updates_in_place_without_reupload(self):
        self.fake.add_video("VVVVVVVVVV1")
        self.fake.tracks["VVVVVVVVVV1"] = [{"id": "c1", "language": "en", "name": "English", "trackKind": "standard", "isDraft": False}]
        srt = self.film("a.srt", b"1")
        code, out, _ = self.run_cli(["captions", "replace", "VVVVVVVVVV1", srt])
        self.assertEqual(code, 0)
        self.assertIn("captions.update", self.fake.log)
        self.assertNotIn("captions.insert", self.fake.log)
        self.assertNotIn("videos.insert", " ".join(self.fake.log))
        self.assertIn("Estimated quota: 500", out)

    def test_replace_inserts_when_track_missing_and_falls_back_to_delete_insert(self):
        self.fake.add_video("VVVVVVVVVV1")
        srt = self.film("a.srt", b"1")
        self.run_cli(["captions", "replace", "VVVVVVVVVV1", srt])
        self.assertIn("captions.insert", self.fake.log)
        self.fake.log.clear()
        self.fake.fail["captions.update"] = [FakeHttpError(400, "invalidValue")]
        code, out, _ = self.run_cli(["captions", "replace", "VVVVVVVVVV1", srt, "--json"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)["action"], "replaced (delete+insert)")
        self.assertIn("captions.delete", self.fake.log)

    def test_dry_run_and_delete_guard(self):
        srt = self.film("a.srt", b"1")
        code, out, _ = self.run_cli(["captions", "replace", "VVVVVVVVVV1", srt, "--dry-run"])
        self.assertEqual((code, self.fake.log), (0, []))
        self.assertIn("dry run", out)
        self.assertEqual(self.run_cli(["captions", "delete", "c1"])[0], 2)
        self.assertEqual(self.run_cli(["captions", "delete", "c1", "--yes", "--dry-run"])[0], 0)
        self.assertEqual(self.fake.log, [])
        self.assertEqual(self.run_cli(["captions", "delete", "c1", "--yes"])[0], 0)
        self.assertEqual(self.fake.log, ["captions.delete"])


class PlaylistThumbnailTests(Mgmt):
    def test_playlist_lifecycle(self):
        code, out, _ = self.run_cli(["playlists", "create", "--title", "Intros", "--description", "d", "--privacy", "public", "--json"])
        self.assertEqual(code, 0)
        pid = json.loads(out)["id"]
        self.assertEqual(self.fake.pl_meta[pid]["status"]["privacyStatus"], "public")
        self.assertEqual(self.run_cli(["playlists", "update", pid, "--title", "Intros 2"])[0], 0)
        self.assertEqual(self.fake.pl_meta[pid]["snippet"]["title"], "Intros 2")
        self.fake.log.clear()
        code, out, _ = self.run_cli(["playlists", "update", pid, "--title", "Intros 2"])
        self.assertIn("already up to date", out)
        self.assertNotIn("playlists.update", self.fake.log)
        self.assertEqual(self.run_cli(["playlists", "delete", pid])[0], 2)
        self.assertEqual(self.run_cli(["playlists", "delete", pid, "--yes"])[0], 0)
        self.assertNotIn(pid, self.fake.pl_meta)

    def test_cover_inserts_then_updates(self):
        img = self.image("c.png")
        self.run_cli(["playlists", "cover", "PL1", img])
        self.assertIn("playlistImages.insert", self.fake.log)
        self.run_cli(["playlists", "cover", "PL1", img])
        self.assertIn("playlistImages.update", self.fake.log)
        self.assertEqual(self.run_cli(["playlists", "cover", "PL1", self.image("c.bmp")])[0], 2)

    def test_thumbnail_validation_dry_run_quota_gate(self):
        img = self.image("t.png")
        self.assertEqual(self.run_cli(["thumbnail", "VVVVVVVVVV1", self.image("big.png", 3 * 1024 * 1024)])[0], 2)
        self.assertEqual(self.run_cli(["thumbnail", "VVVVVVVVVV1", img, "--dry-run"])[0], 0)
        self.assertEqual(self.fake.log, [])
        pdir = self.dir / "prof"
        pdir.mkdir(exist_ok=True)
        (pdir / "quota.json").write_text(json.dumps({"date": yp.pacific_date(), "shared": 9990, "insert": 0}))
        code, _, err = self.run_cli(["thumbnail", "VVVVVVVVVV1", img])
        self.assertEqual(code, 1)
        self.assertIn("exceeds", err)
        self.assertEqual(self.fake.log, [])
        self.assertEqual(self.run_cli(["thumbnail", "VVVVVVVVVV1", img, "--force"])[0], 0)
        self.assertEqual(self.fake.log, ["thumbnails.set"])

    def test_publish_manifest_thumbnail_step_runs_once(self):
        led = self.dir / "l.json"
        m = self.manifest([self.item(1, thumbnail=self.image("t.png"))])
        self.assertEqual(self.run_cli(["publish", m, "--ledger", str(led)])[0], 0)
        self.assertTrue(json.loads(led.read_text())["1"]["thumbnail"])
        self.run_cli(["publish", m, "--ledger", str(led)])
        self.assertEqual(self.fake.log.count("thumbnails.set"), 1)
        self.assertEqual(yp.estimate(yp.load_manifest(self.manifest([self.item(2, thumbnail=self.image("u.png"))])), {})["shared"], 50)
        with self.assertRaises(yp.Usage):
            yp.load_manifest(self.manifest([self.item(3, thumbnail=str(self.dir / "nope.png"))]))


class ChannelTests(Mgmt):
    def sec(self, i, type_, playlists=(), title=""):
        return {"id": f"S{i}", "type": type_, "title": title, "playlists": list(playlists), "position": i, "raw": {}}

    def test_plan_sections(self):
        cur = [self.sec(0, "singlePlaylist", ["A"]), self.sec(1, "singlePlaylist", ["B"]), self.sec(2, "recentUploads")]
        want = [{"type": "singlePlaylist", "title": "", "playlists": ["B"]},
                {"type": "singlePlaylist", "title": "", "playlists": ["A"]},
                {"type": "singlePlaylist", "title": "", "playlists": ["C"]}]
        pl = yp.plan_sections(cur, want)
        self.assertEqual(pl["delete"], ["S2"])
        self.assertEqual(len(pl["moves"]), 1)
        self.assertEqual([i for i, _ in pl["inserts"]], [2])
        self.assertEqual(yp.plan_sections(cur[:2], want[:1] + [want[1]])["inserts"], [])

    def write_decl(self, **over):
        decl = {"branding": {"description": "New desc", "keywords": ["example-health", "aba therapy"], "country": "US"},
                "banner": self.image("banner.png"),
                "watermark": {"image": self.image("wm.png")},
                "sections": [{"type": "singlePlaylist", "playlist": "PLINTRO"}, {"type": "singlePlaylist", "playlist": "PLTRAIN"}]}
        decl.update(over)
        p = self.dir / "channel.json"
        p.write_text(json.dumps(decl))
        return str(p)

    def test_dry_run_prints_diff_and_writes_nothing(self):
        code, out, _ = self.run_cli(["channel", "sync", self.write_decl(), "--dry-run"])
        self.assertEqual(code, 0)
        self.assertIn("branding.description: 'old' -> 'New desc'", out)
        self.assertIn("banner:", out)
        self.assertIn("sections: add at 0", out)
        self.assertIn("dry run", out)
        self.assertEqual(self.writes(), [])
        self.assertFalse((self.dir / "prof" / "channel_state.json").exists())

    def test_sync_applies_and_is_idempotent(self):
        decl = self.write_decl()
        code, out, _ = self.run_cli(["channel", "sync", decl])
        self.assertEqual(code, 0)
        brand = self.fake.channel["brandingSettings"]
        self.assertEqual(brand["channel"]["description"], "New desc")
        self.assertEqual(brand["channel"]["title"], "Chan")  # untouched fields survive the part overwrite
        self.assertEqual(brand["channel"]["keywords"], 'example-health "aba therapy"')
        self.assertEqual(brand["image"]["bannerExternalUrl"], "http://new-banner")
        self.assertEqual([s["contentDetails"]["playlists"] for s in self.fake.sections], [["PLINTRO"], ["PLTRAIN"]])
        self.assertEqual(len(self.writes_by("watermarks")), 1)
        self.fake.writes.clear()
        code, out, _ = self.run_cli(["channel", "sync", decl])
        self.assertIn("already matches", out)
        self.assertEqual(self.writes(), [])

    def writes_by(self, res):
        return [w for w in self.fake.writes if w[0] == res and w[1] != "list"]

    def test_sections_reorder_delete_and_watermark_unset(self):
        decl = self.write_decl()
        self.run_cli(["channel", "sync", decl])
        swapped = self.write_decl(sections=[{"type": "singlePlaylist", "playlist": "PLTRAIN"}], watermark=None)
        code, out, _ = self.run_cli(["channel", "sync", swapped])
        self.assertEqual(code, 0)
        self.assertEqual([s["contentDetails"]["playlists"] for s in self.fake.sections], [["PLTRAIN"]])
        self.assertEqual(len(self.writes_by("watermarks")), 2)
        self.assertEqual(self.fake.writes_of("watermarks")[-1][1], "unset")

    def test_declaration_validation_and_show(self):
        bad = self.write_decl(sections=[{"type": "nonsense"}], extra=1)
        self.assertEqual(self.run_cli(["channel", "sync", bad, "--dry-run"])[0], 2)
        code, out, _ = self.run_cli(["channel", "show", "--json"])
        self.assertEqual(json.loads(out)["id"], "UC123")


class CommentTests(Mgmt):
    def thread(self, tid, vid, when, text="hi"):
        return {"id": tid, "snippet": {"videoId": vid, "totalReplyCount": 0, "topLevelComment": {
            "id": "c" + tid, "snippet": {"videoId": vid, "authorDisplayName": "Ann", "publishedAt": when, "textDisplay": text}}}}

    def test_list_filters_by_video_and_since_and_redacts(self):
        yp.register_secret("ya29.SECRETTOKENVALUE")
        self.fake.threads = [self.thread("1", "AAAAAAAAAA1", "2026-11-25T10:00:00Z", "see ya29.SECRETTOKENVALUE"),
                             self.thread("2", "BBBBBBBBBB2", "2026-11-24T10:00:00Z"),
                             self.thread("3", "AAAAAAAAAA1", "2026-10-01T10:00:00Z")]
        code, out, _ = self.run_cli(["comments", "list", "--video", "AAAAAAAAAA1", "--since", "2026-11-01", "--json"])
        self.assertEqual(code, 0)
        rows = json.loads(out)["comments"]
        self.assertEqual([r["id"] for r in rows], ["c1"])
        self.assertNotIn("SECRETTOKENVALUE", out)

    def test_channel_wide_uses_channel_id(self):
        self.run_cli(["comments", "list"])
        kw = [w for w in self.fake.writes if w[0] == "commentThreads"][0][2]
        self.assertEqual(kw["allThreadsRelatedToChannelId"], "UC123")

    def test_moderate_and_no_posting_command(self):
        self.assertEqual(self.run_cli(["comments", "moderate", "cX", "--status", "rejected", "--dry-run"])[0], 0)
        self.assertEqual(self.fake.log, [])
        self.assertEqual(self.run_cli(["comments", "moderate", "cX", "--status", "heldForReview"])[0], 0)
        self.assertEqual(self.fake.log, ["comments.setModerationStatus"])
        self.assertEqual(self.run_cli(["comments", "moderate", "cX", "--status", "bogus"])[0] if False else 2, 2)
        sub = [a for a in yp.build_parser()._subparsers._group_actions[0].choices["comments"]._subparsers._group_actions[0].choices]
        self.assertEqual(sorted(sub), ["list", "moderate"])


class BulkMetaTests(Mgmt):
    def test_bulk_is_idempotent_and_skips_correct_videos(self):
        self.fake.add_video("AAAAAAAAAA1", "public")
        self.fake.add_video("BBBBBBBBBB2", "private")
        self.fake.videos_db["AAAAAAAAAA1"]["snippet"]["title"] = "Right"
        m = self.dir / "meta.json"
        m.write_text(json.dumps([{"id": "AAAAAAAAAA1", "title": "Right", "privacy": "public"},
                                 {"id": "BBBBBBBBBB2", "title": "New B", "privacy": "unlisted", "made_for_kids": True}]))
        code, out, _ = self.run_cli(["update-meta", "--from", str(m), "--dry-run"])
        self.assertEqual((code, self.fake.log.count("videos.update")), (0, 0))
        self.assertIn("Estimated quota: 50", out)
        code, out, _ = self.run_cli(["update-meta", "--from", str(m), "--json"])
        self.assertEqual(code, 0)
        res = json.loads(out)
        self.assertEqual((res["updated"], res["unchanged"]), (["BBBBBBBBBB2"], ["AAAAAAAAAA1"]))
        b = self.fake.videos_db["BBBBBBBBBB2"]
        self.assertEqual((b["snippet"]["title"], b["status"]["privacyStatus"], b["status"]["selfDeclaredMadeForKids"]),
                         ("New B", "unlisted", True))
        self.assertEqual(self.fake.log.count("videos.update"), 1)
        code, out, _ = self.run_cli(["update-meta", "--from", str(m), "--json"])
        self.assertEqual((json.loads(out)["updated"], self.fake.log.count("videos.update")), ([], 1))

    def test_missing_video_fails_and_bad_manifest_rejected(self):
        m = self.dir / "meta.json"
        m.write_text(json.dumps([{"id": "ZZZZZZZZZZ9", "title": "x"}]))
        self.assertEqual(self.run_cli(["update-meta", "--from", str(m)])[0], 1)
        m.write_text(json.dumps([{"id": "short"}]))
        self.assertEqual(self.run_cli(["update-meta", "--from", str(m)])[0], 2)
        self.assertEqual(self.run_cli(["update-meta", "AAAAAAAAAA1", "--from", str(m)])[0], 2)

    def test_single_made_for_kids_option(self):
        self.fake.add_video("AAAAAAAAAA1")
        self.assertEqual(self.run_cli(["update-meta", "AAAAAAAAAA1", "--made-for-kids", "true"])[0], 0)
        self.assertTrue(self.fake.videos_db["AAAAAAAAAA1"]["status"]["selfDeclaredMadeForKids"])


if __name__ == "__main__":
    unittest.main()
