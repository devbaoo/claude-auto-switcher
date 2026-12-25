<p align="center">
  <img src="media/logo.svg" width="84" height="84" alt="Claude Auto Switcher logo" />
</p>

<h1 align="center">Claude Auto Switcher for Antigravity</h1>

<p align="center">
  Multi-account Claude Code CLI manager for <strong>Google Antigravity</strong> — auto-switch on quota limits, auto-continue paused sessions, and run <code>/opus</code>, <code>/sonnet</code>, <code>/haiku</code>, or <code>/usage</code> from PC, <code>/swarm</code>, <code>/teamwork</code>, or Mobile Remote Control.
</p>

<p align="center">
  <a href="https://github.com/devbaoo/claude-auto-switcher/releases"><img src="https://img.shields.io/github/v/release/devbaoo/claude-auto-switcher?style=flat-square&color=111111" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111111?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-20%2B-111111?style=flat-square" alt="Node 20+" />
  <img src="https://img.shields.io/badge/runtime-zero%20deps-111111?style=flat-square" alt="Zero Runtime Dependencies" />
</p>

<p align="center">
  <img src="media/preview-dark.png" width="44%" alt="Claude Accounts — Dark Mode" />
  &nbsp;&nbsp;
  <img src="media/preview-light.png" width="44%" alt="Claude Accounts — Light Mode" />
</p>

---

## Why Use It

- **Save ~25–60% Quota & 3–8s Startup per Run** — `claude_accounts_run` skips unused external MCP servers (`--strict-mcp-config`), Chrome extension hooks (`--no-chrome`), and skill prompt bloat (`--disable-slash-commands`), while pairing adjustable **Thinking effort** (`Auto / Low / Med / High / XHigh / Max`) with a concise prompt and `--exclude-dynamic-system-prompt-sections` for better prompt-cache hits without lowering code quality.
- **Built-in Ponytail & Adversarial Review Modes (`mode: auto`)** — Automatically applies Ponytail senior-dev discipline (smallest complete diff, grep callers first, zero over-engineering) for coding/planning, and switches to read-only Ponytail + Codex-style adversarial code review (bugs, security, scale, missing tests, YAGNI with concrete `file:line` cases and a `Ship / Fix #` verdict) whenever you ask to review.
- **Zero-Block Concurrent MCP (~21 ms `/usage`)** — Stdio MCP dispatches requests concurrently, so `/usage` and logs respond immediately even while `/teamwork` runs long Claude tasks in parallel.
- **Uninterrupted Auto-Switch + Auto-Continue** — Rotates accounts automatically on 5-hour/weekly limits or auth errors and resumes the exact paused session (`claude --resume <sessionId>`) with a 3-retry / 15-min loop breaker.
- **Works Anywhere (PC & Mobile Remote)** — Trigger `/opus`, `/sonnet`, `/haiku`, `/usage`, or natural language in any chat, `/swarm`, `/teamwork`, or Antigravity Remote Control (`bypassPermissions` default so headless coding/shell tasks never stall).
- **Minimal Monochrome Sidecar UI & Update Alerts** — Light & Dark themes, live 5-hour/weekly meters, one-click `Default model` & `Thinking effort` controls, 1:1 drag-to-reorder priority cards, and automatic GitHub release update notifications (in the panel & `/usage`).
- **Private & Zero Dependencies** — Pure Node.js 20+ built-ins, loopback-only IPC (`127.0.0.1`), strict token redaction, and AES-256-GCM + Windows DPAPI encryption at rest.

```mermaid
flowchart LR
    U["Chat / /swarm / Mobile Remote<br/>(/opus · /sonnet · /haiku · /usage)"] --> MCP["Concurrent MCP<br/>(out/mcp.js)"]
    MCP -->|"Loopback IPC (~21ms)"| SC["Sidecar Controller + UI"]
    SC -->|"Lean CLI (--effort · --strict-mcp-config)"| CLI["Claude Code CLI"]
    CLI -->|"Limit / Auth Error"| SW["Auto-Switch + --resume"] --> CLI
```

---

## Quick Install

**Requirements:** Antigravity Desktop · Node.js 20+ · Claude Code CLI (`claude`) on `PATH`

```bash
git clone https://github.com/devbaoo/claude-auto-switcher.git
cd claude-auto-switcher
npm install && npm run compile && npm run install-plugin
```

Or download the zip from [Releases](https://github.com/devbaoo/claude-auto-switcher/releases), extract it, and run `node scripts/install-plugin.mjs`. Then reload Antigravity once.

---

## Commands

```text
/usage                                            # Active account + 5-hour/weekly quota table
/opus review the concurrency model in src/store.ts
/sonnet fix the edge case in watcher.ts and add tests
/haiku summarize recent changes
```

**Per-call tuning on `claude_accounts_run`:**

| Option | Default | Override when |
|---|---|---|
| `model` | Plugin `defaultModel` | `"opus"` (deep/hard), `"sonnet"` (daily coding), `"haiku"` (quick) |
| `effort` | Plugin `defaultEffort` (default `Auto`: `haiku: low` · `sonnet: medium` · `opus: high`) | `"low"` / `"medium"` / `"high"` / `"xhigh"` / `"max"` per call |
| `mode` | `"auto"` (detects `build` / `plan` / `review`) | `"build"`, `"plan"`, `"review"`, or `"raw"` (stock Claude output) |
| `useMcp` | `false` (`--strict-mcp-config`) | `true` only when Claude needs external MCP servers |
| `concise` | `true` | `false` for verbose explanations |
| `maxBudgetUsd` | *(unset)* | Optional USD spend cap (`--max-budget-usd`) for large tasks |
| `permissionMode` | `"bypassPermissions"` | `"plan"` for read-only reviews |

---

<details>
<summary><strong>MCP Tools, Settings, Shortcuts & Development</strong></summary>

### MCP Tools (`out/mcp.js`)
- `claude_accounts_run` — Run Claude CLI (`opus` / `sonnet` / `haiku`) with lean defaults, auto-switch, and `--resume`.
- `claude_accounts_status` / `claude_accounts_refresh_usage` — Inspect or refresh 5-hour/weekly quotas.
- `claude_accounts_switch` — Switch to `next`, `previous`, `login`, `mark_limited`, or account ID/label/index.
- `claude_accounts_manage` / `claude_accounts_signin` — Add, rename, reorder, enable/disable, remove, or OAuth sign-in.
- `claude_accounts_settings` / `claude_accounts_logs` — Read/update config or redacted logs.

### Key Settings (`config.json`)
`autoSwitch` (`true`) · `afterSwitch` (`"continue"` \| `"notify"` \| `"none"`) · `defaultModel` (`""` \| `"opus"` \| `"sonnet"` \| `"haiku"`) · `switchAtPercent` (`0`) · `switchOnAuthError` (`true`) · `switchBackWhenReset` (`true`) · `switchLogins` (`true`) · `useInTerminals` (`true`) · `fallbackCooldownMinutes` (`60`).

### Shortcuts (Sidecar Panel)
`Ctrl+Alt+]` next account · `Ctrl+Alt+[` previous account · `Alt+ArrowUp/Down` reorder · `F2` rename · `Enter` activate.

### Installer & Tests
```bash
node scripts/install-plugin.mjs --dry-run | --copy | --link | --uninstall
npm test   # 122 unit tests via built-in node:test
```

</details>

---

## License

MIT © [devbaoo](https://github.com/devbaoo). Not affiliated with Anthropic or Google.
