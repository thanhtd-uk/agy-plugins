import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertNotSymlink,
  assertSafeAuthContainer,
  getAuthVaultPath,
  getSeatAuthPath,
  getSeatMarkerPath,
  inspectAuthBuffer,
  inspectAuthFile,
  isUpdateApplyActive,
  resolvePowershellBinary,
  setVaultSwitchActive,
  writeFileAtomicPrivateSync,
} from './config.mjs';
import { cancelActiveUsageProbes, invalidateUsageCache } from './codex-usage.mjs';
import { readRuntimeState, writeRuntimeState } from './runtime-state.mjs';

export const SLOT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VAULT_FILE_RE = /^auth\.([a-z0-9][a-z0-9_-]{0,31})\.json$/;
const LOCK_STALE_MS = 60_000;
const SAFE_EXEMPT_SUBCOMMANDS = new Set(['app-server', 'exec-server', 'daemon']);
const KNOWN_BLOCKER_SUBCOMMANDS = new Set(['exec', 'review', 'login', 'tui']);
const GLOBAL_VALUE_FLAGS = new Set([
  '-c',
  '--config',
  '--enable',
  '--disable',
  '--startup-client-info',
  '--cloud-skills-snapshot',
  '--code-mode-host',
  '--ws-auth',
  '--ws-token-file',
  '--ws-token-sha256',
  '--ws-shared-secret-file',
  '--ws-issuer',
  '--ws-audience',
  '--ws-max-clock-skew-seconds',
]);

function sortSlotNames(names) {
  return [...names].sort((a, b) => {
    const ma = /^acc(\d+)$/.exec(a);
    const mb = /^acc(\d+)$/.exec(b);
    if (ma && mb) return Number(ma[1]) - Number(mb[1]);
    if (ma) return -1;
    if (mb) return 1;
    return a.localeCompare(b);
  });
}

function tokenizeArgv(commandLine) {
  const tokens = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"' && commandLine[i - 1] !== '\\') {
        inDouble = false;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

/**
 * Classifies a `codex` process command line strictly using a fixed reason enum.
 * Tokens after `--` or unrecognized positional args always fail closed as `interactive`.
 */
export function classifyCodexArgv(commandLine) {
  if (typeof commandLine !== 'string' || !commandLine.trim()) {
    return { kind: 'unknown_command_line', safeExempt: false };
  }
  const tokens = tokenizeArgv(commandLine.trim());
  if (tokens.length === 0) {
    return { kind: 'unknown_command_line', safeExempt: false };
  }

  let idx = 1;
  const exeBase = path.basename(tokens[0]).toLowerCase();
  if ((exeBase === 'node' || exeBase === 'node.exe') && tokens[1] && /\.(?:mjs|js)$/i.test(tokens[1])) {
    idx = 2;
  }

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === '--') {
      return { kind: 'interactive', safeExempt: false };
    }
    if (GLOBAL_VALUE_FLAGS.has(tok)) {
      idx += 2;
      continue;
    }
    if (tok.startsWith('-')) {
      idx += 1;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) {
    return { kind: 'tui', safeExempt: false };
  }
  const sub = tokens[idx].toLowerCase();
  if (SAFE_EXEMPT_SUBCOMMANDS.has(sub)) {
    return { kind: sub, safeExempt: true };
  }
  return {
    kind: KNOWN_BLOCKER_SUBCOMMANDS.has(sub) ? sub : 'interactive',
    safeExempt: false,
  };
}

function execFileAsync(bin, args, timeoutMs = 4000, execFileFn = execFile) {
  return new Promise((resolve, reject) => {
    execFileFn(
      bin,
      args,
      { windowsHide: true, timeout: timeoutMs, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || stdout || err.message || 'process scan failed').trim()));
          return;
        }
        resolve(stdout || '');
      }
    );
  });
}

/**
 * Fail-closed blocker scan across JobManager + OS processes.
 * Unknown/missing command lines or scan failures always block switching.
 */
export async function scanCodexBlockers({
  env = process.env,
  jobManager = null,
  execFileFn = execFile,
  platform = process.platform,
  powershellBin,
} = {}) {
  const blockers = [];

  if (jobManager && typeof jobManager.listJobs === 'function') {
    for (const job of jobManager.listJobs()) {
      if (job.status === 'running' || job.status === 'cancel_failed') {
        blockers.push({ pid: null, kind: `bridge_job_${job.status}` });
      }
    }
  }

  let scanError = null;
  if (platform === 'win32') {
    const psBin = powershellBin !== undefined ? powershellBin : resolvePowershellBinary(env);
    if (!psBin) {
      scanError = 'System32 powershell.exe not found; cannot verify active Codex processes.';
    } else {
      try {
        const script =
          "try { $ErrorActionPreference = 'Stop'; $items = @(Get-CimInstance Win32_Process -Filter \"Name='codex.exe'\" -Property ProcessId,CommandLine | Select-Object ProcessId,CommandLine); @{ ok = $true; items = $items } | ConvertTo-Json -Compress } catch { @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress }";
        const out = await execFileAsync(
          psBin,
          ['-NoProfile', '-NonInteractive', '-Command', script],
          4000,
          execFileFn
        );
        const trimmed = out.trim();
        if (!trimmed) {
          scanError = 'Windows Codex process scan returned empty output.';
        } else {
          const parsed = JSON.parse(trimmed);
          if (!parsed || typeof parsed !== 'object' || parsed.ok !== true) {
            scanError = 'Windows Codex process scan failed.';
          } else {
            const rawItems = parsed.items;
            const list = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [];
            for (const proc of list) {
              if (!proc || typeof proc !== 'object') continue;
              const pid = Number.isInteger(Number(proc.ProcessId)) ? Number(proc.ProcessId) : null;
              const cls = classifyCodexArgv(proc.CommandLine);
              if (!cls.safeExempt) {
                blockers.push({ pid, kind: cls.kind });
              }
            }
          }
        }
      } catch {
        scanError = 'Windows Codex process scan failed.';
      }
    }
  } else {
    try {
      const out = await execFileAsync('ps', ['-eo', 'pid=,comm=,args='], 4000, execFileFn);
      for (const rawLine of out.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const m = /^(\d+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
        if (!m) continue;
        const pid = Number(m[1]);
        if (pid === process.pid) continue;
        const comm = path.basename(m[2]).toLowerCase();
        const argsStr = (m[3] || '').trim();
        const firstTok = argsStr ? tokenizeArgv(argsStr)[0] || '' : '';
        const firstBase = firstTok ? path.basename(firstTok).toLowerCase() : '';
        if (comm !== 'codex' && firstBase !== 'codex') {
          continue;
        }
        const cls = classifyCodexArgv(argsStr);
        if (!cls.safeExempt) {
          blockers.push({ pid, kind: cls.kind });
        }
      }
    } catch {
      scanError = 'POSIX Codex process scan failed.';
    }
  }

  return {
    blocked: blockers.length > 0 || Boolean(scanError),
    blockers,
    scan_error: scanError,
  };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

async function withVaultLock(vaultDir, fn) {
  fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
  assertNotSymlink(vaultDir);
  const lockPath = path.join(vaultDir, '.vault.lock');
  assertNotSymlink(lockPath);

  let acquiredFd = null;
  try {
    acquiredFd = fs.openSync(lockPath, 'wx', 0o600);
    fs.writeFileSync(
      acquiredFd,
      JSON.stringify({ pid: process.pid, created_at_ms: Date.now() }),
      'utf8'
    );
  } catch (err) {
    if (err?.code === 'EEXIST') {
      throw new Error(
        'Codex auth vault is locked by another operation (or stale lock exists; run Recover if no switch is running).'
      );
    }
    throw err;
  }

  try {
    return await fn();
  } finally {
    if (acquiredFd !== null) {
      try {
        fs.closeSync(acquiredFd);
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // ignore
    }
  }
}

function readSeatMarker(env) {
  const markerPath = getSeatMarkerPath(env);
  if (!assertSafeAuthContainer(markerPath)) return null;
  try {
    const raw = fs.readFileSync(markerPath, 'utf8').trim();
    return SLOT_NAME_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

function readSwitchJournal(vaultDir) {
  const journalPath = path.join(vaultDir, '.switch-journal.json');
  if (!assertSafeAuthContainer(journalPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : { corrupt: true };
  } catch {
    return { corrupt: true };
  }
}

function readLockSummary(vaultDir) {
  const lockPath = path.join(vaultDir, '.vault.lock');
  if (!assertNotSymlink(lockPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const pid = Number(parsed?.pid);
    const ageMs = Date.now() - Number(parsed?.created_at_ms || 0);
    return {
      present: true,
      stale: ageMs > LOCK_STALE_MS && !isPidAlive(pid),
    };
  } catch {
    return { present: true, stale: false };
  }
}

function getCachedQuotaSummary(runtimeState, identityDigest, isActive, nowMs) {
  const snap =
    isActive &&
    runtimeState?.quota_snapshot &&
    (!runtimeState.quota_snapshot.identity_digest ||
      runtimeState.quota_snapshot.identity_digest === identityDigest)
      ? runtimeState.quota_snapshot
      : identityDigest
        ? runtimeState?.account_snapshots?.[identityDigest] ?? null
        : null;

  if (!snap || typeof snap !== 'object') return null;
  const fetchedMs = Number(snap.fetched_at_ms);
  return {
    plan_type: snap.plan_type ?? null,
    five_hour_remaining_pct: snap.five_hour?.remaining_percent ?? null,
    five_hour_resets_at_ms: snap.five_hour?.resets_at_ms ?? null,
    weekly_remaining_pct: snap.weekly?.remaining_percent ?? null,
    weekly_resets_at_ms: snap.weekly?.resets_at_ms ?? null,
    has_extra_credits: Boolean(snap.credits?.unlimited || snap.credits?.has_credits),
    fetched_at_ms: Number.isFinite(fetchedMs) ? fetchedMs : null,
    cache_age_sec: Number.isFinite(fetchedMs)
      ? Math.max(0, Math.round((nowMs - fetchedMs) / 1000))
      : null,
  };
}

function assertValidAuthBytes(buf, label) {
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
  if (!parsed || typeof parsed !== 'object' || (!parsed.tokens && !parsed.OPENAI_API_KEY)) {
    throw new Error(`${label} is missing ChatGPT tokens or OPENAI_API_KEY.`);
  }
}

function computeVaultGeneration({ activeSlot, seat, sortedNames, slotMap }) {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        activeSlot,
        seatDigest: seat.identity_digest,
        seatHash8: seat.hash8,
        slots: sortedNames.map((s) => {
          const info = slotMap.get(s);
          return [s, info?.identity_digest ?? null, info?.hash8 ?? null];
        }),
      })
    )
    .digest('hex')
    .slice(0, 16);
}

/**
 * Returns sanitized status of the unified seat (`~/.codex/auth.json`) and
 * cross-platform auth vault (`~/.codex-auth-vault/auth.<slot>.json`).
 */
export function getVaultStatus({ env = process.env, jobManager = null } = {}) {
  const nowMs = Date.now();
  const vaultDir = getAuthVaultPath(env);
  const seatPath = getSeatAuthPath(env);
  const seat = inspectAuthFile(seatPath);
  const activeSlot = readSeatMarker(env);
  const runtimeState = readRuntimeState(env);

  const slotMap = new Map();
  let vaultExists = false;
  let journal = null;
  let lockInfo = null;

  if (fs.existsSync(vaultDir)) {
    assertNotSymlink(vaultDir);
    if (fs.statSync(vaultDir).isDirectory()) {
      vaultExists = true;
      journal = readSwitchJournal(vaultDir);
      lockInfo = readLockSummary(vaultDir);
      for (const entry of fs.readdirSync(vaultDir, { withFileTypes: true })) {
        const m = VAULT_FILE_RE.exec(entry.name);
        if (!m) continue;
        const slot = m[1];
        const fullPath = path.join(vaultDir, entry.name);
        const info = inspectAuthFile(fullPath);
        if (info.exists) {
          slotMap.set(slot, info);
        }
      }
    }
  }

  if (activeSlot && seat.exists && !slotMap.has(activeSlot)) {
    slotMap.set(activeSlot, seat);
  }

  const sortedNames = sortSlotNames(slotMap.keys());
  const digestOwners = new Map();
  for (const slot of sortedNames) {
    const effective = slot === activeSlot && seat.exists ? seat : slotMap.get(slot);
    if (effective?.identity_digest) {
      const list = digestOwners.get(effective.identity_digest) || [];
      list.push(slot);
      digestOwners.set(effective.identity_digest, list);
    }
  }
  const duplicateSlots = new Set();
  for (const owners of digestOwners.values()) {
    if (owners.length > 1) {
      for (const s of owners) duplicateSlots.add(s);
    }
  }

  let seatIdentityMismatch = false;
  const slots = sortedNames.map((slot) => {
    const isActive = slot === activeSlot;
    const vaultInfo = slotMap.get(slot);
    const effective = isActive && seat.exists ? seat : vaultInfo;
    if (
      isActive &&
      seat.exists &&
      vaultInfo.exists &&
      vaultInfo.identity_digest &&
      seat.identity_digest &&
      vaultInfo.identity_digest !== seat.identity_digest
    ) {
      seatIdentityMismatch = true;
    }
    return {
      slot,
      active: isActive,
      email_prefix: effective.email_prefix,
      auth_kind: effective.auth_kind,
      hash8: effective.hash8,
      size: effective.size,
      mtime_ms: effective.mtime_ms,
      duplicate_identity: duplicateSlots.has(slot),
      cached_quota: getCachedQuotaSummary(runtimeState, effective.identity_digest, isActive, nowMs),
    };
  });

  const generation = computeVaultGeneration({ activeSlot, seat, sortedNames, slotMap });
  const runningBridgeJobs =
    jobManager && typeof jobManager.listJobs === 'function'
      ? jobManager.listJobs().filter((j) => j.status === 'running' || j.status === 'cancel_failed')
          .length
      : 0;

  return {
    initialized: Boolean(activeSlot) && vaultExists,
    active_slot: activeSlot,
    seat_present: seat.exists,
    seat_email_prefix: seat.email_prefix,
    seat_auth_kind: seat.auth_kind,
    seat_hash8: seat.hash8,
    seat_identity_mismatch: seatIdentityMismatch,
    duplicate_identity_slots: Array.from(duplicateSlots),
    pending_journal: journal
      ? {
          corrupt: Boolean(journal.corrupt),
          stage: journal.stage ?? null,
          source_slot: journal.source_slot ?? null,
          target_slot: journal.target_slot ?? null,
        }
      : null,
    lock_info: lockInfo,
    running_bridge_jobs: runningBridgeJobs,
    generation,
    slots,
  };
}

/** Initializes the auth vault from the current signed-in seat `auth.json`. */
export async function initVault({
  env = process.env,
  slotName = 'acc1',
  jobManager = null,
} = {}) {
  const normalized = typeof slotName === 'string' ? slotName.trim() : '';
  if (!SLOT_NAME_RE.test(normalized)) {
    throw new Error('Invalid slot_name (allowed: 1-32 chars of a-z, 0-9, -, _).');
  }
  const vaultDir = getAuthVaultPath(env);
  const markerPath = getSeatMarkerPath(env);
  const seatAuthPath = getSeatAuthPath(env);

  if (assertSafeAuthContainer(markerPath)) {
    throw new Error('Vault marker already exists on the active seat; refusing to overwrite.');
  }
  const seatInfo = inspectAuthFile(seatAuthPath);
  if (!seatInfo.exists) {
    throw new Error('No active Codex seat auth.json found. Sign in with `codex login` first.');
  }
  const seatBytes = fs.readFileSync(seatAuthPath);
  assertValidAuthBytes(seatBytes, 'Seat auth.json');

  await withVaultLock(vaultDir, async () => {
    if (assertSafeAuthContainer(markerPath)) {
      throw new Error('Vault marker already exists on the active seat; refusing to overwrite.');
    }
    const targetVaultPath = path.join(vaultDir, `auth.${normalized}.json`);
    if (assertSafeAuthContainer(targetVaultPath)) {
      throw new Error(`Vault slot "${normalized}" already exists.`);
    }
    writeFileAtomicPrivateSync(targetVaultPath, seatBytes, { dirMode: 0o700, fileMode: 0o600 });
    writeFileAtomicPrivateSync(markerPath, normalized, { dirMode: 0o700, fileMode: 0o600 });
  });

  return getVaultStatus({ env, jobManager });
}

/** Previews a manual switch and checks all blockers/identity guards without mutating files. */
export async function dryRunSwitch({
  env = process.env,
  targetSlot,
  jobManager = null,
  execFileFn = execFile,
  platform = process.platform,
  powershellBin,
} = {}) {
  const target = typeof targetSlot === 'string' ? targetSlot.trim() : '';
  if (!SLOT_NAME_RE.test(target)) {
    throw new Error('Invalid target_slot (allowed: 1-32 chars of a-z, 0-9, -, _).');
  }

  const status = getVaultStatus({ env, jobManager });
  const scan = await scanCodexBlockers({ env, jobManager, execFileFn, platform, powershellBin });
  const warnings = [];

  if (!status.initialized) {
    warnings.push('Vault is not initialized yet. Initialize the vault first.');
  }
  if (!status.seat_present) {
    warnings.push('Seat auth.json is missing.');
  }
  if (status.pending_journal) {
    warnings.push('An interrupted switch journal exists. Run Recover Interrupted Switch first.');
  }
  if (status.lock_info?.present) {
    warnings.push('A vault lock file is currently present.');
  }
  if (status.seat_identity_mismatch) {
    warnings.push(
      'Seat identity does not match the active slot in vault (external login/change detected).'
    );
  }
  if (status.duplicate_identity_slots.length > 0) {
    warnings.push(
      `Duplicate account identities found across vault slots (${status.duplicate_identity_slots.join(', ')}). Resolve duplicates before switching.`
    );
  }
  if (status.active_slot === target) {
    warnings.push(`Seat is already running "${target}".`);
  }
  if (!status.slots.some((s) => s.slot === target)) {
    warnings.push(`Target slot "${target}" was not found in the auth vault.`);
  }
  if (scan.scan_error) {
    warnings.push(scan.scan_error);
  }
  if (scan.blockers.length > 0) {
    warnings.push(
      `Active Codex blockers detected (${scan.blockers.map((b) => `${b.kind}${b.pid ? `#${b.pid}` : ''}`).join(', ')}). Exit interactive Codex processes before switching.`
    );
  }

  const targetMeta = status.slots.find((s) => s.slot === target) || null;
  const canSwitch =
    status.initialized &&
    status.seat_present &&
    !status.pending_journal &&
    !status.lock_info?.present &&
    !status.seat_identity_mismatch &&
    status.duplicate_identity_slots.length === 0 &&
    status.active_slot !== target &&
    Boolean(targetMeta) &&
    !scan.blocked;

  return {
    can_switch: canSwitch,
    generation: status.generation,
    source_slot: status.active_slot,
    target_slot: target,
    target_email_prefix: targetMeta?.email_prefix ?? null,
    blockers: scan.blockers,
    scan_error: scan.scan_error,
    warnings,
    plan_summary: canSwitch
      ? `Sync back ${status.active_slot} -> vault, swap ${target} (${targetMeta?.email_prefix || target}) -> seat, update marker.`
      : warnings[0] || 'Switch blocked by safety checks.',
  };
}

/**
 * Recovers an interrupted switch journal or confirmed-dead stale vault lock
 * inside an exclusive lock so interrupted switches are never stranded.
 */
export async function recoverVault({
  env = process.env,
  jobManager = null,
  execFileFn = execFile,
  platform = process.platform,
  powershellBin,
} = {}) {
  const vaultDir = getAuthVaultPath(env);
  if (!fs.existsSync(vaultDir)) {
    throw new Error('Auth vault directory does not exist.');
  }
  assertNotSymlink(vaultDir);

  const lockPath = path.join(vaultDir, '.vault.lock');
  if (assertNotSymlink(lockPath)) {
    let staleDead = false;
    try {
      const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const ageMs = Date.now() - Number(info?.created_at_ms || 0);
      if (ageMs > LOCK_STALE_MS && !isPidAlive(Number(info?.pid))) {
        staleDead = true;
      }
    } catch {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        staleDead = true;
      }
    }
    if (!staleDead) {
      throw new Error('Vault lock is held by a live or recent process; cannot recover yet.');
    }
    const claimedPath = `${lockPath}.recover.${process.pid}.${Date.now()}`;
    fs.renameSync(lockPath, claimedPath);
    fs.rmSync(claimedPath, { force: true });
  }

  return await withVaultLock(vaultDir, async () => {
    const scan = await scanCodexBlockers({ env, jobManager, execFileFn, platform, powershellBin });
    if (scan.blocked) {
      throw new Error(scan.scan_error || 'Exit active Codex processes before recovering vault.');
    }

    const journalPath = path.join(vaultDir, '.switch-journal.json');
    const journal = readSwitchJournal(vaultDir);
    if (!journal) {
      return { recovered: 'clean', vault: getVaultStatus({ env, jobManager }) };
    }
    if (journal.corrupt || !journal.stage) {
      throw new Error('Corrupt switch journal found in auth vault; manual inspection required.');
    }

    const seatPath = getSeatAuthPath(env);
    const seat = inspectAuthFile(seatPath);
    if (!seat.exists) {
      throw new Error('Seat auth.json is missing during vault recovery.');
    }

    if (
      (journal.stage === 'sync_back' || journal.stage === 'seat_writing') &&
      seat.identity_digest === journal.source_digest
    ) {
      fs.rmSync(journalPath, { force: true });
      return {
        recovered: 'rolled_back_to_source',
        slot: journal.source_slot,
        vault: getVaultStatus({ env, jobManager }),
      };
    }

    if (
      (journal.stage === 'seat_writing' || journal.stage === 'seat_written') &&
      seat.identity_digest === journal.target_digest &&
      SLOT_NAME_RE.test(String(journal.target_slot || ''))
    ) {
      writeFileAtomicPrivateSync(getSeatMarkerPath(env), journal.target_slot, {
        dirMode: 0o700,
        fileMode: 0o600,
      });
      fs.rmSync(journalPath, { force: true });
      invalidateUsageCache();
      const prevState = readRuntimeState(env);
      const cachedTarget =
        seat.identity_digest && prevState.account_snapshots?.[seat.identity_digest]
          ? {
              ...prevState.account_snapshots[seat.identity_digest],
              auth_fingerprint: seat.auth_fingerprint,
            }
          : null;
      writeRuntimeState(
        {
          ...prevState,
          auth_fingerprint: seat.auth_fingerprint,
          auth_identity_digest: seat.identity_digest,
          last_quota_hit: null,
          quota_snapshot: cachedTarget,
        },
        env
      );
      return {
        recovered: 'completed_target_marker',
        slot: journal.target_slot,
        vault: getVaultStatus({ env, jobManager }),
      };
    }

    throw new Error('Switch journal conflicts with current seat identity; manual inspection required.');
  });
}

/**
 * Performs a manual, journaled, blocker-guarded atomic account switch on the unified seat.
 */
export async function switchAccount({
  env = process.env,
  targetSlot,
  expectedGeneration,
  jobManager = null,
  execFileFn = execFile,
  platform = process.platform,
  powershellBin,
} = {}) {
  const target = typeof targetSlot === 'string' ? targetSlot.trim() : '';
  if (!SLOT_NAME_RE.test(target)) {
    throw new Error('Invalid target_slot (allowed: 1-32 chars of a-z, 0-9, -, _).');
  }
  if (typeof expectedGeneration !== 'string' || !expectedGeneration.trim()) {
    throw new Error('Missing required "expected_generation" from dry-run preview.');
  }

  if (isUpdateApplyActive()) {
    throw new Error('Cannot switch account while a codex-bridge plugin update is being applied.');
  }

  setVaultSwitchActive(true);
  try {
    const probeDrain = await cancelActiveUsageProbes();
    if (!probeDrain.ok) {
      throw new Error(
        'Failed to terminate active usage probe cleanly; switch aborted to protect OAuth token.'
      );
    }

    const vaultDir = getAuthVaultPath(env);
    const seatAuthPath = getSeatAuthPath(env);
    const markerPath = getSeatMarkerPath(env);
    const journalPath = path.join(vaultDir, '.switch-journal.json');

    return await withVaultLock(vaultDir, async () => {
      if (readSwitchJournal(vaultDir)) {
        throw new Error(
          'An interrupted switch journal exists in the auth vault. Run Recover Interrupted Switch first.'
        );
      }

      const scan = await scanCodexBlockers({ env, jobManager, execFileFn, platform, powershellBin });
      if (scan.blocked) {
        const detail = scan.scan_error
          ? scan.scan_error
          : `Active Codex blockers detected (${scan.blockers.map((b) => `${b.kind}${b.pid ? `#${b.pid}` : ''}`).join(', ')}).`;
        throw new Error(detail);
      }

      const statusBefore = getVaultStatus({ env, jobManager });
      if (!statusBefore.initialized) {
        throw new Error('Vault is not initialized yet.');
      }
      if (statusBefore.duplicate_identity_slots.length > 0) {
        throw new Error(
          `Duplicate account identities detected (${statusBefore.duplicate_identity_slots.join(', ')}); refusing switch.`
        );
      }
      if (statusBefore.generation !== expectedGeneration.trim()) {
        throw new Error('Vault state changed since dry-run preview. Refresh and confirm again.');
      }

      const sourceSlot = readSeatMarker(env);
      if (!sourceSlot || sourceSlot !== statusBefore.active_slot) {
        throw new Error('Seat marker changed unexpectedly; refresh and retry.');
      }
      if (sourceSlot === target) {
        throw new Error(`Seat is already running "${target}".`);
      }

      assertSafeAuthContainer(seatAuthPath);
      const targetVaultPath = path.join(vaultDir, `auth.${target}.json`);
      assertSafeAuthContainer(targetVaultPath);
      const sourceVaultPath = path.join(vaultDir, `auth.${sourceSlot}.json`);
      assertSafeAuthContainer(sourceVaultPath);

      if (!fs.existsSync(seatAuthPath) || !fs.existsSync(targetVaultPath)) {
        throw new Error('Seat auth.json or target vault file is missing.');
      }

      const seatStat = fs.statSync(seatAuthPath);
      const seatBytes = fs.readFileSync(seatAuthPath);
      const targetStat = fs.statSync(targetVaultPath);
      const targetBytes = fs.readFileSync(targetVaultPath);
      assertValidAuthBytes(seatBytes, 'Seat auth.json');
      assertValidAuthBytes(targetBytes, `Vault slot "${target}"`);

      const seatInfo = inspectAuthBuffer(seatBytes, seatStat);
      const targetInfo = inspectAuthBuffer(targetBytes, targetStat);

      if (fs.existsSync(sourceVaultPath)) {
        const sourceVaultInfo = inspectAuthFile(sourceVaultPath);
        if (
          sourceVaultInfo.exists &&
          sourceVaultInfo.identity_digest &&
          seatInfo.identity_digest &&
          sourceVaultInfo.identity_digest !== seatInfo.identity_digest
        ) {
          throw new Error(
            `Seat identity mismatch: current seat does not match active slot "${sourceSlot}". Refusing to overwrite vault copy.`
          );
        }
      }

      if (
        seatInfo.identity_digest &&
        targetInfo.identity_digest &&
        seatInfo.identity_digest === targetInfo.identity_digest
      ) {
        throw new Error(
          `Target slot "${target}" holds the same account identity as active slot "${sourceSlot}"; refusing overwrite.`
        );
      }

      const journalBase = {
        version: 1,
        source_slot: sourceSlot,
        target_slot: target,
        generation: statusBefore.generation,
        source_digest: seatInfo.identity_digest,
        target_digest: targetInfo.identity_digest,
        started_at: new Date().toISOString(),
      };

      writeFileAtomicPrivateSync(
        journalPath,
        JSON.stringify({ ...journalBase, stage: 'sync_back' }, null, 2) + '\n'
      );
      writeFileAtomicPrivateSync(sourceVaultPath, seatBytes, { dirMode: 0o700, fileMode: 0o600 });

      writeFileAtomicPrivateSync(
        journalPath,
        JSON.stringify({ ...journalBase, stage: 'seat_writing' }, null, 2) + '\n'
      );
      writeFileAtomicPrivateSync(seatAuthPath, targetBytes, { dirMode: 0o700, fileMode: 0o600 });

      writeFileAtomicPrivateSync(
        journalPath,
        JSON.stringify({ ...journalBase, stage: 'seat_written' }, null, 2) + '\n'
      );
      writeFileAtomicPrivateSync(markerPath, target, { dirMode: 0o700, fileMode: 0o600 });
      fs.rmSync(journalPath, { force: true });

      invalidateUsageCache();
      const newSeat = inspectAuthFile(seatAuthPath);
      const prevState = readRuntimeState(env);
      const cachedTarget =
        newSeat.identity_digest && prevState.account_snapshots?.[newSeat.identity_digest]
          ? {
              ...prevState.account_snapshots[newSeat.identity_digest],
              auth_fingerprint: newSeat.auth_fingerprint,
            }
          : null;
      writeRuntimeState(
        {
          ...prevState,
          auth_fingerprint: newSeat.auth_fingerprint,
          auth_identity_digest: newSeat.identity_digest,
          last_quota_hit: null,
          quota_snapshot: cachedTarget,
        },
        env
      );

      return {
        switched: true,
        from_slot: sourceSlot,
        to_slot: target,
        email_prefix: newSeat.email_prefix,
        vault: getVaultStatus({ env, jobManager }),
      };
    });
  } finally {
    setVaultSwitchActive(false);
  }
}
