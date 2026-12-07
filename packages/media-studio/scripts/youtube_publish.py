#!/usr/bin/env python3
"""youtube_publish.py: publish and manage a YouTube channel through the YouTube Data API v3.

Replaces browser automation of YouTube Studio. Nothing here is channel-specific: a profile
(--profile, default "abacare") selects the credential directory
%LOCALAPPDATA%\\AgentHub\\youtube\\<profile>\\ holding client_secret.json and token.json.

Commands: auth, whoami, inventory, publish, playlist-order, update-meta, delete, verify, stats,
captions, playlists, thumbnail, channel, comments.
Only the youtube.force-ssl and yt-analytics.readonly scopes are requested. No secret, token or client secret is ever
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

SCOPE_DATA = "https://www.googleapis.com/auth/youtube.force-ssl"
SCOPE_ANALYTICS = "https://www.googleapis.com/auth/yt-analytics.readonly"
SCOPES = [SCOPE_DATA, SCOPE_ANALYTICS]
DEFAULT_PROFILE = "abacare"
PRIVACY = ("public", "unlisted", "private")
OLD_ACTIONS = ("delete", "unlist", "keep")
DAILY_SHARED = 10000
DAILY_INSERTS = 100

# (bucket, units). "insert" is the separate 100-a-day videos.insert bucket.
# Calls that create something: a blind retry after a transient error can create it twice.
NON_IDEMPOTENT = frozenset({"playlists.insert", "playlistItems.insert", "captions.insert",
                            "playlistImages.insert", "channelSections.insert", "channelBanners.insert"})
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
    "captions.list": ("shared", 50),
    "captions.update": ("shared", 450),
    "captions.delete": ("shared", 50),
    "playlists.update": ("shared", 50),
    "playlists.delete": ("shared", 50),
    "playlistImages.list": ("shared", 1),
    "playlistImages.insert": ("shared", 50),
    "playlistImages.update": ("shared", 50),
    "channels.update": ("shared", 50),
    "channelBanners.insert": ("shared", 50),
    "watermarks.set": ("shared", 50),
    "watermarks.unset": ("shared", 50),
    "channelSections.list": ("shared", 1),
    "channelSections.insert": ("shared", 50),
    "channelSections.update": ("shared", 50),
    "channelSections.delete": ("shared", 50),
    "commentThreads.list": ("shared", 1),
    "comments.setModerationStatus": ("shared", 50),
    "reports.query": ("analytics", 0),  # YouTube Analytics API: its own quota, not the Data API 10,000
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
        if bucket == "analytics":
            return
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

    def __init__(self, svc, meter=None, sleep=time.sleep, analytics=None, analytics_factory=None):
        self.svc = svc
        self._analytics = analytics
        self.analytics_factory = analytics_factory
        self.meter = meter or Meter()
        self.sleep = sleep
        self.calls = []

    @property
    def analytics(self):
        if self._analytics is None and self.analytics_factory:
            self._analytics = self.analytics_factory()
        if self._analytics is None:
            raise Fail("no YouTube Analytics service available")
        return self._analytics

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
                # An insert that failed in transit may still have been applied; resending it can create a
                # duplicate playlist, comment or upload. Reads, updates, sets and deletes are idempotent.
                if is_transient(e) and attempt < 5 and name not in NON_IDEMPOTENT:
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


def token_scopes(raw):
    sc = raw.get("scopes") or raw.get("scope") or []
    if isinstance(sc, str):
        sc = sc.split()
    return set(sc)


def load_credentials(pdir, need_scope=None):
    """Load token.json using the scopes it was granted. A token saved before the analytics scope was
    added only covers the Data API, so a missing `need_scope` means the owner must re-run auth."""
    token = Path(pdir) / "token.json"
    if not token.exists():
        raise Fail(f"no token at {token}; run: youtube_publish.py auth --profile <name>")
    raw = json.loads(token.read_text(encoding="utf-8"))
    register_secrets_from(raw)
    granted = token_scopes(raw)
    if need_scope and need_scope not in granted:
        raise Fail(f"saved token lacks the {need_scope.rsplit('/', 1)[-1]} scope: re-run auth "
                   f"(youtube_publish.py auth --profile <name>) to grant it")
    from google.auth.transport.requests import Request
    from google.oauth2.credentials import Credentials
    creds = Credentials.from_authorized_user_info(raw, sorted(granted) or SCOPES)
    if not creds.valid:
        creds.refresh(Request())
        register_secret(creds.token)
        write_secret_file(token, creds.to_json())
    return creds


def build_service(pdir):
    creds = load_credentials(pdir, SCOPE_DATA)  # scope check first: a stale token must say "re-run auth"
    from googleapiclient.discovery import build
    return build("youtube", "v3", credentials=creds, cache_discovery=False)


def build_analytics(pdir):
    creds = load_credentials(pdir, SCOPE_ANALYTICS)  # scope check first: a stale token must say "re-run auth"
    from googleapiclient.discovery import build
    return build("youtubeAnalytics", "v2", credentials=creds, cache_discovery=False)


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
        if it.get("category") is not None and not re.fullmatch(r"\d{1,3}", str(it["category"])):
            errors.append(f"{where}: category must be a numeric YouTube category id (Education is 27)")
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
        if it.get("thumbnail"):
            try:
                check_image(it["thumbnail"], (".png", ".jpg", ".jpeg", ".gif"), 2 * 1024 * 1024)
            except Usage as e:
                errors.append(f"{where}: thumbnail: {e}")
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
    if item.get("thumbnail") and not (entry and entry.get("thumbnail")):
        steps.append("thumbnail")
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
        elif s == "thumbnail":
            sh += 50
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
        snippet = {"title": item["title"], "description": item["description"]}
        if item.get("category") is not None:
            snippet["categoryId"] = str(item["category"])
        body = {"snippet": snippet,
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

    if "thumbnail" in steps:
        ctx.call("thumbnails.set", ctx.svc.thumbnails().set(videoId=vid, media_body=image_media(item["thumbnail"])))
        ledger.update(n, thumbnail=True)
        done.append("thumbnail")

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
            result["quota_error"] = str(e)
            say(args, f"quotaExceeded at n={it['n']}: ledger saved. Left: {', '.join(left)}. Re-run after midnight Pacific.")
            say(args, f"API said: {e}")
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


def cmd_delete(args, ctx_factory):
    if not args.yes:
        raise Usage("refusing to delete without --yes")
    if quota_gate(args, [("videos.delete", 1)]):
        return dry(args, video_id=args.video_id)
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


# ---------------------------------------------------------------- stats (YouTube Analytics API v2)

STAT_METRICS = "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained"
LAG_NOTE = "Note: analytics data lags about 1-2 days. The Analytics API has its own quota, separate from the Data API."


def parse_day(text, flag):
    try:
        return dt.date.fromisoformat(text)
    except (TypeError, ValueError):
        raise Usage(f"{flag} must be YYYY-MM-DD, got {text!r}")


def analytics_query(ctx, **params):
    """One reports.query call; returns a list of {column: value} rows."""
    try:
        r = ctx.call("reports.query", ctx.analytics.reports().query(ids="channel==MINE", **params))
    except (QuotaExceeded, Fail):
        raise
    except Exception as e:
        if http_status(e) == 403 and "insufficientPermissions" in http_reasons(e):
            raise Fail("token lacks the yt-analytics.readonly scope: re-run auth "
                       "(youtube_publish.py auth --profile <name>)") from e
        raise
    heads = [h["name"] for h in r.get("columnHeaders", [])]
    return [dict(zip(heads, row)) for row in r.get("rows") or []]


def format_table(rows, cols):
    def cell(v):
        return f"{v:.2f}".rstrip("0").rstrip(".") if isinstance(v, float) else str(v)
    grid = [cols] + [[cell(r.get(c, "")) for c in cols] for r in rows]
    widths = [max(len(g[i]) for g in grid) for i in range(len(cols))]
    return "\n".join("  ".join(v.ljust(w) for v, w in zip(g, widths)).rstrip() for g in grid)


def cmd_stats(args, ctx_factory):
    end = parse_day(args.end, "--end") if args.end else dt.date.today()
    start = parse_day(args.start, "--start") if args.start else end - dt.timedelta(days=28)
    if start > end:
        raise Usage("--start is after --end")
    if args.retention and not args.video:
        raise Usage("--retention needs --video <id>")
    if args.video and args.playlist:
        raise Usage("use only one of --video and --playlist")
    if args.retention and args.by:
        raise Usage("--retention cannot be combined with --by")
    ledger = Ledger(args.ledger) if args.ledger else None
    ctx = ctx_factory()
    ctx.analytics  # fail early with "re-run auth" before any other API call
    ids = [args.video] if args.video else []
    if args.playlist:
        ids = [x["videoId"] for x in list_playlist(ctx, args.playlist)]
        if not ids:
            raise Fail(f"playlist {args.playlist} has no videos")
    if len(ids) > 500:
        raise Usage("too many videos for one Analytics filter (max 500)")
    base = {"startDate": start.isoformat(), "endDate": end.isoformat()}
    if ids:
        base["filters"] = "video==" + ",".join(ids)
    if args.retention:
        rows = analytics_query(ctx, metrics="audienceWatchRatio", dimensions="elapsedVideoTimeRatio",
                               sort="elapsedVideoTimeRatio", **base)
        cols, kind = ["elapsedVideoTimeRatio", "audienceWatchRatio"], "retention"
    elif args.by == "day":
        rows = analytics_query(ctx, metrics=STAT_METRICS, dimensions="day", sort="day", **base)
        cols, kind = ["day"] + STAT_METRICS.split(","), "day"
    elif args.by == "traffic":
        rows = analytics_query(ctx, metrics="views,estimatedMinutesWatched", dimensions="insightTrafficSourceType",
                               sort="-views", **base)
        cols, kind = ["insightTrafficSourceType", "views", "estimatedMinutesWatched"], "traffic"
    else:
        rows = analytics_query(ctx, metrics=STAT_METRICS, dimensions="video", sort="-views", maxResults=200, **base)
        cols, kind = ["video"] + STAT_METRICS.split(","), "video"
        if ledger:
            labels = {}
            for k, e in ledger.films().items():
                vid = video_id_from_link(e.get("link"))
                if vid:
                    labels[vid] = f"{k} {e.get('title', '')}".strip()
            for r in rows:
                r["film"] = labels.get(r["video"], "")
            cols = ["film"] + cols
    result = {"kind": kind, "start": base["startDate"], "end": base["endDate"], "columns": cols, "rows": rows}
    text = f"{kind} {base['startDate']}..{base['endDate']} ({len(rows)} rows)\n" + format_table(rows, cols) + "\n" + LAG_NOTE
    return finish(args, result, 0, text)


# ---------------------------------------------------------------- shared helpers for write commands

IMAGE_MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp"}


def check_image(path, exts=(".png", ".jpg", ".jpeg", ".gif"), max_bytes=None):
    p = Path(path)
    if not p.is_file():
        raise Usage(f"image not found: {path}")
    if p.suffix.lower() not in exts:
        raise Usage(f"{p.name}: expected one of {', '.join(exts)}")
    if max_bytes and p.stat().st_size > max_bytes:
        raise Usage(f"{p.name}: over {max_bytes // (1024 * 1024)} MB")
    return str(p)


def image_media(path):
    return media_file(path, IMAGE_MIME.get(Path(path).suffix.lower(), "application/octet-stream"), resumable=False)


def ops_cost(ops):
    ins = sh = 0
    for name, count in ops:
        bucket, units = COSTS[name]
        if bucket == "insert":
            ins += units * count
        elif bucket == "shared":
            sh += units * count
    return ins, sh


def quota_gate(args, ops, meter=None):
    """Print the estimated quota of the writes about to happen; refuse when it exceeds the remaining
    daily estimate unless --force. Returns True when --dry-run (the caller must then write nothing)."""
    meter = meter or Meter(meter_path(args))
    ins, sh = ops_cost(ops)
    rem = meter.remaining()
    say(args, f"Estimated quota: {sh} shared units of {rem['shared']} remaining"
              + (f", {ins} videos.insert of {rem['insert']}" if ins else "")
              + " (local estimate; resets midnight Pacific)")
    if getattr(args, "dry_run", False):
        say(args, "dry run: no write calls made")
        return True
    if (ins > rem["insert"] or sh > rem["shared"]) and not getattr(args, "force", False):
        raise Fail("estimated quota exceeds the remaining daily estimate; pass --force to run anyway")
    return False


def dry(args, **result):
    result["dry_run"] = True
    return finish(args, result, 0, None)


# ---------------------------------------------------------------- captions

def list_captions(ctx, video_id):
    r = ctx.call("captions.list", ctx.svc.captions().list(part="snippet", videoId=video_id))
    out = []
    for c in r.get("items", []):
        sn = c["snippet"]
        out.append({"id": c["id"], "language": sn.get("language"), "name": sn.get("name", ""),
                    "trackKind": sn.get("trackKind"), "isDraft": sn.get("isDraft", False),
                    "lastUpdated": sn.get("lastUpdated")})
    return out


def cmd_captions_list(args, ctx_factory):
    tracks = list_captions(ctx_factory(), args.video_id)
    text = format_table(tracks, ["id", "language", "name", "trackKind", "isDraft", "lastUpdated"]) if tracks else "no caption tracks"
    return finish(args, {"video_id": args.video_id, "tracks": tracks}, 0, text)


def cmd_captions_replace(args, ctx_factory):
    path = Path(args.file)
    if not path.is_file():
        raise Usage(f"caption file not found: {args.file}")
    if quota_gate(args, [("captions.list", 1), ("captions.update", 1)]):
        return dry(args, video_id=args.video_id, plan="list tracks, update the matching track in place, else insert")
    ctx = ctx_factory()
    tracks = list_captions(ctx, args.video_id)
    match = next((t for t in tracks if t["language"] == args.lang and t["name"] == args.name and t["trackKind"] != "asr"), None)
    action = "inserted"
    new = {"snippet": {"videoId": args.video_id, "language": args.lang, "name": args.name, "isDraft": False}}
    if match:
        try:
            ctx.call("captions.update", ctx.svc.captions().update(
                part="snippet", body={"id": match["id"], "snippet": {"isDraft": False}},
                media_body=media_file(path, "application/octet-stream", resumable=False)))
            action = "updated"
        except (QuotaExceeded, Fail):
            raise
        except Exception as e:
            if http_status(e) not in (400, 404, 409):
                raise
            ctx.call("captions.delete", ctx.svc.captions().delete(id=match["id"]))
            action = "replaced (delete+insert)"
    if action != "updated":
        ctx.call("captions.insert", ctx.svc.captions().insert(
            part="snippet", body=new, media_body=media_file(path, "application/octet-stream", resumable=False)))
    return finish(args, {"video_id": args.video_id, "action": action}, 0, f"captions {action} for {args.video_id}")


def cmd_captions_delete(args, ctx_factory):
    if not args.yes:
        raise Usage("refusing to delete without --yes")
    if quota_gate(args, [("captions.delete", 1)]):
        return dry(args, caption_id=args.caption_id)
    ctx = ctx_factory()
    ctx.call("captions.delete", ctx.svc.captions().delete(id=args.caption_id))
    return finish(args, {"deleted": args.caption_id}, 0, f"deleted caption {args.caption_id}")


# ---------------------------------------------------------------- playlists

def cmd_pl_create(args, ctx_factory):
    if quota_gate(args, [("playlists.insert", 1)]):
        return dry(args, title=args.title)
    ctx = ctx_factory()
    body = {"snippet": {"title": args.title, "description": args.description}, "status": {"privacyStatus": args.privacy}}
    r = ctx.call("playlists.insert", ctx.svc.playlists().insert(part="snippet,status", body=body))
    return finish(args, {"id": r["id"], "title": args.title}, 0, f"created playlist {r['id']}  {args.title}")


def cmd_pl_update(args, ctx_factory):
    if args.title is None and args.description is None and args.privacy is None:
        raise Usage("nothing to update: pass --title, --description and/or --privacy")
    ctx = ctx_factory()
    r = ctx.call("playlists.list", ctx.svc.playlists().list(part="snippet,status", id=args.playlist_id))
    if not r.get("items"):
        raise Fail(f"playlist {args.playlist_id} not found")
    cur = r["items"][0]
    sn, st = cur["snippet"], cur.get("status", {})
    new_sn = {"title": args.title if args.title is not None else sn["title"],
              "description": args.description if args.description is not None else sn.get("description", "")}
    new_st = {"privacyStatus": args.privacy if args.privacy is not None else st.get("privacyStatus", "private")}
    if new_sn["title"] == sn["title"] and new_sn["description"] == sn.get("description", "") \
            and new_st["privacyStatus"] == st.get("privacyStatus"):
        return finish(args, {"id": args.playlist_id, "changed": False}, 0, "already up to date")
    if quota_gate(args, [("playlists.update", 1)]):
        return dry(args, id=args.playlist_id, changed=True)
    ctx.call("playlists.update", ctx.svc.playlists().update(
        part="snippet,status", body={"id": args.playlist_id, "snippet": new_sn, "status": new_st}))
    return finish(args, {"id": args.playlist_id, "changed": True}, 0, f"updated playlist {args.playlist_id}")


def cmd_pl_delete(args, ctx_factory):
    if not args.yes:
        raise Usage("refusing to delete without --yes")
    if quota_gate(args, [("playlists.delete", 1)]):
        return dry(args, id=args.playlist_id)
    ctx = ctx_factory()
    ctx.call("playlists.delete", ctx.svc.playlists().delete(id=args.playlist_id))
    return finish(args, {"deleted": args.playlist_id}, 0, f"deleted playlist {args.playlist_id}")


def cmd_pl_cover(args, ctx_factory):
    path = check_image(args.image, (".png", ".jpg", ".jpeg"))
    if quota_gate(args, [("playlistImages.list", 1), ("playlistImages.insert", 1)]):
        return dry(args, id=args.playlist_id)
    ctx = ctx_factory()
    r = ctx.call("playlistImages.list", ctx.svc.playlistImages().list(part="snippet", parent=args.playlist_id))
    snippet = {"playlistId": args.playlist_id, "type": "hero"}
    if r.get("items"):
        ctx.call("playlistImages.update", ctx.svc.playlistImages().update(
            part="snippet", body={"id": r["items"][0]["id"], "snippet": snippet}, media_body=image_media(path)))
        action = "updated"
    else:
        ctx.call("playlistImages.insert", ctx.svc.playlistImages().insert(
            part="snippet", body={"snippet": snippet}, media_body=image_media(path)))
        action = "set"
    return finish(args, {"id": args.playlist_id, "action": action}, 0, f"playlist cover {action} for {args.playlist_id}")


# ---------------------------------------------------------------- thumbnail

def cmd_thumbnail(args, ctx_factory):
    path = check_image(args.image, (".png", ".jpg", ".jpeg", ".gif"), 2 * 1024 * 1024)
    if quota_gate(args, [("thumbnails.set", 1)]):
        return dry(args, video_id=args.video_id)
    ctx = ctx_factory()
    ctx.call("thumbnails.set", ctx.svc.thumbnails().set(videoId=args.video_id, media_body=image_media(path)))
    return finish(args, {"video_id": args.video_id, "thumbnail": "set"}, 0, f"thumbnail set for {args.video_id}")


# ---------------------------------------------------------------- comments (read and moderate; never post)

def cmd_comments_list(args, ctx_factory):
    since = None
    if args.since:
        since = dt.datetime.combine(parse_day(args.since, "--since"), dt.time.min, tzinfo=dt.timezone.utc)
    ctx = ctx_factory()
    params = {"part": "snippet", "maxResults": 100, "order": "time", "textFormat": "plainText"}
    if args.video:
        params["videoId"] = args.video
    else:
        ch = ctx.call("channels.list", ctx.svc.channels().list(part="id", mine=True))["items"][0]["id"]
        params["allThreadsRelatedToChannelId"] = ch
    if args.status:
        params["moderationStatus"] = args.status
    rows, token, done = [], None, False
    while not done and len(rows) < args.max:
        r = ctx.call("commentThreads.list", ctx.svc.commentThreads().list(**params, **({"pageToken": token} if token else {})))
        for th in r.get("items", []):
            top = th["snippet"]["topLevelComment"]
            sn = top["snippet"]
            when = sn.get("publishedAt", "")
            if since and when and dt.datetime.fromisoformat(when.replace("Z", "+00:00")) < since:
                done = True
                break
            rows.append({"id": top["id"], "video": sn.get("videoId") or th["snippet"].get("videoId"),
                         "author": sn.get("authorDisplayName"), "published": when,
                         "replies": th["snippet"].get("totalReplyCount", 0),
                         "text": " ".join((sn.get("textDisplay") or "").split())[:300]})
            if len(rows) >= args.max:
                break
        token = r.get("nextPageToken")
        if not token:
            break
    text = f"{len(rows)} comment(s)\n" + format_table(rows, ["id", "video", "author", "published", "text"]) if rows else "no comments"
    return finish(args, {"comments": rows}, 0, text)


def cmd_comments_moderate(args, ctx_factory):
    if quota_gate(args, [("comments.setModerationStatus", 1)]):
        return dry(args, comment_id=args.comment_id, status=args.status)
    ctx = ctx_factory()
    ctx.call("comments.setModerationStatus", ctx.svc.comments().setModerationStatus(
        id=args.comment_id, moderationStatus=args.status))
    return finish(args, {"comment_id": args.comment_id, "status": args.status}, 0,
                  f"comment {args.comment_id} -> {args.status}")


# ---------------------------------------------------------------- bulk and single video metadata

def video_changes(res, title=None, description=None, privacy=None, kids=None):
    """Compare a videos.list resource with the wanted fields. Returns (parts, body, changed) or None."""
    sn, st = res["snippet"], res["status"]
    parts, body, changed = [], {"id": res["id"]}, []
    new_title = sn["title"] if title is None else title
    new_desc = sn.get("description", "") if description is None else description
    if new_title != sn["title"] or new_desc != sn.get("description", ""):
        body["snippet"] = {"title": new_title, "description": new_desc, "categoryId": sn["categoryId"]}
        if sn.get("tags"):
            body["snippet"]["tags"] = sn["tags"]
        if sn.get("defaultLanguage"):
            body["snippet"]["defaultLanguage"] = sn["defaultLanguage"]
        parts.append("snippet")
        changed += [f for f, a, b in (("title", new_title, sn["title"]), ("description", new_desc, sn.get("description", ""))) if a != b]
    new_st = {k: st[k] for k in WRITABLE_STATUS if k in st}
    if privacy is not None and privacy != st["privacyStatus"]:
        new_st["privacyStatus"] = privacy
        changed.append("privacy")
    if kids is not None and kids != st.get("selfDeclaredMadeForKids", False):
        new_st["selfDeclaredMadeForKids"] = kids
        changed.append("made_for_kids")
    if "privacy" in changed or "made_for_kids" in changed:
        body["status"] = new_st
        parts.append("status")
    return (parts, body, changed) if parts else None


def load_meta_manifest(path):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise Usage(f"cannot read {path}: {redact(e)}")
    items = data.get("items") if isinstance(data, dict) else data
    if not isinstance(items, list) or not items:
        raise Usage("manifest must be a non-empty list (or {\"items\": [...]})")
    out, errors, seen = [], [], set()
    for i, raw in enumerate(items):
        vid = (raw.get("id") or raw.get("video_id")) if isinstance(raw, dict) else None
        if not isinstance(vid, str) or not re.fullmatch(r"[\w-]{11}", vid):
            errors.append(f"item {i}: needs an 11-character id (or video_id)")
            continue
        if vid in seen:
            errors.append(f"item {i}: duplicate id {vid}")
        seen.add(vid)
        it = {"id": vid, "title": raw.get("title"), "description": raw.get("description"),
              "privacy": raw.get("privacy"), "kids": raw.get("made_for_kids")}
        if it["privacy"] is not None and it["privacy"] not in PRIVACY:
            errors.append(f"{vid}: privacy must be one of {', '.join(PRIVACY)}")
        if it["title"] is not None and (not it["title"] or len(it["title"]) > 100 or "<" in it["title"] or ">" in it["title"]):
            errors.append(f"{vid}: bad title")
        if it["description"] is not None and (len(it["description"].encode("utf-8")) > 5000 or "<" in it["description"] or ">" in it["description"]):
            errors.append(f"{vid}: bad description")
        if it["kids"] is not None and not isinstance(it["kids"], bool):
            errors.append(f"{vid}: made_for_kids must be true or false")
        if all(it[k] is None for k in ("title", "description", "privacy", "kids")):
            errors.append(f"{vid}: nothing to change")
        out.append(it)
    if errors:
        raise Usage("manifest invalid:\n  " + "\n  ".join(errors))
    return out


def cmd_update_meta(args, ctx_factory):
    if args.from_manifest:
        if args.video_id or any(v is not None for v in (args.title, args.description, args.privacy, args.made_for_kids)):
            raise Usage("--from cannot be combined with a video id or field options")
        items = load_meta_manifest(args.from_manifest)
    else:
        if not args.video_id:
            raise Usage("pass a video id (or --from manifest.json)")
        kids = None if args.made_for_kids is None else args.made_for_kids == "true"
        if args.title is None and args.description is None and args.privacy is None and kids is None:
            raise Usage("nothing to update: pass --title, --description, --privacy and/or --made-for-kids")
        items = [{"id": args.video_id, "title": args.title, "description": args.description,
                  "privacy": args.privacy, "kids": kids}]
    ctx = ctx_factory()
    found = {}
    ids = [it["id"] for it in items]
    for i in range(0, len(ids), 50):
        r = ctx.call("videos.list", ctx.svc.videos().list(part="snippet,status", id=",".join(ids[i:i + 50])))
        for v in r.get("items", []):
            found[v["id"]] = v
    plan, unchanged, missing = [], [], []
    for it in items:
        res = found.get(it["id"])
        if res is None:
            missing.append(it["id"])
            continue
        ch = video_changes(res, it["title"], it["description"], it["privacy"], it["kids"])
        if ch is None:
            unchanged.append(it["id"])
        else:
            plan.append((it["id"], ch))
    result = {"updated": [], "unchanged": unchanged, "missing": missing, "would_update": [p[0] for p in plan]}
    for vid, (_parts, _body, changed) in plan:
        say(args, f"{vid}: {', '.join(changed)}")
    code = 1 if missing else 0
    if plan and quota_gate(args, [("videos.update", len(plan))]):
        result["dry_run"] = True
        return finish(args, result, code, None)
    for vid, (parts, body, _changed) in plan:
        try:
            ctx.call("videos.update", ctx.svc.videos().update(part=",".join(parts), body=body))
        except QuotaExceeded:
            result["quota_stopped"] = True
            say(args, f"quotaExceeded: {len(plan) - len(result['updated'])} left; re-run after midnight Pacific (idempotent)")
            return finish(args, result, 3, None)
        result["updated"].append(vid)
    text = (f"updated {len(result['updated'])}, already correct {len(unchanged)}, missing {len(missing)}"
            + ("".join(f"\n  missing: {m}" for m in missing)))
    return finish(args, result, code, text)


# ---------------------------------------------------------------- channel: branding, banner, watermark, sections

BRAND_KEYS = ("description", "keywords", "defaultLanguage", "country", "unsubscribedTrailer")
SECTION_TYPES = ("singlePlaylist", "multiplePlaylists", "allPlaylists", "recentUploads", "popularUploads",
                 "completedEvents", "liveEvents", "upcomingEvents")


def norm_keywords(v):
    if isinstance(v, list):
        return " ".join(f'"{k}"' if " " in k else k for k in v)
    return " ".join(str(v).split())


def load_channel_decl(path):
    try:
        decl = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        raise Usage(f"cannot read {path}: {redact(e)}")
    if not isinstance(decl, dict):
        raise Usage("channel file must be a JSON object")
    unknown = set(decl) - {"branding", "banner", "watermark", "sections"}
    errors = [f"unknown key {k}" for k in sorted(unknown)]
    base = Path(path).resolve().parent

    def rel(p):
        q = Path(p)
        return str(q if q.is_absolute() else base / q)

    br = decl.get("branding")
    if br is not None:
        if not isinstance(br, dict) or set(br) - set(BRAND_KEYS):
            errors.append(f"branding keys must be among {', '.join(BRAND_KEYS)}")
        else:
            br = dict(br)
            if "keywords" in br:
                br["keywords"] = norm_keywords(br["keywords"])
            decl["branding"] = br
    if decl.get("banner") is not None:
        try:
            decl["banner"] = check_image(rel(decl["banner"]), (".png", ".jpg", ".jpeg", ".gif"), 6 * 1024 * 1024)
        except Usage as e:
            errors.append(f"banner: {e}")
    wm = decl.get("watermark")
    if wm is not None:
        if not isinstance(wm, dict) or "image" not in wm:
            errors.append("watermark must be null or {image, timing?, position?}")
        else:
            try:
                wm = dict(wm, image=check_image(rel(wm["image"]), (".png",)))
            except Usage as e:
                errors.append(f"watermark: {e}")
            wm.setdefault("timing", {"type": "offsetFromStart", "offsetMs": 0})
            wm.setdefault("position", "topRight")
            decl["watermark"] = wm
    secs = []
    for i, sec in enumerate(decl.get("sections") or []):
        t = sec.get("type") if isinstance(sec, dict) else None
        if t not in SECTION_TYPES:
            errors.append(f"sections[{i}]: type must be one of {', '.join(SECTION_TYPES)}")
            continue
        pls = [sec["playlist"]] if t == "singlePlaylist" and sec.get("playlist") else list(sec.get("playlists") or [])
        if t == "singlePlaylist" and len(pls) != 1:
            errors.append(f"sections[{i}]: singlePlaylist needs `playlist`")
        if t == "multiplePlaylists" and (not pls or not sec.get("title")):
            errors.append(f"sections[{i}]: multiplePlaylists needs `playlists` and `title`")
        secs.append({"type": t, "title": sec.get("title") or "", "playlists": pls})
    if "sections" in decl:
        decl["sections"] = secs
    if errors:
        raise Usage("channel file invalid:\n  " + "\n  ".join(errors))
    return decl


def section_key(s):
    return (s["type"], s["title"] if s["type"] == "multiplePlaylists" else "", tuple(s["playlists"]))


def normalize_sections(items):
    out = []
    for it in items:
        sn = it["snippet"]
        out.append({"id": it["id"], "type": sn["type"], "title": sn.get("title") or "",
                    "playlists": list((it.get("contentDetails") or {}).get("playlists") or []),
                    "position": sn.get("position", 0), "raw": it})
    return sorted(out, key=lambda x: x["position"])


def plan_sections(current, declared):
    """current: normalized sections in order; declared: wanted sections in order.
    Returns delete ids, minimal reorder moves among the kept sections, and inserts (final index, section)."""
    pool = list(current)
    mapping = {}
    for i, want in enumerate(declared):
        hit = next((c for c in pool if section_key(c) == section_key(want)), None)
        if hit:
            pool.remove(hit)
            mapping[i] = hit
    delete = [c["id"] for c in pool]
    kept_now = [c["id"] for c in current if c["id"] in {m["id"] for m in mapping.values()}]
    kept_want = [mapping[i]["id"] for i in sorted(mapping)]
    moves = plan_moves(kept_now, kept_want) if kept_now else []
    inserts = [(i, w) for i, w in enumerate(declared) if i not in mapping]
    return {"delete": delete, "moves": moves, "inserts": inserts, "kept": mapping}


def channel_state_path(args):
    return profile_dir(args.profile, getattr(args, "profile_dir", None)) / "channel_state.json"


def read_state(args):
    try:
        return json.loads(channel_state_path(args).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def write_state(args, state):
    path = channel_state_path(args)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(state, indent=1), encoding="utf-8")


def watermark_fingerprint(wm):
    h = hashlib.sha256(sha256_file(wm["image"]).encode())
    h.update(json.dumps([wm["timing"], wm["position"]], sort_keys=True).encode())
    return h.hexdigest()


def fetch_channel(ctx):
    ch = ctx.call("channels.list", ctx.svc.channels().list(part="snippet,brandingSettings", mine=True))["items"][0]
    secs = ctx.call("channelSections.list", ctx.svc.channelSections().list(part="snippet,contentDetails", mine=True))
    return ch, normalize_sections(secs.get("items", []))


def cmd_channel_show(args, ctx_factory):
    ch, secs = fetch_channel(ctx_factory())
    brand = ch.get("brandingSettings", {}).get("channel", {})
    state = read_state(args)
    out = {"id": ch["id"], "title": ch["snippet"]["title"],
           "branding": {k: brand.get(k) for k in BRAND_KEYS},
           "bannerUrl": ch.get("brandingSettings", {}).get("image", {}).get("bannerExternalUrl"),
           "applied": {k: (v[:12] if v else v) for k, v in state.items()},
           "sections": [{k: s[k] for k in ("id", "type", "title", "playlists")} for s in secs]}
    lines = [f"{out['id']}  {out['title']}"] + [f"  {k}: {out['branding'][k]}" for k in BRAND_KEYS]
    lines += [f"  banner: {out['bannerUrl'] or '(none)'}"]
    lines += [f"  section {i}: {s['type']} {s['title']} {','.join(s['playlists'])}".rstrip() for i, s in enumerate(out["sections"])]
    return finish(args, out, 0, "\n".join(lines))


def channel_diff(decl, ch, secs, state):
    """-> (list of human diff lines, structured changes)"""
    brand = ch.get("brandingSettings", {}).get("channel", {})
    changes = {"branding": {}, "banner": None, "watermark": None, "sections": None}
    lines = []
    for k, want in (decl.get("branding") or {}).items():
        have = norm_keywords(brand.get(k, "")) if k == "keywords" else brand.get(k, "")
        if have != want:
            changes["branding"][k] = want
            lines.append(f"branding.{k}: {have!r} -> {want!r}")
    if decl.get("banner"):
        sha = sha256_file(decl["banner"])
        if state.get("banner_sha256") != sha:
            changes["banner"] = sha
            lines.append(f"banner: {(state.get('banner_sha256') or 'unknown')[:12]} -> {sha[:12]}")
    if "watermark" in decl:
        wm = decl["watermark"]
        want = watermark_fingerprint(wm) if wm else ""
        if state.get("watermark_sha256") != want:
            changes["watermark"] = want
            lines.append("watermark: " + ("unset" if not wm else f"set from {Path(wm['image']).name}"))
    if "sections" in decl:
        pl = plan_sections(secs, decl["sections"])
        if pl["delete"] or pl["moves"] or pl["inserts"]:
            changes["sections"] = pl
            lines += [f"sections: delete {s['type']} {','.join(s['playlists'])}".rstrip() for s in secs if s["id"] in pl["delete"]]
            lines += [f"sections: move {m[0]} to position {m[1]}" for m in pl["moves"]]
            lines += [f"sections: add at {i}: {w['type']} {w['title']} {','.join(w['playlists'])}".rstrip() for i, w in pl["inserts"]]
    return lines, changes


def cmd_channel_sync(args, ctx_factory):
    decl = load_channel_decl(args.channel_file)
    ctx = ctx_factory()
    ch, secs = fetch_channel(ctx)
    state = read_state(args)
    lines, changes = channel_diff(decl, ch, secs, state)
    say(args, "\n".join(lines) if lines else "channel already matches the declared state")
    if not lines:
        return finish(args, {"changes": [], "dry_run": bool(args.dry_run)}, 0, None)
    ops = []
    if changes["branding"] or changes["banner"]:
        ops.append(("channels.update", 1))
    if changes["banner"]:
        ops.append(("channelBanners.insert", 1))
    if changes["watermark"] is not None:
        ops.append(("watermarks.set" if changes["watermark"] else "watermarks.unset", 1))
    sp = changes["sections"]
    if sp:
        ops += [("channelSections.delete", len(sp["delete"])), ("channelSections.update", len(sp["moves"])),
                ("channelSections.insert", len(sp["inserts"]))]
    ops = [o for o in ops if o[1]]
    if quota_gate(args, ops):
        return finish(args, {"changes": lines, "dry_run": True}, 0, None)
    cid = ch["id"]
    if changes["branding"] or changes["banner"]:
        merged = json.loads(json.dumps(ch.get("brandingSettings", {})))
        merged.setdefault("channel", {}).update(changes["branding"])
        if changes["banner"]:
            r = ctx.call("channelBanners.insert", ctx.svc.channelBanners().insert(
                body={}, media_body=image_media(decl["banner"])))
            merged.setdefault("image", {})["bannerExternalUrl"] = r["url"]
        ctx.call("channels.update", ctx.svc.channels().update(
            part="brandingSettings", body={"id": cid, "brandingSettings": merged}))
        if changes["banner"]:
            state["banner_sha256"] = changes["banner"]
            write_state(args, state)
    if changes["watermark"] is not None:
        if changes["watermark"]:
            wm = decl["watermark"]
            timing = dict(wm["timing"])
            body = {"timing": timing, "position": {"type": "corner", "cornerPosition": wm["position"]},
                    "targetChannelId": cid}
            ctx.call("watermarks.set", ctx.svc.watermarks().set(channelId=cid, body=body, media_body=image_media(wm["image"])))
        else:
            ctx.call("watermarks.unset", ctx.svc.watermarks().unset(channelId=cid))
        state["watermark_sha256"] = changes["watermark"]
        write_state(args, state)
    if sp:
        for sid in sp["delete"]:
            ctx.call("channelSections.delete", ctx.svc.channelSections().delete(id=sid))
        raw = {s["id"]: s for s in secs}
        for sid, pos in sp["moves"]:
            res = json.loads(json.dumps(raw[sid]["raw"]))
            res["snippet"]["position"] = pos
            ctx.call("channelSections.update", ctx.svc.channelSections().update(
                part="snippet,contentDetails", body={"id": sid, "snippet": res["snippet"],
                                                     "contentDetails": res.get("contentDetails", {})}))
        for pos, sec in sp["inserts"]:
            snippet = {"type": sec["type"], "position": pos}
            if sec["type"] == "multiplePlaylists":
                snippet["title"] = sec["title"]
            body = {"snippet": snippet}
            if sec["playlists"]:
                body["contentDetails"] = {"playlists": sec["playlists"]}
            ctx.call("channelSections.insert", ctx.svc.channelSections().insert(part="snippet,contentDetails", body=body))
    return finish(args, {"changes": lines, "applied": True}, 0, f"applied {len(lines)} change(s)")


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
    granted = set(creds.scopes or [])
    missing = [x.rsplit("/", 1)[-1] for x in SCOPES if x not in granted]
    note = f"; WARNING: scope not granted: {', '.join(missing)} (tick every box and re-run auth)" if missing else ""
    return finish(args, {"token": str(pdir / "token.json"), "missing_scopes": missing}, 0,
                  f"saved {pdir / 'token.json'} (user-only){note}")


# ---------------------------------------------------------------- CLI

def meter_path(args):
    return profile_dir(args.profile, getattr(args, "profile_dir", None)) / "quota.json"


def finish(args, result, code, text):
    if getattr(args, "json", False):
        emit(json.dumps(result, indent=1, ensure_ascii=False, default=str))
    elif text:
        emit(text)
    return code


def write_flags(p):
    p.add_argument("--dry-run", action="store_true", help="show the plan and quota cost; make no write calls")
    p.add_argument("--force", action="store_true", help="run even if the estimate exceeds the remaining daily quota")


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
    p = add("update-meta", cmd_update_meta, help="change title, description, privacy or made-for-kids (one video or --from manifest)")
    p.add_argument("video_id", nargs="?")
    p.add_argument("--title")
    p.add_argument("--description")
    p.add_argument("--privacy", choices=PRIVACY)
    p.add_argument("--made-for-kids", choices=("true", "false"))
    p.add_argument("--from", dest="from_manifest", metavar="MANIFEST", help="JSON list of {id, title?, description?, privacy?, made_for_kids?}; skips videos already correct")
    write_flags(p)
    p = add("delete", cmd_delete, help="delete a video (needs --yes)")
    p.add_argument("video_id")
    p.add_argument("--yes", action="store_true")
    write_flags(p)
    p = add("verify", cmd_verify, help="check ledger links, privacy, captions and playlist order")
    p.add_argument("--ledger", required=True)
    p.add_argument("--playlist", action="append", metavar="ID=ORDER_FILE")
    p = add("stats", cmd_stats, help="YouTube Analytics: per-video, per-day, traffic or retention (needs the analytics scope)")
    p.add_argument("--start", help="YYYY-MM-DD (default: 28 days before --end)")
    p.add_argument("--end", help="YYYY-MM-DD (default: today)")
    p.add_argument("--ledger", help="label rows with film number and title")
    p.add_argument("--video", help="limit to one video id")
    p.add_argument("--playlist", help="limit to the videos of one playlist")
    p.add_argument("--by", choices=("day", "traffic"), help="breakdown instead of per-video totals")
    p.add_argument("--retention", action="store_true", help="audience retention curve for --video")

    p = add("thumbnail", cmd_thumbnail, help="set a video thumbnail (png/jpg/gif, up to 2 MB)")
    p.add_argument("video_id")
    p.add_argument("image")
    write_flags(p)

    def group(name, help_text):
        g = sub.add_parser(name, help=help_text)
        return g.add_subparsers(dest="sub", required=True)

    def leaf(grp, name, fn, **kw):
        q = grp.add_parser(name, parents=[common], **kw)
        q.set_defaults(fn=fn)
        return q

    g = group("captions", "list, replace or delete caption tracks without re-uploading the video")
    q = leaf(g, "list", cmd_captions_list, help="caption tracks of a video")
    q.add_argument("video_id")
    q = leaf(g, "replace", cmd_captions_replace, help="update the track in place (insert if missing)")
    q.add_argument("video_id")
    q.add_argument("file")
    q.add_argument("--lang", default="en")
    q.add_argument("--name", default="English")
    write_flags(q)
    q = leaf(g, "delete", cmd_captions_delete, help="delete one caption track (needs --yes)")
    q.add_argument("caption_id")
    q.add_argument("--yes", action="store_true")
    write_flags(q)

    g = group("playlists", "create, update, delete playlists and set a cover image")
    q = leaf(g, "create", cmd_pl_create, help="create a playlist")
    q.add_argument("--title", required=True)
    q.add_argument("--description", default="")
    q.add_argument("--privacy", choices=PRIVACY, default="private")
    write_flags(q)
    q = leaf(g, "update", cmd_pl_update, help="change title, description or privacy")
    q.add_argument("playlist_id")
    q.add_argument("--title")
    q.add_argument("--description")
    q.add_argument("--privacy", choices=PRIVACY)
    write_flags(q)
    q = leaf(g, "delete", cmd_pl_delete, help="delete a playlist (needs --yes)")
    q.add_argument("playlist_id")
    q.add_argument("--yes", action="store_true")
    write_flags(q)
    q = leaf(g, "cover", cmd_pl_cover, help="set the playlist cover image")
    q.add_argument("playlist_id")
    q.add_argument("image")
    write_flags(q)

    g = group("channel", "show or sync branding, banner, watermark and home-page sections")
    q = leaf(g, "show", cmd_channel_show, help="current channel branding and sections")
    q = leaf(g, "sync", cmd_channel_sync, help="apply a declared channel.json; prints the diff first")
    q.add_argument("channel_file")
    write_flags(q)

    g = group("comments", "read and moderate comments (there is no posting command)")
    q = leaf(g, "list", cmd_comments_list, help="comment threads, newest first")
    q.add_argument("--video")
    q.add_argument("--since", help="YYYY-MM-DD")
    q.add_argument("--status", choices=("heldForReview", "likelySpam", "published"))
    q.add_argument("--max", type=int, default=200)
    q = leaf(g, "moderate", cmd_comments_moderate, help="set a comment's moderation status")
    q.add_argument("comment_id")
    q.add_argument("--status", required=True, choices=("published", "heldForReview", "rejected"))
    write_flags(q)
    return ap


VIDEO_ID_WITH_DASH = re.compile(r"-[A-Za-z0-9_-]{10}")
def protect_dash_ids(argv, parser):
    """YouTube ids can start with "-", which argparse would read as an option. Swap each such id for a
    placeholder before parsing (order kept) and return the mapping to restore it afterwards."""
    known = {s for a in parser._actions for s in a.option_strings}
    for sub in (a for a in parser._actions if isinstance(a, argparse._SubParsersAction)):
        for p in sub.choices.values():
            known |= {s for a in p._actions for s in a.option_strings}
    mapping, out = {}, []
    for t in argv:
        if VIDEO_ID_WITH_DASH.fullmatch(t) and t not in known:
            token = f"DASHID{len(mapping)}x{t[1:]}"
            mapping[token] = t
            t = token
        out.append(t)
    return out, mapping
def restore_dash_ids(args, mapping):
    for key, value in vars(args).items():
        if isinstance(value, str) and value in mapping:
            setattr(args, key, mapping[value])
        elif isinstance(value, list):
            setattr(args, key, [mapping.get(v, v) if isinstance(v, str) else v for v in value])
    return args
def main(argv=None, ctx_factory=None):
    parser = build_parser()
    safe_argv, dash_ids = protect_dash_ids(list(sys.argv[1:] if argv is None else argv), parser)
    args = restore_dash_ids(parser.parse_args(safe_argv), dash_ids)
    try:
        if args.cmd == "auth":
            return args.fn(args, None)
        if ctx_factory is None:
            def ctx_factory():
                pdir = profile_dir(args.profile, args.profile_dir)
                return Ctx(build_service(pdir), Meter(pdir / "quota.json"),
                           analytics_factory=lambda: build_analytics(pdir))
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
