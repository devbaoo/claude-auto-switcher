import { strict as assert } from 'assert';
import { test } from 'node:test';
import * as path from 'path';
import {
  Account,
  accountForEmail,
  accountForName,
  briefUsage,
  canSignIn,
  claudeConfigFile,
  credentialsFile,
  earliestReset,
  findSetupToken,
  hasToken,
  isAvailable,
  formatDuration,
  formatTime,
  freeDefaultName,
  health,
  isPlainEmail,
  isPlausibleToken,
  lastErrorLine,
  loginBlock,
  loginCanMove,
  limitLabel,
  limitWindowMs,
  nameTakenBy,
  normalizeToken,
  oldUsageLogins,
  overUntil,
  parseLoginInfo,
  parseSignInUrl,
  parseTranscriptLine,
  parseProbeOutput,
  parseResetTime,
  parseStoredLogin,
  parseUsageCommand,
  pickBeforeLimit,
  pickNext,
  readTokenFromEnvVars,
  redactTokens,
  sameName,
  sameQuota,
  sameTabSession,
  SESSIONS_SCOPE,
  TOKEN_VAR,
  withoutToken,
  withToken,
} from '../core';

test('sameTabSession: a reopened tab is the closed session, titled or not yet', () => {
  assert.ok(sameTabSession('Dữ liệu demo trên product', 'Dữ liệu demo trên product'));
  assert.ok(sameTabSession('Claude Code', 'Dữ liệu demo trên product')); // title not loaded yet
  assert.ok(sameTabSession('Chuyển tiếp email đuôi o…', 'Chuyển tiếp email đuôi otp mới'));
  assert.ok(sameTabSession('Chuyển tiếp email đuôi otp mới', 'Chuyển tiếp email đuôi o…'));
  assert.ok(!sameTabSession('Student-web UI design', 'Dữ liệu demo trên product'));
  assert.ok(!sameTabSession('Chuyển tiếp email khác…', 'Chuyển tiếp email đuôi o…'));
});

const TOKEN = 'sk-ant-oat01-' + 'a'.repeat(95);
const acc = (id: string, extra: Partial<Account> = {}): Account => ({ id, label: id, enabled: true, tokenHint: '…' + id, addedAt: 0, ...extra });

test('normalizeToken removes wrapped-line whitespace and quotes', () => {
  assert.equal(normalizeToken(`  "sk-ant-oat01-abc\r\n  def"  `), 'sk-ant-oat01-abcdef');
  assert.ok(isPlausibleToken(TOKEN));
  assert.ok(!isPlausibleToken('hello'));
  assert.ok(!isPlausibleToken('sk-ant-short'));
});

test('readTokenFromEnvVars reads the last token entry', () => {
  assert.equal(readTokenFromEnvVars(undefined), undefined);
  assert.equal(readTokenFromEnvVars('x'), undefined);
  assert.equal(
    readTokenFromEnvVars([
      { name: TOKEN_VAR, value: 'first' },
      { name: 'OTHER', value: 'x' },
      { name: TOKEN_VAR, value: 'second' },
    ]),
    'second',
  );
});

test('withToken replaces the token and keeps other variables', () => {
  const before = [
    { name: 'A', value: '1' },
    { name: TOKEN_VAR, value: 'old' },
    { name: 'B', value: '2' },
    { name: TOKEN_VAR, value: 'dup' },
  ];
  assert.deepEqual(withToken(before, 'new'), [
    { name: 'A', value: '1' },
    { name: TOKEN_VAR, value: 'new' },
    { name: 'B', value: '2' },
  ]);
  assert.deepEqual(withToken(undefined, 'new'), [{ name: TOKEN_VAR, value: 'new' }]);
  assert.deepEqual(withToken([{ name: 'A', value: '1' }], 'new'), [
    { name: 'A', value: '1' },
    { name: TOKEN_VAR, value: 'new' },
  ]);
  assert.equal(before[1].value, 'old', 'input is not mutated');
});

test('withoutToken drops every token entry and keeps other variables', () => {
  const before = [
    { name: 'A', value: '1' },
    { name: TOKEN_VAR, value: 'old' },
    { name: 'B', value: '2' },
    { name: TOKEN_VAR, value: 'dup' },
  ];
  assert.deepEqual(withoutToken(before), [
    { name: 'A', value: '1' },
    { name: 'B', value: '2' },
  ]);
  assert.deepEqual(withoutToken([{ name: TOKEN_VAR, value: 'old' }]), []);
  assert.deepEqual(withoutToken(undefined), []);
  assert.deepEqual(withoutToken('not a list'), []);
  assert.equal(readTokenFromEnvVars(withoutToken(before)), undefined);
  assert.equal(before.length, 4, 'input is not mutated');
});

test("loginBlock takes the later of the login's own limit and the linked account's", () => {
  const now = 1_000_000;
  const linked = (limitedUntil?: number, limitType?: string): Account => ({
    id: 'l',
    label: 'L',
    enabled: true,
    tokenHint: '…llll',
    addedAt: 0,
    login: true,
    limitedUntil,
    limitType,
  });
  assert.equal(loginBlock(undefined, undefined, now), undefined);
  assert.equal(loginBlock({ until: now - 1 }, linked(now - 1), now), undefined, 'both over');
  assert.deepEqual(loginBlock({ until: now + 10, type: 'five_hour' }, undefined, now), { until: now + 10, type: 'five_hour' });
  assert.deepEqual(loginBlock(undefined, linked(now + 20, 'seven_day'), now), { until: now + 20, type: 'seven_day' });
  assert.deepEqual(loginBlock({ until: now + 10, type: 'five_hour' }, linked(now + 20, 'seven_day'), now), { until: now + 20, type: 'seven_day' });
  assert.deepEqual(loginBlock({ until: now + 30, type: 'five_hour' }, linked(now + 20, 'seven_day'), now), { until: now + 30, type: 'five_hour' });
  assert.deepEqual(loginBlock({ until: now - 5 }, linked(now + 20), now), { until: now + 20, type: undefined }, 'own one is over');
  assert.deepEqual(loginBlock({ until: now + 10 }, linked(), now), { until: now + 10 }, 'linked account is not limited');
});

test('claudeConfigFile is .claude.json in CLAUDE_CONFIG_DIR, else in the home folder', () => {
  assert.equal(claudeConfigFile(undefined, path.join('home', 'me')), path.join('home', 'me', '.claude.json'));
  assert.equal(claudeConfigFile('', path.join('home', 'me')), path.join('home', 'me', '.claude.json'));
  assert.equal(claudeConfigFile(path.join('cfg', 'claude'), path.join('home', 'me')), path.join('cfg', 'claude', '.claude.json'));
});

test('credentialsFile is .credentials.json in CLAUDE_CONFIG_DIR, else in ~/.claude', () => {
  assert.equal(credentialsFile(undefined, path.join('home', 'me')), path.join('home', 'me', '.claude', '.credentials.json'));
  assert.equal(credentialsFile('', path.join('home', 'me')), path.join('home', 'me', '.claude', '.credentials.json'));
  assert.equal(credentialsFile(path.join('cfg', 'a'), path.join('home', 'me')), path.join('cfg', 'a', '.credentials.json'));
});

test('parseStoredLogin reads the subscription login Claude Code saved', () => {
  const file = {
    claudeAiOauth: {
      accessToken: 'sk-ant-oat01-x',
      refreshToken: 'sk-ant-ort01-y',
      expiresAt: 1,
      refreshTokenExpiresAt: 2,
      scopes: ['user:inference', SESSIONS_SCOPE, 7],
      subscriptionType: 'max',
      accountUuid: 'u-1',
      organizationUuid: 'o-1',
    },
    mcpOAuth: { server: { accessToken: 'z' } },
  };
  assert.deepEqual(parseStoredLogin(JSON.stringify(file)), {
    refreshToken: 'sk-ant-ort01-y',
    scopes: ['user:inference', SESSIONS_SCOPE],
    accountUuid: 'u-1',
    organizationUuid: 'o-1',
    subscriptionType: 'max',
  });
  assert.equal(parseStoredLogin(JSON.stringify({ mcpOAuth: {} })), null, 'no subscription login');
  assert.equal(parseStoredLogin(JSON.stringify({ claudeAiOauth: { accessToken: 'a' } })), null, 'no refresh token');
  assert.deepEqual(parseStoredLogin(JSON.stringify({ claudeAiOauth: { refreshToken: 'r' } })), {
    refreshToken: 'r',
    scopes: [],
    accountUuid: undefined,
    organizationUuid: undefined,
    subscriptionType: undefined,
  });
  assert.equal(parseStoredLogin('{"claudeAiOauth": {"refre'), undefined, 'half-written file');
});

test('parseLoginInfo reads the /login account from the global config', () => {
  const config = {
    numStartups: 3,
    oauthAccount: { accountUuid: 'u-1', emailAddress: ' me@example.com ', displayName: 'Me ', fullName: 'Me Myself', organizationUuid: 'o-1' },
  };
  assert.deepEqual(parseLoginInfo(JSON.stringify(config)), { uuid: 'u-1', email: 'me@example.com', name: 'Me', fullName: 'Me Myself' });
  assert.deepEqual(parseLoginInfo(JSON.stringify({ oauthAccount: { accountUuid: 'u-2', displayName: '  ' } })), {
    uuid: 'u-2',
    email: undefined,
    name: undefined,
    fullName: undefined,
  });
  assert.equal(parseLoginInfo(JSON.stringify({ numStartups: 3 })), null, 'nobody signed in');
  assert.equal(parseLoginInfo(JSON.stringify({ oauthAccount: { emailAddress: 'me@example.com' } })), null, 'no account id');
  assert.equal(parseLoginInfo('null'), null);
  assert.equal(parseLoginInfo('{"oauthAccount": {"accountUu'), undefined, 'half-written file');
});

test('accountForEmail finds the one account named with the email', () => {
  const acc = (id: string, label: string): Account => ({ id, label, enabled: true, tokenHint: '…', addedAt: 0 });
  const list = [acc('a', 'Work'), acc('b', 'Me@Example.com '), acc('c', 'other@example.com')];
  assert.equal(accountForEmail(list, 'me@example.com')?.id, 'b');
  assert.equal(accountForEmail(list, 'nobody@example.com'), undefined);
  assert.equal(accountForEmail(list, undefined), undefined);
  assert.equal(accountForEmail([...list, acc('d', 'me@example.com')], 'me@example.com'), undefined, 'two accounts match');
});

test('accountForName matches any of the names, and only when one account matches', () => {
  const acc = (id: string, label: string): Account => ({ id, label, enabled: true, tokenHint: '…', addedAt: 0 });
  const list = [acc('a', 'Hieu'), acc('b', 'Hieu work'), acc('c', 'Pham Hieu')];
  assert.equal(accountForName(list, ['hieu ', undefined])?.id, 'a');
  assert.equal(accountForName(list, ['Nobody', 'Pham Hieu'])?.id, 'c', 'full name');
  assert.equal(accountForName(list, ['Hieu', 'Pham Hieu']), undefined, 'two accounts match');
  assert.equal(accountForName(list, [undefined, '']), undefined);
});

test('nameTakenBy finds another account with the name; freeDefaultName skips names in use', () => {
  const acc = (id: string, label: string): Account => ({ id, label, enabled: true, tokenHint: '…', addedAt: 0 });
  const list = [acc('a', 'me@example.com'), acc('b', 'Account 3')];
  assert.equal(nameTakenBy(list, ' ME@example.com')?.id, 'a');
  assert.equal(nameTakenBy(list, 'me@example.com', 'a'), undefined, 'its own name');
  assert.equal(nameTakenBy(list, 'other@example.com'), undefined);
  assert.equal(nameTakenBy(list, '  '), undefined);
  assert.equal(freeDefaultName(list), 'Account 4', 'Account 3 is taken');
  assert.equal(freeDefaultName([]), 'Account 1');
});

test('sameQuota matches two readings of one quota, and not unused or different accounts', () => {
  const now = 1796630000000;
  const read = (five: number, week: number, weekReset = 1797195600000, at = now - 60_000) => ({
    fetchedAt: at,
    windows: [
      { key: 'five_hour', percent: five, resetsAt: 1796643600000 },
      { key: 'seven_day', percent: week, resetsAt: weekReset },
    ],
  });
  assert.equal(sameQuota(read(67, 16), read(67, 16), now), true, 'two tokens of one account, read together');
  assert.equal(sameQuota(read(67, 16), read(67.8, 16.4, undefined, now - 30_000), now), true, 'within a point');
  assert.equal(sameQuota(read(67, 16), read(0, 31, 1796990400000), now), false, 'same 5-hour reset, other weekly window');
  assert.equal(sameQuota(read(67, 16), read(64, 16), now), false, 'different usage');
  assert.equal(sameQuota(read(0, 0), read(0, 0), now), false, 'unused: windows started together by the checks');
  assert.equal(sameQuota(read(67, 16), read(67, 16, undefined, now - 10 * 60_000), now), false, 'read too far apart');
  const fiveOnly = { fetchedAt: now, windows: [{ key: 'five_hour', percent: 67, resetsAt: 1796643600000 }] };
  assert.equal(sameQuota(read(67, 16), fiveOnly, now), false, 'no weekly window');
  assert.equal(sameQuota(read(67, 16), undefined, now), false);
  assert.equal(sameQuota(read(67, 16), read(67, 16), 1796643600000), false, 'the 5-hour window is over');
});

test('sameName ignores case and surrounding spaces, nothing else', () => {
  assert.equal(sameName('Me@Example.com', ' me@example.com '), true);
  assert.equal(sameName('me@example.com', 'Phamhieutb.dev'), false);
  assert.equal(sameName('me@example.com', 'me@example.co'), false);
});

test('an account added with a login only has no token, and is usable while it has its login or the /login link', () => {
  const now = 1_000_000;
  const loginOnly = acc('l', { tokenHint: '', usageLogin: { email: 'l@example.com', uuid: 'u-l' } });
  assert.equal(hasToken(acc('t')), true);
  assert.equal(hasToken(loginOnly), false);
  assert.equal(canSignIn(loginOnly), true);
  assert.equal(canSignIn(acc('x', { tokenHint: '', login: true })), true, 'its login is in /login');
  const lost = acc('lost', { tokenHint: '' });
  assert.equal(canSignIn(lost), false, 'login gone, no token');
  assert.equal(isAvailable(lost, now), false);
  assert.equal(pickNext([acc('a'), lost, loginOnly], 'a', now)?.id, 'l', 'skips an account with nothing to sign in with');
});

test('loginCanMove: a login saved by 0.5.3 or 0.5.4 stays for usage checks until the user agrees', () => {
  // As 0.5.3 and 0.5.4 saved it: an email only, on an account with a token.
  const old = acc('old', { usageLogin: { email: 'old@example.com' } });
  assert.equal(loginCanMove(old), false, 'switches with its token, as before the upgrade');
  assert.equal(loginCanMove(acc('yes', { usageLogin: { email: 'y@example.com', uuid: 'u-y', remote: true } })), true);
  assert.equal(loginCanMove(acc('no', { usageLogin: { email: 'n@example.com', uuid: 'u-n', remote: false } })), false, 'kept for usage only');
  // Added with its login only: there is no other way to use it.
  assert.equal(loginCanMove(acc('l', { tokenHint: '', usageLogin: { email: 'l@example.com', uuid: 'u-l' } })), true);
  assert.equal(loginCanMove(acc('t')), false, 'no saved login');
});

test('oldUsageLogins lists the accounts to ask about: a token and a login with no choice made', () => {
  const list = [
    acc('old', { usageLogin: { email: 'old@example.com' } }),
    acc('asked', { usageLogin: { email: 'a@example.com', remote: false } }),
    acc('remote', { usageLogin: { email: 'r@example.com', uuid: 'u-r', remote: true } }),
    acc('loginOnly', { tokenHint: '', usageLogin: { email: 'l@example.com', uuid: 'u-l' } }),
    acc('token'),
  ];
  assert.deepEqual(
    oldUsageLogins(list).map((a) => a.id),
    ['old'],
  );
});

test('pickNext goes forward in list order, wraps, and skips unusable accounts', () => {
  const now = 1_000_000;
  const list = [
    acc('a'),
    acc('b', { enabled: false }),
    acc('c', { limitedUntil: now + 1 }),
    acc('d', { authFailedAt: 1 }),
    acc('e', { limitedUntil: now - 1 }), // limit already over
    acc('f'),
  ];
  assert.equal(pickNext(list, 'a', now)?.id, 'e');
  assert.equal(pickNext(list, 'e', now)?.id, 'f');
  assert.equal(pickNext(list, 'f', now)?.id, 'a');
  assert.equal(pickNext(list, undefined, now)?.id, 'a');
  assert.equal(pickNext([acc('a')], 'a', now), undefined, 'never returns the current account');
  assert.equal(pickNext([], undefined, now), undefined);
});

test('pickNext with step -1 goes backward, wraps, and skips unusable accounts', () => {
  const now = 1_000_000;
  const list = [acc('a'), acc('b', { enabled: false }), acc('c'), acc('d', { limitedUntil: now + 1 })];
  assert.equal(pickNext(list, 'c', now, -1)?.id, 'a');
  assert.equal(pickNext(list, 'a', now, -1)?.id, 'c', 'wraps to the end and skips the limited account');
  assert.equal(pickNext(list, undefined, now, -1)?.id, 'c', 'starts from the last account');
  assert.equal(pickNext(list, 'unknown', now, -1)?.id, 'c');
  assert.equal(pickNext([acc('a')], 'a', now, -1), undefined, 'never returns the current account');
  assert.equal(pickNext([], undefined, now, -1), undefined);
});

test('pickNext takes only the accounts accept takes', () => {
  const now = 1_000_000;
  const list = [acc('a'), acc('b'), acc('c'), acc('d', { enabled: false })];
  assert.equal(pickNext(list, 'a', now, 1, (x) => x.id !== 'b')?.id, 'c');
  assert.equal(pickNext(list, 'a', now, 1, (x) => x.id === 'd'), undefined, 'still skips unusable accounts');
  assert.equal(pickNext(list, 'a', now, 1, () => false), undefined);
});

test('overUntil: the latest reset of the plan windows at the percent or more', () => {
  const now = 1_000_000;
  const five = (percent: number, resetsAt?: number) => ({ key: 'five_hour', percent, resetsAt });
  const week = (percent: number, resetsAt?: number) => ({ key: 'seven_day', percent, resetsAt });
  assert.equal(overUntil([five(91, now + 100), week(40, now + 900)], 90, now), now + 100);
  assert.equal(overUntil([five(95, now + 100), week(92, now + 900)], 90, now), now + 900, 'both over: the later reset');
  assert.equal(overUntil([five(90, now + 100)], 90, now), now + 100, 'at the percent counts');
  assert.equal(overUntil([five(89.9, now + 100), week(20, now + 900)], 90, now), undefined);
  assert.equal(overUntil([five(99, now - 1)], 90, now), undefined, 'a window that has reset is unused');
  assert.equal(overUntil([five(95)], 90, now), now + 5 * 3600_000, 'no reset time: 5 hours');
  assert.equal(overUntil([{ key: 'seven_day_opus', percent: 99, resetsAt: now + 900 }], 90, now), undefined, 'per-model windows do not count');
  assert.equal(overUntil(undefined, 90, now), undefined);
});

test('pickBeforeLimit: past the percent, the next account with a recent reading under it', () => {
  const now = 10_000_000;
  const maxAge = 30 * 60_000;
  const read = (five: number, week: number, age = 60_000) => ({
    fetchedAt: now - age,
    windows: [
      { key: 'five_hour', percent: five, resetsAt: now + 3600_000 },
      { key: 'seven_day', percent: week, resetsAt: now + 86400_000 },
    ],
  });
  const list = [acc('a'), acc('b'), acc('c'), acc('d'), acc('e', { limitedUntil: now + 1 })];
  const readings = { a: read(92, 30), b: read(50, 95), c: read(10, 10, maxAge + 1), d: read(60, 60), e: read(0, 0) };
  assert.equal(pickBeforeLimit(list, 'a', readings, 90, now, maxAge)?.id, 'd', 'skips b (weekly past it) and c (reading too old)');
  assert.equal(pickBeforeLimit(list, 'd', readings, 90, now, maxAge), undefined, 'd is under the percent: stays');
  assert.equal(pickBeforeLimit(list, 'a', { ...readings, d: read(91, 10) }, 90, now, maxAge), undefined, 'no account under it');
  assert.equal(pickBeforeLimit(list, 'a', { a: read(92, 30) }, 90, now, maxAge), undefined, 'others unread: not chosen');
  assert.equal(pickBeforeLimit(list, 'a', { ...readings, a: undefined }, 90, now, maxAge), undefined, 'no reading of the one in use');
  assert.equal(pickBeforeLimit(list, 'a', readings, 95, now, maxAge), undefined, 'a at 92% is under 95%');
  const old = { a: { fetchedAt: now - 5 * 3600_000, windows: [{ key: 'five_hour', percent: 97, resetsAt: now + 60_000 }] }, b: read(5, 5) };
  assert.equal(pickBeforeLimit(list, 'a', old, 90, now, maxAge)?.id, 'b', 'an old reading of the one in use still counts until its reset');
});

test('earliestReset finds the enabled limited account that resets first', () => {
  const now = 1000;
  const list = [acc('a', { limitedUntil: 5000 }), acc('b', { limitedUntil: 3000 }), acc('c', { limitedUntil: 2000, enabled: false })];
  assert.equal(earliestReset(list, now)?.id, 'b');
  assert.equal(earliestReset([acc('x')], now), undefined);
});

// Shapes copied from real Claude Code 2.1.x transcripts.
const rateLimitLine = JSON.stringify({
  type: 'assistant',
  uuid: 'u1',
  cwd: 'd:\\Projects\\demo',
  timestamp: '2026-11-15T03:03:35.321Z',
  isApiErrorMessage: true,
  error: 'rate_limit',
  apiError: 'usage_limit_reached',
  apiErrorStatus: 429,
  message: { role: 'assistant', content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 12:10pm (Asia/Ho_Chi_Minh)" }] },
  apiErrorParams: { rate_limit_info: { status: 'rejected', resetsAt: 1794719400, rateLimitType: 'five_hour' } },
  quotaLimits: { status: 'rejected', resetsAt: 1794719400, rateLimitType: 'five_hour' },
});

test('parseTranscriptLine reads a usage-limit error', () => {
  const ev = parseTranscriptLine(rateLimitLine);
  assert.ok(ev && ev.kind === 'rate_limit');
  assert.equal(ev.resetsAt, 1794719400 * 1000);
  assert.equal(ev.limitType, 'five_hour');
  assert.equal(ev.uuid, 'u1');
  assert.equal(ev.cwd, 'd:\\Projects\\demo');
  assert.equal(ev.timestamp, Date.parse('2026-11-15T03:03:35.321Z'));
});

test('parseTranscriptLine falls back to the message text when quota fields are missing', () => {
  const line = JSON.stringify({
    timestamp: '2026-11-15T03:03:35.321Z',
    isApiErrorMessage: true,
    error: 'rate_limit',
    message: { content: [{ type: 'text', text: "You've hit your weekly limit · resets 7am" }] },
  });
  const ev = parseTranscriptLine(line);
  assert.ok(ev && ev.kind === 'rate_limit');
  assert.equal(ev.resetsAt, undefined);
  assert.equal(limitLabel(ev.limitType, ev.text), 'weekly limit');
});

test('parseTranscriptLine ignores short 429s, normal lines and broken JSON', () => {
  const brief429 = JSON.stringify({ timestamp: '2026-11-15T03:03:35Z', isApiErrorMessage: true, error: 'rate_limit', message: { content: 'API Error: 429' } });
  assert.equal(parseTranscriptLine(brief429), undefined);
  assert.equal(parseTranscriptLine(JSON.stringify({ type: 'user', message: { content: 'talk about rate_limit' } })), undefined);
  assert.equal(parseTranscriptLine('{"error":"rate_limit", broken'), undefined);
  assert.equal(parseTranscriptLine(''), undefined);
});

test('parseTranscriptLine reads an auth failure', () => {
  const line = JSON.stringify({
    timestamp: '2026-11-15T03:03:35Z',
    isApiErrorMessage: true,
    error: 'authentication_failed',
    message: { content: [{ type: 'text', text: 'Failed to authenticate. API Error: 401 Invalid bearer token' }] },
  });
  const ev = parseTranscriptLine(line);
  assert.ok(ev && ev.kind === 'auth');
  assert.match(ev.text, /401/);

  const notLoggedIn = JSON.stringify({
    timestamp: '2026-11-15T03:03:35Z',
    isApiErrorMessage: true,
    error: 'authentication_failed',
    message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }] },
  });
  assert.equal(parseTranscriptLine(notLoggedIn), undefined, 'no token at all is not a rejected token');
});

test('findSetupToken reads the token between the two setup-token lines, wrapped or not', () => {
  const screen = [
    ' ✓ Long-lived authentication token created successfully!',
    '',
    ' Your OAuth token (valid for 1 year):',
    '',
    ` ${TOKEN}`,
    '',
    " Store this token securely. You won't be able to see it again.",
    '',
    ' Use this token by setting: export CLAUDE_CODE_OAUTH_TOKEN=<token>',
  ];
  assert.equal(findSetupToken(screen), TOKEN);
  const wrapped = [' Your OAuth token (valid for 1 year):', '', ` ${TOKEN.slice(0, 50)}`, ` ${TOKEN.slice(50)}`, '', ' Store this token securely.'];
  assert.equal(findSetupToken(wrapped), TOKEN);
  assert.equal(findSetupToken(screen.slice(0, 5)), undefined, 'not drawn to the end yet');
  assert.equal(findSetupToken([' Your OAuth token (valid for 1 year):', ' some other text', ' Store this token securely.']), undefined);
  assert.equal(findSetupToken(['Paste code here if prompted >']), undefined);
});

test('parseSignInUrl accepts the quoted address from the BROWSER program and rejects cut-off ones', () => {
  const url = 'https://claude.com/cai/oauth/authorize?code=true&client_id=x&redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback&state=abc';
  assert.equal(parseSignInUrl(`"${url}"\r\n`), url);
  assert.equal(parseSignInUrl(`${url}\n`), url);
  assert.equal(parseSignInUrl('"https://claude.com/cai/oauth/authorize?code=true'), undefined);
  assert.equal(parseSignInUrl(''), undefined);
  assert.equal(parseSignInUrl('http://example.com/?state=1'), undefined);
});

test('redactTokens and lastErrorLine', () => {
  assert.equal(redactTokens(`token ${TOKEN} here`), 'token sk-ant-… here');
  const screen = "Welcome\n\n'claude' is not recognized as an internal or external command,\noperable program or batch file.\n";
  assert.equal(lastErrorLine(screen), "'claude' is not recognized as an internal or external command,");
  assert.equal(lastErrorLine('all good\n'), undefined);
});

test('limitLabel and formatTime', () => {
  assert.equal(limitLabel('five_hour'), '5-hour limit');
  assert.equal(limitLabel('seven_day_opus'), 'weekly Opus limit');
  assert.equal(limitLabel(undefined, "You've hit your session limit"), 'session limit');
  assert.equal(limitLabel('something_new'), 'usage limit');
  const now = new Date(2026, 11, 5, 9, 0).getTime();
  assert.equal(formatTime(new Date(2026, 11, 5, 12, 10).getTime(), now), '12:10');
  assert.equal(formatTime(new Date(2026, 11, 7, 7, 5).getTime(), now), 'Dec 7, 07:05');
});

test('health puts a rejected token before disabled, and disabled before a usage limit', () => {
  const now = 1000;
  assert.equal(health(acc('a'), now), 'ready');
  assert.equal(health(acc('a', { limitedUntil: now + 1 }), now), 'limited');
  assert.equal(health(acc('a', { limitedUntil: now - 1 }), now), 'ready', 'a limit that is over does not count');
  assert.equal(health(acc('a', { enabled: false, limitedUntil: now + 1 }), now), 'disabled');
  assert.equal(health(acc('a', { enabled: false, authFailedAt: 1 }), now), 'rejected');
});

test('limitWindowMs knows the 5-hour and weekly windows', () => {
  assert.equal(limitWindowMs('five_hour'), 5 * 3600_000);
  assert.equal(limitWindowMs('seven_day'), 7 * 24 * 3600_000);
  assert.equal(limitWindowMs('seven_day_sonnet'), 7 * 24 * 3600_000);
  assert.equal(limitWindowMs(undefined), undefined);
  assert.equal(limitWindowMs('session'), undefined);
});

const line = (o: object) => JSON.stringify(o);

test('parseProbeOutput reads both windows from rate_limit_event (fractions, epoch seconds)', () => {
  const out = [
    line({ type: 'system', subtype: 'init', model: 'claude-haiku-5-5' }),
    'not json',
    line({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed',
        resetsAt: 1796500000,
        rateLimitType: 'five_hour',
        unifiedWindows: {
          five_hour: { utilization: 0.624, resetsAt: 1796500000 },
          seven_day: { utilization: 1.3, resetsAt: 1797000000, status: 'allowed_warning' },
          seven_day_overage_included: { utilization: 0.1, resetsAt: 1797000000 },
        },
      },
    }),
    line({ type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } }),
    line({ type: 'result', subtype: 'success', is_error: false, result: 'OK' }),
  ].join('\n');
  const r = parseProbeOutput(out);
  assert.ok(r && r.ok);
  assert.equal(r.windows.length, 2);
  assert.equal(r.windows[0].key, 'five_hour');
  assert.ok(Math.abs(r.windows[0].percent - 62.4) < 1e-9);
  assert.equal(r.windows[0].resetsAt, 1796500000_000);
  assert.deepEqual(r.windows[1], { key: 'seven_day', percent: 100, resetsAt: 1797000000_000 });
});

test('parseProbeOutput falls back to the one window rate_limit_info describes, and a refusal means 100%', () => {
  const r = parseProbeOutput(
    [
      line({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1796500000, rateLimitType: 'seven_day' } }),
      line({ type: 'assistant', error: 'rate_limit', message: { content: [{ type: 'text', text: "You've hit your weekly limit" }] } }),
      line({ type: 'result', is_error: true, api_error_status: 429, result: "You've hit your weekly limit" }),
    ].join('\n'),
  );
  assert.deepEqual(r, { ok: true, windows: [{ key: 'seven_day', percent: 100, resetsAt: 1796500000_000 }] });
});

test('parseProbeOutput explains failures', () => {
  const rejected = [
    line({ type: 'assistant', error: 'authentication_failed', message: { content: [] } }),
    line({ type: 'result', is_error: true, api_error_status: 401, result: 'Invalid bearer token' }),
  ].join('\n');
  assert.deepEqual(parseProbeOutput(rejected), { ok: false, error: 'Anthropic rejected this token' });

  const notLoggedIn = [
    line({ type: 'assistant', error: 'authentication_failed', message: { content: [] } }),
    line({ type: 'result', is_error: true, api_error_status: null, result: 'Not logged in · Please run /login' }),
  ].join('\n');
  assert.deepEqual(parseProbeOutput(notLoggedIn), { ok: false, error: 'Claude Code: Not logged in · Please run /login' });

  const other = line({ type: 'result', is_error: true, result: `API Error: 500 for ${TOKEN}` });
  assert.deepEqual(parseProbeOutput(other), { ok: false, error: 'Claude Code: API Error: 500 for sk-ant-…' });

  assert.deepEqual(parseProbeOutput(line({ type: 'result', is_error: false, result: 'OK' })), {
    ok: false,
    error: 'Claude Code reported no usage for this account',
  });
  assert.equal(parseProbeOutput(''), undefined);
  assert.equal(parseProbeOutput("'claude' is not recognized as an internal or external command"), undefined);
});

/** What `claude -p "/usage" --output-format json` prints, with this text as the result. */
const usageResult = (text: string, extra: object = {}) =>
  line({ type: 'result', subtype: 'success', is_error: false, num_turns: 0, total_cost_usd: 0, result: text, local_command: 'usage', ...extra });

test('parseResetTime reads /usage reset times in the time zone they name', () => {
  const now = Date.UTC(2026, 11, 7, 13, 30); // Dec 7, 2026, 20:30 in Ho Chi Minh City (UTC+7)
  assert.equal(parseResetTime('Dec 8, 1am (Asia/Ho_Chi_Minh)', now), Date.UTC(2026, 11, 7, 18, 0));
  assert.equal(parseResetTime('Dec 14, 4:30pm (Asia/Ho_Chi_Minh)', now), Date.UTC(2026, 11, 14, 9, 30));
  assert.equal(parseResetTime('Dec 9, 12am (UTC)', now), Date.UTC(2026, 11, 9, 0, 0));
  assert.equal(parseResetTime('Dec 9, 12pm (UTC)', now), Date.UTC(2026, 11, 9, 12, 0));
  // The year shows only when it is not this year.
  assert.equal(parseResetTime('Jan 2, 2027, 4am (UTC)', now), Date.UTC(2027, 0, 2, 4, 0));
  // Daylight saving time: New York is UTC-4 in July, UTC-5 in December.
  assert.equal(parseResetTime('Jul 4, 9am (America/New_York)', Date.UTC(2026, 6, 1)), Date.UTC(2026, 6, 4, 13, 0));
  assert.equal(parseResetTime('Dec 24, 9am (America/New_York)', now), Date.UTC(2026, 11, 24, 14, 0));
  // A time alone is the next one to come.
  assert.equal(parseResetTime('9pm (UTC)', now), Date.UTC(2026, 11, 7, 21, 0));
  assert.equal(parseResetTime('1pm (UTC)', now), Date.UTC(2026, 11, 8, 13, 0));
  // Without a zone this Node knows, local time.
  assert.equal(parseResetTime('Dec 8, 1am (Nowhere/Nothing)', now), new Date(2026, 11, 8, 1, 0).getTime());
  assert.equal(parseResetTime('Dec 8, 1am', now), new Date(2026, 11, 8, 1, 0).getTime());
  assert.equal(parseResetTime('soon', now), undefined);
  assert.equal(parseResetTime('Foo 8, 1am (UTC)', now), undefined);
});

test('parseUsageCommand reads the windows /usage prints', () => {
  const now = Date.UTC(2026, 11, 7, 13, 30);
  const text = [
    'You are currently using your subscription to power your Claude Code usage',
    '',
    'Current session: 7% used · resets Dec 8, 1am (Asia/Ho_Chi_Minh)',
    'Current week (all models): 22% used · resets Dec 14, 4am (Asia/Ho_Chi_Minh)',
    'Current week (Sonnet only): 100% used · resets Dec 14, 4am (Asia/Ho_Chi_Minh)',
    'Current week (Haiku): 3% used · resets Dec 14, 4am (Asia/Ho_Chi_Minh)',
    '',
    "What's contributing to your usage?",
    'Last 24h · 1693 requests · 10 sessions',
    '  78%  Start fresh when you switch tasks · run /clear',
  ].join('\n');
  assert.deepEqual(parseUsageCommand(usageResult(text), now), {
    ok: true,
    windows: [
      { key: 'five_hour', percent: 7, resetsAt: Date.UTC(2026, 11, 7, 18, 0) },
      { key: 'seven_day', percent: 22, resetsAt: Date.UTC(2026, 11, 13, 21, 0) },
      { key: 'seven_day_sonnet', percent: 100, resetsAt: Date.UTC(2026, 11, 13, 21, 0) },
    ],
  });
  // A window not started yet has no reset time.
  assert.deepEqual(parseUsageCommand(usageResult('Current session: 0% used'), now), { ok: true, windows: [{ key: 'five_hour', percent: 0, resetsAt: undefined }] });
});

test('parseUsageCommand explains when there is nothing to read', () => {
  const now = Date.UTC(2026, 11, 7, 13, 30);
  const cost = 'Total cost:            $0.0000\nTotal duration (API):  0s\nUsage:                 0 input, 0 output, 0 cache read, 0 cache write';
  assert.deepEqual(parseUsageCommand(usageResult(cost), now), { ok: false, error: 'Not signed in to a Claude subscription', signedOut: true });
  assert.deepEqual(parseUsageCommand(usageResult('You are currently using your subscription to power your Claude Code usage\n\nFailed to load usage data'), now), {
    ok: false,
    error: 'Claude Code: Failed to load usage data',
  });
  // An older Claude Code sent "/usage" to the model.
  assert.deepEqual(parseUsageCommand(line({ type: 'result', is_error: false, num_turns: 1, result: 'OK' }), now), {
    ok: false,
    error: 'This version of Claude Code cannot run /usage with -p: update Claude Code',
  });
  // The result is found after other output.
  assert.ok(parseUsageCommand(`warning: something\n${usageResult('Current session: 5% used')}\n`, now)?.ok);
  assert.equal(parseUsageCommand('', now), undefined);
  assert.equal(parseUsageCommand("'claude' is not recognized as an internal or external command", now), undefined);
});

test('isPlainEmail accepts emails safe to fill in and to pass through cmd.exe', () => {
  assert.equal(isPlainEmail('me.work+claude@example.co'), true);
  assert.equal(isPlainEmail(' me@example.com '), true);
  assert.equal(isPlainEmail('Account 1'), false);
  assert.equal(isPlainEmail('a&b@example.com'), false);
  assert.equal(isPlainEmail('a%PATH%@example.com'), false);
  assert.equal(isPlainEmail('me@localhost'), false);
});

test('formatDuration counts down like the view: minutes, hours and minutes, days and hours', () => {
  const min = 60_000;
  assert.equal(formatDuration(0), '1m');
  assert.equal(formatDuration(45 * min), '45m');
  assert.equal(formatDuration(60 * min), '1h');
  assert.equal(formatDuration(130 * min), '2h 10m');
  assert.equal(formatDuration(24 * 60 * min), '1d');
  assert.equal(formatDuration((3 * 24 + 4) * 60 * min), '3d 4h');
});

test('briefUsage shows the window closest to its limit, with the time to its reset', () => {
  const now = 1_000_000_000_000;
  const h = 3600_000;
  assert.equal(briefUsage([], now), undefined);
  assert.deepEqual(
    briefUsage(
      [
        { key: 'five_hour', percent: 38.4, resetsAt: now + 2 * h + 10 * 60_000 },
        { key: 'seven_day', percent: 21, resetsAt: now + 50 * h },
      ],
      now,
    ),
    { text: '38% 2h 10m', percent: 38.4, key: 'five_hour', left: '2h 10m' },
  );
  assert.deepEqual(
    briefUsage(
      [
        { key: 'five_hour', percent: 10, resetsAt: now + h },
        { key: 'seven_day', percent: 91, resetsAt: now + 76 * h },
      ],
      now,
    ),
    { text: '91% 3d 4h', percent: 91, key: 'seven_day', left: '3d 4h' },
  );
  // A tie goes to the 5-hour window; no countdown without a reset time.
  assert.deepEqual(briefUsage([{ key: 'five_hour', percent: 50 }, { key: 'seven_day', percent: 50, resetsAt: now + h }], now), {
    text: '50%',
    percent: 50,
    key: 'five_hour',
    left: undefined,
  });
});
