import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getBridgeDataDir, writeJsonAtomicSync } from '../src/config.mjs';
import {
  MODE_SUMMARIES,
  formatWorkflowLine,
  isDefaultOrchestratorConfig,
  loadOrchestratorConfig,
} from '../src/orchestrator-config.mjs';
import { evaluateQuotaGuard, syncAuthFingerprint } from '../src/runtime-state.mjs';

const FALLBACK_MAX_FILES = 50;
const FALLBACK_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function resolveSigFilePath(input, env) {
  const artifactDir =
    typeof input?.artifactDirectoryPath === 'string' ? input.artifactDirectoryPath.trim() : '';
  if (artifactDir) {
    return path.join(artifactDir, 'scratch', 'codex-bridge-sync.sig');
  }
  const cid =
    typeof input?.conversationId === 'string' && input.conversationId.trim()
      ? input.conversationId.trim().replace(/[^a-zA-Z0-9._-]/g, '_')
      : 'default';
  const hookSyncDir = path.join(getBridgeDataDir(env), 'hook-sync');
  pruneFallbackSigDir(hookSyncDir);
  return path.join(hookSyncDir, `${cid}.sig`);
}

function pruneFallbackSigDir(dir) {
  try {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    if (entries.length <= FALLBACK_MAX_FILES) return;
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.sig')) continue;
      const full = path.join(dir, entry.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > FALLBACK_MAX_AGE_MS) {
          fs.rmSync(full, { force: true });
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
}

function readPreviousSig(sigPath) {
  try {
    if (!fs.existsSync(sigPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(sigPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && typeof parsed.sig === 'string') {
      return parsed;
    }
  } catch {
    // ignore corrupt sig
  }
  return null;
}

/**
 * Computes the strict `PreInvocationHookResult` JSON object from parsed hook stdin.
 * Pure local filesystem reads only (< 30ms); always fails open returning `{}`.
 */
export function runSyncHook(input, env = process.env) {
  try {
    const invNum = Number(input?.invocationNum ?? 0);
    if (Number.isFinite(invNum) && invNum > 0) {
      return {};
    }

    const { config } = loadOrchestratorConfig(env);
    const authSync = syncAuthFingerprint(env);
    const guard = evaluateQuotaGuard({
      config,
      runtimeState: authSync.state,
      authFingerprint: authSync.authFingerprint,
    });

    const sig = [
      config.mode,
      config.default_profile,
      `${config.profiles.fast.model}:${config.profiles.fast.reasoning_effort}`,
      `${config.profiles.deep.model}:${config.profiles.deep.reasoning_effort}`,
      `${config.workflow?.design || ''}/${config.workflow?.code || ''}/${config.workflow?.verify || ''}`,
      guard.quotaState,
      authSync.authFingerprint,
    ].join('|');

    const sigPath = resolveSigFilePath(input, env);
    const prev = readPreviousSig(sigPath);
    if (prev && prev.sig === sig) {
      return {};
    }

    writeJsonAtomicSync(sigPath, {
      sig,
      quotaState: guard.quotaState,
      updatedAt: Date.now(),
    });

    // Stay silent on the initial turn when everything is in pure default state.
    if (!prev && isDefaultOrchestratorConfig(config) && guard.quotaState === 'ok') {
      return {};
    }

    const lines = [
      `[codex-bridge state] mode=${config.mode} | default=${config.default_profile} | fast=${config.profiles.fast.model}(${config.profiles.fast.reasoning_effort}) | deep=${config.profiles.deep.model}(${config.profiles.deep.reasoning_effort}) | quota=${guard.quotaState}`,
      `${formatWorkflowLine(config.workflow)} | ${MODE_SUMMARIES[config.mode] || MODE_SUMMARIES.peer}`,
    ];

    if (guard.quotaState === 'limited') {
      lines.push(
        'Quota Alert: Codex quota is currently limited on the signed-in account; work solo in AGY or ask user to switch Codex account. Latest explicit user action wins.'
      );
    } else if (
      (prev && prev.quotaState === 'limited') ||
      (authSync.switched && authSync.hadQuotaLatch)
    ) {
      lines.push(
        'Quota Recovered: Codex account switched and quota is available again. Latest explicit user action (slash skill or UI panel) wins.'
      );
    } else {
      lines.push(
        'Precedence: Latest explicit user action (slash skill or UI panel) wins for this conversation.'
      );
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: lines.join('\n'),
          },
        },
      ],
    };
  } catch {
    return {};
  }
}

function readAllStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      raw += chunk;
    });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', () => resolve(raw));
  });
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
})();

if (isEntrypoint) {
  readAllStdin()
    .then((raw) => {
      let parsed = {};
      try {
        parsed = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        parsed = {};
      }
      process.stdout.write(`${JSON.stringify(runSyncHook(parsed, process.env))}\n`, 'utf8');
    })
    .catch(() => {
      process.stdout.write('{}\n', 'utf8');
    });
}
