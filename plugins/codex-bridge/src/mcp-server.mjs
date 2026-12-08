import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PLUGIN_VERSION,
  getAuthFingerprint,
  getSessionLedgerPath,
  getUiPanelPath,
} from './config.mjs';
import { applyUpdate, checkForUpdates, getUpdateStatus } from './self-updater.mjs';
import {
  SLOT_NAME_RE,
  dryRunSwitch,
  getVaultStatus,
  initVault,
  recoverVault,
  switchAccount,
} from './account-vault.mjs';
import { invalidateUsageCache, readCodexUsage } from './codex-usage.mjs';
import { JobManager } from './job-manager.mjs';
import {
  MODE_SUMMARIES,
  ORCHESTRATION_MODES,
  UI_LANGUAGES,
  WORKFLOW_CODE_OPTIONS,
  WORKFLOW_DESIGN_OPTIONS,
  WORKFLOW_VERIFY_OPTIONS,
  formatWorkflowLine,
  loadOrchestratorConfig,
  readCodexCatalog,
  resetOrchestratorConfig,
  saveOrchestratorConfig,
} from './orchestrator-config.mjs';
import { evaluateQuotaGuard, syncAuthFingerprint } from './runtime-state.mjs';
import { SessionStore } from './session-store.mjs';
import {
  validateAccountToolInput,
  validateConfigToolInput,
  validateExecInput,
  validateReviewInput,
} from './validation.mjs';

const SERVER_INFO = {
  name: 'codex-bridge',
  version: PLUGIN_VERSION,
};

export const UI_RESOURCE_URI = 'ui://codex-bridge/panel.html';
export const UI_MIME_TYPE = 'text/html;profile=mcp-app';
const MAX_UI_HTML_BYTES = 10 * 1024 * 1024;
const APP_ONLY_META = { ui: { visibility: ['app'] } };

export const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
];
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

const TOOLS = [
  {
    name: 'codex_exec',
    description:
      'Run Codex CLI (codex exec / resume) in an explicit workspace cwd. Defaults to ephemeral + read-only; returns job_id at ~145s if still running.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['cwd', 'prompt'],
      properties: {
        cwd: { type: 'string', description: 'Required absolute workspace directory path.' },
        prompt: { type: 'string', description: 'Task goal or follow-up prompt.' },
        mode: {
          type: 'string',
          enum: ['read-only', 'worktree', 'workspace-write'],
          default: 'read-only',
          description: 'Sandbox policy. Prefer worktree for isolated Git edits; workspace-write for direct edits.',
        },
        focus_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional relative file paths (path[:start-end]) for Codex to read directly.',
        },
        context: { type: 'string', description: 'Concise background or findings from Orchestrator.' },
        constraints: { type: 'string', description: 'Hard requirements or verification commands.' },
        deliverable: { type: 'string', description: 'Expected output format.' },
        persist_session: {
          type: 'boolean',
          default: false,
          description: 'Keep Codex conversation on disk and return session_id for later resume.',
        },
        bypass_quota_guard: {
          type: 'boolean',
          default: false,
          description: 'Skip Pre-flight Quota Guard check for this call.',
        },
        session_id: {
          type: 'string',
          description: 'Resume an existing persisted Codex session_id.',
        },
        profile: {
          type: 'string',
          enum: ['fast', 'deep'],
          description: 'Model tier: "fast" (GPT-6.2 Sol, default) or "deep" (GPT-6.2 Astra). Decoupled from config.toml.',
        },
        model: { type: 'string', description: 'Optional raw model slug override (supersedes profile).' },
        reasoning_effort: {
          type: 'string',
          description: 'Optional effort slug (low, medium, high, xhigh, max, ultra; defaults to high for fast/deep).',
        },
        wait_sec: { type: 'number', default: 145, description: 'Sync wait budget before returning background job_id (max 150s).' },
        max_runtime_sec: { type: 'number', default: 900, description: 'Hard job timeout in seconds (max 1800s).' },
        max_output_chars: { type: 'number', default: 8500, description: 'Output character cap (500..8500).' },
      },
    },
  },
  {
    name: 'codex_review',
    description:
      'Run ephemeral read-only Codex code review (codex exec review) on a Git repository.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['cwd'],
      properties: {
        cwd: { type: 'string', description: 'Required absolute Git repository directory path.' },
        uncommitted: { type: 'boolean', description: 'Review staged, unstaged, and untracked changes.' },
        base: { type: 'string', description: 'Review changes against this base branch.' },
        commit: { type: 'string', description: 'Review a specific commit SHA.' },
        title: { type: 'string', description: 'Optional title for the review summary.' },
        prompt: { type: 'string', description: 'Optional custom review instructions.' },
        profile: {
          type: 'string',
          enum: ['fast', 'deep'],
          description: 'Model tier: "fast" (GPT-6.2 Sol, default) or "deep" (GPT-6.2 Astra). Decoupled from config.toml.',
        },
        model: { type: 'string', description: 'Optional raw model slug override (supersedes profile).' },
        reasoning_effort: { type: 'string', description: 'Optional effort slug (low..ultra; defaults to high for fast/deep).' },
        wait_sec: { type: 'number', default: 145, description: 'Sync wait budget (max 150s).' },
        max_runtime_sec: { type: 'number', default: 900, description: 'Hard timeout (max 1800s).' },
        max_output_chars: { type: 'number', default: 8500, description: 'Output character cap (500..8500).' },
        bypass_quota_guard: {
          type: 'boolean',
          default: false,
          description: 'Skip Pre-flight Quota Guard check for this call.',
        },
      },
    },
  },
  {
    name: 'codex_job',
    description:
      'Manage background Codex jobs returned after the 145s sync window (wait long-poll, status, cancel, list).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['wait', 'status', 'cancel', 'list'] },
        job_id: { type: 'string', description: 'Required for wait, status, and cancel.' },
        wait_sec: { type: 'number', default: 140, description: 'Long-poll duration for action=wait (max 150s).' },
      },
    },
  },
  {
    name: 'codex_session',
    description:
      'List, archive, or delete persisted Codex sessions tracked by codex-bridge.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'archive', 'delete'] },
        session_id: { type: 'string', description: 'Required for archive and delete (UUID required for delete).' },
        allow_untracked: {
          type: 'boolean',
          default: false,
          description: 'Allow archiving/deleting a session not created by codex-bridge.',
        },
      },
    },
  },
  {
    name: 'open_codex_panel',
    description: 'Open the interactive Codex Bridge Control & Quota Settings Panel in Antigravity.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    _meta: {
      ui: { resourceUri: UI_RESOURCE_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Codex Bridge' },
          { type: 'global', title: 'Codex Bridge' },
        ],
      },
    },
  },
  {
    name: 'codex_config',
    description:
      'Get, update, or reset persistent codex-bridge orchestration mode, profiles, quota policy, and optionally inspect live Codex quota.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'reset'] },
        mode: { type: 'string', enum: ORCHESTRATION_MODES },
        default_profile: { type: 'string', enum: ['fast', 'deep'] },
        profiles: {
          type: 'object',
          additionalProperties: false,
          properties: {
            fast: {
              type: 'object',
              additionalProperties: false,
              properties: {
                model: { type: 'string' },
                reasoning_effort: { type: 'string' },
              },
            },
            deep: {
              type: 'object',
              additionalProperties: false,
              properties: {
                model: { type: 'string' },
                reasoning_effort: { type: 'string' },
              },
            },
          },
        },
        quota_policy: {
          type: 'object',
          additionalProperties: false,
          properties: {
            auto_guard: { type: 'boolean' },
            min_five_hour_remaining_pct: { type: 'number', minimum: 0, maximum: 100 },
            min_weekly_remaining_pct: { type: 'number', minimum: 0, maximum: 100 },
            auto_fallback_to_agy: { type: 'boolean' },
            warn_threshold_pct: { type: 'number', minimum: 0, maximum: 100 },
          },
        },
        ui: {
          type: 'object',
          additionalProperties: false,
          properties: {
            language: { type: 'string', enum: UI_LANGUAGES },
          },
        },
        workflow: {
          type: 'object',
          additionalProperties: false,
          properties: {
            design: { type: 'string', enum: WORKFLOW_DESIGN_OPTIONS },
            code: { type: 'string', enum: WORKFLOW_CODE_OPTIONS },
            verify: { type: 'string', enum: WORKFLOW_VERIFY_OPTIONS },
          },
        },
        include_usage: { type: 'boolean', default: false },
        force_refresh: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'codex_account',
    description:
      'Read-only inspection of codex-bridge auth vault status and available Codex account slots (use open_codex_panel for manual 1-click switching).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['status', 'list'] },
      },
    },
  },
  {
    name: 'app_get_state',
    description: 'Internal UI tool: read codex-bridge state, catalog, jobs, and sessions.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_save_config',
    description: 'Internal UI tool: persist codex-bridge settings immediately.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reset: { type: 'boolean' },
        mode: { type: 'string', enum: ORCHESTRATION_MODES },
        default_profile: { type: 'string', enum: ['fast', 'deep'] },
        profiles: { type: 'object' },
        quota_policy: { type: 'object' },
        workflow: { type: 'object' },
        ui: { type: 'object' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_account_status',
    description: 'Internal UI tool: read sanitized auth vault and active seat status.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_account_init',
    description: 'Internal UI tool: initialize auth vault from the current signed-in seat.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        slot_name: { type: 'string', pattern: SLOT_NAME_RE.source },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_account_dry_run',
    description: 'Internal UI tool: preview manual account switch and scan for interactive Codex blockers.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['target_slot'],
      properties: {
        target_slot: { type: 'string', pattern: SLOT_NAME_RE.source },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_account_switch',
    description: 'Internal UI tool: perform confirmed manual 1-click account switch on the unified seat.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['target_slot', 'expected_generation', 'confirmed'],
      properties: {
        target_slot: { type: 'string', pattern: SLOT_NAME_RE.source },
        expected_generation: { type: 'string' },
        confirmed: { type: 'boolean' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_account_recover',
    description: 'Internal UI tool: recover an interrupted auth vault switch journal or dead stale lock.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_get_usage',
    description: 'Internal UI tool: query live Codex 5h/weekly quota usage.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        force_refresh: { type: 'boolean', default: false },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_manage_job',
    description: 'Internal UI tool: list or cancel codex-bridge background jobs.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'cancel'] },
        job_id: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_manage_session',
    description: 'Internal UI tool: list, archive, or delete tracked codex-bridge sessions.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'archive', 'delete'] },
        session_id: { type: 'string' },
        allow_untracked: { type: 'boolean', default: false },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_check_update',
    description: 'Internal UI tool: check GitHub for a newer codex-bridge plugin version.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        force_refresh: { type: 'boolean', default: false },
      },
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'app_apply_update',
    description: 'Internal UI tool: download, verify, and atomically apply a codex-bridge update.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['confirmed'],
      properties: {
        confirmed: { type: 'boolean' },
        expected_version: { type: 'string' },
      },
    },
    _meta: APP_ONLY_META,
  },
];

function toolSuccess(payload) {
  const isFailure =
    payload &&
    typeof payload === 'object' &&
    (payload.status === 'failed' ||
      payload.status === 'timed_out' ||
      payload.status === 'cancel_failed');
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isFailure ? { isError: true } : {}),
  };
}

function toolError(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: message }, null, 2) }],
    isError: true,
  };
}

/** Creates a stateful MCP request router bound to a JobManager & SessionStore. */
export function createBridgeHandler(env = process.env) {
  const sessionStore = new SessionStore(getSessionLedgerPath(env));
  const jobManager = new JobManager({ sessionStore, env });
  let initialized = false;
  let negotiatedProtocolVersion = LATEST_PROTOCOL_VERSION;

  function sanitizeRuntimeStateForUi(runtimeState) {
    const snap = runtimeState?.quota_snapshot;
    let safeSnap = null;
    if (snap && typeof snap === 'object') {
      const { identity_digest: _omit, ...rest } = snap;
      safeSnap = rest;
    }
    return {
      auth_fingerprint: runtimeState?.auth_fingerprint ?? null,
      last_quota_hit: runtimeState?.last_quota_hit ?? null,
      quota_snapshot: safeSnap,
    };
  }

  function buildPanelState() {
    const authSync = syncAuthFingerprint(env);
    if (authSync.switched) {
      invalidateUsageCache();
    }
    const { config, hasUserConfig } = loadOrchestratorConfig(env);
    const guard = evaluateQuotaGuard({
      config,
      runtimeState: authSync.state,
      authFingerprint: authSync.authFingerprint,
    });
    return {
      version: SERVER_INFO.version,
      config,
      workflow_line: formatWorkflowLine(config.workflow),
      has_user_config: hasUserConfig,
      mode_summaries: MODE_SUMMARIES,
      catalog: readCodexCatalog(env),
      runtime_state: sanitizeRuntimeStateForUi(authSync.state),
      auth_fingerprint: authSync.authFingerprint,
      auth_switched: authSync.switched,
      had_quota_latch: authSync.hadQuotaLatch,
      quota_guard: guard,
      accounts: getVaultStatus({ env, jobManager }),
      update: getUpdateStatus({ env, runningVersion: SERVER_INFO.version }),
      jobs: jobManager.listJobs(),
      sessions: sessionStore.listSessions(),
    };
  }

  async function handleJobAction(args) {
    const action = args?.action;
    if (action === 'list') {
      return { jobs: jobManager.listJobs() };
    }
    const jobId = typeof args?.job_id === 'string' ? args.job_id.trim() : '';
    if (!jobId) {
      throw new Error(`"job_id" is required for job action="${action}".`);
    }
    if (action === 'wait') {
      return await jobManager.waitJob(jobId, args?.wait_sec);
    }
    if (action === 'status') {
      return jobManager.getJobStatus(jobId);
    }
    if (action === 'cancel') {
      return await jobManager.cancelJob(jobId);
    }
    throw new Error(`Unsupported job action: "${action}".`);
  }

  async function handleSessionAction(args) {
    const action = args?.action;
    if (action === 'list') {
      return { sessions: sessionStore.listSessions() };
    }
    const session_id = typeof args?.session_id === 'string' ? args.session_id.trim() : '';
    if (!session_id) {
      throw new Error(`"session_id" is required for session action="${action}".`);
    }
    if (args?.allow_untracked !== undefined && typeof args.allow_untracked !== 'boolean') {
      throw new Error('"allow_untracked" must be a boolean.');
    }
    const allow_untracked = args?.allow_untracked === true;
    if (action === 'archive') {
      return await sessionStore.archiveSession({ session_id, allow_untracked, env });
    }
    if (action === 'delete') {
      return await sessionStore.deleteSession({ session_id, allow_untracked, env });
    }
    throw new Error(`Unsupported session action: "${action}".`);
  }

  async function handleToolCall(name, args) {
    try {
      if (name === 'codex_exec') {
        const sid = typeof args?.session_id === 'string' ? args.session_id.trim() : '';
        const resumedSession = sid ? sessionStore.getSession(sid) : null;
        const spec = validateExecInput(args, env, { resumedSession });
        return toolSuccess(await jobManager.startAndWait(spec));
      }
      if (name === 'codex_review') {
        const spec = validateReviewInput(args, env);
        return toolSuccess(await jobManager.startAndWait(spec));
      }
      if (name === 'codex_job') {
        return toolSuccess(await handleJobAction(args));
      }
      if (name === 'codex_session') {
        return toolSuccess(await handleSessionAction(args));
      }
      if (name === 'open_codex_panel') {
        const state = buildPanelState();
        const fiveHr = state.runtime_state?.quota_snapshot?.five_hour?.remaining_percent;
        const weekly = state.runtime_state?.quota_snapshot?.weekly?.remaining_percent;
        const quotaTxt =
          typeof fiveHr === 'number' || typeof weekly === 'number'
            ? `5h=${fiveHr ?? '?'}% weekly=${weekly ?? '?'}%`
            : state.quota_guard.quotaState;
        const summary = [
          `Codex Bridge panel ready (mode=${state.config.mode}, default_profile=${state.config.default_profile}, account=${state.accounts?.active_slot || 'seat'}, quota=${quotaTxt}).`,
          `${state.workflow_line}.`,
          `fast=${state.config.profiles.fast.model}(${state.config.profiles.fast.reasoning_effort}), deep=${state.config.profiles.deep.model}(${state.config.profiles.deep.reasoning_effort}).`,
        ].join(' ');
        return {
          content: [{ type: 'text', text: summary }],
          structuredContent: state,
        };
      }
      if (name === 'codex_config') {
        const parsed = validateConfigToolInput(args);
        let config;
        if (parsed.action === 'set') {
          config = saveOrchestratorConfig(parsed.patch, env);
        } else if (parsed.action === 'reset') {
          config = resetOrchestratorConfig(env);
        } else {
          config = loadOrchestratorConfig(env).config;
        }
        const authSync = syncAuthFingerprint(env);
        if (authSync.switched) invalidateUsageCache();
        let usage = null;
        let usageError = null;
        if (parsed.include_usage) {
          try {
            usage = await readCodexUsage({ env, forceRefresh: parsed.force_refresh });
          } catch (err) {
            usageError = err instanceof Error ? err.message : String(err);
          }
        }
        const latestState = syncAuthFingerprint(env).state;
        const safeUsage = usage
          ? (() => {
              const { identity_digest: _omit, ...rest } = usage;
              return rest;
            })()
          : null;
        return toolSuccess({
          action: parsed.action,
          config,
          mode_summary: MODE_SUMMARIES[config.mode] || '',
          workflow_line: formatWorkflowLine(config.workflow),
          auth_fingerprint: getAuthFingerprint(env),
          quota_guard: evaluateQuotaGuard({
            config,
            runtimeState: latestState,
            authFingerprint: authSync.authFingerprint,
          }),
          ...(safeUsage ? { usage: safeUsage } : {}),
          ...(usageError ? { usage_error: usageError } : {}),
        });
      }
      if (name === 'codex_account') {
        const parsed = validateAccountToolInput(args);
        const vault = getVaultStatus({ env, jobManager });
        if (parsed.action === 'list') {
          return toolSuccess({
            action: 'list',
            initialized: vault.initialized,
            active_slot: vault.active_slot,
            slots: vault.slots,
          });
        }
        return toolSuccess({
          action: 'status',
          ...vault,
        });
      }
      if (name === 'app_get_state') {
        return toolSuccess(buildPanelState());
      }
      if (name === 'app_save_config') {
        const config = args?.reset
          ? resetOrchestratorConfig(env)
          : saveOrchestratorConfig(args || {}, env);
        return toolSuccess({ config, state: buildPanelState() });
      }
      if (name === 'app_account_status') {
        return toolSuccess(getVaultStatus({ env, jobManager }));
      }
      if (name === 'app_account_init') {
        const vault = await initVault({
          env,
          slotName: args?.slot_name || 'acc1',
          jobManager,
        });
        return toolSuccess({ ok: true, accounts: vault, state: buildPanelState() });
      }
      if (name === 'app_account_dry_run') {
        const preview = await dryRunSwitch({
          env,
          targetSlot: args?.target_slot,
          jobManager,
        });
        return toolSuccess(preview);
      }
      if (name === 'app_account_switch') {
        if (args?.confirmed !== true) {
          throw new Error('Manual switch requires explicit UI confirmation ("confirmed": true).');
        }
        const switched = await switchAccount({
          env,
          targetSlot: args?.target_slot,
          expectedGeneration: args?.expected_generation,
          jobManager,
        });
        return toolSuccess({ ...switched, state: buildPanelState() });
      }
      if (name === 'app_account_recover') {
        const recovered = await recoverVault({ env, jobManager });
        return toolSuccess({ ...recovered, state: buildPanelState() });
      }
      if (name === 'app_get_usage') {
        const forceRefresh = args?.force_refresh === true;
        try {
          const snapshot = await readCodexUsage({ env, forceRefresh });
          const panel = buildPanelState();
          return toolSuccess({
            ok: true,
            usage: snapshot,
            runtime_state: panel.runtime_state,
            quota_guard: panel.quota_guard,
            auth_switched: panel.auth_switched,
            had_quota_latch: panel.had_quota_latch,
          });
        } catch (err) {
          const panel = buildPanelState();
          return toolSuccess({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            runtime_state: panel.runtime_state,
            quota_guard: panel.quota_guard,
          });
        }
      }
      if (name === 'app_manage_job') {
        const action = args?.action;
        if (!['list', 'cancel'].includes(action)) {
          throw new Error(`Unsupported app_manage_job action: "${action}".`);
        }
        return toolSuccess(await handleJobAction(args));
      }
      if (name === 'app_manage_session') {
        return toolSuccess(await handleSessionAction(args));
      }
      if (name === 'app_check_update') {
        const checked = await checkForUpdates({
          env,
          runningVersion: SERVER_INFO.version,
          forceRefresh: args?.force_refresh === true,
        });
        return toolSuccess({ ...checked, state: buildPanelState() });
      }
      if (name === 'app_apply_update') {
        const applied = await applyUpdate({
          env,
          runningVersion: SERVER_INFO.version,
          expectedVersion:
            typeof args?.expected_version === 'string' ? args.expected_version.trim() : null,
          confirmed: args?.confirmed === true,
          jobManager,
        });
        let panelState = null;
        try {
          panelState = buildPanelState();
        } catch {
          panelState = null;
        }
        return toolSuccess({ ...applied, ...(panelState ? { state: panelState } : {}) });
      }
      throw new Error(`Unknown tool: ${name}`);
    } catch (err) {
      return toolError(err);
    }
  }

  async function handleRpcMessage(msg, { inBatch = false } = {}) {
    if (
      !msg ||
      typeof msg !== 'object' ||
      Array.isArray(msg) ||
      msg.jsonrpc !== '2.0' ||
      typeof msg.method !== 'string' ||
      !msg.method
    ) {
      return {
        jsonrpc: '2.0',
        id:
          msg && typeof msg === 'object' && Object.prototype.hasOwnProperty.call(msg, 'id')
            ? msg.id
            : null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    if (!hasId) {
      return null;
    }

    try {
      if (msg.method === 'initialize') {
        if (inBatch) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32600,
              message: 'Invalid Request: initialize cannot be sent inside a JSON-RPC batch',
            },
          };
        }
        if (initialized) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32600,
              message: 'Invalid Request: server is already initialized',
            },
          };
        }
        if (typeof msg.params?.protocolVersion !== 'string' || !msg.params.protocolVersion.trim()) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32602,
              message: 'Invalid params: "protocolVersion" must be a non-empty string',
            },
          };
        }
        const requestedVersion = msg.params.protocolVersion.trim();
        initialized = true;
        negotiatedProtocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
          ? requestedVersion
          : LATEST_PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: negotiatedProtocolVersion,
            capabilities: { tools: {}, resources: {} },
            serverInfo: SERVER_INFO,
          },
        };
      }
      if (msg.method === 'ping') {
        return { jsonrpc: '2.0', id: msg.id, result: {} };
      }
      if (msg.method === 'resources/list') {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            resources: [
              {
                uri: UI_RESOURCE_URI,
                name: 'Codex Bridge Panel',
                description:
                  'Interactive Codex Bridge quota monitor, orchestration mode, and profile settings panel.',
                mimeType: UI_MIME_TYPE,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        };
      }
      if (msg.method === 'resources/read') {
        const uri = typeof msg.params?.uri === 'string' ? msg.params.uri.trim() : '';
        if (uri !== UI_RESOURCE_URI) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: `Unknown resource URI: "${uri}"` },
          };
        }
        const htmlPath = getUiPanelPath(env);
        if (!fs.existsSync(htmlPath)) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32603,
              message: `UI bundle not found at "${htmlPath}". Run "npm run build:ui".`,
            },
          };
        }
        const html = fs.readFileSync(htmlPath, 'utf8');
        const byteLen = Buffer.byteLength(html, 'utf8');
        if (!html.trim() || byteLen > MAX_UI_HTML_BYTES) {
          return {
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32603,
              message: `UI bundle at "${htmlPath}" is empty or exceeds 10 MiB (${byteLen} bytes).`,
            },
          };
        }
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            contents: [
              {
                uri: UI_RESOURCE_URI,
                mimeType: UI_MIME_TYPE,
                text: html,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        };
      }
      if (msg.method === 'tools/list') {
        return { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } };
      }
      if (msg.method === 'tools/call') {
        const toolName = msg.params?.name;
        const toolArgs = msg.params?.arguments ?? {};
        const result = await handleToolCall(toolName, toolArgs);
        return { jsonrpc: '2.0', id: msg.id, result };
      }
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  return {
    handleRpcMessage,
    getProtocolVersion: () => negotiatedProtocolVersion,
    shutdown: () => jobManager.shutdownAll(),
  };
}

/** Runs the Stdio transport supporting both NDJSON and Content-Length framing. */
export function startStdioServer(env = process.env) {
  const bridge = createBridgeHandler(env);
  let buffer = Buffer.alloc(0);
  let framing = 'ndjson';
  let shuttingDown = false;

  const sendResponse = (payload) => {
    const json = JSON.stringify(payload);
    if (framing === 'content-length') {
      const byteLen = Buffer.byteLength(json, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`, 'utf8');
    } else {
      process.stdout.write(`${json}\n`, 'utf8');
    }
  };

  const dispatchLine = (rawText) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      sendResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    if (Array.isArray(msg)) {
      if (bridge.getProtocolVersion() !== '2025-03-26') {
        sendResponse({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32600,
            message: `Invalid Request: JSON-RPC batching is not supported in MCP ${bridge.getProtocolVersion()}`,
          },
        });
        return;
      }
      if (msg.length === 0) {
        sendResponse({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        });
        return;
      }
      void Promise.all(
        msg.map((item) => bridge.handleRpcMessage(item, { inBatch: true }))
      ).then((results) => {
        const responses = results.filter(Boolean);
        if (responses.length > 0) {
          sendResponse(responses);
        }
      });
      return;
    }
    void bridge.handleRpcMessage(msg).then((res) => {
      if (res) {
        sendResponse(res);
      }
    });
  };

  const processBuffer = () => {
    while (buffer.length > 0) {
      const asAscii = buffer.subarray(0, Math.min(buffer.length, 64)).toString('ascii');
      if (/^Content-Length:/i.test(asAscii)) {
        framing = 'content-length';
        const sepIdx = buffer.indexOf('\r\n\r\n');
        const lfSepIdx = sepIdx === -1 ? buffer.indexOf('\n\n') : -1;
        const headerEnd = sepIdx !== -1 ? sepIdx : lfSepIdx;
        const sepLen = sepIdx !== -1 ? 4 : 2;
        if (headerEnd === -1) return;

        const headerStr = buffer.subarray(0, headerEnd).toString('ascii');
        const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
        if (!match) {
          buffer = buffer.subarray(headerEnd + sepLen);
          continue;
        }
        const contentLen = Number(match[1]);
        const msgStart = headerEnd + sepLen;
        if (buffer.length < msgStart + contentLen) return;

        const body = buffer.subarray(msgStart, msgStart + contentLen).toString('utf8');
        buffer = buffer.subarray(msgStart + contentLen);
        dispatchLine(body);
        continue;
      }

      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) return;
      const line = buffer.subarray(0, nlIdx).toString('utf8');
      buffer = buffer.subarray(nlIdx + 1);
      dispatchLine(line);
    }
  };

  const gracefulExit = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await bridge.shutdown();
    process.exit(0);
  };

  process.stdin.on('data', (chunk) => {
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    buffer = Buffer.concat([buffer, chunkBuf]);
    processBuffer();
  });

  process.stdin.on('end', () => {
    void gracefulExit();
  });
  process.on('SIGINT', () => {
    void gracefulExit();
  });
  process.on('SIGTERM', () => {
    void gracefulExit();
  });

  return bridge;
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
  startStdioServer();
}
