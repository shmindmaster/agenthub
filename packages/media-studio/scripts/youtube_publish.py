#!/usr/bin/env python3
"""youtube_publish.py: publish and manage a YouTube channel through the YouTube Data API v3.

Replaces browser automation of YouTube Studio. Nothing here is channel-specific: a profile
(--profile, default "abacare") selects the credential directory
%LOCALAPPDATA%\\AgentHub\\youtube\\<profile>\\ holding client_secret.json and token.json.

Commands: auth, whoami, inventory, publish, playlist-order, update-meta, delete, verify.
Only the youtube.force-ssl scope is requested. No secret, token or client secret is ever
printed, logged or written anywhere but token.json (user-only ACL).

Install: pip install -r requirements-youtube.txt   (google-api-python-client, google-auth-oauthlib)
"""
import argparse
import datetime as dt
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

SCOPES = ["https://www.googleapis.com/auth/youtube.force-ssl"]
DEFAULT_PROFILE = "abacare"
PRIVACY = ("public", "unlisted", "private")
OLD_ACTIONS = ("delete", "unlist", "keep")
DAILY_SHARED = 10000
DAILY_INSERTS = 100

# (bucket, units). "insert" is the separate 100-a-day videos.insert bucket.
COSTS = {
    "videos.insert": ("insert", 1),
    "videos.list": ("shared", 1),
    "videos.update": ("shared", 50),
    "videos.delete": ("shared", 50),
    "channels.list": ("shared", 1),
    "playlists.list": ("shared", 1),
    "playlists.insert": ("shared", 50),
    "playlistItems.list": ("shared", 1),
    "playlistItems.insert": ("shared", 50),
    "playlistItems.update": ("shared", 50),
    "playlistItems.delete": ("shared", 50),
    "thumbnails.set": ("shared", 50),
    "captions.insert": ("shared", 400),
}

QUOTA_REASONS = {"quotaExceeded", "dailyLimitExceeded", "uploadLimitExceeded"}
RETRY_STATUS = {500, 502, 503, 504}
CHUNK = 8 * 1024 * 1024
MAX_RETRY = 8


class Fail(Exception):
    """A reportable failure (exit 1)."""


class Usage(Exception):
    """Bad input (exit 2)."""


class QuotaExceeded(Exception):
    """YouTube refused further calls today (exit 3)."""


# ---------------------------------------------------------------- redaction

_SECRETS = set()
_PATTERNS = [
    (re.compile(r"ya29\.[\w\-.]+"), "[REDACTED]"),
    (re.compile(r"1//[\w\-]{10,}"), "[REDACTED]"),
    (re.compile(r"GOCSPX-[\w\-]+"), "[REDACTED]"),
    (re.compile(r"(?i)\b(access_token|refresh_token|client_secret|id_token)\b(\"?\s*[:=]\s*\"?)[^\s\"',}&]+"), r"\1\2[REDACTED]"),
    (re.compile(r"(?i)([?&](?:key|access_token)=)[^&\s\"']+"), r"\1[REDACTED]"),
    (re.compile(r"(?i)(Bearer\s+)[\w\-.~+/]+=*"), r"\1[REDACTED]"),
]


def register_secret(value):
    if isinstance(value, str) and len(value) >= 6:
        _SECRETS.add(value)


def register_secrets_from(obj):
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in ("token", "refresh_token", "client_secret", "id_token", "access_token") and isinstance(v, str):
                register_secret(v)
            else:
                register_secrets_from(v)
    elif isinstance(obj, list):
        for v in obj:
            register_secrets_from(v)


def redact(text):
    text = str(text)
    for s in sorted(_SECRETS, key=len, reverse=True):
        text = text.replace(s, "[REDACTED]")
    for pat, repl in _PATTERNS:
        text = pat.sub(repl, text)
    return text


def emit(text="", stream=None):
    (stream or sys.stdout).write(redact(text) + "\n")


def say(args, text):
    """Progress line for humans; suppressed under --json so stdout stays one JSON document."""
    if not getattr(args, "json", False):
        emit(text)


# ---------------------------------------------------------------- profile paths

def profile_dir(profile, override=None):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", profile or ""):
        raise Usage(f"invalid profile name: {profile!r}")
    if override:
        return Path(override)
    base = os.environ.get("LOCALAPPDATA")
    root = Path(base) / "AgentHub" / "youtube" if base else Path.home() / ".local" / "share" / "agenthub" / "youtube"
    return root / profile


def restrict_to_user(path):
    """Best-effort user-only permissions on a secret file."""
    path = Path(path)
    try:
        if os.name == "nt":
            user = os.environ.get("USERNAME")
            if user:
                subprocess.run(["icacls", str(path), "/inheritance:r", "/grant:r", f"{user}:F"],
                               capture_output=True, check=False, creationflags=0x08000000)
        else:
            os.chmod(path, 0o600)
    except Exception:
        pass


def write_secret_file(path, text):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)
    restrict_to_user(tmp)
    os.replace(tmp, path)
    restrict_to_user(path)


# ---------------------------------------------------------------- quota meter

def pacific_date(now=None):
    now = now or dt.datetime.now(dt.timezone.utc)
    try:
        from zoneinfo import ZoneInfo
        return now.astimezone(ZoneInfo("America/Los_Angeles")).date().isoformat()
    except Exception:
        return (now - dt.timedelta(hours=8)).date().isoformat()


class Meter:
    """Local estimate of today's quota use, persisted per profile (resets at Pacific midnight)."""

    def __init__(self, path=None, today=None):
        self.path = Path(path) if path else None
        self.today = today or pacific_date()
        self.shared = 0
        self.insert = 0
        if self.path and self.path.exists():
            try:
                d = json.loads(self.path.read_text(encoding="utf-8"))
                if d.get("date") == self.today:
                    self.shared = int(d.get("shared", 0))
                    self.insert = int(d.get("insert", 0))
            except (ValueError, OSError):
                pass

    def remaining(self):
        return {"shared": DAILY_SHARED - self.shared, "insert": DAILY_INSERTS - self.insert}

    def add(self, name):
        bucket, units = COSTS[name]
        if bucket == "insert":
            self.insert += units
        else:
            self.shared += units
        self._save()

    def _save(self):
        if self.path:
            try:
                self.path.parent.mkdir(parents=True, exist_ok=True)
                self.path.write_text(json.dumps({"date": self.today, "shared": self.shared, "insert": self.insert}),
                                     encoding="utf-8")
            except OSError:
                pass


# ---------------------------------------------------------------- API plumbing

def http_status(exc):
    return getattr(getattr(exc, "resp", None), "status", None)


def http_reasons(exc):
    content = getattr(exc, "content", b"") or b""
    try:
        data = json.loads(content.decode("utf-8", "replace") if isinstance(content, bytes) else content)
        return [e.get("reason") for e in data.get("error", {}).get("errors", [])]
    except (ValueError, AttributeError):
        return []


def is_quota_error(exc):
    return http_status(exc) in (403, 400) and bool(QUOTA_REASONS & set(http_reasons(exc)))


def is_transient(exc):
    if http_status(exc) in RETRY_STATUS:
        return True
    return isinstance(exc, (ConnectionError, TimeoutError, socket.timeout, socket.gaierror, BrokenPipeError)) or (
        isinstance(exc, OSError) and not isinstance(exc, FileNotFoundError) and http_status(exc) is None)


class Ctx:
    """Holds the API service, quota meter and injectable sleep. All API calls go through call()."""

    def __init__(self, svc, meter=None, sleep=time.sleep):
        self.svc = svc
        self.meter = meter or Meter()
        self.sleep = sleep
        self.calls = []

    def call(self, name, request):
        """Execute `request`, counting its quota cost. Retries 5xx/connection errors with backoff."""
        if name not in COSTS:
            raise KeyError(name)
        attempt = 0
        while True:
            try:
                self.calls.append(name)
                result = request.execute()
                self.meter.add(name)
                return result
            except Exception as e:
                if is_quota_error(e):
                    raise QuotaExceeded(redact(e)) from e
                if is_transient(e) and attempt < 5:
                    attempt += 1
                    self.sleep(min(2 ** attempt, 30))
                    continue
                raise

    def upload(self, request, label="video"):
        """Drive a resumable upload request to completion with exponential backoff."""
        response = None
        retry = 0
        while response is None:
            try:
                _status, response = request.next_chunk()
                retry = 0
            except Exception as e:
                if is_quota_error(e):
                    raise QuotaExceeded(redact(e)) from e
                if not is_transient(e):
                    raise
                retry += 1
                if retry > MAX_RETRY:
                    raise Fail(f"upload of {label} failed after {MAX_RETRY} retries: {redact(e)}") from e
                self.sleep(min(2 ** retry, 60))
        self.meter.add("videos.insert")
        self.calls.append("videos.insert")
        return response


def media_file(path, mimetype=None, resumable=True):
    from googleapiclient.http import MediaFileUpload
    return MediaFileUpload(str(path), mimetype=mimetype, chunksize=CHUNK if resumable else -1, resumable=resumable)


def load_credentials(pdir):
    from google.auth.transport.requests import Request
    from google.oauth2.credentials import Credentials
    token = Path(pdir) / "token.json"
    if not token.exists():
        raise Fail(f"no token at {token}; run: youtube_publish.py auth --profile <name>")
    raw = json.loads(token.read_text(encoding="utf-8"))
    register_secrets_from(raw)
    creds = Credentials.from_authorized_user_info(raw, SCOPES)
    if not creds.valid:
        creds.refresh(Request())
        register_secret(creds.token)
        write_secret_file(token, creds.to_json())
    return creds


def build_service(pdir):
    from googleapiclient.discovery import build
    return build("youtube", "v3", credentials=load_credentials(pdir), cache_discovery=False)


# ---------------------------------------------------------------- ledger

def video_id_from_link(link):
    m = re.search(r"(?:youtu\.be/|[?&]v=|/shorts/)([\w-]{11})", link or "")
    return m.group(1) if m else None


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


class Ledger:
    """JSON dict keyed by film number plus non-film keys (e.g. playlists). Unknown keys are preserved:
    every write re-reads the file and replaces only the entry being updated."""

    def __init__(self, path):
        self.path = Path(path)

    def read(self):
        if not self.path.exists():
            return {}
        data = json.loads(self.path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise Fail(f"ledger {self.path} is not a JSON object")
        return data

    def entry(self, n):
        e = self.read().get(str(n))
        return e if isinstance(e, dict) else None

    def films(self):
        return {k: v for k, v in self.read().items() if isinstance(v, dict) and ("link" in v or "n" in v)}

    def update(self, n, **fields):
        data = self.read()
        cur = data.get(str(n))
        cur = dict(cur) if isinstance(cur, dict) else {"n": str(n)}
        cur.update(fields)
        data[str(n)] = cur
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent), prefix=self.path.name + ".", suffix=".tmp")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, indent=1, ensure_ascii=False)
            fh.write("\n")
        os.replace(tmp, self.path)
        return cur

    def resolve(self, token):
        """Ledger key or video id/link -> video id."""
        if re.fullmatch(r"[\w-]{11}", token or "") and not self.entry(token):
            return token
        e = self.entry(token)
        if e and video_id_from_link(e.get("link")):
            return video_id_from_link(e["link"])
        vid = video_id_from_link(token)
        if vid:
            return vid
        raise Usage(f"cannot resolve {token!r} to a video id (not an id, link or ledger key)")


def vis_label(privacy):
    return privacy.capitalize()


# ---------------------------------------------------------------- manifest

def load_manifest(path, check_files=True):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise Usage(f"cannot read manifest {path}: {redact(e)}")
    items = data.get("items") if isinstance(data, dict) else data
    if not isinstance(items, list) or not items:
        raise Usage("manifest must be a non-empty list (or {\"items\": [...]})")
    errors, seen, out = [], set(), []
    for i, raw in enumerate(items):
        where = f"item {i}"
        if not isinstance(raw, dict):
            errors.append(f"{where}: not an object")
            continue
        it = dict(raw)
        n = it.get("n")
        if n is None or str(n).strip() == "":
            errors.append(f"{where}: missing n")
            continue
        it["n"] = str(n)
        where = f"item n={it['n']}"
        if it["n"] in seen:
            errors.append(f"{where}: duplicate n")
        seen.add(it["n"])
        for req in ("file", "title"):
            if not it.get(req) or not isinstance(it[req], str):
                errors.append(f"{where}: missing {req}")
        title = it.get("title") or ""
        if len(title) > 100:
            errors.append(f"{where}: title over 100 characters")
        if "<" in title or ">" in title:
            errors.append(f"{where}: title may not contain < or >")
        desc = it.get("description", "")
        if not isinstance(desc, str):
            errors.append(f"{where}: description must be a string")
            desc = ""
        it["description"] = desc
        if len(desc.encode("utf-8")) > 5000 or "<" in desc or ">" in desc:
            errors.append(f"{where}: description over 5000 bytes or contains < >")
        if it.get("privacy") not in PRIVACY:
            errors.append(f"{where}: privacy must be one of {', '.join(PRIVACY)}")
        it["made_for_kids"] = bool(it.get("made_for_kids", False))
        pos = it.get("position")
        if pos is not None and (not isinstance(pos, int) or isinstance(pos, bool) or pos < 0):
            errors.append(f"{where}: position must be a non-negative integer")
        if it.get("replaces"):
            if not re.fullmatch(r"[\w-]{11}", str(it["replaces"])):
                errors.append(f"{where}: replaces must be an 11-character video id")
            it["old_action"] = it.get("old_action") or "keep"
            if it["old_action"] not in OLD_ACTIONS:
                errors.append(f"{where}: old_action must be one of {', '.join(OLD_ACTIONS)}")
        elif it.get("old_action"):
            errors.append(f"{where}: old_action without replaces")
        if check_files:
            if it.get("file") and not Path(it["file"]).is_file():
                errors.append(f"{where}: file not found: {it['file']}")
            if it.get("srt") and not Path(it["srt"]).is_file():
                errors.append(f"{where}: srt not found: {it['srt']}")
        out.append(it)
    if errors:
        raise Usage("manifest invalid:\n  " + "\n  ".join(errors))
    return out


# ---------------------------------------------------------------- publish planning

def pending_steps(item, entry):
    """Steps still to do for an item given its ledger entry."""
    uploaded = bool(entry and entry.get("link"))
    steps = []
    if not uploaded:
        steps.append("upload")
    if item.get("srt") and not (entry and entry.get("captions")):
        steps.append("captions")
    if item.get("playlist") and not (entry and entry.get("playlist_item_id")):
        steps.append("playlist")
    if item.get("replaces") and not (entry and entry.get("old_done")):
        steps.append("old")
    return steps


def step_costs(item, steps):
    """Estimated (insert, shared) units for the steps."""
    ins = sh = 0
    for s in steps:
        if s == "upload":
            ins += 1
        elif s == "captions":
            sh += 1 + 400  # contentDetails check on resume + captions.insert
        elif s == "playlist":
            sh += 1 + 50   # membership check + playlistItems.insert
        elif s == "old":
            if item.get("playlist"):
                sh += 1 + 50                      # find + remove old playlist item
            sh += {"delete": 50, "unlist": 1 + 50, "keep": 1}[item.get("old_action", "keep")]
    return ins, sh


def estimate(items, ledger_data):
    ins = sh = 0
    per = []
    for it in items:
        e = ledger_data.get(it["n"])
        e = e if isinstance(e, dict) else None
        steps = pending_steps(it, e)
        i, s = step_costs(it, steps)
        ins += i
        sh += s
        per.append({"n": it["n"], "steps": steps, "insert": i, "shared": s})
    return {"insert": ins, "shared": sh, "items": per}


def numkey(n):
    try:
        return (0, int(n))
    except (TypeError, ValueError):
        return (1, str(n))


def place_position(item, ledger_data):
    if item.get("position") is not None:
        return item["position"]
    pl = item["playlist"]
    known = [k for k, v in ledger_data.items()
             if k != item["n"] and isinstance(v, dict) and v.get("playlist") == pl and v.get("playlist_item_id")]
    if not known:
        return None
    return sum(1 for k in known if numkey(k) < numkey(item["n"]))


def _find_in_playlist(ctx, playlist, video_id):
    r = ctx.call("playlistItems.list", ctx.svc.playlistItems().list(
        part="id", playlistId=playlist, videoId=video_id, maxResults=50))
    return [x["id"] for x in r.get("items", [])]


def _video_resource(ctx, video_id, part):
    r = ctx.call("videos.list", ctx.svc.videos().list(part=part, id=video_id))
    items = r.get("items", [])
    return items[0] if items else None


def publish_item(ctx, ledger, item, report):
    n = item["n"]
    data = ledger.read()
    entry = data.get(n) if isinstance(data.get(n), dict) else None
    sha = sha256_file(item["file"])
    # idempotence: this exact file already uploaded under any key?
    for k, v in data.items():
        if isinstance(v, dict) and v.get("sha256") == sha and v.get("link"):
            if k != n:
                raise Fail(f"n={n}: file already uploaded as n={k} ({v['link']}); fix the manifest or ledger")
    if entry and entry.get("sha256") and entry["sha256"] != sha:
        raise Fail(f"n={n}: file changed since upload (sha256 differs); remove the ledger entry to upload again")
    resumed = bool(entry and entry.get("link"))
    steps = pending_steps(item, entry)
    if not steps:
        report.append({"n": n, "status": "complete", "steps": []})
        return
    done = []
    vid = video_id_from_link(entry["link"]) if resumed else None

    if "upload" in steps:
        body = {"snippet": {"title": item["title"], "description": item["description"]},
                "status": {"privacyStatus": item["privacy"], "selfDeclaredMadeForKids": item["made_for_kids"]}}
        req = ctx.svc.videos().insert(part="snippet,status", body=body, media_body=media_file(item["file"]))
        resp = ctx.upload(req, label=f"n={n}")
        vid = resp["id"]
        entry = ledger.update(n, title=item["title"], link=f"https://youtu.be/{vid}", captions=False,
                              visibility=vis_label(item["privacy"]), sha256=sha, file=str(item["file"]))
        done.append("upload")

    if "captions" in steps:
        has = False
        if resumed:
            res = _video_resource(ctx, vid, "contentDetails")
            has = bool(res and str(res.get("contentDetails", {}).get("caption")).lower() == "true")
        if not has:
            body = {"snippet": {"videoId": vid, "language": "en", "name": "English", "isDraft": False}}
            ctx.call("captions.insert", ctx.svc.captions().insert(
                part="snippet", body=body, media_body=media_file(item["srt"], "application/octet-stream", resumable=False)))
        ledger.update(n, captions=True)
        done.append("captions")

    if "playlist" in steps:
        existing = _find_in_playlist(ctx, item["playlist"], vid)
        if existing:
            pid = existing[0]
        else:
            snippet = {"playlistId": item["playlist"], "resourceId": {"kind": "youtube#video", "videoId": vid}}
            pos = place_position(item, ledger.read())
            if pos is not None:
                snippet["position"] = pos
            r = ctx.call("playlistItems.insert", ctx.svc.playlistItems().insert(part="snippet", body={"snippet": snippet}))
            pid = r["id"]
        ledger.update(n, playlist=item["playlist"], playlist_item_id=pid)
        done.append("playlist")

    if "old" in steps:
        old = item["replaces"]
        if item.get("playlist"):
            for pid in _find_in_playlist(ctx, item["playlist"], old):
                ctx.call("playlistItems.delete", ctx.svc.playlistItems().delete(id=pid))
        action = item.get("old_action", "keep")
        if action == "delete":
            ctx.call("videos.delete", ctx.svc.videos().delete(id=old))
            old_vis = "Deleted"
        elif action == "unlist":
            res = _video_resource(ctx, old, "status")
            if res is None:
                old_vis = "Missing"
            else:
                set_privacy(ctx, old, "unlisted", status=res["status"])
                old_vis = "Unlisted"
        else:
            res = _video_resource(ctx, old, "status")
            old_vis = vis_label(res["status"]["privacyStatus"]) if res else "Missing"
        ledger.update(n, old_link=f"https://youtu.be/{old}", old_visibility=old_vis, old_done=True)
        done.append("old")
    report.append({"n": n, "status": "published" if "upload" in done else "resumed", "steps": done,
                   "link": f"https://youtu.be/{vid}"})


def cmd_publish(args, ctx_factory):
    items = load_manifest(args.manifest)
    ledger = Ledger(args.ledger)
    data = ledger.read()
    est = estimate(items, data)
    meter = Meter(meter_path(args))
    rem = meter.remaining()
    result = {"estimate": {"insert": est["insert"], "shared": est["shared"]}, "remaining": rem,
              "dry_run": bool(args.dry_run), "items": est["items"], "published": [], "left": []}
    say(args, f"Estimated quota: videos.insert {est['insert']}/{rem['insert']} remaining, "
         f"shared {est['shared']}/{rem['shared']} remaining (units; local estimate, resets midnight Pacific)")
    for p in est["items"]:
        say(args, f"  n={p['n']}: {', '.join(p['steps']) or 'nothing to do'}")
    over = est["insert"] > rem["insert"] or est["shared"] > rem["shared"]
    if args.dry_run:
        result["would_refuse"] = over
        return finish(args, result, 0, "dry run: no API calls made" + (" (estimate exceeds remaining quota)" if over else ""))
    if over and not args.force:
        raise Fail("estimated quota exceeds the remaining daily estimate; split the run or pass --force")
    ctx = ctx_factory()
    ctx.meter = meter
    report = []
    code = 0
    for idx, it in enumerate(items):
        try:
            publish_item(ctx, ledger, it, report)
            say(args, f"n={it['n']}: {report[-1]['status']} {report[-1].get('link', '')}".rstrip())
        except QuotaExceeded as e:
            left = [x["n"] for x in items[idx:]]
            result["left"] = left
            result["quota_stopped"] = True
            result["published"] = report
            say(args, f"quotaExceeded at n={it['n']}: ledger saved. Left: {', '.join(left)}. Re-run after midnight Pacific.")
            return finish(args, result, 3, None)
        except Exception as e:  # report and continue to the next film
            code = 1
            report.append({"n": it["n"], "status": "error", "error": redact(e)})
            emit(f"n={it['n']}: ERROR {redact(e)}", sys.stderr)
    result["published"] = report
    return finish(args, result, code, None)


# ---------------------------------------------------------------- playlist order

def lis_indices(seq):
    """Indices of one longest strictly increasing subsequence of seq."""
    import bisect
    tails, tails_idx, prev = [], [], [-1] * len(seq)
    for i, x in enumerate(seq):
        j = bisect.bisect_left(tails, x)
        if j == len(tails):
            tails.append(x)
            tails_idx.append(i)
        else:
            tails[j] = x
            tails_idx[j] = i
        prev[i] = tails_idx[j - 1] if j else -1
    out, k = [], tails_idx[-1] if tails_idx else -1
    while k != -1:
        out.append(k)
        k = prev[k]
    return out[::-1]


def plan_moves(current, target):
    """current/target: lists of the same unique keys. Returns [(key, new_position)] with the minimum
    number of single-item moves (len(current) - LIS). Positions are final 0-based indices at the time of
    the move, applying moves in order turns `current` into `target`."""
    if sorted(map(str, current)) != sorted(map(str, target)) or len(set(current)) != len(current):
        raise ValueError("current and target must hold the same unique items")
    rank = {k: i for i, k in enumerate(target)}
    stable_idx = set(lis_indices([rank[k] for k in current]))
    stable = {current[i] for i in stable_idx}
    work = list(current)
    moves = []
    for key in target:
        if key in stable:
            continue
        work.remove(key)
        t = rank[key]
        pos = 0 if t == 0 else work.index(target[t - 1]) + 1
        work.insert(pos, key)
        moves.append((key, pos))
    assert work == list(target)
    return moves


def list_playlist(ctx, playlist_id):
    items, token = [], None
    while True:
        r = ctx.call("playlistItems.list", ctx.svc.playlistItems().list(
            part="snippet", playlistId=playlist_id, maxResults=50, **({"pageToken": token} if token else {})))
        for x in r.get("items", []):
            sn = x["snippet"]
            items.append({"id": x["id"], "videoId": sn["resourceId"]["videoId"], "position": sn.get("position"),
                          "title": sn.get("title")})
        token = r.get("nextPageToken")
        if not token:
            return items


def cmd_playlist_order(args, ctx_factory):
    ledger = Ledger(args.ledger) if args.ledger else None
    want = []
    for tok in args.order:
        if ledger and ledger.entry(tok):
            want.append(ledger.resolve(tok))
        elif re.fullmatch(r"[\w-]{11}", tok):
            want.append(tok)
        elif video_id_from_link(tok):
            want.append(video_id_from_link(tok))
        else:
            raise Usage(f"cannot resolve {tok!r}; pass video ids, or ledger keys with --ledger")
    if len(set(want)) != len(want):
        raise Usage("duplicate entries in the requested order")
    ctx = ctx_factory()
    cur = list_playlist(ctx, args.playlist_id)
    by_video = {x["videoId"]: x for x in cur}
    missing = [v for v in want if v not in by_video]
    if missing:
        raise Fail(f"not in playlist: {', '.join(missing)}")
    rest = [x["videoId"] for x in cur if x["videoId"] not in set(want)]
    target = want + rest
    moves = plan_moves([x["videoId"] for x in cur], target)
    est = len(moves) * COSTS["playlistItems.update"][1]
    say(args, f"{len(moves)} move(s), about {est} quota units")
    done = []
    if not args.dry_run:
        for vid, pos in moves:
            it = by_video[vid]
            body = {"id": it["id"], "snippet": {"playlistId": args.playlist_id, "position": pos,
                                                "resourceId": {"kind": "youtube#video", "videoId": vid}}}
            try:
                ctx.call("playlistItems.update", ctx.svc.playlistItems().update(part="snippet", body=body))
            except QuotaExceeded:
                say(args, f"quotaExceeded after {len(done)} move(s); {len(moves) - len(done)} left. Re-run after midnight Pacific.")
                return finish(args, {"moves": moves, "done": done, "quota_stopped": True}, 3, None)
            done.append([vid, pos])
            say(args, f"moved {vid} -> {pos}")
    return finish(args, {"moves": moves, "done": done, "dry_run": bool(args.dry_run)}, 0, None)


# ---------------------------------------------------------------- update / delete

WRITABLE_STATUS = ("privacyStatus", "embeddable", "license", "publicStatsViewable", "publishAt", "selfDeclaredMadeForKids")


def set_privacy(ctx, video_id, privacy, status=None):
    if status is None:
        res = _video_resource(ctx, video_id, "status")
        if res is None:
            raise Fail(f"video {video_id} not found")
        status = res["status"]
    st = {k: status[k] for k in WRITABLE_STATUS if k in status}
    st["privacyStatus"] = privacy
    if privacy != "private":
        st.pop("publishAt", None)
    return ctx.call("videos.update", ctx.svc.videos().update(part="status", body={"id": video_id, "status": st}))


def cmd_update_meta(args, ctx_factory):
    if args.title is None and args.description is None and args.privacy is None:
        raise Usage("nothing to update: pass --title, --description and/or --privacy")
    ctx = ctx_factory()
    res = _video_resource(ctx, args.video_id, "snippet,status")
    if res is None:
        raise Fail(f"video {args.video_id} not found")
    parts, body = [], {"id": args.video_id}
    if args.title is not None or args.description is not None:
        sn = res["snippet"]
        body["snippet"] = {"title": args.title if args.title is not None else sn["title"],
                           "description": args.description if args.description is not None else sn.get("description", ""),
                           "categoryId": sn["categoryId"]}
        if sn.get("tags"):
            body["snippet"]["tags"] = sn["tags"]
        if sn.get("defaultLanguage"):
            body["snippet"]["defaultLanguage"] = sn["defaultLanguage"]
        parts.append("snippet")
    if args.privacy is not None:
        st = {k: res["status"][k] for k in WRITABLE_STATUS if k in res["status"]}
        st["privacyStatus"] = args.privacy
        body["status"] = st
        parts.append("status")
    ctx.call("videos.update", ctx.svc.videos().update(part=",".join(parts), body=body))
    return finish(args, {"video_id": args.video_id, "updated": parts}, 0, f"updated {args.video_id}: {', '.join(parts)}")


def cmd_delete(args, ctx_factory):
    if not args.yes:
        raise Usage("refusing to delete without --yes")
    ctx = ctx_factory()
    ctx.call("videos.delete", ctx.svc.videos().delete(id=args.video_id))
    return finish(args, {"deleted": args.video_id}, 0, f"deleted {args.video_id}")


# ---------------------------------------------------------------- whoami / inventory

def cmd_whoami(args, ctx_factory):
    ctx = ctx_factory()
    r = ctx.call("channels.list", ctx.svc.channels().list(part="snippet", mine=True))
    items = r.get("items", [])
    if not items:
        raise Fail("token has no channel")
    ch = {"id": items[0]["id"], "title": items[0]["snippet"]["title"]}
    return finish(args, ch, 0, f"{ch['id']}  {ch['title']}")


def parse_duration(iso):
    m = re.fullmatch(r"P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", iso or "")
    if not m:
        return None
    d, h, mi, s = (int(x or 0) for x in m.groups())
    return d * 86400 + h * 3600 + mi * 60 + s


def collect_inventory(ctx):
    ch = ctx.call("channels.list", ctx.svc.channels().list(part="snippet,contentDetails", mine=True))["items"][0]
    uploads = ch["contentDetails"]["relatedPlaylists"]["uploads"]
    ids = [x["videoId"] for x in list_playlist(ctx, uploads)]
    videos = []
    for i in range(0, len(ids), 50):
        r = ctx.call("videos.list", ctx.svc.videos().list(part="snippet,status,contentDetails", id=",".join(ids[i:i + 50])))
        for v in r.get("items", []):
            videos.append({"id": v["id"], "title": v["snippet"]["title"], "privacy": v["status"]["privacyStatus"],
                           "duration": v["contentDetails"].get("duration"),
                           "duration_seconds": parse_duration(v["contentDetails"].get("duration")),
                           "has_captions": str(v["contentDetails"].get("caption")).lower() == "true"})
    playlists, token = [], None
    while True:
        r = ctx.call("playlists.list", ctx.svc.playlists().list(
            part="snippet", mine=True, maxResults=50, **({"pageToken": token} if token else {})))
        for p in r.get("items", []):
            playlists.append({"id": p["id"], "title": p["snippet"]["title"],
                              "items": [{"videoId": x["videoId"], "position": x["position"], "title": x["title"]}
                                        for x in list_playlist(ctx, p["id"])]})
        token = r.get("nextPageToken")
        if not token:
            break
    return {"channel": {"id": ch["id"], "title": ch["snippet"]["title"]}, "videos": videos, "playlists": playlists}


def cmd_inventory(args, ctx_factory):
    inv = collect_inventory(ctx_factory())
    if args.out:
        Path(args.out).write_text(redact(json.dumps(inv, indent=1, ensure_ascii=False)) + "\n", encoding="utf-8")
    text = (f"{inv['channel']['title']} ({inv['channel']['id']}): {len(inv['videos'])} videos, "
            f"{len(inv['playlists'])} playlists" + (f"; wrote {args.out}" if args.out else ""))
    return finish(args, inv if args.json else {"summary": text}, 0, text)


# ---------------------------------------------------------------- verify

def read_order_file(path, ledger):
    p = Path(path)
    text = p.read_text(encoding="utf-8").strip()
    try:
        toks = json.loads(text)
        if not isinstance(toks, list):
            raise ValueError
    except ValueError:
        toks = [ln.strip() for ln in text.splitlines() if ln.strip() and not ln.strip().startswith("#")]
    return [ledger.resolve(str(t)) for t in toks]


def cmd_verify(args, ctx_factory):
    ledger = Ledger(args.ledger)
    films = ledger.films()
    problems, checked = [], []
    ctx = ctx_factory()
    want = {}
    for k, e in films.items():
        vid = video_id_from_link(e.get("link"))
        if vid:
            want[k] = vid
    ids = list(want.values())
    found = {}
    for i in range(0, len(ids), 50):
        r = ctx.call("videos.list", ctx.svc.videos().list(part="status,contentDetails", id=",".join(ids[i:i + 50])))
        for v in r.get("items", []):
            found[v["id"]] = v
    for k in sorted(want, key=numkey):
        e, vid = films[k], want[k]
        v = found.get(vid)
        row = {"n": k, "id": vid, "ok": True, "issues": []}
        if v is None:
            row["issues"].append("missing")
        else:
            actual = v["status"]["privacyStatus"]
            if e.get("visibility") and e["visibility"].lower() != actual:
                row["issues"].append(f"privacy {actual} != ledger {e['visibility']}")
            has = str(v["contentDetails"].get("caption")).lower() == "true"
            if e.get("captions") and not has:
                row["issues"].append("captions missing")
        row["ok"] = not row["issues"]
        checked.append(row)
        problems += [f"n={k} ({vid}): {x}" for x in row["issues"]]
    orders = []
    for spec in args.playlist or []:
        pid, _, path = spec.partition("=")
        if not path:
            raise Usage("--playlist expects id=expected-order-file")
        expected = read_order_file(path, ledger)
        actual = [x["videoId"] for x in list_playlist(ctx, pid)]
        filt = [v for v in actual if v in set(expected)]
        ok = filt == expected
        extras = len(actual) - len(filt)
        orders.append({"playlist": pid, "ok": ok, "extras": extras})
        if not ok:
            problems.append(f"playlist {pid}: order differs from {path}")
    result = {"checked": checked, "playlists": orders, "problems": problems, "ok": not problems}
    text = f"verified {len(checked)} film(s), {len(orders)} playlist order(s): " + ("OK" if not problems else f"{len(problems)} problem(s)")
    if problems and not args.json:
        text += "\n  " + "\n  ".join(problems)
    return finish(args, result, 0 if not problems else 1, text)


# ---------------------------------------------------------------- auth

def cmd_auth(args, ctx_factory):
    from google_auth_oauthlib.flow import InstalledAppFlow
    pdir = profile_dir(args.profile, args.profile_dir)
    secret = pdir / "client_secret.json"
    if not secret.exists():
        raise Fail(f"missing {secret}: create a Desktop-app OAuth client in Google Cloud and save it there")
    register_secrets_from(json.loads(secret.read_text(encoding="utf-8")))
    flow = InstalledAppFlow.from_client_secrets_file(str(secret), SCOPES)
    creds = flow.run_local_server(port=0, prompt="consent", access_type="offline")
    register_secret(creds.token)
    register_secret(creds.refresh_token)
    if not creds.refresh_token:
        raise Fail("Google returned no refresh token; revoke the app at myaccount.google.com/permissions and retry")
    write_secret_file(pdir / "token.json", creds.to_json())
    return finish(args, {"token": str(pdir / "token.json")}, 0, f"saved {pdir / 'token.json'} (user-only)")


# ---------------------------------------------------------------- CLI

def meter_path(args):
    return profile_dir(args.profile, getattr(args, "profile_dir", None)) / "quota.json"


def finish(args, result, code, text):
    if getattr(args, "json", False):
        emit(json.dumps(result, indent=1, ensure_ascii=False, default=str))
    elif text:
        emit(text)
    return code


def build_parser():
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--profile", default=DEFAULT_PROFILE, help="credential profile (default: abacare)")
    common.add_argument("--profile-dir", help="override the credential directory")
    common.add_argument("--json", action="store_true", help="machine-readable output")
    ap = argparse.ArgumentParser(prog="youtube_publish.py", description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)

    def add(name, fn, **kw):
        p = sub.add_parser(name, parents=[common], **kw)
        p.set_defaults(fn=fn)
        return p

    add("auth", cmd_auth, help="one-time interactive OAuth; saves token.json")
    add("whoami", cmd_whoami, help="channel id and title for the token")
    p = add("inventory", cmd_inventory, help="every video and playlist on the channel")
    p.add_argument("--out", help="write the inventory JSON here")
    p = add("publish", cmd_publish, help="upload films from a manifest, resumable via the ledger")
    p.add_argument("manifest")
    p.add_argument("--ledger", required=True)
    p.add_argument("--dry-run", action="store_true", help="no API calls; print plan and quota estimate")
    p.add_argument("--force", action="store_true", help="run even if the estimate exceeds remaining quota")
    p = add("playlist-order", cmd_playlist_order, help="reorder a playlist with the fewest moves")
    p.add_argument("playlist_id")
    p.add_argument("order", nargs="+", help="video ids, or ledger keys with --ledger, in the wanted order")
    p.add_argument("--ledger")
    p.add_argument("--dry-run", action="store_true")
    p = add("update-meta", cmd_update_meta, help="change title, description or privacy")
    p.add_argument("video_id")
    p.add_argument("--title")
    p.add_argument("--description")
    p.add_argument("--privacy", choices=PRIVACY)
    p = add("delete", cmd_delete, help="delete a video (needs --yes)")
    p.add_argument("video_id")
    p.add_argument("--yes", action="store_true")
    p = add("verify", cmd_verify, help="check ledger links, privacy, captions and playlist order")
    p.add_argument("--ledger", required=True)
    p.add_argument("--playlist", action="append", metavar="ID=ORDER_FILE")
    return ap


def main(argv=None, ctx_factory=None):
    args = build_parser().parse_args(argv)
    try:
        if args.cmd == "auth":
            return args.fn(args, None)
        if ctx_factory is None:
            def ctx_factory():
                pdir = profile_dir(args.profile, args.profile_dir)
                return Ctx(build_service(pdir), Meter(pdir / "quota.json"))
        return args.fn(args, ctx_factory)
    except Usage as e:
        emit(f"error: {redact(e)}", sys.stderr)
        return 2
    except QuotaExceeded as e:
        emit(f"quotaExceeded: stopped. {redact(e)}", sys.stderr)
        return 3
    except Fail as e:
        emit(f"error: {redact(e)}", sys.stderr)
        return 1
    except Exception as e:
        emit(f"error: {type(e).__name__}: {redact(e)}", sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
