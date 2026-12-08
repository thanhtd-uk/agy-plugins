# Đặc Tả & Kế Hoạch Nâng Cấp: `codex-bridge` v0.2.1 → v0.3.0 (Lean & Hardened)

Tài liệu này là đặc tả kỹ thuật chuẩn cho phiên bản **v0.3.0 (Lean & Hardened)** của `plugins/codex-bridge/`. Phiên bản này giữ toàn bộ tính năng giá trị cao của v0.3.0, cắt bỏ các phần dư thừa/rủi ro cao (`app_consume_reset_credit`, bảng routing 7 dropdown, `write_policy` tự ghi đè `workspace-write`), và khắc phục triệt để các nút thắt hiệu năng/bẫy nền tảng Windows & Antigravity.

---

## 1. Bối Cảnh, Mục Tiêu & Các Ràng Buộc Bất Biến

### Mục tiêu nâng cấp v0.3.0
Biến `codex-bridge` (từ v0.2.1) thành **bộ điều phối AGY ↔ Codex hoàn chỉnh** chạy trên khung Antigravity:
1. **MCP App Settings & Quota Panel nhúng trong AGY**: Mở từ menu `+` bên side pane (`aux_pane`) và sidebar trái (`global`), tự đồng bộ theme sáng/tối của AGY.
2. **Đọc quota thực tế 5h / tuần & Reset Credits (read-only)** qua `codex app-server --listen stdio://`, đọc danh mục model/effort trực tiếp từ `~/.codex/models_cache.json` + top-level `~/.codex/config.toml` không tốn token LLM.
3. **5 chế độ điều phối (`mode`)**: `agy-only`, `peer` *(mặc định)*, `codex-offload`, `review-only`, `rescue-only`.
4. **Pre-flight Quota Guard không gây trễ (0ms) & Auto-Fallback**: Chặn tức thì khi `last_quota_hit` còn hiệu lực hoặc snapshot cache (< 5 phút) dưới ngưỡng, không spawn `codex app-server` đồng bộ trên đường găng thực thi; nhận biết extra credits để tránh chặn nhầm.
5. **Nhận biết switch tài khoản Codex thủ công (`auth.json` fingerprint)**: Tự làm mới cache quota và gỡ cờ `last_quota_hit` ngay khi người dùng đổi tài khoản mà không cần khởi động lại MCP server hay tách `CODEX_HOME`.
6. **Hook `PreInvocation` thông minh & không spam**: Chỉ chạy ở `invocationNum === 0`, im lặng `{}` khi cấu hình đang ở mặc định, và chỉ tiêm `systemMessage` gọn (2–3 dòng) khi cấu hình/trạng thái quota khác mặc định hoặc vừa thay đổi.

### Phạm vi cắt tỉa có chủ đích (So với bản nháp đầu)
- **Không triển khai `app_consume_reset_credit`**: Reset Credits chỉ hiển thị dạng **read-only** (số lượng khả dụng + hạn dùng) trên UI/tool để tránh tiêu credit không thể hoàn tác qua RPC `[experimental]`.
- **Không triển khai bảng `routing` 7 loại tác vụ chỉnh tay**: 5 preset `mode` đã bao phủ nhu cầu thực tế và tránh mâu thuẫn giữa `mode` với bảng routing mềm.
- **Không thêm `write_policy.default_mode: "workspace-write"`**: `codex_exec` luôn giữ mặc định an toàn `mode: "read-only"` để tương thích ngược 100%.

### Các ràng buộc bất biến (Hard Invariants)
1. **Zero external runtime dependencies tại bản cài đặt (`~/.gemini/config/plugins/codex-bridge`)**:
   - `src/mcp-server.mjs` giữ nguyên JSON-RPC Stdio server viết tay, **không** thêm `@modelcontextprotocol/sdk` vào `dependencies`.
   - Chỉ sử dụng `devDependencies` (`@modelcontextprotocol/ext-apps` và `esbuild`) tại repo nguồn `plugins/codex-bridge/` để build UI thành một file HTML tự chứa duy nhất `ui/dist/panel.html`.
   - File `ui/dist/panel.html` được commit sẵn trong repo nguồn để người dùng mới clone về có thể chạy `npm run install:plugin` mà không bắt buộc cài `devDependencies`.
   - Bản cài đặt qua `scripts/install.mjs` tuyệt đối không copy `node_modules` hay `ui/src`.
2. **Giới hạn `rules/AGENTS.md < 1536 bytes`**:
   - `scripts/install.mjs doctor` kiểm tra cứng `rulesBytes < 1536`. Toàn bộ trạng thái động đưa qua hook `PreInvocation`, viết nén `AGENTS.md` gọn gàng.
3. **Tương thích ngược 100%**:
   - 4 MCP tools lõi (`codex_exec`, `codex_review`, `codex_job`, `codex_session`) và 3 slash skills (`/codex-offload`, `/codex-deep`, `/codex-off`) giữ nguyên contract cũ.
4. **Dữ liệu bền vững nằm ngoài thư mục plugin**:
   - `config.json` và `runtime-state.json` lưu tại thư mục dữ liệu bền vững (`%LOCALAPPDATA%\codex-bridge\` trên Windows, `~/.local/share/codex-bridge/` trên POSIX), cùng vị trí với `sessions.json` của `getSessionLedgerPath()`.
5. **Kiểm định nghiêm ngặt**:
   - Mọi chỉnh sửa phải pass 100% `npm --prefix plugins/codex-bridge test` và `agy plugin validate --strict` (0 errors, 0 warnings) trên cả thư mục nguồn lẫn thư mục đã cài.

---

## 2. Bản Đồ Kiến Trúc & Danh Sách File Thay Đổi (`plugins/codex-bridge/`)

| Đường dẫn trong `plugins/codex-bridge/` | Trạng thái | Vai trò chính |
| :--- | :--- | :--- |
| `src/config.mjs` | Sửa | Thêm `getCodexHome()`, `getBridgeDataDir()`, `hasDataDirEnv()`, `getConfigPath()`, `getRuntimeStatePath()`, `getUiPanelPath()`, `getAuthFingerprint()` (`mtimeMs:size` qua `statSync`), và `writeJsonAtomicSync()` (retry `EPERM`/`EBUSY`/`EACCES` trên Windows). |
| `src/orchestrator-config.mjs` | **Mới** | Đọc/ghi nguyên tử `config.json`, validate schema v1, cung cấp 5 mode (`MODE_SUMMARIES`), `normalizeModelSetting`/`normalizeEffortSetting` (hỗ trợ `""`/`"inherit"`), ngưỡng quota, đọc catalog từ `models_cache.json` + top-level `config.toml` (dừng ngay khi gặp `[section]`). |
| `src/runtime-state.mjs` | **Mới** | Quản lý nguyên tử `runtime-state.json` (`last_quota_hit`, `auth_fingerprint`, `quota_snapshot`, `updated_at`), `syncAuthFingerprint()`, và hàm thuần `evaluateQuotaGuard()` (0ms local check, credits-aware). |
| `src/codex-usage.mjs` | **Mới** | Đọc quota qua `codex app-server --listen stdio://` (`account/rateLimits/read`), chuẩn hóa `resetsAt` sang `resets_at_ms` (`* 1000`), strip trường nhạy cảm (`accountId`, credit `id`), cache TTL 5 phút tự hủy khi `auth_fingerprint` đổi, dọn tiến trình bằng `killProcessTree`, hỗ trợ `CODEX_BRIDGE_USAGE_MOCK_FILE`. |
| `src/validation.mjs` | Sửa | Tích hợp chuỗi ưu tiên cấu hình từ `orchestrator-config.mjs` (hỗ trợ `""` / `"inherit"`), giữ `codex_exec` mặc định `read-only`, thêm `bypass_quota_guard` (boolean tùy chọn) và validator cho `codex_config`. |
| `src/job-manager.mjs` | Sửa | Bổ sung **Pre-flight Quota Guard 0ms** (không spawn `app-server` đồng bộ), ghi latch `last_quota_hit` + `auth_fingerprint` khi gặp `429`/limit, tự xóa latch khi đổi tài khoản, refresh quota ngầm (debounced) sau khi job chạy xong, và cảnh báo nếu `resume` lỗi sau khi đổi tài khoản. |
| `src/mcp-server.mjs` | Sửa | Bật `capabilities.resources = {}`, thêm `resources/list` + `resources/read` cho `ui://codex-bridge/panel.html`; thêm `open_codex_panel`, `codex_config` và nhóm tool chỉ dành cho UI (`visibility: ["app"]`). |
| `hooks.json` | **Mới** | Khai báo 1 hook `PreInvocation` chạy `node ./hooks/sync-config.mjs` (`timeout: 3`) tại plugin root. |
| `hooks/sync-config.mjs` | **Mới** | Thoát ngay `{}` nếu `invocationNum > 0`; đọc thuần file cục bộ (`< 30ms`); lưu `.sig` tại `artifactDirectoryPath/scratch/codex-bridge-sync.sig` (fallback dọn tự động tại `<bridgeDataDir>/hook-sync/`); im lặng `{}` khi cấu hình mặc định; xuất strict protojson `injectSteps` khi cần. |
| `ui/src/app.ts` | **Mới** | Logic giao diện MCP App dùng `@modelcontextprotocol/ext-apps` (`App`, `applyDocumentTheme`, `applyHostStyleVariables`), lưu tức thì khi thao tác, kiểm tra `getHostCapabilities()` cho `global` view, xác nhận 2 bước inline trước khi xóa vĩnh viễn session. |
| `ui/src/template.html` | **Mới** | Khung HTML + CSS dùng biến CSS của Antigravity (`--color-background-*`, `--color-text-*`, `--color-border-*`, `--font-sans`) kèm fallback sáng/tối và placeholder `/*__APP_BUNDLE__*/`. |
| `scripts/build-ui.mjs` | **Mới** | Script chạy `esbuild` (`bundle: true, minify: true, format: "esm", target: ["es2022"]`) chèn JS vào `ui/src/template.html` tạo `ui/dist/panel.html`. |
| `ui/dist/panel.html` | **Mới** *(committed artifact)* | File HTML đơn tự chứa (< 10 MiB, tuân thủ CSP mặc định `default-src 'none'`). |
| `mcp_config.json` | Sửa | Giữ `eager: true` chỉ cho 4 tool lõi (`codex_exec`, `codex_review`, `codex_job`, `codex_session`); `open_codex_panel` và `codex_config` để lazy để không phình schema nền. |
| `rules/AGENTS.md` | Sửa | Viết nén lại toàn bộ **< 1536 bytes**, tuân theo `[codex-bridge state]` từ hook `PreInvocation` và quy tắc *"thao tác rõ ràng mới nhất của người dùng thắng"* giữa slash skill và UI panel. |
| `skills/codex-mode/SKILL.md` | **Mới** | Slash skill `/codex-mode` cho phép đổi mode, xem quota hoặc mở panel ngay từ khung chat / CLI. |
| `scripts/install.mjs`, `package.json`, `plugin.json`, `README.md` | Sửa | Thêm `build:ui`, `devDependencies`; sync `'hooks.json'`, `'hooks'`, `'ui/dist'` (không copy `node_modules` / `ui/src`); cập nhật `doctor` kiểm tra đầy đủ thành phần mới. |
| `test/unit.test.mjs`, `test/integration.test.mjs`, `test/fixtures/fake-codex.mjs` | Sửa | Bổ sung fake `app-server` trong `fake-codex.mjs`, cô lập `CODEX_BRIDGE_CONFIG_PATH` / `CODEX_BRIDGE_STATE_PATH`, unit test cho guard/credits/fingerprint/TOML/hook và integration test qua Stdio MCP. |

---

## 3. Thiết Kế Chi Tiết Từng Khối

### 3.1. Cấu hình bền vững (`%LOCALAPPDATA%\codex-bridge\config.json`)
Đường dẫn mặc định lấy cùng gốc `getSessionLedgerPath()` (hỗ trợ env override `CODEX_BRIDGE_CONFIG_PATH`, và tự cô lập nếu `env` không có biến thư mục người dùng):

```json
{
  "version": 1,
  "mode": "peer",
  "default_profile": "fast",
  "profiles": {
    "fast": { "model": "gpt-6.2-sol", "reasoning_effort": "high" },
    "deep": { "model": "gpt-6.2-astra", "reasoning_effort": "high" }
  },
  "quota_policy": {
    "auto_guard": true,
    "min_five_hour_remaining_pct": 10,
    "min_weekly_remaining_pct": 5,
    "auto_fallback_to_agy": true,
    "warn_threshold_pct": 20
  },
  "ui": {
    "language": "auto"
  }
}
```

#### 5 chế độ điều phối (`mode`)
| Mode | Hành vi AGY ↔ Codex |
| :--- | :--- |
| `agy-only` | AGY thực thi 100% độc lập, không tự gọi Codex (chỉ dùng nếu người dùng yêu cầu trực tiếp trong lượt đó). |
| `peer` *(mặc định)* | Giữ tinh thần v0.2.1: phối hợp hai chiều (`fast` cho review/tác vụ thường, `deep` cho kiến trúc/bug khó). |
| `codex-offload` | Đẩy tối đa coding, refactor, tests, review sang Codex (`fast`/`deep`) để tiết kiệm quota Gemini; AGY lập kế hoạch, chọn `focus_files`, chạy test/build cục bộ và kiểm tra `git diff`. |
| `review-only` | AGY tự code và test; Codex chỉ chạy `codex_review` read-only sau thay đổi quan trọng. |
| `rescue-only` | AGY làm trước; chỉ gọi Codex khi build/test lỗi liên tiếp 2 lần hoặc kẹt root cause khó. |

#### Thứ tự ưu tiên phân giải `model` & `reasoning_effort`
1. Tham số truyền trực tiếp khi gọi tool (`args.model`, `args.profile`, `args.reasoning_effort`).
2. Giá trị người dùng lưu trong `config.json` (nếu có file user config; đặt `""` hoặc `"inherit"` sẽ chuẩn hóa thành `"inherit"` và trả `null` ở runtime để **không** truyền `-m` / `model_reasoning_effort`, nhường Codex CLI đọc `~/.codex/config.toml`).
3. Biến môi trường `CODEX_BRIDGE_FAST_MODEL`, `CODEX_BRIDGE_DEEP_MODEL`, `CODEX_BRIDGE_MODEL`, `CODEX_BRIDGE_*_EFFORT`.
4. Mặc định tích hợp sẵn (`gpt-6.2-sol` / `gpt-6.2-astra` / `high`).
- *Lưu ý giữ nguyên*: Khi `codex_exec` chạy `resume` không truyền `model`, vẫn ưu tiên kế thừa `model` đã lưu trong `SessionStore`; `codex_exec` luôn giữ `mode` mặc định là `'read-only'`.

---

### 3.2. Bộ đọc Quota trực tiếp (`src/codex-usage.mjs`)
- **Giao thức**: Spawn `[binPath, ...prefixArgs, 'app-server', '--listen', 'stdio://']`.
- **Trình tự JSON-RPC qua stdio**:
  1. Gửi `{"id":1,"method":"initialize","params":{"clientInfo":{"name":"codex-bridge","version":"0.3.0"},"capabilities":{"experimentalApi":true}}}`.
  2. Khi nhận response `id === 1`: gửi `{"method":"initialized"}` rồi gửi request `id: 2` (`"account/rateLimits/read"` với `{"excludeResetCreditDetails": false}`).
- **Chuẩn hóa dữ liệu (`normalizeUsageSnapshot`)**:
  - Đọc bucket từ `raw.rateLimitsByLimitId.codex ?? raw.rateLimits`.
  - Xác định cửa sổ `five_hour` (`windowDurationMins < 1440`) và `weekly` (`windowDurationMins >= 1440`).
  - Tính `remaining_percent = clamp(100 - usedPercent, 0, 100)`, chuyển đổi `resetsAt` (Unix seconds) sang `resets_at_ms` (`* 1000`), giữ `plan_type`, `ordinary_usage_allowed`, `spend_control_reached`, `rate_limit_reached_type`, `credits: { has_credits, unlimited, balance }`.
  - Chuẩn hóa `reset_credits` dạng **read-only**: `available_count` và danh sách `available` (`status === 'available'`, sắp theo `expires_at_ms` sớm nhất), **chỉ giữ** `{ title, description, status, expires_at_ms }`.
  - **Bảo mật**: Lọc bỏ hoàn toàn `accountId`, `credit.id` và mọi trường định danh nhạy cảm trước khi trả cho UI hay lưu xuống `runtime-state.json`.
- **An toàn tiến trình & Cache**:
  - Luôn dùng `resolveCodexBinary(env)` và `killProcessTree(child.pid)` khi kết thúc, timeout hoặc `shutdownAll()`.
  - Cache kết quả trong RAM `5 phút` (`300s`) gắn với `authFingerprint` hiện tại; tự vô hiệu hóa khi `authFingerprint` đổi hoặc `forceRefresh: true`.
  - Hỗ trợ `CODEX_BRIDGE_USAGE_MOCK_FILE` để test unit/integration 100% offline.

---

### 3.3. Nhận biết switch tài khoản Codex thủ công (`auth.json` fingerprint)
- `getAuthFingerprint(env)`: Chỉ gọi `fs.statSync(path.join(codexHome, 'auth.json'))` lấy `${Math.trunc(st.mtimeMs)}:${st.size}` (hoặc `'missing'`). **Không bao giờ mở hay đọc nội dung `auth.json`**.
- Khi `authFingerprint` đổi so với `runtime-state.json`:
  1. Xóa cache quota RAM trong `codex-usage.mjs` và `quota_snapshot` cũ.
  2. Xóa cờ `last_quota_hit` trong `runtime-state.json` — đổi acc xong có thể gọi Codex tiếp ngay trong cùng hội thoại AGY.
  3. Hook `PreInvocation` phát hiện chuyển trạng thái từ `quota_limited` → `available` và bơm thông báo 1 dòng để AGY biết Codex đã hoạt động lại.
  4. Nếu `codex_exec` chạy `resume` bằng `session_id` cũ sau khi đổi tài khoản và gặp lỗi xác thực / `thread not found`, trả cảnh báo gợi ý mở session mới trên tài khoản hiện tại.

---

### 3.4. Pre-flight Quota Guard 0ms trong `src/job-manager.mjs`
- Trước khi spawn `codex_exec` / `codex_review` (trừ khi `bypass_quota_guard === true` hoặc `config.quota_policy.auto_guard === false`):
  1. Đồng bộ `auth.json` fingerprint qua `syncAuthFingerprint(env)` (0ms): nếu đổi acc, xóa `last_quota_hit` và cache cũ.
  2. Chỉ kiểm tra dữ liệu cục bộ (0ms, **không bao giờ** spawn `codex app-server` chặn đường găng):
     - Nếu `last_quota_hit` còn hiệu lực (`resets_at_ms` chưa tới, hoặc trong 15 phút nếu không có `resets_at_ms`) **hoặc** `quota_snapshot` cùng tài khoản còn mới (≤ 5 phút) bị chạm ngưỡng:
       - Nếu `credits.unlimited === true` hoặc `credits.has_credits === true`: không chặn chỉ vì 5h/weekly `%`, chỉ chặn khi `ordinary_usage_allowed === false` hoặc `spend_control_reached === true`.
       - Khi bị chặn: trả ngay `status: 'failed'`, `quota_limited: true`, `quota_guard_blocked: true` kèm chi tiết `% còn lại`, `resets_at_ms` và hướng dẫn fallback AGY solo / đổi acc.
- Khi Codex chạy xong:
  - Nếu lỗi thực tế khớp `detectQuotaLimitWarning`: lưu `last_quota_hit` + `auth_fingerprint` (+ `resets_at_ms` nếu có trong snapshot) vào `runtime-state.json`.
  - Nếu thành công: kích hoạt refresh `readCodexUsage({ forceRefresh: true })` **chạy ngầm (non-blocking, debounced tối đa 60s/lần)** để giữ snapshot luôn tươi cho lần kiểm tra sau và cho UI Panel; mọi probe đang chạy đều được hủy sạch khi `shutdownAll()`.

---

### 3.5. Mở rộng `src/mcp-server.mjs` cho MCP App & Tools
- Khai báo `capabilities: { tools: {}, resources: {} }` trong `initialize`.
- Hỗ trợ `resources/list` và `resources/read` cho `ui://codex-bridge/panel.html` (`text/html;profile=mcp-app`, `_meta: { ui: { prefersBorder: false } }`, hỗ trợ `CODEX_BRIDGE_UI_HTML`).
- **Tools hiển thị cho Model / Antigravity** *(lazy trong `mcp_config.json`)*:
  - `open_codex_panel`: `{}` schema, `_meta` khai báo `ui.resourceUri` và `com.google.antigravity/ui.entrypoints` (`aux_pane` + `global`). Trả về `content` + `structuredContent`.
  - `codex_config`: `action: 'get' | 'set' | 'reset'`, cấu hình `mode`, `default_profile`, `profiles`, `quota_policy`, `ui.language`, và `include_usage` / `force_refresh`.
- **Tools chỉ dành cho UI (`_meta: { ui: { visibility: ["app"] } }`)**:
  - `app_get_state`: Trả `config`, `catalog`, `runtimeState`, `authFingerprint`, `jobs`, `sessions`.
  - `app_save_config`: Merge patch / reset và lưu nguyên tử `config.json`.
  - `app_get_usage`: Gọi live `readCodexUsage({ forceRefresh })` và cập nhật `quota_snapshot` vào `runtime-state.json`.
  - `app_manage_job` (`list` | `cancel`) & `app_manage_session` (`list` | `archive` | `delete`).

---

### 3.6. Giao diện MCP App Panel (`ui/src/app.ts` + `ui/src/template.html`)
- Dùng `@modelcontextprotocol/ext-apps` (`App`, `applyDocumentTheme`, `applyHostStyleVariables`).
- Đăng ký `ontoolinput`, `ontoolresult`, `onhostcontextchanged` **trước** `await app.connect()`.
- Lưu tức thì qua `app.callServerTool({ name: 'app_save_config', ... })`; kiểm tra `app.getHostCapabilities()` cho `global` view.
- Hỗ trợ 3 chế độ ngôn ngữ (`auto`, `vi`, `en`) và CSS theme variables của AGY kèm fallback.
- **4 khu vực gọn gàng**:
  1. **Codex Quota & Account Status**: Thanh tiến trình 5h & Tuần (% còn lại + countdown `resets_at_ms` + `plan_type` + credits badge), nút **Refresh**, chỉ báo vừa đổi acc / quota latch, và danh sách **Reset Credits (read-only)**.
  2. **Orchestration Mode**: 5 preset chọn nhanh (`AGY Solo`, `Peer`, `Codex Offload`, `Review Only`, `Rescue Only`).
  3. **Model & Effort Profiles (`fast` / `deep` + `default_profile`)**: Dropdown model từ `models_cache.json` + `inherit (config.toml)` + custom slug, dropdown `reasoning_effort` lọc theo `supported_reasoning_levels`.
  4. **Quota Policy & Jobs / Sessions** (thu gọn mặc định): Ngưỡng quota, toggle `auto_guard`/`auto_fallback_to_agy`, ngôn ngữ UI, nút Reset Defaults có xác nhận; danh sách Jobs (Cancel) & Sessions (Archive + **Delete với xác nhận 2 bước inline**).

---

### 3.7. Hook `PreInvocation`, `rules/AGENTS.md` & Skill `/codex-mode`
- **`hooks.json`**: Tại plugin root, khai báo `PreInvocation` chạy `node ./hooks/sync-config.mjs` (`timeout: 3`).
- **`hooks/sync-config.mjs`**:
  - Kiểm tra `if (Number(input?.invocationNum) > 0)` → thoát ngay `{}` (tránh lặp 11 lần/turn).
  - Đọc `config.json`, `runtime-state.json`, `getAuthFingerprint()` thuần `fs` (< 30ms).
  - Lưu signature vào `path.join(input.artifactDirectoryPath, 'scratch', 'codex-bridge-sync.sig')` (fallback sang `<bridgeDataDir>/hook-sync/<safeCid>.sig` kèm auto-prune file > 24h).
  - Nếu đang ở cấu hình mặc định thuần túy (`mode=peer`, default profiles, `quota=ok`) trên lượt đầu chưa có lịch sử → lưu sig và trả `{}` (không làm rác các cuộc hội thoại bình thường).
  - Khi khác mặc định hoặc vừa đổi trạng thái → xuất strict protojson:
    ```json
    {"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}
    ```
    với thông điệp `[codex-bridge state]` ngắn 2–3 dòng và quy tắc *"Latest explicit user action wins"* (thao tác mới nhất của user — qua slash skill hoặc UI panel — luôn thắng).
- **`rules/AGENTS.md` (< 1536 bytes)**: Nén gọn toàn bộ rule v0.2.1 + quy tắc tuân thủ `[codex-bridge state]`, `/codex-mode`, và *latest explicit user action wins*.
- **`skills/codex-mode/SKILL.md`**: Điều khiển nhanh `/codex-mode status|peer|offload|agy-only|review-only|rescue-only|quota|panel|reset`.

---

## 4. Tiêu Chí Nghiệm Thu
1. `npm --prefix plugins/codex-bridge run build:ui` → exit `0`, có `ui/dist/panel.html` (< 10 MiB).
2. `npm --prefix plugins/codex-bridge test` → pass 100% unit + integration tests, không rò rỉ file tạm.
3. `npm --prefix plugins/codex-bridge run install:plugin` → cài thành công vào `~/.gemini/config/plugins/codex-bridge`, không có `node_modules` hay `ui/src` ở thư mục đích, `agy plugin validate --strict` PASS (0 errors, 0 warnings).
4. `npm --prefix plugins/codex-bridge run doctor` → exit `0`, `rules/AGENTS.md < 1536 bytes`.
