"""Offline tests for the stills generator. No provider is called: every request goes through a fake."""
import argparse
import base64
import json
import struct
import os
import tempfile
import unittest
import zlib
from datetime import date
from pathlib import Path
from unittest import mock

import generate_stills as g


def png(width=1536, height=1024):
    def chunk(kind, data):
        body = kind + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + b"\x80" * 3 for _ in range(1))  # one tiny row; dimensions come from IHDR
    return (g.PNG_SIGNATURE + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


class FakeProvider:
    def __init__(self, output_tokens=158, runware_cost=0.0062, runware_extra=None):
        self.calls = []
        self.output_tokens = output_tokens
        self.runware_cost = runware_cost
        self.runware_extra = runware_extra or {}

    def __call__(self, url, headers, body):
        self.calls.append({"url": url, "headers": headers, "body": body})
        if url.startswith("https://api.openai.com/"):
            return {"data": [{"b64_json": base64.b64encode(png()).decode()}],
                    "usage": {"input_tokens": 40, "output_tokens": self.output_tokens, "input_tokens_details": {"text_tokens": 40, "image_tokens": 0}}}
        if "openai.azure.com" in url or "/openai/deployments/" in url:
            return {"data": [{"b64_json": base64.b64encode(png()).decode()}], "usage": {"input_tokens": 33, "output_tokens": self.output_tokens}}
        row = {"taskType": "imageInference", "imageBase64Data": base64.b64encode(png()).decode(), "cost": self.runware_cost, **self.runware_extra}
        return {"data": [row]}


ENV = {"AZURE_OPENAI_ENDPOINT": "https://example.openai.azure.com/", "AZURE_OPENAI_API_KEY": "test-key", "RUNWARE_API_KEY": "test-key", "OPENAI_API_KEY": "test-key"}


def args(**kw):
    base = dict(job=None, lane=None, identity=None, quality="medium", size="1536x1024", scenes=None, max_usd=2.0, max_images=24,
                public_dir=None, no_link=False, run=False, json=False)
    base.update(kw)
    return argparse.Namespace(**base)


def make_job(root, scenes, identity="example-labs", bible=None):
    job = Path(root) / "film-20261106"
    (job / "story").mkdir(parents=True)
    (job / "story" / "picture-plan.json").write_text(json.dumps({"scenes": scenes}), encoding="utf-8")
    (job / "production.json").write_text(json.dumps({"identity": identity}), encoding="utf-8")
    if bible:
        (job / "story" / "visual-bible.json").write_text(json.dumps(bible), encoding="utf-8")
    return job


def still(sid, prompt="A loaded freight truck backing into a warehouse dock at dawn", **extra):
    return {"id": sid, "title": "t", "visual": {"kind": "still", "src": "", "prompt": prompt, **extra}}


class Pricing(unittest.TestCase):
    def test_azure_cost_uses_the_list_meters(self):
        self.assertAlmostEqual(g.azure_cost_usd(158, 33), 0.00665, places=5)

    def test_quote_is_close_to_the_measured_price_not_a_worst_case(self):
        self.assertGreater(g.estimate_usd("azure-image", "1536x1024", "low"), g.azure_cost_usd(158, 33))
        self.assertLess(g.estimate_usd("azure-image", "1536x1024", "medium"), 0.03)
        self.assertGreater(g.estimate_usd("runware-image"), 0.0062)
        self.assertLess(g.estimate_usd("azure-image", "1024x1024", "medium"), g.estimate_usd("azure-image", "1536x1024", "medium"))

    def test_quality_and_size_raise_the_quote(self):
        low, med, high = (g.estimate_usd("azure-image", "1536x1024", q) for q in g.QUALITIES)
        self.assertLess(low, med)
        self.assertLess(med, high)
        self.assertLess(g.estimate_usd("azure-image", "1024x1024", "high"), g.estimate_usd("azure-image", "1536x1024", "high"))

    def test_unknown_lane_has_no_price(self):
        with self.assertRaises(g.StillsError):
            g.estimate_usd("higgsfield")


class Prompt(unittest.TestCase):
    def test_synthetic_people_and_readable_ui_are_not_automatically_suppressed(self):
        scene = "Photorealistic mother and child with a clear, readable imagined app screen"
        full = g.compose_prompt(scene)
        self.assertIn("mother and child", full)
        self.assertIn("readable imagined app screen", full)
        # Style, text and subject are the scene's decision: nothing suppresses them.
        self.assertNotIn("No text", full)
        self.assertNotIn("no letters", full)
        # The likeness of a real person is not a style choice, so that one rule stays on every prompt.
        self.assertIn("No recognisable real people", full)

    def test_house_style_comes_from_the_visual_bible(self):
        self.assertIn("flat paper-cut", g.compose_prompt("A dock", "flat paper-cut illustration"))


class Quote(unittest.TestCase):
    def test_quote_spends_nothing_and_makes_no_call(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1"), still("s2", "A pallet of parcels on a conveyor belt under warehouse lights")])
            fake = FakeProvider()
            rep = g.run(job, args(), env=ENV, post=fake)
            self.assertEqual(fake.calls, [])
            self.assertEqual(rep["mode"], "quote")
            self.assertEqual([s["lane"] for s in rep["scenes"]], ["azure-image", "azure-image"])
            self.assertGreater(rep["estimateUsd"], 0)
            self.assertFalse((job / "assets").exists())

    def test_a_still_without_a_prompt_is_a_problem_not_a_guess(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [{"id": "s1", "title": "t", "visual": {"kind": "still", "src": "x.png"}}])
            rep = g.run(job, args(), env=ENV, post=FakeProvider())
            self.assertFalse(rep["ok"])
            self.assertIn("no prompt", rep["problems"][0])

    def test_frozen_lane_is_refused(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1", lane="google-vertex")])
            rep = g.run(job, args(), env=ENV, post=FakeProvider())
            self.assertFalse(rep["ok"])
            self.assertIn("not usable", rep["problems"][0])

    def test_non_still_scenes_are_ignored(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [{"id": "s1", "title": "t", "visual": {"kind": "chart", "form": "bars", "items": []}}])
            rep = g.run(job, args(), env=ENV, post=FakeProvider())
            self.assertEqual(rep["scenes"], [])


class Run(unittest.TestCase):
    def test_run_writes_the_picture_manifest_ledger_and_links_the_plan(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1")])
            fake = FakeProvider()
            rep = g.run(job, args(run=True, quality="low"), env=ENV, post=fake)
            self.assertTrue(rep["ok"])
            self.assertEqual(len(fake.calls), 1)
            self.assertEqual(fake.calls[0]["body"]["quality"], "low")
            self.assertEqual(fake.calls[0]["headers"], {"api-key": "test-key"})
            self.assertTrue((job / "assets" / "stills" / "s1.png").read_bytes().startswith(g.PNG_SIGNATURE))
            manifest = json.loads((job / "assets" / "stills" / "manifest.json").read_text())
            entry = manifest["stills"]["s1"]
            self.assertEqual((entry["width"], entry["height"]), (1536, 1024))
            self.assertAlmostEqual(entry["usd"], 0.00665, places=5)
            self.assertIn("actual tokens", entry["usdBasis"])
            ledger = [json.loads(l) for l in (job / "qa" / "spend-ledger.jsonl").read_text().splitlines()]
            self.assertEqual(ledger[0]["kind"], "image")
            self.assertNotIn("test-key", json.dumps(ledger) + json.dumps(manifest))
            plan = json.loads((job / "story" / "picture-plan.json").read_text())
            self.assertEqual(plan["scenes"][0]["visual"]["src"], "stills/film-20261106/s1.png")

    def test_never_pays_twice_for_the_same_prompt(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1")])
            fake = FakeProvider()
            g.run(job, args(run=True), env=ENV, post=fake)
            again = g.run(job, args(run=True), env=ENV, post=fake)
            self.assertEqual(len(fake.calls), 1)
            self.assertTrue(again["scenes"][0]["cached"])
            self.assertEqual(again["estimateUsd"], 0)

    def test_a_changed_prompt_is_paid_for_and_the_old_picture_is_kept(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1")])
            fake = FakeProvider()
            g.run(job, args(run=True), env=ENV, post=fake)
            plan = json.loads((job / "story" / "picture-plan.json").read_text())
            plan["scenes"][0]["visual"]["prompt"] = "A pallet of parcels on a conveyor belt under warehouse lights"
            (job / "story" / "picture-plan.json").write_text(json.dumps(plan), encoding="utf-8")
            g.run(job, args(run=True), env=ENV, post=fake)
            self.assertEqual(len(fake.calls), 2)
            self.assertEqual(len(list((job / "assets" / "stills" / "superseded").glob("s1-*.png"))), 1)

    def test_estimate_over_the_cap_stops_before_any_call(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still(f"s{i}", f"A distinct warehouse scene number {i} with pallets") for i in range(5)])
            fake = FakeProvider()
            with self.assertRaises(g.StillsError):
                g.run(job, args(run=True, quality="high", max_usd=0.5), env=ENV, post=fake)
            self.assertEqual(fake.calls, [])

    def test_runware_lane_records_the_reported_cost(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1", lane="runware-image")])
            fake = FakeProvider()
            rep = g.run(job, args(run=True), env=ENV, post=fake)
            self.assertTrue(rep["ok"])
            self.assertEqual(fake.calls[0]["url"], g.RUNWARE_URL)
            self.assertEqual(fake.calls[0]["body"][0]["outputType"], "base64Data")
            self.assertEqual(rep["actualUsd"], 0.0062)

    def test_unsafe_provider_flag_fails_that_scene_only(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1", lane="runware-image"), still("s2", "A parcel scanner on a counter", lane="azure-image")])
            fake = FakeProvider(runware_extra={"NSFWContent": True})
            rep = g.run(job, args(run=True), env=ENV, post=fake)
            self.assertFalse(rep["ok"])
            self.assertEqual([f["id"] for f in rep["failed"]], ["s1"])
            self.assertEqual([x["id"] for x in rep["generated"]], ["s2"])

    def test_missing_key_fails_clearly_without_a_call(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1", lane="runware-image")])
            fake = FakeProvider()
            rep = g.run(job, args(run=True), env={}, post=fake)
            self.assertFalse(rep["ok"])
            self.assertIn("RUNWARE_API_KEY", rep["failed"][0]["error"])
            self.assertEqual(fake.calls, [])

    def test_public_dir_gets_a_copy_the_kit_can_serve(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1")])
            public = Path(d) / "public"
            g.run(job, args(run=True, public_dir=str(public)), env=ENV, post=FakeProvider())
            self.assertTrue((public / "stills" / "film-20261106" / "s1.png").exists())

    def test_model_override_not_in_legacy_runware_payload_is_refused_before_spend(self):
        self.assertEqual(g.validate_runware_image_model(g.RUNWARE_DEFAULT_MODEL), None)
        fake = FakeProvider()
        with self.assertRaisesRegex(g.StillsError, "schema-specific governed adapter"):
            g.generate_runware(
                "office background, no text", "1024x1024", "low",
                {**ENV, "MEDIA_STUDIO_RUNWARE_IMAGE_MODEL": "bfl:flux@3-image-klein"},
                fake,
            )
        self.assertEqual(fake.calls, [])

    def test_a_non_png_is_rejected(self):
        with self.assertRaises(g.StillsError):
            g.png_size(b"<html>not an image</html>" * 4)


class OpenAiLane(unittest.TestCase):
    """gpt-image-2.6 on OpenAI direct: prices from the official pages, Example Health-grant routing, same gates as the other lanes."""

    def setUp(self):
        self.env_patch = mock.patch.dict(os.environ, {k: "" for k in ("MEDIA_STUDIO_OPENAI_IMAGE_MODEL", "MEDIA_STUDIO_OPENAI_IMAGE_COMPLEXITY")})
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)
        grant = mock.patch.object(g, "OPENAI_GRANT_UNTIL", date(2999, 1, 1))  # tests must not rot when the real grant ends
        grant.start()
        self.addCleanup(grant.stop)

    def test_cost_is_priced_from_the_usage_block_at_the_2_6_standard_rates(self):
        # $5 per 1M text in, $8 per 1M image in, $30 per 1M image out (developers.openai.com pricing, 2026-11-25).
        usage = {"input_tokens": 1500, "output_tokens": 824, "input_tokens_details": {"text_tokens": 500, "image_tokens": 1000}}
        self.assertAlmostEqual(g.openai_cost_usd(usage), (500 * 5 + 1000 * 8 + 824 * 30) / 1e6, places=9)
        self.assertAlmostEqual(g.openai_cost_usd({"input_tokens": 40, "output_tokens": 824}), (40 * 5 + 824 * 30) / 1e6, places=9)
        self.assertEqual(g.openai_cost_usd(None), 0.0)

    def test_quote_is_an_upper_bound_above_the_measured_low_picture(self):
        measured_low_1024 = (40 * 5 + 824 * 30) / 1e6  # 2026-11-13 real call: gpt-image-2.6-flare low 1024x1024, 824 output tokens
        self.assertGreater(g.estimate_usd("openai-image", "1024x1024", "low"), measured_low_1024)
        q = [g.estimate_usd("openai-image", "1536x1024", x) for x in g.OPENAI_QUALITIES]
        self.assertEqual(q, sorted(q))

    def test_example_health_job_picks_the_openai_grant_lane_while_it_lasts(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1")], identity="example-health")
            with mock.patch.object(g, "OPENAI_GRANT_UNTIL", date(2999, 1, 1)):
                rep = g.run(job, args(), env=ENV, post=FakeProvider())
            self.assertEqual(rep["scenes"][0]["lane"], "openai-image")
            self.assertEqual(rep["scenes"][0]["model"], "gpt-image-2.6-flare")

    def test_example_health_job_falls_to_runware_after_the_grant_ends(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1")], identity="example-health")
            with mock.patch.object(g, "OPENAI_GRANT_UNTIL", date(2000, 1, 1)):
                rep = g.run(job, args(), env=ENV, post=FakeProvider())
            self.assertEqual(rep["scenes"][0]["lane"], "runware-image")

    def test_naming_the_lane_for_example_health_after_the_grant_is_refused_before_any_call(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1", lane="openai-image")], identity="example-health")
            fake = FakeProvider()
            with mock.patch.object(g, "OPENAI_GRANT_UNTIL", date(2000, 1, 1)):
                rep = g.run(job, args(run=True), env=ENV, post=fake)
            self.assertFalse(rep["ok"])
            self.assertIn("grant ended", rep["problems"][0])
            self.assertEqual(fake.calls, [])

    def test_every_other_identity_is_refused_even_when_it_names_the_lane(self):
        # Credits fund only their own entity: the lane spends Example Health's grant, so example-labs, any and a missing identity are all refused.
        for identity in ("example-labs", "any", None):
            with self.subTest(identity=identity), tempfile.TemporaryDirectory() as d:
                job = make_job(d, [still("s1", lane="openai-image")], identity=identity)
                fake = FakeProvider()
                rep = g.run(job, args(run=True), env=ENV, post=fake)
                self.assertFalse(rep["ok"])
                self.assertIn("credits fund only their own entity", rep["problems"][0])
                self.assertEqual(fake.calls, [])
                self.assertFalse((job / "assets").exists())

    def test_the_command_line_lane_and_identity_flags_cannot_borrow_the_grant_either(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1")], identity="example-health")
            fake = FakeProvider()
            rep = g.run(job, args(run=True, lane="openai-image", identity="example-labs"), env=ENV, post=fake)
            self.assertIn("credits fund only their own entity", rep["problems"][0])
            self.assertEqual(fake.calls, [])

    def test_other_entities_never_get_it_by_default_and_stay_on_azure(self):
        for identity in ("example-labs", "any"):
            with self.subTest(identity=identity), tempfile.TemporaryDirectory() as d:
                job = make_job(d, [still("s1")], identity=identity)
                self.assertEqual(g.run(job, args(), env=ENV, post=FakeProvider())["scenes"][0]["lane"], "azure-image")

    def test_run_sends_the_documented_request_and_records_actual_usage(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1", lane="openai-image", quality="low")], identity="example-health")
            fake = FakeProvider(output_tokens=824)
            rep = g.run(job, args(run=True), env=ENV, post=fake)
            self.assertTrue(rep["ok"])
            call = fake.calls[0]
            self.assertEqual(call["url"], "https://api.openai.com/v1/images/generations")
            self.assertEqual(call["headers"], {"Authorization": "Bearer test-key"})
            self.assertEqual({k: v for k, v in call["body"].items() if k != "prompt"},
                             {"model": "gpt-image-2.6-flare", "size": "1536x1024", "quality": "low", "n": 1, "output_format": "png"})
            self.assertAlmostEqual(rep["actualUsd"], (40 * 5 + 824 * 30) / 1e6, places=6)
            ledger = (job / "qa" / "spend-ledger.jsonl").read_text()
            self.assertNotIn("test-key", ledger)
            self.assertIn("gpt-image-2.6 Standard rates", ledger)

    def test_complexity_is_sent_only_when_asked_and_changes_the_cache_key(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1", lane="openai-image", complexity="low")], identity="example-health")
            fake = FakeProvider()
            g.run(job, args(run=True, quality="low"), env=ENV, post=fake)
            self.assertEqual(fake.calls[0]["body"]["complexity"], "low")
            plan = json.loads((job / "story" / "picture-plan.json").read_text())
            plan["scenes"][0]["visual"]["complexity"] = "high"
            (job / "story" / "picture-plan.json").write_text(json.dumps(plan), encoding="utf-8")
            again = g.run(job, args(run=True, quality="low"), env=ENV, post=fake)
            self.assertFalse(again["scenes"][0]["cached"])
            self.assertEqual(len(fake.calls), 2)
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1", lane="openai-image")], identity="example-health")
            fake = FakeProvider()
            g.run(job, args(run=True, quality="low"), env=ENV, post=fake)
            self.assertNotIn("complexity", fake.calls[0]["body"])

    def test_bad_complexity_model_or_quality_is_refused_before_spend(self):
        with tempfile.TemporaryDirectory() as d:
            fake = FakeProvider()
            job = make_job(d, [still("s1", lane="openai-image", complexity="extreme")], identity="example-health")
            rep = g.run(job, args(run=True), env=ENV, post=fake)
            self.assertIn("complexity must be one of", rep["problems"][0])
            job2 = make_job(Path(d) / "az", [still("s2", "A pallet of parcels", lane="azure-image", quality="max")])
            rep2 = g.run(job2, args(run=True), env=ENV, post=fake)
            self.assertIn("quality one of low, medium, high on azure-image", rep2["problems"][0])
            self.assertEqual(fake.calls, [])
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1", lane="openai-image")], identity="example-health")
            with mock.patch.dict(os.environ, {"MEDIA_STUDIO_OPENAI_IMAGE_MODEL": "gpt-image-3"}):
                rep = g.run(job, args(run=True), env=ENV, post=FakeProvider())
            self.assertIn("no verified price", rep["problems"][0])

    def test_sunburst_and_xhigh_are_accepted_on_this_lane(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1", lane="openai-image", quality="xhigh")], identity="example-health")
            with mock.patch.dict(os.environ, {"MEDIA_STUDIO_OPENAI_IMAGE_MODEL": "gpt-image-2.6-sunburst"}):
                rep = g.run(job, args(), env=ENV, post=FakeProvider())
            self.assertTrue(rep["ok"])
            self.assertEqual(rep["scenes"][0]["model"], "gpt-image-2.6-sunburst")

    def test_missing_key_fails_clearly_without_a_call(self):
        with tempfile.TemporaryDirectory() as d:
            job = make_job(d, [still("s1", lane="openai-image")], identity="example-health")
            fake = FakeProvider()
            rep = g.run(job, args(run=True), env={}, post=fake)
            self.assertIn("OPENAI_API_KEY", rep["failed"][0]["error"])
            self.assertEqual(fake.calls, [])

    def test_keys_paid_for_before_complexity_existed_stay_valid(self):
        import hashlib
        old = hashlib.sha256(json.dumps(["azure-image", "gpt-image-2.5-flare", "1536x1024", "low", "p"], sort_keys=True).encode("utf-8")).hexdigest()
        self.assertEqual(g.cache_key("azure-image", "gpt-image-2.5-flare", "1536x1024", "low", "p"), old)
        self.assertEqual(g.cache_key("azure-image", "gpt-image-2.5-flare", "1536x1024", "low", "p", None), old)


if __name__ == "__main__":
    unittest.main()
