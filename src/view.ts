import { Account, formatTime, health, Health, isLimited, limitLabel, limitWindowMs, loginCanMove, Limit, usageLabel, UsageWindow } from './core';
import type { AfterSwitchMode } from './store';
import type { UpdateInfo } from './updater';
import type { UsageVia } from './throttle';

export interface SignInState {
  title: string;
  /** starting: setup-token is starting up. waiting: the link is out and the user is signing in. */
  stage: 'starting' | 'waiting';
  url?: string;
  /** What to do on the sign-in page, in place of the usual words. */
  hint?: string;
}

/** What the last usage checks of one account found. Kept in state.json, so it shows at once after a restart. */
export interface UsageEntry {
  windows?: UsageWindow[];
  /** When windows was read. */
  fetchedAt?: number;
  /** When the last check ran, whether it worked or not. */
  checkedAt?: number;
  /** Why the last check failed; windows then still holds the last good reading. */
  error?: string;
  /** Do not ask again before this: the last check failed (see afterCheck in throttle.ts). */
  retryAt?: number;
  /** How the last check read the usage. */
  checkedWith?: UsageVia;
  /** Failed checks in a row. */
  failures?: number;
}

/** What new sessions use: an account from the list, Claude Code's own login (no token set), or a token not in the list. */
export type Using = 'account' | 'login' | 'other';

/** Active background continuation of a Claude session paused by a usage limit / rejected token. */
export interface ContinuingView {
  sessionId: string;
  cwd?: string;
  accountLabel: string;
  startedAt: number;
}

export interface ViewState {
  accounts: Account[];
  currentId: string | undefined;
  now: number;
  autoSwitch: boolean;
  afterSwitch: AfterSwitchMode;
  defaultModel?: string;
  defaultEffort?: string;
  signIn?: SignInState;
  usage: Record<string, UsageEntry>;
  usageLoading: boolean;
  /** Accounts whose usage check is queued or running. */
  usageChecking: string[];
  using: Using;
  /** What keeps Claude Code's own login out of usage now, if anything. */
  loginBlock?: Limit;
  /** The email Claude Code's own login signs in with, when known. */
  loginEmail?: string;
  /** The login's name (displayName, else fullName), when known. */
  loginDisplayName?: string;
  /** Claude Code's global config has no signed-in account. */
  loginSignedOut: boolean;
  /** This plugin's version, shown at the bottom of the view. */
  version: string;
  /** A switch under way: the account it goes to, or '/login' for Claude Code's own login with no account linked. */
  switching?: string;
  /** Each account's plan (subscriptionType of the login it is used or read through), where known. */
  plans: Record<string, string | undefined>;
  /** The plan of the login in /login, where known. */
  loginPlan?: string;
  /** Active auto-continue run, if any. */
  continuing?: ContinuingView;
  /** Available plugin update info, if a newer GitHub release exists and is not dismissed. */
  update?: UpdateInfo;
}

/** The usage windows still current: a window whose reset time has passed is back at 0%. */
export function liveWindows(e: UsageEntry | undefined, now: number): UsageWindow[] {
  return (e?.windows ?? []).map((w) => (w.resetsAt !== undefined && w.resetsAt <= now ? { key: w.key, percent: 0 } : w));
}

/** "5-hour 62% · Weekly 24%" */
export function usageSummary(e: UsageEntry | undefined, now: number): string {
  return liveWindows(e, now)
    .map((w) => `${usageLabel(w.key)} ${Math.round(w.percent)}%`)
    .join(' · ');
}

/** Short status shown next to an account in lists and status summaries. */
export function describe(a: Account, s: { currentId?: string; now: number }): string {
  const parts: string[] = [];
  if (a.id === s.currentId) parts.push('active');
  const h = health(a, s.now);
  if (h === 'rejected') parts.push('token rejected');
  else if (h === 'disabled') parts.push('disabled');
  if (isLimited(a, s.now)) parts.push(`${limitLabel(a.limitType)} · resets ${formatTime(a.limitedUntil!, s.now)}`);
  if (parts.length === 0 || (parts.length === 1 && a.id === s.currentId)) parts.push(a.tokenHint || (a.usageLogin ? 'saved login' : 'sign in again'));
  if (a.login) parts.push('/login');
  return parts.join(' · ');
}

/** What the web UI gets for one account. Times are epoch ms; the UI formats them and counts down. */
export interface Card {
  id: string;
  label: string;
  tokenHint: string;
  enabled: boolean;
  current: boolean;
  health: Health;
  limitLabel?: string;
  /** The usage window the limit is on (five_hour, seven_day…), when known: the view counts down in that window's row. */
  limitType?: string;
  limitedUntil?: number;
  windowMs?: number;
  authError?: string;
  /** Its usage check is queued or running. */
  checking: boolean;
  /** Linked to Claude Code's own login (the same Claude account). */
  login: boolean;
  /** Linked, and the login is what new sessions use. */
  loginActive: boolean;
  /** Signed in a second time to read its usage with /usage, for free; the email of that login. */
  usageLogin: boolean;
  usageEmail?: string;
  /** Its saved login goes into /login when it is switched to, for Remote Control (see loginCanMove). */
  usageLoginRemote: boolean;
  /** Its plan, as Claude Code saved it with the login (subscriptionType), where known. */
  plan?: string;
  usage?: {
    windows: Array<{ key: string; label: string; percent: number; resetsAt?: number }>;
    fetchedAt?: number;
    error?: string;
    retryAt?: number;
  };
}

function card(a: Account, s: ViewState): Card {
  const limited = isLimited(a, s.now);
  const u = s.usage[a.id];
  return {
    id: a.id,
    label: a.label,
    tokenHint: a.tokenHint,
    enabled: a.enabled,
    current: a.id === s.currentId,
    health: health(a, s.now),
    limitLabel: limited ? limitLabel(a.limitType) : undefined,
    limitType: limited ? a.limitType : undefined,
    limitedUntil: limited ? a.limitedUntil : undefined,
    windowMs: limited ? limitWindowMs(a.limitType) : undefined,
    authError: a.authError,
    checking: s.usageChecking.includes(a.id),
    login: !!a.login,
    loginActive: !!a.login && s.using === 'login',
    usageLogin: !!a.usageLogin,
    usageEmail: a.usageLogin?.email,
    usageLoginRemote: loginCanMove(a),
    plan: s.plans[a.id],
    usage: u
      ? {
          windows: liveWindows(u, s.now).map((w) => ({ ...w, label: usageLabel(w.key) })),
          fetchedAt: u.fetchedAt,
          error: u.error,
          retryAt: u.retryAt && u.retryAt > s.now ? u.retryAt : undefined,
        }
      : undefined,
  };
}

export type ViewMessage =
  | { type: 'ready' }
  | { type: 'command'; command: string; id?: string }
  | { type: 'move'; id: string; to: number }
  | { type: 'rename'; id: string; label: string }
  /** Renaming in place ended, with or without a new name. */
  | { type: 'renameEnd'; id: string }
  | { type: 'signIn'; action: 'open' | 'copy' | 'cancel' };

/** The commands the view may run, by the short name it uses. */
export const COMMANDS: Record<string, string> = {
  use: 'claudeAccounts.setCurrent',
  previous: 'claudeAccounts.switchPrevious',
  next: 'claudeAccounts.switchNext',
  markLimited: 'claudeAccounts.markLimitedAndSwitch',
  enable: 'claudeAccounts.enable',
  disable: 'claudeAccounts.disable',
  rename: 'claudeAccounts.rename',
  updateToken: 'claudeAccounts.updateToken',
  clearStatus: 'claudeAccounts.clearStatus',
  moveUp: 'claudeAccounts.moveUp',
  moveDown: 'claudeAccounts.moveDown',
  remove: 'claudeAccounts.remove',
  add: 'claudeAccounts.add',
  signIn: 'claudeAccounts.signIn',
  addWithToken: 'claudeAccounts.addWithToken',
  importCurrent: 'claudeAccounts.importCurrent',
  runSetupToken: 'claudeAccounts.runSetupToken',
  autoSwitchOn: 'claudeAccounts.enableAutoSwitch',
  autoSwitchOff: 'claudeAccounts.disableAutoSwitch',
  autoContinueOn: 'claudeAccounts.enableAutoContinue',
  autoContinueOff: 'claudeAccounts.disableAutoContinue',
  stopContinue: 'claudeAccounts.stopContinue',
  continuePaused: 'claudeAccounts.continuePaused',
  checkUpdates: 'claudeAccounts.checkUpdates',
  dismissUpdate: 'claudeAccounts.dismissUpdate',
  openRelease: 'claudeAccounts.openRelease',
  copyUpdateCommand: 'claudeAccounts.copyUpdateCommand',
  showLog: 'claudeAccounts.showLog',
  refreshUsage: 'claudeAccounts.refreshUsage',
  useLogin: 'claudeAccounts.useClaudeLogin',
  toggleLogin: 'claudeAccounts.toggleLoginAccount',
  usageSignIn: 'claudeAccounts.usageSignIn',
  usageSignOut: 'claudeAccounts.usageSignOut',
  loginForRemote: 'claudeAccounts.loginForRemote',
};

/** Add account with the way to get the token chosen in the view's Add account popup. */
export const ADD_FROM: Record<string, string> = { addBrowser: 'openBrowser', addLink: 'copyLink', addPaste: 'paste' };

export interface ViewPayload {
  accounts: Card[];
  autoSwitch: boolean;
  afterSwitch: AfterSwitchMode;
  defaultModel: string;
  defaultEffort: string;
  signIn: SignInState | null;
  usageLoading: boolean;
  using: Using;
  loginEmail: string | null;
  loginName: string | null;
  loginSignedOut: boolean;
  version: string;
  switching: string | null;
  loginPlan: string | null;
  continuing: ContinuingView | null;
  update: UpdateInfo | null;
  loginLimit: {
    until: number;
    label: string;
    type: string | null;
    windowMs: number | null;
  } | null;
}

/** Builds the JSON payload consumed by media/view.js. */
export function buildViewPayload(s: ViewState): ViewPayload {
  return {
    accounts: s.accounts.map((a) => card(a, s)),
    autoSwitch: s.autoSwitch,
    afterSwitch: s.afterSwitch,
    defaultModel: s.defaultModel ?? '',
    defaultEffort: s.defaultEffort ?? '',
    signIn: s.signIn ?? null,
    usageLoading: s.usageLoading,
    using: s.using,
    loginEmail: s.loginEmail ?? null,
    loginName: s.loginDisplayName ?? null,
    loginSignedOut: s.loginSignedOut,
    version: s.version,
    switching: s.switching ?? null,
    loginPlan: s.loginPlan ?? null,
    continuing: s.continuing ?? null,
    update: s.update ?? null,
    loginLimit: s.loginBlock
      ? {
          until: s.loginBlock.until,
          label: limitLabel(s.loginBlock.type),
          type: s.loginBlock.type ?? null,
          windowMs: limitWindowMs(s.loginBlock.type) ?? null,
        }
      : null,
  };
}
