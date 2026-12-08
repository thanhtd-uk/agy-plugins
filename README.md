# agy-plugins — Xưởng Phát Triển Plugin Cho Google Antigravity

Monorepo tập trung mã nguồn các plugin tùy biến cho Google Antigravity.

## Danh sách Plugin

- **[`plugins/codex-bridge/`](plugins/codex-bridge/README.md)** — Local Stdio MCP Server & Control Panel (`v0.4.2`, Node.js >= 20, zero runtime dependencies) kết nối Antigravity Orchestrator với Codex CLI cục bộ (`codex exec`, `codex exec resume`, `codex exec review`, `codex app-server`), tích hợp **MCP App Control Panel**, **1-Click Self-Update ngay trên Panel**, **Live Jobs & Sessions** (tự đồng bộ thông minh kèm `events`/`idle`), **5 chế độ điều phối (`Peer Auto` mặc định) + Visual 3-Stage Flow (`Design → Code → Verify`)**, **Live Quota Guard (5h/tuần)** và **Safe Unified Seat Auth Vault** (đổi tài khoản 1-click thủ công) · [Interactive Infographic](https://thanhtd-uk.github.io/agy-plugins/plugins/codex-bridge/docs/codex-bridge-infographic.html).

## Cài đặt nhanh cho người mới (Quick Start)

1. **Chuẩn bị môi trường**:
   - Cài **Node.js >= 20** và **Codex CLI**, đăng nhập sẵn bằng `codex login`.
   - **Trên Windows**: mở `~/.codex/config.toml` và cấu hình sandbox để Codex CLI có thể đọc tệp trong chế độ `read-only` (tránh lỗi `rejected: blocked by policy`):
     ```toml
     [windows]
     sandbox = "unelevated"
     ```
     Sau đó chạy `codex doctor` để kiểm tra.
2. **Clone repo**:
   ```powershell
   git clone https://github.com/thanhtd-uk/agy-plugins.git
   cd agy-plugins
   ```
3. **Cài đặt & kiểm định `codex-bridge`** *(không cần `npm install` vì bundle UI `ui/dist/panel.html` đã được build sẵn trong repo)*:
   ```powershell
   npm --prefix plugins/codex-bridge run install:plugin
   npm --prefix plugins/codex-bridge run doctor
   ```
4. **Kích hoạt trong Antigravity**: Reload Antigravity hoặc mở hội thoại mới, sau đó gõ `/codex-mode panel` (hoặc mở từ menu `+` ở side-pane / thanh bên trái) để kiểm tra quota live và cấu hình chế độ.

## Nâng cấp từ bản cũ (v0.1 / v0.2 / v0.3 / v0.4.0 / v0.4.1 → v0.4.2)

- **Từ v0.4.1 trở đi (không cần `git pull`)**: Mở `/codex-mode panel` → bấm **Kiểm tra update** *(Check update)* → **Cập nhật** → **Xác nhận cập nhật**, rồi khởi động lại MCP Server `codex-bridge_cli` (hoặc Reload Antigravity).
- **Nâng cấp từ v0.1 – v0.4.0 qua Git**:

```powershell
git pull origin main
npm --prefix plugins/codex-bridge run install:plugin
npm --prefix plugins/codex-bridge run doctor
```

Sau khi chạy xong:
1. **Khởi động lại MCP Server `codex-bridge_cli` hoặc Reload Antigravity / mở hội thoại mới** để nạp `PreInvocation` hook (`hooks.json`), **MCP App Control Panel** (`open_codex_panel`), và 2 slash command mới (`/codex-mode`, `/codex-account`).
2. **Tương thích ngược an toàn**:
   - Toàn bộ dữ liệu `~/.codex/` (sessions, memories, skills, `config.toml`), session ledger và các biến môi trường `CODEX_BRIDGE_*` cũ được giữ nguyên, không cần migrate thủ công.
   - Chế độ mặc định của `codex_exec` vẫn là `read-only` và thư mục plugin cài đặt không chứa runtime `node_modules`.

## Cấu trúc thư mục chuẩn

```text
agy-plugins/
├── LICENSE
├── specs/                        # Đặc tả & ghi chú thiết kế cho từng phiên bản plugin
│   ├── codex-bridge.md
│   ├── codex-bridge-v0.3.md
│   └── codex-bridge-v0.4.md
└── plugins/                      # Mã nguồn từng plugin độc lập
    ├── codex-bridge/             # Cầu nối Orchestrator <-> Codex CLI (v0.4.2)
    │   ├── plugin.json
    │   ├── mcp_config.json
    │   ├── hooks.json
    │   ├── hooks/
    │   ├── rules/AGENTS.md
    │   ├── skills/
    │   ├── ui/dist/panel.html    # Bundle MCP App Panel dựng sẵn (zero runtime deps)
    │   ├── scripts/install.mjs
    │   ├── src/
    │   └── test/
    └── <plugin-tiep-theo>/
```

> **Lưu ý thiết kế:** Các plugin đang phát triển được đặt trong `plugins/<name>/` (không đặt trong `.agents/plugins/`) để code đang viết dở không bị Antigravity tự động nạp sớm. Chỉ sau khi vượt qua `agy plugin validate --strict plugins/<name>`, plugin mới được cài sang `~/.gemini/config/plugins/<name>`.
