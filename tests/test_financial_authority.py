"""Acceptance tests for the financial authority (deterministic, no network)."""
import copy
import json
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from financial_authority import aws_billing, dashboard, policy as pol, router, spot  # noqa: E402
from financial_authority.ledger import DynamoLedger, Ledger, PermissionDenied  # noqa: E402

CLI = ROOT / "scripts" / "agenthub-finance.py"
ARN = "arn:aws:iam::{}:role/{}"


def base_policy():
    return {
        "schema_version": 1, "currency": "USD", "accounting_timezone": "UTC",
        "display_timezone": "America/Chicago", "monthly_period": "calendar_month_utc",
        "annual_period": "calendar_year_utc", "cost_basis": "gross_before_credits",
        "allocation": {"mode": "flexible", "primary_metric": "attributable_cost",
                       "target_share": {"gpu": 0.7, "bedrock": 0.3}},
        "accounts": {
            "alpha": {"aws_account_id": "123456789012", "aws_profile": "alpha",
                      "controller_role_arn": ARN.format("123456789012", "controller"),
                      "scoped_agent_role_arn": ARN.format("123456789012", "agent"),
                      "approved_regions": ["us-east-1"], "monthly_inference_usd": 100,
                      "monthly_other_services_usd": 50, "monthly_total_usd": 150,
                      "annual_total_usd": 1000},
            "beta": {"aws_account_id": "210987654321", "aws_profile": "beta",
                     "controller_role_arn": ARN.format("210987654321", "controller"),
                     "scoped_agent_role_arn": ARN.format("210987654321", "agent"),
                     "approved_regions": ["us-east-1", "us-west-2"], "monthly_inference_usd": 40,
                     "monthly_other_services_usd": 20, "monthly_total_usd": 60,
                     "annual_total_usd": 300},
        },
        "budget_rules": {"cross_category_borrowing": False, "cross_account_budget_transfer": False,
                         "unused_monthly_budget_rollover": False,
                         "inference_includes_gpu_and_bedrock": True,
                         "unapproved_gpu_ondemand_fallback": False,
                         "unapproved_external_paid_fallback": False},
        "spot": {"quota_code": "L-3819A6DF"},
        "classification_rules": [{"match": "bedrock", "category": "inference", "sub_kind": "bedrock"},
                                 {"match": "s3", "category": "other_services"}],
        "clients": {"agent-one": {"account": "alpha"}, "agent-two": {"account": "beta"}},
        "safety_allowance_usd": 1.0, "max_staleness_seconds": 3600,
    }


class Clock:
    def __init__(self, dt):
        self.dt = dt

    def __call__(self):
        return self.dt

    def advance(self, **kw):
        self.dt += timedelta(**kw)


T0 = datetime(2026, 3, 10, 12, 0, tzinfo=timezone.utc)


@pytest.fixture
def clock():
    return Clock(T0)


@pytest.fixture
def mk(tmp_path, clock):
    def make(policy=None, name="l.sqlite", reconcile=True):
        led = Ledger(str(tmp_path / name), policy or base_policy(), clock)
        if reconcile:
            for a in led.policy["accounts"]:
                led.touch_reconciled(a)
        return led
    return make


@pytest.fixture
def led(mk):
    return mk()


def scope(acct="alpha", task="t1"):
    return {"task_id": task, "project": "proj", "account": acct}


def res(led, acct, cat, amt, key, ttl=3600, **kw):
    return led.reserve(acct, cat, amt, key, ttl, scope(acct), **kw)


# 1 combined inference pool
def test_combined_inference_ceiling_shared_by_gpu_and_bedrock(led):
    assert res(led, "alpha", "gpu", 60, "g1").approved
    assert res(led, "alpha", "bedrock", 39, "b1").approved
    d = res(led, "alpha", "bedrock", 1, "b2")
    assert not d.approved and "insufficient_inference" in d.codes
    s = led.inference_split("alpha")
    assert s["gpu_usd"] == 60 and s["bedrock_usd"] == 39


# 2 category independence, no borrowing
def test_categories_are_independent_and_cannot_borrow(led):
    assert res(led, "alpha", "inference", 99, "i1").approved
    assert res(led, "alpha", "other_services", 49, "o1").approved
    d = res(led, "alpha", "other_services", 1, "o2")
    assert not d.approved and "insufficient_other_services" in d.codes
    assert not res(led, "beta", "inference", 40, "x").approved  # beta ceiling 40 less safety 1


# 3 annual ceiling
def test_annual_ceiling_enforced_across_months(mk, clock):
    p = base_policy()
    p["accounts"]["alpha"]["annual_total_usd"] = 150
    led = mk(p)
    d = res(led, "alpha", "inference", 99, "m1")
    assert d.approved
    led.settle(d.reservation_id, 99)
    led.reconcile_actual("alpha", "2026-03", "inference", 99, clock())
    clock.advance(days=30)  # April: monthly counters reset
    led.touch_reconciled("alpha")
    st = led.status("alpha")["envelopes"]
    assert st["inference"]["available_usd"] == 99
    d2 = res(led, "alpha", "inference", 60, "m2")
    assert not d2.approved and codes_only(d2) == ["insufficient_annual_total"]
    assert res(led, "alpha", "inference", 50, "m3").approved


def codes_only(d):
    return d.codes


# 4 concurrency on the last dollars
def test_concurrent_reservations_never_oversubscribe(led):
    results = []
    lock = threading.Lock()

    def worker(i):
        d = res(led, "alpha", "inference", 10, f"k{i}")
        with lock:
            results.append(d.approved)
    with ThreadPoolExecutor(max_workers=16) as ex:
        list(ex.map(worker, range(30)))
    assert sum(results) == 9  # 99 available / 10 each
    assert led.status("alpha")["envelopes"]["inference"]["available_usd"] == 9


def test_idempotent_key_does_not_double_reserve(led):
    a = res(led, "alpha", "inference", 10, "same")
    b = res(led, "alpha", "inference", 10, "same")
    assert a.reservation_id == b.reservation_id and b.idempotent_replay
    assert led.status("alpha")["envelopes"]["inference"]["outstanding_reservations_usd"] == 10


# 5 continuity and rollover
def test_restart_policy_update_and_rollovers(mk, clock, tmp_path):
    led = mk()
    assert res(led, "alpha", "inference", 50, "lease", ttl=86400 * 400).approved
    d = res(led, "alpha", "other_services", 10, "short", ttl=60)
    led.settle(d.reservation_id, 7)
    again = Ledger(str(tmp_path / "l.sqlite"), base_policy(), clock)  # restart
    env = again.status("alpha")["envelopes"]
    assert env["inference"]["outstanding_reservations_usd"] == 50
    assert env["other_services"]["unreported_incurred_estimate_usd"] == 7
    newp = copy.deepcopy(base_policy())
    newp["accounts"]["alpha"]["monthly_inference_usd"] = 120
    newp["accounts"]["alpha"]["monthly_total_usd"] = 170
    again.update_policy(newp)
    assert again.status("alpha")["envelopes"]["inference"]["outstanding_reservations_usd"] == 50
    clock.dt = datetime(2026, 4, 2, tzinfo=timezone.utc)  # month rollover
    again.touch_reconciled("alpha")
    env = again.status("alpha")["envelopes"]
    assert env["other_services"]["unreported_incurred_estimate_usd"] == 0  # new month counter
    assert env["inference"]["outstanding_reservations_usd"] == 50          # active lease carried
    assert again.status("alpha")["period"] == "2026-04"
    assert again.row_counts()["estimate"] == 1                              # history kept
    clock.dt = datetime(2027, 1, 2, tzinfo=timezone.utc)                    # year rollover
    again.touch_reconciled("alpha")
    env = again.status("alpha")["envelopes"]
    assert env["annual_total"]["incurred_usd"] == 0
    assert env["annual_total"]["unreported_incurred_estimate_usd"] == 0
    assert env["annual_total"]["outstanding_reservations_usd"] == 50        # lease still carried


# 6 reconciliation
def test_reconcile_replaces_estimates_without_double_counting(led, clock):
    d = res(led, "alpha", "gpu", 10, "r1")
    led.settle(d.reservation_id, 8)
    led.settle(d.reservation_id, 8)  # replay is a no-op
    env = lambda: led.status("alpha")["envelopes"]["inference"]  # noqa: E731
    assert env()["unreported_incurred_estimate_usd"] == 8 and env()["outstanding_reservations_usd"] == 0
    clock.advance(minutes=5)
    led.reconcile_actual("alpha", "2026-03", "inference", 8.5, clock(), breakdown={"gpu": 5.5, "bedrock": 3.0})
    e = env()
    assert e["incurred_usd"] == 8.5 and e["unreported_incurred_estimate_usd"] == 0
    led.reconcile_actual("alpha", "2026-03", "inference", 8.5, clock(), breakdown={"gpu": 5.5, "bedrock": 3.0})
    assert env()["incurred_usd"] == 8.5
    # estimate created after observed_at survives a later-lagging reconcile
    clock.advance(minutes=5)
    d2 = res(led, "alpha", "inference", 4, "r2")
    led.settle(d2.reservation_id, 3)
    led.reconcile_actual("alpha", "2026-03", "inference", 9.0, clock() - timedelta(minutes=3))
    e = env()
    assert e["incurred_usd"] == 9.0 and e["unreported_incurred_estimate_usd"] == 3
    assert led.freshness("alpha")["fresh"]
    assert any(h["event"] == "reconcile" for h in led.history())
    assert led.row_counts().get("superseded", 0) >= 2


# 7 unclassified spend
def test_unclassified_constrains_all_candidates_then_classifies(led):
    uid = led.record_unclassified("alpha", "2026-03", 30, ["inference", "other_services"])
    st = led.status("alpha")["envelopes"]
    assert st["inference"]["available_usd"] == 69 and st["other_services"]["available_usd"] == 19
    assert st["monthly_total"]["available_usd"] == 119
    assert not res(led, "alpha", "other_services", 25, "u1").approved
    led.classify_spend(uid, "other_services")
    led.classify_spend(uid, "other_services")  # idempotent
    st = led.status("alpha")["envelopes"]
    assert st["inference"]["available_usd"] == 99                       # restriction lifted
    assert st["other_services"]["available_usd"] == 19
    assert st["monthly_total"]["available_usd"] == 119                  # not duplicated
    assert st["other_services"]["unclassified_exposure_usd"] == 0
    with pytest.raises(ValueError):
        led.classify_spend(led.record_unclassified("alpha", "2026-03", 1, ["inference"]), "other_services")
    assert pol.suggest_category(base_policy(), "Amazon Bedrock") == ("inference", "bedrock")
    assert pol.suggest_category(base_policy(), "Mystery") is None


# 8 70/30 preference
def cand(i, kind, acct="alpha", cost=1.0, **kw):
    return router.Candidate(i, kind, acct, "us-east-1", "m", execution_usd=cost,
                            capabilities=frozenset({"chat"}), **kw)


def task(tid="t1", **kw):
    return router.Task(tid, "proj", kw.pop("accounts", ["alpha", "beta"]),
                       frozenset({"chat"}), **kw)


def test_flexible_preference_follows_target_and_yields(led):
    cands = [cand("g", "warm_gpu"), cand("b", "bedrock_ondemand")]
    first = router.plan(task("a1"), cands, led)
    assert first.chosen.id == "g"                                  # no data: favour 70% class
    led.release(first.decision.reservation_id)
    # Bedrock-heavy history pushes toward GPU, GPU-heavy toward Bedrock
    d = res(led, "beta", "gpu", 30, "gh")
    assert router.preferred_class(led.policy, led.inference_split(None)) == "bedrock"
    led.release(d.reservation_id)
    # expensive preferred class yields to cost
    ex = [cand("g", "warm_gpu", cost=2.0), cand("b", "bedrock_ondemand", cost=1.0)]
    assert router.plan(task("a2"), ex, led).chosen.id == "b"
    # yields to permissions
    nope = cand("g", "warm_gpu", data_permissions=frozenset({"public"}))
    p = router.plan(task(data_class="restricted"), [nope], led)
    assert p.chosen is None and p.rejected[0]["reason"] == "data_permission"
    # non-flexible workloads ignore preference
    flex = router.plan(task("a3", flexible=False), [cand("g", "warm_gpu", cost=1.1), cand("b", "bedrock_ondemand")], led)
    assert flex.chosen.id == "b"


def test_preference_yields_to_ceiling_with_destination_admission(led):
    assert res(led, "alpha", "inference", 99, "fill").approved
    cands = [cand("g", "warm_gpu", "alpha"), cand("b", "bedrock_ondemand", "beta", cost=1.2)]
    p = router.plan(task(), cands, led)
    assert p.approved and p.chosen.account == "beta"
    assert p.denials[0]["account"] == "alpha" and "insufficient_inference" in p.denials[0]["codes"]
    assert led.status("beta")["envelopes"]["inference"]["outstanding_reservations_usd"] > 0
    alone = router.plan(task(accounts=["alpha"]), cands, led)  # no ownership of beta
    assert not alone.approved and alone.chosen is None


# 9 fail closed
def test_stale_unreconciled_and_broken_ledger_fail_closed(mk, clock, tmp_path):
    never = mk(name="n.sqlite", reconcile=False)
    assert "never_reconciled" in res(never, "alpha", "inference", 1, "a").codes
    led = mk(name="s.sqlite")
    clock.advance(seconds=3601)
    assert "stale_ledger" in res(led, "alpha", "inference", 1, "b").codes
    led.touch_reconciled("alpha")
    assert res(led, "alpha", "inference", 1, "c").approved
    led.path = str(tmp_path / "missing_dir" / "x.sqlite")
    d = res(led, "alpha", "inference", 1, "d")
    assert not d.approved and d.codes == ["ledger_unavailable"]
    p = router.plan(task(), [cand("g", "warm_gpu")], led)
    assert not p.approved and p.fail_closed


# 10 fallback integrity and invariants
def test_fallback_integrity(led):
    c = [cand("od", "ondemand_gpu"), cand("ext", "bedrock_ondemand", external_paid=True)]
    p = router.plan(task(), c, led)
    assert {r["reason"] for r in p.rejected} == {"unapproved_gpu_ondemand_fallback",
                                                 "unapproved_external_paid_fallback"}
    ok = router.plan(task(approved_fallbacks=frozenset({"ondemand_gpu"})), c[:1], led)
    assert ok.approved
    assert led.status("beta")["envelopes"]["inference"]["outstanding_reservations_usd"] == 0


@pytest.mark.parametrize("mutate,needle", [
    (lambda p: p["budget_rules"].update(cross_category_borrowing=True), "cross_category_borrowing"),
    (lambda p: p["budget_rules"].update(cross_account_budget_transfer=True), "cross_account"),
    (lambda p: p["budget_rules"].update(unused_monthly_budget_rollover=True), "rollover"),
    (lambda p: p["budget_rules"].update(inference_includes_gpu_and_bedrock=False), "inference_includes"),
    (lambda p: p["budget_rules"].update(unapproved_gpu_ondemand_fallback=True), "gpu_ondemand"),
    (lambda p: p["budget_rules"].update(unapproved_external_paid_fallback=True), "external_paid"),
    (lambda p: p["allocation"]["target_share"].update(gpu=0.8), "sum to 1.0"),
    (lambda p: p["accounts"]["alpha"].update(monthly_total_usd=151), "must equal"),
])
def test_policy_invariants_rejected(mutate, needle):
    p = base_policy()
    mutate(p)
    assert any(needle in e for e in pol.validate_policy(p))


def test_live_validation_requires_account_id(tmp_path):
    p = base_policy()
    p["accounts"]["alpha"]["aws_account_id"] = None
    assert pol.validate_policy(p) == []
    assert any("aws_account_id" in e for e in pol.validate_policy(p, live=True))
    f = tmp_path / "p.yaml"
    f.write_text(json.dumps(base_policy()))
    assert pol.load_policy(f)["currency"] == "USD"


def test_schema_accepts_policy():
    jsonschema = pytest.importorskip("jsonschema")
    schema = json.loads((ROOT / "registry" / "financial-policy.schema.json").read_text())
    jsonschema.Draft202012Validator.check_schema(schema)
    jsonschema.validate(base_policy(), schema)
    bad = base_policy()
    bad["budget_rules"]["cross_category_borrowing"] = True
    with pytest.raises(jsonschema.ValidationError):
        jsonschema.validate(bad, schema)


# 11 Spot failure modes
@pytest.mark.parametrize("msg,cls", [
    ("VcpuLimitExceeded", "quota"), ("InsufficientInstanceCapacity", "capacity"),
    ("warmup health check timeout", "warmup"), ("Spot price-too-low", "price"),
    ("Server.SpotInstanceTermination interruption", "interruption"),
    ("UnauthorizedOperation", "permission")])
def test_spot_failure_classification_and_cooldown(msg, cls):
    fleet = spot.WorkerFleet()
    fleet.request("r1", "poolA", 0)
    assert fleet.fail("r1", msg, 10) == cls
    with pytest.raises(spot.TransitionError):
        fleet.request("r2", "poolA", 11)               # cooling
    fleet.request("r3", "poolB", 11)                   # other pool unaffected
    assert fleet.request("r2", "poolA", 10 + fleet.cooldowns[cls] + 1)


def test_worker_state_machine():
    fleet = spot.WorkerFleet()
    fleet.request("r", "p", 0)
    for s in ("provisioning", "warming", "ready", "draining", "terminated"):
        fleet.advance("r", s, 1)
    with pytest.raises(spot.TransitionError):
        fleet.advance("r", "ready", 2)
    f2 = spot.WorkerFleet()
    f2.request("x", "p", 0)
    with pytest.raises(spot.TransitionError):
        f2.advance("x", "ready", 1)


def test_time_weighted_spot_price_and_quota_headroom(led):
    h = [{"Timestamp": "2026-03-10T00:00:00Z", "SpotPrice": "1.0"},
         {"Timestamp": "2026-03-10T06:00:00Z", "SpotPrice": "3.0"}]
    s, e = (datetime(2026, 3, 10, tzinfo=timezone.utc), datetime(2026, 3, 10, 12, tzinfo=timezone.utc))
    assert spot.time_weighted_price(h, s, e) == pytest.approx(2.0)
    c = cand("s", "spot_gpu", spot_vcpus_needed=8, spot_vcpus_headroom=4)
    assert router.plan(task(), [c], led).rejected[0]["reason"] == "spot_quota_headroom"


# 12 termination without re-creation
def test_terminated_worker_is_not_recreated_and_late_duplicates_die():
    fleet = spot.WorkerFleet()
    w = fleet.request("r", "p", 0)
    fleet.advance("r", "provisioning", 1)
    assert fleet.observe_instance("r", "i-1") == "adopt"
    assert fleet.observe_instance("r", "i-2") == "terminate_duplicate"
    fleet.advance("r", "draining", 2)
    assert not fleet.should_recreate("r")
    fleet.advance("r", "terminated", 3)
    assert fleet.request("r", "p", 4) is w and w.state == "terminated"
    assert fleet.observe_instance("r", "i-late") == "terminate_duplicate"
    assert fleet.observe_instance("unknown", "i-x") == "terminate_orphan"
    assert spot.WorkerFleet.from_json(fleet.to_json()).workers["r"].state == "terminated"


# 13 access control
def test_scoped_credentials_cannot_mutate_authority(led):
    for fn in (lambda: led.reconcile_actual("alpha", "2026-03", "inference", 0, T0, caller_role="scoped_agent"),
               lambda: led.record_unclassified("alpha", "2026-03", 1, ["inference"], caller_role="scoped_agent"),
               lambda: led.update_policy(base_policy(), caller_role="scoped_agent"),
               lambda: led.touch_reconciled("alpha", caller_role="scoped_agent")):
        with pytest.raises(PermissionDenied):
            fn()
    d = led.reserve("alpha", "inference", 1, "o", 60, {**scope(), "raise_ceiling": True})
    assert "ceiling_override_attempt" in d.codes
    assert "missing_scope_field" in led.reserve("alpha", "inference", 1, "p", 60, {"task_id": "t"}).codes
    assert "scope_account_mismatch" in led.reserve("alpha", "inference", 1, "q", 60, scope("beta")).codes
    assert "invalid_amount" in res(led, "alpha", "inference", -5, "r").codes
    assert led.status("alpha")["envelopes"]["inference"]["outstanding_reservations_usd"] == 0
    assert len(led.admission_log()) >= 4


def test_aws_cli_strips_static_credentials(monkeypatch):
    for k in spot.STRIPPED_ENV:
        monkeypatch.setenv(k, "x")
    seen = {}

    def fake(cmd, **kw):
        seen["cmd"], seen["env"] = cmd, kw["env"]
        return subprocess.CompletedProcess(cmd, 0, stdout='{"AvailabilityZones": '
                                           '[{"ZoneName": "a", "ZoneId": "use1-az1"}]}', stderr="")
    assert spot.describe_azs("prof", "us-east-1", runner=fake) == {"a": "use1-az1"}
    assert not set(spot.STRIPPED_ENV) & set(seen["env"])
    assert seen["cmd"][:3] == ["aws", "--profile", "prof"]
    bad = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 255, stdout="", stderr="denied")  # noqa: E731
    with pytest.raises(spot.AwsCliError):
        spot.run_aws("prof", ["sts", "get-caller-identity"], runner=bad)


def test_billing_gross_filter_and_totals():
    args = aws_billing.ce_args("2026-03-01", "2026-03-10", gross=True)
    flt = json.loads(args[args.index("--filter") + 1])
    assert flt["Not"]["Dimensions"]["Values"] == ["Credit", "Refund"]
    assert "--filter" not in aws_billing.ce_args("2026-03-01", "2026-03-10", gross=False)
    resp = {"ResultsByTime": [{"Total": {"UnblendedCost": {"Amount": "12.5"}}},
                              {"Groups": [{"Keys": ["S3"], "Metrics": {"UnblendedCost": {"Amount": "2"}}}]}]}
    assert aws_billing.total_cost(resp) == 14.5


# 14 client coverage
def test_client_coverage_validation():
    p = base_policy()
    assert pol.client_coverage(p, ["agent-one", "agent-two"]) == []
    assert pol.client_coverage(p, ["agent-one", "agent-three"]) == ["agent-three"]
    p["accounts"]["beta"]["scoped_agent_role_arn"] = None
    assert pol.client_coverage(p, ["agent-two"]) == ["agent-two"]


# 15 optional DynamoDB backend, dashboard, CLI
class FakeDynamo:
    def __init__(self, fail=False):
        self.fail, self.calls = fail, []
        self.items = {}

    def put_item(self, TableName, Item):
        k = (Item["pk"]["S"], Item["sk"]["S"])
        self.items[k] = copy.deepcopy(Item)

    def get_item(self, TableName, Key, ConsistentRead=False):
        k = (Key["pk"]["S"], Key["sk"]["S"])
        if k in self.items:
            return {"Item": copy.deepcopy(self.items[k])}
        return {}

    def transact_write_items(self, TransactItems):
        self.calls.append(TransactItems)
        if self.fail:
            raise RuntimeError("TransactionCanceledException")
        # Simulate atomic commit on in-memory items for realistic reserve/release tests
        snapshot = copy.deepcopy(self.items)
        try:
            for op in TransactItems:
                if "Put" in op:
                    p = op["Put"]
                    it = p["Item"]
                    k = (it["pk"]["S"], it["sk"]["S"])
                    if "ConditionExpression" in p and "attribute_not_exists(pk)" in p["ConditionExpression"]:
                        if k in snapshot:
                            raise RuntimeError("ConditionalCheckFailedException")
                    snapshot[k] = copy.deepcopy(it)
                elif "Delete" in op:
                    d = op["Delete"]
                    k = (d["Key"]["pk"]["S"], d["Key"]["sk"]["S"])
                    if "ConditionExpression" in d and "attribute_exists(pk)" in d["ConditionExpression"]:
                        if k not in snapshot:
                            raise RuntimeError("ConditionalCheckFailedException")
                    snapshot.pop(k, None)
                elif "Update" in op:
                    u = op["Update"]
                    k = (u["Key"]["pk"]["S"], u["Key"]["sk"]["S"])
                    cur = snapshot.get(k, {"pk": copy.deepcopy(u["Key"]["pk"]),
                                         "sk": copy.deepcopy(u["Key"]["sk"]),
                                         "exposure": {"N": "0"}})
                    exp = int(cur.get("exposure", {}).get("N", "0"))
                    vals = u["ExpressionAttributeValues"]
                    if ":room" in vals and exp > int(vals[":room"]["N"]):
                        raise RuntimeError("ConditionalCheckFailedException")
                    delta = int(vals.get(":a", vals.get(":neg", {"N": "0"}))["N"])
                    cur["exposure"] = {"N": str(exp + delta)}
                    if "reserved_exposure" in u.get("UpdateExpression", ""):
                        res_exp = int(cur.get("reserved_exposure", {}).get("N", "0"))
                        cur["reserved_exposure"] = {"N": str(res_exp + delta)}
                    snapshot[k] = cur
        except Exception:
            raise
        self.items = snapshot


def test_dynamo_backend_transacts_all_envelopes_or_denies():
    ok = FakeDynamo()
    led = DynamoLedger(base_policy(), client=ok, clock=lambda: T0)
    led.touch_reconciled("alpha")
    d = led.reserve("alpha", "inference", 5, "k", 60, scope())
    assert d.approved and len(ok.calls[0]) == 4
    assert all("ConditionExpression" in i[next(iter(i))] for i in ok.calls[0])
    fail_led = DynamoLedger(base_policy(), client=FakeDynamo(fail=True), clock=lambda: T0)
    fail_led.touch_reconciled("alpha")
    assert not fail_led.reserve("alpha", "inference", 5, "k", 60, scope()).approved


def test_dynamo_backfill_status_freshness_reserve_and_release():
    clk = Clock(T0)
    db = FakeDynamo()
    led = DynamoLedger(base_policy(), client=db, clock=clk)

    # Never reconciled fails closed
    assert not led.freshness("alpha")["fresh"]
    d_never = led.reserve("alpha", "inference", 1, "k-never", 60, scope())
    assert not d_never.approved and "never_reconciled" in d_never.codes

    # Backfill counters idempotently
    led.backfill_from_counters("alpha", {"inference": 20.0, "other_services": 10.0}, ytd_total_usd=50.0)
    led.backfill_from_counters("alpha", {"inference": 20.0, "other_services": 10.0}, ytd_total_usd=50.0)
    st = led.status("alpha")
    assert st["freshness"]["fresh"] is True
    assert st["envelopes"]["inference"]["exposure_usd"] == pytest.approx(20.0)
    assert st["envelopes"]["inference"]["available_usd"] == pytest.approx(100.0 - 20.0 - 1.0)
    assert st["envelopes"]["other_services"]["exposure_usd"] == pytest.approx(10.0)
    assert st["envelopes"]["monthly_total"]["exposure_usd"] == pytest.approx(30.0)
    assert st["envelopes"]["annual_total"]["exposure_usd"] == pytest.approx(50.0)

    # Reserve increases exposure, release reverses atomically
    d = led.reserve("alpha", "inference", 5.0, "k-rel", 120, scope())
    assert d.approved
    st2 = led.status("alpha")
    assert st2["envelopes"]["inference"]["exposure_usd"] == pytest.approx(25.0)
    assert st2["envelopes"]["monthly_total"]["exposure_usd"] == pytest.approx(35.0)
    assert st2["envelopes"]["annual_total"]["exposure_usd"] == pytest.approx(55.0)

    assert led.release("alpha", "inference", "k-rel") is True
    assert led.release("alpha", "inference", "k-rel") is False
    st3 = led.status("alpha")
    assert st3["envelopes"]["inference"]["exposure_usd"] == pytest.approx(20.0)
    assert st3["envelopes"]["monthly_total"]["exposure_usd"] == pytest.approx(30.0)
    assert st3["envelopes"]["annual_total"]["exposure_usd"] == pytest.approx(50.0)

    # Stale ledger fails closed
    clk.advance(seconds=3601)
    assert not led.freshness("alpha")["fresh"]
    d_stale = led.reserve("alpha", "inference", 1.0, "k-stale", 60, scope())
    assert not d_stale.approved and "stale_ledger" in d_stale.codes


def test_dashboard_and_cli(led, tmp_path):
    res(led, "alpha", "gpu", 5, "g")
    res(led, "alpha", "bedrock", 2, "b")
    d = dashboard.build_dashboard(led)
    assert len(d["monthly_envelopes"]) == 4 and len(d["annual_ceilings"]) == 2
    assert d["inference_split"]["gpu_usd"] == 5 and d["liabilities_usd"] == 7
    jp, hp = dashboard.write_dashboard(d, tmp_path / "out")
    assert json.loads(jp.read_text())["period"] == "2026-03" and "Admission log" in hp.read_text()
    pf = tmp_path / "policy.json"
    pf.write_text(json.dumps(base_policy()))

    def run(*a):
        return subprocess.run([sys.executable, str(CLI), "--policy", str(pf), "--ledger",
                               str(tmp_path / "cli.sqlite"), *a], capture_output=True, text=True, stdin=subprocess.DEVNULL)
    assert run("policy", "validate").returncode == 0
    bad = base_policy()
    bad["budget_rules"]["cross_category_borrowing"] = True
    pf.write_text(json.dumps(bad))
    assert run("policy", "validate").returncode == 2
    pf.write_text(json.dumps(base_policy()))
    assert run("--json", "diagnose").returncode == 2        # never reconciled / stale: fail closed
    assert run("dashboard", "--out", str(tmp_path / "cli-out")).returncode == 0
    assert (tmp_path / "cli-out" / "finance-dashboard.json").exists()
    assert run("--dry-run", "spot").returncode == 0


def overlay_policy():
    p = base_policy()
    p["monthly_period"], p["annual_period"] = "calendar_month", "calendar_year"
    p["cost_basis"] = "incurred_after_contractual_discounts_before_promotional_credits"
    p["allocation"] = {"mode": "preference_for_eligible_flexible_workloads",
                       "primary_metric": "attributable_cost", "target_share": {"alpha": 0.7, "beta": 0.3}}
    for k in ("unapproved_gpu_ondemand_fallback", "unapproved_external_paid_fallback"):
        p["budget_rules"].pop(k)
        p["spot"][k] = False
    p["budget_rules"].update(atomic_reservations_required=True, finite_gpu_leases_required=True,
                             account_wide=True)
    p["safety_allowance_usd"] = {"alpha": {"inference": 15, "other_services": 5},
                                 "beta": {"inference": 2, "other_services": 2}}
    return p


def test_overlay_policy_shape(mk):
    p = overlay_policy()
    assert pol.validate_policy(p, live=True) == []
    assert pol.safety_allowance(p, "alpha", "inference") == 15 and pol.safety_allowance(p, "alpha") == 20
    led = mk(p)
    st = led.status("alpha")["envelopes"]
    assert st["inference"]["available_usd"] == 85 and st["other_services"]["available_usd"] == 45
    assert st["monthly_total"]["available_usd"] == 130
    p["spot"]["unapproved_external_paid_fallback"] = True
    assert pol.validate_policy(p)
    jsonschema = pytest.importorskip("jsonschema")
    schema = json.loads((ROOT / "registry" / "financial-policy.schema.json").read_text())
    jsonschema.validate(overlay_policy(), schema)


def test_account_keyed_share_prefers_underweight_account(mk):
    led = mk(overlay_policy())
    cands = [cand("a", "bedrock_ondemand", "alpha"), cand("b", "bedrock_ondemand", "beta")]
    assert router.plan(task("s1"), cands, led).chosen.account == "alpha"   # 70% account first
    assert router.plan(task("s2"), cands, led).chosen.account == "beta"    # alpha now above 70%


def test_dashboard_renders_account_keyed_target_share(mk, tmp_path):
    led = mk(overlay_policy())
    assert res(led, "alpha", "gpu", 35, "ag").approved
    assert res(led, "beta", "other_services", 15, "bo").approved
    d = dashboard.build_dashboard(led)
    fs = d["flexible_split"]
    assert fs["target_share"] == {"alpha": 0.7, "beta": 0.3}
    assert fs["by_account_usd"] == {"alpha": 35.0, "beta": 15.0}
    assert fs["by_account_inference_usd"] == {"alpha": 35.0, "beta": 0.0}
    assert fs["actual_share"] == pytest.approx({"alpha": 0.7, "beta": 0.3})
    assert fs["actual_inference_share"] == pytest.approx({"alpha": 1.0, "beta": 0.0})
    jp, hp = dashboard.write_dashboard(d, tmp_path / "acct-dash")
    html_text = hp.read_text(encoding="utf-8")
    assert "Target alpha 70%, beta 30%; actual alpha 70%, beta 30%." in html_text
    assert json.loads(jp.read_text(encoding="utf-8"))["flexible_split"]["by_account_usd"]["alpha"] == 35.0


def test_aws_billing_backfill_and_cli_reconcile(mk, clock, tmp_path, monkeypatch):
    import importlib.util

    p = overlay_policy()
    p["classification_rules"] = [
        {"match": "Amazon Bedrock", "category": "inference", "sub_kind": "bedrock"},
        {"match": "Amazon SageMaker", "category": "inference", "sub_kind": "gpu"},
        {"match": "Amazon Elastic Compute Cloud", "category": "other_services"},
        {"match": "Amazon Simple Storage Service", "category": "other_services"},
    ]

    pages = {
        ("alpha", None): {
            "ResultsByTime": [
                {
                    "TimePeriod": {"Start": "2026-01-01", "End": "2026-02-01"},
                    "Groups": [
                        {"Keys": ["Amazon Simple Storage Service", "NoInstanceType"],
                         "Metrics": {"UnblendedCost": {"Amount": "40.0"}}},
                        {"Keys": ["Amazon Elastic Compute Cloud - Compute", "g7e.2xlarge"],
                         "Metrics": {"UnblendedCost": {"Amount": "60.0"}}},
                    ],
                },
                {
                    "TimePeriod": {"Start": "2026-03-01", "End": "2026-03-11"},
                    "Groups": [
                        {"Keys": ["Amazon Elastic Compute Cloud - Compute", "g6e.2xlarge"],
                         "Metrics": {"UnblendedCost": {"Amount": "25.5"}}},
                        {"Keys": ["Amazon Elastic Compute Cloud - Compute", "t3.medium"],
                         "Metrics": {"UnblendedCost": {"Amount": "10.0"}}},
                    ],
                },
            ],
            "NextPageToken": "tok-2",
        },
        ("alpha", "tok-2"): {
            "ResultsByTime": [
                {
                    "TimePeriod": {"Start": "2026-03-01", "End": "2026-03-11"},
                    "Groups": [
                        {"Keys": ["Amazon Bedrock", "NoInstanceType"],
                         "Metrics": {"UnblendedCost": {"Amount": "4.5"}}},
                        {"Keys": ["EC2 - Other", "NoInstanceType"],
                         "Metrics": {"UnblendedCost": {"Amount": "5.0"}}},
                    ],
                }
            ]
        },
        ("beta", None): {
            "ResultsByTime": [
                {
                    "TimePeriod": {"Start": "2026-02-01", "End": "2026-03-01"},
                    "Groups": [
                        {"Keys": ["Amazon Simple Storage Service", "NoInstanceType"],
                         "Metrics": {"UnblendedCost": {"Amount": "20.0"}}},
                    ],
                },
                {
                    "TimePeriod": {"Start": "2026-03-01", "End": "2026-03-11"},
                    "Groups": [
                        {"Keys": ["Amazon Simple Storage Service", "NoInstanceType"],
                         "Metrics": {"UnblendedCost": {"Amount": "12.0"}}},
                    ],
                },
            ]
        },
    }

    def fake_run_aws(profile, args, region=None, **kw):
        assert args[:2] == ["ce", "get-cost-and-usage"]
        assert "Type=DIMENSION,Key=SERVICE" in args and "Type=DIMENSION,Key=INSTANCE_TYPE" in args
        tok = args[args.index("--next-page-token") + 1] if "--next-page-token" in args else None
        return pages[(profile, tok)]

    monkeypatch.setattr(aws_billing, "run_aws", fake_run_aws)

    pf = tmp_path / "overlay.json"
    pf.write_text(json.dumps(p), encoding="utf-8")
    db_path = tmp_path / "backfill.sqlite"

    spec = importlib.util.spec_from_file_location("agenthub_finance_cli", CLI)
    cli_mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cli_mod)

    rc = cli_mod.main([
        "--policy", str(pf),
        "--ledger", str(db_path),
        "--json",
        "budget", "reconcile",
        "--backfill-aws",
        "--observed-at", "2026-03-10T12:00:00Z",
    ])
    assert rc == 0

    led = Ledger(str(db_path), p, clock)
    st_a = led.status("alpha")
    env_a = st_a["envelopes"]
    # MTD (2026-03): GPU 25.5 + Bedrock 4.5 = 30.0 inference; non-GPU EC2 10 + EC2-Other 5 = 15.0 other
    assert env_a["inference"]["incurred_usd"] == pytest.approx(30.0)
    assert env_a["inference"]["available_usd"] == pytest.approx(100.0 - 30.0 - 15.0)
    assert env_a["other_services"]["incurred_usd"] == pytest.approx(15.0)
    assert env_a["other_services"]["available_usd"] == pytest.approx(50.0 - 15.0 - 5.0)
    assert env_a["monthly_total"]["incurred_usd"] == pytest.approx(45.0)
    # YTD (2026): Jan (40 + 60 = 100) + Mar (45) = 145.0
    assert env_a["annual_total"]["incurred_usd"] == pytest.approx(145.0)
    assert env_a["annual_total"]["available_usd"] == pytest.approx(1000.0 - 145.0 - 20.0)
    assert st_a["inference_split"]["gpu_usd"] == pytest.approx(25.5)
    assert st_a["inference_split"]["bedrock_usd"] == pytest.approx(4.5)
    assert st_a["freshness"]["fresh"] is True

    # Re-running budget reconcile (without --actual or --backfill-aws) replaces without double-counting
    rc2 = cli_mod.main([
        "--policy", str(pf),
        "--ledger", str(db_path),
        "--json",
        "budget", "reconcile",
        "--observed-at", "2026-03-10T12:05:00Z",
    ])
    assert rc2 == 0
    assert led.status("alpha")["envelopes"]["annual_total"]["incurred_usd"] == pytest.approx(145.0)
    assert led.status("beta")["envelopes"]["annual_total"]["incurred_usd"] == pytest.approx(32.0)

    # Dashboard renders cleanly on the reconciled account-keyed ledger
    dash = dashboard.build_dashboard(led)
    assert "Target alpha 70%, beta 30%" in dashboard.render_html(dash)


def test_dynamo_parity_router_plan_dashboard_and_idempotent_replay():
    clk = Clock(T0)
    db = FakeDynamo()
    led = DynamoLedger(base_policy(), client=db, clock=clk)
    led.reconcile_actual("alpha", "2026-03", "inference", 12.0, T0, breakdown={"gpu": 9.0, "bedrock": 3.0})
    led.reconcile_actual("beta", "2026-03", "inference", 0.0, T0, breakdown={"gpu": 0.0, "bedrock": 0.0})

    # router.plan works end-to-end against DynamoLedger
    cands = [cand("g", "warm_gpu", "alpha", cost=4.0), cand("b", "bedrock_ondemand", "beta", cost=5.0)]
    p = router.plan(task("dyn-t1"), cands, led)
    assert p.approved and p.chosen is not None

    # Idempotent retry on duplicate key returns replay instead of dynamo_transaction_denied
    d1 = led.reserve("alpha", "gpu", 5.0, "idem-1", 120, scope("alpha", "t-idem"))
    assert d1.approved and not d1.idempotent_replay
    d2 = led.reserve("alpha", "gpu", 5.0, "idem-1", 120, scope("alpha", "t-idem"))
    assert d2.approved and d2.idempotent_replay and d2.reservation_id == d1.reservation_id

    # Expired reservation is NOT replayed as active
    clk.advance(seconds=121)
    d3 = led.reserve("alpha", "gpu", 5.0, "idem-1", 120, scope("alpha", "t-idem"))
    assert not d3.approved and "dynamo_transaction_denied" in d3.codes

    # Re-reconcile to refresh clock and verify dashboard + parity methods
    led.touch_reconciled("alpha")
    led.touch_reconciled("beta")
    dash = dashboard.build_dashboard(led)
    assert len(dash["monthly_envelopes"]) == 4
    assert len(dash["annual_ceilings"]) == 2
    assert "Finance dashboard" in dashboard.render_html(dash)
    assert isinstance(led.active_leases("alpha"), list)
    assert len(led.admission_log()) >= 2
    assert isinstance(led.history(), list)
    assert led.row_counts().get("counter", 0) >= 2


def test_router_plan_fails_closed_on_backend_exception():
    class BrokenLedger:
        policy = base_policy()

        def inference_split(self, account=None):
            raise RuntimeError("backend down")

    p = router.plan(task("broken"), [cand("g", "warm_gpu", "alpha")], BrokenLedger())
    assert not p.approved and p.fail_closed
    assert p.decision.codes == ["ledger_unavailable"]


def test_dynamo_missing_counter_denies_over_ceiling_and_backfill_preserves_reservations():
    clk = Clock(T0)
    db = FakeDynamo()
    led = DynamoLedger(base_policy(), client=db, clock=clk)
    led.touch_reconciled("alpha")

    # Missing counters must NOT admit a reservation larger than ceiling - safety (100 - 1 = 99)
    over = led.reserve("alpha", "inference", 150.0, "over-1", 60, scope())
    assert not over.approved and "insufficient_inference" in over.codes
    assert len(db.calls) == 0  # rejected before transact_write_items

    # Active reservation on missing counter tracks reserved_exposure
    act = led.reserve("alpha", "inference", 10.0, "keep-1", 300, scope())
    assert act.approved

    # Backfill preserves active reservation, and release returns exposure cleanly to actual_exposure
    led.backfill_from_counters(
        "alpha",
        {"inference": 25.0, "other_services": 5.0},
        ytd_total_usd=40.0,
        inference_breakdown={"gpu": 20.0, "bedrock": 5.0},
    )
    st = led.status("alpha")["envelopes"]
    assert st["inference"]["incurred_usd"] == pytest.approx(25.0)
    assert st["inference"]["outstanding_reservations_usd"] == pytest.approx(10.0)
    assert st["inference"]["exposure_usd"] == pytest.approx(35.0)
    assert st["monthly_total"]["exposure_usd"] == pytest.approx(40.0)
    assert st["annual_total"]["exposure_usd"] == pytest.approx(50.0)

    assert led.release("alpha", "inference", "keep-1") is True
    st_after = led.status("alpha")["envelopes"]
    assert st_after["inference"]["exposure_usd"] == pytest.approx(25.0)
    assert st_after["inference"]["outstanding_reservations_usd"] == pytest.approx(0.0)
    assert st_after["monthly_total"]["exposure_usd"] == pytest.approx(30.0)
    assert st_after["annual_total"]["exposure_usd"] == pytest.approx(40.0)

    # Re-running backfill when reserved_exposure == 0 is 100% idempotent
    led.backfill_from_counters("alpha", {"inference": 25.0, "other_services": 5.0}, ytd_total_usd=40.0)
    assert led.status("alpha")["envelopes"]["inference"]["exposure_usd"] == pytest.approx(25.0)


def test_aws_reconcile_respects_cost_explorer_lag_cutoff(mk, clock, monkeypatch):
    p = base_policy()
    led = mk(p)

    # Old estimate (25h ago, outside 24h CE lag) -> should be superseded
    old_t = T0 - timedelta(hours=25)
    clock.dt = old_t
    d_old = res(led, "alpha", "inference", 10.0, "old-est")
    led.settle(d_old.reservation_id, 10.0)

    # Recent estimate (2h ago, inside 24h CE lag) -> must survive
    recent_t = T0 - timedelta(hours=2)
    clock.dt = recent_t
    d_rec = res(led, "alpha", "inference", 6.0, "recent-est")
    led.settle(d_rec.reservation_id, 6.0)

    clock.dt = T0

    def fake_run_aws(profile, args, region=None, **kw):
        return {
            "ResultsByTime": [{
                "TimePeriod": {"Start": "2026-03-01", "End": "2026-03-11"},
                "Groups": [{"Keys": ["Amazon Bedrock", "NoInstanceType"],
                            "Metrics": {"UnblendedCost": {"Amount": "10.0"}}}],
            }]
        }

    monkeypatch.setattr(aws_billing, "run_aws", fake_run_aws)
    aws_billing.reconcile_account_from_aws(led, "alpha", observed_at=T0)
    inf = led.status("alpha")["envelopes"]["inference"]
    assert inf["incurred_usd"] == pytest.approx(10.0)
    assert inf["unreported_incurred_estimate_usd"] == pytest.approx(6.0)


# 16 boto3 Cost Explorer path (in-cloud reconciler)
class FakeCeClient:
    """Minimal boto3 `ce` client: pages keyed by NextPageToken, optional end-date rejection."""

    def __init__(self, pages, reject_end=None):
        self.pages, self.reject_end, self.requests = pages, reject_end, []

    def get_cost_and_usage(self, **req):
        self.requests.append(copy.deepcopy(req))
        if self.reject_end and req["TimePeriod"]["End"] == self.reject_end:
            err = RuntimeError("end date in the future")
            err.response = {"Error": {"Code": "ValidationException"}}
            raise err
        return copy.deepcopy(self.pages[req.get("NextPageToken")])


CE_PAGES = {
    None: {
        "ResultsByTime": [
            {"TimePeriod": {"Start": "2026-01-01", "End": "2026-02-01"},
             "Groups": [{"Keys": ["Amazon Simple Storage Service", "NoInstanceType"],
                         "Metrics": {"UnblendedCost": {"Amount": "40.0"}}}]},
            {"TimePeriod": {"Start": "2026-03-01", "End": "2026-03-11"},
             "Groups": [{"Keys": ["Amazon Elastic Compute Cloud - Compute", "g6e.2xlarge"],
                         "Metrics": {"UnblendedCost": {"Amount": "25.5"}}}]},
        ],
        "NextPageToken": "p2",
    },
    "p2": {
        "ResultsByTime": [
            {"TimePeriod": {"Start": "2026-03-01", "End": "2026-03-11"},
             "Groups": [{"Keys": ["Amazon Bedrock", "NoInstanceType"],
                         "Metrics": {"UnblendedCost": {"Amount": "4.5"}}},
                        {"Keys": ["Amazon Simple Storage Service", "NoInstanceType"],
                         "Metrics": {"UnblendedCost": {"Amount": "3.25"}}}]},
        ],
    },
}


def test_ce_request_matches_cli_args():
    req = aws_billing.ce_request("2026-01-01", "2026-03-11", gross=True,
                                 group_by=("SERVICE", "INSTANCE_TYPE"), next_page_token="t")
    assert req["Filter"] == aws_billing.GROSS_FILTER
    assert req["GroupBy"] == [{"Type": "DIMENSION", "Key": "SERVICE"},
                              {"Type": "DIMENSION", "Key": "INSTANCE_TYPE"}]
    assert req["NextPageToken"] == "t" and req["Metrics"] == ["UnblendedCost"]
    net = aws_billing.ce_request("2026-01-01", "2026-03-11", gross=False)
    assert "Filter" not in net and "GroupBy" not in net and "NextPageToken" not in net

    seen = []

    def fake_run_aws(profile, args, region=None, **kw):
        seen.append((profile, region, args))
        return {"ResultsByTime": []}

    import financial_authority.aws_billing as ab
    orig = ab.run_aws
    ab.run_aws = fake_run_aws
    try:
        aws_billing.cli_ce_query("prof")(**req)
    finally:
        ab.run_aws = orig
    prof, region, args = seen[0]
    assert (prof, region) == ("prof", "us-east-1")
    assert args == aws_billing.ce_args("2026-01-01", "2026-03-11", True,
                                       ["SERVICE", "INSTANCE_TYPE"], "MONTHLY", "t")


def test_boto3_backfill_paginates_classifies_and_falls_back_on_end_date():
    p = overlay_policy()
    p["classification_rules"] = [
        {"match": "Amazon Bedrock", "category": "inference", "sub_kind": "bedrock"},
        {"match": "Amazon Simple Storage Service", "category": "other_services"},
    ]
    today = T0.date()
    client = FakeCeClient(CE_PAGES, reject_end=(today + timedelta(days=1)).isoformat())
    out = aws_billing.backfill_periods(None, today, p, ce_query=aws_billing.boto3_ce_query(client=client))
    # first request rejected for tomorrow's exclusive end, retried with today, then paginated
    ends = [r["TimePeriod"]["End"] for r in client.requests]
    assert ends == ["2026-03-11", "2026-03-10", "2026-03-10"]
    assert client.requests[2]["NextPageToken"] == "p2"
    assert all(r["Filter"] == aws_billing.GROSS_FILTER for r in client.requests)
    mtd = out["mtd"]
    assert mtd["gpu_usd"] == pytest.approx(25.5) and mtd["bedrock_usd"] == pytest.approx(4.5)
    assert mtd["inference_usd"] == pytest.approx(30.0)
    assert mtd["other_services_usd"] == pytest.approx(3.25)
    assert out["prior_ytd_usd"] == pytest.approx(40.0)
    assert out["ytd_total_usd"] == pytest.approx(73.25)


def test_boto3_query_errors_surface_as_aws_cli_error():
    class Broken:
        def get_cost_and_usage(self, **req):
            err = RuntimeError("denied")
            err.response = {"Error": {"Code": "AccessDeniedException"}}
            raise err

    with pytest.raises(spot.AwsCliError, match="AccessDeniedException"):
        aws_billing.backfill_periods(None, T0.date(), overlay_policy(),
                                     ce_query=aws_billing.boto3_ce_query(client=Broken()))
    class Timeout:
        def get_cost_and_usage(self, **req):
            err = RuntimeError("read timeout")
            err.response = None  # botocore network errors carry no response
            raise err

    with pytest.raises(spot.AwsCliError, match="RuntimeError"):
        aws_billing.boto3_ce_query(client=Timeout())(**aws_billing.ce_request("2026-03-01", "2026-03-10"))
    with pytest.raises(ValueError):
        aws_billing.backfill_periods(None, T0.date(), overlay_policy())


def test_reconcile_with_ce_query_writes_dynamo_counters_without_profile():
    p = overlay_policy()
    p["classification_rules"] = [{"match": "Amazon Bedrock", "category": "inference", "sub_kind": "bedrock"}]
    p["accounts"]["beta"].pop("aws_profile")
    db = FakeDynamo()
    led = DynamoLedger(p, client=db, clock=lambda: T0)
    with pytest.raises(ValueError):
        aws_billing.reconcile_account_from_aws(led, "beta", observed_at=T0)
    summary = aws_billing.reconcile_account_from_aws(
        led, "beta", observed_at=T0, ce_query=aws_billing.boto3_ce_query(client=FakeCeClient(CE_PAGES)))
    assert summary["mtd"]["total_usd"] == pytest.approx(33.25)

    def counter(pk):
        return int(db.items[(pk, "counter")]["actual_exposure"]["N"])

    assert counter("beta#2026-03#inference") == 30_000_000
    assert counter("beta#2026-03#other_services") == 3_250_000
    assert counter("beta#2026-03#monthly_total") == 33_250_000
    assert counter("beta#2026#annual_total") == 73_250_000
    meta = db.items[("meta#reconciled#beta", "meta")]
    assert meta["policy_hash"]["S"] == pol.policy_hash(p)
    assert meta["reconciled_at"]["S"].startswith("2026-03-10T12:00:00")
    assert led.freshness("beta")["fresh"]


def test_assume_role_session_passes_external_id(monkeypatch):
    import types

    calls = {}

    class FakeSession:
        def __init__(self, **creds):
            calls.setdefault("sessions", []).append(creds)

        def client(self, name, **kw):
            assert name == "sts"

            class Sts:
                def assume_role(self, **params):
                    calls["assume"] = params
                    return {"Credentials": {"AccessKeyId": "AKIA", "SecretAccessKey": "s",
                                            "SessionToken": "t"}}
            return Sts()

    fake = types.ModuleType("boto3")
    fake.session = types.SimpleNamespace(Session=FakeSession)
    monkeypatch.setitem(sys.modules, "boto3", fake)
    aws_billing.assume_role_session("arn:aws:iam::210987654321:role/controller",
                                    external_id="ext-1", session_name="s1")
    assert calls["assume"] == {"RoleArn": "arn:aws:iam::210987654321:role/controller",
                               "RoleSessionName": "s1", "DurationSeconds": 900, "ExternalId": "ext-1"}
    assert calls["sessions"][-1] == {"aws_access_key_id": "AKIA", "aws_secret_access_key": "s",
                                     "aws_session_token": "t"}


def test_json_policy_loads_without_yaml_and_keeps_hash(tmp_path, monkeypatch):
    import yaml

    p = overlay_policy()
    yml = tmp_path / "p.yaml"
    yml.write_text(yaml.safe_dump(p), encoding="utf-8")
    js = tmp_path / "p.json"
    js.write_text(json.dumps(pol.load_policy(yml), default=str), encoding="utf-8")
    monkeypatch.setitem(sys.modules, "yaml", None)  # any yaml import now fails
    assert pol.policy_hash(pol.load_policy(js)) == pol.policy_hash(p)
