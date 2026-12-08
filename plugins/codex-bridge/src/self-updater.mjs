import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  PLUGIN_ROOT,
  assertNotSymlink,
  getBridgeDataDir,
  hasDataDirEnv,
  isTestMode,
  isVaultSwitchActive,
  setUpdateApplyActive,
} from './config.mjs';

export const UPDATE_REPO = 'thanhtd-uk/agy-plugins';
export const UPDATE_REPO_URL = 'https://github.com/thanhtd-uk/agy-plugins';
export const DEFAULT_MANIFEST_URL =
  'https://raw.githubusercontent.com/thanhtd-uk/agy-plugins/main/plugins/codex-bridge/plugin.json';
export const DEFAULT_TARBALL_URL =
  'https://codeload.github.com/thanhtd-uk/agy-plugins/tar.gz/refs/heads/main';
export const UPDATE_CACHE_TTL_MS = 60 * 60 * 1000;

const ALLOWED_HTTPS_REPO_HOSTS = new Set([
  'raw.githubusercontent.com',
  'codeload.github.com',
  'github.com',
]);
const ALLOWED_CDN_HOSTS = new Set(['objects.githubusercontent.com']);
const ALLOWED_ROOT_FILES = new Set([
  'plugin.json',
  'mcp_config.json',
  'package.json',
  'README.md',
  'hooks.json',
]);
const ALLOWED_DIR_PREFIXES = ['assets/', 'hooks/', 'rules/', 'skills/', 'src/', 'ui/dist/'];
// Sync `plugin.json` VERY LAST so an interrupted update never claims the new version prematurely.
const SYNC_ROOT_FILES = ['mcp_config.json', 'package.json', 'README.md', 'hooks.json'];
const SYNC_DIRS = ['assets', 'hooks', 'rules', 'skills', 'src'];
const ALL_RUNTIME_ITEMS = [...SYNC_ROOT_FILES, ...SYNC_DIRS, 'plugin.json'];
const BUNDLED_SKILLS = ['codex-offload', 'codex-off', 'codex-deep', 'codex-mode', 'codex-account'];
const WINDOWS_RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_TARBALL_BYTES = 25 * 1024 * 1024;
const MAX_GUNZIP_BYTES = 64 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 32 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 500;
const MAX_UI_PANEL_BYTES = 10 * 1024 * 1024;
const MAX_RULES_BYTES = 1536;
const MANIFEST_TIMEOUT_MS = 15_000;
const TARBALL_TIMEOUT_MS = 45_000;
const MAX_REDIRECTS = 5;
const LOCK_STALE_MS = 5 * 60 * 1000;

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const updateCache = new Map();

/** Clears the in-memory update check cache (intended for unit/integration test isolation). */
export function resetUpdateCache() {
  updateCache.clear();
}

function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) return null;
  return {
    raw: trimmed,
    major: BigInt(match[1]),
    minor: BigInt(match[2]),
    patch: BigInt(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

/**
 * Compares two strict SemVer 2.0 strings using arbitrary-precision integers.
 * Returns -1, 0, or 1; returns null if either argument is not valid SemVer 2.0.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;

  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] < pb[key]) return -1;
    if (pa[key] > pb[key]) return 1;
  }

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const idA = aPre[i];
    const idB = bPre[i];
    if (idA === idB) continue;
    const numA = /^(0|[1-9]\d*)$/.test(idA);
    const numB = /^(0|[1-9]\d*)$/.test(idB);
    if (numA && numB) {
      const ba = BigInt(idA);
      const bb = BigInt(idB);
      return ba < bb ? -1 : 1;
    }
    if (numA) return -1;
    if (numB) return 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
}

function resolveTargetDir(env = process.env) {
  const override = env?.CODEX_BRIDGE_UPDATE_TARGET?.trim();
  return override ? path.resolve(override) : PLUGIN_ROOT;
}

function canonicalizePath(targetPath) {
  try {
    const resolved = fs.realpathSync.native(targetPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch {
    const resolved = path.resolve(targetPath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
}

function resolveWorkDir(env = process.env) {
  const override = env?.CODEX_BRIDGE_UPDATE_WORK_DIR?.trim();
  if (override) return path.resolve(override);
  if (isTestMode(env) && !hasDataDirEnv(env)) {
    return path.join(os.tmpdir(), 'codex-bridge-update-test');
  }
  return getBridgeDataDir(env);
}

function resolveManifestUrl(env = process.env) {
  const override = isTestMode(env) ? env?.CODEX_BRIDGE_UPDATE_MANIFEST_URL?.trim() : '';
  return {
    url: override || DEFAULT_MANIFEST_URL,
    usingTestOverride: Boolean(override),
  };
}

function resolveTarballUrl(env = process.env) {
  const override = isTestMode(env) ? env?.CODEX_BRIDGE_UPDATE_TARBALL_URL?.trim() : '';
  return {
    url: override || DEFAULT_TARBALL_URL,
    usingTestOverride: Boolean(override),
  };
}

function getCacheKey(targetDir, manifestUrl) {
  return `${canonicalizePath(targetDir)}::${manifestUrl}`;
}

function assertAllowedFetchUrl(rawUrl, { env = process.env, allowTestHttp = false } = {}) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid update URL: "${rawUrl}"`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost';
  if (allowTestHttp && isTestMode(env) && isLoopback) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported test update URL scheme: ${parsed.protocol}`);
    }
    return parsed;
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Refusing non-HTTPS update URL: ${parsed.origin}`);
  }
  if (ALLOWED_CDN_HOSTS.has(host)) {
    return parsed;
  }
  if (!ALLOWED_HTTPS_REPO_HOSTS.has(host)) {
    throw new Error(`Refusing disallowed update host: ${host}`);
  }
  const expectedPrefix = `/${UPDATE_REPO.toLowerCase()}/`;
  if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) {
    throw new Error(`Refusing disallowed repository path on ${host}: ${parsed.pathname}`);
  }
  return parsed;
}

async function safeFetchBuffer(
  rawUrl,
  { env = process.env, allowTestHttp = false, timeoutMs, maxBytes } = {}
) {
  let currentUrl = rawUrl;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      assertAllowedFetchUrl(currentUrl, { env, allowTestHttp });
      const res = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'user-agent': 'codex-bridge-updater',
          accept: 'application/json, application/gzip, application/octet-stream, */*',
        },
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location) {
          throw new Error(`Update server returned redirect ${res.status} without Location.`);
        }
        if (hop === MAX_REDIRECTS) {
          throw new Error('Too many redirects while fetching update.');
        }
        currentUrl = new URL(location, currentUrl).toString();
        assertAllowedFetchUrl(currentUrl, { env, allowTestHttp });
        continue;
      }

      if (!res.ok) {
        throw new Error(`Update fetch failed with HTTP ${res.status}.`);
      }

      const declaredLen = Number(res.headers.get('content-length'));
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        throw new Error(`Update response exceeds size limit (${declaredLen} > ${maxBytes} bytes).`);
      }

      if (!res.body || typeof res.body.getReader !== 'function') {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > maxBytes) {
          throw new Error(`Update response exceeds size limit (${buf.length} > ${maxBytes} bytes).`);
        }
        return buf;
      }

      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Update response exceeds size limit (> ${maxBytes} bytes).`);
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
      return Buffer.concat(chunks, total);
    }

    throw new Error('Exceeded maximum redirects while fetching update.');
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error(`Update request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function readTarString(buf, start, end) {
  const slice = buf.subarray(start, end);
  const nul = slice.indexOf(0);
  return slice.subarray(0, nul === -1 ? slice.length : nul).toString('utf8');
}

function parseTarSize(buf, start, end) {
  if ((buf[start] & 0x80) !== 0) {
    let val = 0n;
    for (let i = start; i < end; i += 1) {
      const byte = i === start ? buf[i] & 0x7f : buf[i];
      val = (val << 8n) + BigInt(byte);
    }
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Tar entry size exceeds safe integer limit.');
    }
    return Number(val);
  }
  const raw = readTarString(buf, start, end).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid tar octal size: "${raw}"`);
  }
  return Number.parseInt(raw, 8);
}

function verifyTarHeaderChecksum(header) {
  const storedRaw = readTarString(header, 148, 156).trim();
  if (!/^[0-7]+$/.test(storedRaw)) {
    throw new Error('Invalid tar header checksum.');
  }
  const stored = Number.parseInt(storedRaw, 8);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += i >= 148 && i < 156 ? 0x20 : header[i];
  }
  if (sum !== stored) {
    throw new Error('Tar header checksum verification failed.');
  }
}

function parsePaxRecords(payloadBuf) {
  const attrs = Object.create(null);
  let pos = 0;
  while (pos < payloadBuf.length) {
    const spaceIdx = payloadBuf.indexOf(0x20, pos);
    if (spaceIdx === -1) {
      throw new Error('Malformed PAX header record (missing length delimiter).');
    }
    const lenStr = payloadBuf.subarray(pos, spaceIdx).toString('ascii');
    if (!/^[1-9]\d*$/.test(lenStr)) {
      throw new Error(`Malformed PAX record length: "${lenStr}"`);
    }
    const recLen = Number.parseInt(lenStr, 10);
    if (
      !Number.isSafeInteger(recLen) ||
      recLen < spaceIdx - pos + 3 ||
      pos + recLen > payloadBuf.length
    ) {
      throw new Error('Malformed PAX record length out of bounds.');
    }
    if (payloadBuf[pos + recLen - 1] !== 0x0a) {
      throw new Error('Malformed PAX record (missing trailing newline).');
    }
    const body = payloadBuf.subarray(spaceIdx + 1, pos + recLen - 1);
    const eqIdx = body.indexOf(0x3d);
    if (eqIdx <= 0) {
      throw new Error('Malformed PAX record (missing key=value).');
    }
    const key = body.subarray(0, eqIdx).toString('utf8');
    const val = body.subarray(eqIdx + 1).toString('utf8');
    attrs[key] = val;
    pos += recLen;
  }
  return attrs;
}

function isRuntimeRelPathAllowed(relPath) {
  if (ALLOWED_ROOT_FILES.has(relPath)) return true;
  return ALLOWED_DIR_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

function validateSafeSegment(seg, fullPath) {
  if (!seg || seg === '.' || seg === '..') {
    throw new Error(`Unsafe tar entry path: "${fullPath}"`);
  }
  if (seg === 'node_modules') {
    throw new Error(`Disallowed path inside codex-bridge package: "${fullPath}"`);
  }
  if (seg.includes(':') || /[. ]$/.test(seg)) {
    throw new Error(`Disallowed Windows path syntax in archive entry: "${fullPath}"`);
  }
  const baseNoExt = seg.split('.')[0].toLowerCase();
  if (WINDOWS_RESERVED_NAMES.has(baseNoExt)) {
    throw new Error(`Disallowed Windows reserved device name in archive entry: "${fullPath}"`);
  }
}

function validateAndStripPluginPath(rawEntryPath) {
  if (typeof rawEntryPath !== 'string' || !rawEntryPath) return null;
  if (
    rawEntryPath.includes('\0') ||
    rawEntryPath.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(rawEntryPath)
  ) {
    throw new Error('Unsafe tar entry path containing invalid characters.');
  }

  let normalized = rawEntryPath;
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/+$/, '');
  const parts = normalized.split('/');
  if (parts.length < 2) return null;
  if (parts.some((seg) => !seg || seg === '.' || seg === '..') || /^[A-Za-z]:/.test(parts[0])) {
    throw new Error(`Unsafe tar entry path: "${rawEntryPath}"`);
  }

  const innerParts = parts.slice(1);
  if (innerParts[0] !== 'plugins' || innerParts[1] !== 'codex-bridge' || innerParts.length < 3) {
    return null;
  }

  const pluginRelParts = innerParts.slice(2);
  for (const seg of pluginRelParts) {
    validateSafeSegment(seg, rawEntryPath);
  }
  return pluginRelParts.join('/');
}

/**
 * Extracts runtime files for `plugins/codex-bridge/` from a GitHub `.tar.gz` buffer
 * into `stagingDir` using strict allowlist, PAX, collision, and Win32 path-safety checks.
 */
export function extractPluginFromTarGz(gzBuffer, stagingDir) {
  if (!Buffer.isBuffer(gzBuffer) || gzBuffer.length === 0) {
    throw new Error('Empty tarball buffer.');
  }
  const tarBuf = zlib.gunzipSync(gzBuffer, { maxOutputLength: MAX_GUNZIP_BYTES });
  if (tarBuf.length % 512 !== 0) {
    throw new Error('Malformed tar archive: length is not a multiple of 512 bytes.');
  }

  fs.mkdirSync(stagingDir, { recursive: true });
  let offset = 0;
  let commitSha = null;
  let filesExtracted = 0;
  let totalBytes = 0;
  let nextPax = null;
  let nextLongName = null;
  const seenLowerFiles = new Set();

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      break;
    }
    verifyTarHeaderChecksum(header);

    const baseName = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 500);
    const typeByte = header[156];
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    let size = parseTarSize(header, 124, 136);

    let fullName = prefix ? `${prefix}/${baseName}` : baseName;
    if (nextLongName !== null) {
      fullName = nextLongName;
      nextLongName = null;
    }
    if (nextPax) {
      if (typeof nextPax.path === 'string') {
        fullName = nextPax.path;
      }
      if (nextPax.size !== undefined) {
        if (!/^(0|[1-9]\d*)$/.test(nextPax.size)) {
          throw new Error(`Invalid PAX size metadata: "${nextPax.size}"`);
        }
        const paxSize = Number(nextPax.size);
        if (!Number.isSafeInteger(paxSize) || paxSize > MAX_EXTRACTED_BYTES) {
          throw new Error(`PAX entry size out of bounds: ${nextPax.size}`);
        }
        size = paxSize;
      }
      nextPax = null;
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const paddedSize = Math.ceil(size / 512) * 512;
    if (dataEnd > tarBuf.length || dataStart + paddedSize > tarBuf.length) {
      throw new Error('Truncated tar entry payload.');
    }
    const payload = tarBuf.subarray(dataStart, dataEnd);
    offset = dataStart + paddedSize;

    if (typeflag === 'g') {
      const globalAttrs = parsePaxRecords(payload);
      const rawComment = globalAttrs.comment || globalAttrs.commit || '';
      if (/^[0-9a-f]{40}$/i.test(rawComment.trim())) {
        commitSha = rawComment.trim().toLowerCase();
      }
      continue;
    }
    if (typeflag === 'x') {
      nextPax = parsePaxRecords(payload);
      continue;
    }
    if (typeflag === 'L') {
      nextLongName = readTarString(payload, 0, payload.length);
      continue;
    }
    if (typeflag === 'K') {
      continue;
    }

    const relPath = validateAndStripPluginPath(fullName);
    if (!relPath) {
      continue;
    }

    if (typeflag === '1' || typeflag === '2') {
      throw new Error(`Refusing symlink/hardlink in plugin tarball: "${relPath}"`);
    }
    if (typeflag === '5') {
      continue;
    }
    if (typeflag !== '0') {
      throw new Error(`Unsupported tar entry type "${typeflag}" for "${relPath}"`);
    }
    if (!isRuntimeRelPathAllowed(relPath)) {
      continue;
    }

    const lowerKey = relPath.toLowerCase();
    if (seenLowerFiles.has(lowerKey)) {
      throw new Error(`Duplicate or case-colliding archive entry: "${relPath}"`);
    }
    seenLowerFiles.add(lowerKey);

    filesExtracted += 1;
    if (filesExtracted > MAX_EXTRACTED_FILES) {
      throw new Error(`Too many extracted files (>${MAX_EXTRACTED_FILES}).`);
    }
    totalBytes += size;
    if (totalBytes > MAX_EXTRACTED_BYTES) {
      throw new Error(`Extracted update size exceeds ${MAX_EXTRACTED_BYTES} bytes.`);
    }

    const destPath = path.resolve(stagingDir, relPath);
    const stagingResolved = path.resolve(stagingDir);
    if (!destPath.startsWith(`${stagingResolved}${path.sep}`)) {
      throw new Error(`Staged path escaped staging root: "${relPath}"`);
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, payload, { flag: 'wx' });
  }

  return { filesExtracted, commit_sha: commitSha };
}

function assertNoSymlinksInTree(dirPath, rootLabel = dirPath) {
  let rootSt;
  try {
    rootSt = fs.lstatSync(dirPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  if (rootSt.isSymbolicLink()) {
    throw new Error(`Refusing symlink/junction in managed plugin tree: ${rootLabel}`);
  }
  if (!rootSt.isDirectory()) return;

  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing symlink/junction in managed plugin tree: ${full}`);
    }
    if (entry.isDirectory()) {
      assertNoSymlinksInTree(full, rootLabel);
    }
  }
}

/** Ensures the target install root and all managed runtime subdirectories contain zero symlinks. */
export function assertNoSymlinksInManagedTree(targetDir) {
  assertNotSymlink(targetDir);
  for (const item of ALL_RUNTIME_ITEMS) {
    assertNoSymlinksInTree(path.join(targetDir, item));
  }
  const uiDir = path.join(targetDir, 'ui');
  let uiSt = null;
  try {
    uiSt = fs.lstatSync(uiDir);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (uiSt) {
    if (uiSt.isSymbolicLink()) {
      throw new Error(`Refusing symlink/junction at managed ui directory: ${uiDir}`);
    }
    assertNoSymlinksInTree(path.join(uiDir, 'dist'));
  }
}

function findNodeModulesDir(dirPath) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules') {
      return path.join(dirPath, entry.name);
    }
    if (entry.isDirectory()) {
      const nested = findNodeModulesDir(path.join(dirPath, entry.name));
      if (nested) return nested;
    }
  }
  return null;
}

function readJsonStrict(filePath, label) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    throw new Error(`Missing required file in update package: ${label}`);
  }
  if (!st.isFile()) {
    throw new Error(`Required update file is not a regular file: ${label}`);
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function assertRegularFile(filePath, label) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    throw new Error(`Missing required file in update package: ${label}`);
  }
  if (!st.isFile() || st.size === 0) {
    throw new Error(`Missing or empty required runtime file: ${label}`);
  }
  return st;
}

function extractRelativeModuleSpecifiers(codeText) {
  const specs = [];
  const patterns = [
    /(?:import|export)\s+[^'"]*?\sfrom\s*['"](\.\.?\/[^'"]+)['"]/g,
    /import\s*['"](\.\.?\/[^'"]+)['"]/g,
    /import\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(codeText)) !== null) {
      specs.push(m[1]);
    }
  }
  return specs;
}

/**
 * Verifies entrypoints (`src/mcp-server.mjs`, `hooks/sync-config.mjs`) and every
 * statically referenced local ESM module in `stagingDir` exist and pass `node --check`.
 */
function verifyJsEntrypointsAndGraph(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const visited = new Set();
  const queue = [
    path.join(resolvedRoot, 'src', 'mcp-server.mjs'),
    path.join(resolvedRoot, 'hooks', 'sync-config.mjs'),
  ];

  while (queue.length > 0) {
    const filePath = path.resolve(queue.shift());
    if (visited.has(filePath)) continue;
    visited.add(filePath);

    if (!filePath.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`Static import escapes plugin root: ${filePath}`);
    }
    const relLabel = path.relative(resolvedRoot, filePath).replace(/\\/g, '/');
    assertRegularFile(filePath, relLabel);

    try {
      execFileSync(process.execPath, ['--check', filePath], {
        windowsHide: true,
        timeout: 5000,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (err) {
      const detail = err?.stderr ? String(err.stderr).trim() : err?.message || String(err);
      throw new Error(`ESM syntax check failed for ${relLabel}: ${detail}`);
    }

    const code = fs.readFileSync(filePath, 'utf8');
    for (const spec of extractRelativeModuleSpecifiers(code)) {
      const depPath = path.resolve(path.dirname(filePath), spec);
      if (!depPath.startsWith(`${resolvedRoot}${path.sep}`)) {
        throw new Error(`Static import "${spec}" in ${relLabel} escapes plugin root.`);
      }
      queue.push(depPath);
    }
  }
}

/**
 * Validates that a staged plugin snapshot contains all required codex-bridge runtime files,
 * valid ESM module graphs, size/skill invariants, zero symlinks/`node_modules`,
 * and satisfies strict SemVer progression rules.
 */
export function validateStagedPlugin(
  stagingDir,
  { currentDiskVersion = null, expectedVersion = null, requireNewer = true } = {}
) {
  assertNoSymlinksInManagedTree(stagingDir);
  if (findNodeModulesDir(stagingDir)) {
    throw new Error('Staged update unexpectedly contains node_modules.');
  }

  const manifest = readJsonStrict(path.join(stagingDir, 'plugin.json'), 'plugin.json');
  if (manifest?.name !== 'codex-bridge') {
    throw new Error(`Invalid plugin.json name "${manifest?.name}" in update package.`);
  }
  if (!parseSemver(manifest?.version)) {
    throw new Error(`Invalid SemVer version "${manifest?.version}" in update plugin.json.`);
  }
  const stagedVersion = manifest.version.trim();

  const mcpCfg = readJsonStrict(path.join(stagingDir, 'mcp_config.json'), 'mcp_config.json');
  if (!mcpCfg?.mcpServers?.cli) {
    throw new Error('Invalid mcp_config.json: missing mcpServers.cli definition.');
  }
  readJsonStrict(path.join(stagingDir, 'package.json'), 'package.json');
  readJsonStrict(path.join(stagingDir, 'hooks.json'), 'hooks.json');

  for (const rel of ['README.md', 'assets/logo.png', 'hooks/sync-config.mjs', 'src/mcp-server.mjs']) {
    assertRegularFile(path.join(stagingDir, rel), rel);
  }

  const rulesPath = path.join(stagingDir, 'rules', 'AGENTS.md');
  const rulesSt = assertRegularFile(rulesPath, 'rules/AGENTS.md');
  if (rulesSt.size >= MAX_RULES_BYTES) {
    throw new Error(
      `Invalid rules/AGENTS.md size (${rulesSt.size} bytes; must be < ${MAX_RULES_BYTES}).`
    );
  }

  const panelPath = path.join(stagingDir, 'ui', 'dist', 'panel.html');
  const panelSt = assertRegularFile(panelPath, 'ui/dist/panel.html');
  if (panelSt.size > MAX_UI_PANEL_BYTES) {
    throw new Error(`Invalid ui/dist/panel.html size (${panelSt.size} bytes).`);
  }
  const panelHtml = fs.readFileSync(panelPath, 'utf8').toLowerCase();
  if (!panelHtml.includes('<html') || !panelHtml.includes('</html>')) {
    throw new Error('Invalid ui/dist/panel.html: missing HTML envelope.');
  }

  for (const skill of BUNDLED_SKILLS) {
    assertRegularFile(
      path.join(stagingDir, 'skills', skill, 'SKILL.md'),
      `skills/${skill}/SKILL.md`
    );
  }

  verifyJsEntrypointsAndGraph(stagingDir);

  if (expectedVersion !== null) {
    if (!parseSemver(expectedVersion)) {
      throw new Error(`Invalid expected_version "${expectedVersion}".`);
    }
    if (currentDiskVersion !== null) {
      if (!parseSemver(currentDiskVersion)) {
        throw new Error(`Current installed plugin.json version is invalid SemVer: "${currentDiskVersion}".`);
      }
      if (compareSemver(stagedVersion, currentDiskVersion) < 0) {
        throw new Error(`Refusing downgrade from v${currentDiskVersion} to v${stagedVersion}.`);
      }
    }
    const cmpExp = compareSemver(stagedVersion, expectedVersion);
    if (cmpExp < 0) {
      throw new Error(
        `Downloaded tarball is still v${stagedVersion} (expected v${expectedVersion}); GitHub CDN may still be propagating.`
      );
    }
    if (cmpExp > 0) {
      throw new Error(
        `Downloaded tarball is v${stagedVersion}, which changed after check (expected v${expectedVersion}). Click Check update and confirm again.`
      );
    }
  }

  if (currentDiskVersion !== null) {
    if (!parseSemver(currentDiskVersion)) {
      throw new Error(`Current installed plugin.json version is invalid SemVer: "${currentDiskVersion}".`);
    }
    const cmpDisk = compareSemver(stagedVersion, currentDiskVersion);
    if (cmpDisk < 0) {
      throw new Error(`Refusing downgrade from v${currentDiskVersion} to v${stagedVersion}.`);
    }
    if (requireNewer && cmpDisk === 0) {
      throw new Error(`Package v${stagedVersion} is not newer than installed v${currentDiskVersion}.`);
    }
  }

  return { version: stagedVersion, manifest };
}

/** Inspects the target plugin directory to verify it is a valid non-source, non-symlink install. */
export function inspectUpdateTarget(env = process.env) {
  const targetDir = resolveTargetDir(env);
  let exists = false;
  let isSymlink = false;
  let symlinkInsideTree = false;
  try {
    const st = fs.lstatSync(targetDir);
    isSymlink = st.isSymbolicLink();
    exists = st.isDirectory();
  } catch {
    exists = false;
  }

  let sourceCheckoutBlocked = false;
  if (exists && !isSymlink) {
    for (const marker of ['.git', 'test', 'scripts', path.join('ui', 'src')]) {
      if (fs.existsSync(path.join(targetDir, marker))) {
        sourceCheckoutBlocked = true;
        break;
      }
    }
    try {
      assertNoSymlinksInManagedTree(targetDir);
    } catch {
      symlinkInsideTree = true;
    }
  }

  let validInstall = false;
  let diskVersion = null;
  if (exists && !isSymlink) {
    try {
      const manifestPath = path.join(targetDir, 'plugin.json');
      if (fs.existsSync(manifestPath) && !fs.lstatSync(manifestPath).isSymbolicLink()) {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (parsed?.name === 'codex-bridge') {
          validInstall = true;
          if (typeof parsed.version === 'string' && parseSemver(parsed.version)) {
            diskVersion = parsed.version.trim();
          }
        }
      }
    } catch {
      validInstall = false;
    }
  }

  return {
    target_dir: targetDir,
    exists,
    is_symlink: isSymlink || symlinkInsideTree,
    source_checkout_blocked: sourceCheckoutBlocked,
    valid_install: validInstall,
    disk_version: diskVersion,
    can_self_update: Boolean(
      validInstall && !isSymlink && !symlinkInsideTree && !sourceCheckoutBlocked
    ),
  };
}

/**
 * Returns 0ms synchronous update status combining on-disk manifest state and cached check results.
 */
export function getUpdateStatus({ env = process.env, runningVersion = null } = {}) {
  const target = inspectUpdateTarget(env);
  const { url: manifestUrl } = resolveManifestUrl(env);
  const cacheEntry = updateCache.get(getCacheKey(target.target_dir, manifestUrl)) || null;
  const effectiveRunning =
    typeof runningVersion === 'string' && parseSemver(runningVersion)
      ? runningVersion.trim()
      : target.disk_version || '0.4.1';

  const restartRequired = Boolean(
    target.disk_version &&
      effectiveRunning &&
      compareSemver(target.disk_version, effectiveRunning) > 0
  );

  const latestVersion = cacheEntry?.latest_version ?? null;
  const updateAvailable = Boolean(
    !restartRequired &&
      latestVersion &&
      target.disk_version &&
      compareSemver(latestVersion, target.disk_version) > 0
  );

  return {
    running_version: effectiveRunning,
    disk_version: target.disk_version,
    restart_required: restartRequired,
    can_self_update: target.can_self_update,
    source_checkout_blocked: target.source_checkout_blocked,
    repo_url: UPDATE_REPO_URL,
    checked_at_ms: cacheEntry?.checked_at_ms ?? null,
    latest_version: latestVersion,
    update_available: updateAvailable,
    last_error: cacheEntry?.last_error ?? null,
  };
}

/**
 * Checks remote `plugin.json` for a newer SemVer release, using a 1-hour in-memory cache
 * unless `forceRefresh` is true. Never throws on network or parse errors.
 */
export async function checkForUpdates({
  env = process.env,
  runningVersion = null,
  forceRefresh = false,
} = {}) {
  const target = inspectUpdateTarget(env);
  const { url: manifestUrl, usingTestOverride } = resolveManifestUrl(env);
  const key = getCacheKey(target.target_dir, manifestUrl);
  const existing = updateCache.get(key) || null;
  const now = Date.now();

  if (
    !forceRefresh &&
    existing &&
    !existing.last_error &&
    existing.checked_at_ms &&
    now - existing.checked_at_ms < UPDATE_CACHE_TTL_MS
  ) {
    return {
      ok: true,
      cached: true,
      ...getUpdateStatus({ env, runningVersion }),
    };
  }

  try {
    const buf = await safeFetchBuffer(manifestUrl, {
      env,
      allowTestHttp: usingTestOverride,
      timeoutMs: MANIFEST_TIMEOUT_MS,
      maxBytes: MAX_MANIFEST_BYTES,
    });
    let parsed;
    try {
      parsed = JSON.parse(buf.toString('utf8'));
    } catch (err) {
      throw new Error(
        `Invalid remote plugin.json: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (parsed?.name !== 'codex-bridge' || !parseSemver(parsed?.version)) {
      throw new Error('Remote plugin.json has invalid plugin name or version.');
    }

    updateCache.set(key, {
      checked_at_ms: now,
      latest_version: parsed.version.trim(),
      last_error: null,
    });
    return {
      ok: true,
      cached: false,
      ...getUpdateStatus({ env, runningVersion }),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    updateCache.set(key, {
      checked_at_ms: now,
      latest_version: existing?.latest_version ?? null,
      last_error: message,
    });
    return {
      ok: false,
      cached: false,
      error: message,
      ...getUpdateStatus({ env, runningVersion }),
    };
  }
}

function syncSleepMs(ms) {
  if (ms <= 0) return;
  try {
    const buf = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(buf, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // spin fallback
    }
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function getTargetKeyHash(targetDir) {
  return crypto.createHash('sha256').update(canonicalizePath(targetDir)).digest('hex').slice(0, 12);
}

function acquireUpdateLock(workDir, targetDir) {
  fs.mkdirSync(workDir, { recursive: true });
  const lockPath = path.join(workDir, `update-${getTargetKeyHash(targetDir)}.lock`);
  const token = crypto.randomBytes(16).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    created_at_ms: Date.now(),
  });

  const tryOpen = () => {
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, payload, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    tryOpen();
    return { lockPath, token };
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    let stale = false;
    try {
      const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const age = Date.now() - Number(raw?.created_at_ms || 0);
      if (Number.isFinite(age) && age > LOCK_STALE_MS && !isPidAlive(Number(raw?.pid))) {
        stale = true;
      }
    } catch {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        stale = true;
      }
    }
    if (!stale) {
      throw new Error('Another codex-bridge update is already in progress.');
    }

    // Atomically claim the stale lock via rename so two concurrent callers cannot unlink each other's new lock.
    const claimPath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(lockPath, claimPath);
    } catch {
      throw new Error('Another codex-bridge update is already in progress.');
    }
    fs.rmSync(claimPath, { force: true });
    tryOpen();
    return { lockPath, token };
  }
}

function releaseUpdateLock({ lockPath, token }) {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (raw?.token !== token) {
      return;
    }
  } catch {
    return;
  }
  fs.rmSync(lockPath, { force: true });
}

function writeBufferAtomicSync(filePath, buffer) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  assertNotSymlink(filePath);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const retryDelays = [15, 30, 60];
  try {
    fs.writeFileSync(tmpPath, buffer);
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
      // ignore cleanup error
    }
    throw err;
  }
}

function listFilesRecursiveNoLinks(dirPath, prefix = '') {
  const files = [];
  let st;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return files;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink/junction in managed plugin tree: ${dirPath}`);
  }
  if (!st.isDirectory()) return files;

  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing symlink/junction in managed plugin tree: ${full}`);
    }
    if (entry.isDirectory()) {
      files.push(...listFilesRecursiveNoLinks(full, rel));
    } else if (entry.isFile()) {
      files.push({ rel, full });
    }
  }
  return files;
}

function buildJournalMap(srcRoot, dstRoot) {
  const srcFiles = new Map();
  for (const relRoot of [...SYNC_ROOT_FILES, 'plugin.json']) {
    const p = path.join(srcRoot, relRoot);
    if (fs.existsSync(p)) {
      srcFiles.set(relRoot, p);
    }
  }
  for (const dirName of SYNC_DIRS) {
    for (const f of listFilesRecursiveNoLinks(path.join(srcRoot, dirName), dirName)) {
      srcFiles.set(f.rel, f.full);
    }
  }
  for (const f of listFilesRecursiveNoLinks(path.join(srcRoot, 'ui', 'dist'), 'ui/dist')) {
    srcFiles.set(f.rel, f.full);
  }

  const dstFiles = new Map();
  for (const relRoot of [...SYNC_ROOT_FILES, 'plugin.json']) {
    const p = path.join(dstRoot, relRoot);
    let st = null;
    try {
      st = fs.lstatSync(p);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (st) {
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink/junction at target file: ${p}`);
      }
      if (st.isFile()) dstFiles.set(relRoot, p);
    }
  }
  for (const dirName of SYNC_DIRS) {
    for (const f of listFilesRecursiveNoLinks(path.join(dstRoot, dirName), dirName)) {
      dstFiles.set(f.rel, f.full);
    }
  }
  for (const f of listFilesRecursiveNoLinks(path.join(dstRoot, 'ui', 'dist'), 'ui/dist')) {
    dstFiles.set(f.rel, f.full);
  }

  return { srcFiles, dstFiles };
}

function saveBackupForReplacedAndDeleted(dstFiles, backupDir) {
  fs.mkdirSync(backupDir, { recursive: true });
  for (const [rel, full] of dstFiles.entries()) {
    const dstBackup = path.join(backupDir, rel);
    fs.mkdirSync(path.dirname(dstBackup), { recursive: true });
    fs.writeFileSync(dstBackup, fs.readFileSync(full));
  }
}

function pruneEmptyDirsUnder(dirPath) {
  let st;
  try {
    st = fs.lstatSync(dirPath);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      pruneEmptyDirsUnder(path.join(dirPath, entry.name));
    }
  }
  if (fs.readdirSync(dirPath).length === 0) {
    fs.rmdirSync(dirPath);
  }
}

async function applyJournaledMutations({
  srcFiles,
  dstFiles,
  targetDir,
  onBeforeFileWrite,
  journal,
}) {
  // Ordered writes: non-manifest files first, `plugin.json` last, obsolete deletions at the end before `plugin.json`.
  const orderedSrcEntries = [];
  for (const [rel, srcFull] of srcFiles.entries()) {
    if (rel !== 'plugin.json') {
      orderedSrcEntries.push([rel, srcFull]);
    }
  }
  const toDelete = [];
  for (const [rel] of dstFiles.entries()) {
    if (!srcFiles.has(rel)) {
      toDelete.push(rel);
    }
  }
  if (srcFiles.has('plugin.json')) {
    orderedSrcEntries.push(['plugin.json', srcFiles.get('plugin.json')]);
  }

  // Prune any unexpected entries inside `ui/` other than `dist` before writing `ui/dist/*`
  const dstUiDir = path.join(targetDir, 'ui');
  if (fs.existsSync(dstUiDir)) {
    const uiSt = fs.lstatSync(dstUiDir);
    if (uiSt.isSymbolicLink()) {
      throw new Error(`Refusing symlink/junction at ${dstUiDir}`);
    }
    if (!uiSt.isDirectory()) {
      throw new Error(`Expected directory at ${dstUiDir}`);
    }
    for (const entry of fs.readdirSync(dstUiDir, { withFileTypes: true })) {
      if (entry.name !== 'dist') {
        fs.rmSync(path.join(dstUiDir, entry.name), { recursive: true, force: true });
      }
    }
  }

  for (let i = 0; i < orderedSrcEntries.length; i += 1) {
    const [rel, srcFull] = orderedSrcEntries[i];
    if (rel === 'plugin.json') {
      // Delete obsolete files strictly before promoting `plugin.json`
      for (const delRel of toDelete) {
        const delPath = path.join(targetDir, delRel);
        assertNotSymlink(delPath);
        if (fs.existsSync(delPath)) {
          fs.rmSync(delPath, { force: true });
          journal.deleted.push(delRel);
        }
      }
      for (const dirName of SYNC_DIRS) {
        pruneEmptyDirsUnder(path.join(targetDir, dirName));
      }
    }

    if (typeof onBeforeFileWrite === 'function') {
      await onBeforeFileWrite(rel);
    }

    const dstPath = path.join(targetDir, rel);
    const srcBytes = fs.readFileSync(srcFull);
    const existed = dstFiles.has(rel);
    if (existed && rel !== 'plugin.json') {
      try {
        if (fs.readFileSync(dstPath).equals(srcBytes)) {
          continue;
        }
      } catch {
        // Proceed with atomic write if read fails.
      }
    }
    writeBufferAtomicSync(dstPath, srcBytes);
    if (existed) {
      journal.overwritten.push(rel);
    } else {
      journal.added.push(rel);
    }
  }
}

function rollbackJournaledMutations(journal, backupDir, targetDir) {
  assertNoSymlinksInManagedTree(targetDir);

  for (const addedRel of journal.added) {
    const p = path.join(targetDir, addedRel);
    assertNotSymlink(p);
    fs.rmSync(p, { force: true });
  }
  for (const dirName of [...SYNC_DIRS, 'ui']) {
    pruneEmptyDirsUnder(path.join(targetDir, dirName));
  }

  const toRestore = new Set([...journal.overwritten, ...journal.deleted]);
  for (const rel of toRestore) {
    const backupFile = path.join(backupDir, rel);
    if (!fs.existsSync(backupFile)) {
      throw new Error(`Missing backup snapshot for "${rel}"`);
    }
    const dstPath = path.join(targetDir, rel);
    assertNotSymlink(dstPath);
    writeBufferAtomicSync(dstPath, fs.readFileSync(backupFile));
  }
}

/**
 * Downloads, stages, validates, and atomically applies a codex-bridge update from GitHub
 * (or test HTTP mock) using journaled selective rollback on failure.
 */
export async function applyUpdate({
  env = process.env,
  runningVersion = null,
  expectedVersion = null,
  confirmed = false,
  jobManager = null,
  onBeforeFileWrite = null,
} = {}) {
  if (confirmed !== true) {
    throw new Error('Update apply requires explicit confirmation ("confirmed": true).');
  }
  if (isVaultSwitchActive()) {
    throw new Error('Cannot apply update while an auth vault switch is active.');
  }
  if (jobManager && typeof jobManager.listJobs === 'function') {
    const busyJobs = jobManager
      .listJobs()
      .filter((j) => j.status === 'running' || j.status === 'cancel_failed');
    if (busyJobs.length > 0) {
      throw new Error(
        `Cannot apply update while ${busyJobs.length} Codex job(s) are still running.`
      );
    }
  }

  const target = inspectUpdateTarget(env);
  if (target.is_symlink) {
    throw new Error('Refusing self-update: symlink/junction detected in plugin directory tree.');
  }
  if (target.source_checkout_blocked) {
    throw new Error(
      'Refusing self-update on a source checkout directory. Run `git pull` and `npm --prefix plugins/codex-bridge run install:plugin` instead.'
    );
  }
  if (!target.valid_install || !target.can_self_update) {
    throw new Error('Target directory is not a valid updatable codex-bridge installation.');
  }
  if (!target.disk_version) {
    throw new Error('Installed plugin.json has missing or invalid SemVer version.');
  }
  if (expectedVersion !== null && !parseSemver(expectedVersion)) {
    throw new Error(`Invalid expected_version "${expectedVersion}".`);
  }

  const workDir = resolveWorkDir(env);
  const lockHandle = acquireUpdateLock(workDir, target.target_dir);
  const suffix = `${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
  const stagingDir = path.join(workDir, `staging-${suffix}`);
  const backupDir = path.join(workDir, `backup-${suffix}`);
  const journalPath = path.join(workDir, `journal-${getTargetKeyHash(target.target_dir)}.json`);
  let keepBackup = false;

  try {
    if (fs.existsSync(journalPath)) {
      let prevJournal;
      try {
        prevJournal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
      } catch {
        throw new Error(
          `Found corrupt interrupted update journal at ${journalPath}; reinstall cleanly via install.mjs.`
        );
      }
      if (!prevJournal?.backup_dir || !fs.existsSync(prevJournal.backup_dir)) {
        throw new Error(
          `Found interrupted update journal without backup directory at ${journalPath}; reinstall cleanly via install.mjs.`
        );
      }
      rollbackJournaledMutations(prevJournal, prevJournal.backup_dir, target.target_dir);
      fs.rmSync(prevJournal.backup_dir, { recursive: true, force: true });
      fs.rmSync(journalPath, { force: true });
      const refreshedTarget = inspectUpdateTarget(env);
      if (!refreshedTarget.can_self_update || !refreshedTarget.disk_version) {
        throw new Error('Recovered interrupted update, but target installation state is invalid.');
      }
      target.disk_version = refreshedTarget.disk_version;
    }

    const { url: tarballUrl, usingTestOverride } = resolveTarballUrl(env);
    const gzBuffer = await safeFetchBuffer(tarballUrl, {
      env,
      allowTestHttp: usingTestOverride,
      timeoutMs: TARBALL_TIMEOUT_MS,
      maxBytes: MAX_TARBALL_BYTES,
    });
    const tarballSha256 = crypto.createHash('sha256').update(gzBuffer).digest('hex');
    const { commit_sha } = extractPluginFromTarGz(gzBuffer, stagingDir);
    const staged = validateStagedPlugin(stagingDir, {
      currentDiskVersion: target.disk_version,
      expectedVersion,
      requireNewer: true,
    });

    // Re-check admission gates right before mutating disk!
    if (isVaultSwitchActive()) {
      throw new Error('Cannot apply update: auth vault switch started during download.');
    }
    if (jobManager && typeof jobManager.listJobs === 'function') {
      const busyJobs = jobManager
        .listJobs()
        .filter((j) => j.status === 'running' || j.status === 'cancel_failed');
      if (busyJobs.length > 0) {
        throw new Error(
          `Cannot apply update: ${busyJobs.length} Codex job(s) started during download.`
        );
      }
    }

    assertNoSymlinksInManagedTree(target.target_dir);
    const { srcFiles, dstFiles } = buildJournalMap(stagingDir, target.target_dir);
    saveBackupForReplacedAndDeleted(dstFiles, backupDir);

    const journal = {
      status: 'applying',
      target_dir: target.target_dir,
      backup_dir: backupDir,
      previous_version: target.disk_version,
      target_version: staged.version,
      overwritten: [],
      added: [],
      deleted: [],
    };
    fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2), 'utf8');

    setUpdateApplyActive(true);
    try {
      await applyJournaledMutations({
        srcFiles,
        dstFiles,
        targetDir: target.target_dir,
        onBeforeFileWrite,
        journal,
      });
      validateStagedPlugin(target.target_dir, {
        currentDiskVersion: target.disk_version,
        requireNewer: true,
      });
      fs.rmSync(journalPath, { force: true });
    } catch (applyErr) {
      let rollbackStatus = 'rolled back cleanly';
      try {
        rollbackJournaledMutations(journal, backupDir, target.target_dir);
        fs.rmSync(journalPath, { force: true });
      } catch (rbErr) {
        keepBackup = true;
        rollbackStatus = `rollback failed (${rbErr instanceof Error ? rbErr.message : String(rbErr)}) — backup preserved at ${backupDir}`;
      }
      throw new Error(
        `Update failed (${applyErr instanceof Error ? applyErr.message : String(applyErr)}); ${rollbackStatus}.`
      );
    } finally {
      setUpdateApplyActive(false);
    }

    const { url: manifestUrl } = resolveManifestUrl(env);
    updateCache.set(getCacheKey(target.target_dir, manifestUrl), {
      checked_at_ms: Date.now(),
      latest_version: staged.version,
      last_error: null,
    });

    const update = getUpdateStatus({ env, runningVersion });
    return {
      ok: true,
      previous_version: target.disk_version,
      updated_version: staged.version,
      commit_sha,
      tarball_sha256: tarballSha256,
      restart_required: true,
      update,
    };
  } finally {
    try {
      releaseUpdateLock(lockHandle);
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      if (!keepBackup) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    }
  }
}
