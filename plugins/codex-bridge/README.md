# Codex Bridge (`codex-bridge` v0.4.2)

Zero-runtime-dependency Local Stdio MCP Server & Control Panel (Node.js >= 20, pure ESM) pairing **Antigravity Orchestrator** with your local **Codex CLI** (`codex exec`, `codex exec resume`, `codex exec review`, and `codex app-server`).

![codex-bridge v0.2.1 architecture](docs/codex-bridge-infographic.png)

> **Live Interactive UI:** [Mở Infographic tương tác trên GitHub Pages](https://thanhtd-uk.github.io/agy-plugins/plugins/codex-bridge/docs/codex-bridge-infographic.html) *(hỗ trợ chuyển chế độ & xuất PNG 1920×1080; hoặc mở file offline [`docs/codex-bridge-infographic.html`](docs/codex-bridge-infographic.html))*

## Features

- **Interactive MCP App Panel (`open_codex_panel`)**: Open from Antigravity's side-pane `+` menu (`aux_pane`) or left sidebar (`global`) to check & apply plugin updates in 1 click, monitor live 5h/weekly quota & read-only reset credits, configure orchestration mode & the **3-Stage Collaboration Flow** (`Design` → `Code` → `Verify`, including Peer `2a`/`2b` presets), manually switch signed-in Codex accounts via Auth Vault, pick models/efforts from `~/.codex/models_cache.json` (or `inherit` from `~/.codex/config.toml`), and monitor **live-syncing Jobs & Sessions** (`2.5s` adaptive polling when Codex runs, `8s` idle, paused when hidden, with header running indicator and per-job `events`/`idle` telemetry).
- **In-Panel 1-Click Self-Update (`Check update` → `Update`)**: Checks GitHub (`thanhtd-uk/agy-plugins`) strictly over HTTPS allowlisted endpoints, stages and validates runtime files + ESM module syntax/import graphs without adding any `node_modules`, backs up changed files with journaled selective rollback on failure, keeps `~/.codex` and Auth Vault untouched, and prompts you to restart `codex-bridge_cli` / reload Antigravity once disk replacement finishes.
- **Unified Seat Auth Vault (`~/.codex-auth-vault` + `seat-account.txt`)**: Keeps all sessions, memories, skills, and `config.toml` unified in `~/.codex` with **manual 1-click switching** gated by dry-run preview, fail-closed interactive Codex process detection, identity verification, and crash-safe journaling.
- **5 Orchestration Modes (`peer` default, `agy-only`, `codex-offload`, `review-only`, `rescue-only`) + 3-Stage Flow**: Ships with **`peer` (`Peer Auto` — `Auto (AGY decides)`)** by default so Antigravity decides naturally when to consult Codex (with optional **Peer `2a`/`2b`** presets for strict Astra + deep review, and **`agy-only`** when you want 100% solo execution), persisted in `%LOCALAPPDATA%\codex-bridge\config.json` (or `~/.local/share/codex-bridge/config.json`) and synced on turn start via `PreInvocation` (`hooks/sync-config.mjs`).
- **0ms Pre-flight Quota Guard & Account-Switch Detection**: Checks cached quota state and `auth.json` identity/fingerprint without adding startup latency; preserves latches across same-account JWT refreshes and restores per-account cached quota on switch.
- **Two-tier model profiles (`fast` / `deep`)**:
  - `profile: "fast"` *(default)* → `gpt-6.2-sol` (`reasoning_effort: "high"`).
  - `profile: "deep"` → `gpt-6.2-astra` (`reasoning_effort: "high"`, overrideable to `xhigh`/`ultra`).
- **Bundled slash skills (`/` commands in Antigravity chat)**:
  - `/codex-mode` — inspect or switch mode (`peer`, `offload`, `agy-only`, `review-only`, `rescue-only`), check live quota, or open the settings panel.
  - `/codex-account` — inspect auth vault slots (read-only) or open the panel for manual 1-click switching.
  - `/codex-offload` — conserve Gemini quota by delegating implementation, refactoring, tests, and reviews to Codex CLI.
  - `/codex-deep` — start a read-only peer architectural debate or hard-bug diagnosis with GPT-6.2 Astra.
  - `/codex-off` — disable all `codex_*` tool calls for the current conversation so Antigravity works 100% solo.
- **Win-Win peer handoff**: Prompts invite Codex to act as a senior peer engineer — flagging flawed assumptions, edge cases, or cleaner alternatives instead of following one-way commands blindly.
- **Session model preservation**: Runs `--ephemeral` by default; when `persist_session: true` is used, resuming via `session_id` without specifying `profile`/`model` preserves that tracked session's saved profile/model (and omits `-m` on untracked personal sessions).
- **Safe isolation modes & Windows process handling**: Defaults to `read-only`; supports `worktree` (`--worktree`) and `workspace-write` (per-`cwd` lock). Passes prompts over `stdin` (`-`), caps output at `<= 8.5 KB`, transitions runs exceeding `145s` to background `job_id`, and kills process trees with `taskkill /T /F`.

## Prerequisites

- **Node.js** `>= 20.0.0`
- **Codex CLI** (`codex.exe` on Windows / `codex` on POSIX) installed and signed in (`codex login`)
- **Windows sandbox setting**: In `~/.codex/config.toml`, configure:
  ```toml
  [windows]
  sandbox = "unelevated"
  ```
  Verify with `codex doctor`. Without this setting on Windows, `read-only` shell commands inside Codex CLI can fail with `rejected: blocked by policy`.

## Quick Start on a New Machine

```powershell
git clone https://github.com/thanhtd-uk/agy-plugins.git
cd agy-plugins
npm --prefix plugins/codex-bridge run install:plugin
npm --prefix plugins/codex-bridge run doctor
```

> **Note:** `ui/dist/panel.html` is pre-built and committed in the repository, so regular users do **not** need `npm install` or `npm run build:ui` (only contributors editing `ui/src/` need dev dependencies).

Then reload Antigravity or start a new conversation so the plugin's MCP server, `PreInvocation` hook, rules, and all 5 bundled slash skills (`/codex-mode`, `/codex-account`, `/codex-offload`, `/codex-deep`, `/codex-off`) are loaded. Open the Control Panel anytime via `/codex-mode panel`, Antigravity's side-pane `+` menu, or the left sidebar.

## Upgrading from Earlier Versions (v0.1 / v0.2 / v0.3 / v0.4.0 / v0.4.1 → v0.4.2)

- **If you already installed v0.4.1+**: Open `/codex-mode panel` and click **Check update** in the panel header → **Update** → **Confirm Update**, then restart `codex-bridge_cli` or reload Antigravity.
- **Upgrading from v0.1 – v0.4.0 via Git**:

```powershell
git pull origin main
npm --prefix plugins/codex-bridge run install:plugin
npm --prefix plugins/codex-bridge run doctor
```

1. **Restart the `codex-bridge_cli` MCP server (or reload Antigravity / open a new conversation)** so `hooks.json` (`PreInvocation`), `ui://codex-bridge/panel.html`, and the new slash skills (`/codex-mode`, `/codex-account`) become active.
2. **Backward compatibility**:
   - Your existing `~/.codex/` data (sessions, memories, skills, `config.toml`), tracked sessions, and `CODEX_BRIDGE_*` environment variables continue working without manual migration.
   - `codex_exec` still defaults to `read-only` mode, and zero runtime `node_modules` are copied into the installed plugin directory.
3. **What's new since v0.2**:
   - **MCP App Control Panel (`open_codex_panel`)**: in-panel **Check & 1-Click Self-Update**, live adaptive **Jobs & Sessions sync** (active running pill + `events`/`idle` telemetry, zero full-panel flicker), live 5h/weekly quota & read-only reset credits, 5 orchestration modes (`Peer Auto` default + `Peer 2a`/`2b` presets) + Visual 3-Stage Collaboration Flow (`Design` → `Code` → `Verify`), collapsible Codex Accounts switcher, and visible footer **Reset Defaults** (with auto-save).
   - **0ms Pre-flight Quota Guard & Safe Auth Vault**: instant cached quota + identity checks with `PreInvocation` turn-start state injection and crash-safe manual 1-click account switching.

## Multi-Account Auth Vault Setup (Optional)

Codex Bridge uses a **Unified Seat** model (`~/.codex/auth.json` + `~/.codex/seat-account.txt`) paired with a cross-platform Auth Vault at `~/.codex-auth-vault/auth.<slot>.json` (overrideable via `CODEX_BRIDGE_AUTH_VAULT`), keeping all Codex sessions, memories, and `codex exec resume` history unified under `~/.codex`.

### Option A — Recommended on Windows (with [codex-account-switcher](https://github.com/thanhtd-uk/codex-account-switcher))

[`codex-account-switcher`](https://github.com/thanhtd-uk/codex-account-switcher) shares the exact same `~/.codex/auth.json`, `seat-account.txt`, and `~/.codex-auth-vault/auth.<slot>.json` layout, providing **100% zero-config compatibility** with `codex-bridge`:

1. Use `codex-account-switcher` (Desktop shortcut menu or CLI) to initialize `acc1`, add/re-login accounts via `-DeviceAuth` + an Incognito browser tab (`[D]` / `[L]`), remove unused slots (`[X]`), or batch-check quota across all slots (`-Quota all`).
2. Back in Antigravity, `codex-bridge` automatically discovers all slots (`acc1..accN`) so you can inspect them read-only with `/codex-account` and run **Dry-Run + 1-Click Switch** directly from the **Control Panel** (`/codex-mode panel`).

> **Note:** Do not run account switches simultaneously from both `codex-account-switcher` and the Control Panel at the same time; always close active interactive Codex CLI sessions first.

### Option B — Manual Setup (Windows / macOS / Linux)

1. **Initialize primary slot (`acc1`)**: Sign in with `codex login`, open `/codex-mode panel`, expand **Codex Accounts**, and click **Initialize Vault** to snapshot your active seat as `acc1`.
2. **Add additional slots (`acc2`, `acc3`, ...)**: Close any running interactive Codex CLI sessions, sign in to the next account via `codex login`, and save a copy of `~/.codex/auth.json` as `~/.codex-auth-vault/auth.acc2.json` (or move existing `auth.<slot>.json` files into `~/.codex-auth-vault/`).
3. **Switch manually**: Inspect slots read-only with `/codex-account`, or open `/codex-mode panel` to run a Dry-Run check and confirm a 1-click switch.

> **Safety guarantees:** Switching is strictly manual from the Control Panel (never auto-rotated by the model), fails closed if any interactive `codex` process is active, verifies slot/seat identity and rejects duplicate identities, and uses a crash-safe write journal with a **Recover Interrupted Switch** button if an interruption occurs mid-switch.

## Installation & Diagnostics Commands

Run from `plugins/codex-bridge/`:

```powershell
# Install runtime files (including bundled slash skills) to ~/.gemini/config/plugins/codex-bridge and run strict validation
node scripts/install.mjs install

# Check Node, Codex CLI, auth, rules size, bundled skills, profile mapping, and strict validation
node scripts/install.mjs doctor

# Remove installed plugin from ~/.gemini/config/plugins/codex-bridge
node scripts/install.mjs uninstall

# Contributors only (when editing ui/src/*): rebuild ui/dist/panel.html
npm install
npm run build:ui
```

## MCP Tools (`eager: true`)

| Tool | Purpose | Key Parameters |
| :--- | :--- | :--- |
| `codex_exec` | Run `codex exec` or `codex exec resume` | `cwd` (required abs path), `prompt`, `mode` (`read-only`\|`worktree`\|`workspace-write`), `profile` (`fast`\|`deep`), `model`, `reasoning_effort`, `focus_files`, `context`, `constraints`, `persist_session`, `session_id`, `bypass_quota_guard`, `wait_sec`, `max_runtime_sec`, `max_output_chars` |
| `codex_review` | Run ephemeral `read-only` review | `cwd` (required Git repo), `uncommitted` / `base` / `commit`, `title`, `prompt`, `profile` (`fast`\|`deep`), `model`, `reasoning_effort`, `bypass_quota_guard`, `wait_sec` |
| `codex_job` | Manage background jobs (>145s) | `action` (`wait`\|`status`\|`cancel`\|`list`), `job_id`, `wait_sec` |
| `codex_session` | Manage bridge-tracked sessions | `action` (`list`\|`archive`\|`delete`), `session_id`, `allow_untracked` |

## Lazy Control Tools & Environment Variables

- `open_codex_panel` — opens the MCP App settings & quota panel (`ui://codex-bridge/panel.html`).
- `codex_config` — `action` (`get` \| `set` \| `reset`), `mode`, `workflow`, `default_profile`, `profiles`, `quota_policy`, `ui.language`, `include_usage`, `force_refresh`.
- `codex_account` — read-only vault inspection (`action`: `status` \| `list`).

| Variable | Default | Description |
| :--- | :--- | :--- |
| `CODEX_BRIDGE_AUTH_VAULT` | `~/.codex-auth-vault` | Cross-platform Auth Vault directory storing `auth.<slot>.json` files. |
| `CODEX_BRIDGE_CONFIG_PATH` | `%LOCALAPPDATA%\codex-bridge\config.json` | Persistent orchestrator settings file. |
| `CODEX_BRIDGE_STATE_PATH` | `%LOCALAPPDATA%\codex-bridge\runtime-state.json` | Persistent quota latch, auth fingerprint, and cached usage snapshot. |
| `CODEX_BRIDGE_UI_HTML` | `ui/dist/panel.html` | Optional dev override path for live-reloading the MCP App HTML bundle. |
| `CODEX_BRIDGE_DEFAULT_PROFILE` | `fast` | Default tier when `profile` and `model` are omitted (`fast` or `deep`). |
| `CODEX_BRIDGE_FAST_MODEL` | `gpt-6.2-sol` | Model slug mapped to `profile: "fast"`. |
| `CODEX_BRIDGE_FAST_EFFORT` | `high` | Default `reasoning_effort` for `profile: "fast"`. |
| `CODEX_BRIDGE_DEEP_MODEL` | `gpt-6.2-astra` | Model slug mapped to `profile: "deep"`. |
| `CODEX_BRIDGE_DEEP_EFFORT` | `high` | Default `reasoning_effort` for `profile: "deep"`. |
| `CODEX_BRIDGE_MODEL` | Unset | Optional legacy raw model slug override when `profile` and `model` are omitted. |
| `CODEX_BRIDGE_BIN` | Auto-detected | Explicit path to `codex.exe` (falls back to `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`, then `PATH`). |
| `CODEX_BRIDGE_GIT_BIN` | Auto-detected | Optional fully qualified path to `git.exe` / `git`. |
| `CODEX_BRIDGE_MAX_JOBS` | `3` | Maximum concurrent Codex jobs (`1..10`). |
| `CODEX_BRIDGE_SESSION_STORE` | `%LOCALAPPDATA%\codex-bridge\sessions.json` | Path to the bridge-owned session ledger. |

## Troubleshooting

- **`rejected: blocked by policy` on Windows**: Add `[windows]` + `sandbox = "unelevated"` to `~/.codex/config.toml` and verify with `codex doctor`.
- **`mode="worktree"` fails on a new repo**: Git requires at least one commit (`HEAD`) before creating worktrees. Make an initial commit or use `mode="workspace-write"`.
- **`Codex CLI executable not found`**: Run `node scripts/install.mjs doctor` or set `CODEX_BRIDGE_BIN` in `mcp_config.json`.
- **Tests**: `npm --prefix plugins/codex-bridge test`
