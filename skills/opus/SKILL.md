---
name: opus
description: Run the user's request directly on Claude Opus via their Claude Code CLI accounts (with automatic account switching and session resume on quota limits). Triggered by /opus.
---

# /opus — Run Task on Claude Opus CLI

Immediately delegate the user's request (everything after `/opus`) to the `claude_accounts_run` MCP tool:

- `prompt`: the user's request verbatim (plus brief relevant file paths/context if they referenced earlier chat messages).
- `model`: `"opus"`
- `cwd`: the active workspace path.
- `sessionId`: reuse the previous `sessionId` from this conversation if continuing the same Claude Code thread.
- `permissionMode`: omit for coding/editing/shell tasks (defaults to `bypassPermissions` so commands never stall on prompts); pass `"plan"` for read-only review/analysis requests.
- `effort`: omit for default `"high"` (or pass `"xhigh"` / `"max"` only for deep architecture or hard bugs, `"medium"` for lighter tasks).
- `useMcp`: omit (`false` by default — skips external MCP startup & schema token overhead); pass `true` only if the task needs external MCP tools.
- `concise`: omit (`true` by default — lean senior-engineer mode for compact, high-signal output without lowering code quality).

Return Claude Opus's result cleanly to the user without echoing raw tokens.
