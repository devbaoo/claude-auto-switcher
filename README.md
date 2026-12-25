<p align="center">
  <img src="media/logo.svg" width="96" height="96" alt="TailSwap logo" />
</p>

<h1 align="center">TailSwap</h1>

<p align="center">
  <strong>Ponytail-powered multi-account Claude Code CLI switcher for Google Antigravity</strong> — auto-switch on quota limits, auto-continue paused sessions, save ~25–60% quota, and run <code>/opus</code>, <code>/sonnet</code>, <code>/haiku</code>, or <code>/usage</code> from PC, <code>/swarm</code>, <code>/teamwork</code>, or Mobile Remote Control.
</p>

<p align="center">
  <a href="https://devbaoo.github.io/tailswap/"><img src="https://img.shields.io/badge/website-landing%20page-D97757?style=flat-square" alt="Landing Page" /></a>
  <a href="https://github.com/devbaoo/tailswap/releases"><img src="https://img.shields.io/github/v/release/devbaoo/tailswap?style=flat-square&color=111111" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-111111?style=flat-square" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/node-20%2B-111111?style=flat-square" alt="Node 20+" />
  <img src="https://img.shields.io/badge/runtime-zero%20deps-111111?style=flat-square" alt="Zero Runtime Dependencies" />
</p>

<p align="center">
  <img src="media/preview-dark.png" width="44%" alt="TailSwap — Dark Mode" />
  &nbsp;&nbsp;
  <img src="media/preview-light.png" width="44%" alt="TailSwap — Light Mode" />
</p>

---

## What Gets Optimized (Speed, Quota & Code Quality)

| Area | Optimization | Real-World Effect |
|---|---|---|
| **Startup Latency** | Passes `--strict-mcp-config`, `--no-chrome`, and `--disable-slash-commands` on headless `claude_accounts_run` calls | **3–8s faster startup** per call (skips external MCP handshakes, Chrome hooks, and skill-dir scans while keeping `CLAUDE.md` & all built-in coding tools) |
| **Token & Quota Burn** | Drops 3k–10k+ unused MCP tool-schema tokens per turn, enables `--exclude-dynamic-system-prompt-sections` for prompt-cache hits, and pairs adjustable **Thinking effort** with concise output | **~25–60% lower quota usage** on small/medium tasks and **~20–35%** on multi-turn refactors |
| **Code & Review Quality** | Built-in **Ponytail** (`build` / `plan`) and **Ponytail + Codex Adversarial** (`review`) modes auto-selected via `mode: "auto"` | Smallest complete diff (greps callers first, zero over-engineering, keeps security/validation/tests); reviews run **read-only (`plan`)** and report concrete `file:line` bugs, security, scale, and YAGNI findings with a `Ship / Fix #` verdict |
| **MCP Responsiveness** | Concurrent stdio JSON-RPC dispatch + loopback IPC (`127.0.0.1`) | `/usage` responds in **~21 ms** even while `/teamwork` runs long Claude tasks in parallel |
| **Long-Run Stability** | Zero Node IPC request/socket timeout, 15s TCP keepalive, MCP `notifications/progress` heartbeats, and duplicate-run guard | Eliminates premature `EOF` drops on multi-minute tasks and multi-account failovers |
| **Uninterrupted Failover** | Auto-switch on 5-hour/weekly limits or auth errors + Auto-continue (`--resume <sessionId>`) with 3-retry / 15-min loop breaker | Tasks finish across accounts seamlessly without stalling (`bypassPermissions` default for coding/shell) |

```mermaid
flowchart LR
    U["Chat / /swarm / Mobile Remote<br/>(/opus · /sonnet · /haiku · /usage)"] --> MCP["Concurrent MCP + Progress Heartbeat<br/>(out/mcp.js)"]
    MCP -->|"Loopback IPC (~21ms, keepalive)"| SC["Sidecar Controller + UI"]
    SC -->|"Lean CLI (--effort · --strict-mcp-config<br/>--no-chrome · --disable-slash-commands)"| CLI["Claude Code CLI"]
    CLI -->|"Limit / Auth Error"| SW["Auto-Switch Next Account<br/>+ --resume sessionId"] --> CLI
```

---

## Installation (1-Line, No Git Needed)

**Requirements:** Antigravity Desktop · Node.js 20+ · Claude Code CLI (`claude`) on `PATH`

### Windows (PowerShell)
```powershell
irm https://devbaoo.github.io/tailswap/install.ps1 | iex
```

### macOS / Linux
```bash
curl -fsSL https://devbaoo.github.io/tailswap/install.sh | bash
```

Then **restart or reload Antigravity Desktop** once to activate the **TailSwap** Sidecar panel, slash commands, and MCP server.

<details>
<summary>Alternative: Install from Source or Manual Release Zip</summary>

```bash
git clone https://github.com/devbaoo/tailswap.git
cd tailswap
npm install && npm run compile && npm run install-plugin
```

Or download `claude-auto-switcher-v*.zip` from [Releases](https://github.com/devbaoo/tailswap/releases), extract it, and run `node scripts/install-plugin.mjs`.  
Installer flags: `--dry-run | --copy | --link | --uninstall` (set `GEMINI_CONFIG_DIR` for custom paths).

</details>

---

## How to Use

### 1. Add Accounts & Set Priority (Sidecar Panel)
1. Open the **TailSwap** panel in Antigravity's auxiliary pane.
2. Click **+ Add** → **Sign in with Claude (auto Gmail)** *(recommended)*, paste an OAuth token (`sk-ant-oat01-...`), or import the token already in `~/.claude/settings.json`.
3. Drag the `⋮⋮` handle (or press `Alt+ArrowUp` / `Alt+ArrowDown`) to set fallback priority from top to bottom.
4. Pick your **Default model** (`Auto | Opus | Sonnet | Haiku`) and **Thinking effort** (`Auto | Low | Med | High | Max`, plus `XHigh` in Settings), and keep **Auto-switch** + **Auto-continue** enabled.

### 2. Run Claude Anywhere (PC Chat, `/swarm`, `/teamwork`, Mobile Remote)

Just write naturally — `mode: "auto"` automatically selects the right engineering discipline:

```text
# Coding / bugfix (auto -> Ponytail build: smallest complete diff, grep callers, verify)
/sonnet fix the edge case in src/watcher.ts and add a unit test
/opus implement multi-account retry logic in src/controller.ts

# Planning (auto -> Ponytail plan: minimal concrete plan, risks, excluded scope)
/opus plan the caching layer for usage polling

# Code review (auto -> Ponytail + Codex adversarial review, read-only permissionMode=plan)
/opus review the last commit
/sonnet audit src/store.ts for race conditions and data loss

# Quick tasks (haiku defaults to effort=low for lowest latency & quota)
/haiku summarize recent changes

# Instant quota check (~21ms) + update alert
/usage
```

### 3. Per-Call Overrides (`claude_accounts_run`)

| Parameter | Default | When to Override |
|---|---|---|
| `model` | Plugin `defaultModel` | `"opus"` (deep/hard), `"sonnet"` (daily coding), `"haiku"` (quick) |
| `effort` | Plugin `defaultEffort` (`Auto`: `haiku: low` · `sonnet: medium` · `opus: high`) | `"low"` / `"medium"` / `"high"` / `"xhigh"` / `"max"` |
| `mode` | `"auto"` (detects `build` / `plan` / `review`) | `"build"`, `"plan"`, `"review"`, or `"raw"` (stock Claude output) |
| `useMcp` | `false` (`--strict-mcp-config`) | `true` only when Claude needs external MCP servers (e.g. Context7) |
| `concise` | `true` | `false` for verbose narrative explanations |
| `maxBudgetUsd` | *(unset)* | Optional USD spend cap (`--max-budget-usd`) as a quota safety brake |
| `permissionMode` | `"bypassPermissions"` (`"plan"` for auto-detected reviews) | `"plan"` for strictly read-only runs |

---

### 4. Optional: Use Directly in Antigravity's Model Picker (0% Antigravity Quota via `agy-byom`)

TailSwap automatically runs a loopback OpenAI-compatible bridge at `http://127.0.0.1:24189/v1` (`bridgePort` in config, `0` to disable). If you also have [agy-byom](https://github.com/minhdevtry/agy-byom) installed, import the ready-made TailSwap provider in one command to get **`Claude Sonnet (TailSwap)`**, **`Claude Opus (TailSwap)`**, and **`Claude Haiku (TailSwap)`** directly inside Antigravity's native Model picker — works even when Antigravity's own quota is at 0%:

- **Windows (PowerShell):**
  ```powershell
  $f = "$env:TEMP\tailswap-byom.json"; irm https://devbaoo.github.io/tailswap/agy-byom-tailswap.json -OutFile $f; agy-byom import-config --file $f --mode merge --sync; rm $f
  ```
- **macOS / Linux:**
  ```bash
  curl -fsSL https://devbaoo.github.io/tailswap/agy-byom-tailswap.json -o /tmp/tailswap-byom.json && agy-byom import-config --file /tmp/tailswap-byom.json --mode merge --sync && rm /tmp/tailswap-byom.json
  ```

Then click **↻** in Antigravity's Model picker.

---

## How to Update

The plugin checks GitHub Releases automatically every 6 hours (toggleable via `checkForUpdates`) and notifies you in the **TailSwap** panel (**Update available** banner with a 1-click **Copy update cmd** button) and `/usage`. Click the version number in the panel footer anytime to check manually.

Simply re-run the **exact same 1-line command** (all accounts, settings, and encrypted tokens are preserved):

- **Windows:** `irm https://devbaoo.github.io/tailswap/install.ps1 | iex`
- **macOS / Linux:** `curl -fsSL https://devbaoo.github.io/tailswap/install.sh | bash`

Antigravity automatically reloads the Sidecar in place; reload Antigravity once if MCP tool schemas changed.

---

<details>
<summary><strong>Reference: MCP Tools, Settings, Shortcuts, Security &amp; Tests</strong></summary>

### MCP Tools (`out/mcp.js`)
- `claude_accounts_run` — Run Claude CLI (`opus` / `sonnet` / `haiku`) with Ponytail/Review modes, lean flags, auto-switch, and `--resume`.
- `claude_accounts_status` / `claude_accounts_refresh_usage` — Inspect or refresh 5-hour/weekly quotas and update status.
- `claude_accounts_switch` — Switch to `next`, `previous`, `login`, `mark_limited`, or account ID/label/index.
- `claude_accounts_manage` / `claude_accounts_signin` — Add, rename, reorder, enable/disable, remove, or OAuth sign-in.
- `claude_accounts_settings` / `claude_accounts_logs` — Read/update config or redacted logs.

### Settings (`~/.gemini/antigravity/plugin_data/claude-auto-switcher/config.json`)
`autoSwitch` (`true`) · `afterSwitch` (`"continue"` \| `"notify"` \| `"none"`) · `continuePrompt` · `defaultModel` (`""` \| `"opus"` \| `"sonnet"` \| `"haiku"`) · `defaultEffort` (`""` \| `"low"` \| `"medium"` \| `"high"` \| `"xhigh"` \| `"max"`) · `checkForUpdates` (`true`) · `switchAtPercent` (`0`) · `switchOnAuthError` (`true`) · `switchBackWhenReset` (`true`) · `switchLogins` (`true`) · `useInTerminals` (`true`) · `fallbackCooldownMinutes` (`60`) · `projectsDir`.

### Keyboard Shortcuts (Sidecar Panel)
`Ctrl+Alt+]` next account · `Ctrl+Alt+[` previous account · `Alt+ArrowUp/Down` reorder · `F2` rename · `Enter` activate.

### Privacy & Security
- Zero external telemetry (only Anthropic via local `claude` CLI + optional read-only GitHub Releases check).
- AES-256-GCM encrypted `secrets.json` (`0o600`), wrapped with Windows DPAPI on Windows.
- Loopback-only IPC (`127.0.0.1`) with constant-time Bearer token check and strict secret redaction across logs, UI, and MCP.

### Development & Testing
```bash
npm install && npm run compile && npm test   # 125 unit tests via built-in node:test
```

</details>

---

## License

MIT © [devbaoo](https://github.com/devbaoo). Not affiliated with Anthropic or Google.
