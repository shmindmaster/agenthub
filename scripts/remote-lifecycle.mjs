// Portable remote lifecycle, capability routing, cost calculation, bounded recovery,
// foreground GUI isolation, and controller-safe GPU shutdown helpers.
// Synthetic/offline-testable; contains no private account IDs, secrets, or local paths.

export const NON_COMPUTE_CREDIT_PROVIDERS = new Set(['context7', 'linear']);
export const DEFAULT_CAPABILITY_MAX_AGE_SECONDS = 3600;

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{24,}/g,
  /ghp_[A-Za-z0-9]{24,}/g,
  /github_pat_[A-Za-z0-9_]{24,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[bpa]-[0-9A-Za-z-]{10,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export function validateCapabilitySnapshot(snapshot, nowIso = new Date().toISOString()) {
  if (!snapshot || !snapshot.refreshedAt) {
    return { ok: false, reason: 'missing_capability_timestamp' };
  }
  const refreshedMs = Date.parse(snapshot.refreshedAt);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(refreshedMs) || !Number.isFinite(nowMs)) {
    return { ok: false, reason: 'invalid_capability_timestamp' };
  }
  const maxAge = Number.isFinite(snapshot.maxAgeSeconds)
    ? snapshot.maxAgeSeconds
    : DEFAULT_CAPABILITY_MAX_AGE_SECONDS;
  const ageSeconds = (nowMs - refreshedMs) / 1000;
  if (ageSeconds > maxAge) {
    return { ok: false, reason: 'stale_capability_snapshot', ageSeconds, maxAgeSeconds: maxAge };
  }
  return { ok: true, ageSeconds };
}

export function matchCapabilities(target, requirements = {}, nowIso = new Date().toISOString()) {
  const reasons = [];
  if (!target || typeof target !== 'object') {
    return { ok: false, reasons: ['missing_target'] };
  }
  if (requirements.excludedProviders?.includes(target.provider)) {
    reasons.push(`excluded_provider:${target.provider}`);
  }
  if (requirements.os && target.os !== requirements.os) {
    reasons.push(`os_mismatch:${target.os ?? 'unknown'}!=${requirements.os}`);
  }
  if (requirements.arch && target.arch !== requirements.arch) {
    reasons.push(`arch_mismatch:${target.arch ?? 'unknown'}!=${requirements.arch}`);
  }
  if (requirements.gpu && !target.gpu) {
    reasons.push('gpu_required_on_cpu_only_target');
  }
  if (requirements.gui && !target.gui) {
    reasons.push('gui_required_on_headless_target');
  }
  if (requirements.globalPhysicalInput) {
    if (!target.globalPhysicalInput || !target.isolatedViewableSession) {
      reasons.push('isolated_viewable_session_required_for_physical_input');
    }
  }
  if (requirements.allowedAccounts?.length && !requirements.allowedAccounts.includes(target.account)) {
    reasons.push(`account_mismatch:${target.account ?? 'unknown'}`);
  }
  if (requirements.allowedRegions?.length && !requirements.allowedRegions.includes(target.region)) {
    reasons.push(`region_mismatch:${target.region ?? 'unknown'}`);
  }
  if (target.credit) {
    const creditProvider = String(target.credit.provider || '').toLowerCase();
    if (NON_COMPUTE_CREDIT_PROVIDERS.has(creditProvider) || target.credit.computeEligible === false) {
      reasons.push(`non_compute_credit:${target.credit.provider}`);
    }
    if (target.credit.expiresAt && Date.parse(target.credit.expiresAt) <= Date.parse(nowIso)) {
      reasons.push(`expired_credit:${target.credit.provider}`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

export function calculateCompleteCost(quote = {}) {
  const startupWarmupUsd = round2(quote.startupWarmupUsd || 0);
  const minReservationUsd = round2(quote.minReservationUsd || 0);
  const runtimeUsd = round2((quote.hourlyRateUsd || 0) * (quote.durationHours || 0));
  const retainedStorageUsd = round2(quote.retainedStorageUsd || 0);
  const transferUsd = round2(quote.transferUsd || 0);
  const retryOverheadUsd = round2(quote.retryOverheadUsd || 0);
  const grossTotalUsd = round2(
    startupWarmupUsd + minReservationUsd + runtimeUsd + retainedStorageUsd + transferUsd + retryOverheadUsd
  );
  const eligibleCreditAppliedUsd = round2(
    Math.min(grossTotalUsd, Math.max(0, quote.eligibleCreditUsd || 0))
  );
  const netCashUsd = round2(grossTotalUsd - eligibleCreditAppliedUsd);
  return {
    startupWarmupUsd,
    minReservationUsd,
    runtimeUsd,
    retainedStorageUsd,
    transferUsd,
    retryOverheadUsd,
    grossTotalUsd,
    eligibleCreditAppliedUsd,
    netCashUsd,
  };
}

export function selectExecutionRoute({
  task = {},
  localNativeRoutes = [],
  remoteTargets = [],
  nowIso = new Date().toISOString(),
}) {
  const rejected = [];
  const mustUseRemote = Boolean(
    task.requiresIsolation || task.requiresCapacityOverflow || task.globalPhysicalInput || task.requiresRemote
  );

  if (!mustUseRemote) {
    for (const route of localNativeRoutes) {
      const snap = validateCapabilitySnapshot(route.capabilitySnapshot, nowIso);
      if (!snap.ok) {
        rejected.push({ id: route.id, kind: 'local_native', reasons: [snap.reason] });
        continue;
      }
      const cap = matchCapabilities(route, task.requirements, nowIso);
      if (!cap.ok) {
        rejected.push({ id: route.id, kind: 'local_native', reasons: cap.reasons });
        continue;
      }
      if (!route.qualified) {
        rejected.push({ id: route.id, kind: 'local_native', reasons: ['unqualified_local_route'] });
        continue;
      }
      return {
        selected: route,
        kind: 'local_native',
        reason: 'qualified_local_native_first',
        cost: calculateCompleteCost(route.cost || {}),
        allowLocalFallback: true,
        rejected,
      };
    }
  }

  const eligible = [];
  for (const target of remoteTargets) {
    const snap = validateCapabilitySnapshot(target.capabilitySnapshot, nowIso);
    if (!snap.ok) {
      rejected.push({ id: target.id, kind: 'remote', reasons: [snap.reason] });
      continue;
    }
    const cap = matchCapabilities(target, task.requirements, nowIso);
    if (!cap.ok) {
      rejected.push({ id: target.id, kind: 'remote', reasons: cap.reasons });
      continue;
    }
    const cost = calculateCompleteCost(target.cost || {});
    eligible.push({ target, cost });
  }

  eligible.sort((a, b) => a.cost.netCashUsd - b.cost.netCashUsd || a.cost.grossTotalUsd - b.cost.grossTotalUsd);
  if (eligible.length === 0) {
    return {
      selected: null,
      kind: 'blocked',
      reason: 'no_eligible_target',
      allowLocalFallback: false,
      rejected,
    };
  }

  return {
    selected: eligible[0].target,
    kind: 'remote',
    reason: mustUseRemote ? 'remote_required_by_task' : 'no_qualified_local_native_route',
    cost: eligible[0].cost,
    allowLocalFallback: false,
    rejected,
  };
}

export function buildChildEnv(parentEnv = {}, scopedSecrets = {}, { allowParentKeys = [] } = {}) {
  const childEnv = {};
  for (const key of allowParentKeys) {
    if (Object.prototype.hasOwnProperty.call(parentEnv, key) && parentEnv[key] !== undefined) {
      childEnv[key] = parentEnv[key];
    }
  }
  for (const [key, value] of Object.entries(scopedSecrets)) {
    if (value !== undefined && value !== null) {
      childEnv[key] = String(value);
    }
  }
  return childEnv;
}

export function sanitizeText(text, secretValues = []) {
  let out = String(text ?? '');
  for (const val of secretValues) {
    if (val && String(val).length >= 4) {
      out = out.split(String(val)).join('***REDACTED***');
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '***REDACTED***');
  }
  return out;
}

export function assertNoSecretsInTemplate(templateText, secretValues = []) {
  const text = String(templateText ?? '');
  for (const val of secretValues) {
    if (val && text.includes(String(val))) {
      throw new Error('Template contains raw secret value');
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(text)) {
      throw new Error('Template contains credential-shaped token');
    }
  }
  return true;
}

export function createRunRecord({
  runId,
  taskId = null,
  parentOwner,
  policyRevision = 'unspecified',
  account = 'synthetic-account',
  provider,
  sourceRevision,
  templateRevision = 'default',
  resourceIds = {},
  timeoutSeconds,
  startedAt = new Date().toISOString(),
  fundingReservation = null,
  persistenceMode = 'ephemeral',
}) {
  const deadlineMs = Date.parse(startedAt) + Number(timeoutSeconds || 0) * 1000;
  return {
    runId,
    taskId,
    parentOwner,
    policyRevision,
    account,
    provider,
    sourceRevision,
    templateRevision,
    resourceIds: {
      sandboxId: resourceIds.sandboxId ?? null,
      hostId: resourceIds.hostId ?? null,
      reservationId: resourceIds.reservationId ?? null,
      volumeIds: [...(resourceIds.volumeIds || [])],
      snapshotIds: [...(resourceIds.snapshotIds || [])],
    },
    utcDeadline: Number.isFinite(deadlineMs) ? new Date(deadlineMs).toISOString() : null,
    timeoutSeconds,
    fundingReservation,
    persistenceMode,
    artifactManifest: [],
    completedSideEffects: [],
    exportState: {
      status: 'pending',
      checkpointPath: null,
      error: null,
    },
    cleanup: {
      requested: false,
      requestedAt: null,
      providerConfirmed: false,
      confirmedAt: null,
      state: 'active',
      guestStopped: false,
      reservationReleased: false,
      hostReleased: false,
    },
    retainedLiabilities: {
      snapshots: [],
      volumes: [],
      reservations: [],
      hosts: [],
    },
    autostartRegistered: false,
  };
}

export function hasCompletedSideEffect(runRecord, idempotencyKey) {
  return Boolean(runRecord?.completedSideEffects?.some((entry) => entry.idempotencyKey === idempotencyKey));
}

export function recordCompletedSideEffect(runRecord, idempotencyKey, summary = {}) {
  if (!hasCompletedSideEffect(runRecord, idempotencyKey)) {
    runRecord.completedSideEffects.push({
      idempotencyKey,
      recordedAt: new Date().toISOString(),
      summary,
    });
  }
  return runRecord;
}

export function handleExportOutcome(
  runRecord,
  { ok, artifacts = [], error = null, checkpointPath = null, preserveOnFailure = true }
) {
  if (ok) {
    runRecord.exportState = {
      status: 'completed',
      checkpointPath: checkpointPath || null,
      error: null,
    };
    runRecord.artifactManifest = artifacts.map((a) => ({
      remotePath: a.remotePath,
      localPath: a.localPath,
      sha256: a.sha256,
      sizeBytes: a.sizeBytes,
      verified: Boolean(a.verified),
    }));
    return { ok: true, preserved: false, exitCode: 0 };
  }

  runRecord.exportState = {
    status: preserveOnFailure ? 'failed_preserved' : 'failed',
    checkpointPath: checkpointPath || null,
    error: error ? sanitizeText(error) : 'export_failed',
  };
  if (preserveOnFailure) {
    runRecord.persistenceMode = 'bounded_recovery';
  }
  return { ok: false, preserved: Boolean(preserveOnFailure), exitCode: 1 };
}

export function reconcileCleanup(runRecord, status = {}) {
  const requested = Boolean(status.requested);
  const guestStopped = Boolean(status.guestStopped);
  const reservationReleased = Boolean(status.reservationReleased);
  const hostReleased = Boolean(status.hostReleased);
  const providerConfirmed = Boolean(status.providerConfirmed);
  runRecord.cleanup = {
    requested,
    requestedAt: status.requestedAt ?? (requested ? new Date().toISOString() : null),
    providerConfirmed,
    confirmedAt: providerConfirmed ? (status.confirmedAt ?? new Date().toISOString()) : null,
    state: status.state ?? (providerConfirmed ? 'deleted' : requested ? 'delete_requested' : 'active'),
    guestStopped,
    reservationReleased,
    hostReleased,
  };
  runRecord.retainedLiabilities = {
    snapshots: [...(status.retainedSnapshots || [])],
    volumes: [...(status.retainedVolumes || [])],
    reservations: [...(status.retainedReservations || [])],
    hosts: [...(status.retainedHosts || [])],
  };
  return runRecord;
}

export function allocateForegroundGuiSession({
  workerId,
  task = {},
  activeSessions = [],
  availableTargets = [],
}) {
  if (!task.globalPhysicalInput) {
    return {
      ok: false,
      status: 'BLOCKED',
      allowLocalFallback: false,
      reason: 'physical_input_not_required',
    };
  }
  const usedTargets = new Set(activeSessions.map((s) => s.targetId));
  const usedDisplays = new Set(activeSessions.map((s) => s.displayId));
  const candidate = availableTargets.find(
    (t) =>
      t.isolatedViewableSession === true &&
      t.globalPhysicalInput === true &&
      t.state === 'active' &&
      t.validLicense !== false &&
      !usedTargets.has(t.id) &&
      !usedDisplays.has(t.displayId)
  );
  if (!candidate) {
    return {
      ok: false,
      status: 'BLOCKED',
      allowLocalFallback: false,
      reason: 'no_isolated_viewable_session_available',
    };
  }
  const session = {
    workerId,
    targetId: candidate.id,
    displayId: candidate.displayId,
    backend: candidate.backend || 'isolated-remote-gui',
    optionalCandidate: Boolean(candidate.optionalCandidate),
    inputBoundary: 'isolated_remote_viewable',
    touchesLocalDesktop: false,
    allowLocalFallback: false,
  };
  return { ok: true, status: 'ALLOCATED', session };
}

export function handleGuiWorkerEvent({ event }) {
  const blockingEvents = new Set(['worker_lost', 'session_expired', 'cancelled', 'missing_license']);
  if (blockingEvents.has(event)) {
    return {
      status: 'BLOCKED',
      allowLocalFallback: false,
      touchesLocalDesktop: false,
      reason: event,
    };
  }
  return { status: 'ACTIVE', allowLocalFallback: false, touchesLocalDesktop: false };
}

export async function acquireGpuBounded({
  sessionId,
  existingLocks = [],
  candidates = [],
  maxAttempts = 3,
  runLaunch,
  reconcileByClientToken,
}) {
  const activeHold = existingLocks.find((l) => l.active && l.sessionId !== sessionId);
  if (activeHold) {
    return {
      ok: false,
      preservedExistingHold: true,
      holdSessionId: activeHold.sessionId,
      reason: 'existing_slot_hold_preserved',
    };
  }

  let attempts = 0;
  let leaseRetained = false;
  for (const candidate of candidates) {
    if (attempts >= maxAttempts) break;
    attempts += 1;
    const clientToken = `${sessionId}-${candidate.az}`;
    try {
      const launched = await runLaunch(candidate, clientToken);
      return { ok: true, instanceId: launched.instanceId, candidate, clientToken, attempts, leaseRetained: false };
    } catch (err) {
      if (err?.ambiguous) {
        const existing = await reconcileByClientToken(clientToken, candidate);
        if (existing?.instanceId) {
          return {
            ok: true,
            instanceId: existing.instanceId,
            candidate,
            clientToken,
            attempts,
            reconciledWithoutReplay: true,
            leaseRetained: false,
          };
        }
        leaseRetained = true;
        return {
          ok: false,
          ambiguous: true,
          leaseRetained: true,
          clientToken,
          attempts,
          reason: 'ambiguous_outcome_lease_retained',
        };
      }
      if (!err?.capacityError) {
        throw err;
      }
    }
  }
  return { ok: false, leaseRetained, attempts, reason: 'capacity_exhausted' };
}

export async function controllerSafeShutdown({
  disableReplacement,
  readbackReplacementDisabled,
  releaseResources,
  listRetainedLiabilities,
}) {
  await disableReplacement();
  const disabled = await readbackReplacementDisabled();
  if (disabled !== true) {
    throw new Error('Refusing resource release: replacement desire is not confirmed disabled');
  }
  const released = await releaseResources();
  const retainedLiabilities = await listRetainedLiabilities();
  return {
    replacementDisabledConfirmed: true,
    released,
    retainedLiabilities,
  };
}
