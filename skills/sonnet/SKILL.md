---
name: sonnet
description: Run the user's request directly on Claude Sonnet via their Claude Code CLI accounts (with automatic account switching and session resume on quota limits). Triggered by /sonnet.
---

# /sonnet — Run Task on Claude Sonnet CLI

Immediately delegate the user's request (everything after `/sonnet`) to the `claude_accounts_run` MCP tool:

- `prompt`: the user's request verbatim (plus brief relevant file paths/context if they referenced earlier chat messages).
- `model`: `"sonnet"`
- `cwd`: the active workspace path.
- `sessionId`: reuse the previous `sessionId` from this conversation if continuing the same Claude Code thread.
- `permissionMode`: omit for coding/editing/shell tasks (defaults to `bypassPermissions` so commands never stall on prompts); pass `"plan"` for read-only review/analysis requests.
- `effort`: omit for default `"medium"` (fast & quota-efficient); pass `"low"` for quick edits/questions or `"high"` for complex debugging.
- `useMcp`: omit (`false` by default — skips external MCP startup & schema token overhead); pass `true` only if the task needs external MCP tools.
- `concise`: omit (`true` by default — automatically applies Ponytail build/plan discipline or read-only Ponytail + Codex adversarial review via `mode: "auto"`).

Return Claude Sonnet's result cleanly to the user without echoing raw tokens.
