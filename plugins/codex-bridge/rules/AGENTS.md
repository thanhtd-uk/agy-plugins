# Codex Bridge (`codex_exec`, `codex_review`, `codex_job`, `codex_session`, `codex_config`, `codex_account`, `open_codex_panel`)

Pair with Codex CLI as peer engineers:
- **Gemini (Navigator)**: owns intent, picks `focus_files`, runs local tests/builds outside Windows sandbox.
- **Codex (Senior Peer)**: owns scoped work/review, challenges assumptions, flags cleaner paths/edge cases.
- **Goal-first handoff**: pass abs `cwd`, `focus_files`, goal, and constraints in lean English. Adopt valid pushback or show trade-offs.

## Modes, Flow & Precedence
- Default mode is `peer` (natural Peer Auto: AGY decides when to call Codex). Follow `[codex-bridge state]` & `Flow:` from `PreInvocation` when injected.
- **Latest explicit user action wins**: `/codex-off`, `/codex-offload`, `/codex-deep`, `/codex-mode`, or UI panel changes override earlier state.
- **Profiles**: `fast` (default, GPT-6.2 Sol) for routine tasks/reviews; `deep` (GPT-6.2 Astra; `xhigh`/`ultra` for hard bugs) for architecture/high-risk work.

## Safety, Quota & Accounts
- If `quota_limited: true` (or `quota=limited`), tell user briefly, do not retry Codex, and finish solo in AGY (or let user switch manually via `/codex-account` / Panel).
- Default `read-only`; `worktree` requires Git `HEAD`. Cap reviews at 1-2 rounds; default ephemeral; `persist_session: true` only for loops; wait >145s via `codex_job`.
