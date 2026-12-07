"""Read-only Spot discovery and the Spot worker lifecycle state machine."""
from __future__ import annotations

import json
import os
import subprocess
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any, Callable

STRIPPED_ENV = ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_REGION")
GPU_VCPU_QUOTA_CODE = "L-3819A6DF"


class AwsCliError(RuntimeError):
    def __init__(self, msg: str, returncode: int = 1, stderr: str = ""):
        super().__init__(msg)
        self.returncode, self.stderr = returncode, stderr


def clean_env(base: dict[str, str] | None = None) -> dict[str, str]:
    """Environment without static credentials so profile-based auth (Roles Anywhere,
    SSO) is not overridden by stale user-level variables."""
    env = dict(os.environ if base is None else base)
    for k in STRIPPED_ENV:
        env.pop(k, None)
    return env


def aws_command(profile: str, args: list[str], region: str | None = None) -> list[str]:
    cmd = ["aws", "--profile", profile, "--output", "json"]
    if region:
        cmd += ["--region", region]
    return cmd + list(args)


def run_aws(profile: str, args: list[str], region: str | None = None, timeout: int = 60,
            runner: Callable[..., Any] = subprocess.run) -> Any:
    cmd = aws_command(profile, args, region)
    proc = runner(cmd, capture_output=True, text=True, timeout=timeout, env=clean_env())
    if proc.returncode != 0:
        raise AwsCliError(f"aws {' '.join(args[:2])} failed", proc.returncode, (proc.stderr or "")[-500:])
    out = (proc.stdout or "").strip()
    return json.loads(out) if out else {}


# -- read-only discovery ---------------------------------------------------
def describe_azs(profile: str, region: str, **kw) -> dict[str, str]:
    """Map zone name -> physical zone id (zone names differ per account)."""
    r = run_aws(profile, ["ec2", "describe-availability-zones"], region, **kw)
    return {z["ZoneName"]: z["ZoneId"] for z in r.get("AvailabilityZones", [])}


def time_weighted_price(history: list[dict[str, Any]], start: datetime, end: datetime) -> float | None:
    """Time-weighted average of Spot price points over [start, end]."""
    pts = sorted(((datetime.fromisoformat(str(h["Timestamp"]).replace("Z", "+00:00")),
                   float(h["SpotPrice"])) for h in history), key=lambda t: t[0])
    if not pts:
        return None
    total = weighted = 0.0
    for i, (ts, price) in enumerate(pts):
        seg_start = max(ts, start)
        seg_end = min(pts[i + 1][0], end) if i + 1 < len(pts) else end
        dt = (seg_end - seg_start).total_seconds()
        if dt > 0:
            total += dt
            weighted += dt * price
    return weighted / total if total else pts[-1][1]


def spot_price_history(profile: str, region: str, instance_type: str, hours: int = 24, **kw):
    start = (datetime.utcnow()).replace(microsecond=0)
    from datetime import timedelta
    begin = (start - timedelta(hours=hours)).isoformat() + "Z"
    r = run_aws(profile, ["ec2", "describe-spot-price-history", "--instance-types", instance_type,
                          "--product-descriptions", "Linux/UNIX", "--start-time", begin], region, **kw)
    return r.get("SpotPriceHistory", [])


def placement_scores(profile: str, region: str, instance_type: str, target_capacity: int = 1, **kw):
    return run_aws(profile, ["ec2", "get-spot-placement-scores", "--instance-types", instance_type,
                             "--target-capacity", str(target_capacity),
                             "--region-names", region], region, **kw).get("SpotPlacementScores", [])


def spot_quota(profile: str, region: str, code: str = GPU_VCPU_QUOTA_CODE, **kw) -> float | None:
    r = run_aws(profile, ["service-quotas", "get-service-quota", "--service-code", "ec2",
                          "--quota-code", code], region, **kw)
    return r.get("Quota", {}).get("Value")


GPU_INSTANCE_PREFIXES = ("g", "p", "inf", "trn", "dl")


def live_gpu_workers(profile: str, region: str, tag_key: str = "agenthub:role", **kw) -> list[dict[str, Any]]:
    r = run_aws(profile, ["ec2", "describe-instances", "--filters",
                          "Name=instance-state-name,Values=pending,running,stopping"], region, **kw)
    out = []
    for res in r.get("Reservations", []):
        for inst in res.get("Instances", []):
            itype = str(inst.get("InstanceType", "")).lower()
            tags = {t["Key"]: t["Value"] for t in inst.get("Tags", [])}
            if itype.startswith(GPU_INSTANCE_PREFIXES) or tag_key in tags or tags.get("role") == "gpu-session":
                out.append(inst)
    return out


def lock_table_scan(profile: str, region: str, table: str = "gpu-studio-lock", **kw) -> list[dict[str, Any]]:
    return run_aws(profile, ["dynamodb", "scan", "--table-name", table], region, **kw).get("Items", [])


# -- failure classification ------------------------------------------------
FAILURE_CLASSES = ("quota", "capacity", "warmup", "price", "interruption", "permission")
_PATTERNS = (
    ("permission", ("unauthorizedoperation", "accessdenied", "not authorized", "permission")),
    ("quota", ("vcpulimitexceeded", "maxspotinstancecountexceeded", "quota", "instancelimitexceeded")),
    ("capacity", ("insufficientinstancecapacity", "capacity-not-available", "capacity")),
    ("price", ("price-too-low", "spotmaxpricetoolow", "price")),
    ("interruption", ("interruption", "instance-terminated-no-capacity", "bid-evicted", "spot-instance-terminat")),
    ("warmup", ("warmup", "health check", "timeout", "not ready")),
)
DEFAULT_COOLDOWNS = {"quota": 3600, "capacity": 900, "warmup": 600, "price": 600,
                     "interruption": 300, "permission": 86400}


def classify_failure(message: str) -> str:
    low = (message or "").lower()
    for name, needles in _PATTERNS:
        if any(n in low for n in needles):
            return name
    return "capacity"


# -- worker state machine --------------------------------------------------
STATES = ("requested", "provisioning", "warming", "ready", "draining", "terminated", "failed")
TRANSITIONS = {
    "requested": {"provisioning", "failed", "terminated"},
    "provisioning": {"warming", "failed", "draining", "terminated"},
    "warming": {"ready", "failed", "draining", "terminated"},
    "ready": {"draining", "failed", "terminated"},
    "draining": {"terminated", "failed"},
    "terminated": set(),
    "failed": {"terminated"},
}


class TransitionError(ValueError):
    pass


@dataclass
class SpotWorker:
    request_id: str
    pool: str
    state: str = "requested"
    instance_id: str | None = None
    failure_class: str | None = None
    history: list[tuple[str, float]] = field(default_factory=list)

    def move(self, new_state: str, now: float, failure: str | None = None) -> None:
        if new_state not in TRANSITIONS[self.state]:
            raise TransitionError(f"{self.state} -> {new_state} not allowed")
        self.state = new_state
        self.failure_class = failure or self.failure_class
        self.history.append((new_state, now))


class WorkerFleet:
    """Tracks requested workers, pool cooldowns and late duplicate launches.

    A request that reached `terminated` is final: it is never re-created, and an
    instance that shows up late for such a request is flagged for termination.
    """

    def __init__(self, cooldowns: dict[str, int] | None = None):
        self.cooldowns = {**DEFAULT_COOLDOWNS, **(cooldowns or {})}
        self.workers: dict[str, SpotWorker] = {}
        self._cool_until: dict[tuple[str, str], float] = {}

    def request(self, request_id: str, pool: str, now: float) -> SpotWorker:
        if request_id in self.workers:
            return self.workers[request_id]  # idempotent: never a second launch per request
        if self.cooling(pool, now):
            raise TransitionError(f"pool {pool} cooling down after failure")
        w = SpotWorker(request_id, pool, history=[("requested", now)])
        self.workers[request_id] = w
        return w

    def cooling(self, pool: str, now: float) -> str | None:
        for (p, cls), until in self._cool_until.items():
            if p == pool and now < until:
                return cls
        return None

    def fail(self, request_id: str, message: str, now: float) -> str:
        w = self.workers[request_id]
        cls = classify_failure(message)
        if w.state != "failed":
            w.move("failed", now, cls)
        self._cool_until[(w.pool, cls)] = now + self.cooldowns[cls]
        return cls

    def observe_instance(self, request_id: str, instance_id: str) -> str:
        """Returns adopt | terminate_duplicate | terminate_orphan."""
        w = self.workers.get(request_id)
        if w is None:
            return "terminate_orphan"
        if w.state in ("terminated", "draining", "failed") or (w.instance_id and w.instance_id != instance_id):
            return "terminate_duplicate"
        w.instance_id = instance_id
        return "adopt"

    def advance(self, request_id: str, new_state: str, now: float) -> SpotWorker:
        w = self.workers[request_id]
        w.move(new_state, now)
        return w

    def should_recreate(self, request_id: str) -> bool:
        """Terminated or draining workers are never silently re-created."""
        return self.workers[request_id].state not in ("terminated", "draining")

    def to_json(self) -> dict[str, Any]:
        return {"workers": {k: {"pool": w.pool, "state": w.state, "instance_id": w.instance_id,
                                "failure_class": w.failure_class, "history": w.history}
                            for k, w in self.workers.items()},
                "cooldowns": [[p, c, u] for (p, c), u in self._cool_until.items()]}

    @classmethod
    def from_json(cls, data: dict[str, Any]) -> "WorkerFleet":
        f = cls()
        for k, w in data.get("workers", {}).items():
            f.workers[k] = SpotWorker(k, w["pool"], w["state"], w.get("instance_id"),
                                      w.get("failure_class"), [tuple(h) for h in w.get("history", [])])
        for p, c, u in data.get("cooldowns", []):
            f._cool_until[(p, c)] = u
        return f
