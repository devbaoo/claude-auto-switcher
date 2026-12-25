import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { Account, Limit, LoginInfo, readTokenFromEnvVars, tokenHint } from './core';
import { readClaudeSettingsToken } from './terminalEnv';
import type { UsageEntry } from './view';

const execFileAsync = promisify(execFile);

const LOCK_STALE_MS = 5_000;
const LOCK_TIMEOUT_MS = 10_000;

export function dataDir(): string {
  return process.env.CLAUDE_AUTO_SWITCHER_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'claude-auto-switcher');
}

// ------------------------------------------------------------------ cross-process lock & atomic I/O

const inProcessQueues = new Map<string, Promise<unknown>>();

function enqueueInProcess<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const prev = inProcessQueues.get(key) ?? Promise.resolve();
  const run = prev.then(fn);
  inProcessQueues.set(
    key,
    run.catch(() => undefined),
  );
  return run;
}

async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  return enqueueInProcess(file, async () => {
    const lockFile = `${file}.lock`;
    const owner = `${process.pid}:${crypto.randomUUID()}`;
    await fs.promises.mkdir(path.dirname(lockFile), { recursive: true });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    while (true) {
      try {
        await fs.promises.writeFile(lockFile, owner, { flag: 'wx', mode: 0o600 });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        try {
          const st = await fs.promises.stat(lockFile);
          if (Date.now() - st.mtimeMs >= LOCK_STALE_MS) {
            await fs.promises.rm(lockFile, { force: true }).catch(() => undefined);
            continue;
          }
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') continue;
        }
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${lockFile}`);
        await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 15)));
      }
    }
    try {
      return await fn();
    } finally {
      const current = await fs.promises.readFile(lockFile, 'utf8').catch(() => undefined);
      if (current === owner) await fs.promises.rm(lockFile, { force: true }).catch(() => undefined);
    }
  });
}

async function atomicWriteFile(file: string, content: string, mode = 0o600): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmp, content, { encoding: 'utf8', mode });
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(tmp, file);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY') && attempt < 3) {
          await new Promise((r) => setTimeout(r, 15));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

function fileStampSync(file: string): string {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
}

// ------------------------------------------------------------------ state.json

export interface PersistedState {
  version: 1;
  accounts: Account[];
  activeMode?: 'account' | 'login' | 'other';
  activeAccountId?: string;
  lastSwitchAt?: number;
  loginLimit?: Limit;
  loginAccount?: LoginInfo;
  noAutoLink?: string;
  nameLinkAsked?: string[];
  notSameAccount?: string[];
  usage: Record<string, UsageEntry>;
  handPick?: { id: string; until: number };
  oldLoginsAskedAt?: number;
}

function emptyState(): PersistedState {
  return {
    version: 1,
    accounts: [],
    usage: {},
  };
}

function normalizeState(raw: unknown): PersistedState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid state.json: root must be an object');
  }
  const o = raw as Partial<PersistedState>;
  return {
    version: 1,
    accounts: Array.isArray(o.accounts) ? o.accounts.map((a) => ({ ...a })) : [],
    ...(o.activeMode === 'account' || o.activeMode === 'login' || o.activeMode === 'other' ? { activeMode: o.activeMode } : {}),
    ...(typeof o.activeAccountId === 'string' && o.activeAccountId ? { activeAccountId: o.activeAccountId } : {}),
    ...(typeof o.lastSwitchAt === 'number' ? { lastSwitchAt: o.lastSwitchAt } : {}),
    ...(o.loginLimit && typeof o.loginLimit === 'object' ? { loginLimit: { ...o.loginLimit } } : {}),
    ...(o.loginAccount && typeof o.loginAccount === 'object' ? { loginAccount: { ...o.loginAccount } } : {}),
    ...(typeof o.noAutoLink === 'string' ? { noAutoLink: o.noAutoLink } : {}),
    ...(Array.isArray(o.nameLinkAsked) ? { nameLinkAsked: [...o.nameLinkAsked] } : {}),
    ...(Array.isArray(o.notSameAccount) ? { notSameAccount: [...o.notSameAccount] } : {}),
    usage: o.usage && typeof o.usage === 'object' && !Array.isArray(o.usage) ? { ...o.usage } : {},
    ...(o.handPick && typeof o.handPick === 'object' ? { handPick: { ...o.handPick } } : {}),
    ...(typeof o.oldLoginsAskedAt === 'number' ? { oldLoginsAskedAt: o.oldLoginsAskedAt } : {}),
  };
}

export class StateStore {
  private cache: PersistedState = emptyState();
  private stamp = '';

  constructor(readonly file: string = path.join(dataDir(), 'state.json')) {}

  reloadIfChanged(): boolean {
    const nextStamp = fileStampSync(this.file);
    if (nextStamp === this.stamp) return false;
    if (nextStamp === 'missing') {
      this.cache = emptyState();
      this.stamp = 'missing';
      return true;
    }
    const raw = fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '');
    this.cache = normalizeState(JSON.parse(raw));
    this.stamp = fileStampSync(this.file);
    return true;
  }

  get(): PersistedState {
    this.reloadIfChanged();
    return this.cache;
  }

  async load(): Promise<PersistedState> {
    return this.get();
  }

  async mutate<T>(fn: (state: PersistedState) => T | Promise<T>): Promise<T> {
    return withFileLock(this.file, async () => {
      this.stamp = ''; // force fresh disk read under lock
      const next = structuredClone(this.get());
      const result = await fn(next);
      const normalized = normalizeState(next);
      await atomicWriteFile(this.file, JSON.stringify(normalized, null, 2) + '\n');
      this.cache = normalized;
      this.stamp = fileStampSync(this.file);
      return result;
    });
  }
}

// ------------------------------------------------------------------ config.json

export type AfterSwitchMode = 'continue' | 'notify' | 'none';

export type DefaultEffortSetting = '' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface PluginConfig {
  autoSwitch: boolean;
  switchAtPercent: number;
  switchOnAuthError: boolean;
  switchBackWhenReset: boolean;
  afterSwitch: AfterSwitchMode;
  continuePrompt: string;
  defaultModel: string;
  defaultEffort: DefaultEffortSetting;
  checkForUpdates: boolean;
  bridgePort: number;
  switchLogins: boolean;
  useInTerminals: boolean;
  fallbackCooldownMinutes: number;
  projectsDir: string;
}

export const DEFAULT_CONFIG: PluginConfig = {
  autoSwitch: true,
  switchAtPercent: 0,
  switchOnAuthError: true,
  switchBackWhenReset: true,
  afterSwitch: 'continue',
  continuePrompt: 'Continue from where you stopped.',
  defaultModel: '',
  defaultEffort: '',
  checkForUpdates: true,
  bridgePort: 24189,
  switchLogins: true,
  useInTerminals: true,
  fallbackCooldownMinutes: 60,
  projectsDir: '',
};

const VALID_DEFAULT_EFFORTS = new Set<string>(['', 'low', 'medium', 'high', 'xhigh', 'max']);

export function normalizeConfig(raw: unknown): PluginConfig {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const pct = typeof o.switchAtPercent === 'number' && Number.isFinite(o.switchAtPercent) ? Math.max(0, Math.min(100, o.switchAtPercent)) : DEFAULT_CONFIG.switchAtPercent;
  const cooldown =
    typeof o.fallbackCooldownMinutes === 'number' && Number.isFinite(o.fallbackCooldownMinutes)
      ? Math.max(1, o.fallbackCooldownMinutes)
      : DEFAULT_CONFIG.fallbackCooldownMinutes;
  const afterSwitch: AfterSwitchMode =
    o.afterSwitch === 'none' ? 'none' : o.afterSwitch === 'notify' ? 'notify' : 'continue';
  const continuePrompt =
    typeof o.continuePrompt === 'string' && o.continuePrompt.trim()
      ? o.continuePrompt.trim()
      : DEFAULT_CONFIG.continuePrompt;
  const defaultModel = typeof o.defaultModel === 'string' ? o.defaultModel.trim() : DEFAULT_CONFIG.defaultModel;
  const rawEffort = typeof o.defaultEffort === 'string' ? o.defaultEffort.trim().toLowerCase() : '';
  const defaultEffort: DefaultEffortSetting = VALID_DEFAULT_EFFORTS.has(rawEffort)
    ? (rawEffort as DefaultEffortSetting)
    : DEFAULT_CONFIG.defaultEffort;
  return {
    autoSwitch: typeof o.autoSwitch === 'boolean' ? o.autoSwitch : DEFAULT_CONFIG.autoSwitch,
    switchAtPercent: pct,
    switchOnAuthError: typeof o.switchOnAuthError === 'boolean' ? o.switchOnAuthError : DEFAULT_CONFIG.switchOnAuthError,
    switchBackWhenReset: typeof o.switchBackWhenReset === 'boolean' ? o.switchBackWhenReset : DEFAULT_CONFIG.switchBackWhenReset,
    afterSwitch,
    continuePrompt,
    defaultModel,
    defaultEffort,
    checkForUpdates: typeof o.checkForUpdates === 'boolean' ? o.checkForUpdates : DEFAULT_CONFIG.checkForUpdates,
    bridgePort:
      typeof o.bridgePort === 'number' && Number.isInteger(o.bridgePort) && o.bridgePort >= 0 && o.bridgePort <= 65535
        ? o.bridgePort
        : DEFAULT_CONFIG.bridgePort,
    switchLogins: typeof o.switchLogins === 'boolean' ? o.switchLogins : DEFAULT_CONFIG.switchLogins,
    useInTerminals: typeof o.useInTerminals === 'boolean' ? o.useInTerminals : DEFAULT_CONFIG.useInTerminals,
    fallbackCooldownMinutes: cooldown,
    projectsDir: typeof o.projectsDir === 'string' ? o.projectsDir : DEFAULT_CONFIG.projectsDir,
  };
}

export class ConfigStore {
  private cache: PluginConfig = { ...DEFAULT_CONFIG };
  private stamp = '';

  constructor(readonly file: string = path.join(dataDir(), 'config.json')) {}

  reloadIfChanged(): boolean {
    const nextStamp = fileStampSync(this.file);
    if (nextStamp === this.stamp) return false;
    if (nextStamp === 'missing') {
      this.cache = { ...DEFAULT_CONFIG };
      this.stamp = 'missing';
      return true;
    }
    const raw = fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, '');
    this.cache = normalizeConfig(JSON.parse(raw));
    this.stamp = fileStampSync(this.file);
    return true;
  }

  get(): PluginConfig {
    this.reloadIfChanged();
    return { ...this.cache };
  }

  async load(): Promise<PluginConfig> {
    return this.get();
  }

  async update(partial: Partial<PluginConfig>): Promise<PluginConfig> {
    return withFileLock(this.file, async () => {
      this.stamp = '';
      const current = this.get();
      const next = normalizeConfig({ ...current, ...partial });
      await atomicWriteFile(this.file, JSON.stringify(next, null, 2) + '\n');
      this.cache = next;
      this.stamp = fileStampSync(this.file);
      return { ...next };
    });
  }
}

// ------------------------------------------------------------------ secrets.json (AES-256-GCM + KeyProtector)

export interface PersistedSecrets {
  tokens: Record<string, string>;
}

interface SecretEnvelope {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

export interface KeyProtector {
  wrap(key: Buffer): Promise<string>;
  unwrap(wrapped: string): Promise<Buffer>;
}

function powershellExe(): string {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

export class DpapiKeyProtector implements KeyProtector {
  async wrap(key: Buffer): Promise<string> {
    const script =
      'Add-Type -AssemblyName System.Security; ' +
      '$b=[Convert]::FromBase64String($env:CLAUDE_SWITCHER_DPAPI_IN); ' +
      '$p=[System.Security.Cryptography.ProtectedData]::Protect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Convert]::ToBase64String($p)';
    const { stdout } = await execFileAsync(
      powershellExe(),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { env: { ...process.env, CLAUDE_SWITCHER_DPAPI_IN: key.toString('base64') }, windowsHide: true },
    );
    return stdout.trim();
  }

  async unwrap(wrapped: string): Promise<Buffer> {
    const script =
      'Add-Type -AssemblyName System.Security; ' +
      '$b=[Convert]::FromBase64String($env:CLAUDE_SWITCHER_DPAPI_IN); ' +
      '$u=[System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); ' +
      '[Convert]::ToBase64String($u)';
    const { stdout } = await execFileAsync(
      powershellExe(),
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { env: { ...process.env, CLAUDE_SWITCHER_DPAPI_IN: wrapped.trim() }, windowsHide: true },
    );
    return Buffer.from(stdout.trim(), 'base64');
  }
}

export class FileKeyProtector implements KeyProtector {
  async wrap(key: Buffer): Promise<string> {
    return key.toString('base64');
  }

  async unwrap(wrapped: string): Promise<Buffer> {
    return Buffer.from(wrapped.trim(), 'base64');
  }
}

export function defaultKeyProtector(): KeyProtector {
  return process.platform === 'win32' ? new DpapiKeyProtector() : new FileKeyProtector();
}

function emptySecrets(): PersistedSecrets {
  return { tokens: {} };
}

function normalizeSecrets(raw: unknown): PersistedSecrets {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Decrypted secrets payload is not a JSON object');
  }
  const o = raw as Partial<PersistedSecrets>;
  const strRecord = (v: unknown): Record<string, string> => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, string> = {};
    for (const [k, val] of Object.entries(v)) {
      if (typeof val === 'string') out[k] = val;
    }
    return out;
  };
  return {
    tokens: strRecord(o.tokens),
  };
}

export class SecretStore {
  readonly keyFile: string;
  private cachedKey?: { stamp: string; key: Buffer };
  private cachedSecrets?: { stamp: string; data: PersistedSecrets };

  constructor(
    readonly file: string = path.join(dataDir(), 'secrets.json'),
    private readonly protector: KeyProtector = defaultKeyProtector(),
    keyFile?: string,
  ) {
    this.keyFile = keyFile ?? path.join(path.dirname(file), 'secrets.key');
  }

  private async loadExistingKey(): Promise<Buffer> {
    const stamp = fileStampSync(this.keyFile);
    if (stamp === 'missing') {
      throw new Error(`Cannot decrypt existing ${this.file}: missing key file ${this.keyFile}`);
    }
    if (this.cachedKey && this.cachedKey.stamp === stamp) return this.cachedKey.key;
    const wrapped = await fs.promises.readFile(this.keyFile, 'utf8');
    let key: Buffer;
    try {
      key = await this.protector.unwrap(wrapped);
    } catch (err) {
      throw new Error(`Cannot unwrap key in ${this.keyFile}: ${(err as Error).message}`);
    }
    if (!Buffer.isBuffer(key) || key.length !== 32) {
      throw new Error(`Invalid unwrapped key length in ${this.keyFile}: expected 32 bytes`);
    }
    this.cachedKey = { stamp, key };
    return key;
  }

  private async getOrCreateKey(): Promise<Buffer> {
    const stamp = fileStampSync(this.keyFile);
    if (stamp !== 'missing') return this.loadExistingKey();
    const key = crypto.randomBytes(32);
    const wrapped = await this.protector.wrap(key);
    await atomicWriteFile(this.keyFile, wrapped + '\n', 0o600);
    this.cachedKey = { stamp: fileStampSync(this.keyFile), key };
    return key;
  }

  private decryptEnvelope(raw: string, key: Buffer): PersistedSecrets {
    let env: SecretEnvelope;
    try {
      env = JSON.parse(raw) as SecretEnvelope;
    } catch (err) {
      throw new Error(`Corrupt ${this.file}: invalid JSON (${(err as Error).message})`);
    }
    if (!env || env.v !== 1 || env.alg !== 'aes-256-gcm' || typeof env.iv !== 'string' || typeof env.tag !== 'string' || typeof env.data !== 'string') {
      throw new Error(`Unsupported or corrupt envelope in ${this.file}`);
    }
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
      const plain = Buffer.concat([decipher.update(Buffer.from(env.data, 'base64')), decipher.final()]).toString('utf8');
      return normalizeSecrets(JSON.parse(plain));
    } catch (err) {
      throw new Error(`Failed to decrypt ${this.file}: ${(err as Error).message}`);
    }
  }

  private encryptEnvelope(secrets: PersistedSecrets, key: Buffer): string {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    const env: SecretEnvelope = {
      v: 1,
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: data.toString('base64'),
    };
    return JSON.stringify(env, null, 2) + '\n';
  }

  async read(): Promise<PersistedSecrets> {
    const stamp = fileStampSync(this.file);
    if (stamp === 'missing') {
      this.cachedSecrets = { stamp: 'missing', data: emptySecrets() };
      return emptySecrets();
    }
    if (this.cachedSecrets && this.cachedSecrets.stamp === stamp) {
      return {
        tokens: { ...this.cachedSecrets.data.tokens },
      };
    }
    const raw = await fs.promises.readFile(this.file, 'utf8');
    const key = await this.loadExistingKey();
    const secrets = this.decryptEnvelope(raw, key);
    this.cachedSecrets = { stamp: fileStampSync(this.file), data: secrets };
    return { tokens: { ...secrets.tokens } };
  }

  async mutate<T>(fn: (secrets: PersistedSecrets) => T | Promise<T>): Promise<T> {
    return withFileLock(this.file, async () => {
      const exists = fileStampSync(this.file) !== 'missing';
      // Invariant: if secrets.json exists, loadExistingKey + decryptEnvelope MUST succeed; never overwrite or regenerate key.
      const key = exists ? await this.loadExistingKey() : await this.getOrCreateKey();
      const secrets = exists ? this.decryptEnvelope(await fs.promises.readFile(this.file, 'utf8'), key) : emptySecrets();
      const result = await fn(secrets);
      const normalized = normalizeSecrets(secrets);
      await atomicWriteFile(this.file, this.encryptEnvelope(normalized, key), 0o600);
      this.cachedSecrets = { stamp: fileStampSync(this.file), data: normalized };
      return result;
    });
  }

  async getToken(id: string): Promise<string | undefined> {
    return (await this.read()).tokens[id];
  }

  async setToken(id: string, token: string): Promise<void> {
    await this.mutate((s) => {
      s.tokens[id] = token;
    });
  }

  async deleteToken(id: string): Promise<void> {
    await this.mutate((s) => {
      delete s.tokens[id];
    });
  }
}

// ------------------------------------------------------------------ AccountStore

export interface Disposable {
  dispose(): void;
}

export class AccountStore implements Disposable {
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly state: StateStore = new StateStore(),
    readonly secrets: SecretStore = new SecretStore(),
  ) {}

  readonly onDidChange = (listener: () => void): Disposable => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };

  dispose(): void {
    this.listeners.clear();
  }

  private emitChange(): void {
    for (const fn of this.listeners) fn();
  }

  list(): Account[] {
    return this.state.get().accounts.map((a) => ({ ...a }));
  }

  get(id: string): Account | undefined {
    return this.list().find((a) => a.id === id);
  }

  getToken(id: string): Promise<string | undefined> {
    return this.secrets.getToken(id);
  }

  async findByToken(token: string | undefined): Promise<Account | undefined> {
    if (!token) return undefined;
    const all = await this.secrets.read();
    for (const a of this.list()) {
      if (all.tokens[a.id] === token) return a;
    }
    return undefined;
  }

  async add(label: string, token: string | undefined, init: { id?: string; usageLogin?: Account['usageLogin'] } = {}): Promise<Account> {
    const account: Account = {
      id: init.id ?? crypto.randomUUID(),
      label,
      enabled: true,
      tokenHint: token ? tokenHint(token) : '',
      addedAt: Date.now(),
      ...(init.usageLogin ? { usageLogin: init.usageLogin } : {}),
    };
    await this.state.mutate(async (s) => {
      if (token) await this.secrets.setToken(account.id, token);
      s.accounts.push(account);
    });
    this.emitChange();
    return account;
  }

  async setToken(id: string, token: string): Promise<void> {
    const found = await this.state.mutate(async (s) => {
      const a = s.accounts.find((x) => x.id === id);
      if (!a) return false;
      await this.secrets.setToken(id, token);
      a.tokenHint = tokenHint(token);
      delete a.authFailedAt;
      delete a.authError;
      return true;
    });
    if (found) this.emitChange();
  }

  async update(id: string, patch: (a: Account) => void): Promise<void> {
    const found = await this.state.mutate((s) => {
      const a = s.accounts.find((x) => x.id === id);
      if (!a) return false;
      patch(a);
      return true;
    });
    if (found) this.emitChange();
  }

  async remove(id: string): Promise<void> {
    await this.state.mutate(async (s) => {
      const i = s.accounts.findIndex((x) => x.id === id);
      if (i >= 0) s.accounts.splice(i, 1);
      if (s.activeAccountId === id) {
        delete s.activeAccountId;
        if (s.activeMode === 'account') s.activeMode = 'other';
      }
      await this.secrets.deleteToken(id);
    });
    this.emitChange();
  }

  async move(id: string, delta: number): Promise<void> {
    const moved = await this.state.mutate((s) => {
      const i = s.accounts.findIndex((x) => x.id === id);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= s.accounts.length) return false;
      [s.accounts[i], s.accounts[j]] = [s.accounts[j], s.accounts[i]];
      return true;
    });
    if (moved) this.emitChange();
  }

  async setLoginAccount(id: string | undefined): Promise<void> {
    await this.state.mutate((s) => {
      for (const a of s.accounts) {
        if (a.id === id) a.login = true;
        else delete a.login;
      }
    });
    this.emitChange();
  }

  async moveTo(id: string, index: number): Promise<void> {
    const moved = await this.state.mutate((s) => {
      const i = s.accounts.findIndex((x) => x.id === id);
      if (i < 0) return false;
      const [a] = s.accounts.splice(i, 1);
      s.accounts.splice(Math.max(0, Math.min(index, s.accounts.length)), 0, a);
      return true;
    });
    if (moved) this.emitChange();
  }
}

// ------------------------------------------------------------------ first-run migration from VS Code

export interface MigrationOptions {
  dataDir?: string;
  vsCodeGlobalStorageDir?: string;
  vsCodeSettingsFile?: string;
  claudeConfigDir?: string;
  homeDir?: string;
  configStore?: ConfigStore;
}

export interface MigrationResult {
  migrated: boolean;
  copiedUsageLogins: number;
  importedConfig: boolean;
  detectedToken?: string;
}

function defaultVsCodeUserDir(home: string): string {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Code', 'User');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Code', 'User');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Code', 'User');
}

/** Strips // and /* *\/ comments and trailing commas for best-effort read-only import of VS Code settings.json. */
function parseJsoncBestEffort(raw: string): Record<string, unknown> | undefined {
  const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  try {
    const direct = JSON.parse(clean);
    return direct && typeof direct === 'object' && !Array.isArray(direct) ? (direct as Record<string, unknown>) : undefined;
  } catch {
    /* try comment/trailing-comma stripping for VS Code settings.json */
  }
  let stripped = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    const n = clean[i + 1];
    if (inStr) {
      stripped += c;
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      stripped += c;
    } else if (c === '/' && n === '/') {
      while (i < clean.length && clean[i] !== '\n') i++;
      stripped += '\n';
    } else if (c === '/' && n === '*') {
      i += 2;
      while (i < clean.length && !(clean[i] === '*' && clean[i + 1] === '/')) i++;
      i++;
    } else {
      stripped += c;
    }
  }
  stripped = stripped.replace(/,\s*([}\]])/g, '$1');
  try {
    const parsed = JSON.parse(stripped);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function copyDirNonDestructive(src: string, dst: string): Promise<number> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(src, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }
  await fs.promises.mkdir(dst, { recursive: true });
  let count = 0;
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      count += await copyDirNonDestructive(s, d);
    } else if (entry.isFile()) {
      try {
        await fs.promises.copyFile(s, d, fs.constants.COPYFILE_EXCL);
        count++;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    }
  }
  return count;
}

const CONFIG_KEYS: Array<keyof PluginConfig> = [
  'autoSwitch',
  'switchAtPercent',
  'switchOnAuthError',
  'switchBackWhenReset',
  'afterSwitch',
  'switchLogins',
  'useInTerminals',
  'fallbackCooldownMinutes',
  'projectsDir',
];

/**
 * Non-destructive first-run migration from VS Code storage/settings into Antigravity plugin_data.
 * Runs only when `<dataDir>/state.json` does not exist yet.
 */
export async function migrateFromVsCodeIfNeeded(options: MigrationOptions = {}): Promise<MigrationResult> {
  const dir = options.dataDir ?? dataDir();
  const home = options.homeDir ?? os.homedir();
  const stateFile = path.join(dir, 'state.json');
  if (fs.existsSync(stateFile)) {
    return { migrated: false, copiedUsageLogins: 0, importedConfig: false };
  }

  const userDir = defaultVsCodeUserDir(home);
  const vsGlobal = options.vsCodeGlobalStorageDir ?? path.join(userDir, 'globalStorage', 'phamhieus.claude-auto-switcher');
  const vsSettingsFile = options.vsCodeSettingsFile ?? path.join(userDir, 'settings.json');

  const copiedUsageLogins = await copyDirNonDestructive(path.join(vsGlobal, 'usage-logins'), path.join(dir, 'usage-logins'));

  let claudeToken: string | undefined;
  try {
    claudeToken = readClaudeSettingsToken(options.claudeConfigDir, home);
  } catch {
    /* ignore malformed ~/.claude/settings.json during discovery */
  }

  let vsSettings: Record<string, unknown> | undefined;
  try {
    vsSettings = parseJsoncBestEffort(await fs.promises.readFile(vsSettingsFile, 'utf8'));
  } catch {
    /* no VS Code settings.json */
  }

  const vsToken = vsSettings ? readTokenFromEnvVars(vsSettings['claudeCode.environmentVariables']) : undefined;
  const detectedToken = claudeToken ?? vsToken;

  let importedConfig = false;
  const configStore = options.configStore ?? new ConfigStore(path.join(dir, 'config.json'));
  if (!fs.existsSync(configStore.file) && vsSettings) {
    const partial: Partial<PluginConfig> = {};
    let hasAny = false;
    for (const k of CONFIG_KEYS) {
      const val = vsSettings[`claudeAccounts.${k}`];
      if (val !== undefined) {
        (partial as Record<string, unknown>)[k] = val;
        hasAny = true;
      }
    }
    if (hasAny) {
      await configStore.update(partial);
      importedConfig = true;
    }
  }

  return {
    migrated: true,
    copiedUsageLogins,
    importedConfig,
    ...(detectedToken ? { detectedToken } : {}),
  };
}
