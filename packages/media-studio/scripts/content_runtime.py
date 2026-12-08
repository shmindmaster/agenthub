"""Shared, on-demand content ledger. No provider calls, daemon or automatic resets.

Trusted adapters supply conservative integer reservations and verified receipts.
The database coordinates cooperating processes under ONE OS user on a local disk;
it is not an authorization boundary against that user's own programs.
"""
from __future__ import annotations

import contextlib
import ctypes
import datetime
import hashlib
import base64
import hmac
import json
import os
import pathlib
import re
import sqlite3
import stat
import time
import uuid
from functools import lru_cache

# Owner direction 2026-10-27: "identity is advisory only; never fail, block or re-voice on speaker similarity".
# Speaker identity is no longer a required acceptance gate. A manifest may still carry an "identity" entry for
# information; it is never required, never inspected and cannot reject an acceptance.
ADVISORY_GATES = frozenset({"identity"})
ABANDON_MIN_AGE_SECONDS = 600
ABANDON_MAX_ROWS = 20
VOICE_GATES = ("content", "pronunciation", "listening", "artifact")
MAX_INTEGER = 2 ** 53 - 1

# Owner-authorized non-speech lanes (owner direction 2026-11-11, Revolva film session): dialogue,
# sound effects and music run the same manifest/ledger/fence/accept controls as project v2 speech.
# Each kind pins its own epoch-id prefix, model and total credit ceiling; grants are variable,
# like eleven_v4 speech: maximum_credits is any integer from 1 to the limit and the approval
# string reads "Approve <n> existing credits".
LANE_EPOCHS = {
    "elevenlabs-owner-authorized-dialogue-epoch-v1": {
        "prefix": "elevenlabs-dialogue-", "model": "eleven_v4",
        "operation": "text-to-dialogue", "limit": 4200, "voices": True},
    "elevenlabs-owner-authorized-sfx-epoch-v1": {
        "prefix": "elevenlabs-sfx-", "model": "eleven_text_to_sound_v3",
        "operation": "sound-generation", "limit": 4000, "voices": False},
    "elevenlabs-owner-authorized-music-epoch-v1": {
        "prefix": "elevenlabs-music-", "model": "music_v2_5",
        "operation": "music", "limit": 9000, "voices": False},
}


def integer(value, allow_zero=False):
    if type(value) is not int or not (0 if allow_zero else 1) <= value <= MAX_INTEGER:
        raise ValueError("Cost/ceiling must be a bounded positive integer (zero may pause a budget)")
    return value


def request_key(request: dict) -> str:
    return hashlib.sha256(json.dumps(request, sort_keys=True, separators=(",", ":"),
                                     ensure_ascii=False, allow_nan=False).encode("utf-8")).hexdigest()


def running_on_windows() -> bool:
    return os.name == "nt"


def default_root() -> pathlib.Path:
    base = os.environ.get("LOCALAPPDATA") if running_on_windows() else str(pathlib.Path.home() / ".local/share")
    if not base:
        raise RuntimeError("Cannot resolve private local runtime directory")
    return canonical_default_root(pathlib.Path(base) / "AgentHub/runtime/content-controls")


def canonical_default_root(root: pathlib.Path) -> pathlib.Path:
    """Follow an OS runtime relocation to an intact or genuinely fresh ledger.

    Explicit caller-supplied roots still reject links in secure_directory. A
    relocated default must never silently create a fresh accounting database or
    namespace salt when an operator moved only part of the runtime tree.
    """
    root = root.absolute()
    if not any(linked_path(path) for path in (root, *root.parents)):
        return root
    target = root.resolve()
    ledger, salt = target / "ledger.sqlite3", target / "namespace-salt"
    if linked_path(ledger) or linked_path(salt) or (
            (ledger.exists() or salt.exists())
            and (not ledger.is_file() or not salt.is_file() or salt.stat().st_size != 32)):
        raise RuntimeError("Relocated content ledger is incomplete; restore the original "
                           "ledger.sqlite3 and namespace-salt together before paid submissions")
    # Check the resolved target with the normal local-disk and link safeguards.
    # Do not call secure_directory here: resolving a path must not create state.
    if any(linked_path(path) for path in (target, *target.parents)):
        raise RuntimeError("Content ledger refuses linked directories")
    return target


def runtime_pin():
    """The owner's per-user `HKCU\\Software\\AgentHub\\RuntimeRoot`; None when it is not set."""
    import winreg
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\AgentHub") as key:
            return winreg.QueryValueEx(key, "RuntimeRoot")[0]
    except FileNotFoundError:
        return None


def local_app_data() -> pathlib.Path:
    """FOLDERID_LocalAppData from the shell, which a process's environment cannot change."""
    from ctypes import wintypes
    folder = ctypes.create_string_buffer(uuid.UUID("F1B32785-6FBA-4FCF-9D55-7B8E7F157091").bytes_le, 16)
    found = wintypes.LPWSTR()
    shell = ctypes.windll.shell32
    shell.SHGetKnownFolderPath.argtypes = [ctypes.c_void_p, wintypes.DWORD, wintypes.HANDLE, ctypes.POINTER(wintypes.LPWSTR)]
    if shell.SHGetKnownFolderPath(folder, 0, None, ctypes.byref(found)) != 0:
        raise RuntimeError("Cannot resolve the LocalAppData known folder")
    try:
        return pathlib.Path(found.value)
    finally:
        ctypes.windll.ole32.CoTaskMemFree.argtypes = [ctypes.c_void_p]
        ctypes.windll.ole32.CoTaskMemFree(ctypes.cast(found, ctypes.c_void_p))


def stable_epoch_parent() -> pathlib.Path:
    """The one directory paid project epochs live under, read from the account and never the environment.

    The Windows answer is an explicit pin because no API can derive it. The MSIX `python.exe` alias runs
    Python and its children in a virtualized view of LocalAppData: the known folder returns one path, but a
    junction under it exists only outside that view, so the same path names two different directories.
    A pin outside LocalAppData names one directory from either launch route. This never creates a root.
    """
    if not running_on_windows():
        import pwd
        return pathlib.Path(pwd.getpwuid(os.getuid()).pw_dir) / ".local/share/AgentHub/runtime/content-recovery-epochs"
    pin = runtime_pin()
    if not pin or not isinstance(pin, str) or not pathlib.Path(pin).is_absolute():
        raise RuntimeError("Paid project speech requires an absolute HKCU\\Software\\AgentHub RuntimeRoot pin")
    pinned = pathlib.Path(pin)
    known = os.path.normpath(str(local_app_data())).casefold()
    for candidate in (pin, str(pinned.resolve())):
        candidate = os.path.normpath(candidate).casefold()
        if candidate == known or candidate.startswith(known + os.sep):
            raise RuntimeError("RuntimeRoot must sit outside LocalAppData: launch routes see different directories there")
    parent = pinned / "content-recovery-epochs"
    if any(linked_path(path) for path in (parent, *parent.parents)) or not parent.is_dir():
        raise RuntimeError("RuntimeRoot must hold an existing, unlinked content-recovery-epochs directory")
    return parent


def legacy_epoch_parents() -> list:
    """Where this launch route can see epochs from before the pin. Empty off Windows, where the root never moved.

    The known-folder path shows a different directory depending on the launch route, and only a packaged
    app's own view is reachable as a plain path, so `adopt-old-epochs` must also run from the `py -3` route.
    """
    if not running_on_windows():
        return []
    known = local_app_data()
    tail = "AgentHub/runtime/content-recovery-epochs"
    found = [known / tail, *sorted((known / "Packages").glob(f"*/LocalCache/Local/{tail}"))]
    return [path for path in found if path.is_dir()]


def project_correction_entries(raw, parent_sha, parent_approval):
    amendment = json.loads(raw)
    entries = amendment.get("allowed_requests", [])
    if (set(amendment) != {"kind", "parent_authorization", "owner_authorization", "purpose", "amendment_id", "allowed_requests", "model_id"}
            or amendment.get("kind") != "elevenlabs-project-delivery-correction-v1"
            or amendment.get("parent_authorization", {}).get("sha256") != parent_sha
            or amendment.get("owner_authorization") != parent_approval
            or amendment.get("purpose") != "owner-requested-delivery-correction"
            or amendment.get("model_id") not in ("eleven_multilingual_v2", "eleven_v4")
            or not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", amendment.get("amendment_id", ""))
            or not isinstance(entries, list) or not 1 <= len(entries) <= 4
            or any(not isinstance(e, dict) or set(e) != {"text_sha256", "request_sha256"}
                   or any(not isinstance(v, str) or not re.fullmatch(r"[0-9a-f]{64}", v)
                          for v in e.values()) for e in entries)):
        raise RuntimeError("Correction requires immutable parent and exact owner-approved requests")
    return amendment, entries


def project_correction_inventory(root, original, parent_sha, pending_raw):
    # Read-only until the original accounting has passed all existing integrity checks.
    pending, entries = project_correction_entries(pending_raw, parent_sha, original["owner_authorization"])
    originals = original.get("allowed_requests", [])
    combined = list(originals)
    seen = {e["text_sha256"] for e in originals}
    corrections = root / "delivery-corrections"
    if linked_path(corrections):
        raise RuntimeError("Linked correction directory refused")
    registered = []
    if corrections.exists():
        if not corrections.is_dir():
            raise RuntimeError("Correction registry is not a directory")
        for path in sorted(corrections.glob("*.json")):
            if linked_path(path):
                raise RuntimeError("Linked correction authorization refused")
            content = path.read_bytes()
            item, rows = project_correction_entries(content, parent_sha, original["owner_authorization"])
            if path.name != item["amendment_id"] + ".json":
                raise RuntimeError("Correction registration identity mismatch")
            if item["amendment_id"] == pending["amendment_id"]:
                if content != pending_raw:
                    raise RuntimeError("Correction registration is immutable")
                continue
            registered.extend(rows)
    for entry in registered + entries:
        if entry["text_sha256"] in seen:
            raise RuntimeError("Correction overlaps original or another registered request")
        seen.add(entry["text_sha256"])
        combined.append(entry)
    if len(combined) > 20 or len(combined) - len(originals) > 4:
        raise RuntimeError("Project correction inventory exceeds four corrections or twenty requests")
    return combined


def recovery_epoch_ledger(manifest_path, workspace, text, model_id, request=None):
    """Explicit bounded new accounting epoch; never reconstructs old spend.

    Operator authorization locks a small allowlist of demonstrably new/unsubmitted
    speech. All historical requests remain unavailable, including ambiguous ones.
    The normal lifetime ledger is neither created nor configured by this route.
    """
    return _epoch_ledger(pathlib.Path(manifest_path).read_bytes(), workspace, text, model_id, request)


def project_v2_ledger(raw, workspace, text, model_id, request):
    """The same checks on the exact bytes a caller's gate already read, for project v2 kinds only."""
    policy = json.loads(raw)
    if not isinstance(policy, dict) or policy.get("kind") not in ("elevenlabs-owner-authorized-project-epoch-v2",
                                                                  "elevenlabs-project-delivery-correction-v1"):
        raise RuntimeError("This route requires a project v2 manifest or its correction")
    return _epoch_ledger(raw, workspace, text, model_id, request)


def lane_epoch_ledger(raw, workspace, text, model_id, request):
    """The same checks on the exact bytes a caller's gate already read, for governed lane kinds only."""
    policy = json.loads(raw)
    if not isinstance(policy, dict) or policy.get("kind") not in LANE_EPOCHS:
        raise RuntimeError("This route requires an owner-authorized dialogue, sfx or music lane manifest")
    return _epoch_ledger(raw, workspace, text, model_id, request)


def _check_inventory_proof(policy, allowed_requests, correction_raw=None):
    proof_ref = policy.get("inventory_proof", {})
    proof_path = pathlib.Path(proof_ref.get("path", ""))
    proof_bytes = (proof_path.read_bytes() if proof_path.is_absolute() and proof_path.is_file()
                   and not linked_path(proof_path) else None)
    if proof_bytes is None or hashlib.sha256(proof_bytes).hexdigest() != proof_ref.get("sha256"):
        raise RuntimeError("Project epoch requires intact external new-input inventory proof")
    proof = json.loads(proof_bytes)
    if (proof.get("kind") != "elevenlabs-new-input-inventory"
            or not proof.get("enumerated_scopes")
            or not all(isinstance(proof.get(k), list) for k in
                       ("new_text_sha256", "historical_text_sha256", "ambiguous_text_sha256"))
            or set(policy.get("allowed_text_sha256", [])) != set(proof["new_text_sha256"])
            or (correction_raw is not None and
                {r["text_sha256"] for r in allowed_requests} &
                (set(proof["historical_text_sha256"]) | set(proof["ambiguous_text_sha256"])))
            or set(proof["new_text_sha256"]) &
               (set(proof["historical_text_sha256"]) | set(proof["ambiguous_text_sha256"]))):
        raise RuntimeError("Project inventory must fence historical and ambiguous inputs")


def _epoch_ledger(raw, workspace, text, model_id, request):
    policy = json.loads(raw)
    correction_raw = None
    if policy.get("kind") == "elevenlabs-project-delivery-correction-v1":
        correction_raw = raw
        parent_ref = policy.get("parent_authorization", {})
        parent_path = pathlib.Path(parent_ref.get("path", ""))
        if not parent_path.is_absolute() or not parent_path.is_file() or linked_path(parent_path):
            raise RuntimeError("Correction requires intact original absolute authorization")
        raw = parent_path.read_bytes()
        if hashlib.sha256(raw).hexdigest() != parent_ref.get("sha256"):
            raise RuntimeError("Correction parent authorization hash changed")
        policy = json.loads(raw)
        if policy.get("kind") != "elevenlabs-owner-authorized-project-epoch-v2":
            raise RuntimeError("Delivery corrections require original project v2 authority")
    ceiling = integer(policy.get("maximum_credits"))
    epoch = policy.get("epoch_id", "")
    lane = LANE_EPOCHS.get(policy.get("kind"))
    project_v2 = policy.get("kind") == "elevenlabs-owner-authorized-project-epoch-v2"
    project = project_v2 or policy.get("kind") == "elevenlabs-owner-authorized-project-epoch-v1"
    project_limit = 4200 if project_v2 else 12000
    # A new project v2 job pins one of these in its immutable manifest; anything else stays refused below.
    project_v4 = project_v2 and policy.get("model_id") == "eleven_v4"
    selected_model = (lane["model"] if lane else "eleven_v4" if project_v4
                      else "eleven_multilingual_v2" if project_v2 else "eleven_flash_v2_5")
    # The owner grant records the approval ceiling. The adapter's `maximum_credits`
    # remains an independent operational ceiling and may be lower, but never higher.
    if project_v4:
        project_grant = policy.get("owner_authorized_maximum_credits")
        if type(project_grant) is not int:
            raise RuntimeError("Project epoch requires exact owner approval and pinned speech request")
    else:
        project_grant = project_limit
    project_approval = f"Approve {project_grant:,} existing credits" if project_v2 else "Authorize 12,000 existing credits"
    if project:
        # A separate, explicitly approved project authorization never raises the
        # generic recovery ceiling or rewrites an existing epoch's authority.
        if (ceiling > project_limit
                or (project_v4 and (type(project_grant) is not int or project_grant < ceiling))
                or (not project_v4 and policy.get("owner_authorized_maximum_credits") != project_grant)
                or policy.get("owner_authorization") != project_approval
                or (project_v2 and (not project_v4 and ceiling != project_grant
                                    or policy.get("model_id") != selected_model))
                or not epoch.startswith("elevenlabs-project-")
                or policy.get("additional_batch_id") is not None
                or not isinstance(request, dict)
                or (selected_model == "eleven_v4"
                    and request.get("payload", {}).get("model_id") != selected_model)
                or request.get("voice_id") != policy.get("voice_id")
                or not policy.get("voice_id")
                or request.get("output_format") != policy.get("output_format")
                or request.get("model_id") != model_id
                or request.get("revision") != policy.get("request_revision")
                or request.get("payload", {}).get("text") != text
                or request_key(request.get("payload", {}).get("pronunciation_dictionary_locators", []))
                   != policy.get("pronunciation_locators_sha256")):
            raise RuntimeError("Project epoch requires exact owner approval and pinned speech request")
        allowed_requests = policy.get("allowed_requests", [])
        if correction_raw is not None:
            correction_root = stable_epoch_parent() / epoch
            if not correction_root.is_dir() or not (correction_root / "authorization.json").is_file():
                raise RuntimeError("Corrections never initialize missing original accounting")
            allowed_requests = project_correction_inventory(correction_root, policy, hashlib.sha256(raw).hexdigest(), correction_raw)
            amendment, _ = project_correction_entries(correction_raw, hashlib.sha256(raw).hexdigest(), project_approval)
            selected_model = amendment["model_id"]
            if selected_model == "eleven_v4" and request.get("payload", {}).get("model_id") != selected_model:
                raise RuntimeError("Correction payload must pin the approved v4 model")
        text_hash = hashlib.sha256(text.encode("utf-8")).hexdigest()
        if (not isinstance(allowed_requests, list) or not 1 <= len(allowed_requests) <= 20
                or not any(isinstance(r, dict) and r.get("text_sha256") == text_hash
                           and r.get("request_sha256") == request_key(request) for r in allowed_requests)):
            raise RuntimeError("Speech request is outside the project epoch allowlist")
        _check_inventory_proof(policy, allowed_requests, correction_raw)
    if lane:
        # A lane manifest pins its own operation, model, request shape and ceiling. The grant is
        # variable like eleven_v4: any integer up to the lane limit, approved exactly.
        if (ceiling > lane["limit"]
                or type(policy.get("owner_authorized_maximum_credits")) is not int
                or policy.get("owner_authorized_maximum_credits") != ceiling
                or policy.get("owner_authorization") != f"Approve {ceiling:,} existing credits"
                or not epoch.startswith(lane["prefix"])
                or policy.get("additional_batch_id") is not None
                or not isinstance(request, dict)
                or request.get("provider") != "elevenlabs/rest/v1"
                or request.get("operation") != lane["operation"]
                or request.get("payload", {}).get("model_id") != lane["model"]
                or request.get("output_format") != policy.get("output_format")
                or request.get("model_id") != model_id
                or request.get("revision") != policy.get("request_revision")
                or request.get("content") != text
                or request_key(request.get("payload", {}).get("pronunciation_dictionary_locators", []))
                   != policy.get("pronunciation_locators_sha256")):
            raise RuntimeError("Lane epoch requires exact owner approval and pinned request")
        payload = request.get("payload", {})
        named = policy.get("voice_ids")
        if lane["voices"]:
            used = {item.get("voice_id") for item in payload.get("inputs", []) if isinstance(item, dict)}
            if (not isinstance(named, list) or not 1 <= len(named) <= 10
                    or len(set(named)) != len(named)
                    or any(not isinstance(voice, str) or not voice for voice in named)
                    or not used or used - set(named)):
                raise RuntimeError("Dialogue epoch must name every requested voice exactly")
        elif named is not None or policy.get("voice_id") is not None or "voice_id" in payload:
            raise RuntimeError("This lane pins no voice")
        allowed_requests = policy.get("allowed_requests", [])
        lane_text_hash = hashlib.sha256(text.encode("utf-8")).hexdigest()
        if (not isinstance(allowed_requests, list) or not 1 <= len(allowed_requests) <= 20
                or not any(isinstance(r, dict) and r.get("text_sha256") == lane_text_hash
                           and r.get("request_sha256") == request_key(request) for r in allowed_requests)):
            raise RuntimeError("Lane request is outside the epoch allowlist")
        _check_inventory_proof(policy, allowed_requests)
    if (not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", epoch)
            or ceiling > (project_limit if project else lane["limit"] if lane else 1000)
            or policy.get("historical_accounting") != "UNKNOWN"
            or policy.get("historical_requests") != "FENCED"
            or not policy.get("owner_authorization")
            or policy.get("workspace") != workspace
            or model_id != selected_model):
        raise RuntimeError("Recovery epoch requires explicit bounded authorization and fenced history")
    text_hash = hashlib.sha256(text.encode("utf-8")).hexdigest()
    allowed = ([r["text_sha256"] for r in allowed_requests] if correction_raw is not None
               else policy.get("allowed_text_sha256", []))
    if (not allowed or len(allowed) > 20 or text_hash not in allowed
            or any(not re.fullmatch(r"[0-9a-f]{64}", item) for item in allowed)
            or text_hash in policy.get("ambiguous_text_sha256", [])):
        raise RuntimeError("Speech is outside this recovery epoch's new/unsubmitted allowlist")
    if project_v2 or lane:
        parent = stable_epoch_parent()
    else:
        base = os.environ.get("LOCALAPPDATA") if running_on_windows() else str(pathlib.Path.home() / ".local/share")
        if not base:
            raise RuntimeError("Cannot resolve private local runtime directory")
        parent = pathlib.Path(base) / "AgentHub/runtime/content-recovery-epochs"
    if (project_v2 or lane) and any(linked_path(p) for p in (parent, *parent.parents)):
        raise RuntimeError("Project v2 refuses linked epoch accounting")
    root = parent.resolve() / epoch
    if (project_v2 or lane) and not os.environ.get("ELEVENLABS_API_KEY"):
        raise RuntimeError("Project v2 requires its explicit provider credential before initialization")
    if (project_v2 or lane) and root.exists() and not (root / "authorization.json").exists():
        raise RuntimeError("Project v2 initialization incomplete; inspect existing accounting")
    secure_directory(root)
    lock = root / "authorization.json"
    existing_v2 = (project_v2 or lane) and lock.exists()
    if existing_v2:
        files = [root / name for name in ("ledger.sqlite3", "namespace-salt")]
        if (not all(p.is_file() and not linked_path(p) for p in files)
                or files[1].stat().st_size != 32
                or not (root / "assets").is_dir() or linked_path(root / "assets")):
            raise RuntimeError("Existing project v2 accounting incomplete; restore originals without initialization")
        with contextlib.closing(sqlite3.connect(files[0].as_uri() + "?mode=ro", uri=True)) as con:
            if con.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise RuntimeError("Existing project v2 accounting integrity failed")
            # Validate both schemas before Ledger's CREATE IF NOT EXISTS can mask
            # an interrupted or damaged accounting file.
            con.execute("SELECT namespace,key,bucket,maximum,actual,state,token,lease,sha256,"
                        "content_type,receipt,gates,acceptance FROM requests LIMIT 0")
            if con.execute("PRAGMA foreign_key_check").fetchone() is not None:
                raise RuntimeError("Existing project v2 accounting references are invalid")
            budget = con.execute("SELECT ceiling FROM budgets WHERE bucket='elevenlabs/credits'").fetchone()
            if budget is None or budget[0] != ceiling:
                raise RuntimeError("Existing project v2 budget missing or changed; restore original accounting")
    batch = policy.get("additional_batch_id")
    if batch is not None:
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", batch) or not lock.is_file() or linked_path(lock):
            raise RuntimeError("Additional batch requires an intact original epoch authorization")
        original_raw = lock.read_bytes()
        original = json.loads(original_raw)
        if (policy.get("parent_authorization_sha256") != hashlib.sha256(original_raw).hexdigest()
                or any(policy.get(k) != original.get(k) for k in
                       ("epoch_id", "maximum_credits", "workspace", "historical_accounting", "historical_requests"))
                or any(t in original.get("allowed_text_sha256", [])
                       or t in original.get("ambiguous_text_sha256", []) for t in allowed)):
            raise RuntimeError("Additional batch must preserve original cap/history and exclude prior requests")
        batches = root / "additional-batches"
        secure_directory(batches)
        lock = batches / (batch + ".json")
        registration = root / "batch-registration.lock"
        try:
            guard = registration.open("xb")
        except FileExistsError:
            raise RuntimeError("Additional batch registration busy or interrupted; inspect before retry") from None
        try:
            for prior_path in batches.glob("*.json"):
                if prior_path == lock:
                    continue
                if linked_path(prior_path):
                    raise RuntimeError("Linked additional batch refused")
                prior = json.loads(prior_path.read_bytes())
                if any(t in prior.get("allowed_text_sha256", [])
                       or t in prior.get("ambiguous_text_sha256", []) for t in allowed):
                    raise RuntimeError("Additional batch overlaps an existing batch; no repeat authorization")
            try:
                with lock.open("xb") as handle:
                    handle.write(raw)
                    handle.flush()
                    os.fsync(handle.fileno())
            except FileExistsError:
                if linked_path(lock) or lock.read_bytes() != raw:
                    raise RuntimeError("Recovery epoch authorization is immutable; no cap/allowlist reset")
        finally:
            guard.close()
            registration.unlink()
    if linked_path(lock):
        raise RuntimeError("Linked recovery authorization refused")
    try:
        with lock.open("xb") as handle:
            handle.write(raw)
            handle.flush()
            os.fsync(handle.fileno())
    except FileExistsError:
        if lock.read_bytes() != raw:
            raise RuntimeError("Recovery epoch authorization is immutable; no cap/allowlist reset")
        if (project_v2 or lane) and not existing_v2:
            raise RuntimeError("Project v2 initialization busy or interrupted; inspect before retry")
    if correction_raw is not None:
        # Never configure/recreate: original lock, ledger, salt, assets and budget
        # have already passed the immutable project-v2 reopen checks above.
        registration = root / "correction-registration.lock"
        try:
            guard = registration.open("xb")
        except FileExistsError:
            raise RuntimeError("Correction registration busy or interrupted; inspect before retry") from None
        try:
            project_correction_inventory(root, policy, hashlib.sha256(raw).hexdigest(), correction_raw)
            corrections = root / "delivery-corrections"
            secure_directory(corrections)
            amendment, _ = project_correction_entries(correction_raw, hashlib.sha256(raw).hexdigest(), project_approval)
            target = corrections / (amendment["amendment_id"] + ".json")
            try:
                with target.open("xb") as handle:
                    handle.write(correction_raw)
                    handle.flush()
                    os.fsync(handle.fileno())
            except FileExistsError:
                if linked_path(target) or target.read_bytes() != correction_raw:
                    raise RuntimeError("Correction authorization is immutable")
        finally:
            guard.close()
            registration.unlink()
    ledger = Ledger(root)
    with ledger.connect() as con:
        budget = con.execute("SELECT ceiling FROM budgets WHERE bucket='elevenlabs/credits'").fetchone()
    if budget is None:
        ledger.configure("elevenlabs/credits", ceiling)
    elif budget[0] != ceiling:
        raise RuntimeError("Recovery epoch ceiling changed; inspect accounting before submission")
    if project_v2 or lane:
        ledger.namespace(os.environ["ELEVENLABS_API_KEY"], workspace)
    ledger.recovery_epoch = epoch
    return ledger


@lru_cache(maxsize=1)
def windows_sid():
    from ctypes import wintypes
    token = wintypes.HANDLE()
    kernel, advapi = ctypes.windll.kernel32, ctypes.windll.advapi32
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    advapi.OpenProcessToken.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE)]
    advapi.GetTokenInformation.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    if not advapi.OpenProcessToken(kernel.GetCurrentProcess(), 8, ctypes.byref(token)):
        raise RuntimeError("Cannot establish runtime directory owner")
    try:
        size = wintypes.DWORD()
        advapi.GetTokenInformation(token, 1, None, 0, ctypes.byref(size))
        buffer = ctypes.create_string_buffer(size.value)
        if not advapi.GetTokenInformation(token, 1, buffer, size, ctypes.byref(size)):
            raise RuntimeError("Cannot establish runtime directory owner")
        sid = ctypes.cast(buffer, ctypes.POINTER(ctypes.c_void_p))[0]
        text = wintypes.LPWSTR()
        advapi.ConvertSidToStringSidW.argtypes = [ctypes.c_void_p, ctypes.POINTER(wintypes.LPWSTR)]
        if not advapi.ConvertSidToStringSidW(sid, ctypes.byref(text)):
            raise RuntimeError("Cannot establish runtime directory owner")
        try:
            return text.value
        finally:
            kernel.LocalFree(ctypes.cast(text, ctypes.c_void_p))
    finally:
        kernel.CloseHandle(token)


def linked_path(path: pathlib.Path):
    """Reject all Windows reparse points, including junctions on Python 3.11, and symlinks.

    A POSIX symlink owned by root in a root-owned directory nobody else can write is part of
    the OS layout (macOS's /var -> private/var and /tmp -> private/tmp), not a redirection a
    user could plant, so it does not count.
    """
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    if getattr(info, "st_file_attributes", 0) & 0x400:
        return True
    return stat.S_ISLNK(info.st_mode) and not system_owned_link(path, info)


def system_owned_link(path: pathlib.Path, info) -> bool:
    if os.name == "nt" or getattr(info, "st_uid", None) != 0:
        return False
    try:
        parent = path.parent.lstat()
    except OSError:
        return False
    return (parent.st_uid == 0 and not stat.S_ISLNK(parent.st_mode)
            and not parent.st_mode & (stat.S_IWGRP | stat.S_IWOTH))


def secure_directory(root: pathlib.Path):
    root = root.absolute()
    if str(root).startswith(("\\\\", "//")):
        raise RuntimeError("Content ledger requires a local disk")
    if any(linked_path(path) for path in (root, *root.parents)):
        raise RuntimeError("Content ledger refuses linked directories")
    if os.name == "nt":
        if ctypes.windll.kernel32.GetDriveTypeW(root.anchor) != 3:
            raise RuntimeError("Content ledger requires a fixed local disk")
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.name == "nt":
        # Replace the DACL, rather than retaining unexpected explicit grants.
        from ctypes import wintypes
        descriptor = ctypes.c_void_p()
        advapi = ctypes.windll.advapi32
        advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p), ctypes.c_void_p]
        sddl = f"D:P(A;OICI;FA;;;{windows_sid()})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"
        # Reapplying an inherited DACL propagates to every cached asset. Read
        # and compare it first, keeping repeat lookup independent of cache size.
        size = wintypes.DWORD()
        advapi.GetFileSecurityW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD)]
        advapi.GetFileSecurityW(str(root), 4, None, 0, ctypes.byref(size))
        if size.value:
            current = ctypes.create_string_buffer(size.value)
            if advapi.GetFileSecurityW(str(root), 4, current, size, ctypes.byref(size)):
                current_text = wintypes.LPWSTR()
                advapi.ConvertSecurityDescriptorToStringSecurityDescriptorW.argtypes = [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(wintypes.LPWSTR), ctypes.c_void_p]
                if advapi.ConvertSecurityDescriptorToStringSecurityDescriptorW(current, 1, 4, ctypes.byref(current_text), None):
                    try:
                        if current_text.value == sddl:
                            return
                    finally:
                        ctypes.windll.kernel32.LocalFree(ctypes.cast(current_text, ctypes.c_void_p))
        if not advapi.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl, 1, ctypes.byref(descriptor), None):
            raise RuntimeError("Cannot build private runtime permissions")
        try:
            advapi.SetFileSecurityW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, ctypes.c_void_p]
            if not advapi.SetFileSecurityW(str(root), 0x80000004, descriptor):
                raise RuntimeError("Cannot restrict runtime directory permissions")
        finally:
            ctypes.windll.kernel32.LocalFree(descriptor)
    else:
        root.chmod(0o700)


def accepted_output_hashes(row, raw):
    """Hashes a gate may bind to: the stored bytes and, for a timestamped-speech JSON response, its decoded audio.

    The ledger stores the provider response as received. A timestamped TTS response is JSON carrying the audio
    in audio_base64, and the delivered file (and the gates that measure it) is that decoded audio.
    """
    hashes = {row["sha256"]}
    if str(row.get("content_type", "")).startswith("application/json"):
        try:
            audio = base64.b64decode(json.loads(raw)["audio_base64"], validate=True)
        except (KeyError, TypeError, ValueError):
            audio = b""
        if audio:
            hashes.add(hashlib.sha256(audio).hexdigest())
    return hashes
class Ledger:
    @contextlib.contextmanager
    def session(self):
        # Keep the WAL open across a request's short transactions. Closing the
        # last connection after each state change forces repeated checkpoints;
        # this keeper avoids that cost without weakening FULL durability.
        keeper = sqlite3.connect(self.db, timeout=15, isolation_level=None)
        try:
            yield self
        finally:
            keeper.close()

    def __init__(self, root: pathlib.Path | None = None):
        self.root = (pathlib.Path(root) if root is not None else default_root()).absolute()
        secure_directory(self.root)
        self.db = self.root / "ledger.sqlite3"
        self.assets = self.root / "assets"
        self.assets.mkdir(exist_ok=True, mode=0o700)
        if linked_path(self.db) or linked_path(self.assets):
            raise RuntimeError("Linked ledger or asset directory refused")
        # A nonempty ledger (or its un-checkpointed WAL) is existing accounting:
        # its original namespace salt is required, never replaced.
        ledger_existed = (self.db.is_file() and self.db.stat().st_size > 0) or \
            (self.db.parent / f"{self.db.name}-wal").is_file()
        with self.connect() as con:
            con.execute("PRAGMA journal_mode=WAL")
            con.executescript("""
                CREATE TABLE IF NOT EXISTS budgets (
                    bucket TEXT PRIMARY KEY, ceiling INTEGER NOT NULL CHECK(ceiling>=0));
                CREATE TABLE IF NOT EXISTS requests (
                    namespace TEXT NOT NULL, key TEXT NOT NULL, bucket TEXT NOT NULL,
                    maximum INTEGER NOT NULL, actual INTEGER, state TEXT NOT NULL,
                    token TEXT NOT NULL, lease REAL NOT NULL, sha256 TEXT, content_type TEXT,
                    receipt TEXT, gates TEXT NOT NULL, acceptance TEXT,
                    PRIMARY KEY(namespace,key), FOREIGN KEY(bucket) REFERENCES budgets(bucket));
            """)
        # A fresh runtime is complete before configure/status can use it. Exclusive
        # creation keeps concurrent initializers on the first salt, never a replacement.
        # An existing ledger keeps its original salt: a missing one fails closed
        # rather than silently renaming every recorded request namespace.
        self._namespace_salt(create=not ledger_existed)

    @contextlib.contextmanager
    def connect(self, write=False):
        con = sqlite3.connect(self.db, timeout=15, isolation_level=None)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA synchronous=FULL")
        con.execute("PRAGMA foreign_keys=ON")
        try:
            if write:
                con.execute("BEGIN IMMEDIATE")
            yield con
            if write:
                con.commit()
        except BaseException:
            if con.in_transaction:
                con.rollback()
            raise
        finally:
            con.close()

    def _namespace_salt(self, create=False):
        # Hash with a local random salt. Never store keys, raw prompts or account responses.
        salt_path = self.root / "namespace-salt"
        if linked_path(salt_path):
            raise RuntimeError("Linked namespace salt refused")
        if create:
            try:
                with salt_path.open("xb") as handle:
                    handle.write(os.urandom(32))
                    handle.flush()
                    os.fsync(handle.fileno())
            except FileExistsError:
                pass
        elif not salt_path.is_file():
            raise RuntimeError("Existing content ledger missing its namespace salt; restore the "
                               "original namespace-salt before paid submissions")
        if linked_path(salt_path):
            raise RuntimeError("Linked namespace salt refused")
        salt = salt_path.read_bytes()
        if len(salt) != 32:
            raise RuntimeError("Namespace initialization incomplete; retry without provider submission")
        return salt

    def namespace(self, credential: str, workspace: str) -> str:
        if not credential or not workspace:
            raise RuntimeError("Explicit credential and authorized cache workspace required")
        return hmac.new(self._namespace_salt(), (credential + "\0" + workspace).encode(),
                        hashlib.sha256).hexdigest()

    @staticmethod
    def committed(con, bucket):
        return con.execute("SELECT COALESCE(SUM(COALESCE(actual,maximum)),0) FROM requests WHERE bucket=?",
                           (bucket,)).fetchone()[0]

    def configure(self, bucket: str, ceiling: int):
        integer(ceiling, True)
        if not bucket or len(bucket) > 150:
            raise ValueError("Budget bucket required")
        with self.connect(True) as con:
            spent = self.committed(con, bucket)
            if ceiling < spent:
                raise RuntimeError("Budget ceiling cannot be lower than existing commitments")
            con.execute("INSERT INTO budgets VALUES(?,?) ON CONFLICT(bucket) DO UPDATE SET ceiling=excluded.ceiling",
                        (bucket, ceiling))

    def claim(self, namespace: str, key: str, bucket: str, maximum: int,
              lease_seconds: float = 600, required_gates=VOICE_GATES, fence_other_namespaces=False) -> dict:
        integer(maximum)
        if not namespace or not key or not 0 < lease_seconds <= 3600 or not required_gates:
            raise ValueError("Request identity, finite lease and required gates needed")
        gates = json.dumps(sorted(set(required_gates) - ADVISORY_GATES))
        now = time.time()
        with self.connect(True) as con:
            row = con.execute("SELECT * FROM requests WHERE namespace=? AND key=?", (namespace, key)).fetchone()
            if row:
                result = dict(row)
                # Rows written before identity became advisory still list it; compare without it.
                stored = json.dumps(sorted(set(json.loads(row["gates"])) - ADVISORY_GATES))
                if row["bucket"] != bucket or stored != gates:
                    raise RuntimeError("Request budget/gate policy changed; use a new request revision")
                if row["state"] == "prepared" and row["lease"] < now:
                    token = uuid.uuid4().hex
                    con.execute("UPDATE requests SET token=?,lease=? WHERE namespace=? AND key=?",
                                (token, now + lease_seconds, namespace, key))
                    return {**result, "state": "leader", "token": token}
                if row["state"] == "submitted" and row["lease"] < now:
                    con.execute("UPDATE requests SET state='unknown' WHERE namespace=? AND key=?", (namespace, key))
                    result["state"] = "unknown"
                if result["state"] in ("prepared", "submitted"):
                    result["state"] = "wait"
                result.pop("token", None)
                return result
            if fence_other_namespaces and con.execute("SELECT 1 FROM requests WHERE key=? AND namespace<>? LIMIT 1",
                                                      (key, namespace)).fetchone():
                raise RuntimeError(f"Request already exists under another credential (cache_key {key}); "
                                   "a key rotation grants no second purchase. No repeat purchase allowed.")
            budget = con.execute("SELECT ceiling FROM budgets WHERE bucket=?", (bucket,)).fetchone()
            if not budget:
                raise RuntimeError("Shared budget unset; paid generation disabled")
            if self.committed(con, bucket) + maximum > budget[0]:
                raise RuntimeError("Shared budget ceiling would be exceeded")
            token = uuid.uuid4().hex
            con.execute("INSERT INTO requests(namespace,key,bucket,maximum,state,token,lease,gates) VALUES(?,?,?,?,'prepared',?,?,?)",
                        (namespace, key, bucket, maximum, token, now + lease_seconds, gates))
            return {"namespace": namespace, "key": key, "token": token, "state": "leader", "maximum": maximum}

    def submitted(self, claim: dict):
        with self.connect(True) as con:
            changed = con.execute("UPDATE requests SET state='submitted' WHERE namespace=? AND key=? AND token=? AND state='prepared' AND lease>=?",
                                  (claim["namespace"], claim["key"], claim["token"], time.time())).rowcount
            if changed != 1:
                raise RuntimeError("Submission lease lost; do not contact provider")

    def cancel_prepared(self, claim):
        """Only a fenced worker that has never submitted may release its reservation."""
        with self.connect(True) as con:
            con.execute("DELETE FROM requests WHERE namespace=? AND key=? AND token=? AND state='prepared'",
                        (claim["namespace"], claim["key"], claim["token"]))

    def release_prepared(self, namespace, key):
        """Owner-operated release; atomic with submission and lease takeover."""
        with self.connect(True) as con:
            changed = con.execute("DELETE FROM requests WHERE namespace=? AND key=? AND state='prepared' AND lease<?",
                                  (namespace, key, time.time())).rowcount
            if changed != 1:
                raise RuntimeError("Release requires an expired, never-submitted reservation")

    def list_unknown(self, min_age_seconds=0, now=None):
        """Read-only: unresolved rows an owner may choose to abandon. Age counts from lease expiry."""
        now = time.time() if now is None else now
        with self.connect() as con:
            rows = con.execute("SELECT namespace,key,bucket,maximum,actual,receipt,lease FROM requests "
                               "WHERE state='unknown' ORDER BY lease").fetchall()
        return [{"namespace": r["namespace"], "key": r["key"], "bucket": r["bucket"],
                 "reserved": r["actual"] if r["actual"] is not None else r["maximum"],
                 "receipt": r["receipt"], "age_seconds": int(now - r["lease"])}
                for r in rows if now - r["lease"] >= min_age_seconds]

    def abandon_unknown(self, requests, ack_total, reason, min_age_seconds=ABANDON_MIN_AGE_SECONDS,
                        dry_run=False, now=None):
        """Owner-operated write-off of exact `unknown` rows; never deletes and never lowers spend.

        The provider may have charged, so each row keeps its reserved amount in the bucket total. The row
        moves to terminal state `abandoned` under a tombstone key, which frees (namespace, original key)
        for one fresh purchase. Age is measured from the submission lease, the earliest moment the row
        could have become unknown. `ack_total` must equal the summed reserved amounts.
        """
        integer(ack_total, True)
        min_age_seconds = float(min_age_seconds)
        if min_age_seconds < ABANDON_MIN_AGE_SECONDS:
            raise ValueError("Minimum age cannot be lower than %d seconds" % ABANDON_MIN_AGE_SECONDS)
        if not isinstance(reason, str) or not reason.strip() or len(reason) > 500:
            raise ValueError("A written reason of 1-500 characters is required")
        pairs = [tuple(pair) for pair in requests]
        if (not pairs or len(pairs) > ABANDON_MAX_ROWS or len(set(pairs)) != len(pairs)
                or not all(len(pair) == 2 and all(isinstance(v, str) and re.fullmatch("[0-9A-Za-z._:-]{1,150}", v)
                                                  for v in pair) for pair in pairs)):
            raise ValueError("1 to %d distinct explicit namespace and key pairs required" % ABANDON_MAX_ROWS)
        now = time.time() if now is None else now
        moves = []
        with self.connect(True) as con:
            rows = []
            for namespace, key in pairs:
                row = con.execute("SELECT * FROM requests WHERE namespace=? AND key=?", (namespace, key)).fetchone()
                if not row or row["state"] != "unknown":
                    raise RuntimeError("Only an existing request in state unknown can be abandoned")
                if now - row["lease"] < min_age_seconds:
                    raise RuntimeError("Request is younger than the %d second minimum age" % min_age_seconds)
                rows.append(row)
            total = sum(r["actual"] if r["actual"] is not None else r["maximum"] for r in rows)
            if total != ack_total:
                raise RuntimeError("Acknowledged write-off %d does not match the reserved total %d; "
                                   "the provider may already have charged it" % (ack_total, total))
            stamp = datetime.datetime.fromtimestamp(now, datetime.timezone.utc).isoformat(timespec="seconds")
            for row in rows:
                tombstone = "abandoned-%s-%s" % (row["key"], uuid.uuid4().hex[:12])
                record = json.dumps({"abandoned_at": stamp, "reason": reason.strip(), "original_key": row["key"],
                                     "reserved": row["actual"] if row["actual"] is not None else row["maximum"],
                                     "receipt": row["receipt"]}, sort_keys=True)
                moves.append({"namespace": row["namespace"], "key": row["key"], "new_key": tombstone,
                              "reserved": row["actual"] if row["actual"] is not None else row["maximum"]})
                if not dry_run:
                    # Move evidence while the write lock still fences a fresh claim.
                    old = self.root / "response-evidence" / row["namespace"] / row["key"]
                    target = old.with_name(tombstone)
                    if any(linked_path(path) for path in (old, *old.parents)) or os.path.lexists(target):
                        raise RuntimeError("Cannot safely preserve response evidence")
                    if os.path.lexists(old):
                        if not old.is_dir():
                            raise RuntimeError("Cannot safely preserve response evidence")
                        os.rename(old, target)
                    con.execute("UPDATE requests SET state='abandoned',key=?,acceptance=? WHERE namespace=? AND key=? AND state='unknown'",
                                (tombstone, record, row["namespace"], row["key"]))
        return {"dry_run": bool(dry_run), "total_reserved": total, "abandoned": moves}

    def freeze(self, bucket):
        with self.connect(True) as con:
            changed = con.execute("UPDATE budgets SET ceiling=? WHERE bucket=?",
                                  (self.committed(con, bucket), bucket)).rowcount
            if changed != 1:
                raise RuntimeError("Cannot freeze an unset budget bucket")

    def bind_receipt(self, claim, receipt):
        if not receipt or len(receipt) > 250:
            raise RuntimeError("Invalid provider receipt")
        with self.connect(True) as con:
            changed = con.execute("UPDATE requests SET receipt=? WHERE namespace=? AND key=? AND token=? AND state IN ('submitted','unknown') AND (receipt IS NULL OR receipt=?)",
                                  (receipt, claim["namespace"], claim["key"], claim["token"], receipt)).rowcount
            if changed != 1:
                raise RuntimeError("Provider receipt does not match this submission")

    def lookup(self, namespace, key):
        with self.connect() as con:
            row = con.execute("SELECT * FROM requests WHERE namespace=? AND key=?", (namespace, key)).fetchone()
            return dict(row) if row else None

    def unknown(self, claim: dict, receipt: str | None = None):
        with self.connect(True) as con:
            return con.execute("UPDATE requests SET state='unknown', receipt=COALESCE(receipt,?) WHERE namespace=? AND key=? AND token=? AND state='submitted' AND (receipt IS NULL OR ? IS NULL OR receipt=?)",
                               (receipt, claim["namespace"], claim["key"], claim["token"], receipt, receipt)).rowcount == 1

    def save_asset(self, raw: bytes) -> str:
        if not raw:
            raise RuntimeError("Empty content is not an asset")
        digest = hashlib.sha256(raw).hexdigest()
        temporary = self.assets / (uuid.uuid4().hex + ".tmp")
        try:
            with temporary.open("xb") as handle:
                handle.write(raw)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, self.assets / digest)
        finally:
            temporary.unlink(missing_ok=True)
        return digest

    def complete(self, claim, raw, content_type, receipt, actual=None, *, recovery=False):
        if not receipt or len(receipt) > 250:
            raise RuntimeError("Completion requires a valid provider receipt")
        if actual is not None:
            integer(actual, True)
        with self.connect(True) as con:
            # Check under the same write lock as the transition. Recovery cannot
            # race a live submission, and invalid completions leave no orphan.
            current = con.execute("SELECT * FROM requests WHERE namespace=? AND key=?",
                                  (claim["namespace"], claim["key"])).fetchone()
            if recovery and current and current["state"] == "submitted" and current["lease"] >= time.time():
                raise RuntimeError("Recovery refused while submission lease is active")
            if (not current or current["token"] != claim["token"] or current["state"] not in ("submitted", "unknown")
                    or (current["receipt"] is not None and current["receipt"] != receipt)):
                raise RuntimeError("Completion state changed; recover the existing provider receipt")
            digest = self.save_asset(raw)
            changed = con.execute("UPDATE requests SET state='pending',sha256=?,content_type=?,receipt=COALESCE(?,receipt),actual=? WHERE namespace=? AND key=? AND token=? AND state IN ('submitted','unknown') AND (receipt IS NULL OR receipt=?)",
                                  (digest, content_type, receipt, actual, claim["namespace"], claim["key"], claim["token"], receipt)).rowcount
            if changed != 1:
                raise RuntimeError("Completion state changed; recover the existing provider receipt")
            return dict(con.execute("SELECT * FROM requests WHERE namespace=? AND key=?", (claim["namespace"], claim["key"])).fetchone())

    def recover(self, namespace, key, raw, content_type, receipt, actual=None):
        """Trusted adapter must verify receipt and request correspondence before calling."""
        with self.connect() as con:
            row = con.execute("SELECT * FROM requests WHERE namespace=? AND key=?", (namespace, key)).fetchone()
        if not row or row["state"] not in ("unknown", "submitted") or not receipt:
            raise RuntimeError("Recovery requires an unresolved submission and verified provider receipt")
        if row["receipt"] and row["receipt"] != receipt:
            raise RuntimeError("Recovery receipt mismatch")
        return self.complete(dict(row), raw, content_type, receipt, actual, recovery=True)

    def settle(self, namespace, key, actual, receipt):
        integer(actual, True)
        with self.connect(True) as con:
            row = con.execute("SELECT * FROM requests WHERE namespace=? AND key=?", (namespace, key)).fetchone()
            if not row or not receipt or row["receipt"] != receipt:
                raise RuntimeError("Settlement requires the bound provider receipt")
            if row["actual"] is not None and row["actual"] != actual:
                raise RuntimeError("Request already settled at a different amount")
            con.execute("UPDATE requests SET actual=? WHERE namespace=? AND key=?", (actual, namespace, key))

    def read_asset(self, row):
        if row["state"] not in ("accepted", "pending") or not row.get("sha256"):
            raise RuntimeError("Request has no reusable generated asset")
        digest = row["sha256"]
        if not re.fullmatch("[0-9a-f]{64}", digest):
            raise RuntimeError("Invalid asset hash")
        raw = (self.assets / digest).read_bytes()
        if hashlib.sha256(raw).hexdigest() != digest:
            raise RuntimeError("Cached asset hash mismatch; no regeneration was requested")
        return raw

    def accept(self, namespace, key, gates):
        with self.connect(True) as con:
            row = con.execute("SELECT * FROM requests WHERE namespace=? AND key=?", (namespace, key)).fetchone()
            if not row or row["state"] not in ("pending", "accepted"):
                raise RuntimeError("Only generated pending content can pass acceptance gates")
            bound = accepted_output_hashes(dict(row), self.read_asset(dict(row)))
            for name in json.loads(row["gates"]):
                if name in ADVISORY_GATES:
                    continue
                gate = gates.get(name, {})
                if gate.get("pass") is not True or gate.get("output_sha256") not in bound or not re.fullmatch("[0-9a-f]{64}", str(gate.get("evidence_sha256", ""))):
                    raise RuntimeError("Missing passing, hash-bound acceptance gate: " + name)
            self.read_asset(dict(row))
            con.execute("UPDATE requests SET state='accepted',acceptance=? WHERE namespace=? AND key=?",
                        (json.dumps(gates, sort_keys=True), namespace, key))
            return {**dict(row), "state": "accepted", "acceptance": json.dumps(gates, sort_keys=True)}

    def status(self):
        with self.connect() as con:
            budgets = [{**dict(row), "committed": self.committed(con, row["bucket"])}
                       for row in con.execute("SELECT * FROM budgets ORDER BY bucket")]
            states = {row[0]: row[1] for row in con.execute("SELECT state,COUNT(*) FROM requests GROUP BY state")}
        return {"budgets": budgets, "request_states": states, "scope": "cooperating processes; one OS user and local disk"}
