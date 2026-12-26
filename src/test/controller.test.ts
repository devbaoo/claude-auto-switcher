import { strict as assert } from 'assert';
import * as fs from 'fs';
import { after, test } from 'node:test';
import * as os from 'os';
import * as path from 'path';
import { ContinueSessionOptions, Controller, ControllerOptions, formatStreamProgressEvent, resolvePromptMode } from '../controller';
import { claudeConfigFile, SESSIONS_SCOPE, StoredLogin, TOKEN_VAR } from '../core';
import { isNewerVersion } from '../updater';
import { FileKeyProtector } from '../store';
import { readClaudeSettingsToken } from '../terminalEnv';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-acct-ctrl-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

let seq = 0;
function makeDirs(name = 'case') {
  const base = path.join(root, `${name}-${seq++}`);
  const dataDir = path.join(base, 'data');
  const claudeDir = path.join(base, 'claude');
  const homeDir = path.join(base, 'home');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  return { base, dataDir, claudeDir, homeDir };
}

const TOKEN_A = 'sk-ant-oat01-' + 'A'.repeat(95);
const TOKEN_B = 'sk-ant-oat01-' + 'B'.repeat(95);
const TOKEN_C = 'sk-ant-oat01-' + 'C'.repeat(95);

function createController(
  dirs: { dataDir: string; claudeDir: string; homeDir: string },
  extra: Partial<ControllerOptions> = {},
): Controller {
  return new Controller({
    dataDir: dirs.dataDir,
    claudeConfigDir: dirs.claudeDir,
    homeDir: dirs.homeDir,
    keyProtector: new FileKeyProtector(),
    version: '0.5.12',
    ...extra,
  });
}

test('auto-switch on rate_limit and auth transcript events, and switchBackWhenReset', async () => {
  const dirs = makeDirs('autoswitch');
  let now = 1_700_000_000_000;
  const ctrl = createController(dirs, { now: () => now });
  await ctrl.init({ daemon: false });

  try {
    const a = await ctrl.addAccountWithToken(TOKEN_A, 'Primary');
    const b = await ctrl.addAccountWithToken(TOKEN_B, 'Backup');
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, a.id);
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_A);

    // Rate limit on Primary -> auto-switches to Backup
    const resetAt = now + 60_000;
    await ctrl.onTranscriptEvent(
      {
        kind: 'rate_limit',
        timestamp: now,
        resetsAt: resetAt,
        limitType: 'five_hour',
        text: "You've hit your 5-hour limit",
      },
      path.join(dirs.claudeDir, 'projects', 'demo', 's1.jsonl'),
    );

    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, b.id);
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_B);
    assert.equal(ctrl.accountStore.get(a.id)?.limitedUntil, resetAt);

    // Advance time past resetAt and run tick() -> switchBackWhenReset returns to Primary
    now = resetAt + 1000;
    await ctrl.tick();
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, a.id);
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_A);
    assert.equal(ctrl.accountStore.get(a.id)?.limitedUntil, undefined);

    // Manual switch sets handPick, preventing immediate switchBackWhenReset
    await ctrl.switchTo(b.id, { reason: 'manual', force: true });
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, b.id);
    await ctrl.tick();
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, b.id);

    // Auth failure on Backup -> auto-switches back to Primary
    await ctrl.onTranscriptEvent(
      {
        kind: 'auth',
        timestamp: now,
        text: `401 Invalid token ${TOKEN_B}`,
      },
      path.join(dirs.claudeDir, 'projects', 'demo', 's2.jsonl'),
    );
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, a.id);
    assert.ok(ctrl.accountStore.get(b.id)?.authFailedAt !== undefined);
    assert.ok(!ctrl.accountStore.get(b.id)?.authError?.includes(TOKEN_B));
  } finally {
    ctrl.dispose();
  }
});

test('switchAtPercent threshold switches early when fresh readings exist', async () => {
  const dirs = makeDirs('threshold');
  const now = 1_700_000_000_000;
  const ctrl = createController(dirs, { now: () => now });
  await ctrl.init({ daemon: false });

  try {
    const a = await ctrl.addAccountWithToken(TOKEN_A, 'A');
    const b = await ctrl.addAccountWithToken(TOKEN_B, 'B');
    await ctrl.stateStore.mutate((s) => {
      s.usage[a.id] = {
        fetchedAt: now - 10_000,
        windows: [{ key: 'five_hour', percent: 85, resetsAt: now + 3_600_000 }],
      };
      s.usage[b.id] = {
        fetchedAt: now - 10_000,
        windows: [{ key: 'five_hour', percent: 15, resetsAt: now + 3_600_000 }],
      };
    });

    await ctrl.updateConfig({ switchAtPercent: 80 });
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, b.id);
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_B);
  } finally {
    ctrl.dispose();
  }
});

test('useInTerminals: false clears ~/.claude/settings.json while preserving activeAccountId and /login clearing works', async () => {
  const dirs = makeDirs('useInTerminals');
  const ctrl = createController(dirs);
  await ctrl.init({ daemon: false });

  try {
    const a = await ctrl.addAccountWithToken(TOKEN_A, 'Work');
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_A);

    // Disable useInTerminals -> clears settings.json, preserves activeMode & activeAccountId
    await ctrl.updateConfig({ useInTerminals: false });
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), undefined);
    assert.equal(ctrl.stateStore.get().activeMode, 'account');
    assert.equal(ctrl.stateStore.get().activeAccountId, a.id);
    assert.equal(ctrl.getViewPayload().using, 'account');
    assert.equal(ctrl.getViewPayload().accounts[0].current, true);

    // Re-enable useInTerminals -> restores active account token to settings.json
    await ctrl.updateConfig({ useInTerminals: true });
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_A);

    // Switch to /login -> clears settings.json, activeMode === 'login'
    const loginRes = await ctrl.useClaudeLogin({ force: true });
    assert.equal(loginRes.switched, true);
    assert.equal(ctrl.stateStore.get().activeMode, 'login');
    assert.equal(ctrl.stateStore.get().activeAccountId, undefined);
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), undefined);

    // Switch back to account A, then verify withMainTokenTemporarilyCleared clears during fn and restores after
    await ctrl.switchTo(a.id, { reason: 'manual', force: true });
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_A);

    let seenDuringClear: string | undefined = 'not-checked';
    await ctrl.withMainTokenTemporarilyCleared(async () => {
      seenDuringClear = readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir);
    });
    assert.equal(seenDuringClear, undefined);
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_A);

    // Even when fn throws, settings.json token is restored
    await assert.rejects(
      ctrl.withMainTokenTemporarilyCleared(async () => {
        assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), undefined);
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_A);
  } finally {
    ctrl.dispose();
  }
});

test('withMainTokenTemporarilyCleared wraps /login usage check and SetupTokenRun', async () => {
  const dirs = makeDirs('clear-login');
  const observedDuringUsage: Array<string | undefined> = [];
  let observedDuringSetupStart: string | undefined = 'unset';

  const ctrl = createController(dirs, {
    fetchLoginUsage: async () => {
      observedDuringUsage.push(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir));
      return { ok: true, windows: [{ key: 'five_hour', percent: 12 }] };
    },
    createSetupTokenRun: () => {
      observedDuringSetupStart = readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir);
      return {
        url: Promise.resolve('https://claude.ai/oauth?state=abc'),
        token: new Promise((resolve) => setTimeout(() => resolve(TOKEN_B), 30)),
        cancel: () => undefined,
      };
    },
  });
  await ctrl.init({ daemon: false });

  try {
    const a = await ctrl.addAccountWithToken(TOKEN_A, 'A');
    await ctrl.accountStore.setLoginAccount(a.id);
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_A);

    await ctrl.refreshUsage(a.id);
    assert.deepEqual(observedDuringUsage, [undefined]);
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_A);

    const signInRes = await ctrl.signIn({ kind: 'add', openBrowser: false, interactive: false });
    assert.equal(signInRes.url, 'https://claude.ai/oauth?state=abc');
    assert.equal(observedDuringSetupStart, undefined);

    // Wait for SetupTokenRun token resolution to complete and add account B
    for (let i = 0; i < 40 && !(ctrl.accountStore.list().length === 2 && !ctrl.getViewPayload().signIn); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(ctrl.accountStore.list().length, 2);
    assert.equal(ctrl.getViewPayload().signIn, null);
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_A);
  } finally {
    ctrl.dispose();
  }
});

test('PromptQueue never deadlocks when interactive: false or UI poll is stale, and resolves interactively when UI polls', async () => {
  const dirs = makeDirs('prompts');
  let now = 1_700_000_000_000;
  const ctrl = createController(dirs, { now: () => now });
  await ctrl.init({ daemon: false });

  try {
    await ctrl.addAccountWithToken(TOKEN_A, 'A');
    const b = await ctrl.addAccountWithToken(TOKEN_B, 'B');
    await ctrl.manageAccount({ action: 'disable', accountId: b.id });

    // Non-interactive -> returns needsConfirm immediately without blocking
    const nonInteractive = await ctrl.switchTo(b.id, { reason: 'manual', interactive: false });
    assert.equal(nonInteractive.switched, false);
    assert.equal(nonInteractive.needsConfirm, true);

    // Interactive but stale UI poll (> 10s ago) -> returns needsConfirm immediately without blocking
    ctrl.markUiPolled();
    now += 15_000;
    const staleUi = await ctrl.switchTo(b.id, { reason: 'manual', interactive: true });
    assert.equal(staleUi.switched, false);
    assert.equal(staleUi.needsConfirm, true);

    // Non-interactive remove without confirm: true -> rejects immediately
    await assert.rejects(() => ctrl.manageAccount({ action: 'remove', accountId: b.id, interactive: false }), /confirm: true/);

    // Live UI poll -> prompt blocks until resolved via resolvePrompt
    ctrl.markUiPolled();
    const pendingSwitch = ctrl.switchTo(b.id, { reason: 'manual', interactive: true });
    await new Promise((r) => setTimeout(r, 10));
    const poll = ctrl.getPollState(-1);
    assert.ok(poll.pendingPrompt, 'expected pendingPrompt when UI is live');
    assert.equal(ctrl.resolvePrompt(poll.pendingPrompt!.id, 'Use Anyway', 'Use Anyway'), true);

    const interactiveRes = await pendingSwitch;
    assert.equal(interactiveRes.switched, true);
    assert.equal(interactiveRes.accountId, b.id);
  } finally {
    ctrl.dispose();
  }
});

test('init({ daemon: false }) starts no background watchers/timers and does not auto-continue', async () => {
  const dirs = makeDirs('offline');
  let spawned = 0;
  const ctrl = createController(dirs, {
    spawnContinue: () => {
      spawned++;
      return { done: Promise.resolve({ code: 0 }), cancel: () => undefined };
    },
  });
  await ctrl.init({ daemon: false });

  try {
    await ctrl.addAccountWithToken(TOKEN_A, 'A');
    await ctrl.addAccountWithToken(TOKEN_B, 'B');
    await ctrl.onTranscriptEvent(
      { kind: 'rate_limit', timestamp: Date.now(), text: 'hit limit' },
      path.join(dirs.claudeDir, 'projects', 'p', 'sess-offline.jsonl'),
    );
    assert.equal(spawned, 0);
    const status = await ctrl.getStatusSnapshot();
    assert.equal(status.continuing, null);
  } finally {
    ctrl.dispose();
  }
});

test('zero secret leakage in getViewPayload, getStatusSnapshot, and getLogs', async () => {
  const dirs = makeDirs('secrets-redaction');
  const ctrl = createController(dirs);
  await ctrl.init({ daemon: false });

  try {
    await ctrl.addAccountWithToken(TOKEN_A, 'SecretAccount');
    ctrl.log.info(`debug token=${TOKEN_A}`);

    const viewJson = JSON.stringify(ctrl.getViewPayload());
    const statusJson = JSON.stringify(await ctrl.getStatusSnapshot());
    const logs = ctrl.getLogs();
    const logText = logs.lines.join('\n');

    assert.ok(!viewJson.includes(TOKEN_A), 'OAuth token leaked in getViewPayload');
    assert.ok(!statusJson.includes(TOKEN_A), 'OAuth token leaked in getStatusSnapshot');
    assert.ok(!logText.includes(TOKEN_A), 'OAuth token leaked in getLogs');
    assert.ok(logText.includes('sk-ant-…'));
  } finally {
    ctrl.dispose();
  }
});

test('moveLoginTo moves saved usage-login into ~/.claude inside withMainTokenTemporarilyCleared', async () => {
  const dirs = makeDirs('login-move');
  const calls: Array<{ dir: string | undefined; tokenCleared: boolean }> = [];
  const ctrl = createController(dirs, {
    readStoredLogin: async (cfgDir): Promise<StoredLogin | null> => {
      if (cfgDir) {
        return {
          refreshToken: 'sk-ant-ort01-saved-1',
          scopes: ['user:profile', 'user:inference', SESSIONS_SCOPE],
          accountUuid: 'uuid-b',
          subscriptionType: 'max',
        };
      }
      return null;
    },
    signInWithRefreshToken: async (cfgDir) => {
      calls.push({
        dir: cfgDir,
        tokenCleared: readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir) === undefined,
      });
    },
  });
  await ctrl.init({ daemon: false });

  try {
    await ctrl.addAccountWithToken(TOKEN_A, 'A');
    const b = await ctrl.accountStore.add('B', TOKEN_B, {
      usageLogin: { email: 'b@example.com', uuid: 'uuid-b', remote: true },
    });
    fs.mkdirSync(path.join(dirs.dataDir, 'usage-logins', b.id), { recursive: true });

    await ctrl.switchTo(b.id, { reason: 'manual', force: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].dir, dirs.claudeDir);
    assert.equal(calls[0].tokenCleared, true);
    assert.equal(ctrl.accountStore.get(b.id)?.login, true);
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_B);
  } finally {
    ctrl.dispose();
  }
});

test('bundledClaudeDir detection finds ~/.vscode/extensions/anthropic.claude-code-*', async () => {
  const dirs = makeDirs('bundled');
  const extBin = path.join(dirs.homeDir, '.vscode', 'extensions', 'anthropic.claude-code-2.1.50', 'resources', 'native-binary');
  fs.mkdirSync(extBin, { recursive: true });
  fs.writeFileSync(path.join(extBin, process.platform === 'win32' ? 'claude.exe' : 'claude'), '');

  const ctrl = createController(dirs);
  await ctrl.init({ daemon: false });
  try {
    const { claudeFallbackDir } = await import('../claudePath');
    assert.equal(claudeFallbackDir(), extBin);
  } finally {
    ctrl.dispose();
  }
});

test('auto-continue resumes paused session on new account, chains multi-account switches, and enforces loop cap', async () => {
  const dirs = makeDirs('auto-continue');
  const workDir = path.join(dirs.base, 'project');
  const projDir = path.join(dirs.claudeDir, 'projects', 'demo');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const sessionFile = path.join(projDir, 'sess-chain-1.jsonl');

  let now = 1_700_000_000_000;
  const spawns: Array<{ opts: ContinueSessionOptions; finish: (code: number | null) => void; cancelled: boolean }> = [];
  const ctrl = createController(dirs, {
    now: () => now,
    spawnContinue: (opts) => {
      let finish!: (res: { code: number | null }) => void;
      const done = new Promise<{ code: number | null }>((resolve) => {
        finish = resolve;
      });
      const rec = { opts, finish: (code: number | null) => finish({ code }), cancelled: false };
      spawns.push(rec);
      return {
        done,
        cancel: () => {
          rec.cancelled = true;
          finish({ code: null });
        },
      };
    },
  });
  await ctrl.init({ daemon: true });

  try {
    const a = await ctrl.addAccountWithToken(TOKEN_A, 'AcctA');
    const b = await ctrl.addAccountWithToken(TOKEN_B, 'AcctB');
    const c = await ctrl.addAccountWithToken(TOKEN_C, 'AcctC');
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, a.id);

    // Session runs on AcctA and stops with a rate_limit error
    fs.writeFileSync(
      sessionFile,
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(now).toISOString(),
        cwd: workDir,
        isApiErrorMessage: true,
        error: 'rate_limit',
        message: { stop_reason: 'end_turn', content: [] },
      }) + '\n',
    );
    now += 1000;

    // 1. Account A hits rate limit -> auto-switches to B AND auto-continues sess-chain-1 with TOKEN_B in workDir
    await ctrl.onTranscriptEvent({ kind: 'rate_limit', timestamp: now, text: '5-hour limit' }, sessionFile);
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, b.id);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].opts.sessionId, 'sess-chain-1');
    assert.equal(spawns[0].opts.cwd, workDir);
    assert.equal(spawns[0].opts.env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN_B);
    assert.equal(ctrl.getViewPayload().continuing?.accountLabel, 'AcctB');

    // Finish first continuation so next chained limit can continue again
    spawns[0].finish(0);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(ctrl.getViewPayload().continuing, null);

    // 2. Account B ALSO hits rate limit on the SAME sessionFile -> watcher owner was reassigned to B, so it chain-switches to C and continues!
    now += 5_000;
    await ctrl.onTranscriptEvent({ kind: 'rate_limit', timestamp: now, text: '5-hour limit' }, sessionFile);
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, c.id);
    assert.equal(spawns.length, 2);
    assert.equal(spawns[1].opts.env.CLAUDE_CODE_OAUTH_TOKEN, TOKEN_C);

    // 3. stopContinue cancels active run cleanly
    assert.equal(ctrl.stopContinue(), true);
    assert.equal(spawns[1].cancelled, true);
    assert.equal(ctrl.getViewPayload().continuing, null);

    // 4. afterSwitch: 'notify' switches without auto-continuing
    await ctrl.updateConfig({ afterSwitch: 'notify' });
    await ctrl.manageAccount({ action: 'clear_status', accountId: a.id });
    now += 5_000;
    await ctrl.onTranscriptEvent({ kind: 'rate_limit', timestamp: now, text: '5-hour limit' }, sessionFile);
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, a.id);
    assert.equal(spawns.length, 2);
  } finally {
    ctrl.dispose();
  }
});

test('auto-link on /login email updates loginAccount when .claude.json matches an account', async () => {
  const dirs = makeDirs('autolink');
  const cfgFile = claudeConfigFile(dirs.claudeDir, dirs.homeDir);
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({
      oauthAccount: { accountUuid: 'u-99', emailAddress: 'work@example.com', displayName: 'Work' },
    }),
  );

  const ctrl = createController(dirs);
  await ctrl.init({ daemon: false });
  try {
    const a = await ctrl.addAccountWithToken(TOKEN_A, 'work@example.com');
    await ctrl.tick();
    assert.equal(ctrl.accountStore.get(a.id)?.login, true);
    assert.equal(ctrl.getViewPayload().loginEmail, 'work@example.com');
    assert.equal(ctrl.getViewPayload().loginSignedOut, false);
  } finally {
    ctrl.dispose();
  }
});

test('writeClaudeSettingsToken preserves settings during Controller init when useInTerminals is true', async () => {
  const dirs = makeDirs('preserve-settings');
  const settingsPath = path.join(dirs.claudeDir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ model: 'opus', env: { FOO: 'bar', [TOKEN_VAR]: TOKEN_C } }, null, 2));

  const ctrl = createController(dirs);
  await ctrl.init({ daemon: false });
  try {
    assert.equal(ctrl.stateStore.get().activeMode, 'other');
    const imported = await ctrl.importCurrentToken({ label: 'Imported' });
    assert.equal(imported.tokenHint, '…' + TOKEN_C.slice(-4));
    const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(parsed.model, 'opus');
    assert.equal(parsed.env.FOO, 'bar');
  } finally {
    ctrl.dispose();
  }
});

test('auto-continue loop breaker stops after 3 attempts on the same session within 15 minutes', async () => {
  const dirs = makeDirs('auto-continue-cap');
  const projDir = path.join(dirs.claudeDir, 'projects', 'demo');
  fs.mkdirSync(projDir, { recursive: true });
  const sessionFile = path.join(projDir, 'sess-cap.jsonl');

  let now = 1_700_000_000_000;
  let spawnCount = 0;
  const ctrl = createController(dirs, {
    now: () => now,
    spawnContinue: () => {
      spawnCount++;
      return { done: Promise.resolve({ code: 0 }), cancel: () => undefined };
    },
  });
  await ctrl.init({ daemon: true });
  try {
    const a = await ctrl.addAccountWithToken(TOKEN_A, 'A');
    const b = await ctrl.addAccountWithToken(TOKEN_B, 'B');
    fs.writeFileSync(sessionFile, '');
    for (let i = 0; i < 4; i++) {
      now += 1000;
      const cur = ctrl.getViewPayload().accounts.find((x) => x.current);
      const other = cur?.id === a.id ? b : a;
      await ctrl.manageAccount({ action: 'clear_status', accountId: other.id });
      await ctrl.onTranscriptEvent({ kind: 'rate_limit', timestamp: now, text: 'limit' }, sessionFile);
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(spawnCount, 3);
  } finally {
    ctrl.dispose();
  }
});

test('defaultModel syncs to ~/.claude/settings.json and runClaudePrompt fails over & resumes across accounts', async () => {
  const dirs = makeDirs('run-claude-cli');
  const workDir = path.join(dirs.base, 'repo');
  fs.mkdirSync(workDir, { recursive: true });

  const calls: Array<{ args: string[]; token?: string; cwd: string }> = [];
  const ctrl = createController(dirs, {
    runClaudeCli: async ({ args, env, cwd }) => {
      calls.push({ args: [...args], token: env.CLAUDE_CODE_OAUTH_TOKEN, cwd });
      if (calls.length === 1) {
        return {
          code: 1,
          stderr: '',
          stdout: JSON.stringify({
            is_error: true,
            session_id: 'sess-run-42',
            result: `You've hit your 5-hour limit on ${TOKEN_A}`,
          }),
        };
      }
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify({
          is_error: false,
          session_id: 'sess-run-42',
          result: 'Implemented feature cleanly.',
          total_cost_usd: 0.04,
          duration_ms: 1200,
        }),
      };
    },
  });
  await ctrl.init({ daemon: false });

  try {
    const a = await ctrl.addAccountWithToken(TOKEN_A, 'AcctA');
    const b = await ctrl.addAccountWithToken(TOKEN_B, 'AcctB');
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, a.id);

    // Setting defaultModel writes "model" to ~/.claude/settings.json while keeping token intact
    await ctrl.updateConfig({ defaultModel: 'opus' });
    const settingsAfterOpus = JSON.parse(fs.readFileSync(path.join(dirs.claudeDir, 'settings.json'), 'utf8'));
    assert.equal(settingsAfterOpus.model, 'opus');
    assert.equal(settingsAfterOpus.env?.CLAUDE_CODE_OAUTH_TOKEN, TOKEN_A);
    assert.equal(ctrl.getViewPayload().defaultModel, 'opus');

    // Run without explicit model -> inherits defaultModel ("opus"), hits rate limit on A -> auto-switches to B -> resumes sess-run-42
    const res = await ctrl.runClaudePrompt({ prompt: 'Build widget', cwd: workDir });
    assert.equal(res.ok, true);
    assert.equal(res.result, 'Implemented feature cleanly.');
    assert.equal(res.sessionId, 'sess-run-42');
    assert.equal(res.accountId, b.id);
    assert.equal(res.accountLabel, 'AcctB');
    assert.equal(res.model, 'opus');
    assert.equal(res.attempts, 2);
    assert.deepEqual(res.switchedAccounts, ['AcctA -> AcctB']);

    assert.equal(calls.length, 2);
    assert.equal(calls[0].token, TOKEN_A);
    assert.ok(calls[0].args.includes('--model') && calls[0].args.includes('opus'));
    assert.ok(calls[0].args.includes('--permission-mode') && calls[0].args.includes('bypassPermissions'));
    assert.equal(calls[1].token, TOKEN_B);
    assert.ok(calls[1].args.includes('--resume') && calls[1].args.includes('sess-run-42'));
    assert.ok(calls[1].args.includes('Continue from where you stopped.'));

    // Clearing defaultModel removes "model" from settings.json
    await ctrl.updateConfig({ defaultModel: '' });
    const settingsAfterClear = JSON.parse(fs.readFileSync(path.join(dirs.claudeDir, 'settings.json'), 'utf8'));
    assert.equal(Object.hasOwn(settingsAfterClear, 'model'), false);
    assert.equal(settingsAfterClear.env?.CLAUDE_CODE_OAUTH_TOKEN, TOKEN_B);
  } finally {
    ctrl.dispose();
  }
});

test('usage_login auto-renames default Account N label to Gmail (with .claude.json fallback) and avoids duplicate rename suggestion', async () => {
  const dirs = makeDirs('gmail-autoname');
  fs.writeFileSync(
    claudeConfigFile(dirs.claudeDir, dirs.homeDir),
    JSON.stringify({ oauthAccount: { accountUuid: 'u-1', emailAddress: 'first@gmail.com', displayName: 'First' } }),
  );

  let finishLogin!: () => void;
  let capturedCfgDir = '';
  const ctrl = createController(dirs, {
    loginStatus: async () => ({ loggedIn: true }), // simulates missing email from `claude auth status`
    readStoredLogin: async () => ({
      refreshToken: 'rt-2',
      scopes: [SESSIONS_SCOPE],
      accountUuid: 'u-2',
      subscriptionType: 'max',
    }),
    createLoginRun: (_storageDir, cfgDir) => {
      capturedCfgDir = cfgDir;
      return {
        url: Promise.resolve('https://claude.ai/oauth?login=2'),
        done: new Promise<void>((resolve) => {
          finishLogin = resolve;
        }),
        cancel: () => undefined,
      };
    },
  });
  await ctrl.init({ daemon: false });

  try {
    await ctrl.addAccountWithToken(TOKEN_A, 'first@gmail.com');
    ctrl.markUiPolled();
    const acc2 = await ctrl.addAccountWithToken(TOKEN_B, undefined, { interactive: true });
    assert.equal(acc2.label, 'Account 2');

    // Interactive rename suggestion must NOT suggest Account 1's already-taken email
    const poll = ctrl.getPollState(-1);
    const renameEff = (poll.actions ?? []).find((e) => e.type === 'startRename');
    assert.ok(renameEff && renameEff.type === 'startRename');
    assert.equal(renameEff.suggested, undefined);

    // Completing usage_login on Account 2 reads email from .claude.json and auto-renames Account 2 -> second@gmail.com
    await ctrl.signIn({ kind: 'usage_login', accountId: acc2.id, openBrowser: false });
    fs.mkdirSync(capturedCfgDir, { recursive: true });
    fs.writeFileSync(
      claudeConfigFile(capturedCfgDir, dirs.homeDir),
      JSON.stringify({ oauthAccount: { accountUuid: 'u-2', emailAddress: 'second@gmail.com' } }),
    );
    finishLogin();

    for (let i = 0; i < 40 && ctrl.accountStore.get(acc2.id)?.label === 'Account 2'; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const updated = ctrl.accountStore.get(acc2.id);
    assert.equal(updated?.label, 'second@gmail.com');
    assert.equal(updated?.usageLogin?.email, 'second@gmail.com');
    assert.equal(updated?.usageLogin?.remote, true);
  } finally {
    ctrl.dispose();
  }
});

test('removing the currently active account clears its token from settings.json', async () => {
  const dirs = makeDirs('remove-active');
  const ctrl = createController(dirs);
  await ctrl.init({ daemon: false });

  try {
    const a = await ctrl.addAccountWithToken(TOKEN_A, 'A');
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_A);

    await ctrl.manageAccount({ action: 'remove', accountId: a.id, confirm: true });
    assert.equal(ctrl.stateStore.get().activeMode, 'other');
    assert.equal(ctrl.stateStore.get().activeAccountId, undefined);
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), undefined);
  } finally {
    ctrl.dispose();
  }
});

test('evaluateAutoSwitch respects switchOnAuthError: false', async () => {
  const dirs = makeDirs('auth-no-switch');
  const now = 1_700_000_000_000;
  const ctrl = createController(dirs, { now: () => now });
  await ctrl.init({ daemon: false });

  try {
    await ctrl.updateConfig({ autoSwitch: true, switchOnAuthError: false, switchBackWhenReset: false });
    const a = await ctrl.addAccountWithToken(TOKEN_A, 'A');
    const b = await ctrl.addAccountWithToken(TOKEN_B, 'B');
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, a.id);

    await ctrl.onTranscriptEvent({ kind: 'auth', timestamp: now, text: '401 invalid token' }, path.join(dirs.claudeDir, 'projects', 'p', 's.jsonl'));
    assert.ok(ctrl.accountStore.get(a.id)?.authFailedAt !== undefined);
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, a.id);

    // tick() -> evaluateAutoSwitch() must not switch away while switchOnAuthError is false
    await ctrl.tick();
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, a.id);

    // Enabling switchOnAuthError allows evaluateAutoSwitch() to switch away
    await ctrl.updateConfig({ switchOnAuthError: true });
    await ctrl.tick();
    assert.equal(ctrl.getViewPayload().accounts.find((x) => x.current)?.id, b.id);
  } finally {
    ctrl.dispose();
  }
});

test('Controller.init honors process.env.CLAUDE_CONFIG_DIR and consumes migrated.detectedToken', async () => {
  const dirs = makeDirs('env-and-migrated');
  const vsUserDir =
    process.platform === 'win32'
      ? path.join(dirs.homeDir, 'AppData', 'Roaming', 'Code', 'User')
      : process.platform === 'darwin'
        ? path.join(dirs.homeDir, 'Library', 'Application Support', 'Code', 'User')
        : path.join(dirs.homeDir, '.config', 'Code', 'User');
  fs.mkdirSync(vsUserDir, { recursive: true });
  fs.writeFileSync(
    path.join(vsUserDir, 'settings.json'),
    JSON.stringify({
      'claudeCode.environmentVariables': [{ name: TOKEN_VAR, value: TOKEN_C }],
    }),
  );

  const prevCfgDir = process.env.CLAUDE_CONFIG_DIR;
  const prevAppData = process.env.APPDATA;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.CLAUDE_CONFIG_DIR = dirs.claudeDir;
  if (process.platform === 'win32') process.env.APPDATA = path.join(dirs.homeDir, 'AppData', 'Roaming');
  if (process.platform === 'linux') process.env.XDG_CONFIG_HOME = path.join(dirs.homeDir, '.config');

  const ctrl = new Controller({
    dataDir: dirs.dataDir,
    homeDir: dirs.homeDir,
    keyProtector: new FileKeyProtector(),
    version: '0.5.12',
  });
  try {
    await ctrl.init({ daemon: false });
    assert.equal(ctrl.claudeConfigDir, dirs.claudeDir);
    assert.equal(ctrl.stateStore.get().activeMode, 'other');

    // settings.json has no token yet, so importCurrentToken falls back to migrated.detectedToken
    const imported = await ctrl.importCurrentToken({ label: 'Migrated' });
    assert.equal(imported.tokenHint, '…' + TOKEN_C.slice(-4));
    assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_C);
  } finally {
    ctrl.dispose();
    if (prevCfgDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevCfgDir;
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
  }
});

test('checkOneUsage passes process.env.CLAUDE_CONFIG_DIR when options.claudeConfigDir is omitted', async () => {
  const dirs = makeDirs('login-usage-env');
  const prevCfgDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dirs.claudeDir;

  const observed: Array<{ cfgDir: string | undefined; dataDir: string | undefined }> = [];
  const ctrl = new Controller({
    dataDir: dirs.dataDir,
    homeDir: dirs.homeDir,
    keyProtector: new FileKeyProtector(),
    version: '0.5.12',
    fetchLoginUsage: async (cfgDir, dataDir) => {
      observed.push({ cfgDir, dataDir });
      return { ok: true, windows: [{ key: 'five_hour', percent: 25 }] };
    },
  });
  try {
    await ctrl.init({ daemon: false });
    const a = await ctrl.addAccountWithToken(TOKEN_A, 'A');
    await ctrl.accountStore.setLoginAccount(a.id);

    await ctrl.refreshUsage(a.id);
    assert.deepEqual(observed, [{ cfgDir: dirs.claudeDir, dataDir: dirs.dataDir }]);
  } finally {
    ctrl.dispose();
    if (prevCfgDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevCfgDir;
  }
});

test('runClaudePrompt applies smart effort, lean MCP, and concise prompt flags with overrides', async () => {
  const dirs = makeDirs('run-lean-flags');
  const recordedArgs: string[][] = [];
  const ctrl = new Controller({
    dataDir: dirs.dataDir,
    claudeConfigDir: dirs.claudeDir,
    homeDir: dirs.homeDir,
    keyProtector: new FileKeyProtector(),
    runClaudeCli: async ({ args }) => {
      recordedArgs.push([...args]);
      return {
        stdout: JSON.stringify({ result: 'OK', session_id: 'sess-1', is_error: false }),
        stderr: '',
        code: 0,
      };
    },
  });
  await ctrl.init({ daemon: false });
  try {
    await ctrl.addAccountWithToken(TOKEN_A, 'Alpha', { interactive: false });

    await ctrl.runClaudePrompt({ prompt: 'quick check', model: 'haiku', cwd: dirs.dataDir });
    await ctrl.runClaudePrompt({ prompt: 'implement feature', model: 'sonnet', cwd: dirs.dataDir });
    await ctrl.runClaudePrompt({ prompt: 'deep review', model: 'opus', cwd: dirs.dataDir });
    await ctrl.runClaudePrompt({
      prompt: 'use solidcraft',
      model: 'sonnet',
      effort: 'xhigh',
      useMcp: true,
      concise: false,
      cwd: dirs.dataDir,
    });

    assert.equal(recordedArgs.length, 4);

    // 1. haiku -> effort=low, --strict-mcp-config, --no-chrome, --disable-slash-commands, concise flags
    assert.equal(recordedArgs[0][recordedArgs[0].indexOf('--effort') + 1], 'low');
    assert.ok(recordedArgs[0].includes('--strict-mcp-config'));
    assert.ok(recordedArgs[0].includes('--no-chrome'));
    assert.ok(recordedArgs[0].includes('--disable-slash-commands'));
    assert.ok(recordedArgs[0].includes('--exclude-dynamic-system-prompt-sections'));
    assert.ok(recordedArgs[0].includes('--append-system-prompt'));

    // 2. sonnet -> effort=medium, lean defaults
    assert.equal(recordedArgs[1][recordedArgs[1].indexOf('--effort') + 1], 'medium');
    assert.ok(recordedArgs[1].includes('--strict-mcp-config'));

    // 3. opus -> effort=high, lean defaults
    assert.equal(recordedArgs[2][recordedArgs[2].indexOf('--effort') + 1], 'high');
    assert.ok(recordedArgs[2].includes('--strict-mcp-config'));

    // 4. explicit overrides -> effort=xhigh, no --strict-mcp-config, no concise flags
    assert.equal(recordedArgs[3][recordedArgs[3].indexOf('--effort') + 1], 'xhigh');
    assert.ok(!recordedArgs[3].includes('--strict-mcp-config'));
    assert.ok(!recordedArgs[3].includes('--exclude-dynamic-system-prompt-sections'));
    assert.ok(!recordedArgs[3].includes('--append-system-prompt'));

    // 5. user-configured defaultEffort overrides Auto per-model default, and per-call effort + maxBudgetUsd still win
    await ctrl.updateConfig({ defaultEffort: 'max' });
    await ctrl.runClaudePrompt({ prompt: 'configured max', model: 'haiku', cwd: dirs.dataDir });
    await ctrl.runClaudePrompt({ prompt: 'per-call override', model: 'haiku', effort: 'low', maxBudgetUsd: 1.5, cwd: dirs.dataDir });
    assert.equal(recordedArgs[4][recordedArgs[4].indexOf('--effort') + 1], 'max');
    assert.equal(recordedArgs[5][recordedArgs[5].indexOf('--effort') + 1], 'low');
    assert.equal(recordedArgs[5][recordedArgs[5].indexOf('--max-budget-usd') + 1], '1.5');
  } finally {
    ctrl.dispose();
  }
});

test('checkForUpdates detects newer GitHub releases and supports dismiss/re-check', async () => {
  assert.equal(isNewerVersion('v1.0.4', '1.0.3'), true);
  assert.equal(isNewerVersion('1.1.0', '1.0.9'), true);
  assert.equal(isNewerVersion('1.0.3', '1.0.3'), false);
  assert.equal(isNewerVersion('1.0.2', '1.0.3'), false);
  assert.equal(isNewerVersion('invalid', '1.0.3'), false);

  const dirs = makeDirs('update-check');
  const ctrl = new Controller({
    dataDir: dirs.dataDir,
    claudeConfigDir: dirs.claudeDir,
    homeDir: dirs.homeDir,
    keyProtector: new FileKeyProtector(),
    version: '1.0.3',
    fetchLatestRelease: async () => ({
      tagName: 'v1.0.4',
      htmlUrl: 'https://github.com/devbaoo/claude-auto-switcher/releases/tag/v1.0.4',
      publishedAt: '2026-12-25T15:00:00Z',
    }),
  });
  await ctrl.init({ daemon: false });
  try {
    const info = await ctrl.checkForUpdates();
    assert.equal(info?.updateAvailable, true);
    assert.equal(info?.latestVersion, '1.0.4');
    assert.equal(ctrl.getViewPayload().update?.latestVersion, '1.0.4');
    assert.equal((await ctrl.getStatusSnapshot()).update?.latestVersion, '1.0.4');

    ctrl.dismissUpdate();
    assert.equal(ctrl.getViewPayload().update, null);

    // Explicit manual check re-surfaces the banner
    await ctrl.checkForUpdates({ notifyIfCurrent: true });
    assert.equal(ctrl.getViewPayload().update?.latestVersion, '1.0.4');
  } finally {
    ctrl.dispose();
  }
});

test('resolvePromptMode and runClaudePrompt auto-select Ponytail build/plan and read-only adversarial review modes', async () => {
  assert.equal(resolvePromptMode('fix bug in store.ts', undefined, true), 'build');
  assert.equal(resolvePromptMode('lên plan cho tính năng cache', undefined, true), 'plan');
  assert.equal(resolvePromptMode('review commit cuối giúp tôi', undefined, true), 'review');
  assert.equal(resolvePromptMode('soát lỗi file mcp.ts', undefined, true), 'review');
  assert.equal(resolvePromptMode('review this PR', 'build', true), 'build');
  assert.equal(resolvePromptMode('fix bug', 'raw', true), 'raw');
  assert.equal(resolvePromptMode('fix bug', undefined, false), 'raw');
  assert.equal(
    resolvePromptMode(
      'Recent conversation context:\nAssistant: Bạn xác nhận hoặc tắt plan mode, tôi sẽ bắt đầu từ L0.\n\nCurrent request:\n4 push trước nha rồi làm tiếp',
      undefined,
      true,
    ),
    'build',
  );
  assert.equal(
    resolvePromptMode(
      'Recent conversation context:\nUser: review PR #1\nAssistant: Done.\n\nCurrent request:\nfix the bug we found',
      undefined,
      true,
    ),
    'build',
  );

  const dirs = makeDirs('prompt-modes');
  const recorded: string[][] = [];
  const ctrl = new Controller({
    dataDir: dirs.dataDir,
    claudeConfigDir: dirs.claudeDir,
    homeDir: dirs.homeDir,
    keyProtector: new FileKeyProtector(),
    runClaudeCli: async ({ args }) => {
      recorded.push([...args]);
      return { stdout: JSON.stringify({ result: 'OK', session_id: 's1', is_error: false }), stderr: '', code: 0 };
    },
  });
  await ctrl.init({ daemon: false });
  try {
    await ctrl.addAccountWithToken(TOKEN_A, 'Alpha', { interactive: false });

    await ctrl.runClaudePrompt({ prompt: 'implement feature X', model: 'sonnet', cwd: dirs.dataDir });
    await ctrl.runClaudePrompt({ prompt: 'lên plan refactor watcher.ts', model: 'opus', cwd: dirs.dataDir });
    await ctrl.runClaudePrompt({ prompt: 'review last commit', model: 'opus', cwd: dirs.dataDir });

    // 1. build -> bypassPermissions + Ponytail build prompt
    assert.equal(recorded[0][recorded[0].indexOf('--permission-mode') + 1], 'bypassPermissions');
    assert.match(recorded[0][recorded[0].indexOf('--append-system-prompt') + 1], /Ponytail senior-dev mode/i);

    // 2. plan -> Ponytail planning prompt
    assert.match(recorded[1][recorded[1].indexOf('--append-system-prompt') + 1], /Ponytail planning mode/i);

    // 3. review -> auto read-only permissionMode=plan + Adversarial review prompt
    assert.equal(recorded[2][recorded[2].indexOf('--permission-mode') + 1], 'plan');
    assert.match(recorded[2][recorded[2].indexOf('--append-system-prompt') + 1], /Adversarial senior code-review mode/i);
    assert.equal(recorded[0][recorded[0].indexOf('--output-format') + 1], 'stream-json');
    assert.ok(recorded[0].includes('--verbose'));
  } finally {
    ctrl.dispose();
  }
});

test('runClaudePrompt parses multi-line stream-json output and prefers final result frame', async () => {
  const dirs = makeDirs('stream-json-parse');
  const ctrl = new Controller({
    dataDir: dirs.dataDir,
    claudeConfigDir: dirs.claudeDir,
    homeDir: dirs.homeDir,
    keyProtector: new FileKeyProtector(),
    runClaudeCli: async () => ({
      stdout: [
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-stream-1' }),
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working...' }] } }),
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'All slices completed.',
          session_id: 'sess-stream-1',
          total_cost_usd: 0.12,
          duration_ms: 420000,
        }),
      ].join('\n'),
      stderr: '',
      code: 0,
    }),
  });
  await ctrl.init({ daemon: false });
  try {
    await ctrl.addAccountWithToken(TOKEN_A, 'Alpha', { interactive: false });
    const res = await ctrl.runClaudePrompt({ prompt: 'finish L4 to L7', model: 'sonnet', cwd: dirs.dataDir });
    assert.equal(res.ok, true);
    assert.equal(res.result, 'All slices completed.');
    assert.equal(res.sessionId, 'sess-stream-1');
    assert.equal(res.costUsd, 0.12);
    assert.equal(res.durationMs, 420000);
  } finally {
    ctrl.dispose();
  }
});

test('formatStreamProgressEvent produces crisp relative progress lines for tool calls', () => {
  const cwd = 'c:\\Users\\Admin\\Desktop\\zalo-invora';
  assert.equal(
    formatStreamProgressEvent(
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'c:\\Users\\Admin\\Desktop\\zalo-invora\\apps\\server\\src\\inbox\\tasks.ts' } }] },
      }),
      cwd,
    ),
    '• Edit apps/server/src/inbox/tasks.ts',
  );
  assert.equal(
    formatStreamProgressEvent(
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'pnpm verify' } }] },
      }),
      cwd,
    ),
    '• Bash: pnpm verify',
  );
  assert.equal(formatStreamProgressEvent('{"type":"system","subtype":"init"}', cwd), undefined);
});


