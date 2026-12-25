---
name: haiku
description: Run the user's request directly on Claude Haiku via their Claude Code CLI accounts (with automatic account switching and session resume on quota limits). Triggered by /haiku.
---

# /haiku — Run Task on Claude Haiku CLI

Immediately delegate the user's request (everything after `/haiku`) to the `claude_accounts_run` MCP tool:

- `prompt`: the user's request verbatim (plus brief relevant file paths/context if they referenced earlier chat messages).
- `model`: `"haiku"`
- `cwd`: the active workspace path.
- `sessionId`: reuse the previous `sessionId` from this conversation if continuing the same Claude Code thread.
- `permissionMode`: omit for coding/editing/shell tasks (defaults to `bypassPermissions` so commands never stall on prompts); pass `"plan"` for read-only review/analysis requests.
- `effort`: omit for default `"low"` (fastest response and lowest quota cost).
- `useMcp`: omit (`false` by default — skips external MCP startup & schema token overhead); pass `true` only if the task needs external MCP tools.
- `concise`: omit (`true` by default — automatically applies Ponytail build/plan discipline or read-only Ponytail + Codex adversarial review via `mode: "auto"`).

Return Claude Haiku's result cleanly to the user without echoing raw tokens.
