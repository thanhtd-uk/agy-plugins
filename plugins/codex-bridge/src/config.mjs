import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PLUGIN_ROOT = path.resolve(__dirname, '..');

export const PLUGIN_VERSION = (() => {
  try {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8')
    );
    if (typeof manifest?.version === 'string' && manifest.version.trim()) {
      return manifest.version.trim();
    }
  } catch {
    // Fallback below if plugin.json is temporarily unavailable.
  }
  return '0.4.1';
})();

let vaultSwitchActive = false;
export function isVaultSwitchActive() {
  return vaultSwitchActive;
}
export function setVaultSwitchActive(active) {
  vaultSwitchActive = Boolean(active);
}

let updateApplyActive = false;
export function isUpdateApplyActive() {
  return updateApplyActive;
}
export function setUpdateApplyActive(active) {
  updateApplyActive = Boolean(active);
}

export const DEFAULT_WAIT_SEC = 145;
export const MAX_WAIT_SEC = 150;
export const DEFAULT_JOB_WAIT_SEC = 140;
export const DEFAULT_MAX_RUNTIME_SEC = 900;
export const HARD_MAX_RUNTIME_SEC = 1800;
export const DEFAULT_MAX_OUTPUT_CHARS = 8500;
export const MIN_MAX_OUTPUT_CHARS = 500;
export const MAX_MAX_OUTPUT_CHARS = 8500;
export const STDERR_TAIL_MAX_CHARS = 4096;
export const DEFAULT_MAX_CONCURRENT_JOBS = 3;
export const DEFAULT_FAST_MODEL = 'gpt-6.2-sol';
export const DEFAULT_FAST_EFFORT = 'high';
export const DEFAULT_DEEP_MODEL = 'gpt-6.2-astra';
export const DEFAULT_DEEP_EFFORT = 'high';
export const DEFAULT_PROFILE = 'fast';
export const ALLOWED_PROFILES = new Set(['fast', 'deep']);

/** Returns true when fast test-scale timeouts are enabled via env. */
export function isTestMode(env = process.env) {
  return env.CODEX_BRIDGE_TEST_MODE === '1' || env.CODEX_BRIDGE_ALLOW_SHORT_TIMEOUTS === '1';
}

/** Returns maximum allowed concurrent Codex background/active jobs. */
export function getMaxConcurrentJobs(env = process.env) {
  const raw = Number(env.CODEX_BRIDGE_MAX_JOBS);
  if (Number.isFinite(raw) && raw >= 1) {
    return Math.min(Math.floor(raw), 10);
  }
  return DEFAULT_MAX_CONCURRENT_JOBS;
}

/** Returns default model override from env or null when unset. */
export function getDefaultModel(env = process.env) {
  const val = env.CODEX_BRIDGE_MODEL?.trim();
  return val ? val : null;
}

/**
 * Returns resolved fast/deep profile defaults decoupled from ~/.codex/config.toml,
 * honoring optional environment overrides.
 */
export function getProfileConfig(env = process.env) {
  const fastModel = env.CODEX_BRIDGE_FAST_MODEL?.trim() || DEFAULT_FAST_MODEL;
  const fastEffort = env.CODEX_BRIDGE_FAST_EFFORT?.trim() || DEFAULT_FAST_EFFORT;
  const deepModel = env.CODEX_BRIDGE_DEEP_MODEL?.trim() || DEFAULT_DEEP_MODEL;
  const deepEffort = env.CODEX_BRIDGE_DEEP_EFFORT?.trim() || DEFAULT_DEEP_EFFORT;
  const rawDefaultProfile = env.CODEX_BRIDGE_DEFAULT_PROFILE?.trim();
  let defaultProfile = DEFAULT_PROFILE;
  if (rawDefaultProfile) {
    const normalized = rawDefaultProfile.toLowerCase();
    if (!ALLOWED_PROFILES.has(normalized)) {
      throw new Error(
        `Invalid CODEX_BRIDGE_DEFAULT_PROFILE "${rawDefaultProfile}". Allowed values are "fast" or "deep".`
      );
    }
    defaultProfile = normalized;
  }
  return {
    fast: { model: fastModel, reasoning_effort: fastEffort },
    deep: { model: deepModel, reasoning_effort: deepEffort },
    defaultProfile,
    legacyModel: getDefaultModel(env),
  };
}

/** Returns true when env points to a real user data-directory environment. */
export function hasDataDirEnv(env = process.env) {
  if (env === process.env) return true;
  if (!env || typeof env !== 'object') return false;
  return Boolean(
    env.LOCALAPPDATA?.trim() ||
      env.HOME?.trim() ||
      env.USERPROFILE?.trim() ||
      env.XDG_DATA_HOME?.trim()
  );
}

/** Returns the persistent data directory for codex-bridge (`%LOCALAPPDATA%\codex-bridge` or `~/.local/share/codex-bridge`). */
export function getBridgeDataDir(env = process.env) {
  const localAppData = env?.LOCALAPPDATA?.trim();
  const xdgDataHome = env?.XDG_DATA_HOME?.trim();
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || os.homedir();
  const baseDir =
    localAppData ||
    (process.platform === 'win32'
      ? path.join(home, 'AppData', 'Local')
      : xdgDataHome || path.join(home, '.local', 'share'));
  return path.join(baseDir, 'codex-bridge');
}

/** Returns the file path for the bridge-owned session ledger. */
export function getSessionLedgerPath(env = process.env) {
  const override = env.CODEX_BRIDGE_SESSION_STORE?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(getBridgeDataDir(env), 'sessions.json');
}

/** Returns CODEX_HOME directory path (`env.CODEX_HOME` or `~/.codex`). */
export function getCodexHome(env = process.env) {
  const override = env?.CODEX_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || os.homedir();
  return path.join(home, '.codex');
}

/**
 * Returns the persistent orchestrator config.json path, or null when isolated
 * (synthetic `{}` env or `CODEX_BRIDGE_TEST_MODE=1` without `CODEX_BRIDGE_CONFIG_PATH`).
 */
export function getConfigPath(env = process.env) {
  const override = env?.CODEX_BRIDGE_CONFIG_PATH?.trim();
  if (override) {
    return path.resolve(override);
  }
  if (!hasDataDirEnv(env) || isTestMode(env)) {
    return null;
  }
  return path.join(getBridgeDataDir(env), 'config.json');
}

/**
 * Returns the persistent runtime-state.json path, or null when isolated
 * (synthetic `{}` env or `CODEX_BRIDGE_TEST_MODE=1` without `CODEX_BRIDGE_STATE_PATH`).
 */
export function getRuntimeStatePath(env = process.env) {
  const override = env?.CODEX_BRIDGE_STATE_PATH?.trim();
  if (override) {
    return path.resolve(override);
  }
  if (!hasDataDirEnv(env) || isTestMode(env)) {
    return null;
  }
  return path.join(getBridgeDataDir(env), 'runtime-state.json');
}

/** Returns the path to the self-contained MCP App HTML bundle. */
export function getUiPanelPath(env = process.env) {
  const override = env?.CODEX_BRIDGE_UI_HTML?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.resolve(PLUGIN_ROOT, 'ui', 'dist', 'panel.html');
}

/** Returns the auth vault directory (`env.CODEX_BRIDGE_AUTH_VAULT` or `~/.codex-auth-vault`). */
export function getAuthVaultPath(env = process.env) {
  const override = env?.CODEX_BRIDGE_AUTH_VAULT?.trim();
  if (override) {
    return path.resolve(override);
  }
  const home = env?.HOME?.trim() || env?.USERPROFILE?.trim() || os.homedir();
  return path.join(home, '.codex-auth-vault');
}

/** Returns the active seat auth.json path (`<codexHome>/auth.json`). */
export function getSeatAuthPath(env = process.env) {
  return path.join(getCodexHome(env), 'auth.json');
}

/** Returns the active seat marker path (`<codexHome>/seat-account.txt`). */
export function getSeatMarkerPath(env = process.env) {
  return path.join(getCodexHome(env), 'seat-account.txt');
}

/** Rejects symbolic links / junctions before reading or writing sensitive auth files. */
export function assertNotSymlink(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink/junction at sensitive path: ${path.basename(filePath)}`);
  }
  return true;
}

/** Verifies parent directory and leaf file are not symlinks/junctions. */
export function assertSafeAuthContainer(filePath) {
  const dir = path.dirname(filePath);
  assertNotSymlink(dir);
  return assertNotSymlink(filePath);
}

/**
 * Derives non-secret identity metadata from an already-read auth.json Buffer and stat,
 * ensuring verification and commit operate on the exact same bytes.
 */
export function inspectAuthBuffer(buf, st = null) {
  const fileDigest = crypto.createHash('sha256').update(buf).digest('hex');
  const hash8 = fileDigest.slice(0, 8).toUpperCase();
  const size = st ? st.size : buf.length;
  const mtimeMs = st ? Math.trunc(st.mtimeMs) : 0;
  const authFingerprint = st ? `${mtimeMs}:${size}` : 'missing';

  let authKind = 'unknown';
  let emailPrefix = null;
  let identityDigest = `raw:${fileDigest.slice(0, 32)}`;
  let accessExpMs = null;

  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    if (parsed && typeof parsed === 'object') {
      const idToken = parsed?.tokens?.id_token;
      const accessToken = parsed?.tokens?.access_token;
      if (typeof idToken === 'string' && idToken.includes('.')) {
        authKind = 'chatgpt_jwt';
        const parts = idToken.split('.');
        if (parts.length >= 2) {
          const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
          const email = typeof payload?.email === 'string' ? payload.email.trim().toLowerCase() : '';
          if (email && email.includes('@')) {
            emailPrefix = email.split('@')[0].trim().slice(0, 40) || null;
          }
          const authClaims =
            payload?.['https://api.openai.com/auth'] &&
            typeof payload['https://api.openai.com/auth'] === 'object'
              ? payload['https://api.openai.com/auth']
              : null;
          const acctId =
            typeof authClaims?.chatgpt_account_id === 'string'
              ? authClaims.chatgpt_account_id.trim()
              : '';
          const sub = typeof payload?.sub === 'string' ? payload.sub.trim() : '';
          if (acctId || sub || email) {
            identityDigest = crypto
              .createHash('sha256')
              .update(`chatgpt_jwt:${acctId}|${sub}|${email}`)
              .digest('hex')
              .slice(0, 32);
          }
        }
        if (typeof accessToken === 'string' && accessToken.includes('.')) {
          const aParts = accessToken.split('.');
          if (aParts.length >= 2) {
            const aPayload = JSON.parse(Buffer.from(aParts[1], 'base64url').toString('utf8'));
            const expSec = Number(aPayload?.exp);
            if (Number.isFinite(expSec) && expSec > 0) {
              accessExpMs = expSec * 1000;
            }
          }
        }
      } else if (typeof parsed.OPENAI_API_KEY === 'string' && parsed.OPENAI_API_KEY.trim()) {
        authKind = 'api_key';
        identityDigest = crypto
          .createHash('sha256')
          .update(`api_key:${parsed.OPENAI_API_KEY.trim()}`)
          .digest('hex')
          .slice(0, 32);
      }
    }
  } catch {
    // Non-JSON or malformed token payload falls back to raw file digest.
  }

  return {
    exists: true,
    size,
    mtime_ms: mtimeMs,
    auth_fingerprint: authFingerprint,
    hash8,
    file_digest: fileDigest,
    identity_digest: identityDigest,
    auth_kind: authKind,
    email_prefix: emailPrefix,
    access_exp_ms: accessExpMs,
  };
}

/**
 * Inspects an auth.json file for non-secret metadata only (hash8, identity_digest,
 * email_prefix, access_exp_ms). Never returns raw tokens, full email, or accountId.
 */
export function inspectAuthFile(filePath) {
  const empty = {
    exists: false,
    size: 0,
    mtime_ms: 0,
    auth_fingerprint: 'missing',
    hash8: null,
    file_digest: null,
    identity_digest: null,
    auth_kind: 'missing',
    email_prefix: null,
    access_exp_ms: null,
  };
  if (!filePath || !assertSafeAuthContainer(filePath)) {
    return empty;
  }
  let st;
  try {
    st = fs.statSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return empty;
    throw err;
  }
  if (!st.isFile()) {
    return empty;
  }

  const buf = fs.readFileSync(filePath);
  return inspectAuthBuffer(buf, st);
}

/** Returns non-secret identity & metadata of the current seat auth.json. */
export function getSeatIdentity(env = process.env) {
  try {
    return inspectAuthFile(getSeatAuthPath(env));
  } catch {
    return {
      exists: false,
      size: 0,
      mtime_ms: 0,
      auth_fingerprint: 'missing',
      hash8: null,
      file_digest: null,
      identity_digest: null,
      auth_kind: 'missing',
      email_prefix: null,
      access_exp_ms: null,
    };
  }
}

/**
 * Computes a metadata-only fingerprint (`mtimeMs:size`) of `~/.codex/auth.json`
 * via `statSync` without ever opening or reading secret token contents.
 */
export function getAuthFingerprint(env = process.env) {
  const authPath = path.join(getCodexHome(env), 'auth.json');
  try {
    const st = fs.statSync(authPath);
    if (!st.isFile()) return 'missing';
    return `${Math.trunc(st.mtimeMs)}:${st.size}`;
  } catch {
    return 'missing';
  }
}

function syncSleepMs(ms) {
  if (ms <= 0) return;
  try {
    const buf = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(buf, 0, 0, ms);
  } catch {
    // Fallback if SharedArrayBuffer is unavailable in restricted contexts.
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // spin
    }
  }
}

function applyPrivateWindowsAcl(targetPath) {
  if (process.platform !== 'win32') return;
  const icacls = resolveWindowsSystem32Binary(['icacls.exe']);
  if (!icacls) return;
  try {
    const username = os.userInfo().username;
    if (!username) return;
    execFileSync(icacls, [targetPath, '/inheritance:r', '/grant:r', `${username}:(F)`], {
      windowsHide: true,
      timeout: 3000,
      stdio: 'ignore',
    });
  } catch {
    // Best-effort ACL tightening; never crash if userInfo/icacls unavailable in restricted sandbox.
  }
}

function atomicWriteSync(
  filePath,
  content,
  { dirMode = undefined, fileMode = undefined, exclusiveTemp = false, privateAcl = false } = {}
) {
  const dir = path.dirname(filePath);
  const dirExisted = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, ...(dirMode !== undefined ? { mode: dirMode } : {}) });
  assertSafeAuthContainer(filePath);
  if (privateAcl && !dirExisted) {
    applyPrivateWindowsAcl(dir);
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const retryDelays = [15, 30, 60];
  try {
    if (exclusiveTemp) {
      const fd = fs.openSync(tmpPath, 'wx', fileMode ?? 0o600);
      try {
        if (privateAcl) {
          applyPrivateWindowsAcl(tmpPath);
        }
        const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
        fs.writeFileSync(fd, buf);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      fs.writeFileSync(tmpPath, content, {
        ...(typeof content === 'string' ? { encoding: 'utf8' } : {}),
        ...(fileMode !== undefined ? { mode: fileMode } : {}),
      });
    }
    let lastErr = null;
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const code = err?.code;
        if (
          attempt < retryDelays.length &&
          (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')
        ) {
          syncSleepMs(retryDelays[attempt]);
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // best-effort temp cleanup
    }
    throw err;
  }
}

/**
 * Atomically writes JSON to `filePath` (write temp + rename) with short Windows
 * retry backoff for transient `EPERM` / `EBUSY` / `EACCES` lock contention.
 */
export function writeJsonAtomicSync(filePath, data, options = {}) {
  atomicWriteSync(filePath, JSON.stringify(data, null, 2) + '\n', options);
}

/**
 * Atomically writes sensitive file bytes/text with restrictive permissions
 * (`0o700` dir, `0o600` file, Windows private ACL, exclusive temp + fsync, symlink rejection).
 */
export function writeFileAtomicPrivateSync(
  filePath,
  data,
  { dirMode = 0o700, fileMode = 0o600 } = {}
) {
  atomicWriteSync(filePath, data, {
    dirMode,
    fileMode,
    exclusiveTemp: true,
    privateAcl: true,
  });
}

function isExecutableFile(filePath, existsSyncFn, statSyncFn) {
  try {
    return existsSyncFn(filePath) && statSyncFn(filePath).isFile();
  } catch {
    return false;
  }
}

function parseArgsPrefix(raw) {
  if (!raw || !raw.trim()) {
    return [];
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid CODEX_BRIDGE_BIN_ARGS_PREFIX JSON: ${err.message}`);
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new Error('CODEX_BRIDGE_BIN_ARGS_PREFIX must be a JSON array of strings');
  }
  return parsed;
}

/**
 * Resolves the local Codex CLI binary path in priority order:
 * 1. CODEX_BRIDGE_BIN (+ optional CODEX_BRIDGE_BIN_ARGS_PREFIX)
 * 2. %LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe (Windows)
 * 3. codex.exe / codex on PATH
 */
export function resolveCodexBinary(env = process.env, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const existsSyncFn = deps.existsSync ?? fs.existsSync;
  const statSyncFn = deps.statSync ?? fs.statSync;
  const homedirFn = deps.homedir ?? os.homedir;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  const envBin = env.CODEX_BRIDGE_BIN?.trim();
  if (envBin) {
    const resolved = pathMod.resolve(envBin);
    if (!isExecutableFile(resolved, existsSyncFn, statSyncFn)) {
      throw new Error(`CODEX_BRIDGE_BIN points to a missing file: ${resolved}`);
    }
    return {
      binPath: resolved,
      prefixArgs: parseArgsPrefix(env.CODEX_BRIDGE_BIN_ARGS_PREFIX),
      source: 'env',
    };
  }

  if (platform === 'win32') {
    const home = homedirFn();
    const localAppData = isFullyQualifiedPath(env.LOCALAPPDATA, 'win32')
      ? env.LOCALAPPDATA
      : isFullyQualifiedPath(home, 'win32')
        ? pathMod.join(home, 'AppData', 'Local')
        : null;
    if (localAppData) {
      const defaultWinBin = pathMod.resolve(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
      if (isFullyQualifiedPath(defaultWinBin, 'win32') && isExecutableFile(defaultWinBin, existsSyncFn, statSyncFn)) {
        return { binPath: defaultWinBin, prefixArgs: [], source: 'localappdata' };
      }
    }
  }

  const pathEnv = env.PATH || env.Path || '';
  const exeName = platform === 'win32' ? 'codex.exe' : 'codex';
  for (const rawDir of pathEnv.split(pathMod.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !isFullyQualifiedPath(dir, platform)) continue;
    const candidate = pathMod.resolve(dir, exeName);
    if (isFullyQualifiedPath(candidate, platform) && isExecutableFile(candidate, existsSyncFn, statSyncFn)) {
      return { binPath: candidate, prefixArgs: [], source: 'path' };
    }
  }

  throw new Error(
    'Codex CLI executable not found. Install Codex CLI or set CODEX_BRIDGE_BIN to the codex.exe path.'
  );
}

function isFullyQualifiedPath(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath) {
    return false;
  }
  if (platform === 'win32') {
    return /^(?:[A-Za-z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/.test(filePath);
  }
  return path.isAbsolute(filePath);
}

/**
 * Resolves the Git CLI executable from an explicit override, fully qualified PATH entries,
 * or standard trusted installation paths (never relative or root-relative CWD entries).
 */
export function resolveGitBinary(env = process.env, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const existsSyncFn = deps.existsSync ?? fs.existsSync;
  const statSyncFn = deps.statSync ?? fs.statSync;
  const homedirFn = deps.homedir ?? os.homedir;
  const pathMod = platform === 'win32' ? path.win32 : path.posix;

  const envBin = env.CODEX_BRIDGE_GIT_BIN?.trim();
  if (envBin) {
    if (!isFullyQualifiedPath(envBin, platform)) {
      throw new Error(`CODEX_BRIDGE_GIT_BIN must be a fully qualified path, got: ${envBin}`);
    }
    const resolved = pathMod.resolve(envBin);
    if (!isExecutableFile(resolved, existsSyncFn, statSyncFn)) {
      throw new Error(`CODEX_BRIDGE_GIT_BIN points to a missing file: ${resolved}`);
    }
    return resolved;
  }

  const pathEnv = env.PATH || env.Path || '';
  const exeName = platform === 'win32' ? 'git.exe' : 'git';
  for (const rawDir of pathEnv.split(pathMod.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !isFullyQualifiedPath(dir, platform)) continue;
    const candidate = pathMod.resolve(dir, exeName);
    if (isFullyQualifiedPath(candidate, platform) && isExecutableFile(candidate, existsSyncFn, statSyncFn)) {
      return candidate;
    }
  }

  let fallbacks;
  if (platform === 'win32') {
    const pf = isFullyQualifiedPath(env.ProgramFiles, 'win32')
      ? env.ProgramFiles
      : 'C:\\Program Files';
    const pfx86 = isFullyQualifiedPath(env['ProgramFiles(x86)'], 'win32')
      ? env['ProgramFiles(x86)']
      : 'C:\\Program Files (x86)';
    const home = homedirFn();
    const localAppData = isFullyQualifiedPath(env.LOCALAPPDATA, 'win32')
      ? env.LOCALAPPDATA
      : isFullyQualifiedPath(home, 'win32')
        ? pathMod.join(home, 'AppData', 'Local')
        : null;

    fallbacks = [
      pathMod.resolve(pf, 'Git', 'cmd', 'git.exe'),
      pathMod.resolve(pfx86, 'Git', 'cmd', 'git.exe'),
      ...(localAppData ? [pathMod.resolve(localAppData, 'Programs', 'Git', 'cmd', 'git.exe')] : []),
    ];
  } else {
    fallbacks = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  }

  for (const candidate of fallbacks) {
    if (isFullyQualifiedPath(candidate, platform) && isExecutableFile(candidate, existsSyncFn, statSyncFn)) {
      return candidate;
    }
  }

  return null;
}

function getEnvCaseInsensitive(env, name) {
  if (!env || typeof env !== 'object') {
    return null;
  }
  if (env[name] !== undefined && env[name] !== null) {
    return env[name];
  }
  const target = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === target && env[key] !== undefined && env[key] !== null) {
      return env[key];
    }
  }
  return null;
}

function resolveWindowsSystem32Binary(relativeParts, env = process.env, deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'win32') {
    return null;
  }
  const existsSyncFn = deps.existsSync ?? fs.existsSync;
  const statSyncFn = deps.statSync ?? fs.statSync;
  const roots = [];
  const seen = new Set();
  for (const rawRoot of [
    getEnvCaseInsensitive(env, 'SystemRoot'),
    getEnvCaseInsensitive(env, 'WINDIR'),
  ]) {
    if (!isFullyQualifiedPath(rawRoot, 'win32')) {
      continue;
    }
    const normalized = path.win32.resolve(rawRoot);
    const dedupKey = normalized.toLowerCase();
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      roots.push(normalized);
    }
  }
  for (const root of roots) {
    const candidate = path.win32.resolve(root, 'System32', ...relativeParts);
    if (isExecutableFile(candidate, existsSyncFn, statSyncFn)) {
      return candidate;
    }
  }
  return null;
}

/** Resolves the absolute path to Windows System32 taskkill.exe (or null if missing/POSIX). */
export function resolveTaskkillBinary(env = process.env, deps = {}) {
  return resolveWindowsSystem32Binary(['taskkill.exe'], env, deps);
}

/** Resolves the absolute path to Windows System32 powershell.exe (or null if missing/POSIX). */
export function resolvePowershellBinary(env = process.env, deps = {}) {
  return resolveWindowsSystem32Binary(
    ['WindowsPowerShell', 'v1.0', 'powershell.exe'],
    env,
    deps
  );
}
