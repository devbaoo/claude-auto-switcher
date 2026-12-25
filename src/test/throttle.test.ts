import { strict as assert } from 'assert';
import { test } from 'node:test';
import { afterCheck, BACKOFF_MS, MAX_BACKOFF_MS, MIN_CHECK_GAP_MS, nextCheckAt } from '../throttle';

const t0 = Date.UTC(2026, 11, 7, 10, 0);
const min = 60_000;

test('an account is not read again within MIN_CHECK_GAP_MS, not even from the refresh button', () => {
  assert.equal(nextCheckAt(undefined, 'login'), 0);
  const ok = afterCheck(undefined, 'login', t0, true);
  assert.deepEqual(ok, { checkedAt: t0, checkedWith: 'login' });
  assert.equal(nextCheckAt(ok, 'login'), t0 + MIN_CHECK_GAP_MS);
  assert.equal(nextCheckAt(afterCheck(undefined, 'token', t0, true), 'token'), t0 + MIN_CHECK_GAP_MS);
  // Read the other way: a new usage login is read at once, right after a token check.
  assert.equal(nextCheckAt(afterCheck(undefined, 'token', t0, true), 'login'), 0);
  // An entry from an older version (no checkedWith) counts as the same way, and its retryAt holds.
  assert.equal(nextCheckAt({ checkedAt: t0, retryAt: t0 + 30 * min }, 'login'), t0 + 30 * min);
});

test('failures in a row wait longer each time, up to an hour; a success starts over', () => {
  let r = afterCheck(undefined, 'login', t0, false);
  const waits: number[] = [];
  for (let i = 0; i < 6; i++) {
    waits.push(nextCheckAt(r, 'login') - r.checkedAt!);
    const at = nextCheckAt(r, 'login');
    r = afterCheck(r, 'login', at, false);
  }
  assert.deepEqual(waits, [BACKOFF_MS, 2 * BACKOFF_MS, 4 * BACKOFF_MS, 8 * BACKOFF_MS, MAX_BACKOFF_MS, MAX_BACKOFF_MS]);
  assert.equal(r.failures, 7);
  // A wait the answer asked for is kept when it is longer.
  assert.equal(afterCheck(undefined, 'token', t0, false, t0 + 2 * MAX_BACKOFF_MS).retryAt, t0 + 2 * MAX_BACKOFF_MS);
  // Failures of the other way do not count.
  assert.equal(afterCheck(r, 'token', t0, false).failures, 1);
  const back = afterCheck(r, 'login', t0, true);
  assert.equal(back.failures, undefined);
  assert.equal(nextCheckAt(back, 'login'), t0 + MIN_CHECK_GAP_MS);
});
