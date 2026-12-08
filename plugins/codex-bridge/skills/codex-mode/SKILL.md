---
name: codex-mode
description: >-
  Switch or inspect codex-bridge orchestration mode (peer, codex-offload,
  agy-only, review-only, rescue-only), check live Codex 5h/weekly quota, or open
  the Codex Bridge settings panel. Activate when the user invokes /codex-mode.
---

# Codex Mode (`/codex-mode`)

Quickly inspect or update persistent `codex-bridge` orchestration settings and live Codex quota using `codex_config` and `open_codex_panel`.

## Supported Subcommands

| Command | Tool Call |
| :--- | :--- |
| `/codex-mode` or `/codex-mode status` | `codex_config({ action: "get", include_usage: true })` |
| `/codex-mode quota` | `codex_config({ action: "get", include_usage: true, force_refresh: true })` |
| `/codex-mode panel` | `open_codex_panel({})` |
| `/codex-mode offload` (or `codex-offload`) | `codex_config({ action: "set", mode: "codex-offload" })` |
| `/codex-mode peer` | `codex_config({ action: "set", mode: "peer" })` |
| `/codex-mode agy-only` (or `solo`) | `codex_config({ action: "set", mode: "agy-only" })` |
| `/codex-mode review-only` | `codex_config({ action: "set", mode: "review-only" })` |
| `/codex-mode rescue-only` | `codex_config({ action: "set", mode: "rescue-only" })` |
| `/codex-mode reset` | `codex_config({ action: "reset" })` |

## Rules

1. Execute the matching tool call immediately and report the active `mode`, `default_profile`, resolved `fast`/`deep` models, and (if queried) 5h/weekly remaining `%` concisely.
2. **Latest explicit user action wins**: Once updated, follow the new `mode` for all subsequent steps in this conversation.
