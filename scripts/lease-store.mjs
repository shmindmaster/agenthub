// lease-store: cross-process ownership records for mutable automation resources (browser tabs,
// scopes, sessions, desktop windows, worker desktops). Zero dependencies. Shared by browser-guard
// and cua-guard so every guard process agrees on who owns a resource.
//
// Guarantees (all under a per-profile directory mutex, atomic mkdir):
//   - one owner per key; read-modify-write cycles never interleave across processes
//   - the mutex is reclaimed only when its holder process is gone, never on a timer alone
//   - a lease whose owner process died, or that was not renewed within its TTL, can be reclaimed
//   - every ownership-affecting change bumps `epoch`; a caller holding a stale epoch is fenced
//   - a human fence outranks every agent and survives owner crash and reassignment
//
// Not guaranteed here: a process running as the same OS user can edit these files or start its own
// guard with any agent label. Ownership coordinates honest controllers; it is not a security
// boundary against the user's own account. Backends cannot carry the epoch, so a guard must call
// `verify` immediately before dispatching to the backend and kill in-flight work on a fence.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const LEASE_CODES = Object.freeze({
  NOT_OWNED: 'TAB_NOT_OWNED',
  OWNED_BY_OTHER: 'TAB_OWNED_BY_OTHER',
  HUMAN: 'HUMAN_TAKEOVER',
  CANCELLING: 'CANCELLING',
  LEASE_TIMEOUT: 'LEASE_TIMEOUT',
  HANDOFF: 'HANDOFF_IN_PROGRESS',
  FENCED: 'FENCED_STALE_EPOCH',
});

export const DEFAULT_LEASE_TTL_MS = 24 * 60 * 60 * 1000;

const blocked = (code, reason, extra = {}) => ({ status: 'BLOCKED', code, reason, side_effects: 'none', ...extra });
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

export function defaultLockDir(env = process.env) {
  if (env.AGENTHUB_LOCK_DIR) return env.AGENTHUB_LOCK_DIR;
  if (process.platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'AgentHub', 'locks', 'browser');
  return path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'agenthub', 'locks', 'browser');
}

// A default controller label that two different host processes cannot share by accident. It is
// derived from the parent process and a nonce written once per parent, so repeated one-shot calls
// from the same parent keep one identity while a reused parent PID gets a fresh nonce.
export function defaultControllerId(kind, env = process.env) {
  if (env.AGENTHUB_AGENT) return String(env.AGENTHUB_AGENT).trim();
  const dir = path.join(env.AGENTHUB_LOCK_DIR || path.join(env.LOCALAPPDATA || os.tmpdir(), 'AgentHub', 'locks'), 'identity');
  const f = path.join(dir, `${kind}-${process.ppid}.json`);
  const fresh = () => ({ nonce: crypto.randomBytes(6).toString('hex'), at: Date.now() });
  let id;
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* fall through to a per-process label */ }
  try {
    const cur = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!cur?.nonce || Date.now() - cur.at > 12 * 60 * 60 * 1000) throw new Error('stale');
    id = cur.nonce;
  } catch {
    const n = fresh();
    try {
      try { fs.writeFileSync(f, JSON.stringify(n), { flag: 'wx' }); id = n.nonce; } catch { id = JSON.parse(fs.readFileSync(f, 'utf8')).nonce; }
    } catch { id = n.nonce; }
  }
  return `${kind}-${process.ppid}-${id}`;
}

export class LeaseStore {
  constructor(root = defaultLockDir(), { ttlMs = DEFAULT_LEASE_TTL_MS, now = () => Date.now(), mutexWaitMs = 10000 } = {}) {
    this.root = root;
    this.ttlMs = ttlMs;
    this.now = now;
    this.mutexWaitMs = mutexWaitMs;
    fs.mkdirSync(root, { recursive: true });
  }

  dir(profile) {
    const d = path.join(this.root, LeaseStore.enc(profile));
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  // encodeURIComponent leaves * ' ( ) ! ~ unescaped; Windows forbids some of them in file names.
  static enc(s) { return encodeURIComponent(s).replace(/[*'()!~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`); }
  file(profile, key) { return path.join(this.dir(profile), `${LeaseStore.enc(key)}.json`); }

  // Atomic cross-process mutex. The holder writes its pid inside the mutex directory; a leftover
  // mutex is removed only when that pid is gone (or when it was never written and is clearly old).
  withMutex(profile, fn) {
    const m = path.join(this.dir(profile), '.mutex');
    const ownerFile = path.join(m, 'owner.json');
    const deadline = this.now() + this.mutexWaitMs;
    for (;;) {
      try {
        fs.mkdirSync(m);
        try { fs.writeFileSync(ownerFile, JSON.stringify({ pid: process.pid })); } catch { /* holder pid then unknown; mtime fallback applies */ }
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let stale = false;
        try {
          const o = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
          stale = Number.isInteger(o.pid) && o.pid !== process.pid && !pidAlive(o.pid);
        } catch { try { stale = this.now() - fs.statSync(m).mtimeMs > 2000; } catch { /* removed by its holder */ } }
        if (stale) { try { fs.rmSync(m, { recursive: true, force: true }); } catch { /* raced */ } }
        if (this.now() > deadline) throw new Error('lease mutex timeout');
        sleepSync(5);
      }
    }
    try { return fn(); } finally { try { fs.rmSync(m, { recursive: true, force: true }); } catch { /* gone */ } }
  }

  read(profile, key) {
    try { return JSON.parse(fs.readFileSync(this.file(profile, key), 'utf8')); } catch { return null; }
  }

  write(profile, key, rec) {
    const f = this.file(profile, key);
    const tmp = `${f}.${process.pid}.${crypto.randomBytes(2).toString('hex')}.tmp`;
    rec.updatedAt = new Date(this.now()).toISOString();
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 1));
    fs.renameSync(tmp, f);
  }

  remove(profile, key) { try { fs.unlinkSync(this.file(profile, key)); } catch { /* absent */ } }

  // Drop in-flight entries whose acting process is gone.
  prune(rec) {
    for (const [id, op] of Object.entries(rec.inflight ?? {})) if (!pidAlive(op.pid)) delete rec.inflight[id];
    return rec;
  }

  // A lease is gone when its owner process died or it was not renewed within the TTL.
  ownerGone(rec) {
    if (Object.keys(rec.inflight ?? {}).length) return false; // something admitted may still mutate
    if (rec.ownerPid && !pidAlive(rec.ownerPid)) return true;
    return Number.isFinite(rec.expiresAt) && this.now() >= rec.expiresAt;
  }

  touch(rec) { rec.expiresAt = this.now() + this.ttlMs; rec.ownerPid = process.pid; return rec; }

  get(profile, key) {
    return this.withMutex(profile, () => { const r = this.read(profile, key); return r ? this.prune(r) : null; });
  }

  list(profile) {
    return this.withMutex(profile, () => fs.readdirSync(this.dir(profile))
      .filter((n) => n.endsWith('.json'))
      .map((n) => { try { return this.prune(JSON.parse(fs.readFileSync(path.join(this.dir(profile), n), 'utf8'))); } catch { return null; } })
      .filter(Boolean));
  }

  // Claim a key for `agent`. A human-fenced key is never claimed. A key held by a live controller
  // with another label is refused. A key whose owner is gone is reassigned and its epoch bumped.
  register(profile, key, agent, meta = {}) {
    return this.withMutex(profile, () => {
      let cur = this.read(profile, key);
      const previous = cur;
      if (cur) {
        this.prune(cur);
        if (cur.fence === 'human') return { ok: false, blocked: blocked(LEASE_CODES.HUMAN, `${key} is human-owned until explicitly released`) };
        if (this.ownerGone(cur)) cur = null;
        else if (cur.owner !== agent) return { ok: false, blocked: blocked(LEASE_CODES.OWNED_BY_OTHER, `${key} is owned by another controller`, { owner: cur.owner }) };
      }
      const rec = cur ?? { key, owner: agent, createdAt: new Date(this.now()).toISOString(), inflight: {}, state: 'active', fence: null, epoch: (previous?.epoch ?? 0) + 1 };
      Object.assign(rec, meta, { owner: agent });
      this.touch(rec);
      this.write(profile, key, rec);
      return { ok: true, record: rec };
    });
  }

  // Admit one operation on owned keys. Returns the epoch per key; the caller must `verify` it right
  // before any backend mutation. `readonly` operations may observe a key another controller owns
  // but never record in-flight work on it, so they cannot block or be fenced by its owner.
  admit(profile, specs, agent, opId, { exclusive = false, readonly = false } = {}) {
    return this.withMutex(profile, () => {
      const recs = []; const observed = []; const epochs = {};
      for (const { key, required } of specs) {
        const raw = this.read(profile, key);
        const rec = raw ? this.prune(raw) : null;
        if (!rec) {
          if (required) return { ok: false, blocked: blocked(LEASE_CODES.NOT_OWNED, `${key} is not owned by this controller (open it through the guard first)`, { key }) };
          continue;
        }
        if (rec.fence === 'human') return { ok: false, blocked: blocked(LEASE_CODES.HUMAN, `${key} is human-owned; agent actions, retries and reconnects are fenced until released`, { key, releasePending: !!rec.releaseRequested }) };
        if (rec.owner !== agent) {
          if (readonly) { observed.push(key); epochs[key] = rec.epoch; continue; }
          return { ok: false, blocked: blocked(LEASE_CODES.OWNED_BY_OTHER, `${key} is owned by another controller`, { key, owner: rec.owner }) };
        }
        if (rec.state === 'cancelling') return { ok: false, blocked: blocked(LEASE_CODES.CANCELLING, `${key} is being cancelled and cleaned up`, { key }) };
        if (rec.exclusive && rec.exclusive !== opId) return { ok: false, blocked: blocked(LEASE_CODES.HANDOFF, `${key} is waiting on a human handoff`, { key }) };
        if (exclusive && Object.keys(rec.inflight).length) return { ok: false, blocked: blocked(LEASE_CODES.HANDOFF, `${key} has in-flight actions; handoff must be exclusive`, { key }) };
        recs.push([key, rec]);
      }
      for (const [key, rec] of recs) {
        rec.inflight[opId] = { pid: process.pid, agent, startedAt: new Date(this.now()).toISOString() };
        if (exclusive) rec.exclusive = opId;
        this.touch(rec);
        epochs[key] = rec.epoch;
        this.write(profile, key, rec);
      }
      return { ok: true, keys: recs.map(([k]) => k), observed, epochs };
    });
  }

  // True when `epoch` is still the current ownership generation of the key and nothing fences it.
  verify(profile, key, epoch) {
    return this.withMutex(profile, () => {
      const rec = this.read(profile, key);
      if (!rec) return { ok: false, code: LEASE_CODES.NOT_OWNED };
      this.prune(rec);
      if (rec.fence === 'human') return { ok: false, code: LEASE_CODES.HUMAN };
      if (rec.epoch !== epoch) return { ok: false, code: LEASE_CODES.FENCED, epoch: rec.epoch };
      if (rec.state === 'cancelling') return { ok: false, code: LEASE_CODES.CANCELLING };
      return { ok: true, epoch: rec.epoch };
    });
  }

  finish(profile, keys, opId) {
    return this.withMutex(profile, () => {
      for (const key of keys) {
        const rec = this.read(profile, key);
        if (!rec) continue;
        delete rec.inflight?.[opId];
        if (rec.exclusive === opId) delete rec.exclusive;
        this.prune(rec);
        if (rec.fence === 'human' && rec.releaseRequested && !Object.keys(rec.inflight).length) {
          rec.fence = null; rec.epoch += 1;
          delete rec.releaseRequested;
          if (rec.owner === null) { this.remove(profile, key); continue; }
        }
        this.write(profile, key, rec);
      }
    });
  }

  // A human fence ends the current ownership generation: every epoch held by an agent goes stale.
  fence(profile, key, by = 'human', reason = 'HUMAN_TAKEOVER') {
    return this.withMutex(profile, () => {
      const rec = this.read(profile, key) ?? { key, owner: null, createdAt: new Date(this.now()).toISOString(), inflight: {}, state: 'active', epoch: 0 };
      this.prune(rec);
      rec.fence = 'human';
      rec.fencedBy = by; rec.fenceReason = reason;
      rec.fencedAt = new Date(this.now()).toISOString();
      rec.epoch += 1;
      delete rec.releaseRequested;
      this.write(profile, key, rec);
      return { ok: true, inflight: Object.keys(rec.inflight).length, epoch: rec.epoch };
    });
  }

  release(profile, key, { force = false } = {}) {
    return this.withMutex(profile, () => {
      const rec = this.read(profile, key);
      if (!rec) return { ok: true, released: true, note: 'no record' };
      this.prune(rec);
      const live = Object.keys(rec.inflight).length;
      if (live && !force) {
        rec.releaseRequested = true;
        this.write(profile, key, rec);
        return { ok: true, released: false, pendingInflight: live };
      }
      rec.fence = null; rec.epoch += 1;
      delete rec.releaseRequested;
      if (rec.owner === null) { this.remove(profile, key); return { ok: true, released: true }; }
      this.touch(rec);
      this.write(profile, key, rec);
      return { ok: true, released: true };
    });
  }

  beginCancel(profile, agent) {
    return this.withMutex(profile, () => {
      const out = [];
      for (const n of fs.readdirSync(this.dir(profile)).filter((x) => x.endsWith('.json'))) {
        const rec = (() => { try { return JSON.parse(fs.readFileSync(path.join(this.dir(profile), n), 'utf8')); } catch { return null; } })();
        if (!rec || rec.owner !== agent) continue;
        this.prune(rec);
        if (rec.state !== 'cancelling') { rec.state = 'cancelling'; rec.epoch += 1; }
        this.write(profile, rec.key, rec);
        out.push(rec);
      }
      return out;
    });
  }

  abandon(profile, key, opIds) {
    return this.withMutex(profile, () => {
      const rec = this.read(profile, key);
      if (!rec) return;
      rec.abandoned = [...(rec.abandoned ?? []), ...opIds];
      for (const id of opIds) delete rec.inflight[id];
      this.write(profile, key, rec);
    });
  }

  retire(profile, key) {
    return this.withMutex(profile, () => {
      const rec = this.read(profile, key);
      if (!rec) return;
      if (rec.fence === 'human') { rec.owner = null; rec.state = 'active'; rec.epoch += 1; this.write(profile, key, rec); } else this.remove(profile, key);
    });
  }

  async acquireCreate(profile, agent, queueMs) {
    const m = path.join(this.dir(profile), '.create');
    const deadline = this.now() + queueMs;
    for (;;) {
      try {
        fs.mkdirSync(m);
        fs.writeFileSync(path.join(m, 'owner.json'), JSON.stringify({ agent, pid: process.pid }));
        return { ok: true, release: () => { try { fs.rmSync(m, { recursive: true, force: true }); } catch { /* gone */ } } };
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try {
          const o = JSON.parse(fs.readFileSync(path.join(m, 'owner.json'), 'utf8'));
          if (!pidAlive(o.pid)) fs.rmSync(m, { recursive: true, force: true });
        } catch { /* mid-write */ }
        if (this.now() >= deadline) return { ok: false, blocked: blocked(LEASE_CODES.LEASE_TIMEOUT, 'another agent is creating a tab/window on this account; queue timed out') };
        await new Promise((r) => setTimeout(r, 15));
      }
    }
  }
}
