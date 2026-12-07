#!/usr/bin/env python3
"""AgentHub finance CLI. Exit codes: 0 ok, 1 error, 2 denied/violation."""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from datetime import date, datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "src"))

from financial_authority import policy as pol  # noqa: E402
from financial_authority import aws_billing, dashboard, router, spot  # noqa: E402
from financial_authority.ledger import DynamoLedger, Ledger  # noqa: E402

OK, ERR, DENIED = 0, 1, 2
DEFAULT_POLICY = Path(__file__).resolve().parent.parent / "registry" / "financial-policy.yaml"


def emit(args, payload, text=None):
    if args.json or text is None:
        print(json.dumps(payload, indent=2, default=str))
    else:
        print(text)


def ledger_path(args) -> str:
    if args.ledger:
        return args.ledger
    p = dashboard.runtime_dir()
    p.mkdir(parents=True, exist_ok=True)
    return str(p / "finance-ledger.sqlite")


def get_ledger(args) -> Ledger | DynamoLedger:
    policy = pol.require_valid(pol.load_policy(args.policy))
    if getattr(args, "backend", "sqlite") == "dynamodb":
        import boto3
        if getattr(args, "aws_profile", None):
            for k in spot.STRIPPED_ENV:
                os.environ.pop(k, None)
            sess = boto3.Session(profile_name=args.aws_profile, region_name=args.region)
        else:
            sess = boto3.Session(region_name=args.region)
        return DynamoLedger(policy, table=args.table, client=sess.client("dynamodb"))
    return Ledger(ledger_path(args), policy)


def cmd_policy(args):
    policy = pol.load_policy(args.policy)
    errs = pol.validate_policy(policy, live=args.live or args.action == "sync")
    if args.action == "validate" or errs:
        emit(args, {"valid": not errs, "errors": errs}, "policy valid" if not errs else "\n".join(errs))
        return DENIED if errs else OK
    # sync: record the validated policy hash into the ledger history
    info = {"hash": pol.policy_hash(policy), "dry_run": args.dry_run}
    if not args.dry_run:
        Ledger(ledger_path(args), policy).update_policy(policy)
    emit(args, info, f"policy synced {info['hash'][:12]}" + (" (dry run)" if args.dry_run else ""))
    return OK


def cmd_audit(args):
    policy = pol.load_policy(args.policy)
    errs = pol.validate_policy(policy, live=True)
    out = {"policy_errors": errs, "accounts": list(policy.get("accounts", {}))}
    if not errs:
        led = get_ledger(args)
        out["freshness"] = {a: led.freshness(a) for a in policy["accounts"]}
        if hasattr(led, "row_counts"):
            out["row_counts"] = led.row_counts()
    emit(args, out)
    return DENIED if errs else OK


def cmd_spot(args):
    policy = pol.require_valid(pol.load_policy(args.policy))
    result = {}
    for name, a in policy["accounts"].items():
        prof = a.get("aws_profile")
        for region in a["approved_regions"]:
            cmds = {"azs": spot.aws_command(prof or "<profile>", ["ec2", "describe-availability-zones"], region),
                    "quota": spot.aws_command(prof or "<profile>", ["service-quotas", "get-service-quota",
                                                                    "--service-code", "ec2", "--quota-code",
                                                                    spot.GPU_VCPU_QUOTA_CODE], region)}
            if args.dry_run or not prof:
                result[f"{name}/{region}"] = {"dry_run": True, "commands": cmds}
                continue
            result[f"{name}/{region}"] = {"azs": spot.describe_azs(prof, region),
                                          "quota_vcpus": spot.spot_quota(prof, region),
                                          "workers": len(spot.live_gpu_workers(prof, region))}
    emit(args, result)
    return OK


def cmd_inference(args):
    led = get_ledger(args)
    spec = json.loads(Path(args.task).read_text(encoding="utf-8"))
    task = router.Task(spec["task_id"], spec["project"], spec["allowed_accounts"],
                       frozenset(spec.get("required_capabilities", [])), spec.get("min_context", 0),
                       spec.get("data_class", "public"), spec.get("flexible", True),
                       approved_fallbacks=frozenset(spec.get("approved_fallbacks", [])))
    cands = []
    for c in spec["candidates"]:
        for k in ("capabilities", "data_permissions"):
            if k in c:
                c[k] = frozenset(c[k])
        cands.append(router.Candidate(**c))
    if args.dry_run:
        viable, rejected = router.filter_candidates(task, cands, led.policy)
        split = led.inference_split(None)
        split["by_account"] = {a: sum(v for k, v in led.inference_split(a).items() if k.endswith("_usd"))
                               for a in led.policy["accounts"]}
        ordered, pref = router.rank(task, viable, led.policy, split)
        emit(args, {"dry_run": True, "order": [c.id for c in ordered], "rejected": rejected,
                    "preferred_class": pref})
        return OK
    p = router.plan(task, cands, led)
    emit(args, {"approved": p.approved, "chosen": p.chosen.id if p.chosen else None,
                "reservation_id": p.decision.reservation_id if p.decision else None,
                "ranking": p.ranking, "rejected": p.rejected, "denials": p.denials,
                "fail_closed": p.fail_closed})
    return OK if p.approved else DENIED


def cmd_budget(args):
    led = get_ledger(args)
    if args.action == "status":
        targets = [args.account] if args.account else list(led.policy["accounts"])
        out = {a: led.status(a) for a in targets}
        emit(args, out)
        return OK
    targets = [args.account] if args.account else [
        name for name, a in led.policy["accounts"].items() if a.get("aws_profile")
    ]
    if args.dry_run:
        emit(args, {"dry_run": True, "would_reconcile": targets,
                    "mode": "aws_backfill" if (args.actual is None or args.backfill_aws) else "explicit"})
        return OK
    if args.actual is None or args.backfill_aws:
        obs = args.observed_at or datetime.now(timezone.utc)
        today = (datetime.fromisoformat(str(obs).replace("Z", "+00:00")).astimezone(timezone.utc).date()
                 if isinstance(obs, str) else obs.astimezone(timezone.utc).date())
        done = {}
        for name in targets:
            if not led.policy["accounts"][name].get("aws_profile"):
                continue
            done[name] = aws_billing.reconcile_account_from_aws(led, name, today=today, observed_at=obs)
        emit(args, done)
        return OK
    if not args.account or not args.category:
        raise ValueError("--account and --category are required when --actual is provided")
    led.reconcile_actual(args.account, args.month or led.period(), args.category, args.actual,
                         args.observed_at or datetime.now(timezone.utc))
    emit(args, {"reconciled": True}, "reconciled")
    return OK


def cmd_worker(args):
    path = Path(args.state)
    fleet = spot.WorkerFleet.from_json(json.loads(path.read_text())) if path.exists() else spot.WorkerFleet()
    now = time.time()
    try:
        if args.action == "request":
            fleet.request(args.request_id, args.pool, now)
        elif args.action == "advance":
            fleet.advance(args.request_id, args.to, now)
        elif args.action == "fail":
            fleet.fail(args.request_id, args.message or "", now)
        elif args.action == "observe":
            print(fleet.observe_instance(args.request_id, args.instance_id))
    except (spot.TransitionError, KeyError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return DENIED
    if not args.dry_run:
        path.write_text(json.dumps(fleet.to_json()), encoding="utf-8")
    emit(args, fleet.to_json())
    return OK


def cmd_benchmark(args):
    led = get_ledger(args)
    acct = next(iter(led.policy["accounts"]))
    led.touch_reconciled(acct)
    t0 = time.perf_counter()
    for i in range(args.n):
        led.reserve(acct, "inference", 0.01, f"bench-{time.time_ns()}-{i}", 60,
                    {"task_id": "bench", "project": "bench", "account": acct})
    dt = time.perf_counter() - t0
    emit(args, {"reservations": args.n, "seconds": round(dt, 4), "per_second": round(args.n / dt, 1)})
    return OK


def cmd_diagnose(args):
    problems = []
    try:
        policy = pol.load_policy(args.policy)
        problems += pol.validate_policy(policy, live=True)
        led = get_ledger(args)
        for a in policy["accounts"]:
            if not led.freshness(a)["fresh"]:
                problems.append(f"ledger stale for {a}; admissions fail closed")
    except Exception as exc:  # report, never raise
        problems.append(f"{type(exc).__name__}: {exc}")
    emit(args, {"healthy": not problems, "problems": problems})
    return DENIED if problems else OK


def cmd_dashboard(args):
    d = dashboard.build_dashboard(get_ledger(args))
    jp, hp = dashboard.write_dashboard(d, args.out)
    emit(args, {"json": str(jp), "html": str(hp)}, f"{jp}\n{hp}")
    return OK


def build_parser():
    ap = argparse.ArgumentParser(prog="agenthub-finance")
    ap.add_argument("--policy", default=str(DEFAULT_POLICY))
    ap.add_argument("--ledger")
    ap.add_argument("--backend", choices=["sqlite", "dynamodb"], default="sqlite")
    ap.add_argument("--table", default="agenthub-finance-ledger")
    ap.add_argument("--region", default="us-east-2")
    ap.add_argument("--aws-profile")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--json", action="store_true")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("audit").set_defaults(fn=cmd_audit)
    p = sub.add_parser("policy")
    p.add_argument("action", choices=["validate", "sync"])
    p.add_argument("--live", action="store_true")
    p.set_defaults(fn=cmd_policy)
    sub.add_parser("spot").set_defaults(fn=cmd_spot)
    p = sub.add_parser("inference")
    p.add_argument("action", choices=["plan"])
    p.add_argument("--task", required=True)
    p.set_defaults(fn=cmd_inference)
    p = sub.add_parser("budget")
    p.add_argument("action", choices=["status", "reconcile"])
    p.add_argument("--account")
    p.add_argument("--month")
    p.add_argument("--category")
    p.add_argument("--actual", type=float)
    p.add_argument("--observed-at")
    p.add_argument("--backfill-aws", action="store_true")
    p.set_defaults(fn=cmd_budget)
    p = sub.add_parser("worker")
    p.add_argument("action", choices=["request", "advance", "fail", "observe"])
    p.add_argument("--state", required=True)
    p.add_argument("--request-id", required=True)
    p.add_argument("--pool", default="default")
    p.add_argument("--to")
    p.add_argument("--message")
    p.add_argument("--instance-id")
    p.set_defaults(fn=cmd_worker)
    p = sub.add_parser("benchmark")
    p.add_argument("-n", type=int, default=200)
    p.set_defaults(fn=cmd_benchmark)
    sub.add_parser("diagnose").set_defaults(fn=cmd_diagnose)
    p = sub.add_parser("dashboard")
    p.add_argument("--out")
    p.set_defaults(fn=cmd_dashboard)
    return ap


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.fn(args)
    except pol.PolicyError as exc:
        print("policy error: " + "; ".join(exc.errors), file=sys.stderr)
        return DENIED
    except Exception as exc:
        print(f"error: {type(exc).__name__}: {exc}", file=sys.stderr)
        return ERR


if __name__ == "__main__":
    sys.exit(main())
