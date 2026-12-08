import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type Lang = 'en' | 'vi';
type ModeId = 'agy-only' | 'peer' | 'codex-offload' | 'review-only' | 'rescue-only';
type FlowDesign = 'auto' | 'agy' | 'agy_plus_astra';
type FlowCode = 'agy' | 'split_sol' | 'codex_offload';
type FlowVerify = 'auto' | 'tests_only' | 'tests_plus_review_fast' | 'tests_plus_review_deep';

interface AccountSlot {
  slot: string;
  active: boolean;
  email_prefix: string | null;
  auth_kind: string;
  hash8: string | null;
  cached_quota: {
    plan_type: string | null;
    five_hour_remaining_pct: number | null;
    weekly_remaining_pct: number | null;
    has_extra_credits: boolean;
    cache_age_sec: number | null;
  } | null;
}

interface VaultStatus {
  initialized: boolean;
  active_slot: string | null;
  seat_present: boolean;
  seat_email_prefix: string | null;
  seat_hash8: string | null;
  seat_identity_mismatch: boolean;
  duplicate_identity_slots?: string[];
  pending_journal: { corrupt?: boolean; stage?: string | null; source_slot?: string | null; target_slot?: string | null } | null;
  lock_info?: { present: boolean; stale: boolean } | null;
  running_bridge_jobs: number;
  generation: string;
  slots: AccountSlot[];
}

interface DryRunPreview {
  can_switch: boolean;
  generation: string;
  source_slot: string | null;
  target_slot: string;
  target_email_prefix: string | null;
  blockers: Array<{ pid: number | null; kind: string }>;
  scan_error: string | null;
  warnings: string[];
  plan_summary: string;
}

interface UpdateStatus {
  running_version: string;
  disk_version: string | null;
  restart_required: boolean;
  can_self_update: boolean;
  source_checkout_blocked: boolean;
  repo_url: string;
  checked_at_ms: number | null;
  latest_version: string | null;
  update_available: boolean;
  last_error: string | null;
}

interface UsageWindow {
  used_percent: number | null;
  remaining_percent: number | null;
  window_duration_mins: number | null;
  resets_at_ms: number | null;
}

interface UsageSnapshot {
  fetched_at_ms: number;
  plan_type: string | null;
  ordinary_usage_allowed: boolean;
  spend_control_reached: boolean;
  credits: { has_credits: boolean; unlimited: boolean; balance: unknown };
  five_hour: UsageWindow | null;
  weekly: UsageWindow | null;
  reset_credits: {
    available_count: number;
    available: Array<{ title: string; description: string; expires_at_ms: number | null }>;
  };
}

interface CatalogModel {
  slug: string;
  display_name: string;
  description: string;
  supported_reasoning_levels: Array<{ effort: string; description: string }>;
}

interface PanelState {
  version: string;
  config: {
    mode: ModeId;
    default_profile: 'fast' | 'deep';
    profiles: {
      fast: { model: string; reasoning_effort: string };
      deep: { model: string; reasoning_effort: string };
    };
    quota_policy: {
      auto_guard: boolean;
      min_five_hour_remaining_pct: number;
      min_weekly_remaining_pct: number;
      auto_fallback_to_agy: boolean;
      warn_threshold_pct: number;
    };
    workflow: {
      design: FlowDesign;
      code: FlowCode;
      verify: FlowVerify;
    };
    ui: { language: 'auto' | 'vi' | 'en' };
  };
  workflow_line?: string;
  catalog: {
    toml_defaults: { model: string | null; model_reasoning_effort: string | null };
    models: CatalogModel[];
  };
  runtime_state: {
    auth_fingerprint: string | null;
    last_quota_hit: { at: string; resets_at_ms: number | null } | null;
    quota_snapshot: UsageSnapshot | null;
  };
  auth_fingerprint: string;
  auth_switched: boolean;
  had_quota_latch: boolean;
  quota_guard: { blocked: boolean; quotaState: 'ok' | 'warn' | 'limited'; warning: string | null };
  accounts?: VaultStatus;
  update?: UpdateStatus;
  jobs: Array<{
    job_id: string;
    status: string;
    timed_out?: boolean;
    kind: string;
    mode: string;
    profile: string;
    model: string | null;
    elapsed_sec: number;
    events_count?: number;
    last_activity_at?: string | null;
    idle_sec?: number | null;
  }>;
  sessions: Array<{
    session_id: string;
    cwd: string;
    profile: string | null;
    model: string | null;
    status: string;
    summary: string;
    last_used_at: string;
  }>;
}

const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const I18N: Record<Lang, Record<string, string>> = {
  en: {
    quotaTitle: 'Codex Quota & Account',
    refresh: 'Refresh',
    refreshing: 'Refreshing...',
    fiveHour: '5-Hour Window',
    weekly: 'Weekly Window',
    resetsIn: 'Resets in',
    noQuotaYet: 'Click Refresh to query live Codex CLI rate limits.',
    resetCredits: 'Reset Credits (read-only)',
    extraCredits: 'Extra credits active',
    switchedBanner: 'Codex account change detected — quota cache refreshed and limit latch cleared.',
    latchBanner: 'Active quota limit latch on this account. Switch Codex account or continue solo in AGY.',
    modeTitle: 'Orchestration Mode',
    profilesTitle: 'Model & Effort Profiles',
    defaultProfile: 'Default tier',
    inheritOpt: 'inherit (~/.codex/config.toml)',
    customOpt: 'Custom slug...',
    modelLabel: 'Model',
    effortLabel: 'Reasoning effort',
    tomlHint: 'config.toml top-level',
    policyTitle: 'Quota Policy & Preferences',
    autoGuard: 'Enable Pre-flight Quota Guard',
    autoFallback: 'Auto-fallback to AGY solo',
    min5h: 'Min 5h %',
    minWeekly: 'Min Weekly %',
    warnPct: 'Warn %',
    language: 'UI Language',
    resetDefaults: 'Reset Defaults',
    confirmReset: 'Confirm Reset?',
    autoSaveHint: 'Changes save automatically',
    jobsSessionsTitle: 'Active Jobs & Tracked Sessions',
    jobs: 'Jobs',
    sessions: 'Sessions',
    noJobs: 'No active or recent jobs.',
    noSessions: 'No bridge-tracked sessions.',
    runningPill: 'running',
    eventsLabel: 'events',
    idleLabel: 'idle',
    refreshJobs: 'Refresh jobs & sessions',
    cancel: 'Cancel',
    archive: 'Archive',
    del: 'Delete',
    confirmDel: 'Confirm Delete?',
    keep: 'Keep',
    saving: 'Saving...',
    saved: 'Saved',
    checkUpdate: 'Check update',
    checkingUpdate: 'Checking...',
    upToDate: 'Up to date',
    updateAvailableBanner: 'New Codex Bridge update available',
    updateBtn: 'Update',
    confirmUpdateBtn: 'Confirm Update',
    updatingBtn: 'Updating...',
    updateConfirmHint: 'Download and replace plugin runtime files from GitHub? Existing ~/.codex and vault data are untouched.',
    updateRestartBanner: 'Updated cleanly on disk. Restart codex-bridge_cli MCP server or reload Antigravity to activate',
    updateSourceBlocked: 'Source checkout detected — run git pull + install:plugin to update.',
    modeDesc_agy_only: 'AGY works 100% solo unless explicitly asked in that turn.',
    modeDesc_peer: '(Default) Natural two-way peer: AGY decides when to call Codex (use Peer 2a/2b presets to enforce Astra deep checks).',
    modeDesc_codex_offload: 'Maximize Codex delegation for coding/tests/reviews to save Gemini quota.',
    modeDesc_review_only: 'AGY writes code & tests; Codex only runs read-only codex_review.',
    modeDesc_rescue_only: 'AGY leads; call Codex only after 2 failed build/test attempts or stubborn bugs.',
    flowTitle: '3-Stage Collaboration Flow',
    flowDesign: '1. Design',
    flowCode: '2. Code',
    flowVerify: '3. Verify',
    flowDesignAuto: 'Auto (AGY decides)',
    flowDesignAgy: 'AGY only',
    flowDesignAstra: 'AGY + Astra (deep)',
    flowCodeAgy: 'AGY only',
    flowCodeSplit: 'AGY + Sol (fast) split',
    flowCodeOffload: 'Codex Offload',
    flowVerifyAuto: 'Auto (AGY decides)',
    flowVerifyTests: 'Tests only',
    flowVerifyFast: 'Tests + Review (fast)',
    flowVerifyDeep: 'Tests + Review (deep)',
    peerAuto: 'Peer Auto',
    peer2a: 'Peer 2a (AGY codes)',
    peer2b: 'Peer 2b (Split Sol)',
    accountsTitle: 'Codex Accounts (Manual 1-Click Switch)',
    initVault: 'Initialize Vault (acc1)',
    vaultNotInit: 'Auth vault is not initialized yet.',
    activeBadge: 'Active',
    switchBtn: 'Switch',
    confirmSwitchBtn: 'Confirm Switch',
    switchingBtn: 'Switching...',
    recoverBtn: 'Recover Interrupted Switch',
    duplicateWarn: 'Duplicate account identities found across vault slots; switching is locked until duplicates are resolved.',
    journalWarn: 'An interrupted switch journal or stale lock was detected. Click Recover to reconcile safely.',
    mismatchWarn: 'Seat identity differs from vault active slot (external login detected); switch is locked to protect credentials.',
    noCachedQuota: 'No cached quota yet',
    cacheAge: 'cached',
  },
  vi: {
    quotaTitle: 'Quota & Tài khoản Codex',
    refresh: 'Làm mới',
    refreshing: 'Đang đọc...',
    fiveHour: 'Cửa sổ 5 giờ',
    weekly: 'Cửa sổ tuần',
    resetsIn: 'Reset sau',
    noQuotaYet: 'Bấm Làm mới để đọc hạn mức thực tế từ Codex CLI.',
    resetCredits: 'Reset Credits (chỉ xem)',
    extraCredits: 'Đang bật extra credits',
    switchedBanner: 'Phát hiện đổi tài khoản Codex — đã làm mới cache và gỡ khóa giới hạn cũ.',
    latchBanner: 'Tài khoản này đang bị khóa quota. Hãy đổi tài khoản Codex hoặc chạy AGY solo.',
    modeTitle: 'Chế độ điều phối (Mode)',
    profilesTitle: 'Hồ sơ Model & Effort',
    defaultProfile: 'Mức mặc định',
    inheritOpt: 'inherit (~/.codex/config.toml)',
    customOpt: 'Nhập slug tùy chỉnh...',
    modelLabel: 'Model',
    effortLabel: 'Reasoning effort',
    tomlHint: 'config.toml gốc',
    policyTitle: 'Chính sách Quota & Tùy chọn',
    autoGuard: 'Bật Pre-flight Quota Guard',
    autoFallback: 'Tự chuyển AGY solo khi hết quota',
    min5h: 'Ngưỡng 5h (%)',
    minWeekly: 'Ngưỡng Tuần (%)',
    warnPct: 'Cảnh báo (%)',
    language: 'Ngôn ngữ UI',
    resetDefaults: 'Khôi phục mặc định',
    confirmReset: 'Xác nhận khôi phục?',
    autoSaveHint: 'Mọi chỉnh sửa tự lưu ngay',
    jobsSessionsTitle: 'Jobs & Sessions đang theo dõi',
    jobs: 'Jobs',
    sessions: 'Sessions',
    noJobs: 'Chưa có job nào.',
    noSessions: 'Chưa có session nào được lưu.',
    runningPill: 'đang chạy',
    eventsLabel: 'sự kiện',
    idleLabel: 'chờ',
    refreshJobs: 'Làm mới jobs & sessions',
    cancel: 'Hủy',
    archive: 'Lưu trữ',
    del: 'Xóa',
    confirmDel: 'Xác nhận xóa?',
    keep: 'Giữ lại',
    saving: 'Đang lưu...',
    saved: 'Đã lưu',
    checkUpdate: 'Kiểm tra update',
    checkingUpdate: 'Đang kiểm tra...',
    upToDate: 'Đã mới nhất',
    updateAvailableBanner: 'Đã có bản Codex Bridge mới',
    updateBtn: 'Cập nhật',
    confirmUpdateBtn: 'Xác nhận cập nhật',
    updatingBtn: 'Đang cập nhật...',
    updateConfirmHint: 'Tải và cập nhật runtime plugin từ GitHub? Toàn bộ dữ liệu ~/.codex và Auth Vault giữ nguyên.',
    updateRestartBanner: 'Đã cập nhật xong trên ổ đĩa. Hãy khởi động lại MCP server codex-bridge_cli hoặc Reload Antigravity để dùng bản mới',
    updateSourceBlocked: 'Đang chạy từ thư mục nguồn git — hãy cập nhật bằng git pull + install:plugin.',
    modeDesc_agy_only: 'AGY tự làm 100%, không gọi Codex trừ khi bạn yêu cầu trực tiếp trong lượt đó.',
    modeDesc_peer: '(Mặc định) Phối hợp tự nhiên: AGY tự quyết lúc nào cần gọi Codex (bấm Peer 2a/2b nếu muốn ép luôn gọi Astra).',
    modeDesc_codex_offload: 'Đẩy tối đa code/refactor/test/review sang Codex để tiết kiệm quota Gemini.',
    modeDesc_review_only: 'AGY tự code & test; Codex chỉ chạy codex_review read-only.',
    modeDesc_rescue_only: 'AGY làm trước; chỉ gọi Codex khi build/test lỗi liên tiếp 2 lần hoặc kẹt root cause.',
    flowTitle: 'Quy trình phối hợp 3 bước',
    flowDesign: '1. Thiết kế',
    flowCode: '2. Code',
    flowVerify: '3. Kiểm chứng',
    flowDesignAuto: 'Tự động (AGY tự quyết)',
    flowDesignAgy: 'Chỉ AGY',
    flowDesignAstra: 'AGY + Astra (deep)',
    flowCodeAgy: 'AGY tự code',
    flowCodeSplit: 'Chia module Sol (fast)',
    flowCodeOffload: 'Đẩy Codex Offload',
    flowVerifyAuto: 'Tự động (AGY tự quyết)',
    flowVerifyTests: 'Chỉ chạy Test',
    flowVerifyFast: 'Test + Review (fast)',
    flowVerifyDeep: 'Test + Review (deep)',
    peerAuto: 'Peer Tự quyết',
    peer2a: 'Peer 2a (AGY code)',
    peer2b: 'Peer 2b (Chia Sol)',
    accountsTitle: 'Tài khoản Codex (Đổi thủ công 1-Click)',
    initVault: 'Khởi tạo Vault (acc1)',
    vaultNotInit: 'Chưa khởi tạo Auth Vault trên máy.',
    activeBadge: 'Đang dùng',
    switchBtn: 'Chuyển',
    confirmSwitchBtn: 'Xác nhận chuyển',
    switchingBtn: 'Đang chuyển...',
    recoverBtn: 'Khôi phục phiên chuyển bị ngắt',
    duplicateWarn: 'Phát hiện nhiều slot dùng chung cùng 1 tài khoản; tạm khóa đổi acc cho đến khi xử lý trùng lặp.',
    journalWarn: 'Phát hiện nhật ký chuyển acc bị ngắt giữa chừng hoặc khóa cũ. Bấm Khôi phục để xử lý an toàn.',
    mismatchWarn: 'Auth trên ghế chính không khớp với slot đang đánh dấu trong vault (có đăng nhập ngoài); tạm khóa đổi acc để bảo vệ token.',
    noCachedQuota: 'Chưa có cache quota',
    cacheAge: 'cache',
  },
};

const MODE_LABELS: Record<ModeId, string> = {
  'agy-only': 'AGY Solo',
  peer: 'Peer',
  'codex-offload': 'Codex Offload',
  'review-only': 'Review Only',
  'rescue-only': 'Rescue Only',
};

const app = new App({ name: 'Codex Bridge', version: '0.4.2' }, {});
let state: PanelState | null = null;
let loadingUsage = false;
let usageError: string | null = null;
let saveBadge = '';
let confirmDeleteSessionId: string | null = null;
let confirmResetArmed = false;
let customModelDraft: { fast: boolean; deep: boolean } = { fast: false, deep: false };
let dryRunPreview: DryRunPreview | null = null;
let accountBusy = false;
let accountError: string | null = null;
let accountsExpanded = false;
let policyExpanded = false;
let jobsExpanded = false;
let jobsRefreshBusy = false;
let activityRefreshInFlight = false;
let queuedActivityRefresh: { queued: boolean; manual: boolean } = { queued: false, manual: false };
let lastActivityRefreshMs = 0;
let lastActivitySig = '';
let lastJobsStructureSig = '';
let lastSessionsSig = '';
let activityPollTimer: ReturnType<typeof setTimeout> | null = null;
let stateRevision = 0;
let pendingJobId: string | null = null;
let pendingSessionId: string | null = null;
let activityError: string | null = null;
let updateCheckBusy = false;
let updateBusy = false;
let updateConfirmPending = false;
let updateError: string | null = null;
let updateNote: string | null = null;
let updateCheckTriggeredOnMount = false;

function parseToolPayload(result: { content?: Array<{ type: string; text?: string }>; structuredContent?: unknown }): any {
  if (result?.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const textBlock = result?.content?.find((c) => c.type === 'text' && typeof c.text === 'string');
  if (!textBlock?.text) return null;
  try {
    return JSON.parse(textBlock.text);
  } catch {
    return null;
  }
}

function getLang(): Lang {
  const pref = state?.config?.ui?.language || 'auto';
  if (pref === 'vi' || pref === 'en') return pref;
  const locale = app.getHostContext()?.locale || navigator.language || 'en';
  return locale.toLowerCase().startsWith('vi') ? 'vi' : 'en';
}

function t(key: string): string {
  const lang = getLang();
  return I18N[lang][key] || I18N.en[key] || key;
}

function escapeHtml(raw: string): string {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDuration(msRemaining: number | null): string {
  if (msRemaining === null || !Number.isFinite(msRemaining)) return '--';
  const diffSec = Math.max(0, Math.floor((msRemaining - Date.now()) / 1000));
  if (diffSec === 0) return 'now';
  const days = Math.floor(diffSec / 86400);
  const hrs = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}d ${hrs}h`;
  if (hrs > 0) return `${hrs}h ${mins}m`;
  return `${mins}m`;
}

function applyHostStyles(ctx: any) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

function commitFullState(nextState: PanelState) {
  state = nextState;
  stateRevision += 1;
  lastActivityRefreshMs = Date.now();
  syncActivityTrackingSigs();
}

function extractToolError(res: any, parsed: any, fallback: string): string | null {
  if (res?.isError || parsed?.ok === false || (typeof parsed?.error === 'string' && parsed.error)) {
    if (typeof parsed?.error === 'string' && parsed.error) return parsed.error;
    const textBlock = Array.isArray(res?.content)
      ? res.content.find((c: any) => c?.type === 'text' && typeof c.text === 'string')
      : null;
    return textBlock?.text || fallback;
  }
  return null;
}

async function savePatch(patch: Record<string, unknown>) {
  saveBadge = t('saving');
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_save_config',
      arguments: patch,
    });
    const parsed = parseToolPayload(res);
    if (parsed?.state) {
      commitFullState(parsed.state);
    } else if (parsed?.config && state) {
      state.config = parsed.config;
      stateRevision += 1;
    }
    confirmResetArmed = false;
    saveBadge = t('saved');
    render();
    setTimeout(() => {
      if (saveBadge === t('saved')) {
        saveBadge = '';
        render();
      }
    }, 1500);
  } catch (err) {
    saveBadge = err instanceof Error ? err.message : String(err);
    render();
  }
}

async function refreshUsage(forceRefresh: boolean) {
  loadingUsage = true;
  usageError = null;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_get_usage',
      arguments: { force_refresh: forceRefresh },
    });
    const parsed = parseToolPayload(res);
    if (parsed && state) {
      if (parsed.runtime_state) state.runtime_state = parsed.runtime_state;
      if (parsed.quota_guard) state.quota_guard = parsed.quota_guard;
      if (typeof parsed.auth_switched === 'boolean') state.auth_switched = parsed.auth_switched;
      if (typeof parsed.had_quota_latch === 'boolean') state.had_quota_latch = parsed.had_quota_latch;
      if (parsed.ok === false && parsed.error) {
        usageError = parsed.error;
      }
    }
  } catch (err) {
    usageError = err instanceof Error ? err.message : String(err);
  } finally {
    loadingUsage = false;
    render();
  }
}

async function reloadFullState() {
  try {
    const res = await app.callServerTool({ name: 'app_get_state', arguments: {} });
    const parsed = parseToolPayload(res);
    if (parsed) {
      commitFullState(parsed);
      render();
      scheduleActivityPoll();
    }
  } catch {
    // ignore
  }
}

function computeActivitySig(
  jobs: PanelState['jobs'],
  sessions: PanelState['sessions']
): string {
  return JSON.stringify({ jobs, sessions });
}

function computeJobsStructureSig(
  jobs: PanelState['jobs'],
  pendingJob: string | null
): string {
  return JSON.stringify(
    jobs.map((j) => ({
      job_id: j.job_id,
      status: j.status,
      timed_out: Boolean(j.timed_out),
      kind: j.kind,
      profile: j.profile,
      mode: j.mode,
      pending: pendingJob === j.job_id,
    }))
  );
}

function computeSessionsSig(
  sessions: PanelState['sessions'],
  armedId: string | null,
  pendingSession: string | null
): string {
  return JSON.stringify({ sessions, armedId, pendingSession });
}

function syncActivityTrackingSigs() {
  lastActivitySig = computeActivitySig(state?.jobs || [], state?.sessions || []);
  lastJobsStructureSig = computeJobsStructureSig(state?.jobs || [], pendingJobId);
  lastSessionsSig = computeSessionsSig(
    state?.sessions || [],
    confirmDeleteSessionId,
    pendingSessionId
  );
}

function renderHeaderRunningPill(): string {
  const jobs = state?.jobs || [];
  const running = jobs.filter((j) => j.status === 'running');
  if (running.length === 0) return '';
  return `<span class="pill info"><span class="live-dot"></span>${running.length} ${escapeHtml(t('runningPill'))} · ${Math.round(running[0].elapsed_sec)}s</span>`;
}

function renderJobsSummaryMeta(): string {
  const jobs = state?.jobs || [];
  const sessions = state?.sessions || [];
  const running = jobs.filter((j) => j.status === 'running');
  return `
    ${running.length > 0 ? `<span class="pill info">${running.length} ${escapeHtml(t('runningPill'))} · ${Math.round(running[0].elapsed_sec)}s</span>` : ''}
    <span class="muted">${jobs.length} ${escapeHtml(t('jobs'))} · ${sessions.length} ${escapeHtml(t('sessions'))} ${jobsExpanded ? '▾' : '▸'}</span>
  `;
}

function renderJobMetaHtml(j: PanelState['jobs'][number]): string {
  const isRunning = j.status === 'running';
  const idleSec = isRunning && typeof j.idle_sec === 'number' ? j.idle_sec : null;
  const eventsText =
    typeof j.events_count === 'number' && (isRunning || j.events_count > 0)
      ? ` · ${j.events_count} ${escapeHtml(t('eventsLabel'))}`
      : '';
  const idleBadge =
    idleSec !== null && idleSec >= 15
      ? ` <span class="pill ${idleSec >= 60 ? 'warn' : ''}">${escapeHtml(t('idleLabel'))} ${idleSec}s</span>`
      : '';
  return `${escapeHtml(j.kind)} · ${escapeHtml(j.mode)} · ${j.elapsed_sec}s${eventsText}${idleBadge}`;
}

function renderActivityError(): string {
  return activityError ? `<div class="banner warn">${escapeHtml(activityError)}</div>` : '';
}

function renderJobsList(): string {
  const jobs = state?.jobs || [];
  return `
    <div class="muted">${escapeHtml(t('jobs'))}</div>
    ${
      jobs.length === 0
        ? `<div class="muted">${escapeHtml(t('noJobs'))}</div>`
        : jobs
            .map((j) => {
              const isRunning = j.status === 'running';
              const isPending = pendingJobId === j.job_id;
              return `
                <div class="list-item">
                  <div class="item-main">
                    <div class="item-title">${escapeHtml(j.job_id)} · ${escapeHtml(j.status)} (${escapeHtml(j.profile)})${j.timed_out ? ' · timeout' : ''}</div>
                    <div class="muted" data-job-meta="${escapeHtml(j.job_id)}">${renderJobMetaHtml(j)}</div>
                  </div>
                  <div class="actions">
                    ${
                      isRunning
                        ? `<button class="btn danger" data-cancel-job="${escapeHtml(j.job_id)}" ${isPending ? 'disabled' : ''}>${isPending ? '...' : escapeHtml(t('cancel'))}</button>`
                        : ''
                    }
                  </div>
                </div>`;
            })
            .join('')
    }
  `;
}

function renderSessionsList(): string {
  const sessions = state?.sessions || [];
  return `
    <div class="muted" style="margin-top:4px">${escapeHtml(t('sessions'))}</div>
    ${
      sessions.length === 0
        ? `<div class="muted">${escapeHtml(t('noSessions'))}</div>`
        : sessions
            .map((s) => {
              const armed = confirmDeleteSessionId === s.session_id;
              const isPending = pendingSessionId === s.session_id;
              return `
                <div class="list-item">
                  <div class="item-main">
                    <div class="item-title">${escapeHtml(s.summary || s.session_id)}</div>
                    <div class="muted">${escapeHtml(s.session_id.slice(0, 12))} · ${escapeHtml(s.status)} · ${escapeHtml(s.model || 'inherited')}</div>
                  </div>
                  <div class="actions">
                    ${
                      armed
                        ? `<button class="btn danger" data-confirm-del="${escapeHtml(s.session_id)}" ${isPending ? 'disabled' : ''}>${isPending ? '...' : escapeHtml(t('confirmDel'))}</button>
                           <button class="btn" id="btn-cancel-del" ${isPending ? 'disabled' : ''}>${escapeHtml(t('keep'))}</button>`
                        : `<button class="btn" data-archive-session="${escapeHtml(s.session_id)}" ${isPending ? 'disabled' : ''}>${isPending ? '...' : escapeHtml(t('archive'))}</button>
                           <button class="btn danger" data-arm-del="${escapeHtml(s.session_id)}" ${isPending ? 'disabled' : ''}>${escapeHtml(t('del'))}</button>`
                    }
                  </div>
                </div>`;
            })
            .join('')
    }
  `;
}

function renderJobsSessionsBody(): string {
  return `
    <div id="activity-error-slot">${renderActivityError()}</div>
    <div id="jobs-list-slot">${renderJobsList()}</div>
    <div id="sessions-list-slot">${renderSessionsList()}</div>
  `;
}

function patchJobsAndSessionsDom() {
  const hdrPill = document.getElementById('hdr-running-pill');
  if (hdrPill) {
    hdrPill.innerHTML = renderHeaderRunningPill();
  }
  const meta = document.getElementById('jobs-summary-meta');
  if (meta) {
    meta.innerHTML = renderJobsSummaryMeta();
  }

  const errSlot = document.getElementById('activity-error-slot');
  if (errSlot) {
    errSlot.innerHTML = renderActivityError();
  }

  const jobsSlot = document.getElementById('jobs-list-slot');
  const jobs = state?.jobs || [];
  const nextJobsStructureSig = computeJobsStructureSig(jobs, pendingJobId);
  if (jobsSlot) {
    if (nextJobsStructureSig === lastJobsStructureSig) {
      for (const j of jobs) {
        const metaEl = jobsSlot.querySelector<HTMLElement>(
          `[data-job-meta="${CSS.escape(j.job_id)}"]`
        );
        if (metaEl) {
          metaEl.innerHTML = renderJobMetaHtml(j);
        }
      }
    } else {
      jobsSlot.innerHTML = renderJobsList();
      bindJobsListHandlers(jobsSlot);
      lastJobsStructureSig = nextJobsStructureSig;
    }
  } else {
    lastJobsStructureSig = nextJobsStructureSig;
  }

  const sessionsSlot = document.getElementById('sessions-list-slot');
  const sessions = state?.sessions || [];
  const nextSessionsSig = computeSessionsSig(
    sessions,
    confirmDeleteSessionId,
    pendingSessionId
  );
  if (sessionsSlot) {
    if (nextSessionsSig !== lastSessionsSig) {
      sessionsSlot.innerHTML = renderSessionsList();
      bindSessionsListHandlers(sessionsSlot);
      lastSessionsSig = nextSessionsSig;
    }
  } else {
    lastSessionsSig = nextSessionsSig;
  }
}

function updateJobsRefreshButtonDom() {
  const btn = document.getElementById('btn-refresh-jobs') as HTMLButtonElement | null;
  if (!btn) return;
  btn.disabled = jobsRefreshBusy;
  btn.textContent = jobsRefreshBusy ? '...' : '↻';
}

function clearActivityPollTimer() {
  if (activityPollTimer !== null) {
    clearTimeout(activityPollTimer);
    activityPollTimer = null;
  }
}

function scheduleActivityPoll() {
  clearActivityPollTimer();
  if (!state || document.visibilityState === 'hidden') {
    return;
  }
  const hasRunning = (state.jobs || []).some((j) => j.status === 'running');
  const intervalMs = hasRunning ? 2500 : 8000;
  activityPollTimer = setTimeout(() => {
    void refreshActivity(false);
  }, intervalMs);
}

async function refreshActivity(manual = false) {
  if (!state) {
    return;
  }
  if (!manual && document.visibilityState === 'hidden') {
    return;
  }
  if (activityRefreshInFlight) {
    queuedActivityRefresh = {
      queued: true,
      manual: queuedActivityRefresh.manual || manual,
    };
    return;
  }
  clearActivityPollTimer();
  activityRefreshInFlight = true;
  const startRev = stateRevision;
  if (manual) {
    jobsRefreshBusy = true;
    activityError = null;
    updateJobsRefreshButtonDom();
    patchJobsAndSessionsDom();
  }
  try {
    const [jobsSettled, sessionsSettled] = await Promise.allSettled([
      app.callServerTool({ name: 'app_manage_job', arguments: { action: 'list' } }),
      app.callServerTool({ name: 'app_manage_session', arguments: { action: 'list' } }),
    ]);
    if (!state || startRev !== stateRevision) {
      return;
    }

    let nextJobs = state.jobs;
    let nextSessions = state.sessions;
    const errors: string[] = [];

    if (jobsSettled.status === 'fulfilled') {
      const jobsPayload = parseToolPayload(jobsSettled.value as any);
      const errMsg = extractToolError(jobsSettled.value, jobsPayload, 'Failed to refresh jobs.');
      if (errMsg) {
        errors.push(errMsg);
      } else if (Array.isArray(jobsPayload?.jobs)) {
        nextJobs = jobsPayload.jobs;
      }
    } else {
      errors.push(
        jobsSettled.reason instanceof Error
          ? jobsSettled.reason.message
          : String(jobsSettled.reason)
      );
    }

    if (sessionsSettled.status === 'fulfilled') {
      const sessionsPayload = parseToolPayload(sessionsSettled.value as any);
      const errMsg = extractToolError(
        sessionsSettled.value,
        sessionsPayload,
        'Failed to refresh sessions.'
      );
      if (errMsg) {
        errors.push(errMsg);
      } else if (Array.isArray(sessionsPayload?.sessions)) {
        nextSessions = sessionsPayload.sessions;
      }
    } else {
      errors.push(
        sessionsSettled.reason instanceof Error
          ? sessionsSettled.reason.message
          : String(sessionsSettled.reason)
      );
    }

    lastActivityRefreshMs = Date.now();
    const prevError = activityError;
    if (manual) {
      activityError = errors.length > 0 ? errors.join(' | ') : null;
    }

    const nextSig = computeActivitySig(nextJobs, nextSessions);
    if (nextSig !== lastActivitySig || activityError !== prevError) {
      state.jobs = nextJobs;
      state.sessions = nextSessions;
      lastActivitySig = nextSig;
      if (
        confirmDeleteSessionId &&
        !nextSessions.some((s: { session_id: string }) => s.session_id === confirmDeleteSessionId)
      ) {
        confirmDeleteSessionId = null;
      }
      patchJobsAndSessionsDom();
    }
  } catch (err) {
    if (manual) {
      activityError = err instanceof Error ? err.message : String(err);
      patchJobsAndSessionsDom();
    }
  } finally {
    activityRefreshInFlight = false;
    if (manual) {
      jobsRefreshBusy = false;
      updateJobsRefreshButtonDom();
    }
    const nextQueued = queuedActivityRefresh;
    if (nextQueued.queued) {
      queuedActivityRefresh = { queued: false, manual: false };
      void refreshActivity(nextQueued.manual);
    } else {
      scheduleActivityPoll();
    }
  }
}

async function checkUpdates(forceRefresh: boolean) {
  updateCheckBusy = true;
  if (forceRefresh) {
    updateError = null;
    updateNote = null;
  }
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_check_update',
      arguments: { force_refresh: forceRefresh },
    });
    const parsed = parseToolPayload(res as any);
    if ((res as any)?.isError || parsed?.error) {
      throw new Error(parsed?.error || 'Update check failed.');
    }
    if (parsed?.state) {
      commitFullState(parsed.state as PanelState);
    }
    if (parsed?.ok === false && parsed?.error && forceRefresh) {
      updateError = parsed.error;
    } else if (
      forceRefresh &&
      parsed?.ok &&
      !parsed?.update_available &&
      !parsed?.restart_required
    ) {
      updateNote = `${t('upToDate')} (v${parsed.disk_version || state?.version || ''})`;
    }
  } catch (err) {
    if (forceRefresh) {
      updateError = err instanceof Error ? err.message : String(err);
    }
  } finally {
    updateCheckBusy = false;
    render();
  }
}

async function applyPluginUpdate() {
  if (!state?.update?.latest_version) return;
  updateBusy = true;
  updateError = null;
  updateNote = null;
  render();
  try {
    const res = await app.callServerTool({
      name: 'app_apply_update',
      arguments: {
        confirmed: true,
        expected_version: state.update.latest_version,
      },
    });
    const parsed = parseToolPayload(res as any);
    if ((res as any)?.isError || parsed?.error || parsed?.ok === false) {
      throw new Error(parsed?.error || 'Failed to apply plugin update.');
    }
    if (parsed?.state) {
      commitFullState(parsed.state as PanelState);
    } else if (state?.update && parsed?.updated_version) {
      state.update = {
        ...state.update,
        disk_version: parsed.updated_version,
        restart_required: true,
        update_available: false,
      };
    }
    updateConfirmPending = false;
  } catch (err) {
    updateConfirmPending = false;
    updateError = err instanceof Error ? err.message : String(err);
  } finally {
    updateBusy = false;
    render();
  }
}

function renderUpdateBanner(): string {
  const upd = state?.update;
  if (!upd) return '';
  if (upd.restart_required && upd.disk_version) {
    return `<div class="banner success">${escapeHtml(t('updateRestartBanner'))}: <strong>v${escapeHtml(upd.disk_version)}</strong></div>`;
  }
  if (!upd.update_available || !upd.latest_version) return '';
  const fromVer = upd.disk_version || state?.version || '?';
  const toVer = upd.latest_version;
  return `
    <div class="banner info">
      <div class="row-between">
        <span>${escapeHtml(t('updateAvailableBanner'))}: <strong>v${escapeHtml(fromVer)} → v${escapeHtml(toVer)}</strong></span>
        ${
          !upd.source_checkout_blocked && !updateConfirmPending
            ? `<button class="btn primary" id="btn-start-update" ${updateBusy ? 'disabled' : ''}>${escapeHtml(t('updateBtn'))} v${escapeHtml(toVer)}</button>`
            : ''
        }
      </div>
      ${
        upd.source_checkout_blocked
          ? `<div class="muted" style="margin-top:4px">${escapeHtml(t('updateSourceBlocked'))}</div>`
          : updateConfirmPending
            ? `<div class="muted" style="margin-top:4px">${escapeHtml(t('updateConfirmHint'))}</div>
               <div class="actions" style="margin-top:6px">
                 <button class="btn primary" id="btn-confirm-update" ${updateBusy ? 'disabled' : ''}>${escapeHtml(updateBusy ? t('updatingBtn') : t('confirmUpdateBtn'))}</button>
                 <button class="btn" id="btn-cancel-update" ${updateBusy ? 'disabled' : ''}>${escapeHtml(t('cancel'))}</button>
               </div>`
            : ''
      }
    </div>
  `;
}

function renderQuotaBox(label: string, win: UsageWindow | null, warnPct: number, minPct: number): string {
  if (!win || win.remaining_percent === null) {
    return `<div class="quota-box"><div class="quota-top"><span>${escapeHtml(label)}</span><span class="muted">--</span></div><div class="bar-track"><div class="bar-fill" style="width:0%"></div></div></div>`;
  }
  const pct = win.remaining_percent;
  const cls = pct < minPct ? 'danger' : pct <= warnPct ? 'warn' : '';
  return `
    <div class="quota-box">
      <div class="quota-top">
        <span>${escapeHtml(label)}</span>
        <span class="quota-pct">${pct}%</span>
      </div>
      <div class="bar-track"><div class="bar-fill ${cls}" style="width:${pct}%"></div></div>
      <div class="muted">${escapeHtml(t('resetsIn'))}: ${escapeHtml(formatDuration(win.resets_at_ms))}</div>
    </div>
  `;
}

function renderProfileEditor(tier: 'fast' | 'deep'): string {
  if (!state) return '';
  const prof = state.config.profiles[tier];
  const models = state.catalog.models || [];
  const inCatalog = models.some((m) => m.slug === prof.model);
  const isCustom = customModelDraft[tier] || (prof.model !== 'inherit' && !inCatalog);
  const selectedModelMeta = models.find((m) => m.slug === prof.model);
  const levels = selectedModelMeta?.supported_reasoning_levels?.length
    ? selectedModelMeta.supported_reasoning_levels.map((l) => l.effort)
    : DEFAULT_EFFORTS;
  const effortOptions = ['inherit', ...levels.filter((e) => e !== 'inherit')];
  if (prof.reasoning_effort !== 'inherit' && !effortOptions.includes(prof.reasoning_effort)) {
    effortOptions.push(prof.reasoning_effort);
  }

  return `
    <div class="profile-box">
      <div class="profile-head">
        <span>${tier === 'fast' ? 'Fast (Sol)' : 'Deep (Astra)'}</span>
        ${state.config.default_profile === tier ? '<span class="pill info">default</span>' : ''}
      </div>
      <div class="field">
        <label>${escapeHtml(t('modelLabel'))}</label>
        <select data-profile-model-select="${tier}">
          <option value="inherit" ${prof.model === 'inherit' ? 'selected' : ''}>${escapeHtml(t('inheritOpt'))}</option>
          ${models
            .map(
              (m) =>
                `<option value="${escapeHtml(m.slug)}" ${!isCustom && prof.model === m.slug ? 'selected' : ''}>${escapeHtml(m.display_name)} (${escapeHtml(m.slug)})</option>`
            )
            .join('')}
          <option value="__custom__" ${isCustom ? 'selected' : ''}>${escapeHtml(t('customOpt'))}</option>
        </select>
        ${
          isCustom
            ? `<input type="text" data-profile-model-custom="${tier}" value="${escapeHtml(prof.model === 'inherit' ? '' : prof.model)}" placeholder="gpt-6.2-..." />`
            : ''
        }
      </div>
      <div class="field">
        <label>${escapeHtml(t('effortLabel'))}</label>
        <select data-profile-effort="${tier}">
          ${effortOptions
            .map(
              (eff) =>
                `<option value="${escapeHtml(eff)}" ${prof.reasoning_effort === eff ? 'selected' : ''}>${eff === 'inherit' ? escapeHtml(t('inheritOpt')) : escapeHtml(eff)}</option>`
            )
            .join('')}
        </select>
      </div>
    </div>
  `;
}

function formatAge(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec)) return '';
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h`;
}

function renderAccountsCard(): string {
  const vault = state?.accounts;
  if (!vault) return '';
  const slots = vault.slots || [];
  const hasAlert = Boolean(
    accountError ||
      vault.pending_journal ||
      vault.lock_info?.present ||
      vault.seat_identity_mismatch ||
      (vault.duplicate_identity_slots?.length || 0) > 0
  );
  const isOpen = accountsExpanded || Boolean(dryRunPreview) || hasAlert;
  const activeSummary = vault.active_slot
    ? `${vault.active_slot}${vault.seat_email_prefix ? ` (${vault.seat_email_prefix})` : ''}`
    : vault.seat_present
      ? vault.seat_email_prefix || 'seat'
      : 'uninitialized';

  return `
    <details class="card" id="sec-accounts" ${isOpen ? 'open' : ''}>
      <summary>
        <span>${escapeHtml(t('accountsTitle'))}</span>
        <span class="actions">
          ${hasAlert ? '<span class="pill warn">!</span>' : ''}
          <span class="pill info">${escapeHtml(activeSummary)}</span>
          <span class="muted">${slots.length} ${isOpen ? '▾' : '▸'}</span>
        </span>
      </summary>
      ${
        !vault.initialized && vault.seat_present
          ? `<div class="actions" style="margin-top:6px">
               <button class="btn primary" id="btn-init-vault" ${accountBusy ? 'disabled' : ''}>${escapeHtml(t('initVault'))}</button>
             </div>`
          : ''
      }
      ${
        accountError ? `<div class="banner danger">${escapeHtml(accountError)}</div>` : ''
      }
      ${
        vault.pending_journal || vault.lock_info?.present
          ? `<div class="banner warn">
               <div>${escapeHtml(t('journalWarn'))}</div>
               <div class="actions" style="margin-top:6px">
                 <button class="btn primary" id="btn-recover-vault" ${accountBusy ? 'disabled' : ''}>${escapeHtml(t('recoverBtn'))}</button>
               </div>
             </div>`
          : ''
      }
      ${
        (vault.duplicate_identity_slots?.length || 0) > 0
          ? `<div class="banner warn">${escapeHtml(t('duplicateWarn'))} (${escapeHtml(vault.duplicate_identity_slots!.join(', '))})</div>`
          : ''
      }
      ${
        vault.seat_identity_mismatch
          ? `<div class="banner warn">${escapeHtml(t('mismatchWarn'))}</div>`
          : ''
      }
      ${
        !vault.initialized && slots.length === 0
          ? `<div class="muted">${escapeHtml(t('vaultNotInit'))}${vault.seat_present ? ` (${escapeHtml(vault.seat_email_prefix || 'seat')} · ${escapeHtml(vault.seat_hash8 || '')})` : ''}</div>`
          : slots
              .map((s) => {
                const q = s.cached_quota;
                const qSummary = q
                  ? `5h ${q.five_hour_remaining_pct ?? '?'}% · 7d ${q.weekly_remaining_pct ?? '?'}% (${escapeHtml(t('cacheAge'))} ${escapeHtml(formatAge(q.cache_age_sec))})`
                  : t('noCachedQuota');
                return `
                  <div class="account-card ${s.active ? 'active' : ''}">
                    <div class="row-between">
                      <div>
                        <strong>${escapeHtml(s.slot)}</strong>
                        ${s.email_prefix ? `<span class="muted">(${escapeHtml(s.email_prefix)})</span>` : ''}
                        ${s.active ? `<span class="pill ok">${escapeHtml(t('activeBadge'))}</span>` : ''}
                        ${q?.plan_type ? `<span class="pill">${escapeHtml(q.plan_type)}</span>` : ''}
                      </div>
                      <div class="actions">
                        <span class="muted">${escapeHtml(s.hash8 || '')}</span>
                        ${
                          !s.active && vault.initialized
                            ? `<button class="btn" data-dry-run-slot="${escapeHtml(s.slot)}" ${accountBusy ? 'disabled' : ''}>${escapeHtml(t('switchBtn'))}</button>`
                            : ''
                        }
                      </div>
                    </div>
                    <div class="muted">${escapeHtml(qSummary)}</div>
                  </div>
                `;
              })
              .join('')
      }
      ${
        dryRunPreview
          ? `<div class="banner ${dryRunPreview.can_switch ? 'info' : 'warn'}">
               <div><strong>${escapeHtml(dryRunPreview.source_slot || '?')} → ${escapeHtml(dryRunPreview.target_slot)}</strong>${dryRunPreview.target_email_prefix ? ` (${escapeHtml(dryRunPreview.target_email_prefix)})` : ''}</div>
               <div style="margin-top:3px">${escapeHtml(dryRunPreview.plan_summary)}</div>
               ${
                 dryRunPreview.warnings.length > 0 && dryRunPreview.can_switch
                   ? `<div class="muted" style="margin-top:3px">${escapeHtml(dryRunPreview.warnings.join(' '))}</div>`
                   : ''
               }
               <div class="actions" style="margin-top:6px">
                 <button class="btn primary" id="btn-confirm-switch" ${!dryRunPreview.can_switch || accountBusy ? 'disabled' : ''}>${escapeHtml(accountBusy ? t('switchingBtn') : t('confirmSwitchBtn'))}</button>
                 <button class="btn" id="btn-cancel-switch" ${accountBusy ? 'disabled' : ''}>${escapeHtml(t('cancel'))}</button>
               </div>
             </div>`
          : ''
      }
    </details>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;
  if (!state) {
    root.innerHTML = `<div class="muted">Loading Codex Bridge...</div>`;
    return;
  }

  lastActivitySig = computeActivitySig(state.jobs || [], state.sessions || []);
  const snap = state.runtime_state?.quota_snapshot || null;
  const qp = state.config.quota_policy;
  const guardCls =
    state.quota_guard?.quotaState === 'limited'
      ? 'danger'
      : state.quota_guard?.quotaState === 'warn'
        ? 'warn'
        : 'ok';
  const modeKey = `modeDesc_${state.config.mode.replace(/-/g, '_')}`;
  const tomlDefaults = state.catalog?.toml_defaults;
  const upd = state.update;
  const hasNewUpdate = Boolean(upd?.update_available && upd?.latest_version && !upd?.restart_required);

  root.innerHTML = `
    <div class="header">
      <div class="brand">
        <span>Codex Bridge</span>
        <span class="pill">v${escapeHtml(state.version)}</span>
        <span class="pill ${guardCls}">${escapeHtml(state.quota_guard?.quotaState || 'ok')}</span>
        ${snap?.plan_type ? `<span class="pill">${escapeHtml(snap.plan_type)}</span>` : ''}
        <span id="hdr-running-pill">${renderHeaderRunningPill()}</span>
        ${hasNewUpdate ? `<span class="pill info">v${escapeHtml(upd!.latest_version!)}!</span>` : ''}
      </div>
      <div class="actions">
        ${saveBadge ? `<span class="save-status">${escapeHtml(saveBadge)}</span>` : ''}
        ${updateNote ? `<span class="save-status">${escapeHtml(updateNote)}</span>` : ''}
        <button class="btn" id="btn-check-update" ${updateCheckBusy || updateBusy ? 'disabled' : ''}>
          ${escapeHtml(updateCheckBusy ? t('checkingUpdate') : t('checkUpdate'))}
        </button>
      </div>
    </div>

    ${renderUpdateBanner()}
    ${updateError ? `<div class="banner warn">${escapeHtml(updateError)}</div>` : ''}

    ${
      state.auth_switched
        ? `<div class="banner success">${escapeHtml(t('switchedBanner'))}</div>`
        : ''
    }
    ${
      state.runtime_state?.last_quota_hit
        ? `<div class="banner danger">${escapeHtml(t('latchBanner'))}</div>`
        : ''
    }
    ${usageError ? `<div class="banner warn">${escapeHtml(usageError)}</div>` : ''}

    <div class="card">
      <div class="card-head">
        <span class="card-title">${escapeHtml(t('quotaTitle'))}</span>
        <div class="actions">
          ${
            snap?.credits?.unlimited || snap?.credits?.has_credits
              ? `<span class="pill info">${escapeHtml(t('extraCredits'))}</span>`
              : ''
          }
          <button class="btn primary" id="btn-refresh-usage" ${loadingUsage ? 'disabled' : ''}>
            ${escapeHtml(loadingUsage ? t('refreshing') : t('refresh'))}
          </button>
        </div>
      </div>
      ${
        snap
          ? `<div class="quota-grid">
               ${renderQuotaBox(t('fiveHour'), snap.five_hour, qp.warn_threshold_pct, qp.min_five_hour_remaining_pct)}
               ${renderQuotaBox(t('weekly'), snap.weekly, qp.warn_threshold_pct, qp.min_weekly_remaining_pct)}
             </div>`
          : `<div class="muted">${escapeHtml(t('noQuotaYet'))}</div>`
      }
      ${
        snap?.reset_credits?.available_count > 0
          ? `<div class="row-between">
               <span class="muted">${escapeHtml(t('resetCredits'))}: <strong>${snap.reset_credits.available_count}</strong></span>
               <span class="muted">${escapeHtml(
                 snap.reset_credits.available[0]
                   ? `${snap.reset_credits.available[0].title} (${formatDuration(snap.reset_credits.available[0].expires_at_ms)})`
                   : ''
               )}</span>
             </div>`
          : ''
      }
    </div>

    <div class="card">
      <div class="card-head">
        <span class="card-title">${escapeHtml(t('modeTitle'))}</span>
        ${
          state.config.mode === 'peer' && state.config.workflow
            ? (() => {
                const wf = state.config.workflow;
                const isAuto = wf.design === 'auto' && wf.code === 'agy' && wf.verify === 'auto';
                const is2a =
                  wf.design === 'agy_plus_astra' &&
                  wf.code === 'agy' &&
                  wf.verify === 'tests_plus_review_deep';
                const is2b =
                  wf.design === 'agy_plus_astra' &&
                  wf.code === 'split_sol' &&
                  wf.verify === 'tests_plus_review_deep';
                return `<div class="actions">
                  <button class="btn ${isAuto ? 'primary' : ''}" id="btn-peer-auto">${escapeHtml(t('peerAuto'))}</button>
                  <button class="btn ${is2a ? 'primary' : ''}" id="btn-peer-2a">${escapeHtml(t('peer2a'))}</button>
                  <button class="btn ${is2b ? 'primary' : ''}" id="btn-peer-2b">${escapeHtml(t('peer2b'))}</button>
                </div>`;
              })()
            : ''
        }
      </div>
      <div class="mode-grid">
        ${(Object.keys(MODE_LABELS) as ModeId[])
          .map(
            (m) =>
              `<button class="mode-btn ${state!.config.mode === m ? 'active' : ''}" data-mode="${m}">${escapeHtml(MODE_LABELS[m])}</button>`
          )
          .join('')}
      </div>
      <div class="muted">${escapeHtml(t(modeKey))}</div>
      ${
        state.config.workflow
          ? `<div class="flow-strip">
               <div class="field">
                 <label>${escapeHtml(t('flowDesign'))}</label>
                 <select id="sel-wf-design">
                   <option value="auto" ${state.config.workflow.design === 'auto' ? 'selected' : ''}>${escapeHtml(t('flowDesignAuto'))}</option>
                   <option value="agy" ${state.config.workflow.design === 'agy' ? 'selected' : ''}>${escapeHtml(t('flowDesignAgy'))}</option>
                   <option value="agy_plus_astra" ${state.config.workflow.design === 'agy_plus_astra' ? 'selected' : ''}>${escapeHtml(t('flowDesignAstra'))}</option>
                 </select>
               </div>
               <div class="flow-arrow">→</div>
               <div class="field">
                 <label>${escapeHtml(t('flowCode'))}</label>
                 <select id="sel-wf-code">
                   <option value="agy" ${state.config.workflow.code === 'agy' ? 'selected' : ''}>${escapeHtml(t('flowCodeAgy'))}</option>
                   <option value="split_sol" ${state.config.workflow.code === 'split_sol' ? 'selected' : ''}>${escapeHtml(t('flowCodeSplit'))}</option>
                   <option value="codex_offload" ${state.config.workflow.code === 'codex_offload' ? 'selected' : ''}>${escapeHtml(t('flowCodeOffload'))}</option>
                 </select>
               </div>
               <div class="flow-arrow">→</div>
               <div class="field">
                 <label>${escapeHtml(t('flowVerify'))}</label>
                 <select id="sel-wf-verify">
                   <option value="auto" ${state.config.workflow.verify === 'auto' ? 'selected' : ''}>${escapeHtml(t('flowVerifyAuto'))}</option>
                   <option value="tests_only" ${state.config.workflow.verify === 'tests_only' ? 'selected' : ''}>${escapeHtml(t('flowVerifyTests'))}</option>
                   <option value="tests_plus_review_fast" ${state.config.workflow.verify === 'tests_plus_review_fast' ? 'selected' : ''}>${escapeHtml(t('flowVerifyFast'))}</option>
                   <option value="tests_plus_review_deep" ${state.config.workflow.verify === 'tests_plus_review_deep' ? 'selected' : ''}>${escapeHtml(t('flowVerifyDeep'))}</option>
                 </select>
               </div>
             </div>`
          : ''
      }
      ${state.workflow_line ? `<div class="muted">${escapeHtml(state.workflow_line)}</div>` : ''}
    </div>

    ${renderAccountsCard()}

    <div class="card">
      <div class="card-head">
        <span class="card-title">${escapeHtml(t('profilesTitle'))}</span>
        <div class="actions">
          <span class="muted">${escapeHtml(t('defaultProfile'))}:</span>
          <select id="sel-default-profile" style="width:auto">
            <option value="fast" ${state.config.default_profile === 'fast' ? 'selected' : ''}>fast</option>
            <option value="deep" ${state.config.default_profile === 'deep' ? 'selected' : ''}>deep</option>
          </select>
        </div>
      </div>
      <div class="profiles-grid">
        ${renderProfileEditor('fast')}
        ${renderProfileEditor('deep')}
      </div>
      ${
        tomlDefaults?.model || tomlDefaults?.model_reasoning_effort
          ? `<div class="muted">${escapeHtml(t('tomlHint'))}: model=${escapeHtml(tomlDefaults.model || 'unset')}, effort=${escapeHtml(tomlDefaults.model_reasoning_effort || 'unset')}</div>`
          : ''
      }
    </div>

    <details class="card" id="sec-policy" ${policyExpanded ? 'open' : ''}>
      <summary>
        <span>${escapeHtml(t('policyTitle'))}</span>
        <span class="muted">5h &lt; ${qp.min_five_hour_remaining_pct}% · 7d &lt; ${qp.min_weekly_remaining_pct}%</span>
      </summary>
      <div class="policy-grid">
        <label class="row-between"><span class="muted">${escapeHtml(t('autoGuard'))}</span><input type="checkbox" id="chk-auto-guard" ${qp.auto_guard ? 'checked' : ''} /></label>
        <label class="row-between"><span class="muted">${escapeHtml(t('autoFallback'))}</span><input type="checkbox" id="chk-auto-fallback" ${qp.auto_fallback_to_agy ? 'checked' : ''} /></label>
      </div>
      <div class="policy-grid">
        <div class="field"><label>${escapeHtml(t('min5h'))}</label><input type="number" id="num-min-5h" min="0" max="100" value="${qp.min_five_hour_remaining_pct}" /></div>
        <div class="field"><label>${escapeHtml(t('minWeekly'))}</label><input type="number" id="num-min-weekly" min="0" max="100" value="${qp.min_weekly_remaining_pct}" /></div>
        <div class="field"><label>${escapeHtml(t('warnPct'))}</label><input type="number" id="num-warn-pct" min="0" max="100" value="${qp.warn_threshold_pct}" /></div>
        <div class="field">
          <label>${escapeHtml(t('language'))}</label>
          <select id="sel-ui-lang">
            <option value="auto" ${state.config.ui.language === 'auto' ? 'selected' : ''}>auto</option>
            <option value="vi" ${state.config.ui.language === 'vi' ? 'selected' : ''}>Tiếng Việt</option>
            <option value="en" ${state.config.ui.language === 'en' ? 'selected' : ''}>English</option>
          </select>
        </div>
      </div>
    </details>

    <details class="card" id="sec-jobs-sessions" ${jobsExpanded ? 'open' : ''}>
      <summary>
        <span>${escapeHtml(t('jobsSessionsTitle'))}</span>
        <span class="actions">
          <span id="jobs-summary-meta" class="actions">${renderJobsSummaryMeta()}</span>
          <button type="button" class="btn compact" id="btn-refresh-jobs" title="${escapeHtml(t('refreshJobs'))}" ${jobsRefreshBusy ? 'disabled' : ''}>${jobsRefreshBusy ? '...' : '↻'}</button>
        </span>
      </summary>
      <div id="jobs-sessions-body" class="jobs-body">
        ${renderJobsSessionsBody()}
      </div>
    </details>

    <div class="panel-footer">
      <span class="muted">${escapeHtml(t('autoSaveHint'))}</span>
      <div class="actions">
        ${
          confirmResetArmed
            ? `<button class="btn danger" id="btn-confirm-reset">${escapeHtml(t('confirmReset'))}</button>
               <button class="btn" id="btn-cancel-reset">${escapeHtml(t('keep'))}</button>`
            : `<button class="btn warn" id="btn-arm-reset">${escapeHtml(t('resetDefaults'))}</button>`
        }
      </div>
    </div>
  `;

  syncActivityTrackingSigs();
  bindHandlers(root);
}

function bindJobsListHandlers(container: HTMLElement) {
  container.querySelectorAll<HTMLButtonElement>('[data-cancel-job]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const jobId = btn.dataset.cancelJob;
      if (!jobId || pendingJobId || pendingSessionId) return;
      pendingJobId = jobId;
      activityError = null;
      patchJobsAndSessionsDom();
      try {
        const res = await app.callServerTool({
          name: 'app_manage_job',
          arguments: { action: 'cancel', job_id: jobId },
        });
        const parsed = parseToolPayload(res as any);
        const errMsg = extractToolError(res, parsed, 'Failed to cancel job.');
        if (errMsg) {
          throw new Error(errMsg);
        }
        pendingJobId = null;
        await refreshActivity(true);
      } catch (err) {
        pendingJobId = null;
        activityError = err instanceof Error ? err.message : String(err);
        patchJobsAndSessionsDom();
      }
    });
  });
}

function bindSessionsListHandlers(container: HTMLElement) {
  container.querySelectorAll<HTMLButtonElement>('[data-archive-session]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sid = btn.dataset.archiveSession;
      if (!sid || pendingJobId || pendingSessionId) return;
      pendingSessionId = sid;
      activityError = null;
      patchJobsAndSessionsDom();
      try {
        const res = await app.callServerTool({
          name: 'app_manage_session',
          arguments: { action: 'archive', session_id: sid },
        });
        const parsed = parseToolPayload(res as any);
        const errMsg = extractToolError(res, parsed, 'Failed to archive session.');
        if (errMsg) {
          throw new Error(errMsg);
        }
        pendingSessionId = null;
        await refreshActivity(true);
      } catch (err) {
        pendingSessionId = null;
        activityError = err instanceof Error ? err.message : String(err);
        patchJobsAndSessionsDom();
      }
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-arm-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (pendingJobId || pendingSessionId) return;
      confirmDeleteSessionId = btn.dataset.armDel || null;
      activityError = null;
      patchJobsAndSessionsDom();
    });
  });

  container.querySelector('#btn-cancel-del')?.addEventListener('click', () => {
    if (pendingJobId || pendingSessionId) return;
    confirmDeleteSessionId = null;
    patchJobsAndSessionsDom();
  });

  container.querySelectorAll<HTMLButtonElement>('[data-confirm-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const sid = btn.dataset.confirmDel;
      if (!sid || pendingJobId || pendingSessionId) return;
      pendingSessionId = sid;
      activityError = null;
      patchJobsAndSessionsDom();
      try {
        const res = await app.callServerTool({
          name: 'app_manage_session',
          arguments: { action: 'delete', session_id: sid },
        });
        const parsed = parseToolPayload(res as any);
        const errMsg = extractToolError(res, parsed, 'Failed to delete session.');
        if (errMsg) {
          throw new Error(errMsg);
        }
        confirmDeleteSessionId = null;
        pendingSessionId = null;
        await refreshActivity(true);
      } catch (err) {
        pendingSessionId = null;
        activityError = err instanceof Error ? err.message : String(err);
        patchJobsAndSessionsDom();
      }
    });
  });
}

function bindHandlers(root: HTMLElement) {
  root.querySelector('#btn-check-update')?.addEventListener('click', () => {
    void checkUpdates(true);
  });
  root.querySelector('#btn-start-update')?.addEventListener('click', () => {
    updateConfirmPending = true;
    updateError = null;
    render();
  });
  root.querySelector('#btn-cancel-update')?.addEventListener('click', () => {
    updateConfirmPending = false;
    updateError = null;
    render();
  });
  root.querySelector('#btn-confirm-update')?.addEventListener('click', () => {
    void applyPluginUpdate();
  });

  root.querySelector('#btn-refresh-usage')?.addEventListener('click', () => {
    void refreshUsage(true);
  });

  root.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode as ModeId;
      void savePatch({ mode });
    });
  });

  root.querySelector('#btn-peer-auto')?.addEventListener('click', () => {
    void savePatch({
      mode: 'peer',
      workflow: { design: 'auto', code: 'agy', verify: 'auto' },
    });
  });
  root.querySelector('#btn-peer-2a')?.addEventListener('click', () => {
    void savePatch({
      mode: 'peer',
      workflow: { design: 'agy_plus_astra', code: 'agy', verify: 'tests_plus_review_deep' },
    });
  });
  root.querySelector('#btn-peer-2b')?.addEventListener('click', () => {
    void savePatch({
      mode: 'peer',
      workflow: { design: 'agy_plus_astra', code: 'split_sol', verify: 'tests_plus_review_deep' },
    });
  });

  root.querySelector('#sel-wf-design')?.addEventListener('change', (e) => {
    void savePatch({ workflow: { design: (e.target as HTMLSelectElement).value } });
  });
  root.querySelector('#sel-wf-code')?.addEventListener('change', (e) => {
    void savePatch({ workflow: { code: (e.target as HTMLSelectElement).value } });
  });
  root.querySelector('#sel-wf-verify')?.addEventListener('change', (e) => {
    void savePatch({ workflow: { verify: (e.target as HTMLSelectElement).value } });
  });

  root.querySelector<HTMLDetailsElement>('#sec-accounts')?.addEventListener('toggle', (e) => {
    const el = e.currentTarget as HTMLDetailsElement;
    accountsExpanded = el.open;
    const chev = el.querySelector('summary .muted');
    if (chev && state?.accounts) {
      chev.textContent = `${state.accounts.slots.length} ${el.open ? '▾' : '▸'}`;
    }
  });

  root.querySelector('#btn-recover-vault')?.addEventListener('click', async () => {
    accountBusy = true;
    accountError = null;
    render();
    try {
      const res = await app.callServerTool({
        name: 'app_account_recover',
        arguments: {},
      });
      const parsed = parseToolPayload(res);
      if (parsed?.error) throw new Error(parsed.error);
      if (parsed?.state) commitFullState(parsed.state);
      dryRunPreview = null;
    } catch (err) {
      accountError = err instanceof Error ? err.message : String(err);
    } finally {
      accountBusy = false;
      render();
    }
  });

  root.querySelector('#btn-init-vault')?.addEventListener('click', async () => {
    accountBusy = true;
    accountError = null;
    render();
    try {
      const res = await app.callServerTool({
        name: 'app_account_init',
        arguments: { slot_name: 'acc1' },
      });
      const parsed = parseToolPayload(res);
      if (parsed?.error) throw new Error(parsed.error);
      if (parsed?.state) commitFullState(parsed.state);
    } catch (err) {
      accountError = err instanceof Error ? err.message : String(err);
    } finally {
      accountBusy = false;
      render();
    }
  });

  root.querySelectorAll<HTMLButtonElement>('[data-dry-run-slot]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetSlot = btn.dataset.dryRunSlot;
      if (!targetSlot) return;
      accountBusy = true;
      accountError = null;
      render();
      try {
        const res = await app.callServerTool({
          name: 'app_account_dry_run',
          arguments: { target_slot: targetSlot },
        });
        const parsed = parseToolPayload(res);
        if (parsed?.error) throw new Error(parsed.error);
        dryRunPreview = parsed as DryRunPreview;
      } catch (err) {
        accountError = err instanceof Error ? err.message : String(err);
      } finally {
        accountBusy = false;
        render();
      }
    });
  });

  root.querySelector('#btn-cancel-switch')?.addEventListener('click', () => {
    dryRunPreview = null;
    accountError = null;
    render();
  });

  root.querySelector('#btn-confirm-switch')?.addEventListener('click', async () => {
    if (!dryRunPreview) return;
    accountBusy = true;
    accountError = null;
    render();
    try {
      const res = await app.callServerTool({
        name: 'app_account_switch',
        arguments: {
          target_slot: dryRunPreview.target_slot,
          expected_generation: dryRunPreview.generation,
          confirmed: true,
        },
      });
      const parsed = parseToolPayload(res);
      if (parsed?.error) throw new Error(parsed.error);
      if (parsed?.state) commitFullState(parsed.state);
      dryRunPreview = null;
    } catch (err) {
      accountError = err instanceof Error ? err.message : String(err);
    } finally {
      accountBusy = false;
      render();
    }
  });

  root.querySelector('#sel-default-profile')?.addEventListener('change', (e) => {
    const val = (e.target as HTMLSelectElement).value as 'fast' | 'deep';
    void savePatch({ default_profile: val });
  });

  for (const tier of ['fast', 'deep'] as const) {
    root.querySelector(`[data-profile-model-select="${tier}"]`)?.addEventListener('change', (e) => {
      const val = (e.target as HTMLSelectElement).value;
      if (val === '__custom__') {
        customModelDraft[tier] = true;
        render();
        return;
      }
      customModelDraft[tier] = false;
      void savePatch({ profiles: { [tier]: { model: val } } });
    });

    root.querySelector(`[data-profile-model-custom="${tier}"]`)?.addEventListener('change', (e) => {
      const val = (e.target as HTMLInputElement).value.trim() || 'inherit';
      void savePatch({ profiles: { [tier]: { model: val } } });
    });

    root.querySelector(`[data-profile-effort="${tier}"]`)?.addEventListener('change', (e) => {
      const val = (e.target as HTMLSelectElement).value;
      void savePatch({ profiles: { [tier]: { reasoning_effort: val } } });
    });
  }

  root.querySelector('#chk-auto-guard')?.addEventListener('change', (e) => {
    void savePatch({ quota_policy: { auto_guard: (e.target as HTMLInputElement).checked } });
  });
  root.querySelector('#chk-auto-fallback')?.addEventListener('change', (e) => {
    void savePatch({
      quota_policy: { auto_fallback_to_agy: (e.target as HTMLInputElement).checked },
    });
  });
  root.querySelector('#num-min-5h')?.addEventListener('change', (e) => {
    void savePatch({
      quota_policy: { min_five_hour_remaining_pct: Number((e.target as HTMLInputElement).value) },
    });
  });
  root.querySelector('#num-min-weekly')?.addEventListener('change', (e) => {
    void savePatch({
      quota_policy: { min_weekly_remaining_pct: Number((e.target as HTMLInputElement).value) },
    });
  });
  root.querySelector('#num-warn-pct')?.addEventListener('change', (e) => {
    void savePatch({
      quota_policy: { warn_threshold_pct: Number((e.target as HTMLInputElement).value) },
    });
  });
  root.querySelector('#sel-ui-lang')?.addEventListener('change', (e) => {
    void savePatch({ ui: { language: (e.target as HTMLSelectElement).value } });
  });

  root.querySelector<HTMLDetailsElement>('#sec-policy')?.addEventListener('toggle', (e) => {
    policyExpanded = (e.currentTarget as HTMLDetailsElement).open;
  });

  root.querySelector<HTMLDetailsElement>('#sec-jobs-sessions')?.addEventListener('toggle', (e) => {
    const el = e.currentTarget as HTMLDetailsElement;
    const wasOpen = jobsExpanded;
    jobsExpanded = el.open;
    const meta = document.getElementById('jobs-summary-meta');
    if (meta) {
      meta.innerHTML = renderJobsSummaryMeta();
    }
    if (!wasOpen && el.open && document.visibilityState !== 'hidden') {
      void refreshActivity(false);
    }
  });

  root.querySelector('#btn-refresh-jobs')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    void refreshActivity(true);
  });

  root.querySelector('#btn-arm-reset')?.addEventListener('click', () => {
    confirmResetArmed = true;
    render();
  });
  root.querySelector('#btn-cancel-reset')?.addEventListener('click', () => {
    confirmResetArmed = false;
    render();
  });
  root.querySelector('#btn-confirm-reset')?.addEventListener('click', () => {
    void savePatch({ reset: true });
  });

  const jobsSlot = root.querySelector('#jobs-list-slot') as HTMLElement | null;
  if (jobsSlot) {
    bindJobsListHandlers(jobsSlot);
  }
  const sessionsSlot = root.querySelector('#sessions-list-slot') as HTMLElement | null;
  if (sessionsSlot) {
    bindSessionsListHandlers(sessionsSlot);
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    clearActivityPollTimer();
    return;
  }
  if (state && Date.now() - lastActivityRefreshMs >= 1500) {
    void refreshActivity(false);
  } else {
    scheduleActivityPoll();
  }
});

window.addEventListener('focus', () => {
  if (!state || document.visibilityState === 'hidden') return;
  if (Date.now() - lastActivityRefreshMs >= 1500) {
    void refreshActivity(false);
  }
});

// Register lifecycle handlers BEFORE app.connect() so no initial notification is missed.
app.ontoolinput = () => {
  render();
};

app.ontoolresult = (result) => {
  const parsed = parseToolPayload(result as any);
  if (parsed && typeof parsed === 'object' && parsed.config) {
    commitFullState(parsed as PanelState);
    render();
    scheduleActivityPoll();
    if (!state.runtime_state?.quota_snapshot) {
      void refreshUsage(false);
    }
    if (!updateCheckTriggeredOnMount && !state.update?.restart_required) {
      updateCheckTriggeredOnMount = true;
      void checkUpdates(false);
    }
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostStyles(ctx);
  render();
};

async function init() {
  await app.connect();
  applyHostStyles(app.getHostContext());
  if (!state) {
    await reloadFullState();
  } else {
    scheduleActivityPoll();
  }
  if (state && !state.runtime_state?.quota_snapshot) {
    void refreshUsage(false);
  }
  if (state && !updateCheckTriggeredOnMount && !state.update?.restart_required) {
    updateCheckTriggeredOnMount = true;
    void checkUpdates(false);
  }
}

void init();
