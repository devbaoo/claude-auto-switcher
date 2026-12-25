---
name: claude-accounts
description: Manage multiple Claude Code accounts, check 5-hour/weekly usage quotas, run Claude Opus/Sonnet/Haiku tasks via Claude Code CLI with automatic account failover and session resume, configure auto-switching, and link /login for Remote Control in Antigravity.
---

# Claude Accounts Agent Playbook

Use this skill when the user wants to:
- **Run a coding, review, or reasoning task with Claude Opus / Sonnet / Haiku via their Claude Code CLI accounts** (from normal chat, `/swarm`, `/teamwork`, on PC or Antigravity Remote Control on mobile) -> call **`claude_accounts_run`**.
- Inspect or switch Claude Code accounts, check usage limits, add accounts, change the default Claude model (`opus` / `sonnet` / `haiku`), tune auto-switch / auto-continue settings, or read redacted logs.

## 1. Running Tasks on Claude Code CLI (`claude_accounts_run`)

When the user asks to use **Claude Opus**, **Claude Sonnet**, **Claude Haiku**, or their **Claude CLI accounts** to execute a task:
- Call `claude_accounts_run` with:
  - `prompt`: clear task instructions
  - `model`: `"opus"`, `"sonnet"`, or `"haiku"` (omit to use the plugin's `defaultModel`)
  - `cwd`: absolute path of the active workspace
  - `sessionId`: pass back the previous `sessionId` for multi-turn follow-ups in the same Claude Code conversation
  - `permissionMode`: omit for coding/editing/shell tasks (defaults to `bypassPermissions` so shell commands never stall); pass `"plan"` for read-only reviews/analysis
  - `effort`: optional (`"low"` | `"medium"` | `"high"` | `"xhigh"` | `"max"`). Smart defaults when omitted: `haiku` -> `"low"`, `sonnet` -> `"medium"`, `opus` -> `"high"`.
  - `useMcp`: omit (`false` by default, passes `--strict-mcp-config` to skip external MCP startup latency & schema token bloat); pass `true` only when the task needs external MCP tools.
  - `concise`: omit (`true` by default, enables lean senior-engineer prompt & cache-friendly flag to save quota and keep output tight without sacrificing code quality).
- **Automatic failover**: If the active account hits a usage limit or rejected token mid-run, `claude_accounts_run` automatically switches to the next available account and resumes the exact same session (`--resume <sessionId>`) before returning the completed result.

## 2. All MCP Tools (`claude_accounts_*`)

- `claude_accounts_run` — Run a prompt/task via official Claude Code CLI (`opus` / `sonnet` / `haiku`) on the active account with automatic multi-account failover & session resume.
- `claude_accounts_status` — Active mode (`account` | `login` | `other`), active account ID, all accounts (with `tokenHint` only), live usage windows, `/login` state, active auto-continue status, and config.
- `claude_accounts_refresh_usage` — `{ accountId?: string }` refreshes usage for one account or all accounts.
- `claude_accounts_switch` — `{ target: 'next' | 'previous' | 'login' | 'mark_limited' | string, force?: boolean }` switches by account ID, exact label, 1-based index, `next`/`previous`, `login`, or `mark_limited`.
- `claude_accounts_manage` — `{ action: 'add_token' | 'import_current' | 'enable' | 'disable' | 'rename' | 'update_token' | 'clear_status' | 'reorder' | 'remove' | 'toggle_login_link' | 'login_for_remote' | 'usage_signout', ... }`.
- `claude_accounts_signin` — `{ kind: 'add' | 'usage_login' | 'cancel', accountId?: string, openBrowser?: boolean }`.
- `claude_accounts_settings` — `{ updates?: Partial<PluginConfig> }` reads or updates plugin settings (`autoSwitch`, `defaultModel`, `switchAtPercent`, `switchOnAuthError`, `switchBackWhenReset`, `afterSwitch`, `continuePrompt`, `switchLogins`, `useInTerminals`, `fallbackCooldownMinutes`, `projectsDir`).
- `claude_accounts_logs` — `{ limit?: number }` returns redacted plugin log lines.

## 3. Security

- **Never echo secrets**: Never print raw OAuth tokens or refresh tokens. Identify accounts only by label, ID, or `tokenHint` (`…xxxx`).
