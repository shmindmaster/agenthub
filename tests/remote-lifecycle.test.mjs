// Offline synthetic/mock tests for CORE-202, CORE-203, CORE-267/R02, CORE-341/D02, CORE-346/FIN-19, and REM-01..15.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  acquireGpuBounded,
  allocateForegroundGuiSession,
  assertNoSecretsInTemplate,
  buildChildEnv,
  calculateCompleteCost,
  controllerSafeShutdown,
  createRunRecord,
  handleExportOutcome,
  handleGuiWorkerEvent,
  hasCompletedSideEffect,
  matchCapabilities,
  reconcileCleanup,
  recordCompletedSideEffect,
  sanitizeText,
  selectExecutionRoute,
  validateCapabilitySnapshot,
} from '../scripts/remote-lifecycle.mjs';
import { parseArgs as parseE2bArgs } from '../scripts/e2b-run.mjs';
import { parseArgs as parseDaytonaArgs } from '../scripts/daytona-run.mjs';

const NOW = '2026-12-09T06:00:00Z';
const FRESH_SNAP = { refreshedAt: '2026-12-09T05:50:00Z', maxAgeSeconds: 3600 };
const STALE_SNAP = { refreshedAt: '2026-12-09T04:00:00Z', maxAgeSeconds: 3600 };

test('CORE-202 / REM-01..15: capability matching rejects OS, GPU, GUI, account, region, stale, and non-compute credits', () => {
  const linuxCpu = {
    id: 'e2b-linux',
    provider: 'e2b',
    os: 'linux',
    arch: 'x86_64',
    gpu: false,
    gui: false,
    account: 'acct-a',
    region: 'us-east-1',
    capabilitySnapshot: FRESH_SNAP,
  };
  assert.equal(matchCapabilities(linuxCpu, { os: 'windows' }, NOW).ok, false);
  assert.equal(matchCapabilities(linuxCpu, { gpu: true }, NOW).ok, false);
  assert.equal(matchCapabilities({ ...linuxCpu, gui: true }, { os: 'windows-gui' }, NOW).ok, false);
  assert.equal(matchCapabilities(linuxCpu, { allowedAccounts: ['acct-b'] }, NOW).ok, false);
  assert.equal(matchCapabilities(linuxCpu, { allowedRegions: ['us-west-2'] }, NOW).ok, false);
  assert.equal(matchCapabilities(linuxCpu, { excludedProviders: ['e2b'] }, NOW).ok, false);

  // REM-15: non-compute credits (Context7, Linear) and expired credits are rejected
  assert.equal(
    matchCapabilities({ ...linuxCpu, credit: { provider: 'Context7', computeEligible: true } }, {}, NOW).ok,
    false
  );
  assert.equal(
    matchCapabilities({ ...linuxCpu, credit: { provider: 'Linear', computeEligible: true } }, {}, NOW).ok,
    false
  );
  assert.equal(
    matchCapabilities(
      { ...linuxCpu, credit: { provider: 'aws-credit', computeEligible: true, expiresAt: '2026-12-08T00:00:00Z' } },
      {},
      NOW
    ).ok,
    false
  );

  // REM-09: stale capability snapshot is rejected
  assert.equal(validateCapabilitySnapshot(STALE_SNAP, NOW).ok, false);
  assert.equal(validateCapabilitySnapshot(FRESH_SNAP, NOW).ok, true);
});

test('CORE-202 / REM-11: native-first routing and complete-cost comparison (gross vs eligible-credit cash)', () => {
  const localRoute = {
    id: 'local-native-browser',
    qualified: true,
    os: 'windows',
    gui: true,
    capabilitySnapshot: FRESH_SNAP,
    cost: { hourlyRateUsd: 0, durationHours: 1 },
  };
  const remoteA = {
    id: 'mac-24h-host',
    provider: 'aws-ec2-mac',
    os: 'macos',
    capabilitySnapshot: FRESH_SNAP,
    cost: {
      startupWarmupUsd: 0.5,
      minReservationUsd: 25.92, // 24h minimum
      hourlyRateUsd: 1.08,
      durationHours: 1,
      retainedStorageUsd: 1.2,
      transferUsd: 0.15,
      retryOverheadUsd: 0.25,
      eligibleCreditUsd: 10.0,
    },
  };
  const remoteB = {
    id: 'daytona-mac',
    provider: 'daytona',
    os: 'macos',
    capabilitySnapshot: FRESH_SNAP,
    cost: {
      startupWarmupUsd: 0.2,
      minReservationUsd: 12.0,
      hourlyRateUsd: 1.0,
      durationHours: 1,
      retainedStorageUsd: 0.5,
      transferUsd: 0.1,
      retryOverheadUsd: 0.2,
      eligibleCreditUsd: 0,
    },
  };

  // Native-first when no isolation/capacity/physical-input need
  const nativeDecision = selectExecutionRoute({
    task: { requirements: { os: 'windows', gui: true } },
    localNativeRoutes: [localRoute],
    remoteTargets: [remoteA, remoteB],
    nowIso: NOW,
  });
  assert.equal(nativeDecision.kind, 'local_native');
  assert.equal(nativeDecision.selected.id, 'local-native-browser');

  // Complete-cost comparison picks lowest netCashUsd while keeping grossTotalUsd itemized
  const macDecision = selectExecutionRoute({
    task: { requiresIsolation: true, requirements: { os: 'macos' } },
    localNativeRoutes: [localRoute],
    remoteTargets: [remoteA, remoteB],
    nowIso: NOW,
  });
  assert.equal(macDecision.kind, 'remote');
  assert.equal(macDecision.selected.id, 'daytona-mac');
  assert.equal(macDecision.cost.grossTotalUsd, 14.0);
  assert.equal(macDecision.cost.netCashUsd, 14.0);

  const costA = calculateCompleteCost(remoteA.cost);
  assert.equal(costA.grossTotalUsd, 29.1);
  assert.equal(costA.eligibleCreditAppliedUsd, 10.0);
  assert.equal(costA.netCashUsd, 19.1);
});

test('CORE-203 / REM-10: child-only env injection without mutating caller env or leaking into templates', () => {
  const syntheticToken = 'sk-' + 'SyntheticToken1234567890abcdef';
  const parentEnv = { PATH: '/usr/bin', UNRELATED_SECRET: 'super-secret-value-1234' };
  const childEnv = buildChildEnv(parentEnv, { E2B_API_KEY: syntheticToken }, { allowParentKeys: ['PATH'] });

  assert.equal(childEnv.PATH, '/usr/bin');
  assert.equal(childEnv.E2B_API_KEY, syntheticToken);
  assert.equal(childEnv.UNRELATED_SECRET, undefined);
  assert.equal(parentEnv.E2B_API_KEY, undefined);

  assert.throws(() => assertNoSecretsInTemplate(`ENV KEY=${syntheticToken}`), /credential-shaped/);
  assert.throws(() => assertNoSecretsInTemplate('echo my-secret-token', ['my-secret-token']), /raw secret/);
  assert.equal(sanitizeText(`failed with ${syntheticToken}`), 'failed with ***REDACTED***');
});

test('CORE-267 / R02 / REM-12..14: full run record, bounded recovery on export failure, idempotent resume, and provider-confirmed cleanup', () => {
  const record = createRunRecord({
    runId: 'proj-abc123',
    taskId: 'CORE-267',
    parentOwner: 'proj',
    policyRevision: 'rev-2026-12-09',
    account: 'synthetic-acct',
    provider: 'e2b',
    sourceRevision: 'deadbeef1234',
    templateRevision: 'agenthub-work-v1',
    resourceIds: { sandboxId: 'sbx-1', volumeIds: ['vol-1'], snapshotIds: ['snap-1'] },
    timeoutSeconds: 3600,
    startedAt: NOW,
    fundingReservation: { reservationId: 'res-1', grossCapUsd: 5.0 },
    persistenceMode: 'bounded_recovery',
  });

  assert.equal(record.autostartRegistered, false);
  assert.equal(record.utcDeadline, '2026-12-09T07:00:00.000Z');
  assert.equal(record.cleanup.providerConfirmed, false);

  // Side-effect idempotency on resume
  assert.equal(hasCompletedSideEffect(record, 'upload-artifact-1'), false);
  recordCompletedSideEffect(record, 'upload-artifact-1', { sha256: 'abc' });
  assert.equal(hasCompletedSideEffect(record, 'upload-artifact-1'), true);

  // Simulated export failure preserves output under bounded recovery and never reports success
  const exportFail = handleExportOutcome(record, {
    ok: false,
    error: 'network reset during download',
    checkpointPath: '/tmp/checkpoint.json',
    preserveOnFailure: true,
  });
  assert.equal(exportFail.ok, false);
  assert.equal(exportFail.preserved, true);
  assert.equal(exportFail.exitCode, 1);
  assert.equal(record.exportState.status, 'failed_preserved');
  assert.equal(record.persistenceMode, 'bounded_recovery');

  // REM-14: guest stop vs reservation release vs retained liabilities
  reconcileCleanup(record, {
    requested: true,
    providerConfirmed: false,
    guestStopped: true,
    reservationReleased: false,
    hostReleased: false,
    state: 'guest_stopped_reservation_active',
    retainedReservations: ['res-mac-24h'],
    retainedSnapshots: ['snap-1'],
    retainedVolumes: ['vol-1'],
  });
  assert.equal(record.cleanup.requested, true);
  assert.equal(record.cleanup.providerConfirmed, false);
  assert.equal(record.cleanup.guestStopped, true);
  assert.equal(record.cleanup.reservationReleased, false);
  assert.deepEqual(record.retainedLiabilities.reservations, ['res-mac-24h']);
  assert.deepEqual(record.retainedLiabilities.snapshots, ['snap-1']);
});

test('CORE-341 / D02: independent viewable foreground GUI sessions never cross input or fall back to local desktop', () => {
  const targets = [
    { id: 'gui-1', displayId: ':101', isolatedViewableSession: true, globalPhysicalInput: true, state: 'active', backend: 'AgentCore Browser', optionalCandidate: true },
    { id: 'gui-2', displayId: ':102', isolatedViewableSession: true, globalPhysicalInput: true, state: 'active', backend: 'WorkSpaces Applications VIEW_STOP', optionalCandidate: true },
  ];

  // Non-physical-input task is blocked from foreground GUI allocation
  const nonPhysical = allocateForegroundGuiSession({
    workerId: 'w1',
    task: { globalPhysicalInput: false },
    activeSessions: [],
    availableTargets: targets,
  });
  assert.equal(nonPhysical.ok, false);
  assert.equal(nonPhysical.allowLocalFallback, false);

  // Two independent workers get isolated sessions with zero input crossing
  const s1 = allocateForegroundGuiSession({ workerId: 'w1', task: { globalPhysicalInput: true }, activeSessions: [], availableTargets: targets });
  const s2 = allocateForegroundGuiSession({ workerId: 'w2', task: { globalPhysicalInput: true }, activeSessions: [s1.session], availableTargets: targets });
  assert.equal(s1.ok, true);
  assert.equal(s2.ok, true);
  assert.notEqual(s1.session.targetId, s2.session.targetId);
  assert.notEqual(s1.session.displayId, s2.session.displayId);
  assert.equal(s1.session.touchesLocalDesktop, false);
  assert.equal(s2.session.touchesLocalDesktop, false);

  // Worker loss, expiry, cancel, or missing license NEVER falls back to local desktop
  for (const event of ['worker_lost', 'session_expired', 'cancelled', 'missing_license']) {
    const res = handleGuiWorkerEvent({ event });
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.allowLocalFallback, false);
    assert.equal(res.touchesLocalDesktop, false);
  }
});

test('CORE-346 / FIN-19: bounded GPU acquisition preserves slot holds, reconciles without replay, and controller-safe shutdown disables replacement first', async () => {
  // Existing slot hold is preserved
  const held = await acquireGpuBounded({
    sessionId: 'sess-new',
    existingLocks: [{ sessionId: 'sess-existing', active: true }],
    candidates: [{ region: 'us-east-2', az: 'us-east-2a' }],
    runLaunch: async () => { throw new Error('should not launch'); },
    reconcileByClientToken: async () => null,
  });
  assert.equal(held.ok, false);
  assert.equal(held.preservedExistingHold, true);

  // Ambiguous error reconciles via ClientToken without replaying launch
  let launchCalls = 0;
  const reconciled = await acquireGpuBounded({
    sessionId: 'sess-2',
    existingLocks: [],
    candidates: [{ region: 'us-east-2', az: 'us-east-2a' }, { region: 'us-west-2', az: 'us-west-2a' }],
    runLaunch: async () => {
      launchCalls += 1;
      const err = new Error('socket hang up');
      err.ambiguous = true;
      throw err;
    },
    reconcileByClientToken: async (token) => ({ instanceId: 'i-reconciled', token }),
  });
  assert.equal(reconciled.ok, true);
  assert.equal(reconciled.reconciledWithoutReplay, true);
  assert.equal(launchCalls, 1);

  // Controller-safe shutdown disables replacement desire BEFORE releasing resources
  const order = [];
  await assert.rejects(
    controllerSafeShutdown({
      disableReplacement: async () => order.push('disable'),
      readbackReplacementDisabled: async () => false,
      releaseResources: async () => order.push('release'),
      listRetainedLiabilities: async () => ({}),
    }),
    /replacement desire is not confirmed disabled/
  );
  assert.deepEqual(order, ['disable']);

  const orderOk = [];
  const shutdown = await controllerSafeShutdown({
    disableReplacement: async () => orderOk.push('disable'),
    readbackReplacementDisabled: async () => { orderOk.push('readback'); return true; },
    releaseResources: async () => { orderOk.push('release'); return ['i-1']; },
    listRetainedLiabilities: async () => ({ snapshots: ['snap-9'], volumes: [], leases: [] }),
  });
  assert.deepEqual(orderOk, ['disable', 'readback', 'release']);
  assert.equal(shutdown.replacementDisabledConfirmed, true);
  assert.deepEqual(shutdown.retainedLiabilities.snapshots, ['snap-9']);
});

test('e2b-run and daytona-run CLI parsers accept run-record, checkpoint, and preserve-on-export-failure flags', () => {
  const e2b = parseE2bArgs(['--owner', 'proj', '--run-record', 'rec.json', '--checkpoint', 'chk.json', '--preserve-on-export-failure', '--task-id', 'CORE-267', '--', 'echo', 'ok']);
  assert.equal(e2b.runRecord, 'rec.json');
  assert.equal(e2b.checkpoint, 'chk.json');
  assert.equal(e2b.preserveOnExportFailure, true);
  assert.equal(e2b.taskId, 'CORE-267');

  const daytona = parseDaytonaArgs(['--owner', 'proj', '--run-record', 'rec.json', '--checkpoint', 'chk.json', '--preserve-on-export-failure', '--', 'echo', 'ok']);
  assert.equal(daytona.runRecord, 'rec.json');
  assert.equal(daytona.checkpoint, 'chk.json');
  assert.equal(daytona.preserveOnExportFailure, true);
});
