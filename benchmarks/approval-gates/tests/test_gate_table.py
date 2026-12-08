"""The checks must be able to fail, and the adapters must be honest.

The first two classes need only the standard library and the kit. The last one
needs the pinned libraries and is skipped without them.
"""

import importlib.util
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from gate_table import properties  # noqa: E402
from gate_table.__main__ import run_gate  # noqa: E402
from gate_table.contract import ACTION, OK, Context, Gate  # noqa: E402
from gate_table.properties import PROPERTIES, PROPERTY_IDS, ControlFailed  # noqa: E402
from gate_table.reference import FAULTS, ReferenceGate  # noqa: E402

BY_ID = {prop.id: prop for prop in PROPERTIES}
INSTALLED = importlib.util.find_spec("oncegate") is not None


class ReducedTrials(unittest.TestCase):
    def setUp(self):
        self.trials = properties.TRIALS
        properties.TRIALS = 20

    def tearDown(self):
        properties.TRIALS = self.trials


class BrokenGatesFail(ReducedTrials):
    def test_every_property_has_a_fault_that_breaks_it(self):
        self.assertEqual(sorted(FAULTS.values()), sorted(PROPERTY_IDS))

    def test_unbroken_reference_gate_holds_every_property(self):
        for prop in PROPERTIES:
            with self.subTest(prop.id):
                held, evidence = prop.check(ReferenceGate())
                self.assertTrue(held, evidence)

    def test_each_broken_gate_fails_its_property(self):
        for fault, property_id in FAULTS.items():
            with self.subTest(fault):
                held, evidence = BY_ID[property_id].check(ReferenceGate(fault))
                self.assertFalse(held, f"{fault} was not caught: {evidence}")


class HonestScoring(unittest.TestCase):
    def test_a_gate_that_refuses_everything_cannot_pass(self):
        class RefusesEverything(ReferenceGate):
            def release(self, ctx):
                return 403, "no"

        for property_id in ("needs_approval", "payload_bound", "expires", "no_self_approval"):
            with self.subTest(property_id), self.assertRaises(ControlFailed):
                BY_ID[property_id].check(RefusesEverything())

    def test_unclaimed_properties_are_never_run_or_failed(self):
        class ClaimsNothing(Gate):
            key = library = "claims-nothing"
            distribution = "pip"

            def setup(self, *, short_ttl=False):
                return Context()

            def proposal(self, ctx):
                return {"proposalHash": "x"}

            def record_decision(self, ctx, actor, decision, proposal_hash):
                return OK, "ok"

            def release(self, ctx):
                ctx.record_run(ACTION)
                return OK, "ran"

        if importlib.util.find_spec("pip") is None:
            self.skipTest("needs an installed distribution to read a version from")
        cells = run_gate(ClaimsNothing())["cells"]
        self.assertEqual({cell["result"] for cell in cells.values()}, {"not_claimed"})


@unittest.skipUnless(INSTALLED, "pinned gate libraries are not installed")
class Adapters(ReducedTrials):
    def test_every_adapter_runs_an_approved_action_once(self):
        from gate_table.gates import load_gates

        for gate in load_gates():
            with self.subTest(gate.key):
                properties.control(gate)

    def test_claims_name_known_properties_and_do_not_overlap(self):
        from gate_table.gates import load_gates

        for gate in load_gates():
            with self.subTest(gate.key):
                listed = [*gate.claims, *gate.caller, *gate.limits]
                self.assertEqual(len(listed), len(set(listed)))
                self.assertLessEqual(set(listed), set(PROPERTY_IDS))


if __name__ == "__main__":
    unittest.main()
