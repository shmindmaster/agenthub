import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LeaseStore, LEASE_CODES, defaultControllerId } from './lease-store.mjs';

const P = 'chrome-work';
const store = (over = {}) => new LeaseStore(mkdtempSync(join(tmpdir(), 'lease-')), over);

test('one owner per key; a second controller is refused before any write', () => {
  const s = store();
  assert.equal(s.register(P, 'tab:1', 'a').ok, true);
  const r = s.register(P, 'tab:1', 'b');
  assert.equal(r.ok, false); assert.equal(r.blocked.code, LEASE_CODES.OWNED_BY_OTHER); assert.equal(r.blocked.owner, 'a');
  assert.equal(s.admit(P, [{ key: 'tab:1', required: true }], 'b', 'op1').ok, false);
  assert.equal(s.admit(P, [{ key: 'tab:1', required: true }], 'a', 'op2').ok, true);
});

test('two independent store instances racing to claim a key yield exactly one owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-')); const a = new LeaseStore(dir), b = new LeaseStore(dir);
  const [ra, rb] = [a.register(P, 'tab:2', 'a'), b.register(P, 'tab:2', 'b')];
  assert.deepEqual([ra.ok, rb.ok].sort(), [false, true]);
  assert.equal(a.list(P).find((r) => r.key === 'tab:2').epoch, 1);
});

test('a lease whose owner process died can be reclaimed and the reassignment advances the epoch', () => {
  const s = store();
  const r = s.register(P, 'tab:3', 'a'); assert.equal(r.ok, true);
  const rec = s.read(P, 'tab:3'); rec.ownerPid = 99999999; // a pid that does not exist
  writeFileSync(s.file(P, 'tab:3'), JSON.stringify(rec));
  const stale = s.verify(P, 'tab:3', r.record.epoch);
  assert.equal(stale.ok, true, 'verify does not reclaim by itself');
  const n = s.register(P, 'tab:3', 'b');
  assert.equal(n.ok, true); assert.equal(n.record.epoch, r.record.epoch + 1);
  assert.equal(s.verify(P, 'tab:3', r.record.epoch).code, LEASE_CODES.FENCED);
});

test('an unrenewed lease expires and can be reclaimed; owner activity renews it', () => {
  let t = 1_000_000; const s = store({ ttlMs: 1000, now: () => t });
  const r = s.register(P, 'tab:4', 'a');
  t += 500; assert.equal(s.admit(P, [{ key: 'tab:4', required: true }], 'a', 'o1').ok, true); s.finish(P, ['tab:4'], 'o1');
  t += 900; assert.equal(s.register(P, 'tab:4', 'b').ok, false, 'renewed at t+500, still live at t+1400');
  t += 200; const n = s.register(P, 'tab:4', 'b');
  assert.equal(n.ok, true); assert.equal(n.record.epoch, r.record.epoch + 1);
});

test('a lease is not reclaimed while an admitted action from a live process is still in flight', () => {
  let t = 1_000_000; const s = store({ ttlMs: 1000, now: () => t });
  s.register(P, 'tab:5', 'a');
  assert.equal(s.admit(P, [{ key: 'tab:5', required: true }], 'a', 'o1').ok, true);
  t += 5000;
  const r = s.register(P, 'tab:5', 'b');
  assert.equal(r.ok, false); assert.equal(r.blocked.code, LEASE_CODES.OWNED_BY_OTHER);
  s.finish(P, ['tab:5'], 'o1');
  assert.equal(s.register(P, 'tab:5', 'b').ok, true);
});

test('human takeover fences the owner, survives it, and ends only through an explicit release', () => {
  const s = store();
  s.register(P, 'tab:6', 'a');
  const adm = s.admit(P, [{ key: 'tab:6', required: true }], 'a', 'o1');
  s.fence(P, 'tab:6', 'human');
  assert.equal(s.verify(P, 'tab:6', adm.epochs['tab:6']).code, LEASE_CODES.HUMAN);
  assert.equal(s.admit(P, [{ key: 'tab:6', required: true }], 'a', 'o2').blocked?.code ?? s.admit(P, [{ key: 'tab:6', required: true }], 'a', 'o2').code, LEASE_CODES.HUMAN);
  assert.equal(s.register(P, 'tab:6', 'b').ok, false, 'a human-fenced key cannot be claimed by anyone');
  const rel = s.release(P, 'tab:6');
  assert.equal(rel.released, false, 'release waits for the in-flight action to finish');
  s.finish(P, ['tab:6'], 'o1');
  const rec = s.read(P, 'tab:6');
  assert.equal(rec.fence, null, 'the fence lifts once the admitted action has terminated');
  assert.equal(s.verify(P, 'tab:6', adm.epochs['tab:6']).code, LEASE_CODES.FENCED, 'the pre-takeover epoch never becomes valid again');
});

test('a fenced in-flight epoch is refused by verify even though the record still exists', () => {
  const s = store();
  s.register(P, 'tab:7', 'a');
  const adm = s.admit(P, [{ key: 'tab:7', required: true }], 'a', 'o1');
  s.beginCancel(P, 'a');
  assert.equal(s.verify(P, 'tab:7', adm.epochs['tab:7']).ok, false);
});

test('read-only admission may observe a foreign-owned key but never records in-flight work on it', () => {
  const s = store();
  s.register(P, 'tab:8', 'a');
  const ro = s.admit(P, [{ key: 'tab:8', required: true }], 'b', 'o-ro', { readonly: true });
  assert.equal(ro.ok, true); assert.deepEqual(ro.keys, []); assert.deepEqual(ro.observed, ['tab:8']);
  assert.equal(Object.keys(s.read(P, 'tab:8').inflight).length, 0);
  assert.equal(s.admit(P, [{ key: 'tab:8', required: true }], 'b', 'o-w').ok, false, 'a mutation by the non-owner is still refused');
});

test('a leftover mutex held by a live process is not stolen; one held by a dead process is reclaimed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-')); const s = new LeaseStore(dir, { mutexWaitMs: 300 });
  const m = join(s.dir(P), '.mutex'); mkdirSync(m); writeFileSync(join(m, 'owner.json'), JSON.stringify({ pid: process.pid }));
  assert.throws(() => s.register(P, 'tab:9', 'a'), /lease mutex timeout/);
  writeFileSync(join(m, 'owner.json'), JSON.stringify({ pid: 99999999 }));
  assert.equal(s.register(P, 'tab:9', 'a').ok, true);
});

test('records hold no page, tab or window content', () => {
  const s = store();
  s.register(P, 'tab:10', 'a', { group: 'g1' });
  const rec = JSON.parse(readFileSync(s.file(P, 'tab:10'), 'utf8'));
  assert.deepEqual(Object.keys(rec).sort(), ['createdAt', 'epoch', 'expiresAt', 'group', 'inflight', 'key', 'owner', 'ownerPid', 'state', 'fence', 'updatedAt'].sort());
});

test('the default controller id is stable for one parent and carries a per-parent nonce', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-'));
  const a = defaultControllerId('browser', { AGENTHUB_LOCK_DIR: dir, LOCALAPPDATA: dir });
  const b = defaultControllerId('browser', { AGENTHUB_LOCK_DIR: dir, LOCALAPPDATA: dir });
  assert.equal(a, b); assert.match(a, /^browser-\d+-[0-9a-f]{12}$/);
  assert.equal(defaultControllerId('browser', { AGENTHUB_AGENT: ' host-a ', AGENTHUB_LOCK_DIR: dir }), 'host-a');
});
