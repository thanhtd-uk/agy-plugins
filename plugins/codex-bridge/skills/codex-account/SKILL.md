---
name: codex-account
description: >-
  Inspect Codex auth vault status and available account slots (read-only) or
  open the Codex Bridge panel for manual 1-click switching. Activate when the
  user invokes /codex-account.
---

# Codex Account (`/codex-account`)

Inspect signed-in Codex seat & auth vault slots safely in read-only mode, or open the Codex Bridge MCP App Panel to switch accounts manually.

## Supported Subcommands

| Command | Tool Call |
| :--- | :--- |
| `/codex-account` or `/codex-account status` | `codex_account({ action: "status" })` |
| `/codex-account list` | `codex_account({ action: "list" })` |
| `/codex-account switch` or `/codex-account panel` | `open_codex_panel({})` |

## Rules

1. **Manual switch only**: Never attempt to swap credentials automatically from chat. Always open the Codex Bridge panel (`open_codex_panel`) so the user performs the dry-run and 1-click confirmation directly on the UI.
2. Summarize slot names, `email_prefix`, active marker, `hash8`, and cached 5h/7d quota % concisely without exposing raw file paths or credentials.
