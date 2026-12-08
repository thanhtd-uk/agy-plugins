import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getSeatIdentity, isTestMode, isVaultSwitchActive, resolveCodexBinary } from './config.mjs';
import { killProcessTree } from './codex-runner.mjs';
import { recordAccountSnapshot, syncAuthFingerprint } from './runtime-state.mjs';

export const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;

let cachedEntry = null;
const inFlightByKey = new Map();
const activeChildRuns = new Set();
const latestSeqByKey = new Map();
let requestSeq = 0;

function toMsTimestamp(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
}

function clampPercent(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  return Math.round(Math.min(Math.max(num, 0), 100) * 10) / 10;
}

function normalizeWindow(win) {
  if (!win || typeof win !== 'object') return null;
  const used = Number(win.usedPercent);
  const remaining = Number.isFinite(used) ? clampPercent(100 - used) : null;
  const durationMins = Number(win.windowDurationMins);
  return {
    used_percent: Number.isFinite(used) ? clampPercent(used) : null,
    remaining_percent: remaining,
    window_duration_mins: Number.isFinite(durationMins) ? durationMins : null,
    resets_at_ms: toMsTimestamp(win.resetsAt),
  };
}

/**
 * Normalizes `account/rateLimits/read` output into a safe snapshot,
 * converting Unix-second timestamps to ms and stripping identifying fields (`accountId`, credit `id`).
 */
export function normalizeUsageSnapshot(
  raw,
  { authFingerprint = null, identityDigest = null, nowMs = Date.now() } = {}
) {
  const payload = raw && typeof raw === 'object' && raw.result ? raw.result : raw;
  const bucket =
    payload?.rateLimitsByLimitId?.codex ??
    payload?.rateLimits ??
    null;

  const windows = [bucket?.primary, bucket?.secondary].filter(
    (w) => w && typeof w === 'object'
  );
  let fiveHourWin = null;
  let weeklyWin = null;
  for (const w of windows) {
    const mins = Number(w.windowDurationMins);
    if (Number.isFinite(mins) && mins >= 1440) {
      if (!weeklyWin) weeklyWin = normalizeWindow(w);
    } else if (Number.isFinite(mins) && mins > 0) {
      if (!fiveHourWin) fiveHourWin = normalizeWindow(w);
    }
  }
  if (!fiveHourWin && bucket?.primary) fiveHourWin = normalizeWindow(bucket.primary);
  if (!weeklyWin && bucket?.secondary) weeklyWin = normalizeWindow(bucket.secondary);

  const rawResetCredits = Array.isArray(payload?.rateLimitResetCredits?.credits)
    ? payload.rateLimitResetCredits.credits
    : [];
  const availableCredits = rawResetCredits
    .filter((c) => c && typeof c === 'object' && c.status === 'available')
    .map((c) => ({
      title: typeof c.title === 'string' ? c.title : 'Rate limit reset credit',
      description: typeof c.description === 'string' ? c.description : '',
      status: 'available',
      expires_at_ms: toMsTimestamp(c.expiresAt),
    }))
    .sort((a, b) => (a.expires_at_ms ?? Infinity) - (b.expires_at_ms ?? Infinity));

  const availableCount = Number.isFinite(Number(payload?.rateLimitResetCredits?.availableCount))
    ? Number(payload.rateLimitResetCredits.availableCount)
    : availableCredits.length;

  return {
    fetched_at_ms: nowMs,
    auth_fingerprint: authFingerprint,
    ...(identityDigest ? { identity_digest: identityDigest } : {}),
    plan_type: typeof bucket?.planType === 'string' ? bucket.planType : null,
    ordinary_usage_allowed:
      typeof payload?.ordinaryUsageAllowed === 'boolean' ? payload.ordinaryUsageAllowed : true,
    spend_control_reached: Boolean(bucket?.spendControlReached),
    rate_limit_reached_type:
      typeof bucket?.rateLimitReachedType === 'string' ? bucket.rateLimitReachedType : null,
    credits: {
      has_credits: Boolean(bucket?.credits?.hasCredits),
      unlimited: Boolean(bucket?.credits?.unlimited),
      balance: bucket?.credits?.balance ?? null,
    },
    five_hour: fiveHourWin,
    weekly: weeklyWin,
    reset_credits: {
      available_count: availableCount,
      available: availableCredits,
    },
  };
}

/** Clears the in-RAM usage snapshot cache. */
export function invalidateUsageCache() {
  cachedEntry = null;
}

/** Kills any in-flight `codex app-server` usage probes immediately (called during shutdown/switch). */
export async function cancelActiveUsageProbes() {
  const runs = Array.from(activeChildRuns);
  const results = await Promise.allSettled(runs.map((cancelFn) => cancelFn()));
  const failed = results.filter(
    (r) => r.status === 'rejected' || (r.status === 'fulfilled' && r.value?.ok === false)
  );
  return { ok: failed.length === 0, failedCount: failed.length };
}

function queryAppServerRateLimits({ env, timeoutMs }) {
  const binInfo = resolveCodexBinary(env);
  const isPosix = process.platform !== 'win32';
  const spawnedAtMs = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawn(binInfo.binPath, [...binInfo.prefixArgs, 'app-server', '--listen', 'stdio://'], {
      shell: false,
      detached: isPosix,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    });

    let settled = false;
    let buf = '';
    let stderrTail = '';
    let timer = null;
    let cleanupPromise = null;

    const cleanupChild = () => {
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        if (!child.pid) return { ok: true };
        try {
          return await killProcessTree(child.pid, {
            env,
            timeoutMs: isTestMode(env) ? 300 : 2500,
            spawnedAtMs,
          });
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      })();
      return cleanupPromise;
    };

    const activeCancel = async () => {
      if (!settled) {
        settled = true;
        if (timer) clearTimeout(timer);
        try {
          const res = await cleanupChild();
          reject(new Error('Usage probe cancelled due to server shutdown or account switch.'));
          return res;
        } finally {
          activeChildRuns.delete(activeCancel);
        }
      }
      return cleanupChild();
    };
    activeChildRuns.add(activeCancel);

    const finishOk = async (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      try {
        await cleanupChild();
      } finally {
        activeChildRuns.delete(activeCancel);
      }
      resolve(result);
    };

    const finishErr = async (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        await cleanupChild();
      } finally {
        activeChildRuns.delete(activeCancel);
      }
      reject(err instanceof Error ? err.message : String(err));
    };

    timer = setTimeout(() => {
      void finishErr(new Error(`codex app-server rateLimits/read timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();

    child.stdin.on('error', () => {
      // ignore EPIPE
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('{')) continue;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            void finishErr(new Error(msg.error.message || 'app-server initialize failed'));
            return;
          }
          try {
            child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n', 'utf8');
            child.stdin.write(
              JSON.stringify({
                id: 2,
                method: 'account/rateLimits/read',
                params: { excludeResetCreditDetails: false },
              }) + '\n',
              'utf8'
            );
          } catch (writeErr) {
            void finishErr(writeErr);
          }
        } else if (msg.id === 2) {
          if (msg.error) {
            void finishErr(new Error(msg.error.message || 'account/rateLimits/read failed'));
            return;
          }
          void finishOk(msg.result);
          return;
        }
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-1024);
    });

    child.on('error', (err) => {
      void finishErr(err);
    });

    child.on('exit', (code) => {
      if (!settled) {
        const detail = stderrTail.trim();
        void finishErr(
          new Error(
            `codex app-server exited unexpectedly (code=${code})${detail ? `: ${detail}` : ''}`
          )
        );
      }
    });

    try {
      child.stdin.write(
        JSON.stringify({
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'codex-bridge', version: '0.3.0' },
            capabilities: { experimentalApi: true },
          },
        }) + '\n',
        'utf8'
      );
    } catch (err) {
      void finishErr(err);
    }
  });
}

/**
 * Reads live Codex quota usage (5h/weekly + read-only reset credits) via `codex app-server`
 * or `CODEX_BRIDGE_USAGE_MOCK_FILE`, caching in RAM (5 min TTL) and persisting the sanitized
 * snapshot into `runtime-state.json`.
 */
export async function readCodexUsage({
  env = process.env,
  forceRefresh = false,
  timeoutMs = 8000,
  persistSnapshot = true,
} = {}) {
  if (isVaultSwitchActive()) {
    throw new Error('Codex account switch is in progress; usage probe deferred.');
  }
  const preSeat = persistSnapshot ? null : getSeatIdentity(env);
  const authSync = persistSnapshot ? syncAuthFingerprint(env) : null;
  const authFingerprint = persistSnapshot ? authSync.authFingerprint : preSeat.auth_fingerprint;
  const preIdentityDigest = persistSnapshot ? authSync.identityDigest : preSeat.identity_digest;
  const nowMs = Date.now();
  const mockFile = env?.CODEX_BRIDGE_USAGE_MOCK_FILE?.trim();
  const cacheKey = `${preIdentityDigest || authFingerprint}|${mockFile || ''}`;

  if (
    !forceRefresh &&
    cachedEntry &&
    cachedEntry.cacheKey === cacheKey &&
    nowMs - cachedEntry.snapshot.fetched_at_ms < USAGE_CACHE_TTL_MS
  ) {
    return cachedEntry.snapshot;
  }

  if (cachedEntry && cachedEntry.cacheKey !== cacheKey) {
    cachedEntry = null;
  }

  if (!forceRefresh && inFlightByKey.has(cacheKey)) {
    return inFlightByKey.get(cacheKey);
  }

  const mySeq = ++requestSeq;
  latestSeqByKey.set(cacheKey, mySeq);

  const runPromise = (async () => {
    let raw;
    if (mockFile) {
      const resolvedMock = path.resolve(mockFile);
      raw = JSON.parse(fs.readFileSync(resolvedMock, 'utf8'));
    } else {
      raw = await queryAppServerRateLimits({ env, timeoutMs });
    }

    if (isVaultSwitchActive()) {
      throw new Error('Codex account switch started during usage probe; discarded stale result.');
    }

    const postSeat = getSeatIdentity(env);
    if (!mockFile) {
      const identityChanged = preIdentityDigest
        ? !postSeat.exists || postSeat.identity_digest !== preIdentityDigest
        : postSeat.exists && Boolean(postSeat.identity_digest);
      const nonJwtChanged =
        (!preIdentityDigest || preIdentityDigest.startsWith('raw:')) &&
        authFingerprint !== postSeat.auth_fingerprint;
      if (identityChanged || nonJwtChanged) {
        throw new Error('Codex account changed during usage probe; discarded stale result.');
      }
    }

    const snapshot = normalizeUsageSnapshot(raw, {
      authFingerprint: postSeat.auth_fingerprint,
      identityDigest: postSeat.identity_digest || preIdentityDigest || null,
      nowMs: Date.now(),
    });
    const isLatestForKey = (latestSeqByKey.get(cacheKey) ?? mySeq) === mySeq;
    if (isLatestForKey && (mySeq >= requestSeq || !cachedEntry)) {
      cachedEntry = { cacheKey, snapshot };
    }
    if (persistSnapshot && isLatestForKey) {
      try {
        recordAccountSnapshot(snapshot, env);
      } catch {
        // fail-open if state path is read-only or isolated
      }
    }
    return snapshot;
  })().finally(() => {
    if (inFlightByKey.get(cacheKey) === runPromise) {
      inFlightByKey.delete(cacheKey);
    }
  });

  inFlightByKey.set(cacheKey, runPromise);
  return runPromise;
}
