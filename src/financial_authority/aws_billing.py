"""Read-only AWS cost and budget queries (Cost Explorer, Budgets) and ledger backfill."""
from __future__ import annotations

import json
import re
from datetime import date, datetime, timedelta, timezone
from typing import Any, Callable

from . import policy as pol
from .ledger import Ledger, to_micro, usd
from .spot import AwsCliError, run_aws

GROSS_FILTER = {"Not": {"Dimensions": {"Key": "RECORD_TYPE", "Values": ["Credit", "Refund"]}}}
GPU_INSTANCE_RE = re.compile(r"^(?:ml\.)?(?:g\d|gr\d|p\d|inf\d|trn\d|dl\d)[a-z0-9-]*\.", re.IGNORECASE)


def month_start(d: date) -> str:
    return d.replace(day=1).isoformat()


def year_start(d: date) -> str:
    return d.replace(month=1, day=1).isoformat()


def is_gpu_instance_type(instance_type: str | None) -> bool:
    return bool(instance_type and GPU_INSTANCE_RE.match(instance_type.strip()))


def classify_cost_group(
    policy: dict[str, Any], service: str, instance_type: str | None = None
) -> tuple[str, str | None]:
    """Map a Cost Explorer (SERVICE, INSTANCE_TYPE) pair to (category, sub_kind)."""
    svc = (service or "").strip()
    inst = (instance_type or "").strip()
    if is_gpu_instance_type(inst):
        return "inference", "gpu"
    if "bedrock" in svc.lower():
        return "inference", "bedrock"
    probe = svc if not inst or inst == "NoInstanceType" else f"{svc} {inst}"
    matched = pol.suggest_category(policy, probe)
    if matched is not None:
        cat, sub = matched
        if cat == "inference" and sub is None:
            sub = "bedrock" if "bedrock" in svc.lower() else "gpu"
        return cat, sub
    return "other_services", None


def ce_args(
    start: str,
    end: str,
    gross: bool = True,
    group_by: str | list[str] | tuple[str, ...] | None = None,
    granularity: str = "MONTHLY",
    next_page_token: str | None = None,
) -> list[str]:
    args = ["ce", "get-cost-and-usage", "--time-period", f"Start={start},End={end}",
            "--granularity", granularity, "--metrics", "UnblendedCost"]
    if gross:
        args += ["--filter", json.dumps(GROSS_FILTER)]
    if group_by:
        dims = [group_by] if isinstance(group_by, str) else list(group_by)
        args += ["--group-by", *[f"Type=DIMENSION,Key={d}" for d in dims]]
    if next_page_token:
        args += ["--next-page-token", next_page_token]
    return args


# A Cost Explorer query takes GetCostAndUsage keyword arguments (the boto3 / API
# shape) and returns the response dict. The workstation uses the AWS CLI with a
# named profile; in-cloud callers (Lambda) use boto3 with role credentials.
CeQuery = Callable[..., dict[str, Any]]


def ce_request(
    start: str,
    end: str,
    gross: bool = True,
    group_by: str | list[str] | tuple[str, ...] | None = None,
    granularity: str = "MONTHLY",
    next_page_token: str | None = None,
) -> dict[str, Any]:
    """GetCostAndUsage keyword arguments equivalent to `ce_args`."""
    req: dict[str, Any] = {
        "TimePeriod": {"Start": start, "End": end},
        "Granularity": granularity,
        "Metrics": ["UnblendedCost"],
    }
    if gross:
        req["Filter"] = GROSS_FILTER
    if group_by:
        dims = [group_by] if isinstance(group_by, str) else list(group_by)
        req["GroupBy"] = [{"Type": "DIMENSION", "Key": d} for d in dims]
    if next_page_token:
        req["NextPageToken"] = next_page_token
    return req


def cli_ce_query(profile: str, **kw) -> CeQuery:
    """Cost Explorer through the AWS CLI with a named profile (workstation path)."""

    def query(**req: Any) -> dict[str, Any]:
        group_by = [g["Key"] for g in req.get("GroupBy", [])] or None
        args = ce_args(
            req["TimePeriod"]["Start"],
            req["TimePeriod"]["End"],
            gross="Filter" in req,
            group_by=group_by,
            granularity=req.get("Granularity", "MONTHLY"),
            next_page_token=req.get("NextPageToken"),
        )
        return run_aws(profile, args, "us-east-1", **kw)

    return query


def boto3_ce_query(client: Any = None, session: Any = None) -> CeQuery:
    """Cost Explorer through boto3 (Lambda path). Errors surface as AwsCliError so
    callers share one failure type with the CLI path."""
    if client is None:
        if session is None:
            import boto3  # lazy: optional dependency

            session = boto3.session.Session()
        client = session.client("ce", region_name="us-east-1")

    def query(**req: Any) -> dict[str, Any]:
        try:
            return client.get_cost_and_usage(**req)
        except Exception as exc:  # botocore ClientError / BotoCoreError
            # botocore ClientError carries .response; network/endpoint errors may carry None.
            err = (getattr(exc, "response", None) or {}).get("Error") or {}
            code = err.get("Code") or type(exc).__name__
            raise AwsCliError(f"ce get-cost-and-usage failed: {code}", 1, str(exc)[-500:]) from exc

    return query


def assume_role_session(
    role_arn: str,
    session_name: str = "agenthub-finance-reconciler",
    external_id: str | None = None,
    base_session: Any = None,
    duration_seconds: int = 900,
) -> Any:
    """boto3 Session with temporary credentials from STS AssumeRole."""
    import boto3  # lazy: optional dependency

    base = base_session or boto3.session.Session()
    params: dict[str, Any] = {
        "RoleArn": role_arn,
        "RoleSessionName": session_name,
        "DurationSeconds": duration_seconds,
    }
    if external_id:
        params["ExternalId"] = external_id
    creds = base.client("sts").assume_role(**params)["Credentials"]
    return boto3.session.Session(
        aws_access_key_id=creds["AccessKeyId"],
        aws_secret_access_key=creds["SecretAccessKey"],
        aws_session_token=creds["SessionToken"],
    )


def total_cost(response: dict[str, Any]) -> float:
    """Sum UnblendedCost over all result periods and groups."""
    total = 0.0
    for r in response.get("ResultsByTime", []):
        if r.get("Groups"):
            total += sum(float(g["Metrics"]["UnblendedCost"]["Amount"]) for g in r["Groups"])
        else:
            total += float(r.get("Total", {}).get("UnblendedCost", {}).get("Amount", 0.0))
    return total


def cost_by_service(response: dict[str, Any]) -> dict[str, float]:
    out: dict[str, float] = {}
    for r in response.get("ResultsByTime", []):
        for g in r.get("Groups", []):
            k = g["Keys"][0]
            out[k] = out.get(k, 0.0) + float(g["Metrics"]["UnblendedCost"]["Amount"])
    return out


def mtd_ytd(profile: str, today: date, **kw) -> dict[str, float]:
    """Gross-before-credits and net-after-credits for month-to-date and year-to-date."""
    end = today.isoformat()
    out = {}
    for label, start in (("mtd", month_start(today)), ("ytd", year_start(today))):
        if start == end:  # Cost Explorer rejects empty ranges on the first day
            out[f"{label}_gross_usd"] = out[f"{label}_net_usd"] = 0.0
            continue
        out[f"{label}_gross_usd"] = total_cost(run_aws(profile, ce_args(start, end, True), "us-east-1", **kw))
        out[f"{label}_net_usd"] = total_cost(run_aws(profile, ce_args(start, end, False), "us-east-1", **kw))
    return out


def _empty_bucket() -> dict[str, float]:
    return {"inference_usd": 0.0, "gpu_usd": 0.0, "bedrock_usd": 0.0, "other_services_usd": 0.0}


def backfill_periods(
    profile: str | None,
    today: date,
    policy: dict[str, Any],
    ce_query: CeQuery | None = None,
    **kw,
) -> dict[str, Any]:
    """Fetch YTD monthly Cost Explorer spend grouped by SERVICE + INSTANCE_TYPE.

    Splits GPU EC2 / SageMaker / Bedrock into `inference` (with `gpu` vs `bedrock`
    breakdown) and non-GPU EC2 / ordinary AWS services into `other_services` across
    both current MTD and prior YTD months so monthly and annual ceilings reflect
    real incurred spend. `ce_query` overrides the default CLI-with-profile query.
    """
    if ce_query is None:
        if not profile:
            raise ValueError("backfill_periods needs an aws profile or a ce_query")
        ce_query = cli_ce_query(profile, **kw)
    gross = policy.get("cost_basis") != "net_after_credits"
    current_month = today.strftime("%Y-%m")
    start = year_start(today)
    end_excl = (today + timedelta(days=1)).isoformat()

    periods: dict[str, dict[str, float]] = {current_month: _empty_bucket()}
    by_service_mtd: dict[str, float] = {}
    token: str | None = None
    query_end = end_excl

    while True:
        try:
            resp = ce_query(
                **ce_request(
                    start,
                    query_end,
                    gross=gross,
                    group_by=("SERVICE", "INSTANCE_TYPE"),
                    granularity="MONTHLY",
                    next_page_token=token,
                )
            )
        except AwsCliError:
            # Fallback if a mock or clock rejects tomorrow's exclusive end date.
            if token is None and query_end == end_excl and start < today.isoformat():
                query_end = today.isoformat()
                continue
            raise

        for r in resp.get("ResultsByTime", []):
            p_month = str(r.get("TimePeriod", {}).get("Start", current_month))[:7]
            bucket = periods.setdefault(p_month, _empty_bucket())
            groups = r.get("Groups") or []
            if not groups:
                amt = float(r.get("Total", {}).get("UnblendedCost", {}).get("Amount", 0.0))
                if amt:
                    bucket["other_services_usd"] += amt
                continue
            for g in groups:
                keys = g.get("Keys") or [""]
                svc = keys[0] if len(keys) >= 1 else ""
                inst = keys[1] if len(keys) >= 2 else "NoInstanceType"
                amt = float(g["Metrics"]["UnblendedCost"]["Amount"])
                if p_month == current_month and amt:
                    by_service_mtd[svc] = by_service_mtd.get(svc, 0.0) + amt
                cat, sub = classify_cost_group(policy, svc, inst)
                if cat == "inference":
                    bucket["inference_usd"] += amt
                    if sub == "bedrock":
                        bucket["bedrock_usd"] += amt
                    else:
                        bucket["gpu_usd"] += amt
                else:
                    bucket["other_services_usd"] += amt

        token = resp.get("NextPageToken")
        if not token:
            break

    for p_month, b in periods.items():
        gpu_m = to_micro(max(0.0, b["gpu_usd"]))
        bed_m = to_micro(max(0.0, b["bedrock_usd"]))
        oth_m = to_micro(max(0.0, b["other_services_usd"]))
        b["gpu_usd"] = usd(gpu_m)
        b["bedrock_usd"] = usd(bed_m)
        b["inference_usd"] = usd(gpu_m + bed_m)
        b["other_services_usd"] = usd(oth_m)

    mtd = periods[current_month]
    mtd_total = round(mtd["inference_usd"] + mtd["other_services_usd"], 6)
    prior_ytd = round(
        sum(
            b["inference_usd"] + b["other_services_usd"]
            for m, b in periods.items()
            if m < current_month and m[:4] == current_month[:4]
        ),
        6,
    )
    return {
        "current_month": current_month,
        "cost_basis_gross": gross,
        "mtd": {**mtd, "total_usd": mtd_total},
        "prior_ytd_usd": prior_ytd,
        "ytd_total_usd": round(prior_ytd + mtd_total, 6),
        "periods": dict(sorted(periods.items())),
        "by_service_mtd": dict(sorted(by_service_mtd.items(), key=lambda kv: -kv[1])),
    }


def reconcile_account_from_aws(
    ledger: Ledger,
    account: str,
    today: date | None = None,
    observed_at: datetime | str | None = None,
    ce_lag_hours: float | None = None,
    ce_query: CeQuery | None = None,
    **kw,
) -> dict[str, Any]:
    """Backfill MTD and prior YTD Cost Explorer actuals into the ledger for one account.

    Without `ce_query` the account's `aws_profile` is used through the AWS CLI.
    """
    acct_cfg = ledger.policy["accounts"][account]
    prof = acct_cfg.get("aws_profile")
    if ce_query is None and not prof:
        raise ValueError(f"account {account!r} has no aws_profile configured")
    obs = observed_at or ledger.now()
    obs_dt = datetime.fromisoformat(obs.replace("Z", "+00:00")) if isinstance(obs, str) else obs
    obs_utc = obs_dt.astimezone(timezone.utc)
    day = today or obs_utc.date()
    lag_hours = (
        float(ledger.policy.get("reconciliation", {}).get("cost_explorer_lag_hours", 24.0))
        if ce_lag_hours is None
        else float(ce_lag_hours)
    )
    supersede_before = obs_utc - timedelta(hours=lag_hours)
    summary = backfill_periods(prof, day, ledger.policy, ce_query=ce_query, **kw)
    if hasattr(ledger, "backfill_from_counters"):
        mtd = summary["mtd"]
        ledger.backfill_from_counters(
            account,
            {"inference": mtd["inference_usd"], "other_services": mtd["other_services_usd"]},
            ytd_total_usd=summary["ytd_total_usd"],
            observed_at=obs_dt,
            period=summary["current_month"],
            inference_breakdown={"gpu": mtd["gpu_usd"], "bedrock": mtd["bedrock_usd"]},
        )
        return summary
    for period_month, bucket in summary["periods"].items():
        ledger.reconcile_actual(
            account,
            period_month,
            "inference",
            bucket["inference_usd"],
            obs_dt,
            breakdown={"gpu": bucket["gpu_usd"], "bedrock": bucket["bedrock_usd"]},
            supersede_before=supersede_before,
        )
        ledger.reconcile_actual(
            account,
            period_month,
            "other_services",
            bucket["other_services_usd"],
            obs_dt,
            supersede_before=supersede_before,
        )
    return summary


def describe_budgets(profile: str, account_id: str, **kw) -> list[dict[str, Any]]:
    r = run_aws(profile, ["budgets", "describe-budgets", "--account-id", account_id], "us-east-1", **kw)
    return r.get("Budgets", [])
