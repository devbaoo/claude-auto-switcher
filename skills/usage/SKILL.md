---
name: usage
description: Check the active Claude Code account and 5-hour / weekly usage quotas and reset times across all saved accounts. Triggered by /usage.
---

# /usage — Check Claude Accounts Quota

Immediately call `claude_accounts_status` (or `claude_accounts_refresh_usage` first if the user explicitly asks to refresh/check live usage) and present a concise summary in the user's language:

- Highlight which account is currently **in use** (`current: true`), plus `activeMode` (`account` | `login` | `other`).
- Show a compact table of every account with: priority `#`, label, `tokenHint` (`…xxxx` — **never** raw tokens), status (`ready` / `limited` / `rejected` / `disabled`), **5-hour %**, **Weekly %**, and reset times converted from `resetsAt` (epoch ms) to the user's local timezone.
- Include current `autoSwitch`, `afterSwitch` (auto-continue), `defaultModel`, and `defaultEffort` settings on one line at the bottom.
- If `update?.updateAvailable` is true, add a 1-line notice telling the user a new version (`v<latestVersion>`) is available with the `releaseUrl` and update command (`git pull && npm run compile && npm run install-plugin`).
