"""Authoritative financial admission and reservation ledger.

Invariant enforced for every monthly category, monthly account total, annual
account total and optional sub-budget:

    available = ceiling - incurred - unreported_incurred_estimate
                - outstanding_future_reservations - safety_allowance
                - unclassified_exposure

Amounts are stored as integer micro-USD so concurrent arithmetic is exact.
SQLite uses BEGIN IMMEDIATE so threads and processes serialise on the last dollar.
"""
from __future__ import annotations

import json
import math
import sqlite3
import uuid
from dataclasses import dataclass, field, asdict
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, Callable

from . import policy as pol

MICRO = 1_000_000
CATEGORIES = ("inference", "other_services")
SUB_KINDS = ("gpu", "bedrock")
OVERRIDE_KEYS = ("ceiling_override", "raise_ceiling", "override_rules",
                 "budget_override", "policy_override", "bypass_ledger")
ACTIVE = ("reserved", "estimate", "actual", "unclassified")


def to_micro(x: Any) -> int:
    return int((Decimal(str(x)) * MICRO).to_integral_value())


def usd(m: int) -> float:
    return m / MICRO


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def parse_iso(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00")).astimezone(timezone.utc)


class PermissionDenied(PermissionError):
    pass


@dataclass
class Decision:
    approved: bool
    reservation_id: str | None = None
    reasons: list[dict[str, Any]] = field(default_factory=list)
    account: str | None = None
    category: str | None = None
    amount_usd: float = 0.0
    idempotent_replay: bool = False

    @property
    def codes(self) -> list[str]:
        return [r["code"] for r in self.reasons]

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _deny(code: str, detail: str = "", **extra: Any) -> dict[str, Any]:
    return {"code": code, "detail": detail, **extra}


SCHEMA = """
CREATE TABLE IF NOT EXISTS items(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT UNIQUE NOT NULL,
  account TEXT NOT NULL, period TEXT NOT NULL,
  category TEXT, sub TEXT, state TEXT NOT NULL,
  amount INTEGER NOT NULL, key TEXT, task_id TEXT, project TEXT,
  created_at TEXT NOT NULL, expires_at TEXT, candidates TEXT, sub_budget TEXT, note TEXT);
CREATE INDEX IF NOT EXISTS ix_items_acct ON items(account, period, state);
CREATE UNIQUE INDEX IF NOT EXISTS ux_items_key ON items(account, key) WHERE key IS NOT NULL;
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS admissions(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, account TEXT, category TEXT,
  amount INTEGER, approved INTEGER, reasons TEXT, key TEXT, task_id TEXT, project TEXT);
CREATE TABLE IF NOT EXISTS history(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, event TEXT, detail TEXT);
"""


class Ledger:
    def __init__(self, path: str, policy: dict[str, Any],
                 clock: Callable[[], datetime] = utcnow):
        self.path = str(path)
        self.policy = policy
        self.clock = clock
        con = self._connect()
        try:
            con.executescript(SCHEMA)
        finally:
            con.close()

    # -- plumbing -----------------------------------------------------
    def _connect(self) -> sqlite3.Connection:
        con = sqlite3.connect(self.path, timeout=60, isolation_level=None)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA journal_mode=WAL")
        con.execute("PRAGMA busy_timeout=60000")
        return con

    def _txn(self):
        ledger = self

        class _T:
            def __enter__(self_inner):
                self_inner.con = ledger._connect()
                self_inner.con.execute("BEGIN IMMEDIATE")
                return self_inner.con

            def __exit__(self_inner, et, ev, tb):
                try:
                    self_inner.con.execute("ROLLBACK" if et else "COMMIT")
                finally:
                    self_inner.con.close()
                return False
        return _T()

    def now(self) -> datetime:
        return self.clock().astimezone(timezone.utc)

    def period(self, dt: datetime | None = None) -> str:
        return (dt or self.now()).strftime("%Y-%m")

    def _expire(self, con: sqlite3.Connection) -> None:
        con.execute("UPDATE items SET state='expired' WHERE state='reserved' "
                    "AND expires_at IS NOT NULL AND expires_at<=?", (iso(self.now()),))

    def _log(self, con, event: str, detail: dict[str, Any]) -> None:
        con.execute("INSERT INTO history(ts,event,detail) VALUES(?,?,?)",
                    (iso(self.now()), event, json.dumps(detail, sort_keys=True, default=str)))

    def update_policy(self, new_policy: dict[str, Any], caller_role: str = "controller") -> None:
        """Swap policy; counters live in storage so they are preserved."""
        self._require_controller(caller_role, "update_policy")
        pol.require_valid(new_policy)
        with self._txn() as c:
            self._log(c, "policy_update", {"hash": pol.policy_hash(new_policy)})
        self.policy = new_policy

    @staticmethod
    def _require_controller(role: str, op: str) -> None:
        if role != "controller":
            raise PermissionDenied(f"{op} requires the controller role (got {role!r})")

    # -- exposure -----------------------------------------------------
    def _rows(self, con, account: str, period: str, annual: bool) -> list[sqlite3.Row]:
        if annual:
            year = period[:4]
            return con.execute(
                "SELECT * FROM items WHERE account=? AND ((substr(period,1,4)=? AND state IN "
                "('reserved','estimate','actual','unclassified')) OR "
                "(substr(period,1,4)<? AND state='reserved'))", (account, year, year)).fetchall()
        return con.execute(
            "SELECT * FROM items WHERE account=? AND ((period=? AND state IN "
            "('reserved','estimate','actual','unclassified')) OR (period<? AND state='reserved'))",
            (account, period, period)).fetchall()

    @staticmethod
    def _sum(rows, category: str | None = None, sub_budget: str | None = None) -> dict[str, int]:
        out = {"actual": 0, "estimate": 0, "reserved": 0, "unclassified": 0}
        for r in rows:
            if sub_budget is not None and r["sub_budget"] != sub_budget:
                continue
            if r["state"] == "unclassified":
                cands = json.loads(r["candidates"] or "[]")
                if category is None or category in cands:
                    out["unclassified"] += r["amount"]
            elif category is None or r["category"] == category:
                out[r["state"]] += r["amount"]
        return out

    def _envelope(self, ceiling: float, parts: dict[str, int], safety: float) -> dict[str, Any]:
        c, s = to_micro(ceiling), to_micro(safety)
        used = sum(parts.values())
        return {
            "ceiling_usd": ceiling, "incurred_usd": usd(parts["actual"]),
            "unreported_incurred_estimate_usd": usd(parts["estimate"]),
            "outstanding_reservations_usd": usd(parts["reserved"]),
            "unclassified_exposure_usd": usd(parts["unclassified"]),
            "safety_allowance_usd": safety, "available_usd": usd(c - used - s),
            "_available_micro": c - used - s,
        }

    def _envelopes(self, con, account: str, period: str, sub_budget: str | None = None):
        p = self.policy
        ce = pol.ceilings(p, account)
        sf = lambda scope: pol.safety_allowance(p, account, scope)  # noqa: E731
        mrows = self._rows(con, account, period, annual=False)
        arows = self._rows(con, account, period, annual=True)
        env = {cat: self._envelope(ce[cat], self._sum(mrows, cat), sf(cat)) for cat in CATEGORIES}
        env["monthly_total"] = self._envelope(ce["monthly_total"], self._sum(mrows), sf("total"))
        env["annual_total"] = self._envelope(ce["annual_total"], self._sum(arows), sf("total"))
        sb = p["accounts"][account].get("sub_budgets") or {}
        if sub_budget and sub_budget in sb:
            env["sub_budget:" + sub_budget] = self._envelope(
                float(sb[sub_budget]), self._sum(mrows, None, sub_budget), 0.0)
        return env

    # -- freshness ----------------------------------------------------
    def last_reconciled(self, account: str, con=None) -> datetime | None:
        own = con is None
        con = con or self._connect()
        try:
            r = con.execute("SELECT v FROM meta WHERE k=?", ("reconciled:" + account,)).fetchone()
            return parse_iso(r["v"]) if r else None
        finally:
            if own:
                con.close()

    def freshness(self, account: str) -> dict[str, Any]:
        last = self.last_reconciled(account)
        limit = pol.max_staleness(self.policy, account)
        age = None if last is None else (self.now() - last).total_seconds()
        return {"last_reconciled_at": iso(last) if last else None, "age_seconds": age,
                "max_staleness_seconds": limit, "fresh": age is not None and age <= limit}

    # -- admission ----------------------------------------------------
    def reserve(self, account: str, category: str, amount_usd: float, idempotency_key: str,
                ttl_seconds: int, caller_scope: dict[str, Any] | None,
                sub_kind: str | None = None, sub_budget: str | None = None) -> Decision:
        try:
            return self._reserve(account, category, amount_usd, idempotency_key,
                                 ttl_seconds, caller_scope, sub_kind, sub_budget)
        except (sqlite3.Error, OSError) as exc:  # fail closed
            return Decision(False, reasons=[_deny("ledger_unavailable", str(exc))],
                            account=account, category=category)

    def _reserve(self, account, category, amount_usd, key, ttl, scope, sub_kind, sub_budget):
        if category in SUB_KINDS:  # gpu / bedrock are slices of the inference pool
            sub_kind, category = category, "inference"
        scope = scope or {}
        reasons: list[dict[str, Any]] = []
        if account not in self.policy["accounts"]:
            reasons.append(_deny("unknown_account", account))
        if category not in CATEGORIES:
            reasons.append(_deny("unknown_category", str(category)))
        if sub_kind not in (None, *SUB_KINDS):
            reasons.append(_deny("unknown_sub_kind", str(sub_kind)))
        if category != "inference" and sub_kind:
            reasons.append(_deny("sub_kind_only_for_inference"))
        try:
            amt = to_micro(amount_usd)
            if amt <= 0 or not math.isfinite(float(amount_usd)):
                raise ValueError
        except (ValueError, ArithmeticError):
            reasons.append(_deny("invalid_amount", str(amount_usd)))
            amt = 0
        if not key:
            reasons.append(_deny("missing_idempotency_key"))
        if not isinstance(ttl, (int, float)) or ttl <= 0:
            reasons.append(_deny("invalid_ttl"))
        for f in ("task_id", "project", "account"):
            if not scope.get(f):
                reasons.append(_deny("missing_scope_field", f))
        if scope.get("account") and scope.get("account") != account:
            reasons.append(_deny("scope_account_mismatch", f"{scope.get('account')} != {account}"))
        if any(scope.get(k) for k in OVERRIDE_KEYS):
            reasons.append(_deny("ceiling_override_attempt",
                                 "callers cannot raise ceilings or override rules"))
        if reasons:
            return self._log_denied(account, category, amt, key, scope, reasons)

        with self._txn() as con:
            self._expire(con)
            prev = con.execute("SELECT * FROM items WHERE account=? AND key=?",
                               (account, key)).fetchone()
            if prev is not None:
                ok = prev["state"] in ("reserved", "estimate", "actual")
                return Decision(ok, prev["uid"] if ok else None,
                                [] if ok else [_deny("idempotent_key_not_active", prev["state"])],
                                account, prev["category"], usd(prev["amount"]), True)
            last = self.last_reconciled(account, con)
            if last is None:
                reasons.append(_deny("never_reconciled", "no billing reconciliation recorded"))
            else:
                age = (self.now() - last).total_seconds()
                limit = pol.max_staleness(self.policy, account)
                if age > limit:
                    reasons.append(_deny("stale_ledger", f"age {age:.0f}s > {limit}s"))
            period = self.period()
            env = self._envelopes(con, account, period, sub_budget)
            if sub_budget and "sub_budget:" + sub_budget not in env:
                reasons.append(_deny("unknown_sub_budget", sub_budget))
            checks = [category, "monthly_total", "annual_total"]
            if sub_budget:
                checks.append("sub_budget:" + sub_budget)
            for name in checks:
                e = env.get(name)
                if e and e["_available_micro"] < amt:
                    reasons.append(_deny("insufficient_" + name, f"available {e['available_usd']:.6f}"
                                         f" < requested {usd(amt):.6f}",
                                         available_usd=e["available_usd"]))
            ok = not reasons
            uid = None
            if ok:
                uid = "res-" + uuid.uuid4().hex
                exp = iso(self.now() + timedelta(seconds=ttl))
                con.execute(
                    "INSERT INTO items(uid,account,period,category,sub,state,amount,key,task_id,"
                    "project,created_at,expires_at,sub_budget) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (uid, account, period, category, sub_kind, "reserved", amt, key,
                     scope["task_id"], scope["project"], iso(self.now()), exp, sub_budget))
            self._admission(con, account, category, amt, ok, reasons, key, scope)
            return Decision(ok, uid, reasons, account, category, usd(amt))

    def _admission(self, con, account, category, amt, ok, reasons, key, scope):
        con.execute("INSERT INTO admissions(ts,account,category,amount,approved,reasons,key,task_id,"
                    "project) VALUES(?,?,?,?,?,?,?,?,?)",
                    (iso(self.now()), account, category, amt, int(ok),
                     json.dumps([r["code"] for r in reasons]), key,
                     scope.get("task_id"), scope.get("project")))

    def _log_denied(self, account, category, amt, key, scope, reasons) -> Decision:
        try:
            with self._txn() as con:
                self._admission(con, account, category, amt, False, reasons, key, scope)
        except sqlite3.Error:
            pass
        return Decision(False, reasons=reasons, account=account, category=category,
                        amount_usd=usd(amt))

    def release(self, reservation_id: str) -> bool:
        with self._txn() as con:
            cur = con.execute("UPDATE items SET state='released' WHERE uid=? AND state='reserved'",
                              (reservation_id,))
            return cur.rowcount == 1

    def settle(self, reservation_id: str, observed_usd: float) -> dict[str, Any]:
        """Move a reservation to unreported incurred estimate (replaces, never adds)."""
        obs = to_micro(observed_usd)
        if obs < 0:
            raise ValueError("observed_usd must be >= 0")
        with self._txn() as con:
            r = con.execute("SELECT * FROM items WHERE uid=?", (reservation_id,)).fetchone()
            if r is None:
                raise KeyError(reservation_id)
            if r["state"] == "estimate":
                return {"reservation_id": reservation_id, "state": "estimate",
                        "amount_usd": usd(r["amount"]), "idempotent_replay": True}
            if r["state"] not in ("reserved", "expired"):
                raise ValueError(f"cannot settle reservation in state {r['state']}")
            con.execute("UPDATE items SET state='estimate', amount=?, period=?, expires_at=NULL "
                        "WHERE uid=?", (obs, self.period(), reservation_id))
            self._log(con, "settle", {"uid": reservation_id, "observed_usd": observed_usd})
            return {"reservation_id": reservation_id, "state": "estimate",
                    "amount_usd": usd(obs), "idempotent_replay": False}

    def reconcile_actual(self, account: str, period_month: str, category: str, actual_usd: float,
                         observed_at: datetime | str, breakdown: dict[str, float] | None = None,
                         caller_role: str = "controller",
                         supersede_before: datetime | str | None = None) -> dict[str, Any]:
        """Replace estimates up to supersede_before (default observed_at) with billing actuals; keep history."""
        self._require_controller(caller_role, "reconcile_actual")
        if category not in CATEGORIES:
            raise ValueError(f"unknown category {category}")
        obs_dt = parse_iso(observed_at) if isinstance(observed_at, str) else observed_at
        sup_dt = (
            (parse_iso(supersede_before) if isinstance(supersede_before, str) else supersede_before)
            if supersede_before is not None
            else obs_dt
        )
        total = to_micro(actual_usd)
        parts: list[tuple[str | None, int]] = [(None, total)]
        if breakdown:
            parts = [(k, to_micro(v)) for k, v in breakdown.items()]
            parts_sum = sum(v for _, v in parts)
            if abs(parts_sum - total) > 2:
                raise ValueError("breakdown must sum to actual_usd")
            total = parts_sum
        with self._txn() as con:
            sup = con.execute(
                "UPDATE items SET state='superseded' WHERE account=? AND period=? AND category=? "
                "AND ((state='estimate' AND created_at<=?) OR state='actual')",
                (account, period_month, category, iso(sup_dt))).rowcount
            for sub, amt in parts:
                con.execute(
                    "INSERT INTO items(uid,account,period,category,sub,state,amount,created_at,note)"
                    " VALUES(?,?,?,?,?,?,?,?,?)",
                    ("act-" + uuid.uuid4().hex, account, period_month, category, sub, "actual",
                     amt, iso(obs_dt), "reconciled"))
            con.execute("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
                        ("reconciled:" + account, iso(self.now())))
            self._log(con, "reconcile", {"account": account, "period": period_month,
                                         "category": category, "actual_usd": actual_usd,
                                         "superseded_rows": sup})
        return {"superseded_rows": sup, "actual_usd": actual_usd}

    def touch_reconciled(self, account: str, caller_role: str = "controller") -> None:
        self._require_controller(caller_role, "touch_reconciled")
        with self._txn() as con:
            con.execute("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
                        ("reconciled:" + account, iso(self.now())))

    def record_unclassified(self, account: str, period_month: str, amount_usd: float,
                            candidate_categories: list[str],
                            caller_role: str = "controller") -> str:
        self._require_controller(caller_role, "record_unclassified")
        cands = list(candidate_categories)
        if not cands or any(c not in CATEGORIES for c in cands):
            raise ValueError("candidate_categories must be a non-empty subset of " + str(CATEGORIES))
        uid = "unc-" + uuid.uuid4().hex
        with self._txn() as con:
            con.execute("INSERT INTO items(uid,account,period,state,amount,created_at,candidates)"
                        " VALUES(?,?,?,?,?,?,?)",
                        (uid, account, period_month, "unclassified", to_micro(amount_usd),
                         iso(self.now()), json.dumps(cands)))
            self._log(con, "unclassified", {"uid": uid, "amount_usd": amount_usd})
        return uid

    def classify_spend(self, unclassified_id: str, target_category: str,
                       caller_role: str = "controller") -> dict[str, Any]:
        self._require_controller(caller_role, "classify_spend")
        with self._txn() as con:
            r = con.execute("SELECT * FROM items WHERE uid=?", (unclassified_id,)).fetchone()
            if r is None:
                raise KeyError(unclassified_id)
            if r["state"] != "unclassified":
                return {"uid": unclassified_id, "state": r["state"], "idempotent_replay": True}
            if target_category not in json.loads(r["candidates"]):
                raise ValueError("target_category is not a candidate category")
            con.execute("UPDATE items SET state='estimate', category=?, candidates=NULL WHERE uid=?",
                        (target_category, unclassified_id))
            self._log(con, "classify", {"uid": unclassified_id, "category": target_category})
        return {"uid": unclassified_id, "state": "estimate", "category": target_category,
                "idempotent_replay": False}

    # -- reporting ----------------------------------------------------
    def status(self, account: str, sub_budget: str | None = None) -> dict[str, Any]:
        with self._txn() as con:
            self._expire(con)
            env = self._envelopes(con, account, self.period(), sub_budget)
        for e in env.values():
            e.pop("_available_micro", None)
        return {"account": account, "period": self.period(), "envelopes": env,
                "freshness": self.freshness(account), "inference_split": self.inference_split(account)}

    def inference_split(self, account: str | None = None, include_reserved: bool = True,
                        period: str | None = None) -> dict[str, float]:
        period = period or self.period()
        states = ("estimate", "actual", "reserved") if include_reserved else ("estimate", "actual")
        con = self._connect()
        try:
            q = "SELECT sub, SUM(amount) s FROM items WHERE category='inference' AND period=? " \
                "AND state IN (%s)" % ",".join("?" * len(states))
            args: list[Any] = [period, *states]
            if account:
                q += " AND account=?"
                args.append(account)
            rows = con.execute(q + " GROUP BY sub", args).fetchall()
        finally:
            con.close()
        out = {"gpu_usd": 0.0, "bedrock_usd": 0.0, "unattributed_usd": 0.0}
        for r in rows:
            out[{"gpu": "gpu_usd", "bedrock": "bedrock_usd"}.get(r["sub"], "unattributed_usd")] += usd(r["s"])
        attributable = out["gpu_usd"] + out["bedrock_usd"]
        out["gpu_share"] = out["gpu_usd"] / attributable if attributable else 0.0
        out["bedrock_share"] = out["bedrock_usd"] / attributable if attributable else 0.0
        return out

    def active_leases(self, account: str | None = None) -> list[dict[str, Any]]:
        with self._txn() as con:
            self._expire(con)
            q = "SELECT * FROM items WHERE state='reserved'"
            args: list[Any] = []
            if account:
                q += " AND account=?"
                args.append(account)
            rows = con.execute(q, args).fetchall()
        return [{"reservation_id": r["uid"], "account": r["account"], "category": r["category"],
                 "sub": r["sub"], "amount_usd": usd(r["amount"]), "expires_at": r["expires_at"],
                 "task_id": r["task_id"], "project": r["project"]} for r in rows]

    def admission_log(self, limit: int = 50) -> list[dict[str, Any]]:
        con = self._connect()
        try:
            rows = con.execute("SELECT * FROM admissions ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
        finally:
            con.close()
        return [{"ts": r["ts"], "account": r["account"], "category": r["category"],
                 "amount_usd": usd(r["amount"] or 0), "approved": bool(r["approved"]),
                 "reasons": json.loads(r["reasons"]), "key": r["key"], "task_id": r["task_id"],
                 "project": r["project"]} for r in rows]

    def history(self) -> list[dict[str, Any]]:
        con = self._connect()
        try:
            return [dict(r) for r in con.execute("SELECT * FROM history ORDER BY id")]
        finally:
            con.close()

    def row_counts(self) -> dict[str, int]:
        con = self._connect()
        try:
            return {r["state"]: r["n"] for r in con.execute(
                "SELECT state, COUNT(*) n FROM items GROUP BY state")}
        finally:
            con.close()


def _ddb_int(val: Any) -> int:
    if isinstance(val, dict) and "N" in val:
        return int(Decimal(str(val["N"])))
    return int(Decimal(str(val)))


def _ddb_float(val: Any) -> float:
    if isinstance(val, dict) and "N" in val:
        return float(Decimal(str(val["N"])))
    return float(Decimal(str(val)))


class DynamoLedger:
    """Optional DynamoDB admission backend using TransactWriteItems.

    One counter item per envelope (pk account#period#scope, sk counter) holds exposure in
    micro-USD. A reservation is a single transaction: every counter update is
    conditional on exposure + amount <= effective limit, and the reservation
    record is conditional on idempotency-key absence. Either all envelopes
    admit or none change.
    """

    def __init__(self, policy: dict[str, Any], table: str = "agenthub-finance-ledger",
                 client: Any = None, clock: Callable[[], datetime] = utcnow):
        self.policy, self.table, self.clock = policy, table, clock
        if client is None:
            import boto3  # lazy: optional dependency
            client = boto3.client("dynamodb")
        self.client = client

    def now(self) -> datetime:
        return self.clock().astimezone(timezone.utc)

    def period(self, dt: datetime | None = None) -> str:
        return (dt or self.now()).strftime("%Y-%m")

    def touch_reconciled(self, account: str, observed_at: datetime | str | None = None) -> None:
        dt = parse_iso(observed_at) if isinstance(observed_at, str) else (observed_at or self.now())
        dt = dt.astimezone(timezone.utc)
        self.client.put_item(
            TableName=self.table,
            Item={
                "pk": {"S": f"meta#reconciled#{account}"},
                "sk": {"S": "meta"},
                "reconciled_at": {"S": iso(dt)},
                "reconciled_epoch": {"N": str(dt.timestamp())},
                "policy_hash": {"S": pol.policy_hash(self.policy)},
            },
        )

    def freshness(self, account: str) -> dict[str, Any]:
        limit = pol.max_staleness(self.policy, account)
        try:
            resp = self.client.get_item(
                TableName=self.table,
                Key={"pk": {"S": f"meta#reconciled#{account}"}, "sk": {"S": "meta"}},
                ConsistentRead=True,
            )
            item = resp.get("Item")
        except Exception:
            item = None
        if not item:
            return {"last_reconciled_at": None, "age_seconds": None,
                    "max_staleness_seconds": limit, "fresh": False}
        if "reconciled_at" in item and isinstance(item["reconciled_at"], dict) and "S" in item["reconciled_at"]:
            last_dt = parse_iso(item["reconciled_at"]["S"])
        elif "reconciled_epoch" in item:
            last_dt = datetime.fromtimestamp(_ddb_float(item["reconciled_epoch"]), tz=timezone.utc)
        else:
            return {"last_reconciled_at": None, "age_seconds": None,
                    "max_staleness_seconds": limit, "fresh": False}
        age = (self.now() - last_dt).total_seconds()
        return {"last_reconciled_at": iso(last_dt), "age_seconds": age,
                "max_staleness_seconds": limit, "fresh": age <= limit}

    def _read_counter_parts(self, pk: str) -> tuple[int, int, int]:
        """Return (exposure_micro, actual_exposure_micro, reserved_exposure_micro)."""
        try:
            resp = self.client.get_item(
                TableName=self.table,
                Key={"pk": {"S": pk}, "sk": {"S": "counter"}},
                ConsistentRead=True,
            )
            item = resp.get("Item") or {}
            exp_m = _ddb_int(item["exposure"]) if "exposure" in item else 0
            res_m = _ddb_int(item["reserved_exposure"]) if "reserved_exposure" in item else 0
            if "actual_exposure" in item:
                act_m = _ddb_int(item["actual_exposure"])
            else:
                act_m = max(0, exp_m - res_m)
            return exp_m, act_m, res_m
        except Exception:
            return 0, 0, 0

    def _read_counter_micro(self, pk: str) -> int:
        return self._read_counter_parts(pk)[0]

    def _put_counter(self, pk: str, actual_m: int, reserved_m: int, updated_at: str) -> None:
        self.client.put_item(
            TableName=self.table,
            Item={
                "pk": {"S": pk},
                "sk": {"S": "counter"},
                "exposure": {"N": str(actual_m + reserved_m)},
                "actual_exposure": {"N": str(actual_m)},
                "reserved_exposure": {"N": str(reserved_m)},
                "updated_at": {"S": updated_at},
            },
        )

    def _put_split_meta(self, account: str, period: str, gpu_usd: float, bedrock_usd: float, updated_at: str) -> None:
        self.client.put_item(
            TableName=self.table,
            Item={
                "pk": {"S": f"meta#split#{account}#{period}"},
                "sk": {"S": "meta"},
                "gpu_usd": {"N": str(float(gpu_usd))},
                "bedrock_usd": {"N": str(float(bedrock_usd))},
                "updated_at": {"S": updated_at},
            },
        )

    def backfill_from_counters(
        self,
        account: str,
        mtd_by_category: dict[str, float],
        ytd_total_usd: float,
        observed_at: datetime | str | None = None,
        period: str | None = None,
        inference_breakdown: dict[str, float] | None = None,
    ) -> None:
        dt = parse_iso(observed_at) if isinstance(observed_at, str) else (observed_at or self.now())
        dt = dt.astimezone(timezone.utc)
        period = period or self.period(dt)
        inf_m = to_micro(mtd_by_category.get("inference", 0.0))
        oth_m = to_micro(mtd_by_category.get("other_services", 0.0))
        mon_m = inf_m + oth_m
        yr_m = to_micro(ytd_total_usd)
        updated_at = iso(dt)
        counters = (
            (f"{account}#{period}#inference", inf_m),
            (f"{account}#{period}#other_services", oth_m),
            (f"{account}#{period}#monthly_total", mon_m),
            (f"{account}#{period[:4]}#annual_total", yr_m),
        )
        for pk, actual_m in counters:
            _, _, reserved_m = self._read_counter_parts(pk)
            self._put_counter(pk, actual_m, reserved_m, updated_at)
        if inference_breakdown is not None:
            self._put_split_meta(
                account,
                period,
                float(inference_breakdown.get("gpu", 0.0)),
                float(inference_breakdown.get("bedrock", 0.0)),
                updated_at,
            )
        self.touch_reconciled(account, observed_at=dt)

    def reconcile_actual(
        self,
        account: str,
        period_month: str,
        category: str,
        actual_usd: float,
        observed_at: datetime | str | None = None,
        breakdown: dict[str, float] | None = None,
        caller_role: str = "controller",
        supersede_before: datetime | str | None = None,
    ) -> dict[str, Any]:
        """Update DynamoDB actual_exposure for category and recompute monthly_total preserving reservations."""
        Ledger._require_controller(caller_role, "reconcile_actual")
        if category not in CATEGORIES:
            raise ValueError(f"unknown category {category}")
        obs_dt = parse_iso(observed_at) if isinstance(observed_at, str) else (observed_at or self.now())
        obs_dt = obs_dt.astimezone(timezone.utc)
        _ = supersede_before  # accepted for interface parity with SQLite Ledger
        actual_m = to_micro(actual_usd)
        if breakdown:
            parts = {k: to_micro(v) for k, v in breakdown.items()}
            if abs(sum(parts.values()) - actual_m) > 2:
                raise ValueError("breakdown must sum to actual_usd")
            actual_m = sum(parts.values())
        updated_at = iso(obs_dt)
        cat_pk = f"{account}#{period_month}#{category}"
        _, _, cat_res = self._read_counter_parts(cat_pk)
        self._put_counter(cat_pk, actual_m, cat_res, updated_at)

        _, inf_act, inf_res = self._read_counter_parts(f"{account}#{period_month}#inference")
        _, oth_act, oth_res = self._read_counter_parts(f"{account}#{period_month}#other_services")
        self._put_counter(f"{account}#{period_month}#monthly_total", inf_act + oth_act, inf_res + oth_res, updated_at)

        if category == "inference" and breakdown:
            self._put_split_meta(
                account,
                period_month,
                float(breakdown.get("gpu", 0.0)),
                float(breakdown.get("bedrock", 0.0)),
                updated_at,
            )
        self.touch_reconciled(account, observed_at=obs_dt)
        return {"superseded_rows": 0, "actual_usd": actual_usd}

    def status(self, account: str, period: str | None = None) -> dict[str, Any]:
        period = period or self.period()
        ce = pol.ceilings(self.policy, account)
        sf = lambda scope: pol.safety_allowance(self.policy, account, scope)  # noqa: E731
        specs = (
            ("inference", f"{account}#{period}#inference", sf("inference")),
            ("other_services", f"{account}#{period}#other_services", sf("other_services")),
            ("monthly_total", f"{account}#{period}#monthly_total", sf("total")),
            ("annual_total", f"{account}#{period[:4]}#annual_total", sf("total")),
        )
        envelopes: dict[str, dict[str, Any]] = {}
        for name, pk, safety in specs:
            exp_m, act_m, res_m = self._read_counter_parts(pk)
            ceiling = float(ce[name])
            avail_m = to_micro(ceiling) - exp_m - to_micro(safety)
            envelopes[name] = {
                "ceiling_usd": ceiling,
                "incurred_usd": usd(act_m),
                "unreported_incurred_estimate_usd": 0.0,
                "outstanding_reservations_usd": usd(res_m),
                "unclassified_exposure_usd": 0.0,
                "safety_allowance_usd": safety,
                "available_usd": usd(avail_m),
                "exposure_usd": usd(exp_m),
            }
        return {
            "account": account,
            "period": period,
            "envelopes": envelopes,
            "freshness": self.freshness(account),
            "inference_split": self.inference_split(account, period=period),
        }

    def _scan_all_items(self) -> list[dict[str, Any]]:
        if hasattr(self.client, "scan"):
            items: list[dict[str, Any]] = []
            kwargs: dict[str, Any] = {"TableName": self.table}
            while True:
                resp = self.client.scan(**kwargs)
                items.extend(resp.get("Items") or [])
                last_key = resp.get("LastEvaluatedKey")
                if not last_key:
                    break
                kwargs["ExclusiveStartKey"] = last_key
            return items
        raw = getattr(self.client, "items", None)
        if isinstance(raw, dict):
            return list(raw.values())
        return []

    def inference_split(
        self,
        account: str | None = None,
        include_reserved: bool = True,
        period: str | None = None,
    ) -> dict[str, float]:
        period = period or self.period()
        accounts = [account] if account else list(self.policy["accounts"])
        gpu_usd = 0.0
        bedrock_usd = 0.0
        unattributed_usd = 0.0
        for acct in accounts:
            split_found = False
            try:
                resp = self.client.get_item(
                    TableName=self.table,
                    Key={"pk": {"S": f"meta#split#{acct}#{period}"}, "sk": {"S": "meta"}},
                    ConsistentRead=True,
                )
                item = resp.get("Item")
            except Exception:
                item = None
            if item:
                split_found = True
                gpu_usd += _ddb_float(item.get("gpu_usd", {"N": "0"}))
                bedrock_usd += _ddb_float(item.get("bedrock_usd", {"N": "0"}))
            if not split_found:
                _, act_m, _ = self._read_counter_parts(f"{acct}#{period}#inference")
                if act_m > 0:
                    unattributed_usd += usd(act_m)
        if include_reserved:
            for lease in self.active_leases(account):
                if lease.get("category") != "inference":
                    continue
                lease_period = str(lease.get("period") or period)
                if lease_period != period:
                    continue
                sub = lease.get("sub")
                amt = float(lease.get("amount_usd", 0.0))
                if sub == "gpu":
                    gpu_usd += amt
                elif sub == "bedrock":
                    bedrock_usd += amt
                else:
                    unattributed_usd += amt
        attributable = gpu_usd + bedrock_usd
        return {
            "gpu_usd": gpu_usd,
            "bedrock_usd": bedrock_usd,
            "unattributed_usd": unattributed_usd,
            "gpu_share": gpu_usd / attributable if attributable else 0.0,
            "bedrock_share": bedrock_usd / attributable if attributable else 0.0,
        }

    def active_leases(self, account: str | None = None) -> list[dict[str, Any]]:
        now_ts = int(self.now().timestamp())
        leases: list[dict[str, Any]] = []
        for item in self._scan_all_items():
            sk = item.get("sk", {}).get("S")
            pk = item.get("pk", {}).get("S", "")
            if sk != "reservation" or not pk.startswith("res#"):
                continue
            exp_val = item.get("expires_at")
            if exp_val is not None and _ddb_int(exp_val) <= now_ts:
                continue
            item_acct = item.get("account", {}).get("S") or (pk.split("#", 2)[1] if pk.count("#") >= 2 else "")
            if account is not None and item_acct != account:
                continue
            exp_str = iso(datetime.fromtimestamp(_ddb_int(exp_val), tz=timezone.utc)) if exp_val is not None else None
            leases.append({
                "reservation_id": pk,
                "account": item_acct,
                "category": item.get("category", {}).get("S"),
                "sub": item.get("sub", {}).get("S") if "sub" in item else None,
                "amount_usd": usd(_ddb_int(item.get("amount", {"N": "0"}))),
                "expires_at": exp_str,
                "task_id": item.get("task_id", {}).get("S"),
                "project": item.get("project", {}).get("S") if "project" in item else None,
                "period": item.get("period", {}).get("S"),
            })
        return leases

    def _record_admission(
        self,
        now: datetime,
        account: str,
        category: str,
        amt: int,
        ok: bool,
        reasons: list[dict[str, Any]],
        key: str,
        scope: dict[str, Any],
    ) -> None:
        try:
            ts_str = iso(now)
            self.client.put_item(
                TableName=self.table,
                Item={
                    "pk": {"S": f"adm#{ts_str}#{uuid.uuid4().hex[:8]}"},
                    "sk": {"S": "admission"},
                    "ts": {"S": ts_str},
                    "account": {"S": account},
                    "category": {"S": category},
                    "amount": {"N": str(amt)},
                    "approved": {"BOOL": bool(ok)},
                    "reasons": {"S": json.dumps([r["code"] for r in reasons])},
                    "key": {"S": str(key)},
                    "task_id": {"S": str(scope.get("task_id") or "")},
                    "project": {"S": str(scope.get("project") or "")},
                },
            )
        except Exception:
            pass

    def admission_log(self, limit: int = 50) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for item in self._scan_all_items():
            if item.get("sk", {}).get("S") != "admission":
                continue
            rows.append({
                "ts": item.get("ts", {}).get("S", ""),
                "account": item.get("account", {}).get("S"),
                "category": item.get("category", {}).get("S"),
                "amount_usd": usd(_ddb_int(item.get("amount", {"N": "0"}))),
                "approved": bool(item.get("approved", {}).get("BOOL", False)),
                "reasons": json.loads(item.get("reasons", {}).get("S", "[]")),
                "key": item.get("key", {}).get("S"),
                "task_id": item.get("task_id", {}).get("S") or None,
                "project": item.get("project", {}).get("S") or None,
            })
        rows.sort(key=lambda r: r["ts"], reverse=True)
        return rows[:limit]

    def history(self) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for item in self._scan_all_items():
            if item.get("sk", {}).get("S") != "history":
                continue
            rows.append({
                "ts": item.get("ts", {}).get("S", ""),
                "event": item.get("event", {}).get("S", ""),
                "detail": item.get("detail", {}).get("S", "{}"),
            })
        rows.sort(key=lambda r: r["ts"])
        return rows

    def row_counts(self) -> dict[str, int]:
        now_ts = int(self.now().timestamp())
        counts: dict[str, int] = {}
        for item in self._scan_all_items():
            sk = item.get("sk", {}).get("S", "unknown")
            if sk == "reservation":
                exp_val = item.get("expires_at")
                key = "expired" if (exp_val is not None and _ddb_int(exp_val) <= now_ts) else "reserved"
            else:
                key = sk
            counts[key] = counts.get(key, 0) + 1
        return counts

    def _counter(self, pk: str, limit: int, amt: int) -> dict[str, Any]:
        return {"Update": {
            "TableName": self.table, "Key": {"pk": {"S": pk}, "sk": {"S": "counter"}},
            "UpdateExpression": "ADD exposure :a, reserved_exposure :a",
            "ConditionExpression": "attribute_not_exists(exposure) OR exposure <= :room",
            "ExpressionAttributeValues": {":a": {"N": str(amt)}, ":room": {"N": str(limit - amt)}}}}

    def reserve(self, account: str, category: str, amount_usd: float, idempotency_key: str,
                ttl_seconds: int, caller_scope: dict[str, Any],
                sub_kind: str | None = None, sub_budget: str | None = None) -> Decision:
        if category in SUB_KINDS:
            sub_kind, category = category, "inference"
        scope = caller_scope or {}
        if not all(scope.get(f) for f in ("task_id", "project", "account")) or scope["account"] != account:
            return Decision(False, reasons=[_deny("missing_scope_field")], account=account, category=category)
        if any(scope.get(k) for k in OVERRIDE_KEYS):
            return Decision(False, reasons=[_deny("ceiling_override_attempt")], account=account, category=category)
        if account not in self.policy["accounts"]:
            return Decision(False, reasons=[_deny("unknown_account", account)], account=account, category=category)
        if category not in CATEGORIES:
            return Decision(False, reasons=[_deny("unknown_category", str(category))], account=account, category=category)
        if sub_kind not in (None, *SUB_KINDS):
            return Decision(False, reasons=[_deny("unknown_sub_kind", str(sub_kind))], account=account, category=category)
        if category != "inference" and sub_kind:
            return Decision(False, reasons=[_deny("sub_kind_only_for_inference")], account=account, category=category)
        try:
            amt = to_micro(amount_usd)
            if amt <= 0 or not math.isfinite(float(amount_usd)):
                raise ValueError
        except (ValueError, ArithmeticError):
            return Decision(False, reasons=[_deny("invalid_amount", str(amount_usd))], account=account, category=category)
        if not idempotency_key:
            return Decision(False, reasons=[_deny("missing_idempotency_key")], account=account, category=category)
        if not isinstance(ttl_seconds, (int, float)) or ttl_seconds <= 0:
            return Decision(False, reasons=[_deny("invalid_ttl")], account=account, category=category)

        fresh = self.freshness(account)
        if not fresh["fresh"]:
            if fresh["last_reconciled_at"] is None:
                reasons = [_deny("never_reconciled", "no billing reconciliation recorded")]
            else:
                reasons = [_deny("stale_ledger",
                                 f"age {fresh['age_seconds']:.0f}s > {fresh['max_staleness_seconds']}s")]
            self._record_admission(self.now(), account, category, amt, False, reasons, idempotency_key, scope)
            return Decision(False, reasons=reasons, account=account, category=category)

        now = self.now()
        period = self.period(now)
        ce = pol.ceilings(self.policy, account)
        sf = lambda scope_name: to_micro(pol.safety_allowance(self.policy, account, scope_name))  # noqa: E731
        envelope_limits = (
            (category, f"{account}#{period}#{category}", to_micro(ce[category]) - sf(category)),
            ("monthly_total", f"{account}#{period}#monthly_total", to_micro(ce["monthly_total"]) - sf("total")),
            ("annual_total", f"{account}#{period[:4]}#annual_total", to_micro(ce["annual_total"]) - sf("total")),
        )
        for scope_key, _, eff_limit in envelope_limits:
            if eff_limit < amt:
                reasons = [_deny(f"insufficient_{scope_key}",
                                 f"limit {usd(eff_limit):.6f} < requested {usd(amt):.6f}")]
                self._record_admission(now, account, category, amt, False, reasons, idempotency_key, scope)
                return Decision(False, reasons=reasons, account=account, category=category)

        res_pk = f"res#{account}#{idempotency_key}"
        res_item: dict[str, Any] = {
            "pk": {"S": res_pk},
            "sk": {"S": "reservation"},
            "account": {"S": account},
            "amount": {"N": str(amt)},
            "category": {"S": category},
            "period": {"S": period},
            "task_id": {"S": scope["task_id"]},
            "project": {"S": scope["project"]},
            "expires_at": {"N": str(int(now.timestamp() + ttl_seconds))},
        }
        if sub_kind:
            res_item["sub"] = {"S": sub_kind}
        items = [
            *(self._counter(pk, eff_limit, amt) for _, pk, eff_limit in envelope_limits),
            {"Put": {"TableName": self.table, "Item": res_item,
                     "ConditionExpression": "attribute_not_exists(pk) AND attribute_not_exists(sk)"}},
        ]
        try:
            self.client.transact_write_items(TransactItems=items)
        except Exception as exc:  # cancellation or conditional failure: check idempotent replay first
            try:
                resp = self.client.get_item(
                    TableName=self.table,
                    Key={"pk": {"S": res_pk}, "sk": {"S": "reservation"}},
                    ConsistentRead=True,
                )
                existing = resp.get("Item")
            except Exception:
                existing = None
            if existing is not None:
                exp_val = existing.get("expires_at")
                if exp_val is not None and _ddb_int(exp_val) > int(now.timestamp()):
                    existing_cat = existing.get("category", {}).get("S") or category
                    existing_amt = _ddb_int(existing.get("amount", {"N": str(amt)}))
                    return Decision(True, res_pk, [], account, existing_cat, usd(existing_amt),
                                    idempotent_replay=True)
            reasons = [_deny("dynamo_transaction_denied", type(exc).__name__)]
            self._record_admission(now, account, category, amt, False, reasons, idempotency_key, scope)
            return Decision(False, reasons=reasons, account=account, category=category)
        self._record_admission(now, account, category, amt, True, [], idempotency_key, scope)
        return Decision(True, res_pk, [], account, category, usd(amt))

    def release(self, account: str, category: str, idempotency_key: str, period: str | None = None) -> bool:
        res_pk = f"res#{account}#{idempotency_key}"
        resp = self.client.get_item(
            TableName=self.table,
            Key={"pk": {"S": res_pk}, "sk": {"S": "reservation"}},
            ConsistentRead=True,
        )
        item = resp.get("Item")
        if not item:
            return False
        amt = _ddb_int(item["amount"])
        cat = item.get("category", {}).get("S") or category
        per = item.get("period", {}).get("S") or period or self.period()
        neg = {"N": str(-amt)}
        items = [
            {
                "Delete": {
                    "TableName": self.table,
                    "Key": {"pk": {"S": res_pk}, "sk": {"S": "reservation"}},
                    "ConditionExpression": "attribute_exists(pk)",
                }
            },
            {
                "Update": {
                    "TableName": self.table,
                    "Key": {"pk": {"S": f"{account}#{per}#{cat}"}, "sk": {"S": "counter"}},
                    "UpdateExpression": "ADD exposure :neg, reserved_exposure :neg",
                    "ExpressionAttributeValues": {":neg": neg},
                }
            },
            {
                "Update": {
                    "TableName": self.table,
                    "Key": {"pk": {"S": f"{account}#{per}#monthly_total"}, "sk": {"S": "counter"}},
                    "UpdateExpression": "ADD exposure :neg, reserved_exposure :neg",
                    "ExpressionAttributeValues": {":neg": neg},
                }
            },
            {
                "Update": {
                    "TableName": self.table,
                    "Key": {"pk": {"S": f"{account}#{per[:4]}#annual_total"}, "sk": {"S": "counter"}},
                    "UpdateExpression": "ADD exposure :neg, reserved_exposure :neg",
                    "ExpressionAttributeValues": {":neg": neg},
                }
            },
        ]
        self.client.transact_write_items(TransactItems=items)
        return True
