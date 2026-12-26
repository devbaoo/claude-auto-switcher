import { ChildProcess, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { SwitchBroadcast } from './broadcast';
import { checkForPluginUpdate, DEFAULT_UPDATE_REPO, ReleaseFetcher, UPDATE_CHECK_INTERVAL_MS, UpdateInfo } from './updater';
import { BusySessions, readTail, turnState } from './busy';
import { bundledClaudeDir, findClaude, installedClaudeDir, setClaudeFallbackDir } from './claudePath';
import {
  Account,
  accountForEmail,
  accountForName,
  canSignIn,
  claudeConfigFile,
  earliestReset,
  formatTime,
  freeDefaultName,
  hasToken,
  health,
  isAvailable,
  isLimited,
  isPlausibleToken,
  limitLabel,
  loginBlock,
  loginCanMove,
  LoginInfo,
  nameTakenBy,
  normalizeToken,
  oldUsageLogins,
  overUntil,
  parseLoginInfo,
  parseResetTime,
  pickBeforeLimit,
  pickNext,
  redactTokens,
  sameQuota,
  SESSIONS_SCOPE,
  StoredLogin,
  tokenHint,
  TranscriptEvent,
} from './core';
import { LoginRun, SetupTokenRun, SignInCancelled, SignInFailed, system32 } from './signin';
import {
  AccountStore,
  ConfigStore,
  dataDir as defaultDataDir,
  KeyProtector,
  migrateFromVsCodeIfNeeded,
  PluginConfig,
  SecretStore,
  StateStore,
} from './store';
import { ClaudeSettingsError, readClaudeSettingsToken, writeClaudeSettingsModel, writeClaudeSettingsToken } from './terminalEnv';
import { afterCheck, nextCheckAt, UsageVia } from './throttle';
import { fetchLoginUsage, fetchUsage, loginStatus, logout, readStoredLogin, signInWithRefreshToken, UsageResult } from './usage';
import {
  ADD_FROM,
  buildViewPayload,
  COMMANDS,
  ContinuingView,
  SignInState,
  UsageEntry,
  usageSummary,
  Using,
  ViewMessage,
  ViewPayload,
  ViewState,
} from './view';
import { TranscriptWatcher } from './watcher';

const TICK_MS = 30_000;
const USAGE_TTL_MS = 10 * 60_000;
const USAGE_PARALLEL = 4;
const BEFORE_LIMIT_MAX_AGE_MS = 30 * 60_000;
const RECENT_EVENT_MS = 10 * 60_000;
const SIGN_IN_TIMEOUT_MS = 10 * 60_000;
const LOGIN_MOVE_LOCK_MS = 4 * 60_000;
const UI_LIVE_MS = 10_000;
const HAND_PICK_MIN_MS = 10 * 60_000;
const ONE_DAY_MS = 24 * 60 * 60_000;
const MAX_LOG_LINES = 500;
const PROMPT_TIMEOUT_MS = 5 * 60_000;
const MAX_CONTINUES_PER_SESSION = 3;
const CONTINUE_WINDOW_MS = 15 * 60_000;

export interface UiToastAction {
  label: string;
  command?: string;
  id?: string;
  promptId?: string;
  action?: string;
}

export interface UiToast {
  id: string;
  tone: 'info' | 'warn' | 'err';
  message: string;
  actions?: UiToastAction[];
}

export type UiEffect =
  | { id: string; type: 'startRename'; fresh?: boolean; suggested?: string }
  | { id: string; type: 'openExternal'; url: string }
  | { id: string; type: 'copyFallback'; title: string; text: string }
  | { id: string; type: 'openSettings' }
  | { id: string; type: 'openLogs' };

export interface UiPromptItem {
  label: string;
  description?: string;
  value?: string;
  id?: string;
}

export interface UiPromptButton {
  label: string;
  action?: string;
  value?: string;
}

export interface UiPrompt {
  id: string;
  kind: 'confirm' | 'input' | 'pick';
  title: string;
  message?: string;
  placeholder?: string;
  value?: string;
  password?: boolean;
  submitLabel?: string;
  cancelLabel?: string;
  buttons?: Array<string | UiPromptButton>;
  items?: Array<string | UiPromptItem>;
}

export interface UiPollState {
  changed: boolean;
  rev: number;
  state?: ViewPayload;
  config?: PluginConfig;
  pendingPrompt?: UiPrompt | null;
  toasts?: UiToast[];
  actions?: UiEffect[];
}

export interface SwitchResult {
  ok: boolean;
  switched: boolean;
  accountId?: string;
  label?: string;
  mode: Using;
  needsConfirm?: boolean;
  reason?: string;
  message: string;
}

export interface SetupTokenRunLike {
  readonly url: Promise<string>;
  readonly token: Promise<string>;
  cancel(): void;
}

export interface LoginRunLike {
  readonly url: Promise<string>;
  readonly done: Promise<void>;
  cancel(): void;
}

export interface ContinueSessionOptions {
  sessionId: string;
  file: string;
  cwd: string;
  prompt: string;
  claudePath: string;
  env: NodeJS.ProcessEnv;
}

export interface ContinueRunLike {
  readonly done: Promise<{ code: number | null; signal?: NodeJS.Signals | null }>;
  cancel(): void;
}

export type ClaudeEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ClaudePromptMode = 'auto' | 'build' | 'plan' | 'review' | 'raw';

const PONYTAIL_BUILD_PROMPT =
  'Ponytail senior-dev mode: solve the entire task with the smallest complete diff. Before editing, read only the touched code and grep callers, tests, fixtures, and exports it affects; check what could break. Reuse existing codebase helpers, stdlib, or installed deps—no unrequested features, abstractions, wrappers, or boilerplate. Fix bug root causes once in shared code. Never cut trust-boundary validation, data-loss error handling, or security. Leave a small test or assert check for non-trivial new logic. Reply concisely in the user language: files changed, verification result, and 1 line noting anything skipped or risky.';

const PONYTAIL_PLAN_PROMPT =
  'Ponytail planning mode: inspect only relevant files and callers first, then produce the smallest complete plan that solves the core requirement with zero over-engineering or speculative layers. List exact files to touch, root cause or approach, edge cases and risks (data loss, broken callers, security), and verification steps. Reuse existing codebase patterns and stdlib. Skip filler; reply concisely in the user language and end with 1 line on scope deliberately excluded.';

const ADVERSARIAL_REVIEW_PROMPT =
  'Adversarial senior code-review mode (read-only—do not edit files). Inspect the target diff/files AND connected callers, callees, and tests. Report real issues only: (1) Bugs & edge cases (boundaries, races, time zones, broken callers), (2) Security & data loss, (3) Scale/load bottlenecks, (4) Missing tests on risky logic, (5) Lean/YAGNI bloat. Every finding must cite file:line, a concrete failing scenario, the smallest fix, and impact if skipped—no vague style nits. Group into Must fix / Should fix / Nice to have, number across groups, and end with Verdict (Ship or Fix #...) plus Not checked. Reply concisely in the user language.';

export function resolvePromptMode(
  prompt: string,
  mode: ClaudePromptMode | undefined,
  concise: boolean,
): 'build' | 'plan' | 'review' | 'raw' {
  if (!concise || mode === 'raw') return 'raw';
  if (mode === 'build' || mode === 'plan' || mode === 'review') return mode;
  // When bridge includes recent history, detect intent strictly from the latest user request.
  const marker = '\nCurrent request:\n';
  const idx = prompt.lastIndexOf(marker);
  const target = idx >= 0 ? prompt.slice(idx + marker.length) : prompt;
  if (/\b(review|audit|code[\s-]?review|adversarial|check\s+(this\s+)?(pr|diff|commit|code))\b|đánh\s+giá\s+(code|pr|diff|commit)|soát\s+lỗi/i.test(target)) {
    return 'review';
  }
  if (/\b(plan|planning|architect|design\s+(doc|spec|system))\b|lên\s+plan|kế\s+hoạch|thiết\s+kế/i.test(target)) {
    return 'plan';
  }
  return 'build';
}

export interface RunClaudePromptOptions {
  prompt: string;
  model?: string;
  cwd?: string;
  sessionId?: string;
  permissionMode?: 'bypassPermissions' | 'acceptEdits' | 'plan' | 'dontAsk' | 'default' | 'auto';
  effort?: ClaudeEffortLevel;
  mode?: ClaudePromptMode;
  useMcp?: boolean;
  concise?: boolean;
  maxBudgetUsd?: number;
  timeoutSeconds?: number;
  onProgress?: (line: string) => void;
}

export interface RunClaudePromptResult {
  ok: boolean;
  result: string;
  sessionId?: string;
  accountId?: string;
  accountLabel: string;
  model?: string;
  attempts: number;
  switchedAccounts: string[];
  costUsd?: number;
  durationMs?: number;
  error?: string;
}

export interface ClaudeCliExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut?: boolean;
}

export type ClaudeCliRunner = (opts: {
  claudePath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  onProgress?: (line: string) => void;
}) => Promise<ClaudeCliExecResult>;

export interface ControllerOptions {
  dataDir?: string;
  claudeConfigDir?: string;
  homeDir?: string;
  keyProtector?: KeyProtector;
  version?: string;
  stderrLog?: boolean;
  now?: () => number;
  fetchUsage?: typeof fetchUsage;
  fetchLoginUsage?: typeof fetchLoginUsage;
  loginStatus?: typeof loginStatus;
  readStoredLogin?: typeof readStoredLogin;
  signInWithRefreshToken?: typeof signInWithRefreshToken;
  logout?: typeof logout;
  createSetupTokenRun?: (storageDir: string, timeoutMs: number) => SetupTokenRunLike;
  createLoginRun?: (storageDir: string, configDir: string, email: string | undefined, timeoutMs: number) => LoginRunLike;
  openExternal?: (url: string) => Promise<void> | void;
  launchSetupTokenTerminal?: (claudePath: string | undefined) => Promise<boolean>;
  spawnContinue?: (opts: ContinueSessionOptions) => ContinueRunLike;
  runClaudeCli?: ClaudeCliRunner;
  fetchLatestRelease?: ReleaseFetcher;
}

function redactAll(text: string): string {
  return redactTokens(text);
}

class InMemoryLog {
  private readonly lines: string[] = [];

  constructor(private readonly stderr = false) {}

  info(msg: string): void {
    this.push('INFO', msg);
  }

  warn(msg: string): void {
    this.push('WARN', msg);
  }

  error(msg: string): void {
    this.push('ERROR', msg);
  }

  getLines(limit?: number): string[] {
    if (limit !== undefined && limit > 0) return this.lines.slice(-limit);
    return [...this.lines];
  }

  private push(level: 'INFO' | 'WARN' | 'ERROR', msg: string): void {
    const ts = new Date().toISOString().slice(11, 19);
    const line = `[${ts}] [${level}] ${redactAll(msg)}`;
    this.lines.push(line);
    if (this.lines.length > MAX_LOG_LINES) this.lines.shift();
    if (this.stderr) process.stderr.write(line + '\n');
  }
}

interface PendingPromptEntry {
  prompt: UiPrompt;
  resolve: (value: string | undefined) => void;
  timer: NodeJS.Timeout;
}

class PromptQueue {
  private readonly queue: PendingPromptEntry[] = [];

  constructor(
    private readonly isUiLive: () => boolean,
    private readonly onChange: () => void,
  ) {}

  current(): UiPrompt | null {
    return this.queue[0]?.prompt ?? null;
  }

  ask(spec: Omit<UiPrompt, 'id'>, interactive: boolean): Promise<string | undefined> {
    if (!interactive || !this.isUiLive()) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const prompt: UiPrompt = { id: crypto.randomUUID(), ...spec };
      const timer = setTimeout(() => {
        const idx = this.queue.findIndex((e) => e.prompt.id === prompt.id);
        if (idx >= 0) {
          this.queue.splice(idx, 1);
          this.onChange();
          resolve(undefined);
        }
      }, PROMPT_TIMEOUT_MS);
      timer.unref?.();
      this.queue.push({ prompt, resolve, timer });
      if (this.queue.length === 1) this.onChange();
    });
  }

  resolve(id: string, action: string, value?: string): boolean {
    const idx = this.queue.findIndex((e) => e.prompt.id === id);
    if (idx < 0) return false;
    const [entry] = this.queue.splice(idx, 1);
    clearTimeout(entry.timer);
    this.onChange();
    if (action === 'cancel') {
      entry.resolve(undefined);
    } else if (entry.prompt.kind === 'input') {
      entry.resolve(value ?? '');
    } else if (entry.prompt.kind === 'pick') {
      entry.resolve(value);
    } else {
      entry.resolve(value ?? action);
    }
    return true;
  }

  dispose(): void {
    while (this.queue.length) {
      const entry = this.queue.shift()!;
      clearTimeout(entry.timer);
      entry.resolve(undefined);
    }
  }
}

export class Controller {
  readonly dataDir: string;
  readonly claudeConfigDir: string | undefined;
  readonly homeDir: string;
  readonly stateStore: StateStore;
  readonly configStore: ConfigStore;
  readonly secretStore: SecretStore;
  readonly accountStore: AccountStore;
  readonly log: InMemoryLog;

  private readonly version: string;
  private readonly nowFn: () => number;
  private readonly fetchUsageFn: typeof fetchUsage;
  private readonly fetchLoginUsageFn: typeof fetchLoginUsage;
  private readonly loginStatusFn: typeof loginStatus;
  private readonly readStoredLoginFn: typeof readStoredLogin;
  private readonly signInWithRefreshTokenFn: typeof signInWithRefreshToken;
  private readonly logoutFn: typeof logout;
  private readonly createSetupTokenRunFn: (storageDir: string, timeoutMs: number) => SetupTokenRunLike;
  private readonly createLoginRunFn: (storageDir: string, configDir: string, email: string | undefined, timeoutMs: number) => LoginRunLike;
  private readonly openExternalFn?: (url: string) => Promise<void> | void;
  private readonly launchTerminalFn?: (claudePath: string | undefined) => Promise<boolean>;
  private readonly spawnContinueFn?: (opts: ContinueSessionOptions) => ContinueRunLike;
  private readonly runClaudeCliFn?: ClaudeCliRunner;

  private daemon = true;
  private disposed = false;
  private rev = 1;
  private lastUiPollAt = 0;
  private workspaceUris: string[] = [];
  private tickTimer?: NodeJS.Timeout;
  private watcher?: TranscriptWatcher;
  private broadcast?: SwitchBroadcast;
  private switchQueue: Promise<unknown> = Promise.resolve();
  private mainTokenQueue: Promise<unknown> = Promise.resolve();
  private activeSignIn?: {
    kind: 'add' | 'usage_login';
    state: SignInState;
    accountId?: string;
    run: SetupTokenRunLike | LoginRunLike;
    cancel: () => void;
  };
  private activeContinue?: {
    view: ContinuingView;
    run: ContinueRunLike;
  };
  private readonly continueHistory = new Map<string, number[]>();
  private switching?: string;
  private usageLoading = false;
  private readonly usageChecking = new Set<string>();
  private loginInfo: LoginInfo | null = null;
  private loginPlan?: string;
  private readonly accountPlans = new Map<string, string>();
  private readonly toasts: UiToast[] = [];
  private readonly effects: UiEffect[] = [];
  private readonly prompts: PromptQueue;
  private readonly renameWaiters = new Map<string, () => void>();
  private settingsErrorWarned = false;
  private tickBusy = false;
  private migratedDetectedToken?: string;
  private updateInfo?: UpdateInfo;
  private dismissedUpdateVersion?: string;
  private updateInitTimer?: NodeJS.Timeout;
  private updateTimer?: NodeJS.Timeout;
  private readonly fetchLatestReleaseFn?: ReleaseFetcher;

  constructor(options: ControllerOptions = {}) {
    this.dataDir = options.dataDir ?? defaultDataDir();
    const rawCfgDir = options.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR;
    this.claudeConfigDir = rawCfgDir?.trim() || undefined;
    this.homeDir = options.homeDir ?? os.homedir();
    this.stateStore = new StateStore(path.join(this.dataDir, 'state.json'));
    this.configStore = new ConfigStore(path.join(this.dataDir, 'config.json'));
    this.secretStore = new SecretStore(path.join(this.dataDir, 'secrets.json'), options.keyProtector);
    this.accountStore = new AccountStore(this.stateStore, this.secretStore);
    this.log = new InMemoryLog(options.stderrLog ?? false);

    this.version = options.version ?? readPluginVersion();
    this.nowFn = options.now ?? (() => Date.now());
    this.fetchUsageFn = options.fetchUsage ?? fetchUsage;
    this.fetchLoginUsageFn = options.fetchLoginUsage ?? fetchLoginUsage;
    this.loginStatusFn = options.loginStatus ?? loginStatus;
    this.readStoredLoginFn = options.readStoredLogin ?? readStoredLogin;
    this.signInWithRefreshTokenFn = options.signInWithRefreshToken ?? signInWithRefreshToken;
    this.logoutFn = options.logout ?? logout;
    this.createSetupTokenRunFn = options.createSetupTokenRun ?? ((dir, ms) => new SetupTokenRun(dir, ms));
    this.createLoginRunFn = options.createLoginRun ?? ((dir, cfg, email, ms) => new LoginRun(dir, cfg, email, ms));
    this.openExternalFn = options.openExternal;
    this.launchTerminalFn = options.launchSetupTokenTerminal;
    this.spawnContinueFn = options.spawnContinue;
    this.runClaudeCliFn = options.runClaudeCli;
    this.fetchLatestReleaseFn = options.fetchLatestRelease;

    this.prompts = new PromptQueue(
      () => this.isUiLive(),
      () => this.bumpRev(),
    );
    this.accountStore.onDidChange(() => this.bumpRev());
  }

  async init(opts: { daemon?: boolean } = {}): Promise<void> {
    this.daemon = opts.daemon ?? true;
    await fs.promises.mkdir(this.dataDir, { recursive: true });
    const migrated = await migrateFromVsCodeIfNeeded({
      dataDir: this.dataDir,
      claudeConfigDir: this.claudeConfigDir,
      homeDir: this.homeDir,
      configStore: this.configStore,
    });
    this.migratedDetectedToken = migrated.detectedToken;

    this.stateStore.get();
    this.configStore.get();
    await this.secretStore.read();

    this.detectBundledClaude();
    await this.ensureInitialActiveMode(migrated.detectedToken);
    await this.syncClaudeSettings();
    await this.refreshLoginInfo();
    await this.refreshPlanCache();

    if (this.daemon) {
      this.startWatcher();
      this.broadcast = new SwitchBroadcast(
        this.dataDir,
        (limit) => void this.onOtherSwitch(limit),
        (m) => this.log.warn(m),
      );
      this.broadcast.start();
      this.tickTimer = setInterval(() => void this.tick(), TICK_MS);
      this.tickTimer.unref?.();
      if (this.configStore.get().checkForUpdates) {
        this.updateInitTimer = setTimeout(() => {
          if (!this.disposed && this.configStore.get().checkForUpdates) void this.checkForUpdates();
        }, 5_000);
        this.updateInitTimer.unref?.();
        this.updateTimer = setInterval(() => {
          if (!this.disposed && this.configStore.get().checkForUpdates) void this.checkForUpdates();
        }, UPDATE_CHECK_INTERVAL_MS);
        this.updateTimer.unref?.();
      }
    }
    this.bumpRev();
  }

  dispose(): void {
    this.disposed = true;
    clearInterval(this.tickTimer);
    this.tickTimer = undefined;
    clearTimeout(this.updateInitTimer);
    this.updateInitTimer = undefined;
    clearInterval(this.updateTimer);
    this.updateTimer = undefined;
    this.watcher?.dispose();
    this.watcher = undefined;
    this.broadcast?.dispose();
    this.broadcast = undefined;
    this.activeSignIn?.cancel();
    this.activeSignIn = undefined;
    this.stopContinue();
    this.prompts.dispose();
    for (const resolve of this.renameWaiters.values()) resolve();
    this.renameWaiters.clear();
    this.accountStore.dispose();
  }

  // ------------------------------------------------------------------ UI state & polling

  markUiPolled(): void {
    this.lastUiPollAt = this.nowFn();
  }

  isUiLive(): boolean {
    return this.nowFn() - this.lastUiPollAt < UI_LIVE_MS;
  }

  getRev(): number {
    return this.rev;
  }

  private bumpRev(): void {
    this.rev++;
  }

  private pushToast(tone: UiToast['tone'], message: string, actions?: UiToastAction[]): void {
    this.toasts.push({ id: crypto.randomUUID(), tone, message: redactAll(message), ...(actions?.length ? { actions } : {}) });
    if (this.toasts.length > 20) this.toasts.shift();
    this.bumpRev();
  }

  private pushEffect(effect: UiEffect): void {
    this.effects.push(effect);
    if (this.effects.length > 30) this.effects.shift();
    this.bumpRev();
  }

  resolvePrompt(id: string, action: string, value?: string): boolean {
    return this.prompts.resolve(id, action, value);
  }

  getViewPayload(): ViewPayload {
    const state = this.stateStore.get();
    const cfg = this.configStore.get();
    const now = this.nowFn();
    const cur = this.currentAccount();
    const linked = state.accounts.find((a) => a.login);
    const plans: Record<string, string | undefined> = {};
    for (const a of state.accounts) {
      const p = this.accountPlans.get(a.id);
      if (p) plans[a.id] = p;
    }
    const viewState: ViewState = {
      accounts: state.accounts.map((a) => ({ ...a })),
      currentId: cur?.id,
      now,
      autoSwitch: cfg.autoSwitch,
      afterSwitch: cfg.afterSwitch,
      defaultModel: cfg.defaultModel,
      defaultEffort: cfg.defaultEffort,
      signIn: this.activeSignIn?.state,
      usage: { ...state.usage },
      usageLoading: this.usageLoading,
      usageChecking: [...this.usageChecking],
      using: this.usingMode(),
      loginBlock: loginBlock(state.loginLimit, linked, now),
      loginEmail: this.loginInfo?.email,
      loginDisplayName: this.loginInfo?.name ?? this.loginInfo?.fullName,
      loginSignedOut: !this.loginInfo,
      version: this.version,
      switching: this.switching,
      plans,
      loginPlan: this.loginPlan,
      continuing: this.activeContinue?.view,
      update:
        this.updateInfo && this.updateInfo.updateAvailable && this.updateInfo.latestVersion !== this.dismissedUpdateVersion
          ? this.updateInfo
          : undefined,
    };
    return buildViewPayload(viewState);
  }

  getPollState(sinceRev: number): UiPollState {
    this.markUiPolled();
    const changed = sinceRev !== this.rev;
    const toasts = this.toasts.splice(0, this.toasts.length);
    const actions = this.effects.splice(0, this.effects.length);
    return {
      changed,
      rev: this.rev,
      ...(changed ? { state: this.getViewPayload(), config: this.configStore.get() } : {}),
      pendingPrompt: this.prompts.current(),
      ...(toasts.length ? { toasts } : {}),
      ...(actions.length ? { actions } : {}),
    };
  }

  async getStatusSnapshot() {
    const state = this.stateStore.get();
    const cfg = this.configStore.get();
    const now = this.nowFn();
    const payload = this.getViewPayload();
    return {
      activeMode: state.activeMode ?? payload.using,
      activeAccountId: payload.accounts.find((a) => a.current)?.id ?? null,
      using: payload.using,
      accounts: payload.accounts.map((c) => ({
        id: c.id,
        label: c.label,
        tokenHint: c.tokenHint,
        enabled: c.enabled,
        current: c.current,
        health: c.health,
        limitedUntil: c.limitedUntil,
        limitLabel: c.limitLabel,
        login: c.login,
        usageLogin: c.usageLogin,
        usageEmail: c.usageEmail,
        usageLoginRemote: c.usageLoginRemote,
        plan: c.plan,
        usageSummary: usageSummary(state.usage[c.id], now) || undefined,
        usage: c.usage,
      })),
      login: {
        signedOut: payload.loginSignedOut,
        email: payload.loginEmail,
        name: payload.loginName,
        plan: payload.loginPlan,
        limit: payload.loginLimit,
      },
      continuing: payload.continuing,
      update: this.updateInfo?.updateAvailable ? this.updateInfo : null,
      config: cfg,
    };
  }

  async checkForUpdates(opts: { notifyIfCurrent?: boolean } = {}): Promise<UpdateInfo | null> {
    const info = await checkForPluginUpdate({
      currentVersion: this.version,
      repo: DEFAULT_UPDATE_REPO,
      now: this.nowFn,
      fetcher: this.fetchLatestReleaseFn,
    });
    if (!info) {
      if (opts.notifyIfCurrent) {
        this.pushToast('warn', 'Could not check for updates right now (offline or GitHub API limit).');
      }
      return null;
    }
    const prevLatest = this.updateInfo?.latestVersion;
    this.updateInfo = info;
    if (info.updateAvailable) {
      if (opts.notifyIfCurrent) this.dismissedUpdateVersion = undefined;
      if (prevLatest !== info.latestVersion || opts.notifyIfCurrent) {
        this.log.info(`Plugin update available: v${info.latestVersion} (current v${info.currentVersion}).`);
      }
      this.bumpRev();
    } else if (opts.notifyIfCurrent) {
      this.pushToast('info', `TailSwap is up to date (v${info.currentVersion}).`);
    }
    return info;
  }

  dismissUpdate(): void {
    if (this.updateInfo?.latestVersion) {
      this.dismissedUpdateVersion = this.updateInfo.latestVersion;
      this.bumpRev();
    }
  }

  getLogs(limit?: number): { lines: string[] } {
    return { lines: this.log.getLines(limit) };
  }

  // ------------------------------------------------------------------ config & active token sync

  async updateConfig(partial: Partial<PluginConfig>): Promise<PluginConfig> {
    const prev = this.configStore.get();
    const next = await this.configStore.update(partial);
    if (prev.useInTerminals !== next.useInTerminals) {
      await this.syncClaudeSettings();
    }
    if (prev.defaultModel !== next.defaultModel) {
      try {
        await writeClaudeSettingsModel(next.defaultModel, this.claudeConfigDir, this.homeDir);
      } catch (err) {
        if (err instanceof ClaudeSettingsError) this.warnSettingsError(err);
        else throw err;
      }
    }
    if (prev.projectsDir !== next.projectsDir && this.daemon) {
      this.startWatcher();
    }
    this.bumpRev();
    if (next.autoSwitch && (next.switchBackWhenReset || next.switchAtPercent > 0)) {
      await this.evaluateAutoSwitch();
    }
    return next;
  }

  async withMainTokenTemporarilyCleared<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mainTokenQueue.then(async () => {
      try {
        await writeClaudeSettingsToken(undefined, this.claudeConfigDir, this.homeDir);
      } catch (err) {
        if (!(err instanceof ClaudeSettingsError)) throw err;
        this.warnSettingsError(err);
      }
      try {
        return await fn();
      } finally {
        await this.syncClaudeSettings();
      }
    });
    this.mainTokenQueue = run.catch(() => undefined);
    return run;
  }

  private async syncClaudeSettings(): Promise<void> {
    const cfg = this.configStore.get();
    const state = this.stateStore.get();
    try {
      if (!cfg.useInTerminals) {
        await writeClaudeSettingsToken(undefined, this.claudeConfigDir, this.homeDir);
        return;
      }
      if (state.activeMode === 'account' && state.activeAccountId) {
        const account = state.accounts.find((a) => a.id === state.activeAccountId);
        const token = account && hasToken(account) ? await this.secretStore.getToken(account.id) : undefined;
        await writeClaudeSettingsToken(token, this.claudeConfigDir, this.homeDir);
        return;
      }
      if (state.activeMode === 'login') {
        await writeClaudeSettingsToken(undefined, this.claudeConfigDir, this.homeDir);
      }
    } catch (err) {
      if (err instanceof ClaudeSettingsError) {
        this.warnSettingsError(err);
        return;
      }
      throw err;
    }
  }

  private warnSettingsError(err: ClaudeSettingsError): void {
    this.log.warn(err.message);
    if (!this.settingsErrorWarned) {
      this.settingsErrorWarned = true;
      this.pushToast('warn', err.message);
    }
  }

  private async activeAccountTokenForChild(): Promise<string | undefined> {
    const state = this.stateStore.get();
    if (state.activeMode !== 'account' || !state.activeAccountId) return undefined;
    const acc = state.accounts.find((a) => a.id === state.activeAccountId);
    if (!acc || !hasToken(acc)) return undefined;
    return this.secretStore.getToken(acc.id);
  }

  private async ensureInitialActiveMode(migratedToken?: string): Promise<void> {
    const state = this.stateStore.get();
    if (state.activeMode) return;
    let settingsToken: string | undefined;
    try {
      settingsToken = readClaudeSettingsToken(this.claudeConfigDir, this.homeDir);
    } catch (err) {
      if (err instanceof ClaudeSettingsError) this.warnSettingsError(err);
    }
    const envToken = settingsToken ?? (process.env.CLAUDE_CODE_OAUTH_TOKEN || undefined) ?? migratedToken;
    const matched = envToken ? await this.accountStore.findByToken(envToken) : undefined;
    await this.stateStore.mutate((s) => {
      if (s.activeMode) return;
      if (matched) {
        s.activeMode = 'account';
        s.activeAccountId = matched.id;
      } else if (envToken) {
        s.activeMode = 'other';
      } else {
        s.activeMode = 'login';
      }
    });
  }

  private currentAccount(): Account | undefined {
    const s = this.stateStore.get();
    if (s.activeMode !== 'account' || !s.activeAccountId) return undefined;
    return s.accounts.find((a) => a.id === s.activeAccountId);
  }

  private currentId(): string | undefined {
    return this.currentAccount()?.id;
  }

  private usingMode(): Using {
    const s = this.stateStore.get();
    if (s.activeMode === 'account' && s.activeAccountId && s.accounts.some((a) => a.id === s.activeAccountId)) return 'account';
    if (s.activeMode === 'login') return 'login';
    return 'other';
  }

  // ------------------------------------------------------------------ paths & Claude discovery

  private claudeEnv(): NodeJS.ProcessEnv {
    return this.claudeConfigDir ? { ...process.env, CLAUDE_CONFIG_DIR: this.claudeConfigDir } : process.env;
  }

  projectsDir(): string {
    const custom = this.configStore.get().projectsDir.trim();
    return custom || path.join(this.claudeConfigDir || path.join(this.homeDir, '.claude'), 'projects');
  }

  private loginDir(accountId: string): string {
    return path.join(this.dataDir, 'usage-logins', accountId);
  }

  private detectBundledClaude(): void {
    const extRoot = path.join(this.homeDir, '.vscode', 'extensions');
    let dir: string | undefined;
    try {
      const entries = fs
        .readdirSync(extRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^anthropic\.claude-code-/i.test(e.name))
        .map((e) => e.name)
        .sort()
        .reverse();
      for (const name of entries) {
        const found = bundledClaudeDir(path.join(extRoot, name));
        if (found) {
          dir = found;
          break;
        }
      }
    } catch {
      /* no ~/.vscode/extensions */
    }
    dir ??= installedClaudeDir(this.homeDir);
    if (dir) setClaudeFallbackDir(dir);
  }

  // ------------------------------------------------------------------ switching & login moves

  private enqueueSwitch<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.switchQueue.then(fn);
    this.switchQueue = run.catch(() => undefined);
    return run;
  }

  async switchTo(
    id: string,
    opts: {
      reason?: 'manual' | 'limit' | 'auth' | 'reset' | 'threshold';
      force?: boolean;
      interactive?: boolean;
      continueFile?: string;
      skipAutoContinue?: boolean;
    } = {},
  ): Promise<SwitchResult> {
    return this.enqueueSwitch(async () => {
      const reason = opts.reason ?? 'manual';
      const interactive = opts.interactive ?? false;
      const now = this.nowFn();
      const target = this.accountStore.get(id);
      if (!target) {
        throw new Error(`Account ${id} not found.`);
      }
      if (!canSignIn(target)) {
        throw new Error(`Account "${target.label}" has no token or saved login; sign in again first.`);
      }

      const h = health(target, now);
      if (reason === 'manual' && h !== 'ready' && !opts.force) {
        const detail =
          h === 'rejected'
            ? `Token of "${target.label}" was rejected${target.authError ? `: ${target.authError}` : ''}.`
            : h === 'disabled'
              ? `"${target.label}" is disabled.`
              : `"${target.label}" is out of usage until ${formatTime(target.limitedUntil!, now)}.`;
        if (!interactive || !this.isUiLive()) {
          return {
            ok: false,
            switched: false,
            accountId: target.id,
            label: target.label,
            mode: this.usingMode(),
            needsConfirm: true,
            reason: h,
            message: `${detail} Pass force: true to switch anyway.`,
          };
        }
        const ok = await this.prompts.ask(
          {
            kind: 'confirm',
            title: `Use "${target.label}" anyway?`,
            message: detail,
            buttons: ['Use Anyway'],
          },
          true,
        );
        if (!ok) {
          return {
            ok: false,
            switched: false,
            accountId: target.id,
            label: target.label,
            mode: this.usingMode(),
            message: 'Switch cancelled.',
          };
        }
      }

      const cfg = this.configStore.get();
      const prevId = this.currentId();
      this.switching = target.id;
      this.bumpRev();

      try {
        await this.watcher?.pinBeforeSwitch(prevId);

        if (cfg.switchLogins && loginCanMove(target) && !target.login) {
          await this.moveLoginTo(target);
        }

        await this.stateStore.mutate((s) => {
          s.activeMode = 'account';
          s.activeAccountId = target.id;
          s.lastSwitchAt = now;
          if (reason === 'manual') {
            s.handPick = {
              id: target.id,
              until: Math.max(now + HAND_PICK_MIN_MS, target.limitedUntil ?? 0),
            };
          } else {
            delete s.handPick;
          }
        });

        await this.syncClaudeSettings();
        await this.refreshLoginInfo();
        await this.broadcast?.announce(reason === 'limit');

        this.log.info(`Switched to "${target.label}" (${reason}).`);
        const summary = usageSummary(this.stateStore.get().usage[target.id], now);
        const msg = `Switched to "${target.label}"${summary ? ` (${summary})` : ''}.`;
        let continued = false;
        if (!opts.skipAutoContinue && cfg.afterSwitch === 'continue' && this.daemon && (reason === 'limit' || reason === 'auth')) {
          const file = opts.continueFile ?? (await this.findMostRecentStoppedTranscript(now));
          if (file) {
            continued = await this.startAutoContinue(file, target.id, target.label);
          }
        }
        if (cfg.afterSwitch !== 'none') {
          this.pushToast('info', continued ? `Switched to "${target.label}" — continuing paused session…` : msg);
        }
        return {
          ok: true,
          switched: true,
          accountId: target.id,
          label: target.label,
          mode: 'account' as const,
          message: continued ? `${msg} Continuing paused session.` : msg,
        };
      } finally {
        this.switching = undefined;
        this.bumpRev();
      }
    });
  }

  async useClaudeLogin(opts: { force?: boolean; interactive?: boolean } = {}): Promise<SwitchResult> {
    return this.enqueueSwitch(async () => {
      const interactive = opts.interactive ?? false;
      const now = this.nowFn();
      const state = this.stateStore.get();
      const linked = state.accounts.find((a) => a.login);
      const block = loginBlock(state.loginLimit, linked, now);
      if (block && !opts.force) {
        const msg = `Claude Code /login is at its ${limitLabel(block.type)} until ${formatTime(block.until, now)}.`;
        if (!interactive || !this.isUiLive()) {
          return {
            ok: false,
            switched: false,
            mode: this.usingMode(),
            needsConfirm: true,
            reason: 'limited',
            message: `${msg} Pass force: true to switch anyway.`,
          };
        }
        const ok = await this.prompts.ask({ kind: 'confirm', title: 'Use Claude Code login anyway?', message: msg, buttons: ['Use Anyway'] }, true);
        if (!ok) return { ok: false, switched: false, mode: this.usingMode(), message: 'Switch cancelled.' };
      }

      const prevId = this.currentId();
      this.switching = '/login';
      this.bumpRev();
      try {
        await this.watcher?.pinBeforeSwitch(prevId);
        await this.stateStore.mutate((s) => {
          s.activeMode = 'login';
          delete s.activeAccountId;
          s.lastSwitchAt = now;
          delete s.handPick;
        });
        await this.syncClaudeSettings();
        await this.broadcast?.announce(false);
        const cfg = this.configStore.get();
        this.log.info('Switched to Claude Code /login.');
        if (cfg.afterSwitch !== 'none') {
          this.pushToast('info', 'Switched to Claude Code /login.');
        }
        return {
          ok: true,
          switched: true,
          mode: 'login' as const,
          message: 'Switched to Claude Code /login.',
        };
      } finally {
        this.switching = undefined;
        this.bumpRev();
      }
    });
  }

  async switchNext(step: 1 | -1 = 1): Promise<SwitchResult> {
    const accounts = this.accountStore.list();
    const curId = this.currentId();
    const next = pickNext(accounts, curId, this.nowFn(), step);
    if (!next) {
      const msg = accounts.length <= 1 ? 'No other account to switch to.' : 'No available account to switch to.';
      this.pushToast('warn', msg);
      return { ok: false, switched: false, mode: this.usingMode(), message: msg };
    }
    return this.switchTo(next.id, { reason: 'manual', force: true });
  }

  async markLimitedAndSwitch(): Promise<SwitchResult> {
    const cur = this.currentAccount();
    const now = this.nowFn();
    const cfg = this.configStore.get();
    if (!cur) {
      if (this.usingMode() === 'login') {
        const until = now + cfg.fallbackCooldownMinutes * 60_000;
        await this.stateStore.mutate((s) => {
          s.loginLimit = { until, type: 'five_hour' };
          const linked = s.accounts.find((a) => a.login);
          if (linked) {
            linked.limitedUntil = until;
            linked.limitType = 'five_hour';
          }
        });
        const next = pickNext(this.accountStore.list(), undefined, now);
        if (!next) {
          const msg = 'No available account to switch to.';
          this.pushToast('warn', msg);
          return { ok: false, switched: false, mode: this.usingMode(), message: msg };
        }
        return this.switchTo(next.id, { reason: 'limit', force: true });
      }
      return { ok: false, switched: false, mode: this.usingMode(), message: 'No active account to mark as limited.' };
    }

    const until = now + cfg.fallbackCooldownMinutes * 60_000;
    await this.accountStore.update(cur.id, (a) => {
      a.limitedUntil = until;
      a.limitType = a.limitType ?? 'five_hour';
    });
    if (cur.login) {
      await this.stateStore.mutate((s) => {
        s.loginLimit = { until, type: cur.limitType ?? 'five_hour' };
      });
    }
    const next = pickNext(this.accountStore.list(), cur.id, now);
    if (!next) {
      const msg = `Marked "${cur.label}" out of usage, but no other account is available.`;
      this.pushToast('warn', msg);
      return { ok: false, switched: false, accountId: cur.id, label: cur.label, mode: this.usingMode(), message: msg };
    }
    return this.switchTo(next.id, { reason: 'limit', force: true });
  }

  private async moveLoginTo(target: Account): Promise<void> {
    const targetLoginDir = this.loginDir(target.id);
    const saved = await this.readStoredLoginFn(targetLoginDir);
    if (!saved) {
      this.log.warn(`No saved login found in ${targetLoginDir} for "${target.label}".`);
      return;
    }

    await this.withLoginMoveLock(async () => {
      const mainConfigDir = this.claudeConfigDir;
      const currentMain = await this.readStoredLoginFn(mainConfigDir);
      const currentOwner = this.loginOwner(currentMain?.accountUuid);
      if (currentMain && currentOwner && currentOwner.id !== target.id && currentOwner.usageLogin) {
        try {
          await this.signInWithRefreshTokenFn(this.loginDir(currentOwner.id), currentMain, this.dataDir);
          this.log.info(`Saved current /login back to "${currentOwner.label}".`);
        } catch (err) {
          this.log.warn(`Could not save current /login back to "${currentOwner.label}": ${(err as Error).message}`);
        }
      }

      await this.withMainTokenTemporarilyCleared(async () => {
        await this.signInWithRefreshTokenFn(mainConfigDir, saved, this.dataDir);
      });
      await this.accountStore.setLoginAccount(target.id);
      if (saved.subscriptionType) this.accountPlans.set(target.id, saved.subscriptionType);
      this.log.info(`Moved saved login of "${target.label}" into Claude Code /login.`);
    });
  }

  private loginOwner(uuid: string | undefined): Account | undefined {
    const accounts = this.accountStore.list();
    if (uuid) {
      const byUuid = accounts.find((a) => a.usageLogin?.uuid === uuid);
      if (byUuid) return byUuid;
    }
    const linked = accounts.find((a) => a.login);
    if (linked) return linked;
    if (this.loginInfo?.email) return accountForEmail(accounts, this.loginInfo.email);
    return undefined;
  }

  private async withLoginMoveLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockFile = path.join(this.dataDir, 'login-move.lock');
    const owner = `${process.pid}:${crypto.randomUUID()}`;
    await fs.promises.mkdir(this.dataDir, { recursive: true });
    const deadline = Date.now() + 30_000;
    while (true) {
      try {
        await fs.promises.writeFile(lockFile, owner, { flag: 'wx', mode: 0o600 });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        try {
          const st = await fs.promises.stat(lockFile);
          if (Date.now() - st.mtimeMs >= LOGIN_MOVE_LOCK_MS) {
            await fs.promises.rm(lockFile, { force: true }).catch(() => undefined);
            continue;
          }
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') continue;
        }
        if (Date.now() >= deadline) throw new Error('Timed out waiting for login-move.lock');
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    try {
      return await fn();
    } finally {
      const cur = await fs.promises.readFile(lockFile, 'utf8').catch(() => undefined);
      if (cur === owner) await fs.promises.rm(lockFile, { force: true }).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------------ transcript events & tick

  private startWatcher(): void {
    this.watcher?.dispose();
    const dir = this.projectsDir();
    this.watcher = new TranscriptWatcher({
      dir,
      onEvent: (ev, file) => void this.onTranscriptEvent(ev, file),
      log: (msg) => this.log.info(msg),
      currentAccount: () => this.currentId(),
    });
    this.watcher.start();
  }

  async onTranscriptEvent(ev: TranscriptEvent, file: string): Promise<void> {
    const now = this.nowFn();
    if (now - ev.timestamp > RECENT_EVENT_MS) return;

    const owner = this.watcher?.ownerOf(file) ?? { id: this.currentId(), pinned: false };
    const state = this.stateStore.get();
    const cfg = this.configStore.get();

    if (!owner.pinned && state.lastSwitchAt && ev.timestamp < state.lastSwitchAt) return;

    if (owner.id === undefined) {
      if (state.activeMode !== 'login' || ev.kind !== 'rate_limit') return;
      const until = ev.resetsAt ?? now + cfg.fallbackCooldownMinutes * 60_000;
      const linked = state.accounts.find((a) => a.login);
      await this.stateStore.mutate((s) => {
        s.loginLimit = { until, type: ev.limitType };
        if (linked) {
          const acc = s.accounts.find((a) => a.id === linked.id);
          if (acc) {
            acc.limitedUntil = until;
            acc.limitType = ev.limitType;
          }
        }
      });
      this.log.warn(`Claude Code /login hit ${limitLabel(ev.limitType, ev.text)} until ${formatTime(until, now)}.`);
      if (cfg.autoSwitch) {
        const next = pickNext(this.accountStore.list(), undefined, now);
        if (next) await this.switchTo(next.id, { reason: 'limit', force: true, continueFile: file });
        else this.notifyNoAvailable(now);
      }
      return;
    }

    const account = this.accountStore.get(owner.id);
    if (!account) return;
    const isCurrent = state.activeMode === 'account' && state.activeAccountId === account.id;

    if (ev.kind === 'rate_limit') {
      const until = ev.resetsAt ?? now + cfg.fallbackCooldownMinutes * 60_000;
      await this.accountStore.update(account.id, (a) => {
        a.limitedUntil = until;
        a.limitType = ev.limitType;
      });
      if (account.login) {
        await this.stateStore.mutate((s) => {
          s.loginLimit = { until, type: ev.limitType };
        });
      }
      this.log.warn(`Account "${account.label}" hit ${limitLabel(ev.limitType, ev.text)} until ${formatTime(until, now)}.`);
      if (cfg.autoSwitch && isCurrent) {
        const next = pickNext(this.accountStore.list(), account.id, now);
        if (next) await this.switchTo(next.id, { reason: 'limit', force: true, continueFile: file });
        else this.notifyNoAvailable(now);
      }
      return;
    }

    if (ev.kind === 'auth') {
      const errText = redactAll(ev.text).slice(0, 200);
      await this.accountStore.update(account.id, (a) => {
        a.authFailedAt = ev.timestamp;
        a.authError = errText;
      });
      this.log.error(`Account "${account.label}" token rejected: ${errText}`);
      if (cfg.autoSwitch && cfg.switchOnAuthError && isCurrent) {
        const next = pickNext(this.accountStore.list(), account.id, now);
        if (next) await this.switchTo(next.id, { reason: 'auth', force: true, continueFile: file });
        else this.notifyNoAvailable(now);
      }
    }
  }

  private notifyNoAvailable(now: number): void {
    const earliest = earliestReset(this.accountStore.list(), now);
    const hint = earliest ? ` Next reset: "${earliest.label}" at ${formatTime(earliest.limitedUntil!, now)}.` : '';
    this.pushToast('warn', `No available Claude accounts left.${hint}`);
  }

  async tick(): Promise<void> {
    if (this.disposed || this.tickBusy) return;
    this.tickBusy = true;
    try {
      const now = this.nowFn();
      await this.clearExpiredLimits(now);
      await this.refreshLoginInfo();
      await this.evaluateAutoSwitch();
      if (this.daemon && !this.usageLoading && !this.disposed) {
        void this.refreshStaleUsage().catch(() => undefined);
      }
    } finally {
      this.tickBusy = false;
    }
  }

  private async clearExpiredLimits(now: number): Promise<void> {
    const s = this.stateStore.get();
    const needsClear =
      (s.loginLimit && s.loginLimit.until <= now) ||
      (s.handPick && s.handPick.until <= now) ||
      s.accounts.some((a) => a.limitedUntil !== undefined && a.limitedUntil <= now);
    if (!needsClear) return;
    await this.stateStore.mutate((st) => {
      if (st.loginLimit && st.loginLimit.until <= now) delete st.loginLimit;
      if (st.handPick && st.handPick.until <= now) delete st.handPick;
      for (const a of st.accounts) {
        if (a.limitedUntil !== undefined && a.limitedUntil <= now) {
          delete a.limitedUntil;
          delete a.limitType;
        }
      }
    });
  }

  private async evaluateAutoSwitch(): Promise<void> {
    const cfg = this.configStore.get();
    if (!cfg.autoSwitch) return;
    const state = this.stateStore.get();
    const now = this.nowFn();
    const cur = this.currentAccount();

    const curUnavailable =
      cur && (!cur.enabled || isLimited(cur, now) || !canSignIn(cur) || (cfg.switchOnAuthError && cur.authFailedAt !== undefined));
    if (curUnavailable) {
      const next = pickNext(state.accounts, cur.id, now);
      if (next) {
        await this.switchTo(next.id, { reason: isLimited(cur, now) ? 'limit' : 'auth', force: true });
        return;
      }
    }

    if (cfg.switchBackWhenReset && cur && (!state.handPick || state.handPick.until <= now)) {
      const curIndex = state.accounts.findIndex((a) => a.id === cur.id);
      const earlier = state.accounts
        .slice(0, Math.max(0, curIndex))
        .find((a) => isAvailable(a, now) && (cfg.switchAtPercent <= 0 || overUntil(state.usage[a.id]?.windows, cfg.switchAtPercent, now) === undefined));
      if (earlier) {
        await this.switchTo(earlier.id, { reason: 'reset', force: true });
        return;
      }
    }

    if (cfg.switchAtPercent > 0 && cur) {
      const next = pickBeforeLimit(state.accounts, cur.id, state.usage, cfg.switchAtPercent, now, BEFORE_LIMIT_MAX_AGE_MS);
      if (next) {
        await this.switchTo(next.id, { reason: 'threshold', force: true });
      }
    }
  }

  private async onOtherSwitch(_limit: boolean): Promise<void> {
    this.stateStore.reloadIfChanged();
    this.configStore.reloadIfChanged();
    await this.syncClaudeSettings();
    this.bumpRev();
  }

  // ------------------------------------------------------------------ usage polling & merge

  async refreshUsage(accountId?: string): Promise<void> {
    const accounts = accountId ? [this.accountStore.get(accountId)].filter((a): a is Account => !!a) : this.accountStore.list();
    if (!accounts.length) return;
    this.usageLoading = true;
    this.bumpRev();
    try {
      await this.checkAccountsUsage(accounts, true);
      if (!accountId && !this.disposed) {
        await this.checkSameQuota();
      }
    } finally {
      this.usageLoading = false;
      this.bumpRev();
    }
  }

  private async refreshStaleUsage(): Promise<void> {
    const now = this.nowFn();
    const state = this.stateStore.get();
    const stale = state.accounts.filter((a) => {
      if (!a.enabled || this.usageChecking.has(a.id)) return false;
      const entry = state.usage[a.id];
      const via: UsageVia = a.usageLogin || a.login ? 'login' : 'token';
      if (nextCheckAt(entry, via) > now) return false;
      if (entry?.fetchedAt !== undefined && now - entry.fetchedAt < USAGE_TTL_MS) return false;
      return true;
    });
    if (!stale.length) return;
    await this.checkAccountsUsage(stale, false);
  }

  private async checkAccountsUsage(accounts: Account[], force: boolean): Promise<void> {
    const queue = accounts.filter((a) => canSignIn(a));
    if (!queue.length) return;
    const workers = Array.from({ length: Math.min(USAGE_PARALLEL, queue.length) }, async () => {
      while (queue.length && !this.disposed) {
        const a = queue.shift()!;
        await this.checkOneUsage(a, force);
      }
    });
    await Promise.all(workers);
  }

  private async checkOneUsage(account: Account, force: boolean): Promise<void> {
    const now = this.nowFn();
    const prev = this.stateStore.get().usage[account.id];
    const via: UsageVia = account.usageLogin || account.login ? 'login' : 'token';
    if (!force && nextCheckAt(prev, via) > now) return;
    if (this.usageChecking.has(account.id)) return;

    this.usageChecking.add(account.id);
    this.bumpRev();
    try {
      let res: UsageResult;
      if (account.usageLogin) {
        res = await this.fetchLoginUsageFn(this.loginDir(account.id), this.dataDir);
      } else if (account.login) {
        res = await this.withMainTokenTemporarilyCleared(() => this.fetchLoginUsageFn(this.claudeConfigDir, this.dataDir));
      } else {
        const token = await this.secretStore.getToken(account.id);
        if (!token) return;
        res = await this.fetchUsageFn(token, this.dataDir);
      }

      const checkedAt = this.nowFn();
      const record = afterCheck(prev, via, checkedAt, res.ok, res.ok ? undefined : res.retryAt);
      await this.stateStore.mutate((s) => {
        const curEntry: UsageEntry = s.usage[account.id] ?? {};
        if (res.ok) {
          s.usage[account.id] = {
            ...record,
            windows: res.windows,
            fetchedAt: checkedAt,
          };
          const acc = s.accounts.find((x) => x.id === account.id);
          if (acc) {
            const full = res.windows.find((w) => w.percent >= 100 && w.resetsAt && w.resetsAt > checkedAt);
            if (full) {
              acc.limitedUntil = full.resetsAt;
              acc.limitType = full.key;
            } else if (acc.limitedUntil && acc.limitedUntil > checkedAt && res.windows.every((w) => w.percent < 100)) {
              delete acc.limitedUntil;
              delete acc.limitType;
            }
          }
        } else {
          s.usage[account.id] = {
            ...curEntry,
            ...record,
            error: redactAll(res.error),
          };
        }
      });
    } finally {
      this.usageChecking.delete(account.id);
      this.bumpRev();
    }
  }

  private async checkSameQuota(): Promise<void> {
    if (!this.isUiLive()) return;
    const state = this.stateStore.get();
    const now = this.nowFn();
    const skipped = new Set(state.notSameAccount ?? []);
    for (let i = 0; i < state.accounts.length; i++) {
      for (let j = i + 1; j < state.accounts.length; j++) {
        const a = state.accounts[i];
        const b = state.accounts[j];
        const pairKey = [a.id, b.id].sort().join(':');
        if (skipped.has(pairKey)) continue;
        if (!sameQuota(state.usage[a.id], state.usage[b.id], now)) continue;
        const ok = await this.prompts.ask(
          {
            kind: 'confirm',
            title: 'Merge duplicate accounts?',
            message: `"${a.label}" and "${b.label}" show the exact same usage and reset times. Keep "${a.label}" and remove "${b.label}"?`,
            buttons: ['Merge'],
          },
          true,
        );
        if (ok === 'Merge') {
          await this.mergeAccounts(a.id, b.id);
          return;
        }
        await this.stateStore.mutate((s) => {
          s.notSameAccount = [...new Set([...(s.notSameAccount ?? []), pairKey])];
        });
      }
    }
  }

  private async mergeAccounts(keepId: string, dropId: string): Promise<void> {
    const drop = this.accountStore.get(dropId);
    const keep = this.accountStore.get(keepId);
    if (!keep || !drop) return;
    if (!hasToken(keep) && hasToken(drop)) {
      const tok = await this.secretStore.getToken(drop.id);
      if (tok) await this.accountStore.setToken(keep.id, tok);
    }
    if (!keep.usageLogin && drop.usageLogin) {
      const dropDir = this.loginDir(drop.id);
      const keepDir = this.loginDir(keep.id);
      await fs.promises.rm(keepDir, { recursive: true, force: true }).catch(() => undefined);
      if (fs.existsSync(dropDir)) await fs.promises.rename(dropDir, keepDir).catch(() => undefined);
      await this.accountStore.update(keep.id, (a) => {
        a.usageLogin = drop.usageLogin;
      });
    }
    if (drop.login && !keep.login) {
      await this.accountStore.setLoginAccount(keep.id);
    }
    const wasDropActive = this.currentId() === drop.id;
    this.watcher?.reassign(drop.id, keep.id);
    await this.accountStore.remove(drop.id);
    await fs.promises.rm(this.loginDir(drop.id), { recursive: true, force: true }).catch(() => undefined);
    if (wasDropActive) await this.switchTo(keep.id, { reason: 'manual', force: true });
    this.log.info(`Merged "${drop.label}" into "${keep.label}".`);
  }

  // ------------------------------------------------------------------ /login info & saved logins

  private async refreshLoginInfo(): Promise<void> {
    const file = claudeConfigFile(this.claudeConfigDir, this.homeDir);
    let raw: string;
    try {
      raw = await fs.promises.readFile(file, 'utf8');
    } catch {
      this.loginInfo = null;
      this.loginPlan = undefined;
      return;
    }
    const info = parseLoginInfo(raw);
    if (info === undefined) return;
    const prevUuid = this.loginInfo?.uuid;
    this.loginInfo = info;
    if (!info) {
      this.loginPlan = undefined;
      return;
    }
    const stored = await this.readStoredLoginFn(this.claudeConfigDir).catch(() => null);
    this.loginPlan = stored?.subscriptionType;

    const state = this.stateStore.get();
    if (prevUuid && prevUuid !== info.uuid) {
      await this.stateStore.mutate((s) => {
        delete s.loginLimit;
      });
    }
    if (state.noAutoLink !== info.uuid && info.email) {
      const matched = accountForEmail(state.accounts, info.email);
      if (matched && !matched.login) {
        await this.accountStore.setLoginAccount(matched.id);
      }
    }
  }

  private async refreshPlanCache(): Promise<void> {
    for (const a of this.accountStore.list()) {
      if (!a.usageLogin) continue;
      const login = await this.readStoredLoginFn(this.loginDir(a.id)).catch(() => null);
      if (login?.subscriptionType) this.accountPlans.set(a.id, login.subscriptionType);
    }
  }

  private async askAboutOldLogins(interactive: boolean): Promise<void> {
    const old = oldUsageLogins(this.accountStore.list());
    const now = this.nowFn();
    const state = this.stateStore.get();
    if (!old.length || !interactive || !this.isUiLive() || now - (state.oldLoginsAskedAt ?? 0) < ONE_DAY_MS) return;
    await this.stateStore.mutate((s) => {
      s.oldLoginsAskedAt = now;
    });
    const choice = await this.prompts.ask(
      {
        kind: 'confirm',
        title: 'Use saved logins for Remote Control?',
        message: `${old.length} account(s) have a saved login from an earlier version. Move them into /login on switch so Remote Control works?`,
        buttons: ['Enable for All', 'Keep for Usage Only'],
      },
      true,
    );
    if (!choice) return;
    const remote = choice === 'Enable for All';
    for (const a of old) {
      await this.accountStore.update(a.id, (x) => {
        if (x.usageLogin) x.usageLogin.remote = remote;
      });
    }
  }

  // ------------------------------------------------------------------ accounts & sign-in

  async addAccountWithToken(rawToken: string, label?: string, opts: { interactive?: boolean } = {}): Promise<Account> {
    const token = normalizeToken(rawToken);
    if (!isPlausibleToken(token)) {
      throw new Error('Invalid token format. Expected a token starting with sk-ant-.');
    }
    const existing = await this.accountStore.findByToken(token);
    if (existing) {
      throw new Error(`This token is already saved under "${existing.label}".`);
    }
    const accounts = this.accountStore.list();
    const finalLabel = label?.trim() || freeDefaultName(accounts);
    if (label?.trim() && nameTakenBy(accounts, finalLabel)) {
      throw new Error(`An account named "${finalLabel}" already exists.`);
    }
    const account = await this.accountStore.add(finalLabel, token);
    this.log.info(`Added account "${account.label}" (${account.tokenHint}).`);
    if (this.accountStore.list().length === 1) {
      await this.switchTo(account.id, { reason: 'manual', force: true });
    }
    if (!label?.trim() && (opts.interactive ?? false) && this.isUiLive()) {
      const candidateEmail = this.loginInfo?.email;
      const suggested = candidateEmail && !nameTakenBy(this.accountStore.list(), candidateEmail, account.id) ? candidateEmail : undefined;
      void this.askName(account.id, suggested, true);
    }
    return account;
  }

  async importCurrentToken(opts: { label?: string; interactive?: boolean } = {}): Promise<Account> {
    let settingsToken: string | undefined;
    try {
      settingsToken = readClaudeSettingsToken(this.claudeConfigDir, this.homeDir);
    } catch (err) {
      if (err instanceof ClaudeSettingsError) throw err;
    }
    const token = settingsToken ?? (process.env.CLAUDE_CODE_OAUTH_TOKEN || undefined) ?? this.migratedDetectedToken;
    if (!token) {
      throw new Error('No CLAUDE_CODE_OAUTH_TOKEN found in ~/.claude/settings.json or environment.');
    }
    const account = await this.addAccountWithToken(token, opts.label, opts);
    this.migratedDetectedToken = undefined;
    return account;
  }

  async signIn(
    opts: { kind?: 'add' | 'usage_login' | 'cancel'; accountId?: string; openBrowser?: boolean; interactive?: boolean } = {},
  ): Promise<{ url?: string; status: string }> {
    const kind = opts.kind ?? 'add';
    if (kind === 'cancel') {
      this.activeSignIn?.cancel();
      this.activeSignIn = undefined;
      this.bumpRev();
      return { status: 'cancelled' };
    }

    if (this.activeSignIn) {
      this.activeSignIn.cancel();
      this.activeSignIn = undefined;
    }

    if (kind === 'usage_login') {
      const account = opts.accountId ? this.accountStore.get(opts.accountId) : undefined;
      if (opts.accountId && !account) throw new Error(`Account ${opts.accountId} not found.`);
      const targetId = account?.id ?? crypto.randomUUID();
      const cfgDir = this.loginDir(targetId);
      const email = account?.usageLogin?.email ?? (account && /@/.test(account.label) ? account.label : undefined);
      const run = this.createLoginRunFn(this.dataDir, cfgDir, email, SIGN_IN_TIMEOUT_MS);
      const state: SignInState = {
        title: account ? `Save login for "${account.label}"` : 'Add account with Claude login',
        stage: 'starting',
        hint: 'Sign in in the browser, then wait for Claude Code to save the login.',
      };
      this.activeSignIn = { kind: 'usage_login', state, accountId: targetId, run, cancel: () => run.cancel() };
      this.bumpRev();

      void run.done.then(
        async () => {
          if (this.activeSignIn?.run === run) {
            this.activeSignIn = undefined;
            this.bumpRev();
          }
          await this.finishUsageLogin(targetId, account, cfgDir);
        },
        (err) => {
          if (this.activeSignIn?.run === run) {
            this.activeSignIn = undefined;
            this.bumpRev();
          }
          if (!(err instanceof SignInCancelled)) {
            const msg = err instanceof SignInFailed ? err.message : (err as Error).message;
            this.log.error(`Sign-in failed: ${msg}`);
            this.pushToast('err', msg);
          }
        },
      );

      const url = await run.url;
      state.stage = 'waiting';
      state.url = url;
      this.bumpRev();
      if (opts.openBrowser ?? true) await this.openUrl(url);
      return { url, status: 'waiting' };
    }

    // kind === 'add' (claude setup-token) wrapped in withMainTokenTemporarilyCleared
    const state: SignInState = {
      title: 'Add Claude account',
      stage: 'starting',
    };
    let resolveStarted!: (url: string) => void;
    let rejectStarted!: (err: Error) => void;
    const urlReady = new Promise<string>((res, rej) => {
      resolveStarted = res;
      rejectStarted = rej;
    });
    urlReady.catch(() => undefined);

    let cancelledBeforeStart = false;
    let runRef: SetupTokenRunLike | undefined;

    void (async () => {
      try {
        const token = await this.withMainTokenTemporarilyCleared(async () => {
          if (cancelledBeforeStart) return undefined;
          const run = this.createSetupTokenRunFn(this.dataDir, SIGN_IN_TIMEOUT_MS);
          runRef = run;
          if (this.activeSignIn?.state === state) {
            this.activeSignIn.run = run;
          } else {
            run.cancel();
            return undefined;
          }
          run.url.then(
            (url) => {
              state.stage = 'waiting';
              state.url = url;
              this.bumpRev();
              resolveStarted(url);
              if (opts.openBrowser ?? true) void this.openUrl(url);
            },
            (err: Error) => rejectStarted(err),
          );
          return await run.token;
        });
        if (token !== undefined) {
          await this.addAccountWithToken(token, undefined, { interactive: opts.interactive ?? false });
        }
      } catch (err) {
        rejectStarted(err as Error);
        if (!(err instanceof SignInCancelled)) {
          const msg = err instanceof SignInFailed ? err.message : (err as Error).message;
          this.log.error(`Sign-in failed: ${msg}`);
          this.pushToast('err', msg);
        }
      } finally {
        if (this.activeSignIn?.state === state) {
          this.activeSignIn = undefined;
          this.bumpRev();
        }
      }
    })();

    this.activeSignIn = {
      kind: 'add',
      state,
      run: { url: urlReady, token: Promise.resolve(''), cancel: () => { cancelledBeforeStart = true; runRef?.cancel(); } },
      cancel: () => {
        cancelledBeforeStart = true;
        runRef?.cancel();
        rejectStarted(new SignInCancelled());
      },
    };
    this.bumpRev();

    const url = await urlReady;
    return { url, status: 'waiting' };
  }

  private async finishUsageLogin(targetId: string, existing: Account | undefined, cfgDir: string): Promise<void> {
    const stored = await this.readStoredLoginFn(cfgDir).catch(() => null);
    const status = await this.loginStatusFn(cfgDir, this.dataDir).catch(() => undefined);
    let fileEmail: string | undefined;
    try {
      const raw = await fs.promises.readFile(claudeConfigFile(cfgDir, this.homeDir), 'utf8');
      fileEmail = parseLoginInfo(raw)?.email;
    } catch {
      /* no .claude.json in cfgDir */
    }
    const email = status?.email || fileEmail;
    const remote = !!stored?.scopes.includes(SESSIONS_SCOPE);
    const usageLogin = {
      email,
      uuid: stored?.accountUuid,
      remote,
    };
    if (stored?.subscriptionType) this.accountPlans.set(targetId, stored.subscriptionType);
    if (existing) {
      const isDefaultLabel = /^Account \d+$/i.test(existing.label.trim());
      const nextLabel =
        email && isDefaultLabel && !nameTakenBy(this.accountStore.list(), email, existing.id) ? email : existing.label;
      await this.accountStore.update(existing.id, (a) => {
        a.usageLogin = usageLogin;
        a.label = nextLabel;
      });
      this.log.info(`Saved login for "${nextLabel}"${email ? ` (${email})` : ''}.`);
      this.pushToast('info', nextLabel !== existing.label ? `Signed in as ${nextLabel}.` : `Saved login for "${nextLabel}".`);
    } else {
      const accounts = this.accountStore.list();
      const label =
        email && !nameTakenBy(accounts, email) ? email : freeDefaultName(accounts);
      const created = await this.accountStore.add(label, undefined, { id: targetId, usageLogin });
      this.log.info(`Added account "${created.label}" via Claude login.`);
      if (this.accountStore.list().length === 1) {
        await this.switchTo(created.id, { reason: 'manual', force: true });
      }
      this.pushToast('info', `Added account "${created.label}".`);
    }
    this.bumpRev();
  }

  private async askName(accountId: string, suggested: string | undefined, interactive: boolean): Promise<void> {
    if (!interactive || !this.isUiLive()) return;
    this.pushEffect({ id: accountId, type: 'startRename', fresh: true, suggested });
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.renameWaiters.delete(accountId);
        resolve();
      }, 60_000);
      timer.unref?.();
      this.renameWaiters.set(accountId, () => {
        clearTimeout(timer);
        this.renameWaiters.delete(accountId);
        resolve();
      });
    });
  }

  // ------------------------------------------------------------------ account management & commands

  async manageAccount(opts: {
    action: string;
    accountId?: string;
    label?: string;
    token?: string;
    index?: number;
    confirm?: boolean;
    interactive?: boolean;
  }): Promise<unknown> {
    const interactive = opts.interactive ?? false;
    switch (opts.action) {
      case 'add_token': {
        let token = opts.token;
        if (!token && interactive && this.isUiLive()) {
          token = await this.prompts.ask(
            { kind: 'input', title: 'Paste OAuth token', placeholder: 'sk-ant-oat01-…', password: true, submitLabel: 'Add' },
            true,
          );
        }
        if (!token) throw new Error('Token is required.');
        return this.addAccountWithToken(token, opts.label, { interactive });
      }
      case 'import_current':
        return this.importCurrentToken({ label: opts.label, interactive });
      case 'enable': {
        const a = this.requireAccount(opts.accountId);
        await this.accountStore.update(a.id, (x) => {
          x.enabled = true;
        });
        this.log.info(`Enabled "${a.label}".`);
        return { ok: true, id: a.id, enabled: true };
      }
      case 'disable': {
        const a = this.requireAccount(opts.accountId);
        await this.accountStore.update(a.id, (x) => {
          x.enabled = false;
        });
        this.log.info(`Disabled "${a.label}".`);
        if (this.currentId() === a.id && this.configStore.get().autoSwitch) {
          const next = pickNext(this.accountStore.list(), a.id, this.nowFn());
          if (next) await this.switchTo(next.id, { reason: 'manual', force: true });
        }
        return { ok: true, id: a.id, enabled: false };
      }
      case 'rename': {
        const a = this.requireAccount(opts.accountId);
        let label = opts.label?.trim();
        if (!label && interactive && this.isUiLive()) {
          label = (
            await this.prompts.ask({ kind: 'input', title: `Rename "${a.label}"`, value: a.label, submitLabel: 'Rename' }, true)
          )?.trim();
        }
        if (!label) throw new Error('New label is required.');
        const taken = nameTakenBy(this.accountStore.list(), label, a.id);
        if (taken) throw new Error(`Another account is already named "${taken.label}".`);
        await this.accountStore.update(a.id, (x) => {
          x.label = label!;
        });
        this.log.info(`Renamed "${a.label}" to "${label}".`);
        return { ok: true, id: a.id, label };
      }
      case 'update_token': {
        const a = this.requireAccount(opts.accountId);
        let raw = opts.token;
        if (!raw && interactive && this.isUiLive()) {
          raw = await this.prompts.ask(
            { kind: 'input', title: `Update token for "${a.label}"`, placeholder: 'sk-ant-oat01-…', password: true, submitLabel: 'Save' },
            true,
          );
        }
        if (!raw) throw new Error('Token is required.');
        const token = normalizeToken(raw);
        if (!isPlausibleToken(token)) throw new Error('Invalid token format.');
        const dup = await this.accountStore.findByToken(token);
        if (dup && dup.id !== a.id) throw new Error(`This token already belongs to "${dup.label}".`);
        await this.accountStore.setToken(a.id, token);
        if (this.currentId() === a.id) await this.syncClaudeSettings();
        this.log.info(`Updated token for "${a.label}" (${tokenHint(token)}).`);
        return { ok: true, id: a.id, tokenHint: tokenHint(token) };
      }
      case 'clear_status': {
        const a = this.requireAccount(opts.accountId);
        await this.accountStore.update(a.id, (x) => {
          delete x.limitedUntil;
          delete x.limitType;
          delete x.authFailedAt;
          delete x.authError;
        });
        this.log.info(`Cleared limit/error status for "${a.label}".`);
        return { ok: true, id: a.id };
      }
      case 'reorder': {
        const a = this.requireAccount(opts.accountId);
        if (typeof opts.index === 'number') {
          await this.accountStore.moveTo(a.id, opts.index);
        } else {
          throw new Error('Target index is required for reorder.');
        }
        return { ok: true, id: a.id, index: opts.index };
      }
      case 'remove': {
        const a = this.requireAccount(opts.accountId);
        if (!opts.confirm) {
          if (!interactive || !this.isUiLive()) {
            throw new Error(`Pass confirm: true to remove "${a.label}".`);
          }
          const ok = await this.prompts.ask(
            { kind: 'confirm', title: `Remove "${a.label}"?`, message: 'Its stored token and saved login will be deleted.', buttons: ['Remove'] },
            true,
          );
          if (!ok) return { ok: false, removed: false };
        }
        const wasCurrent = this.currentId() === a.id;
        await this.accountStore.remove(a.id);
        await fs.promises.rm(this.loginDir(a.id), { recursive: true, force: true }).catch(() => undefined);
        this.accountPlans.delete(a.id);
        if (wasCurrent) {
          try {
            await writeClaudeSettingsToken(undefined, this.claudeConfigDir, this.homeDir);
          } catch (err) {
            if (err instanceof ClaudeSettingsError) this.warnSettingsError(err);
            else throw err;
          }
        }
        this.log.info(`Removed account "${a.label}".`);
        return { ok: true, removed: true, id: a.id };
      }
      case 'toggle_login_link': {
        const a = this.requireAccount(opts.accountId);
        if (a.login) {
          await this.accountStore.setLoginAccount(undefined);
          if (this.loginInfo?.uuid) {
            await this.stateStore.mutate((s) => {
              s.noAutoLink = this.loginInfo!.uuid;
            });
          }
          this.log.info(`Unlinked "${a.label}" from Claude Code /login.`);
          return { ok: true, id: a.id, login: false };
        }
        await this.accountStore.setLoginAccount(a.id);
        await this.stateStore.mutate((s) => {
          delete s.noAutoLink;
        });
        this.log.info(`Linked "${a.label}" to Claude Code /login.`);
        return { ok: true, id: a.id, login: true };
      }
      case 'usage_signout': {
        const a = this.requireAccount(opts.accountId);
        const dir = this.loginDir(a.id);
        await this.logoutFn(dir, this.dataDir).catch(() => undefined);
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
        this.accountPlans.delete(a.id);
        await this.accountStore.update(a.id, (x) => {
          delete x.usageLogin;
        });
        this.log.info(`Removed saved login of "${a.label}".`);
        return { ok: true, id: a.id };
      }
      case 'login_for_remote': {
        const a = this.requireAccount(opts.accountId);
        if (!a.usageLogin) throw new Error(`"${a.label}" has no saved login.`);
        await this.accountStore.update(a.id, (x) => {
          if (x.usageLogin) x.usageLogin.remote = true;
        });
        this.log.info(`Enabled Remote Control login moves for "${a.label}".`);
        return { ok: true, id: a.id, remote: true };
      }
      default:
        throw new Error(`Unknown manage action: ${opts.action}`);
    }
  }

  private requireAccount(id: string | undefined): Account {
    if (!id) throw new Error('accountId is required.');
    const a = this.accountStore.get(id);
    if (!a) throw new Error(`Account ${id} not found.`);
    return a;
  }

  // ------------------------------------------------------------------ view & command routing

  async handleViewMessage(msg: ViewMessage & { workspaceUris?: string[] }, opts: { interactive?: boolean } = {}): Promise<unknown> {
    if (Array.isArray(msg.workspaceUris)) {
      this.workspaceUris = msg.workspaceUris.filter((u): u is string => typeof u === 'string');
    }
    const interactive = opts.interactive ?? true;
    switch (msg.type) {
      case 'ready':
        await this.refreshLoginInfo();
        void this.askAboutOldLogins(interactive);
        this.bumpRev();
        return { ok: true };
      case 'command':
        return this.runCommand(msg.command, { id: msg.id, interactive });
      case 'move':
        await this.accountStore.moveTo(msg.id, msg.to);
        return { ok: true };
      case 'rename': {
        const label = msg.label.trim();
        if (!label) return { ok: false, error: 'Name cannot be empty.' };
        const taken = nameTakenBy(this.accountStore.list(), label, msg.id);
        if (taken) {
          this.pushToast('warn', `Another account is already named "${taken.label}".`);
          return { ok: false, error: `Name already taken by "${taken.label}".` };
        }
        await this.accountStore.update(msg.id, (a) => {
          a.label = label;
        });
        return { ok: true };
      }
      case 'renameEnd':
        this.renameWaiters.get(msg.id)?.();
        return { ok: true };
      case 'signIn':
        if (msg.action === 'cancel') return this.signIn({ kind: 'cancel' });
        if (msg.action === 'open' && this.activeSignIn?.state.url) {
          await this.openUrl(this.activeSignIn.state.url);
          return { ok: true };
        }
        if (msg.action === 'copy' && this.activeSignIn?.state.url) {
          this.pushEffect({ id: crypto.randomUUID(), type: 'copyFallback', title: 'Copy sign-in link', text: this.activeSignIn.state.url });
          return { ok: true };
        }
        return { ok: false };
      default:
        throw new Error(`Unknown view message type.`);
    }
  }

  async runCommand(
    command: string,
    arg: {
      id?: string;
      force?: boolean;
      confirm?: boolean;
      label?: string;
      token?: string;
      index?: number;
      interactive?: boolean;
      openBrowser?: boolean;
      cwd?: string;
    } = {},
  ): Promise<unknown> {
    const interactive = arg.interactive ?? true;
    const mapped = COMMANDS[command] ?? command;

    if (command === 'addBrowser' || ADD_FROM[command] === 'openBrowser' || mapped === 'claudeAccounts.signIn') {
      return this.signIn({ kind: 'add', openBrowser: arg.openBrowser ?? true, interactive });
    }
    if (command === 'addLink' || ADD_FROM[command] === 'copyLink') {
      const res = await this.signIn({ kind: 'add', openBrowser: false, interactive });
      if (res.url) this.pushEffect({ id: crypto.randomUUID(), type: 'copyFallback', title: 'Copy sign-in link', text: res.url });
      return res;
    }
    if (command === 'addPaste' || ADD_FROM[command] === 'paste' || mapped === 'claudeAccounts.addWithToken') {
      return this.manageAccount({ action: 'add_token', token: arg.token, label: arg.label, interactive });
    }
    if (command === 'settings') {
      this.pushEffect({ id: crypto.randomUUID(), type: 'openSettings' });
      return { ok: true };
    }
    if (command === 'next' || mapped === 'claudeAccounts.switchNext') {
      return this.switchNext(1);
    }
    if (command === 'previous' || mapped === 'claudeAccounts.switchPrevious') {
      return this.switchNext(-1);
    }
    if (command === 'markLimited' || mapped === 'claudeAccounts.markLimitedAndSwitch') {
      return this.markLimitedAndSwitch();
    }

    switch (mapped) {
      case 'claudeAccounts.add': {
        const picked = await this.prompts.ask(
          {
            kind: 'pick',
            title: 'Add Claude Account',
            items: [
              { label: 'Sign in with browser', value: 'browser' },
              { label: 'Copy sign-in link', value: 'link' },
              { label: 'Paste a token', value: 'paste' },
            ],
          },
          interactive,
        );
        if (picked === 'browser') return this.runCommand('addBrowser', arg);
        if (picked === 'link') return this.runCommand('addLink', arg);
        if (picked === 'paste') return this.runCommand('addPaste', arg);
        return { ok: false };
      }
      case 'claudeAccounts.importCurrent':
        return this.manageAccount({ action: 'import_current', label: arg.label, interactive });
      case 'claudeAccounts.enableAutoSwitch':
        return this.updateConfig({ autoSwitch: true });
      case 'claudeAccounts.disableAutoSwitch':
        return this.updateConfig({ autoSwitch: false });
      case 'claudeAccounts.enableAutoContinue':
        return this.updateConfig({ afterSwitch: 'continue' });
      case 'claudeAccounts.disableAutoContinue':
        return this.updateConfig({ afterSwitch: 'notify' });
      case 'claudeAccounts.stopContinue':
        return { ok: this.stopContinue() };
      case 'claudeAccounts.continuePaused':
        return this.continuePausedSession();
      case 'claudeAccounts.checkUpdates':
        return this.checkForUpdates({ notifyIfCurrent: true });
      case 'claudeAccounts.dismissUpdate':
        this.dismissUpdate();
        return { ok: true };
      case 'claudeAccounts.openRelease': {
        const url = this.updateInfo?.releaseUrl ?? `https://github.com/${DEFAULT_UPDATE_REPO}/releases/latest`;
        await this.openUrl(url);
        return { ok: true, url };
      }
      case 'claudeAccounts.copyUpdateCommand': {
        const text =
          process.platform === 'win32'
            ? 'irm https://devbaoo.github.io/tailswap/install.ps1 | iex'
            : 'curl -fsSL https://devbaoo.github.io/tailswap/install.sh | bash';
        this.pushEffect({ id: crypto.randomUUID(), type: 'copyFallback', title: 'Update command', text });
        return { ok: true };
      }
      case 'claudeAccounts.pick': {
        const accounts = this.accountStore.list();
        const cur = this.currentId();
        const now = this.nowFn();
        const picked = await this.prompts.ask(
          {
            kind: 'pick',
            title: 'Pick Claude Account',
            items: accounts.map((a) => ({
              label: a.label,
              description: a.id === cur ? 'active' : health(a, now),
              value: a.id,
            })),
          },
          interactive,
        );
        if (!picked) return { ok: false };
        return this.switchTo(picked, { reason: 'manual', force: arg.force, interactive });
      }
      case 'claudeAccounts.setCurrent': {
        const id = arg.id ?? (await this.pickAccountId('Use Account', interactive));
        if (!id) return { ok: false };
        return this.switchTo(id, { reason: 'manual', force: arg.force, interactive });
      }
      case 'claudeAccounts.useClaudeLogin':
        return this.useClaudeLogin({ force: arg.force, interactive });
      case 'claudeAccounts.toggleLoginAccount': {
        const id = arg.id ?? (await this.pickAccountId('Link or Unlink /login Account', interactive));
        if (!id) return { ok: false };
        return this.manageAccount({ action: 'toggle_login_link', accountId: id, interactive });
      }
      case 'claudeAccounts.enable':
        return this.manageAccount({ action: 'enable', accountId: arg.id ?? (await this.pickAccountId('Enable Account', interactive)), interactive });
      case 'claudeAccounts.disable':
        return this.manageAccount({ action: 'disable', accountId: arg.id ?? (await this.pickAccountId('Disable Account', interactive)), interactive });
      case 'claudeAccounts.rename':
        return this.manageAccount({ action: 'rename', accountId: arg.id ?? (await this.pickAccountId('Rename Account', interactive)), label: arg.label, interactive });
      case 'claudeAccounts.updateToken':
        return this.manageAccount({ action: 'update_token', accountId: arg.id ?? (await this.pickAccountId('Update Account Token', interactive)), token: arg.token, interactive });
      case 'claudeAccounts.clearStatus':
        return this.manageAccount({ action: 'clear_status', accountId: arg.id ?? (await this.pickAccountId('Clear Status', interactive)), interactive });
      case 'claudeAccounts.moveUp': {
        const id = arg.id ?? (await this.pickAccountId('Move Account Up', interactive));
        if (id) await this.accountStore.move(id, -1);
        return { ok: !!id };
      }
      case 'claudeAccounts.moveDown': {
        const id = arg.id ?? (await this.pickAccountId('Move Account Down', interactive));
        if (id) await this.accountStore.move(id, 1);
        return { ok: !!id };
      }
      case 'claudeAccounts.remove':
        return this.manageAccount({
          action: 'remove',
          accountId: arg.id ?? (await this.pickAccountId('Remove Account', interactive)),
          confirm: arg.confirm,
          interactive,
        });
      case 'claudeAccounts.runSetupToken':
        return this.runSetupToken(interactive);
      case 'claudeAccounts.usageSignIn':
        return this.signIn({ kind: 'usage_login', accountId: arg.id, openBrowser: arg.openBrowser, interactive });
      case 'claudeAccounts.usageSignOut':
        return this.manageAccount({ action: 'usage_signout', accountId: arg.id ?? (await this.pickAccountId('Remove Saved Login', interactive)), interactive });
      case 'claudeAccounts.loginForRemote':
        return this.manageAccount({ action: 'login_for_remote', accountId: arg.id ?? (await this.pickAccountId('Use Saved Login for Remote Control', interactive)), interactive });
      case 'claudeAccounts.refreshUsage':
        await this.refreshUsage(arg.id);
        return { ok: true };
      case 'claudeAccounts.showLog':
        this.pushEffect({ id: crypto.randomUUID(), type: 'openLogs' });
        return { ok: true };
      default:
        throw new Error(`Unknown command: ${command}`);
    }
  }

  private async pickAccountId(title: string, interactive: boolean): Promise<string | undefined> {
    const accounts = this.accountStore.list();
    if (!accounts.length) return undefined;
    return this.prompts.ask(
      {
        kind: 'pick',
        title,
        items: accounts.map((a) => ({ label: a.label, description: a.tokenHint || undefined, value: a.id })),
      },
      interactive,
    );
  }

  async runSetupToken(interactive = true): Promise<{ launched: boolean; command: string }> {
    const claude = findClaude(this.claudeEnv()) ?? 'claude';
    const command = `${claude} setup-token`;
    const launched = this.launchTerminalFn
      ? await this.launchTerminalFn(claude)
      : await this.launchOsCommand('Claude setup-token', `${claude === 'claude' ? 'claude' : `"${claude}"`} setup-token`);
    if (!launched && interactive && this.isUiLive()) {
      this.pushEffect({ id: crypto.randomUUID(), type: 'copyFallback', title: 'Run in terminal', text: 'claude setup-token' });
    }
    this.log.info(launched ? 'Opened terminal for claude setup-token.' : 'Provided claude setup-token command.');
    return { launched, command };
  }

  // ------------------------------------------------------------------ auto-continue paused sessions

  stopContinue(): boolean {
    const active = this.activeContinue;
    if (!active) return false;
    this.activeContinue = undefined;
    active.run.cancel();
    this.log.info(`Stopped continuing session ${active.view.sessionId}.`);
    this.bumpRev();
    return true;
  }

  async continuePausedSession(): Promise<{ ok: boolean; sessionId?: string; message: string }> {
    const file = await this.findMostRecentStoppedTranscript(this.nowFn());
    if (!file) {
      const msg = 'No recently paused Claude session found to continue.';
      this.pushToast('info', msg);
      return { ok: false, message: msg };
    }
    const cur = this.currentAccount();
    const label = cur?.label ?? 'Claude Code /login';
    const started = await this.startAutoContinue(file, cur?.id, label);
    const sessionId = path.basename(file, '.jsonl');
    return started
      ? { ok: true, sessionId, message: `Continuing session ${sessionId} on "${label}".` }
      : { ok: false, sessionId, message: 'Could not start session continuation (see log).' };
  }

  private async findMostRecentStoppedTranscript(now: number): Promise<string | undefined> {
    const busy = new BusySessions(this.projectsDir());
    const stopped = await busy.stopped(() => true, now);
    if (!stopped.length) return undefined;
    let best: { file: string; mtimeMs: number } | undefined;
    for (const file of stopped) {
      try {
        const st = await fs.promises.stat(file);
        if (!best || st.mtimeMs > best.mtimeMs) best = { file, mtimeMs: st.mtimeMs };
      } catch {
        /* vanished */
      }
    }
    return best?.file;
  }

  private async startAutoContinue(file: string, accountId: string | undefined, accountLabel: string): Promise<boolean> {
    const sessionId = path.basename(file, '.jsonl').trim();
    if (!sessionId) return false;
    if (this.activeContinue?.view.sessionId === sessionId) return false;

    const now = this.nowFn();
    const recent = (this.continueHistory.get(sessionId) ?? []).filter((t) => now - t < CONTINUE_WINDOW_MS);
    if (recent.length >= MAX_CONTINUES_PER_SESSION) {
      this.log.warn(`Skipped auto-continue for session ${sessionId}: reached ${MAX_CONTINUES_PER_SESSION} attempts within 15 minutes.`);
      this.pushToast('warn', `Auto-continue paused after ${MAX_CONTINUES_PER_SESSION} retries on the same session.`);
      return false;
    }

    const claudePath = findClaude(this.claudeEnv()) ?? (this.spawnContinueFn ? 'claude' : undefined);
    if (!claudePath) {
      this.log.warn('Cannot auto-continue paused session: Claude Code CLI (claude) not found on PATH.');
      return false;
    }

    let cwd = this.homeDir;
    try {
      const st = await fs.promises.stat(file);
      const turn = turnState(await readTail(file, st.size));
      if (turn?.cwd && fs.existsSync(turn.cwd)) cwd = turn.cwd;
    } catch {
      /* fallback to homeDir */
    }

    const env: NodeJS.ProcessEnv = { ...this.claudeEnv() };
    const token = await this.activeAccountTokenForChild();
    if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
    else delete env.CLAUDE_CODE_OAUTH_TOKEN;

    const prompt = this.configStore.get().continuePrompt || 'Continue from where you stopped.';

    // Re-attribute transcript to the new account so chained rate limits auto-switch too.
    this.watcher?.setOwner(file, accountId, false);
    this.continueHistory.set(sessionId, [...recent, now]);

    if (this.activeContinue) {
      this.activeContinue.run.cancel();
      this.activeContinue = undefined;
    }

    const runOpts: ContinueSessionOptions = { sessionId, file, cwd, prompt, claudePath, env };
    const run = this.spawnContinueFn ? this.spawnContinueFn(runOpts) : this.defaultSpawnContinue(runOpts);
    const view: ContinuingView = { sessionId, cwd, accountLabel, startedAt: now };
    this.activeContinue = { view, run };
    this.log.info(`Auto-continuing session ${sessionId} on "${accountLabel}" in ${cwd}.`);
    this.bumpRev();

    void run.done.then(
      ({ code, signal }) => {
        if (this.activeContinue?.run === run) {
          this.activeContinue = undefined;
          this.bumpRev();
        }
        if (this.disposed) return;
        if (code === 0) {
          this.log.info(`Finished continuing session ${sessionId} on "${accountLabel}".`);
        } else if (signal) {
          this.log.info(`Session ${sessionId} continuation ended (${signal}).`);
        } else {
          this.log.warn(`Session ${sessionId} continuation exited with code ${code ?? 'unknown'}.`);
        }
      },
      (err) => {
        if (this.activeContinue?.run === run) {
          this.activeContinue = undefined;
          this.bumpRev();
        }
        if (!this.disposed) {
          this.log.warn(`Auto-continue failed for ${sessionId}: ${(err as Error).message}`);
        }
      },
    );
    return true;
  }

  private defaultSpawnContinue(opts: ContinueSessionOptions): ContinueRunLike {
    const cfg = this.configStore.get();
    const model = cfg.defaultModel.trim();
    const effort = cfg.defaultEffort || undefined;
    const args = [
      '--resume',
      opts.sessionId,
      '-p',
      opts.prompt,
      '--permission-mode',
      'bypassPermissions',
      '--no-chrome',
      '--disable-slash-commands',
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
    ];
    const child = spawn(opts.claudePath, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const logChunk = (buf: Buffer, isErr: boolean) => {
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (isErr) this.log.warn(`[continue] ${trimmed.slice(0, 300)}`);
        else this.log.info(`[continue] ${trimmed.slice(0, 300)}`);
      }
    };
    child.stdout?.on('data', (b: Buffer) => logChunk(b, false));
    child.stderr?.on('data', (b: Buffer) => logChunk(b, true));
    const done = new Promise<{ code: number | null; signal?: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    return {
      done,
      cancel: () => {
        if (!child.killed) {
          try {
            child.kill();
          } catch {
            /* already exited */
          }
        }
      },
    };
  }

  // ------------------------------------------------------------------ run Claude Code CLI with auto-switch & auto-continue

  async runClaudePrompt(opts: RunClaudePromptOptions): Promise<RunClaudePromptResult> {
    const prompt = opts.prompt?.trim();
    if (!prompt) throw new Error('prompt is required.');

    const cfg = this.configStore.get();
    const claudePath = findClaude(this.claudeEnv()) ?? (this.runClaudeCliFn ? 'claude' : undefined);
    if (!claudePath) {
      throw new Error('Claude Code CLI (claude) not found on PATH.');
    }

    const model = (opts.model?.trim() || cfg.defaultModel.trim()) || undefined;
    const concise = opts.concise !== false;
    const resolvedMode = resolvePromptMode(prompt, opts.mode, concise);
    const permissionMode = opts.permissionMode ?? (resolvedMode === 'review' ? 'plan' : 'bypassPermissions');
    const configuredEffort = cfg.defaultEffort ? (cfg.defaultEffort as ClaudeEffortLevel) : undefined;
    const effort: ClaudeEffortLevel =
      opts.effort ??
      configuredEffort ??
      (model && /haiku/i.test(model)
        ? 'low'
        : model && /opus/i.test(model)
          ? 'high'
          : 'medium');
    const useMcp = opts.useMcp === true;
    const maxBudgetUsd =
      typeof opts.maxBudgetUsd === 'number' && Number.isFinite(opts.maxBudgetUsd) && opts.maxBudgetUsd > 0
        ? opts.maxBudgetUsd
        : undefined;
    const timeoutSec = Math.max(10, Math.min(900, opts.timeoutSeconds ?? 300));
    const timeoutMs = timeoutSec * 1000;
    const cwd = this.resolveRunCwd(opts.cwd);

    const maxAttempts = Math.max(1, Math.min(4, this.accountStore.list().length || 1));
    let sessionId = opts.sessionId?.trim() || undefined;
    let currentPrompt = prompt;
    const switchedAccounts: string[] = [];

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const cur = this.currentAccount();
      const accountLabel = cur?.label ?? (this.usingMode() === 'login' ? 'Claude Code /login' : 'External token');

      const args = [
        '-p',
        currentPrompt,
        '--output-format',
        'stream-json',
        '--verbose',
        '--permission-mode',
        permissionMode,
        '--effort',
        effort,
        '--no-chrome',
        '--disable-slash-commands',
      ];
      if (model) args.push('--model', model);
      if (!useMcp) args.push('--strict-mcp-config');
      if (maxBudgetUsd !== undefined) args.push('--max-budget-usd', String(maxBudgetUsd));
      if (resolvedMode !== 'raw') {
        const modePrompt =
          resolvedMode === 'review'
            ? ADVERSARIAL_REVIEW_PROMPT
            : resolvedMode === 'plan'
              ? PONYTAIL_PLAN_PROMPT
              : PONYTAIL_BUILD_PROMPT;
        args.push('--exclude-dynamic-system-prompt-sections', '--append-system-prompt', modePrompt);
      }
      if (sessionId) args.push('--resume', sessionId);

      const env: NodeJS.ProcessEnv = { ...this.claudeEnv() };
      for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
        delete env[k];
      }
      const token = await this.activeAccountTokenForChild();
      if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
      else delete env.CLAUDE_CODE_OAUTH_TOKEN;

      this.log.info(
        `Running Claude CLI (${model ?? 'default'}, effort=${effort}, mode=${resolvedMode}${useMcp ? '' : ', lean-mcp'}) on "${accountLabel}" (attempt ${attempt}/${maxAttempts}) in ${cwd}.`,
      );
      opts.onProgress?.(`Running ${model ?? 'claude'} (${effort}, ${resolvedMode}) on ${accountLabel}…`);
      const execRes = this.runClaudeCliFn
        ? await this.runClaudeCliFn({ claudePath, args, cwd, env, timeoutMs, onProgress: opts.onProgress })
        : await this.defaultRunClaudeCli({ claudePath, args, cwd, env, timeoutMs, onProgress: opts.onProgress });

      const parsed = parseClaudeJsonOutput(execRes.stdout);
      if (parsed?.sessionId) sessionId = parsed.sessionId;
      const resultText = redactAll((parsed?.result ?? execRes.stdout.trim()) || execRes.stderr.trim());
      const isError = Boolean(execRes.timedOut || parsed?.isError || (execRes.code !== 0 && execRes.code !== null));

      if (!isError) {
        return {
          ok: true,
          result: resultText,
          sessionId,
          accountId: cur?.id,
          accountLabel,
          model,
          attempts: attempt,
          switchedAccounts,
          costUsd: parsed?.costUsd,
          durationMs: parsed?.durationMs,
        };
      }

      const combinedErr = `${parsed?.result ?? ''}\n${execRes.stderr}`.trim();
      const isRateLimit = /hit your.*limit|usage limit|rate_limit|resets\s+\d|out of extra usage/i.test(combinedErr);
      const isAuthErr = !isRateLimit && /authentication_failed|invalid.*token|oauth.*expired|unauthorized|\b401\b/i.test(combinedErr);

      const now = this.nowFn();
      const latestCfg = this.configStore.get();
      if (isRateLimit) {
        const until = parseResetTime(combinedErr, now) ?? now + latestCfg.fallbackCooldownMinutes * 60_000;
        const limitType = /week|7.?day/i.test(combinedErr) ? 'seven_day' : 'five_hour';
        if (cur) {
          await this.accountStore.update(cur.id, (a) => {
            a.limitedUntil = until;
            a.limitType = limitType;
          });
        }
        if (!cur || cur.login) {
          await this.stateStore.mutate((s) => {
            s.loginLimit = { until, type: limitType };
          });
        }
        this.log.warn(`"${accountLabel}" hit usage limit during claude_accounts_run.`);
      } else if (isAuthErr && cur) {
        const errText = redactAll(combinedErr).slice(0, 200);
        await this.accountStore.update(cur.id, (a) => {
          a.authFailedAt = now;
          a.authError = errText;
        });
        this.log.error(`"${accountLabel}" token rejected during claude_accounts_run.`);
      }

      const canAutoSwitch =
        latestCfg.autoSwitch && ((isRateLimit) || (isAuthErr && latestCfg.switchOnAuthError)) && attempt < maxAttempts;
      if (canAutoSwitch) {
        const next = pickNext(this.accountStore.list(), cur?.id, now);
        if (next) {
          await this.switchTo(next.id, {
            reason: isRateLimit ? 'limit' : 'auth',
            force: true,
            skipAutoContinue: true,
          });
          switchedAccounts.push(`${accountLabel} -> ${next.label}`);
          opts.onProgress?.(`↻ Switched account: ${accountLabel} -> ${next.label} (resuming session)…`);
          if (sessionId) {
            currentPrompt = latestCfg.continuePrompt || 'Continue from where you stopped.';
          }
          continue;
        }
      }

      return {
        ok: false,
        result: resultText,
        sessionId,
        accountId: cur?.id,
        accountLabel,
        model,
        attempts: attempt,
        switchedAccounts,
        costUsd: parsed?.costUsd,
        durationMs: parsed?.durationMs,
        error: execRes.timedOut
          ? `Claude CLI timed out after ${timeoutSec}s of inactivity.`
          : redactAll(resultText || `Claude CLI exited with code ${execRes.code ?? 'unknown'}`),
      };
    }

    return {
      ok: false,
      result: '',
      sessionId,
      accountLabel: this.currentAccount()?.label ?? 'unknown',
      model,
      attempts: maxAttempts,
      switchedAccounts,
      error: 'Exhausted retry attempts across available accounts.',
    };
  }

  private resolveRunCwd(requested?: string): string {
    if (requested?.trim() && fs.existsSync(requested.trim())) return requested.trim();
    for (const uri of this.workspaceUris) {
      try {
        const p = uri.startsWith('file://') ? fileURLToPath(uri) : uri;
        if (fs.existsSync(p)) return p;
      } catch {
        /* ignore invalid URI */
      }
    }
    return this.homeDir;
  }

  private defaultRunClaudeCli(opts: {
    claudePath: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    onProgress?: (line: string) => void;
  }): Promise<ClaudeCliExecResult> {
    return new Promise((resolve) => {
      const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(opts.claudePath);
      const child = isWinCmd
        ? spawn(system32('cmd.exe'), ['/d', '/c', opts.claudePath, ...opts.args], {
            cwd: opts.cwd,
            env: opts.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          })
        : spawn(opts.claudePath, opts.args, {
            cwd: opts.cwd,
            env: opts.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          });
      let stdoutTail = '';
      let lineBuf = '';
      let lastResultLine = '';
      let lastSessionLine = '';
      let stderr = '';
      let done = false;
      let idleTimer: NodeJS.Timeout | undefined;
      const finish = (code: number | null, timedOut = false) => {
        if (done) return;
        done = true;
        if (idleTimer) clearTimeout(idleTimer);
        clearTimeout(hardTimer);
        if (lineBuf.trim()) inspectLine(lineBuf);
        const finalStdout = lastResultLine || lastSessionLine || stdoutTail;
        resolve({ stdout: finalStdout, stderr, code, timedOut });
      };
      const killChild = () => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        finish(null, true);
      };
      // Inactivity watchdog: resets on every stream-json event so active multi-step tasks
      // (e.g. L4->L7) are never killed while making progress, while truly stuck runs still time out.
      const resetIdleTimer = () => {
        if (done) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(killChild, opts.timeoutMs);
        idleTimer.unref?.();
      };
      // Generous absolute safety ceiling (min 30 min) so runaway infinite loops cannot live forever.
      const hardTimer = setTimeout(killChild, Math.max(opts.timeoutMs * 6, 30 * 60_000));
      hardTimer.unref?.();
      resetIdleTimer();

      let lastProgressText = '';
      const inspectLine = (rawLine: string) => {
        const s = rawLine.trim();
        if (!s.startsWith('{') || !s.endsWith('}')) return;
        if (s.includes('"type":"result"') || s.includes('"type": "result"') || s.includes('"result":')) {
          lastResultLine = s;
        } else if (!lastSessionLine && s.includes('"session_id"')) {
          lastSessionLine = s;
        }
        if (opts.onProgress && (s.includes('"tool_use"') || s.includes('"type":"assistant"') || s.includes('"type": "assistant"'))) {
          const summary = formatStreamProgressEvent(s, opts.cwd);
          if (summary && summary !== lastProgressText) {
            lastProgressText = summary;
            opts.onProgress(summary);
          }
        }
      };

      child.stdout?.on('data', (b: Buffer) => {
        resetIdleTimer();
        const chunk = b.toString('utf8');
        stdoutTail = (stdoutTail + chunk).slice(-256 * 1024);
        lineBuf += chunk;
        let nl = lineBuf.indexOf('\n');
        while (nl >= 0) {
          inspectLine(lineBuf.slice(0, nl));
          lineBuf = lineBuf.slice(nl + 1);
          nl = lineBuf.indexOf('\n');
        }
      });
      child.stderr?.on('data', (b: Buffer) => {
        resetIdleTimer();
        if (stderr.length < 256 * 1024) stderr += b.toString('utf8');
      });
      child.once('error', (err) => {
        stderr += (stderr ? '\n' : '') + err.message;
        finish(null, false);
      });
      child.once('close', (code) => finish(code, false));
    });
  }

  // ------------------------------------------------------------------ external helpers

  private async openUrl(url: string): Promise<void> {
    if (this.openExternalFn) {
      await this.openExternalFn(url);
      return;
    }
    this.pushEffect({ id: crypto.randomUUID(), type: 'openExternal', url });
  }

  private async launchOsCommand(title: string, command: string): Promise<boolean> {
    try {
      let child: ChildProcess;
      if (process.platform === 'win32') {
        child = spawn(system32('cmd.exe'), ['/c', 'start', title, 'cmd', '/k', command], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        });
      } else if (process.platform === 'darwin') {
        const escaped = command.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        child = spawn('osascript', ['-e', `tell application "Terminal" to do script "${escaped}"`], {
          detached: true,
          stdio: 'ignore',
        });
      } else {
        child = spawn('x-terminal-emulator', ['-e', 'sh', '-c', `${command}; exec sh`], {
          detached: true,
          stdio: 'ignore',
        });
      }
      child.unref();
      return true;
    } catch {
      return false;
    }
  }
}

export function formatStreamProgressEvent(rawLine: string, cwd?: string): string | undefined {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(rawLine) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (obj.type !== 'assistant') return undefined;
  const msg = obj.message as { content?: unknown } | undefined;
  if (!msg || !Array.isArray(msg.content)) return undefined;

  const shortenPath = (p: string): string => {
    const clean = p.replace(/\\/g, '/');
    if (cwd) {
      const base = cwd.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
      if (clean.toLowerCase().startsWith(base.toLowerCase())) return clean.slice(base.length);
    }
    const parts = clean.split('/');
    return parts.length > 3 ? parts.slice(-3).join('/') : clean;
  };

  for (const block of msg.content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as { type?: unknown; name?: unknown; input?: Record<string, unknown> };
    if (b.type !== 'tool_use' || typeof b.name !== 'string') continue;
    const inp = b.input ?? {};
    const filePath = typeof inp.file_path === 'string' ? inp.file_path : typeof inp.path === 'string' ? inp.path : undefined;
    if (b.name === 'Bash' && typeof inp.command === 'string') {
      const cmd = inp.command.replace(/\s+/g, ' ').trim();
      return `• Bash: ${cmd.length > 72 ? cmd.slice(0, 72) + '…' : cmd}`;
    }
    if ((b.name === 'Read' || b.name === 'Edit' || b.name === 'Write' || b.name === 'MultiEdit') && filePath) {
      return `• ${b.name} ${shortenPath(filePath)}`;
    }
    if ((b.name === 'Grep' || b.name === 'Glob') && typeof inp.pattern === 'string') {
      return `• ${b.name}: ${inp.pattern.slice(0, 50)}`;
    }
    return `• ${b.name}`;
  }
  return undefined;
}

function parseClaudeJsonOutput(
  stdout: string,
): { result?: string; sessionId?: string; isError?: boolean; costUsd?: number; durationMs?: number } | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  const candidates = [trimmed, ...trimmed.split(/\r?\n/).reverse()];
  let fallback: { result?: string; sessionId?: string; isError?: boolean; costUsd?: number; durationMs?: number } | undefined;
  for (const line of candidates) {
    const s = line.trim();
    if (!s.startsWith('{') || !s.endsWith('}')) continue;
    try {
      const o = JSON.parse(s) as Record<string, unknown>;
      if (o && typeof o === 'object' && ('result' in o || 'session_id' in o || 'is_error' in o)) {
        const entry = {
          result: typeof o.result === 'string' ? o.result : undefined,
          sessionId: typeof o.session_id === 'string' && o.session_id ? o.session_id : undefined,
          isError: o.is_error === true,
          costUsd: typeof o.total_cost_usd === 'number' ? o.total_cost_usd : undefined,
          durationMs: typeof o.duration_ms === 'number' ? o.duration_ms : undefined,
        };
        if (o.type === 'result' || 'result' in o) return entry;
        fallback ??= entry;
      }
    } catch {
      /* try next candidate */
    }
  }
  return fallback;
}

function readPluginVersion(): string {
  for (const name of ['plugin.json', 'package.json']) {
    try {
      const p = path.resolve(__dirname, '..', name);
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version) return parsed.version;
    } catch {
      /* next candidate */
    }
  }
  return '0.5.12';
}
