/**
 * How often an account's usage may be read. Both ways cost something when repeated: a token check is one small Haiku
 * request that spends a little of the account's quota, and /usage reads Anthropic's usage endpoint (/api/oauth/usage),
 * which answers 429 to quick repeats; Claude Code's own /usage then fails too while it lasts. So not even the refresh
 * button reads an account again sooner than MIN_CHECK_GAP_MS, and failures wait longer and longer.
 */

/** How an account's usage is read: with its token, or with /usage on a login of it. */
export type UsageVia = 'token' | 'login';

/** The least time between two checks of one account the same way, even from the refresh button. 0 for now: none. */
export const MIN_CHECK_GAP_MS = 0;
/** The wait after a failed check, doubled for each failure in a row, up to MAX_BACKOFF_MS. */
export const BACKOFF_MS = 5 * 60_000;
export const MAX_BACKOFF_MS = 60 * 60_000;

/** What a usage entry keeps about its checks. */
export interface CheckRecord {
  /** When the last check ran, whether it worked or not. */
  checkedAt?: number;
  /** How the last check read the usage. Missing in entries from older versions. */
  checkedWith?: UsageVia;
  /** Do not check before this. */
  retryAt?: number;
  /** Failed checks in a row, the last one included. */
  failures?: number;
}

/**
 * When the account may be checked `via` again: MIN_CHECK_GAP_MS after its last check, and not before retryAt. 0: now.
 * The last check counts only if it was made the same way: a new login is read at once, even right after a token check.
 */
export function nextCheckAt(e: CheckRecord | undefined, via: UsageVia): number {
  if (!e || (e.checkedWith !== undefined && e.checkedWith !== via)) return 0;
  return Math.max(e.checkedAt !== undefined ? e.checkedAt + MIN_CHECK_GAP_MS : 0, e.retryAt ?? 0);
}

/** The record after a check made `via` at `now`. retryAt: a time the answer itself asked to wait for. */
export function afterCheck(prev: CheckRecord | undefined, via: UsageVia, now: number, ok: boolean, retryAt?: number): CheckRecord {
  if (ok) return { checkedAt: now, checkedWith: via };
  const failures = (prev?.checkedWith === via ? prev.failures ?? 0 : 0) + 1;
  const wait = Math.min(MAX_BACKOFF_MS, BACKOFF_MS * 2 ** (failures - 1));
  return { checkedAt: now, checkedWith: via, failures, retryAt: Math.max(retryAt ?? 0, now + wait) };
}
