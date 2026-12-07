"""Finance dashboard: JSON snapshot and static HTML."""
from __future__ import annotations

import html
import json
import os
from pathlib import Path
from typing import Any

from .ledger import CATEGORIES, Ledger, iso


def runtime_dir() -> Path:
    base = os.environ.get("LOCALAPPDATA")
    root = Path(base) / "AgentHub" / "runtime" if base else Path.home() / ".agenthub" / "runtime"
    return root


def _attributable_envelope_usd(env: dict[str, Any]) -> float:
    return float(
        env.get("incurred_usd", 0.0)
        + env.get("unreported_incurred_estimate_usd", 0.0)
        + env.get("outstanding_reservations_usd", 0.0)
    )


def build_dashboard(ledger: Ledger, log_limit: int = 25) -> dict[str, Any]:
    policy = ledger.policy
    accounts, envelopes, annual, freshness = {}, [], [], {}
    liabilities = 0.0
    for name in policy["accounts"]:
        st = ledger.status(name)
        accounts[name] = st
        for cat in CATEGORIES:
            e = st["envelopes"][cat]
            envelopes.append({"account": name, "category": cat, **e})
        annual.append({"account": name, **st["envelopes"]["annual_total"]})
        freshness[name] = st["freshness"]
        liabilities += sum(st["envelopes"][c]["outstanding_reservations_usd"] for c in CATEGORIES)
    split = ledger.inference_split(None)
    target = dict(policy["allocation"]["target_share"])
    flexible_split: dict[str, Any] = {
        "target_share": target,
        "actual_gpu_share": split["gpu_share"],
        "actual_bedrock_share": split["bedrock_share"],
    }
    if set(target) == {"gpu", "bedrock"}:
        flexible_split["actual_share"] = {
            "gpu": split["gpu_share"],
            "bedrock": split["bedrock_share"],
        }
    else:
        by_account_usd = {
            name: (_attributable_envelope_usd(accounts[name]["envelopes"]["monthly_total"])
                   if name in accounts else 0.0)
            for name in target
        }
        by_account_inf_usd = {
            name: (_attributable_envelope_usd(accounts[name]["envelopes"]["inference"])
                   if name in accounts else 0.0)
            for name in target
        }
        tot = sum(by_account_usd.values())
        inf_tot = sum(by_account_inf_usd.values())
        flexible_split["by_account_usd"] = by_account_usd
        flexible_split["by_account_inference_usd"] = by_account_inf_usd
        flexible_split["actual_share"] = {
            name: (by_account_usd[name] / tot if tot > 0 else 0.0) for name in target
        }
        flexible_split["actual_inference_share"] = {
            name: (by_account_inf_usd[name] / inf_tot if inf_tot > 0 else 0.0) for name in target
        }
    return {
        "generated_at": iso(ledger.now()),
        "period": ledger.period(),
        "monthly_envelopes": envelopes,
        "annual_ceilings": annual,
        "remaining_authorization_usd": {
            f"{e['account']}/{e['category']}": e["available_usd"] for e in envelopes},
        "liabilities_usd": liabilities,
        "freshness": freshness,
        "inference_split": split,
        "flexible_split": flexible_split,
        "active_leases": ledger.active_leases(),
        "admission_log": ledger.admission_log(log_limit),
    }


def _table(headers: list[str], rows: list[list[Any]]) -> str:
    th = "".join(f"<th>{html.escape(h)}</th>" for h in headers)
    body = "".join("<tr>" + "".join(f"<td>{html.escape(str(c))}</td>" for c in r) + "</tr>" for r in rows)
    return f"<table><tr>{th}</tr>{body}</table>"


def render_html(d: dict[str, Any]) -> str:
    env = _table(["account", "category", "ceiling", "incurred", "estimate", "reserved",
                  "unclassified", "available"],
                 [[e["account"], e["category"], e["ceiling_usd"], e["incurred_usd"],
                   e["unreported_incurred_estimate_usd"], e["outstanding_reservations_usd"],
                   e["unclassified_exposure_usd"], round(e["available_usd"], 2)]
                  for e in d["monthly_envelopes"]])
    ann = _table(["account", "ceiling", "incurred", "available"],
                 [[a["account"], a["ceiling_usd"], a["incurred_usd"], round(a["available_usd"], 2)]
                  for a in d["annual_ceilings"]])
    fresh = _table(["account", "last reconciled", "age s", "fresh"],
                   [[k, v["last_reconciled_at"], v["age_seconds"], v["fresh"]]
                    for k, v in d["freshness"].items()])
    s, f = d["inference_split"], d["flexible_split"]
    target_map = f.get("target_share") or {}
    actual_map = f.get("actual_share")
    if not isinstance(actual_map, dict):
        actual_map = {
            "gpu": f.get("actual_gpu_share", 0.0),
            "bedrock": f.get("actual_bedrock_share", 0.0),
        }
    target_txt = ", ".join(f"{html.escape(str(k))} {float(v):.0%}" for k, v in target_map.items())
    actual_txt = ", ".join(
        f"{html.escape(str(k))} {float(actual_map.get(k, 0.0)):.0%}" for k in target_map
    )
    split = (f"<p>GPU ${s['gpu_usd']:.2f} / Bedrock ${s['bedrock_usd']:.2f}. "
             f"Target {target_txt}; actual {actual_txt}.</p>")
    leases = _table(["reservation", "account", "category", "usd", "expires"],
                    [[x["reservation_id"], x["account"], x["category"], x["amount_usd"], x["expires_at"]]
                     for x in d["active_leases"]])
    log = _table(["ts", "account", "category", "usd", "approved", "reasons"],
                 [[x["ts"], x["account"], x["category"], x["amount_usd"], x["approved"],
                   ",".join(x["reasons"])] for x in d["admission_log"]])
    return ("<!doctype html><html><head><meta charset='utf-8'><title>Finance dashboard</title>"
            "<style>body{font-family:sans-serif;margin:2em}table{border-collapse:collapse;margin:1em 0}"
            "td,th{border:1px solid #ccc;padding:4px 8px;text-align:right}</style></head><body>"
            f"<h1>Finance dashboard</h1><p>Period {d['period']} generated {d['generated_at']}. "
            f"Open liabilities ${d['liabilities_usd']:.2f}.</p>"
            f"<h2>Monthly envelopes</h2>{env}<h2>Annual ceilings</h2>{ann}"
            f"<h2>Freshness</h2>{fresh}<h2>Inference split</h2>{split}"
            f"<h2>Active leases</h2>{leases}<h2>Admission log</h2>{log}</body></html>")


def write_dashboard(d: dict[str, Any], out_dir: str | Path | None = None) -> tuple[Path, Path]:
    out = Path(out_dir) if out_dir else runtime_dir()
    out.mkdir(parents=True, exist_ok=True)
    jp, hp = out / "finance-dashboard.json", out / "finance-dashboard.html"
    jp.write_text(json.dumps(d, indent=2, default=str), encoding="utf-8")
    hp.write_text(render_html(d), encoding="utf-8")
    return jp, hp
