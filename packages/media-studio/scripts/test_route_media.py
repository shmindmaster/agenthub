"""Offline tests for the media lane router and the shape of the routing policy."""
import unittest

import route_media as r

POLICY = r.load()
IDS = [l["id"] for l in POLICY["lanes"]]


class PolicyShape(unittest.TestCase):
    def test_ids_unique_and_statuses_known(self):
        self.assertEqual(len(IDS), len(set(IDS)))
        for l in POLICY["lanes"]:
            self.assertIn(l["status"], r.ORDER, l["id"])
            for k in ("needs", "cost", "identity", "how"):
                self.assertIn(k, l, l["id"])

    def test_no_secret_values_in_policy(self):
        text = open(r.POLICY, encoding="utf-8").read().lower()
        for bad in ("api_key=", "sk-", "bearer ", "password"):
            self.assertNotIn(bad, text)


class Routing(unittest.TestCase):
    def test_free_lane_beats_paid_for_a_diagram(self):
        lanes = r.route(POLICY, ["diagram"])
        self.assertTrue(lanes and r.is_free(lanes[0]))

    def test_video_generation_has_funded_lanes_led_by_irukadark_and_the_paid_ones_stay_frozen(self):
        usable = r.route(POLICY, ["video-generation"])
        self.assertEqual(usable[0]["id"], "irukadark")
        self.assertEqual({l["id"] for l in usable}, {"irukadark", "runware-video", "manus-browser"})
        self.assertTrue(all(l["status"] == "conditional" for l in usable))
        self.assertEqual(usable[0]["creditsPerClip"], 232)
        frozen = {l["id"] for l in r.route(POLICY, ["video-generation"], include_blocked=True) if l["status"] == "frozen"}
        self.assertEqual(frozen, {"higgsfield", "runway", "google-vertex", "runware-pvideo-avatar"})
        self.assertEqual(r.main(["video-generation"]), 0)

    def test_model_written_specs_are_offered_for_spec_needs_and_never_ahead_of_the_free_kit(self):
        lane = next(l for l in POLICY["lanes"] if l["id"] == "claude-haiku-specs")
        self.assertEqual((lane["status"], r.mode_of(lane)), ("conditional", "api"))
        self.assertEqual(r.route(POLICY, ["diagram-spec"])[0]["id"], "claude-haiku-specs")
        for need in ("explainer", "architecture", "mechanism"):
            lanes = r.route(POLICY, [need])
            self.assertIn("claude-haiku-specs", [l["id"] for l in lanes], need)
            self.assertTrue(r.is_free(lanes[0]), need)
        self.assertNotIn("claude-haiku-specs", [l["id"] for l in r.route(POLICY, ["diagram"])])
        self.assertIn("Key ANTHROPIC_API_KEY by name", lane["how"])
        self.assertIn("ANTHROPIC_ADMIN_KEY is never used for generation", lane["notes"])
        self.assertIn("model-written-specs.md", lane["how"])
        self.assertIn("never replaces them", lane["notes"])
        self.assertNotIn("claude-haiku-specs", [l["id"] for l in r.route(POLICY, ["screen", "product", "screencast"])])
        for words in ("scripts/generate_specs.py", "--run", "qa/spend-ledger.jsonl", "validate-model-specs.mjs"):
            self.assertIn(words, lane["how"])

    def test_one_lottie_rule_in_both_lanes(self):
        specs = next(l for l in POLICY["lanes"] if l["id"] == "claude-haiku-specs")
        lottie = next(l for l in POLICY["lanes"] if l["id"] == "lottie-via-remotion")
        self.assertIn("never writes Lottie JSON", specs["notes"])
        self.assertIn("claude-haiku-specs never writes Lottie JSON", lottie["how"])
        self.assertIn("lottie.md", lottie["how"])

    def test_every_lane_has_a_known_mode_and_the_catalog_lists_every_lane(self):
        for l in POLICY["lanes"]:
            self.assertIn(r.mode_of(l), r.MODES, l["id"])
        text = r.catalog(POLICY)
        for l in POLICY["lanes"]:
            self.assertIn(f"### {l['id']}  [{l['status']}, {r.mode_of(l)}", text)
        self.assertEqual(r.mode_of(next(l for l in POLICY["lanes"] if l["id"] == "irukadark")), "browser")
        self.assertIn("Frozen, skipped or disabled", text)
        self.assertEqual(r.main(["--catalog"]), 0)

    def test_frozen_music_and_sfx_is_listed_with_what_unfreezes_it(self):
        lane = next(l for l in POLICY["lanes"] if l["id"] == "elevenlabs-music-sfx")
        self.assertEqual(lane["status"], "frozen")
        self.assertIn("owner grants it in the current task", lane["notes"])
        self.assertEqual(r.route(POLICY, ["music"]), [])

    def test_irukadark_is_by_hand_and_never_outranks_the_scripted_image_lanes(self):
        lane = next(l for l in POLICY["lanes"] if l["id"] == "irukadark")
        self.assertIn("Chrome", lane["how"])
        self.assertIn("irukadark.com/ai/video", lane["how"])
        for identity in ("example-labs", "example-health", "any"):
            self.assertNotEqual(r.route(POLICY, ["image"], identity=identity)[0]["id"], "irukadark")
        self.assertEqual(r.route(POLICY, ["image"], identity="example-labs")[0]["id"], "openai-image")

    def test_images_have_two_ready_lanes_openai_leads_and_azure_is_retired(self):
        for identity in ("example-labs", "example-health", "any"):
            lanes = r.route(POLICY, ["image"], identity=identity)
            ids = [l["id"] for l in lanes]
            self.assertEqual(ids[0], "openai-image", identity)
            self.assertEqual(lanes[0]["status"], "ready")
            self.assertIn("runware-image", ids, identity)
            self.assertNotIn("azure-image", ids, identity)
        self.assertEqual(next(l for l in POLICY["lanes"] if l["id"] == "azure-image")["status"], "disabled")
        self.assertEqual(next(l for l in POLICY["lanes"] if l["id"] == "runware-image")["status"], "ready")

    def test_a_lane_tied_to_another_identity_is_not_offered(self):
        stt = [l["id"] for l in r.route(POLICY, ["word-clock"], identity="example-labs")]
        self.assertNotIn("assemblyai-stt", stt)
        self.assertIn("assemblyai-stt", [l["id"] for l in r.route(POLICY, ["word-clock"], identity="example-health")])

    def test_voice_has_no_desktop_or_free_lane(self):
        usable = [l["id"] for l in r.route(POLICY, ["voice"])]
        self.assertEqual(usable, ["azure-speech", "openai-speech", "assemblyai-tts", "deepgram-flux"])
        self.assertTrue(all(not r.is_free(l) for l in r.route(POLICY, ["narration"])))
        blocked = {l["id"]: l["status"] for l in r.route(POLICY, ["voice"], include_blocked=True)}
        self.assertEqual(blocked["windows-narrator"], "disabled")
        self.assertNotIn("windows-narrator", usable)
        for frozen_id in ("elevenlabs-speech", "runware-fish-s2", "runware-heygen-voice",
                          "runware-seed-audio"):
            self.assertEqual(blocked[frozen_id], "frozen")
            self.assertNotIn(frozen_id, usable)
        rules = " ".join(POLICY["rules"])
        self.assertIn("Voice has no free lane", rules)
        self.assertIn("Windows Narrator", rules)
        self.assertIn("written reason", rules)
        self.assertIn("public preview", rules)
        self.assertIn("Marin", rules)
        self.assertIn("silent", rules)

    def test_long_narration_is_deepgram_except_example_health_which_adds_assemblyai(self):
        for identity, expected in (("example-labs", ["deepgram-flux"]), ("personal", ["deepgram-flux"]),
                                   ("example-health", ["assemblyai-tts", "deepgram-flux"])):
            lanes = r.route(POLICY, ["long-narration"], identity=identity)
            self.assertEqual([lane["id"] for lane in lanes], expected)
            self.assertTrue(all(lane["status"] == "conditional" for lane in lanes))

    def test_image_generation_video_lanes_stay_frozen(self):
        for lane_id in ("higgsfield", "runway", "runware-pvideo-avatar", "runware-minimax-music"):
            self.assertEqual(next(l for l in POLICY["lanes"] if l["id"] == lane_id)["status"], "frozen")
            self.assertNotIn(lane_id, [l["id"] for l in r.route(POLICY, ["video-generation", "music"])])

    def test_ready_before_conditional_and_azure_speech_first_for_voice(self):
        lanes = r.route(POLICY, ["voice"])
        self.assertEqual(lanes[0]["id"], "azure-speech")

    def test_local_ai_and_webreel_are_never_picked(self):
        self.assertEqual(r.route(POLICY, ["local-model"]), [])
        self.assertEqual(r.route(POLICY, ["quick-gif"]), [])

    def test_notebooklm_is_draft_only(self):
        lane = next(l for l in POLICY["lanes"] if l["id"] == "notebooklm-draft")
        self.assertTrue(lane.get("draftOnly"))


if __name__ == "__main__":
    unittest.main()
