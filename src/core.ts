// Pure logic with no dependency on the vscode module, so it can be unit-tested with plain Node.

import * as path from 'path';

export const TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';

export interface Account {
  id: string;
  label: string;
  enabled: boolean;
  /**
   * Last characters of the token, for display only. The token itself lives in SecretStorage. Empty for an account added
   * with `claude auth login` only: it is used through its saved login (usageLogin), moved into /login.
   */
  tokenHint: string;
  addedAt: number;
  /** Epoch ms until which the account is out of usage. */
  limitedUntil?: number;
  /** rateLimitType reported by Claude Code, e.g. five_hour, seven_day. */
  limitType?: string;
  /** Set when Claude Code reported the token as rejected. */
  authFailedAt?: number;
  authError?: string;
  /** The same Claude account as Claude Code's own login (/login): a usage limit on one counts for both. At most one account. */
  login?: boolean;
  /**
   * Signed in with `claude auth login` in a Claude Code config folder of its own: its usage is read there with /usage,
   * which costs no quota, and the login is moved into Claude Code's own login (/login) to use the account with Remote
   * Control (see moveLoginTo). email: the account that login signs in to, as Claude Code reported it; uuid: its Claude
   * account id, from the saved login. remote: whether the login may go into /login (see loginCanMove).
   */
  usageLogin?: { email?: string; uuid?: string; remote?: boolean };
}

/** A usage limit: until when (epoch ms), and the rateLimitType when Claude Code reported one. */
export interface Limit {
  until: number;
  type?: string;
}

export interface EnvVar {
  name: string;
  value: string;
}

export type TranscriptEvent =
  | {
      kind: 'rate_limit';
      uuid?: string;
      /** Working directory of the Claude session that wrote the line. */
      cwd?: string;
      timestamp: number;
      /** Epoch ms. Missing when Claude Code did not report a reset time. */
      resetsAt?: number;
      limitType?: string;
      text: string;
    }
  | { kind: 'auth'; uuid?: string; cwd?: string; timestamp: number; text: string };

// ---------- tokens and the claudeCode.environmentVariables setting ----------

/** Removes whitespace (terminals wrap long tokens across lines) and surrounding quotes. */
export function normalizeToken(raw: string): string {
  return raw.replace(/\s+/g, '').replace(/^['"]+|['"]+$/g, '');
}

export function isPlausibleToken(token: string): boolean {
  return /^sk-ant-[A-Za-z0-9_-]{20,}$/.test(token);
}

export function tokenHint(token: string): string {
  return '…' + token.slice(-4);
}

function isEnvVar(v: unknown): v is EnvVar {
  return !!v && typeof v === 'object' && typeof (v as EnvVar).name === 'string';
}

/** The token the Claude extension will pass to new sessions (the last entry wins). */
export function readTokenFromEnvVars(vars: unknown): string | undefined {
  if (!Array.isArray(vars)) return undefined;
  for (let i = vars.length - 1; i >= 0; i--) {
    const v = vars[i];
    if (isEnvVar(v) && v.name === TOKEN_VAR && typeof v.value === 'string' && v.value) return v.value;
  }
  return undefined;
}

export function readEnvVar(vars: unknown, name: string): string | undefined {
  if (!Array.isArray(vars)) return undefined;
  for (let i = vars.length - 1; i >= 0; i--) {
    const v = vars[i];
    if (isEnvVar(v) && v.name === name && typeof v.value === 'string') return v.value;
  }
  return undefined;
}

/** Returns a copy of the setting with the token entry replaced (or added). Other variables are kept as they are. */
export function withToken(vars: unknown, token: string): EnvVar[] {
  const list = Array.isArray(vars) ? vars.filter(isEnvVar) : [];
  const out: EnvVar[] = [];
  let placed = false;
  for (const v of list) {
    if (v.name === TOKEN_VAR) {
      if (!placed) {
        out.push({ ...v, value: token });
        placed = true;
      }
      continue; // drop duplicate token entries
    }
    out.push(v);
  }
  if (!placed) out.push({ name: TOKEN_VAR, value: token });
  return out;
}

/**
 * Returns a copy of the setting without any token entry. Other variables are kept as they are. With no token set,
 * Claude Code falls back to its own login (/login), which, unlike a setup-token token, can start Remote Control.
 */
export function withoutToken(vars: unknown): EnvVar[] {
  return (Array.isArray(vars) ? vars.filter(isEnvVar) : []).filter((v) => v.name !== TOKEN_VAR);
}

// ---------- claude setup-token ----------

/**
 * The token `claude setup-token` shows when it succeeds, read from the lines of its screen. It sits between
 * "Your OAuth token (valid for …):" and "Store this token securely…", wrapped over several lines if the screen is narrow.
 */
export function findSetupToken(lines: string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('Your OAuth token')) continue;
    let text = '';
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].includes('Store this token')) {
        const token = text.replace(/\s+/g, '');
        return isPlausibleToken(token) ? token : undefined;
      }
      text += lines[j];
    }
    return undefined;
  }
  return undefined;
}

/** The sign-in address that `claude setup-token` handed to the BROWSER program (Windows passes it in quotes). */
export function parseSignInUrl(raw: string): string | undefined {
  const s = raw.trim().replace(/^"(.*)"$/, '$1');
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return undefined;
  }
  // No state means the address was cut short.
  return url.protocol === 'https:' && url.searchParams.get('state') ? s : undefined;
}

export function redactTokens(text: string): string {
  return text.replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-…');
}

/** The last line of a screen that reads like an error, to tell the user why sign-in failed. */
export function lastErrorLine(screen: string): string | undefined {
  const lines = screen
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/error|fail|denied|not permit|refused|invalid|not recognized|unable|cannot|not found/i.test(lines[i])) return lines[i];
  }
  return undefined;
}

// ---------- account state ----------

export function isLimited(a: Account, now: number): boolean {
  return a.limitedUntil !== undefined && a.limitedUntil > now;
}

export function isAvailable(a: Account, now: number): boolean {
  return a.enabled && !isLimited(a, now) && a.authFailedAt === undefined && canSignIn(a);
}

/** Whether the account has a token. Without one, it is used through its saved login only. */
export function hasToken(a: Pick<Account, 'tokenHint'>): boolean {
  return !!a.tokenHint;
}

/**
 * Whether the account has something to sign in with: a token, a saved login, or the link to /login. An account added
 * with a login only has nothing left once that login stops working, until it is signed in to again.
 */
export function canSignIn(a: Account): boolean {
  return hasToken(a) || !!a.usageLogin || !!a.login;
}

/**
 * Whether switching to the account may move its saved login into Claude Code's own login (/login), which replaces the
 * login /login has. usageLogin.remote says so once set: true where the login was saved for Remote Control, false where
 * the user keeps it for usage checks only. Unset, the login was saved by 0.5.3 or 0.5.4, only to check usage, and the
 * account switches with its token until the user agrees (see oldUsageLogins). An account without a token was added
 * with its login, to be used through it.
 */
export function loginCanMove(a: Pick<Account, 'tokenHint' | 'usageLogin'>): boolean {
  if (!a.usageLogin) return false;
  return a.usageLogin.remote ?? !hasToken(a);
}

/** The accounts with a login saved by 0.5.3 or 0.5.4, only to check usage, not yet asked about (see loginCanMove). */
export function oldUsageLogins(accounts: Account[]): Account[] {
  return accounts.filter((a) => a.usageLogin && a.usageLogin.remote === undefined && hasToken(a));
}

export type Health = 'ready' | 'limited' | 'rejected' | 'disabled';

/** The one state an account is shown in, most serious first. */
export function health(a: Account, now: number): Health {
  if (a.authFailedAt !== undefined) return 'rejected';
  if (!a.enabled) return 'disabled';
  if (isLimited(a, now)) return 'limited';
  return 'ready';
}

/**
 * The first available account after the current one in list order (step -1: before it), wrapping around, that accept
 * also takes. Without a current account it starts at the first account (step -1: the last).
 */
export function pickNext(
  accounts: Account[],
  currentId: string | undefined,
  now: number,
  step: 1 | -1 = 1,
  accept: (a: Account) => boolean = () => true,
): Account | undefined {
  const n = accounts.length;
  let start = accounts.findIndex((a) => a.id === currentId);
  if (start < 0) start = step > 0 ? -1 : n;
  for (let k = 1; k <= n; k++) {
    const a = accounts[(((start + step * k) % n) + n) % n];
    if (a.id !== currentId && isAvailable(a, now) && accept(a)) return a;
  }
  return undefined;
}

/**
 * The limit that keeps Claude Code's own login out of usage: the one its sessions reported, or the one of the account
 * linked to it (the same Claude account), whichever ends later. Undefined when neither is still running.
 */
export function loginBlock(own: Limit | undefined, linked: Account | undefined, now: number): Limit | undefined {
  const fromLinked: Limit | undefined = linked?.limitedUntil !== undefined ? { until: linked.limitedUntil, type: linked.limitType } : undefined;
  let best: Limit | undefined;
  for (const l of [own, fromLinked]) {
    if (l && l.until > now && (!best || l.until > best.until)) best = l;
  }
  return best;
}

// ---------- Claude Code's own login (/login) ----------

/** The Claude account Claude Code's own login (/login) signs in to, as Claude Code records it in its global config. */
export interface LoginInfo {
  /** accountUuid: tells one Claude account from another. */
  uuid: string;
  email?: string;
  /** displayName: what the account asks Claude to call it. */
  name?: string;
  fullName?: string;
}

/** Claude Code's global config: .claude.json in CLAUDE_CONFIG_DIR when that is set, otherwise in the home folder. */
export function claudeConfigFile(configDir: string | undefined, home: string): string {
  return path.join(configDir || home, '.claude.json');
}

/**
 * Reads the /login account (oauthAccount) from the text of Claude Code's global config. Returns null when the config
 * has no signed-in account, and undefined when the text is not JSON (for example, read while Claude Code was writing it).
 */
export function parseLoginInfo(text: string): LoginInfo | null | undefined {
  let o: any;
  try {
    o = JSON.parse(text);
  } catch {
    return undefined;
  }
  const a = o && typeof o === 'object' ? o.oauthAccount : undefined;
  if (!a || typeof a !== 'object' || typeof a.accountUuid !== 'string' || !a.accountUuid) return null;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  return { uuid: a.accountUuid, email: str(a.emailAddress), name: str(a.displayName), fullName: str(a.fullName) };
}

/**
 * The one account named with one of these names (case and surrounding spaces ignored). Undefined when none or several
 * match. An email is unique to an account; a person's name is not, so link on a name only once the user confirms it.
 */
export function accountForName(accounts: Account[], names: Array<string | undefined>): Account | undefined {
  const wanted = new Set(names.map((n) => n?.trim().toLowerCase()).filter((n): n is string => !!n));
  if (!wanted.size) return undefined;
  const matches = accounts.filter((a) => wanted.has(a.label.trim().toLowerCase()));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Whether an account's name is this name or email, the way accountForName compares them (case and surrounding spaces ignored). */
export function sameName(name: string, label: string): boolean {
  return name.trim().toLowerCase() === label.trim().toLowerCase();
}

/** The other account (not exceptId) already named with this name, the way sameName compares them. Undefined for an empty name. */
export function nameTakenBy(accounts: Account[], label: string, exceptId?: string): Account | undefined {
  return label.trim() ? accounts.find((a) => a.id !== exceptId && sameName(label, a.label)) : undefined;
}

/** The default name of a new account: "Account N" for the next N, skipping names already in use. */
export function freeDefaultName(accounts: Account[]): string {
  for (let n = accounts.length + 1; ; n++) {
    const name = `Account ${n}`;
    if (!nameTakenBy(accounts, name)) return name;
  }
}

/**
 * Whether a name is a plain email: letters, digits and . _ + - before the @. Such a name can be filled in on the sign-in
 * page, and passed on a command line through cmd.exe as it is.
 */
export function isPlainEmail(name: string): boolean {
  return /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(name.trim());
}

/** The one account named with this email (case and spaces ignored), to link it to the login. Undefined when none or several. */
export function accountForEmail(accounts: Account[], email: string | undefined): Account | undefined {
  return accountForName(accounts, [email]);
}

/** The enabled, rate-limited account whose limit resets first. */
export function earliestReset(accounts: Account[], now: number): Account | undefined {
  let best: Account | undefined;
  for (const a of accounts) {
    if (!a.enabled || a.authFailedAt !== undefined || !isLimited(a, now)) continue;
    if (!best || a.limitedUntil! < best.limitedUntil!) best = a;
  }
  return best;
}

// ---------- transcript parsing ----------

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
      .join(' ')
      .trim();
  }
  return '';
}

function toMs(epoch: unknown): number | undefined {
  const n = Number(epoch);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n > 1e12 ? n : n * 1000; // Claude Code reports seconds
}

/**
 * Reads one line of a Claude Code transcript (~/.claude/projects/**\/*.jsonl) and returns an event
 * when the line is an API error saying the usage limit was reached or the token was rejected.
 */
export function parseTranscriptLine(line: string): TranscriptEvent | undefined {
  if (!line.includes('"rate_limit"') && !line.includes('"authentication_failed"')) return undefined;
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!o || typeof o !== 'object' || o.isApiErrorMessage !== true) return undefined;
  const timestamp = Date.parse(o.timestamp);
  if (Number.isNaN(timestamp)) return undefined;
  const text = extractText(o.message?.content);
  const uuid = typeof o.uuid === 'string' ? o.uuid : undefined;
  const cwd = typeof o.cwd === 'string' ? o.cwd : undefined;

  if (o.error === 'rate_limit') {
    const q = o.quotaLimits ?? o.apiErrorParams?.rate_limit_info;
    const usageLimit = q?.status === 'rejected' || o.apiError === 'usage_limit_reached' || /hit your .*limit/i.test(text);
    if (!usageLimit) return undefined; // a short-lived 429, not an exhausted quota
    return {
      kind: 'rate_limit',
      uuid,
      cwd,
      timestamp,
      resetsAt: toMs(q?.resetsAt),
      limitType: typeof q?.rateLimitType === 'string' ? q.rateLimitType : undefined,
      text,
    };
  }
  if (o.error === 'authentication_failed') {
    // "Not logged in" means the session got no token at all, which says nothing about the stored token.
    if (/not logged in/i.test(text)) return undefined;
    return { kind: 'auth', uuid, cwd, timestamp, text };
  }
  return undefined;
}

// ---------- Claude Code's saved login (.credentials.json) ----------

/** The scope Remote Control needs. A setup-token token lacks it; a login made with /login or `claude auth login` has it. */
export const SESSIONS_SCOPE = 'user:sessions:claude_code';

/** A Claude subscription login as Claude Code saves it (claudeAiOauth in .credentials.json): what it takes to sign in again. */
export interface StoredLogin {
  refreshToken: string;
  /** The scopes the refresh token was issued with. Claude Code needs them to sign in from it. */
  scopes: string[];
  accountUuid?: string;
  organizationUuid?: string;
  subscriptionType?: string;
}

/**
 * Where Claude Code saves its login in a config folder when it keeps it in a file, as on Windows and Linux:
 * <CLAUDE_CONFIG_DIR>/.credentials.json, else ~/.claude/.credentials.json. On macOS it uses the Keychain instead.
 */
export function credentialsFile(configDir: string | undefined, home: string): string {
  return path.join(configDir || path.join(home, '.claude'), '.credentials.json');
}

/**
 * The subscription login in the text of .credentials.json. null: none in it (signed out, or an API key login);
 * undefined: not JSON, for example caught while Claude Code writes it.
 */
export function parseStoredLogin(text: string): StoredLogin | null | undefined {
  let o: any;
  try {
    o = JSON.parse(text);
  } catch {
    return undefined;
  }
  const c = o?.claudeAiOauth;
  if (!c || typeof c !== 'object' || typeof c.refreshToken !== 'string' || !c.refreshToken) return null;
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  const scopes = Array.isArray(c.scopes) ? c.scopes.filter((s: unknown): s is string => typeof s === 'string' && !!s) : [];
  return {
    refreshToken: c.refreshToken,
    scopes,
    accountUuid: str(c.accountUuid),
    organizationUuid: str(c.organizationUuid),
    subscriptionType: str(c.subscriptionType),
  };
}

// ---------- Claude Code's session tabs ----------

/** The title Claude Code gives a tab whose session has no title yet, such as a new session, or one it has not loaded yet. */
export const UNTITLED_TAB = 'Claude Code';

/**
 * Whether a reopened tab, titled `reopened`, is the session that was closed as `name`. Claude Code titles a reopened
 * tab "Claude Code" until it has the session's title, and cuts a long title with "…".
 */
export function sameTabSession(reopened: string, name: string): boolean {
  if (reopened === name || reopened === UNTITLED_TAB) return true;
  const cut = (s: string) => (s.endsWith('…') ? s.slice(0, -1) : undefined);
  const a = cut(reopened);
  const b = cut(name);
  return (a !== undefined && name.startsWith(a)) || (b !== undefined && reopened.startsWith(b));
}

// ---------- formatting ----------

const pad = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "12:10" today, "Nov 23, 07:00" on another day. */
export function formatTime(ms: number, now: number): string {
  const d = new Date(ms);
  const t = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return new Date(now).toDateString() === d.toDateString() ? t : `${MONTHS[d.getMonth()]} ${d.getDate()}, ${t}`;
}

export function limitLabel(type: string | undefined, text?: string): string {
  switch (type) {
    case 'five_hour':
      return '5-hour limit';
    case 'seven_day':
      return 'weekly limit';
    case 'seven_day_opus':
      return 'weekly Opus limit';
    case 'seven_day_sonnet':
      return 'weekly Sonnet limit';
  }
  if (text && /session limit/i.test(text)) return 'session limit';
  if (text && /weekly/i.test(text)) return 'weekly limit';
  if (text && /5-hour/i.test(text)) return '5-hour limit';
  return 'usage limit';
}

// ---------- usage, as Claude Code reports it (claude -p --output-format stream-json --verbose) ----------

export interface UsageWindow {
  /** five_hour or seven_day */
  key: string;
  /** How much of the window is used, 0–100. */
  percent: number;
  /** Epoch ms when the window resets, when known. */
  resetsAt?: number;
}

export type ProbeOutcome = { ok: true; windows: UsageWindow[] } | { ok: false; error: string };

/** One account's usage reading, as kept after a check. */
export interface QuotaReading {
  windows?: UsageWindow[];
  /** When windows was read (epoch ms). */
  fetchedAt?: number;
}

/** How far apart two readings may be to compare them: the checks of one refresh finish within this. */
export const SAME_QUOTA_MAX_GAP_MS = 3 * 60 * 1000;

/**
 * Whether two accounts' readings look like one Claude account's, two tokens sharing one quota. Claude Code cannot
 * tell which account a setup-token token belongs to, so this is a guess: read within SAME_QUOTA_MAX_GAP_MS of each
 * other, with the same reset time and the same percent used (within 1 point) in both the 5-hour and the weekly
 * window, and some usage in one of them. Without usage it cannot tell: usage checks start the windows of idle accounts
 * together, so different unused accounts get the same reset times.
 */
export function sameQuota(a: QuotaReading | undefined, b: QuotaReading | undefined, now: number): boolean {
  if (!a?.windows || !b?.windows || a.fetchedAt === undefined || b.fetchedAt === undefined) return false;
  if (Math.abs(a.fetchedAt - b.fetchedAt) > SAME_QUOTA_MAX_GAP_MS) return false;
  let used = false;
  for (const key of ['five_hour', 'seven_day']) {
    const x = a.windows.find((w) => w.key === key);
    const y = b.windows.find((w) => w.key === key);
    if (x?.resetsAt === undefined || y?.resetsAt === undefined || x.resetsAt <= now || x.resetsAt !== y.resetsAt) return false;
    if (Math.abs(x.percent - y.percent) > 1) return false;
    if (Math.max(x.percent, y.percent) >= 1) used = true;
  }
  return used;
}

/**
 * Reads what `claude -p --output-format stream-json --verbose` printed for one short request. Claude Code reports
 * the plan windows it read from the answer's anthropic-ratelimit-unified-* headers in a rate_limit_event line:
 * rate_limit_info.unifiedWindows.{five_hour, seven_day} = { utilization: 0–1, resetsAt: epoch seconds }. Without
 * unifiedWindows, rate_limit_info itself describes the one window closest to its limit (rateLimitType). A request
 * refused for a usage limit still has the event. Returns undefined when Claude Code printed neither the event nor
 * a result, so the caller can explain from stderr.
 */
export function parseProbeOutput(stdout: string): ProbeOutcome | undefined {
  let info: any;
  let result: any;
  let apiError: string | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.trimStart().startsWith('{')) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o?.type === 'rate_limit_event' && o.rate_limit_info && typeof o.rate_limit_info === 'object') info = o.rate_limit_info;
    else if (o?.type === 'assistant' && typeof o.error === 'string') apiError = o.error;
    else if (o?.type === 'result') result = o;
  }
  if (!info && !result) return undefined;
  const windows = info ? probeWindows(info) : [];
  if (windows.length) return { ok: true, windows };
  const text = typeof result?.result === 'string' ? result.result.trim() : '';
  if ((apiError === 'authentication_failed' || result?.api_error_status === 401) && !/not logged in/i.test(text)) {
    return { ok: false, error: 'Anthropic rejected this token' };
  }
  if (result?.is_error && text) return { ok: false, error: `Claude Code: ${redactTokens(text).slice(0, 150)}` };
  return { ok: false, error: 'Claude Code reported no usage for this account' };
}

function probeWindows(info: any): UsageWindow[] {
  const unified = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows : {};
  const out: UsageWindow[] = [];
  for (const key of ['five_hour', 'seven_day']) {
    let w = unified[key];
    if (!w && info.rateLimitType === key) {
      w = { utilization: info.utilization ?? (info.status === 'rejected' ? 1 : undefined), resetsAt: info.resetsAt };
    }
    if (!w || typeof w.utilization !== 'number' || !Number.isFinite(w.utilization)) continue;
    out.push({ key, percent: Math.max(0, Math.min(100, w.utilization * 100)), resetsAt: toMs(w.resetsAt) });
  }
  return out;
}

// ---------- usage, as Claude Code's /usage prints it (claude -p "/usage" --output-format json) ----------

export type UsageCommandOutcome = { ok: true; windows: UsageWindow[] } | { ok: false; error: string; signedOut?: boolean };

/**
 * Reads what `claude -p "/usage" --output-format json` printed: one result object whose text has a line per window, such as
 * "Current session: 7% used · resets Dec 8, 1am (Asia/Ho_Chi_Minh)". /usage runs inside Claude Code and asks no model. Without
 * a Claude subscription login it prints the session's cost instead ("Total cost: …"): signedOut. Returns undefined when
 * Claude Code printed no result, so the caller can explain from stderr.
 */
export function parseUsageCommand(stdout: string, now: number): UsageCommandOutcome | undefined {
  let o: any;
  for (const text of [stdout, ...stdout.split('\n').reverse()]) {
    try {
      o = JSON.parse(text);
      if (o && typeof o === 'object' && o.type === 'result') break;
    } catch {
      /* not this one */
    }
    o = undefined;
  }
  if (!o) return undefined;
  const text: string = typeof o.result === 'string' ? o.result : '';
  // Older versions of Claude Code send "/usage" to the model as a prompt.
  if (o.local_command !== 'usage') return { ok: false, error: 'This version of Claude Code cannot run /usage with -p: update Claude Code' };
  const windows: UsageWindow[] = [];
  for (const raw of text.split('\n')) {
    const m = /^\s*(.+?):\s*(\d+(?:\.\d+)?)% used(?:\s*·\s*resets\s+(.+?))?\s*$/.exec(raw);
    const key = m && usageCommandKey(m[1]);
    if (!m || !key || windows.some((w) => w.key === key)) continue;
    windows.push({ key, percent: Math.max(0, Math.min(100, Number(m[2]))), resetsAt: m[3] ? parseResetTime(m[3], now) : undefined });
  }
  if (windows.length) return { ok: true, windows };
  if (/^\s*Total cost:/m.test(text)) return { ok: false, error: 'Not signed in to a Claude subscription', signedOut: true };
  const why = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !/^You are currently using/i.test(l));
  return { ok: false, error: why ? `Claude Code: ${redactTokens(why).slice(0, 150)}` : 'Claude Code showed no usage windows' };
}

/** The window a /usage line names. Other models' weekly lines ("Current week (Haiku)") are left out. */
function usageCommandKey(title: string): string | undefined {
  const t = title.trim().toLowerCase();
  if (t === 'current session') return 'five_hour';
  const week = /^current week \((.+)\)$/.exec(t);
  if (!week) return undefined;
  if (week[1] === 'all models') return 'seven_day';
  if (/\bsonnet\b/.test(week[1])) return 'seven_day_sonnet';
  if (/\bopus\b/.test(week[1])) return 'seven_day_opus';
  return undefined;
}

/**
 * A reset time as /usage prints it: "Dec 8, 1am (Asia/Ho_Chi_Minh)", "Jan 2, 2027, 4:30pm (UTC)", or a time alone.
 * Claude Code prints it in the system time zone, named in brackets, and adds the year only when it is not this year.
 * A time alone is the next one to come. Returns epoch ms, or undefined when the text is not a time.
 */
export function parseResetTime(text: string, now: number): number | undefined {
  const m = /^(?:([A-Za-z]{3}) (\d{1,2}),\s*(?:(\d{4}),\s*)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*(?:\(([^)]+)\))?$/i.exec(text.trim());
  if (!m) return undefined;
  const month = m[1] ? MONTHS.findIndex((x) => x.toLowerCase() === m[1].toLowerCase()) : -1;
  if (m[1] && month < 0) return undefined;
  const hour = (Number(m[4]) % 12) + (m[6].toLowerCase() === 'pm' ? 12 : 0);
  const minute = m[5] ? Number(m[5]) : 0;
  let zone: string | undefined = m[7]?.trim();
  try {
    if (zone) new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    zone = undefined; // not a time zone this Node knows: read it as local time
  }
  const today = zonedParts(now, zone);
  const at = (y: number, mo: number, d: number) => zonedTime(y, mo, d, hour, minute, zone);
  if (month >= 0) return at(m[3] ? Number(m[3]) : today.year, month, Number(m[2]));
  const t = at(today.year, today.month, today.day);
  return t > now ? t : at(today.year, today.month, today.day + 1);
}

/** Year, month (0–11), day, hour, minute and second of an instant in a time zone (local time without one). */
function zonedParts(ms: number, zone: string | undefined) {
  if (!zone) {
    const d = new Date(ms);
    return { year: d.getFullYear(), month: d.getMonth(), day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds() };
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get('year'), month: get('month') - 1, day: get('day'), hour: get('hour'), minute: get('minute'), second: get('second') };
}

/** Epoch ms of a wall-clock time in a time zone (local time without one). Day may run past the month's end. */
function zonedTime(year: number, month: number, day: number, hour: number, minute: number, zone: string | undefined): number {
  if (!zone) return new Date(year, month, day, hour, minute).getTime();
  const wall = Date.UTC(year, month, day, hour, minute);
  const offset = (ms: number) => {
    const p = zonedParts(ms, zone);
    return Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
  };
  // Twice, for a time near a change of the zone's offset (daylight saving time).
  const first = wall - offset(wall);
  return wall - offset(first);
}

export function usageLabel(key: string): string {
  switch (key) {
    case 'five_hour':
      return '5-hour';
    case 'seven_day':
      return 'Weekly';
    case 'seven_day_opus':
      return 'Opus weekly';
    case 'seven_day_sonnet':
      return 'Sonnet weekly';
  }
  return key;
}

/** "45m", "2h 10m", "3d 4h": a time left, to the minute and at least 1m. Matches the countdowns in the view. */
export function formatDuration(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60000));
  if (m < 60) return `${m}m`;
  const hours = Math.floor(m / 60);
  if (hours < 24) return m % 60 ? `${hours}h ${m % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

/**
 * The window closest to its limit, for the status bar: text "38% 2h 10m" (percent used, then time to its reset),
 * plus the window's key and the time left on their own for the tooltip. On a tie the 5-hour window wins, since it
 * resets first. Undefined without a reading.
 */
export function briefUsage(
  windows: UsageWindow[],
  now: number,
): { text: string; percent: number; key: string; left?: string } | undefined {
  if (!windows.length) return undefined;
  const w = windows.reduce((a, b) => (b.percent > a.percent ? b : a));
  const left = w.resetsAt !== undefined && w.resetsAt > now ? formatDuration(w.resetsAt - now) : undefined;
  return { text: `${Math.round(w.percent)}%${left ? ` ${left}` : ''}`, percent: w.percent, key: w.key, left };
}

// ---------- switching before the limit (claudeAccounts.switchAtPercent) ----------

/** The windows a switch before the limit looks at: the plan's 5-hour and weekly ones, not the weekly ones of one model. */
export const PLAN_WINDOWS: readonly string[] = ['five_hour', 'seven_day'];
const FIVE_HOURS_MS = 5 * 3600_000;

/**
 * Until when a reading stays at percent or more: the latest reset of its plan windows used that much, or 5 hours from
 * now for one with no reset time. Undefined when none is. A window that has reset since the reading counts as unused.
 */
export function overUntil(windows: UsageWindow[] | undefined, percent: number, now: number): number | undefined {
  let until: number | undefined;
  for (const w of windows ?? []) {
    if (!PLAN_WINDOWS.includes(w.key) || w.percent < percent) continue;
    if (w.resetsAt !== undefined && w.resetsAt <= now) continue;
    const end = w.resetsAt ?? now + FIVE_HOURS_MS;
    if (until === undefined || end > until) until = end;
  }
  return until;
}

/**
 * Where to go before the account in use reaches its limit: when one of its plan windows is at percent or more, the
 * first account after it in list order that is available and whose reading, at most maxAgeMs old, has its plan windows
 * under percent. Undefined when the account in use is under percent or has no reading, or when no account qualifies.
 * An account without a reading, or with an old one, is not chosen: how much it has left is not known.
 */
export function pickBeforeLimit(
  accounts: Account[],
  currentId: string,
  readings: Record<string, QuotaReading | undefined>,
  percent: number,
  now: number,
  maxAgeMs: number,
): Account | undefined {
  if (overUntil(readings[currentId]?.windows, percent, now) === undefined) return undefined;
  return pickNext(accounts, currentId, now, 1, (a) => {
    const r = readings[a.id];
    if (!r?.windows?.some((w) => PLAN_WINDOWS.includes(w.key)) || r.fetchedAt === undefined || now - r.fetchedAt > maxAgeMs) return false;
    return overUntil(r.windows, percent, now) === undefined;
  });
}

/** Length of the usage window a limit type belongs to, so the view can show how far along the wait is. */
export function limitWindowMs(type: string | undefined): number | undefined {
  if (type === 'five_hour') return 5 * 3600_000;
  if (type?.startsWith('seven_day')) return 7 * 24 * 3600_000;
  return undefined;
}
