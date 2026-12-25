# Claude Auto Switcher — Antigravity Native Plugin Conversion Plan (`/ponytail`)

This document records the architecture and complete feature-parity accounting for converting `claude-auto-switcher` from a VS Code extension into a native Antigravity Desktop plugin.

## 1. Conversion Architecture (`/ponytail`)

The conversion keeps the existing pure-Node core intact and replaces only the VS Code host layer:

1. **Unchanged Core Modules (12 of 18 original `src/*.ts` files)**:
   `core.ts`, `busy.ts`, `claudeChats.ts`, `claudePath.ts`, `broadcast.ts`, `screen.ts`, `signin.ts`, `telegramPrompts.ts`, `telegramSetup.ts`, `throttle.ts`, `usage.ts`, `watcher.ts`.
2. **Pure-Node Storage & Claude Settings (`src/store.ts`, `src/terminalEnv.ts`)**:
   - Replaces VS Code `globalState` / `SecretStorage` with cross-process lockfile-guarded atomic JSON (`state.json`, `config.json`) and AES-256-GCM encrypted `secrets.json` (Windows DPAPI via PowerShell `System.Security.Cryptography.ProtectedData`, `0o600` key file elsewhere; refuses to overwrite an existing `secrets.json` if key unwrapping fails).
   - Tracks `activeMode` (`account` | `login` | `other`) and `activeAccountId` in `state.json`. When `useInTerminals` is `true`, syncs `env.CLAUDE_CODE_OAUTH_TOKEN` into `~/.claude/settings.json` (`CLAUDE_CONFIG_DIR/settings.json`), preserving all unrelated keys and aborting safely on malformed JSON/JSONC.
   - Performs non-destructive first-run migration from VS Code `usage-logins/` and `claudeAccounts.*` settings when `state.json` does not yet exist.
3. **Pure-Node Controller & Headless Telegram PTY (`src/controller.ts`, `src/telegram.ts`, `src/view.ts`)**:
   - Extracts `Controller` from the removed `extension.ts`, supporting `init({ daemon: true })` (Sidecar background loop, 30s `tick()`, `TranscriptWatcher`, `SwitchBroadcast`, Telegram PTY) and `init({ daemon: false })` (one-shot MCP fallback).
   - Runs `claude --channels` for Telegram inside a headless PTY (`conhost.exe --headless` on Windows, `script` on macOS/Linux) with an ANSI-stripped, token-redacted output ring buffer and `stdin` input relay.
4. **Antigravity Sidecar UI (`src/sidecar.ts`, `sidecars/claude_accounts/main.mjs`, `sidecars/claude_accounts/ui.html`, `sidecars/claude_accounts/sidecar.json`)**:
   - Thin `SidecarApp` host (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) mounting `createSidecarRoutes()` from pure-Node `src/sidecar.ts`.
   - Reuses `media/view.js` and `media/view.css` directly behind an `acquireVsCodeApi()` shim, host theme token mapping (all 34 `--vscode-*` variables), revision-polled `GET /api/state?rev=<n>`, and in-app overlays for Settings, Logs, Telegram Session stdin/stdout, Prompts, Clipboard fallback, and Toasts.
5. **Loopback IPC & Zero-Dep MCP Server (`src/mcp.ts`, `mcp_config.json`, `plugin.json`)**:
   - Sidecar binds an authenticated (`Bearer` + `crypto.timingSafeEqual`) `127.0.0.1` IPC server (`dataDir/ipc.json`, mode `0o600`).
   - `src/mcp.ts` exposes 8 `claude_accounts_*` tools over JSON-RPC 2.0 stdio, probing `ipc.json` on every `tools/call` and falling back cleanly to a one-shot non-daemon `Controller` when the Sidecar is offline.
6. **Removed VS Code-Only Packaging**:
   - Removed `.vscodeignore`, `.github/workflows/publish.yml`, `src/claudeTabs.ts`, `src/extension.ts`, `@types/vscode`, `@vscode/vsce`, and VS Code manifest `contributes`.

---

## 2. Feature Parity Accounting Table

### 2.1 Commands (All 34 Original VS Code Commands)

| # | Original VS Code Command | Title | Disposition | Native Antigravity Equivalent / Justification |
|---|---|---|---|---|
| 1 | `claudeAccounts.add` | Add Account… | **Implemented** | Sidecar UI `+` / Add Account menu (`Sign in with browser`, `Copy sign-in link`, `Paste a token`) + MCP `claude_accounts_manage` / `claude_accounts_signin` |
| 2 | `claudeAccounts.signIn` | Add Account: Sign In with Browser | **Implemented** | Sidecar UI `Sign in with browser` + MCP `claude_accounts_signin` (`kind: "add"`, `openBrowser: true`) |
| 3 | `claudeAccounts.addWithToken` | Add Account: Paste a Token | **Implemented** | Sidecar UI `Paste a token` modal + MCP `claude_accounts_manage` (`action: "add_token"`) |
| 4 | `claudeAccounts.importCurrent` | Add Account: Import the Token in Use | **Implemented** | Sidecar UI Settings `Import token in use` + MCP `claude_accounts_manage` (`action: "import_current"`) |
| 5 | `claudeAccounts.enableAutoSwitch` | Turn On Auto-Switch | **Implemented** | Sidecar UI Auto-switch toggle + MCP `claude_accounts_settings` (`autoSwitch: true`) |
| 6 | `claudeAccounts.disableAutoSwitch` | Turn Off Auto-Switch | **Implemented** | Sidecar UI Auto-switch toggle + MCP `claude_accounts_settings` (`autoSwitch: false`) |
| 7 | `claudeAccounts.pick` | Pick Account in Use… | **Implemented** | Sidecar UI account list / click-to-switch + MCP `claude_accounts_status` & `claude_accounts_switch` |
| 8 | `claudeAccounts.setCurrent` | Use Account… | **Implemented** | Sidecar UI card `Use` / double-click / `Enter` + confirmation modal if limited/disabled/rejected + MCP `claude_accounts_switch` |
| 9 | `claudeAccounts.useClaudeLogin` | Use Claude Code Login (for Remote Control) | **Implemented** | Sidecar UI `Use Claude Code login` / Remote-off pill + MCP `claude_accounts_switch` (`target: "login"`) |
| 10 | `claudeAccounts.toggleLoginAccount` | Link or Unlink the /login Account… | **Implemented** | Sidecar UI card `⋯` menu `This is my /login account` / `Unlink from /login` + MCP `claude_accounts_manage` (`action: "toggle_login_link"`) |
| 11 | `claudeAccounts.switchNext` | Switch to Next Account | **Implemented** | Sidecar UI header `Next` button + `Ctrl+Alt+]` shortcut inside Sidecar + MCP `claude_accounts_switch` (`target: "next"`) |
| 12 | `claudeAccounts.switchPrevious` | Switch to Previous Account | **Implemented** | Sidecar UI header `Previous` button + `Ctrl+Alt+[` shortcut inside Sidecar + MCP `claude_accounts_switch` (`target: "previous"`) |
| 13 | `claudeAccounts.markLimitedAndSwitch` | Mark Out of Usage & Switch | **Implemented** | Sidecar UI header `Mark out of usage & switch` button + MCP `claude_accounts_switch` (`target: "mark_limited"`) |
| 14 | `claudeAccounts.enable` | Enable Account… | **Implemented** | Sidecar UI card `⋯` menu `Enable` + MCP `claude_accounts_manage` (`action: "enable"`) |
| 15 | `claudeAccounts.disable` | Disable Account… | **Implemented** | Sidecar UI card `⋯` menu `Disable` + MCP `claude_accounts_manage` (`action: "disable"`) |
| 16 | `claudeAccounts.rename` | Rename Account… | **Implemented** | Sidecar UI inline rename (`F2` / card `⋯` menu `Rename…`) + MCP `claude_accounts_manage` (`action: "rename"`) |
| 17 | `claudeAccounts.updateToken` | Update Account Token… | **Implemented** | Sidecar UI card `⋯` menu `Update token…` / `Add a token…` modal + MCP `claude_accounts_manage` (`action: "update_token"`) |
| 18 | `claudeAccounts.clearStatus` | Clear Usage Limit or Token Error… | **Implemented** | Sidecar UI card `⋯` menu `Clear limit or error` + MCP `claude_accounts_manage` (`action: "clear_status"`) |
| 19 | `claudeAccounts.moveUp` | Move Account Up… | **Implemented** | Sidecar UI card `⋯` menu `Move up` / `Alt+ArrowUp` / drag-drop + MCP `claude_accounts_manage` (`action: "reorder"`) |
| 20 | `claudeAccounts.moveDown` | Move Account Down… | **Implemented** | Sidecar UI card `⋯` menu `Move down` / `Alt+ArrowDown` / drag-drop + MCP `claude_accounts_manage` (`action: "reorder"`) |
| 21 | `claudeAccounts.remove` | Remove Account… | **Implemented** | Sidecar UI card `⋯` menu `Remove…` + confirm dialog + MCP `claude_accounts_manage` (`action: "remove"`) |
| 22 | `claudeAccounts.runSetupToken` | Run setup-token in Terminal | **Implemented** | Sidecar UI Settings `Run setup-token` launches an OS terminal (`cmd /k claude setup-token` on Windows, Terminal/`x-terminal-emulator` elsewhere) or copies command; documented in `SKILL.md` |
| 23 | `claudeAccounts.usageSignIn` | Save a Login for Remote Control… | **Implemented** | Sidecar UI card `⋯` menu `Save a login for Remote Control…` + MCP `claude_accounts_signin` (`kind: "usage_login"`) |
| 24 | `claudeAccounts.usageSignOut` | Remove the Saved Login of an Account… | **Implemented** | Sidecar UI card `⋯` menu `Remove saved login` + MCP `claude_accounts_manage` (`action: "usage_signout"`) |
| 25 | `claudeAccounts.loginForRemote` | Use a Saved Login for Remote Control… | **Implemented** | Sidecar UI card `⋯` menu `Use saved login for Remote Control` + MCP `claude_accounts_manage` (`action: "login_for_remote"`) |
| 26 | `claudeAccounts.telegram` | Telegram… | **Implemented** | Sidecar UI Telegram row + bot menu + setup modal + MCP `claude_accounts_telegram` (`action: "status"`) |
| 27 | `claudeAccounts.telegramConnect` | Telegram: Add a Bot… | **Implemented** | Sidecar UI Telegram setup wizard + MCP `claude_accounts_telegram` (`action: "connect"`) |
| 28 | `claudeAccounts.telegramOpen` | Telegram: Start or Show the Claude Session | **Implemented** | Sidecar UI Telegram switch on + in-panel Telegram Session log/input drawer + MCP `claude_accounts_telegram` (`action: "start"`) |
| 29 | `claudeAccounts.telegramStop` | Telegram: Stop the Claude Session | **Implemented** | Sidecar UI Telegram switch off + MCP `claude_accounts_telegram` (`action: "stop"`) |
| 30 | `claudeAccounts.telegramAllow` | Telegram: Allow Someone Else… | **Implemented** | Sidecar UI Telegram row/bot menu `Allow someone else…` & `Remove someone…` + MCP `claude_accounts_telegram` (`allow_start` / `allow_confirm` / `remove_person`) |
| 31 | `claudeAccounts.telegramDisconnect` | Telegram: Remove the Bot in Use… | **Implemented** | Sidecar UI Telegram bot menu trash button + confirm modal + MCP `claude_accounts_telegram` (`action: "remove_bot"`) |
| 32 | `claudeAccounts.refreshUsage` | Refresh Usage | **Implemented** | Sidecar UI toolbar refresh icon & per-card `Refresh usage` + MCP `claude_accounts_refresh_usage` |
| 33 | `claudeAccounts.checkingUsage` | Checking Usage… | **Omitted (VS Code-only)** | No-op dummy command used solely for VS Code `menus["view/title"]` `when: claudeAccounts.usageLoading` spinner; Sidecar UI renders the spinner natively on the Refresh button from `state.usageLoading` |
| 34 | `claudeAccounts.showLog` | Show Log | **Implemented** | Sidecar UI footer `Log` button -> redacted Log viewer modal + MCP `claude_accounts_logs` |

### 2.2 Configuration Settings (All 9 Original Settings)

| Setting | Default | Disposition | Native Antigravity Equivalent / Justification |
|---|---|---|---|
| `claudeAccounts.autoSwitch` | `true` | **Implemented** | `config.json` (`autoSwitch`) + Sidecar Settings & toggle + MCP `claude_accounts_settings` |
| `claudeAccounts.switchAtPercent` | `0` | **Implemented** | `config.json` (`switchAtPercent`, 0–100) + Sidecar Settings + MCP |
| `claudeAccounts.switchOnAuthError` | `true` | **Implemented** | `config.json` (`switchOnAuthError`) + Sidecar Settings + MCP |
| `claudeAccounts.switchBackWhenReset` | `true` | **Implemented** | `config.json` (`switchBackWhenReset`) + Sidecar Settings + MCP |
| `claudeAccounts.afterSwitch` | `"notify"` (was `"restartExtensions"`) | **Partially Adapted / VS Code modes omitted** | VS Code extension-host/tab/window reloads (`restartExtensions`, `restartClaude`, `reloadWindow`, `claudeTabs.ts`) depend on VS Code `workbench.action.*` and webview tabs and are omitted. Antigravity supports `"notify"` (toast + restarts idle Telegram session) and `"none"`; legacy migrated values map to `"notify"`. |
| `claudeAccounts.switchLogins` | `true` | **Implemented** | `config.json` (`switchLogins`) + Sidecar Settings + move saved `.credentials.json` login into `/login` |
| `claudeAccounts.useInTerminals` | `true` | **Adapted / VS Code API omitted** | `vscode.EnvironmentVariableCollection` applies only to VS Code integrated terminals (`terminalEnv.ts` kept as pure-Node helper). Active account (`activeMode`, `activeAccountId`) is stored in `state.json`, and `useInTerminals` syncs `env.CLAUDE_CODE_OAUTH_TOKEN` in `~/.claude/settings.json` (cleared when `false` or on `/login`). |
| `claudeAccounts.fallbackCooldownMinutes` | `60` | **Implemented** | `config.json` (`fallbackCooldownMinutes`, min 1) + Sidecar Settings + MCP |
| `claudeAccounts.projectsDir` | `""` | **Implemented** | `config.json` (`projectsDir`) + Sidecar Settings + MCP |

### 2.3 UI Surfaces, Keybindings & Background Features

| Feature | Disposition | Native Antigravity Equivalent / Justification |
|---|---|---|
| Activity Bar Webview (`claudeAccounts.list`) | **Implemented** | Antigravity Sidecar Web UI (`sidecars/claude_accounts/`, `SIDECAR_UI_ENTRYPOINT_AUX_PANE`) reusing `media/view.js` + `media/view.css` |
| Status Bar Item (`claudeAccounts.status`) | **Adapted** | Antigravity has no plugin status-bar API; live status, usage %, reset countdown, Remote status, and warnings render in the Sidecar UI hero card and `claude_accounts_status` MCP tool |
| Global Keybindings (`ctrl+alt+[`, `ctrl+alt+]`) | **Adapted** | VS Code global keybindings are VS Code-only; handled inside Sidecar UI when focused (`Ctrl+Alt+[` / `Ctrl+Alt+]`) plus toolbar Previous/Next buttons and `claude_accounts_switch` MCP tool |
| Transcript Watcher & Auto-Switch | **Implemented** | Runs continuously in Sidecar daemon (`restart_policy: "always"`) monitoring all local Claude transcripts (`ownsCwd = () => true`) with 30s `tick()` |
| Usage Polling, `/usage`, Haiku Probe & `sameQuota` Merge | **Implemented** | Runs in `Controller` (`tick()`, `refreshUsage`, `checkSameQuota`) |
| Saved Login Moves for Remote Control | **Implemented** | Runs in `Controller` with cross-process `login-move.lock` against `dataDir/usage-logins/<id>` and `~/.claude` |
| Telegram Remote (`TelegramChannel`, `PromptRelay`, `Typing`, bot commands) | **Implemented** | Runs `claude --channels` in headless PTY (`conhost.exe --headless` / `script`) with ANSI-stripped log viewer, interactive stdin relay, `fs.watch`, and orphaned `bot.pid` recovery |
| Cross-process Switch Coordination | **Implemented** | `SwitchBroadcast` (`src/broadcast.ts`) + authenticated `127.0.0.1` IPC (`src/sidecar.ts`) |
| VS Code Extension Packaging (`.vscodeignore`, `vsce`, `publish.yml`, `claudeTabs.ts`) | **Removed** | Replaced by `plugin.json`, `mcp_config.json`, `sidecars/claude_accounts/sidecar.json`, `skills/claude-accounts/SKILL.md`, `rules/AGENTS.md`, `scripts/install-plugin.mjs` |
