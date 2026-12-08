import fs from 'node:fs';
import {
  getRuntimeStatePath,
  getSeatIdentity,
  writeJsonAtomicSync,
} from './config.mjs';

export const SNAPSHOT_GUARD_TTL_MS = 5 * 60 * 1000;
export const LATCH_FALLBACK_TTL_MS = 15 * 60 * 1000;
const MAX_ACCOUNT_SNAPSHOTS = 20;

export function createDefaultRuntimeState() {
  return {
    version: 1,
    auth_fingerprint: null,
    auth_identity_digest: null,
    last_quota_hit: null,
    quota_snapshot: null,
    account_snapshots: {},
    updated_at: null,
  };
}

function normalizeAccountSnapshots(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const entries = Object.entries(raw)
    .filter(([k, v]) => typeof k === 'string' && k && v && typeof v === 'object' && !Array.isArray(v))
    .sort((a, b) => Number(b[1]?.fetched_at_ms || 0) - Number(a[1]?.fetched_at_ms || 0))
    .slice(0, MAX_ACCOUNT_SNAPSHOTS);
  return Object.fromEntries(entries);
}

/** Reads persistent runtime-state.json safely, returning clean defaults if missing/corrupt/isolated. */
export function readRuntimeState(env = process.env) {
  const statePath = getRuntimeStatePath(env);
  if (!statePath || !fs.existsSync(statePath)) {
    return createDefaultRuntimeState();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return createDefaultRuntimeState();
    }
    return {
      version: 1,
      auth_fingerprint: typeof parsed.auth_fingerprint === 'string' ? parsed.auth_fingerprint : null,
      auth_identity_digest:
        typeof parsed.auth_identity_digest === 'string' ? parsed.auth_identity_digest : null,
      last_quota_hit:
        parsed.last_quota_hit && typeof parsed.last_quota_hit === 'object'
          ? parsed.last_quota_hit
          : null,
      quota_snapshot:
        parsed.quota_snapshot && typeof parsed.quota_snapshot === 'object'
          ? parsed.quota_snapshot
          : null,
      account_snapshots: normalizeAccountSnapshots(parsed.account_snapshots),
      updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : null,
    };
  } catch {
    return createDefaultRuntimeState();
  }
}

/** Persists runtime state atomically when a writable state path is available. */
export function writeRuntimeState(state, env = process.env) {
  const statePath = getRuntimeStatePath(env);
  const next = {
    version: 1,
    auth_fingerprint: state?.auth_fingerprint ?? null,
    auth_identity_digest: state?.auth_identity_digest ?? null,
    last_quota_hit: state?.last_quota_hit ?? null,
    quota_snapshot: state?.quota_snapshot ?? null,
    account_snapshots: normalizeAccountSnapshots(state?.account_snapshots),
    updated_at: new Date().toISOString(),
  };
  if (statePath) {
    writeJsonAtomicSync(statePath, next, { dirMode: 0o700, fileMode: 0o600 });
  }
  return next;
}

/** Performs a read-modify-write update on runtime-state.json. */
export function updateRuntimeState(updaterFn, env = process.env) {
  const current = readRuntimeState(env);
  const updated = updaterFn(current) || current;
  return writeRuntimeState(updated, env);
}

/** Stores a quota snapshot for the active seat and caches it under its private identity_digest. */
export function recordAccountSnapshot(snapshot, env = process.env) {
  if (!snapshot || typeof snapshot !== 'object') return readRuntimeState(env);
  return updateRuntimeState((prev) => {
    const snapshots = { ...(prev.account_snapshots || {}) };
    if (snapshot.identity_digest) {
      snapshots[snapshot.identity_digest] = snapshot;
    }
    return {
      ...prev,
      auth_fingerprint: snapshot.auth_fingerprint ?? prev.auth_fingerprint,
      auth_identity_digest: snapshot.identity_digest ?? prev.auth_identity_digest,
      quota_snapshot: snapshot,
      account_snapshots: snapshots,
    };
  }, env);
}

/**
 * Checks current `auth.json` identity + fingerprint against persisted state.
 * Routine JWT refreshes on the SAME account preserve `last_quota_hit` and `quota_snapshot`;
 * actual account switches clear `last_quota_hit` and restore any per-account cached snapshot.
 */
export function syncAuthFingerprint(env = process.env) {
  const seat = getSeatIdentity(env);
  const authFingerprint = seat.auth_fingerprint;
  const identityDigest = seat.identity_digest;
  const current = readRuntimeState(env);
  const hasWritableState = getRuntimeStatePath(env) !== null;

  const tryWrite = (nextState) => {
    if (!hasWritableState) return nextState;
    try {
      return writeRuntimeState(nextState, env);
    } catch {
      // Fail-open when state directory is read-only / unwritable.
      return nextState;
    }
  };

  if (current.auth_fingerprint === null && current.auth_identity_digest === null) {
    const saved = tryWrite({
      ...current,
      auth_fingerprint: authFingerprint,
      auth_identity_digest: identityDigest,
    });
    return {
      state: saved,
      authFingerprint,
      identityDigest,
      switched: false,
      hadQuotaLatch: false,
    };
  }

  const sameKnownIdentity =
    Boolean(current.auth_identity_digest) &&
    Boolean(identityDigest) &&
    current.auth_identity_digest === identityDigest;

  if (sameKnownIdentity) {
    if (current.auth_fingerprint !== authFingerprint) {
      const updatedSnap = current.quota_snapshot
        ? { ...current.quota_snapshot, auth_fingerprint: authFingerprint }
        : null;
      const updatedHit = current.last_quota_hit
        ? { ...current.last_quota_hit, auth_fingerprint: authFingerprint }
        : null;
      const saved = tryWrite({
        ...current,
        auth_fingerprint: authFingerprint,
        last_quota_hit: updatedHit,
        quota_snapshot: updatedSnap,
      });
      return {
        state: saved,
        authFingerprint,
        identityDigest,
        switched: false,
        hadQuotaLatch: Boolean(saved.last_quota_hit),
      };
    }
    return {
      state: current,
      authFingerprint,
      identityDigest,
      switched: false,
      hadQuotaLatch: Boolean(current.last_quota_hit),
    };
  }

  const identitySwitched =
    (Boolean(current.auth_identity_digest) && current.auth_identity_digest !== identityDigest) ||
    (!current.auth_identity_digest && current.auth_fingerprint !== authFingerprint);

  if (identitySwitched) {
    const hadQuotaLatch = Boolean(current.last_quota_hit);
    const cachedForNew =
      identityDigest && current.account_snapshots?.[identityDigest]
        ? { ...current.account_snapshots[identityDigest], auth_fingerprint: authFingerprint }
        : null;
    const cleared = tryWrite({
      ...current,
      auth_fingerprint: authFingerprint,
      auth_identity_digest: identityDigest,
      last_quota_hit: null,
      quota_snapshot: cachedForNew,
    });
    return {
      state: cleared,
      authFingerprint,
      identityDigest,
      switched: true,
      hadQuotaLatch,
    };
  }

  if (current.auth_identity_digest !== identityDigest && identityDigest) {
    const saved = tryWrite({
      ...current,
      auth_identity_digest: identityDigest,
    });
    return {
      state: saved,
      authFingerprint,
      identityDigest,
      switched: false,
      hadQuotaLatch: Boolean(saved.last_quota_hit),
    };
  }

  return {
    state: current,
    authFingerprint,
    identityDigest,
    switched: false,
    hadQuotaLatch: Boolean(current.last_quota_hit),
  };
}

/** Returns true if a persisted `last_quota_hit` latch still applies to `authFingerprint`. */
export function isQuotaLatchActive(state, authFingerprint, nowMs = Date.now()) {
  const hit = state?.last_quota_hit;
  if (!hit || typeof hit !== 'object') return false;
  if (hit.auth_fingerprint && authFingerprint && hit.auth_fingerprint !== authFingerprint) {
    return false;
  }
  const resetsAtMs = Number(hit.resets_at_ms);
  if (Number.isFinite(resetsAtMs) && resetsAtMs > 0) {
    return nowMs < resetsAtMs;
  }
  const hitAtMs = Date.parse(hit.at || '');
  if (Number.isFinite(hitAtMs)) {
    return nowMs - hitAtMs < LATCH_FALLBACK_TTL_MS;
  }
  return false;
}

/**
 * Pure 0ms Pre-flight Quota Guard evaluation using local latch + fresh cached snapshot.
 * Honors `credits.unlimited` and `credits.has_credits` to avoid false-positive blocks.
 */
export function evaluateQuotaGuard({
  config,
  runtimeState,
  authFingerprint,
  nowMs = Date.now(),
}) {
  const policy = config?.quota_policy || {};
  const autoGuard = policy.auto_guard !== false;
  const minFiveHour = Number.isFinite(Number(policy.min_five_hour_remaining_pct))
    ? Number(policy.min_five_hour_remaining_pct)
    : 10;
  const minWeekly = Number.isFinite(Number(policy.min_weekly_remaining_pct))
    ? Number(policy.min_weekly_remaining_pct)
    : 5;
  const warnPct = Number.isFinite(Number(policy.warn_threshold_pct))
    ? Number(policy.warn_threshold_pct)
    : 20;

  if (isQuotaLatchActive(runtimeState, authFingerprint, nowMs)) {
    const hit = runtimeState.last_quota_hit;
    if (autoGuard) {
      return {
        blocked: true,
        quotaState: 'limited',
        reason: 'active_quota_latch',
        warning:
          'Codex CLI recently hit a quota/rate limit on this account. Switch Codex account (or wait for reset) or continue solo in Antigravity.',
        details: {
          source: 'last_quota_hit',
          resets_at_ms: hit.resets_at_ms ?? null,
          hit_at: hit.at ?? null,
        },
      };
    }
    return {
      blocked: false,
      quotaState: 'limited',
      reason: 'active_quota_latch_unguarded',
      warning: null,
      details: { source: 'last_quota_hit', resets_at_ms: hit.resets_at_ms ?? null },
    };
  }

  const snap = runtimeState?.quota_snapshot;
  const snapFresh =
    snap &&
    typeof snap === 'object' &&
    (!snap.auth_fingerprint || snap.auth_fingerprint === authFingerprint) &&
    Number.isFinite(Number(snap.fetched_at_ms)) &&
    nowMs - Number(snap.fetched_at_ms) <= SNAPSHOT_GUARD_TTL_MS;

  if (!snapFresh) {
    return {
      blocked: false,
      quotaState: 'ok',
      reason: null,
      warning: null,
      details: { source: 'no_fresh_snapshot' },
    };
  }

  const fiveHourRem = snap.five_hour?.remaining_percent;
  const weeklyRem = snap.weekly?.remaining_percent;
  const hasExtraCredits =
    snap.credits?.unlimited === true || snap.credits?.has_credits === true;
  const hardStopped =
    snap.ordinary_usage_allowed === false || snap.spend_control_reached === true;

  const belowFiveHour =
    typeof fiveHourRem === 'number' && Number.isFinite(fiveHourRem) && fiveHourRem < minFiveHour;
  const belowWeekly =
    typeof weeklyRem === 'number' && Number.isFinite(weeklyRem) && weeklyRem < minWeekly;
  const belowWarn =
    (typeof fiveHourRem === 'number' && fiveHourRem <= warnPct) ||
    (typeof weeklyRem === 'number' && weeklyRem <= warnPct);

  const shouldBlock =
    autoGuard && (hardStopped || (!hasExtraCredits && (belowFiveHour || belowWeekly)));

  if (shouldBlock) {
    const reasons = [];
    if (snap.ordinary_usage_allowed === false) reasons.push('ordinary_usage_allowed=false');
    if (snap.spend_control_reached === true) reasons.push('spend_control_reached=true');
    if (!hasExtraCredits && belowFiveHour) {
      reasons.push(`five_hour=${fiveHourRem}% (< ${minFiveHour}%)`);
    }
    if (!hasExtraCredits && belowWeekly) {
      reasons.push(`weekly=${weeklyRem}% (< ${minWeekly}%)`);
    }
    return {
      blocked: true,
      quotaState: 'limited',
      reason: reasons.join(', ') || 'quota_below_threshold',
      warning: `Pre-flight Quota Guard blocked Codex (${reasons.join(', ')}). Continue solo in Antigravity, pass bypass_quota_guard=true, or switch Codex account.`,
      details: {
        source: 'cached_snapshot',
        five_hour_remaining_pct: fiveHourRem ?? null,
        weekly_remaining_pct: weeklyRem ?? null,
        five_hour_resets_at_ms: snap.five_hour?.resets_at_ms ?? null,
        weekly_resets_at_ms: snap.weekly?.resets_at_ms ?? null,
        has_extra_credits: hasExtraCredits,
      },
    };
  }

  return {
    blocked: false,
    quotaState: belowWarn && !hasExtraCredits ? 'warn' : 'ok',
    reason: null,
    warning: null,
    details: {
      source: 'cached_snapshot',
      five_hour_remaining_pct: fiveHourRem ?? null,
      weekly_remaining_pct: weeklyRem ?? null,
      has_extra_credits: hasExtraCredits,
    },
  };
}
