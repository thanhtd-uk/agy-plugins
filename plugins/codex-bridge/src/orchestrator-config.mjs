import fs from 'node:fs';
import path from 'node:path';
import {
  ALLOWED_PROFILES,
  DEFAULT_DEEP_EFFORT,
  DEFAULT_DEEP_MODEL,
  DEFAULT_FAST_EFFORT,
  DEFAULT_FAST_MODEL,
  DEFAULT_PROFILE,
  getCodexHome,
  getConfigPath,
  writeJsonAtomicSync,
} from './config.mjs';

export const ORCHESTRATION_MODES = [
  'agy-only',
  'peer',
  'codex-offload',
  'review-only',
  'rescue-only',
];

export const UI_LANGUAGES = ['auto', 'vi', 'en'];
export const INHERIT_SENTINEL = 'inherit';

export const WORKFLOW_DESIGN_OPTIONS = ['auto', 'agy', 'agy_plus_astra'];
export const WORKFLOW_CODE_OPTIONS = ['agy', 'split_sol', 'codex_offload'];
export const WORKFLOW_VERIFY_OPTIONS = [
  'auto',
  'tests_only',
  'tests_plus_review_fast',
  'tests_plus_review_deep',
];

export const MODE_DEFAULT_WORKFLOWS = {
  'agy-only': { design: 'agy', code: 'agy', verify: 'tests_only' },
  peer: { design: 'auto', code: 'agy', verify: 'auto' },
  'codex-offload': { design: 'agy', code: 'codex_offload', verify: 'tests_plus_review_fast' },
  'review-only': { design: 'agy', code: 'agy', verify: 'tests_plus_review_fast' },
  'rescue-only': { design: 'agy', code: 'agy', verify: 'tests_only' },
};

export const PEER_FLOW_PRESETS = {
  auto: { design: 'auto', code: 'agy', verify: 'auto' },
  '2a': { design: 'agy_plus_astra', code: 'agy', verify: 'tests_plus_review_deep' },
  '2b': { design: 'agy_plus_astra', code: 'split_sol', verify: 'tests_plus_review_deep' },
};

const DESIGN_LABELS = {
  auto: 'Auto(AGY decides)',
  agy: 'AGY',
  agy_plus_astra: 'AGY+Astra(deep)',
};

const CODE_LABELS = {
  agy: 'AGY',
  split_sol: 'AGY+Sol(fast) split',
  codex_offload: 'CodexOffload',
};

const VERIFY_LABELS = {
  auto: 'Auto(AGY decides)',
  tests_only: 'Tests',
  tests_plus_review_fast: 'Tests+CodexReview(fast)',
  tests_plus_review_deep: 'Tests+CodexReview(deep)',
};

/** Formats the 3-stage workflow flow into a concise 1-line prompt summary. */
export function formatWorkflowLine(workflow) {
  const wf = workflow || MODE_DEFAULT_WORKFLOWS.peer;
  const d = DESIGN_LABELS[wf.design] || DESIGN_LABELS.auto;
  const c = CODE_LABELS[wf.code] || CODE_LABELS.agy;
  const v = VERIFY_LABELS[wf.verify] || VERIFY_LABELS.auto;
  return `Flow: Design[${d}] -> Code[${c}] -> Verify[${v}]`;
}

export const MODE_SUMMARIES = {
  'agy-only': 'AGY works 100% solo; do not call Codex unless the user explicitly asks in that turn.',
  peer: 'Natural peer mode: AGY decides when to call Codex (fast for routine reviews/subtasks, deep/Astra only for complex architecture or hard bugs).',
  'codex-offload': 'Delegate implementation, refactors, tests, and reviews to Codex; AGY plans, verifies tests, and checks git diff.',
  'review-only': 'AGY implements and tests; use Codex read-only codex_review after substantial changes.',
  'rescue-only': 'AGY works solo first; call Codex only after 2 failed build/test attempts or on a stubborn root cause.',
};

const MODEL_SLUG_RE = /^[a-zA-Z0-9._:/-]{1,100}$/;
const EFFORT_SLUG_RE = /^[a-z0-9_-]{1,24}$/i;

export function createDefaultOrchestratorConfig() {
  return {
    version: 1,
    mode: 'peer',
    default_profile: DEFAULT_PROFILE,
    profiles: {
      fast: { model: DEFAULT_FAST_MODEL, reasoning_effort: DEFAULT_FAST_EFFORT },
      deep: { model: DEFAULT_DEEP_MODEL, reasoning_effort: DEFAULT_DEEP_EFFORT },
    },
    quota_policy: {
      auto_guard: true,
      min_five_hour_remaining_pct: 10,
      min_weekly_remaining_pct: 5,
      auto_fallback_to_agy: true,
      warn_threshold_pct: 20,
    },
    workflow: { ...MODE_DEFAULT_WORKFLOWS.peer },
    ui: {
      language: 'auto',
    },
  };
}

/** Normalizes a model setting: `""` or `"inherit"` resolves to `"inherit"` sentinel. */
export function normalizeModelSetting(value, label = 'model') {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${label}: must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === INHERIT_SENTINEL) {
    return INHERIT_SENTINEL;
  }
  if (!MODEL_SLUG_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} slug: "${trimmed}".`);
  }
  return trimmed;
}

/** Normalizes a reasoning_effort setting: `""` or `"inherit"` resolves to `"inherit"` sentinel. */
export function normalizeEffortSetting(value, label = 'reasoning_effort') {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${label}: must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === INHERIT_SENTINEL) {
    return INHERIT_SENTINEL;
  }
  if (!EFFORT_SLUG_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} slug: "${trimmed}".`);
  }
  return trimmed;
}

function clampPct(val, fallback, label) {
  if (val === undefined || val === null) return fallback;
  const num = Number(val);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid ${label}: must be a finite number between 0 and 100.`);
  }
  return Math.round(Math.min(Math.max(num, 0), 100));
}

function normalizeBoolean(val, fallback, label) {
  if (val === undefined || val === null) return fallback;
  if (typeof val !== 'boolean') {
    throw new Error(`Invalid ${label}: must be a boolean.`);
  }
  return val;
}

/** Merges and validates a partial or full orchestrator config object onto `baseConfig`. */
export function validateAndNormalizeConfig(raw, baseConfig = createDefaultOrchestratorConfig()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Config payload must be a JSON object.');
  }
  const base = createDefaultOrchestratorConfig();
  const seed = {
    version: 1,
    mode: baseConfig?.mode ?? base.mode,
    default_profile: baseConfig?.default_profile ?? base.default_profile,
    profiles: {
      fast: { ...base.profiles.fast, ...(baseConfig?.profiles?.fast || {}) },
      deep: { ...base.profiles.deep, ...(baseConfig?.profiles?.deep || {}) },
    },
    quota_policy: { ...base.quota_policy, ...(baseConfig?.quota_policy || {}) },
    workflow: {
      ...(MODE_DEFAULT_WORKFLOWS[baseConfig?.mode] || base.workflow),
      ...(baseConfig?.workflow || {}),
    },
    ui: { ...base.ui, ...(baseConfig?.ui || {}) },
  };

  let mode = seed.mode;
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || !ORCHESTRATION_MODES.includes(raw.mode.trim())) {
      throw new Error(
        `Invalid "mode": "${raw.mode}". Allowed values: ${ORCHESTRATION_MODES.join(', ')}.`
      );
    }
    mode = raw.mode.trim();
  }

  let default_profile = seed.default_profile;
  if (raw.default_profile !== undefined) {
    if (typeof raw.default_profile !== 'string') {
      throw new Error('Invalid "default_profile": must be "fast" or "deep".');
    }
    const normalized = raw.default_profile.trim().toLowerCase();
    if (!ALLOWED_PROFILES.has(normalized)) {
      throw new Error(`Invalid "default_profile": "${raw.default_profile}". Allowed: fast, deep.`);
    }
    default_profile = normalized;
  }

  const profiles = {
    fast: { ...seed.profiles.fast },
    deep: { ...seed.profiles.deep },
  };
  if (raw.profiles !== undefined) {
    if (!raw.profiles || typeof raw.profiles !== 'object' || Array.isArray(raw.profiles)) {
      throw new Error('Invalid "profiles": must be an object.');
    }
    for (const tier of ['fast', 'deep']) {
      const incoming = raw.profiles[tier];
      if (incoming === undefined) continue;
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        throw new Error(`Invalid "profiles.${tier}": must be an object.`);
      }
      if (incoming.model !== undefined) {
        profiles[tier].model = normalizeModelSetting(incoming.model, `profiles.${tier}.model`);
      }
      if (incoming.reasoning_effort !== undefined) {
        profiles[tier].reasoning_effort = normalizeEffortSetting(
          incoming.reasoning_effort,
          `profiles.${tier}.reasoning_effort`
        );
      }
    }
  }

  const qpIn = raw.quota_policy;
  if (qpIn !== undefined && (!qpIn || typeof qpIn !== 'object' || Array.isArray(qpIn))) {
    throw new Error('Invalid "quota_policy": must be an object.');
  }
  const quota_policy = {
    auto_guard: normalizeBoolean(qpIn?.auto_guard, seed.quota_policy.auto_guard, 'quota_policy.auto_guard'),
    min_five_hour_remaining_pct: clampPct(
      qpIn?.min_five_hour_remaining_pct,
      seed.quota_policy.min_five_hour_remaining_pct,
      'quota_policy.min_five_hour_remaining_pct'
    ),
    min_weekly_remaining_pct: clampPct(
      qpIn?.min_weekly_remaining_pct,
      seed.quota_policy.min_weekly_remaining_pct,
      'quota_policy.min_weekly_remaining_pct'
    ),
    auto_fallback_to_agy: normalizeBoolean(
      qpIn?.auto_fallback_to_agy,
      seed.quota_policy.auto_fallback_to_agy,
      'quota_policy.auto_fallback_to_agy'
    ),
    warn_threshold_pct: clampPct(
      qpIn?.warn_threshold_pct,
      seed.quota_policy.warn_threshold_pct,
      'quota_policy.warn_threshold_pct'
    ),
  };

  const uiIn = raw.ui;
  if (uiIn !== undefined && (!uiIn || typeof uiIn !== 'object' || Array.isArray(uiIn))) {
    throw new Error('Invalid "ui": must be an object.');
  }
  let language = seed.ui.language;
  if (uiIn?.language !== undefined) {
    if (typeof uiIn.language !== 'string' || !UI_LANGUAGES.includes(uiIn.language.trim())) {
      throw new Error(`Invalid "ui.language": allowed values are ${UI_LANGUAGES.join(', ')}.`);
    }
    language = uiIn.language.trim();
  }

  const wfIn = raw.workflow;
  if (wfIn !== undefined && (!wfIn || typeof wfIn !== 'object' || Array.isArray(wfIn))) {
    throw new Error('Invalid "workflow": must be an object.');
  }
  const modeChangedWithoutWorkflow =
    raw.mode !== undefined && mode !== seed.mode && wfIn === undefined;
  const wfSeed = modeChangedWithoutWorkflow
    ? { ...MODE_DEFAULT_WORKFLOWS[mode] }
    : { ...seed.workflow };

  const workflow = {
    design: wfSeed.design,
    code: wfSeed.code,
    verify: wfSeed.verify,
  };
  if (wfIn?.design !== undefined) {
    if (typeof wfIn.design !== 'string' || !WORKFLOW_DESIGN_OPTIONS.includes(wfIn.design.trim())) {
      throw new Error(
        `Invalid "workflow.design": allowed values are ${WORKFLOW_DESIGN_OPTIONS.join(', ')}.`
      );
    }
    workflow.design = wfIn.design.trim();
  }
  if (wfIn?.code !== undefined) {
    if (typeof wfIn.code !== 'string' || !WORKFLOW_CODE_OPTIONS.includes(wfIn.code.trim())) {
      throw new Error(
        `Invalid "workflow.code": allowed values are ${WORKFLOW_CODE_OPTIONS.join(', ')}.`
      );
    }
    workflow.code = wfIn.code.trim();
  }
  if (wfIn?.verify !== undefined) {
    if (typeof wfIn.verify !== 'string' || !WORKFLOW_VERIFY_OPTIONS.includes(wfIn.verify.trim())) {
      throw new Error(
        `Invalid "workflow.verify": allowed values are ${WORKFLOW_VERIFY_OPTIONS.join(', ')}.`
      );
    }
    workflow.verify = wfIn.verify.trim();
  }

  return {
    version: 1,
    mode,
    default_profile,
    profiles,
    quota_policy,
    workflow,
    ui: { language },
  };
}

/** Loads orchestrator config from disk, returning defaults cleanly if missing or isolated. */
export function loadOrchestratorConfig(env = process.env) {
  const configPath = getConfigPath(env);
  if (!configPath || !fs.existsSync(configPath)) {
    return {
      config: createDefaultOrchestratorConfig(),
      hasUserConfig: false,
      configPath,
    };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return {
      config: validateAndNormalizeConfig(raw),
      hasUserConfig: true,
      configPath,
    };
  } catch {
    return {
      config: createDefaultOrchestratorConfig(),
      hasUserConfig: false,
      configPath,
    };
  }
}

/** Merges `patch` into persisted config.json and writes atomically. */
export function saveOrchestratorConfig(patch, env = process.env) {
  const { config: current, configPath } = loadOrchestratorConfig(env);
  if (!configPath) {
    throw new Error('Cannot persist codex-bridge config in isolated environment without CODEX_BRIDGE_CONFIG_PATH.');
  }
  const next = validateAndNormalizeConfig(patch, current);
  writeJsonAtomicSync(configPath, next);
  return next;
}

/** Resets config.json back to clean v0.3.0 defaults atomically. */
export function resetOrchestratorConfig(env = process.env) {
  const configPath = getConfigPath(env);
  if (!configPath) {
    throw new Error('Cannot reset codex-bridge config in isolated environment without CODEX_BRIDGE_CONFIG_PATH.');
  }
  const next = createDefaultOrchestratorConfig();
  writeJsonAtomicSync(configPath, next);
  return next;
}

/** Returns true when mode & profile settings match built-in defaults (`peer`, default models/efforts). */
export function isDefaultOrchestratorConfig(config) {
  const def = createDefaultOrchestratorConfig();
  return (
    config?.mode === def.mode &&
    config?.default_profile === def.default_profile &&
    config?.profiles?.fast?.model === def.profiles.fast.model &&
    config?.profiles?.fast?.reasoning_effort === def.profiles.fast.reasoning_effort &&
    config?.profiles?.deep?.model === def.profiles.deep.model &&
    config?.profiles?.deep?.reasoning_effort === def.profiles.deep.reasoning_effort &&
    config?.workflow?.design === def.workflow.design &&
    config?.workflow?.code === def.workflow.code &&
    config?.workflow?.verify === def.workflow.verify
  );
}

function stripTomlInlineComment(rawVal) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < rawVal.length; i += 1) {
    const ch = rawVal[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inDouble && ch === '#') {
      return rawVal.slice(0, i).trim();
    }
  }
  return rawVal.trim();
}

function unquoteTomlScalar(rawVal) {
  const clean = stripTomlInlineComment(rawVal);
  if (
    (clean.startsWith('"') && clean.endsWith('"')) ||
    (clean.startsWith("'") && clean.endsWith("'"))
  ) {
    return clean.slice(1, -1);
  }
  return clean;
}

/**
 * Parses ONLY top-level `model` and `model_reasoning_effort` from `~/.codex/config.toml`,
 * stopping immediately at the first `[section]` header so nested tables cannot bleed in.
 */
export function readTopLevelCodexConfigToml(tomlText) {
  const result = { model: null, model_reasoning_effort: null };
  if (typeof tomlText !== 'string' || !tomlText) {
    return result;
  }
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      break;
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = unquoteTomlScalar(line.slice(eqIdx + 1));
    if (key === 'model' && val) {
      result.model = val;
    } else if (key === 'model_reasoning_effort' && val) {
      result.model_reasoning_effort = val;
    }
  }
  return result;
}

/**
 * Reads local Codex model catalog (`~/.codex/models_cache.json`) and top-level
 * `~/.codex/config.toml` defaults without spawning Codex or spending LLM tokens.
 */
export function readCodexCatalog(env = process.env) {
  const codexHome = getCodexHome(env);
  const tomlPath = path.join(codexHome, 'config.toml');
  const cachePath = path.join(codexHome, 'models_cache.json');

  let tomlDefaults = { model: null, model_reasoning_effort: null };
  try {
    if (fs.existsSync(tomlPath)) {
      tomlDefaults = readTopLevelCodexConfigToml(fs.readFileSync(tomlPath, 'utf8'));
    }
  } catch {
    // fail-safe
  }

  let models = [];
  try {
    if (fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const rawModels = Array.isArray(parsed?.models) ? parsed.models : [];
      models = rawModels
        .filter((m) => m && typeof m.slug === 'string' && m.slug.trim())
        .map((m) => {
          const levels = Array.isArray(m.supported_reasoning_levels)
            ? m.supported_reasoning_levels
                .map((lvl) => {
                  if (typeof lvl === 'string') return { effort: lvl, description: '' };
                  if (lvl && typeof lvl.effort === 'string') {
                    return {
                      effort: lvl.effort,
                      description: typeof lvl.description === 'string' ? lvl.description : '',
                    };
                  }
                  return null;
                })
                .filter(Boolean)
            : [];
          return {
            slug: m.slug.trim(),
            display_name:
              typeof m.display_name === 'string' && m.display_name.trim()
                ? m.display_name.trim()
                : typeof m.name === 'string' && m.name.trim()
                  ? m.name.trim()
                  : m.slug.trim(),
            description: typeof m.description === 'string' ? m.description : '',
            supported_reasoning_levels: levels,
          };
        });
    }
  } catch {
    models = [];
  }

  return {
    toml_defaults: tomlDefaults,
    models,
  };
}
