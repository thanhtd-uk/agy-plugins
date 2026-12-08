# Đặc Tả & Kế Hoạch Nâng Cấp: `codex-bridge` v0.3.0 → v0.4.0 (Safe Unified Seat Auth Vault + Visual 3-Stage Flow)

Tài liệu này là đặc tả chuẩn cho **v0.4.0** theo **Hướng 1A (Unified Seat `~/.codex` + Cross-Platform Auth Vault, Manual 1-Click Switch Only)** và tích hợp toàn bộ lớp bảo vệ OAuth/process-guard/journal được **GPT-6.2 Astra (`deep`)** phản biện và chốt.

---

## 1. Mục Tiêu & Phạm Vi v0.4.0

### Bao gồm trong v0.4.0
1. **Visual 3-Stage Collaboration Flow** trên MCP App Panel (`Design` → `Code` → `Verify`):
   - Đồng bộ trực tiếp với 5 `mode` preset (`agy-only`, `peer`, `codex-offload`, `review-only`, `rescue-only`).
   - Có nút chọn nhanh **Peer 2a** (`AGY+Astra -> AGY -> Tests+CodexReview(deep)`) và **Peer 2b** (`AGY+Astra -> Split Sol(fast) -> Tests+CodexReview(deep)`).
   - Lưu bền vững vào `config.json` và tiêm 1 dòng `Flow: ...` qua hook `PreInvocation`.
2. **Unified Seat (`~/.codex`) + Cross-Platform Auth Vault (`~/.codex-auth-vault`)**:
   - Đọc/tương thích 100% với layout sẵn có (`auth.<slot>.json` + `~/.codex/seat-account.txt`), hỗ trợ override `CODEX_BRIDGE_AUTH_VAULT`.
   - Khởi tạo Vault tường minh (`initVault`), liệt kê danh sách slot (email prefix từ `id_token`, `hash8`, kích thước/mtime, active badge, cached quota 5h/7d & tuổi cache theo từng slot).
   - **Chỉ đổi tài khoản thủ công 1-click trên Panel (`visibility: ["app"]`)**: Dry-Run preview → xác nhận inline ràng buộc `target_slot` + `expected_generation` + `confirmed: true` → khóa liên tiến trình `.vault.lock` → hủy probe nội bộ → kiểm tra blocker **fail-closed** → kiểm tra `identity_digest` nội bộ → ghi journal không chứa token `.switch-journal.json` → sync-back & atomic swap.
   - Surface lộ cho model (`codex_account` và `/codex-account`) chỉ **read-only** (`status` | `list`).
3. **Vá bug race `codex-usage.mjs` & lưu quota theo từng tài khoản**:
   - Chụp `identity_digest` + `auth_fingerprint` trước khi spawn `app-server`, đối chiếu lại sau khi nhận kết quả (loại bỏ nếu user đổi acc giữa chừng), không ghi đè state khi `persistSnapshot === false`, nhận diện refresh JWT cùng tài khoản để không xóa nhầm latch, và lưu cache `account_snapshots` theo từng `identity_digest` trong `runtime-state.json`.

### Đẩy sang v0.4.1 (Ngoài phạm vi v0.4.0)
- `probe_all` quét hàng loạt các slot không active.
- Thêm/refresh tài khoản trực tiếp qua `account/login/start` (`chatgptDeviceCode`).
- Xóa slot khỏi vault.

---

## 2. Các Bất Biến Bảo Mật & An Toàn OAuth

1. **Ghế chính (`~/.codex/auth.json`) là nguồn sự thật duy nhất khi slot đang active**: Không bao giờ clone bản copy vault của slot đang active để chạy tiến trình có khả năng xoay refresh token.
2. **Fail-Closed Blocker Guard**:
   - Chặn switch nếu `JobManager` có job `running` hoặc `cancel_failed`.
   - Quét tiến trình `codex.exe` (Windows System32 `powershell.exe` + CIM) hoặc `ps` (POSIX): chỉ miễn trừ tiến trình có subcommand rõ ràng là `app-server`, `exec-server`, hoặc `daemon`. Mọi tiến trình interactive khác, hoặc scan lỗi / timeout / thiếu `CommandLine` đều phải **chặn (fail-closed)**.
3. **Bảo vệ chống ghi đè chéo tài khoản & khôi phục crash**:
   - Kiểm tra `seat_identity_mismatch`: từ chối swap nếu `auth.json` hiện tại trên ghế có `identity_digest` khác với bản lưu của slot đánh dấu trong vault.
   - Ghi `.switch-journal.json` (chỉ chứa `source`, `target`, `stage`, `generation`, `source_digest`, `target_digest` — tuyệt đối không lưu token) ở các bước `sync_back` → `seat_written` → xóa journal.
4. **Quyền file riêng tư & chống symlink**:
   - Mọi thao tác đọc/ghi file auth kiểm tra `lstatSync` chống symlink/junction (`assertNotSymlink`), tạo thư mục `0o700` và ghi file auth nguyên tử với `flag: 'wx', mode: 0o600` (retry `EPERM`/`EBUSY`/`EACCES` trên Windows).
5. **Không rò rỉ dữ liệu nhạy cảm**:
   - Tuyệt đối không trả raw token, JWT, `accountId`, full email, hay đường dẫn file auth thô cho UI hoặc LLM. Chỉ dùng `email_prefix` (phần trước `@`), `hash8`, và `identity_digest` nội bộ.
6. **Bất biến plugin AGY**:
   - Zero runtime `node_modules` trong thư mục cài đặt, `rules/AGENTS.md < 1536 bytes`, `plugin.json` tối đa 3 `suggestedPrompts`, pass `agy plugin validate --strict` (0 errors, 0 warnings), và qua `codex_review` (`profile: "deep"`) trước khi cài đặt.
