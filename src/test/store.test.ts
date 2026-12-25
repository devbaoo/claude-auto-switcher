import { strict as assert } from 'assert';
import * as fs from 'fs';
import { after, test } from 'node:test';
import * as os from 'os';
import * as path from 'path';
import { TOKEN_VAR } from '../core';
import {
  AccountStore,
  ConfigStore,
  dataDir,
  DpapiKeyProtector,
  FileKeyProtector,
  KeyProtector,
  migrateFromVsCodeIfNeeded,
  SecretStore,
  StateStore,
} from '../store';
import {
  ClaudeSettingsError,
  readClaudeSettingsEnv,
  readClaudeSettingsToken,
  writeClaudeSettingsToken,
} from '../terminalEnv';
import { ADD_FROM, buildViewPayload, COMMANDS, ViewState } from '../view';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-acct-store-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

let seq = 0;
function tmpDir(name = 'case'): string {
  const d = path.join(root, `${name}-${seq++}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

const TOKEN_1 = 'sk-ant-oat01-' + '1'.repeat(95);
const TOKEN_2 = 'sk-ant-oat01-' + '2'.repeat(95);
const BOT_TOKEN = '123456789:' + 'A'.repeat(35);

function xorProtector(mask = 0x5a): KeyProtector {
  return {
    async wrap(key: Buffer): Promise<string> {
      return Buffer.from(key.map((b) => b ^ mask)).toString('base64');
    },
    async unwrap(wrapped: string): Promise<Buffer> {
      const buf = Buffer.from(wrapped.trim(), 'base64');
      return Buffer.from(buf.map((b) => b ^ mask));
    },
  };
}

test('dataDir uses CLAUDE_AUTO_SWITCHER_DATA_DIR override when set', () => {
  const prev = process.env.CLAUDE_AUTO_SWITCHER_DATA_DIR;
  try {
    process.env.CLAUDE_AUTO_SWITCHER_DATA_DIR = path.join(root, 'custom-data');
    assert.equal(dataDir(), path.join(root, 'custom-data'));
    delete process.env.CLAUDE_AUTO_SWITCHER_DATA_DIR;
    assert.equal(dataDir(), path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'claude-auto-switcher'));
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_AUTO_SWITCHER_DATA_DIR;
    else process.env.CLAUDE_AUTO_SWITCHER_DATA_DIR = prev;
  }
});

test('SecretStore encrypts with AES-256-GCM envelope and roundtrips tokens across instances', async () => {
  const d = tmpDir('secrets');
  const file = path.join(d, 'secrets.json');
  const protector = xorProtector(0x3c);
  const storeA = new SecretStore(file, protector);

  assert.deepEqual(await storeA.read(), { tokens: {} });
  assert.equal(fs.existsSync(file), false);

  await storeA.setToken('acct-1', TOKEN_1);

  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes(TOKEN_1), 'plaintext OAuth token must not appear on disk');
  const envelope = JSON.parse(raw);
  assert.equal(envelope.v, 1);
  assert.equal(envelope.alg, 'aes-256-gcm');

  const storeB = new SecretStore(file, protector);
  assert.equal(await storeB.getToken('acct-1'), TOKEN_1);

  // External mutation by storeB is observed by storeA
  await storeB.setToken('acct-2', TOKEN_2);
  assert.equal(await storeA.getToken('acct-2'), TOKEN_2);

  await storeA.deleteToken('acct-1');
  assert.equal(await storeB.getToken('acct-1'), undefined);
  assert.deepEqual(fs.readdirSync(d).sort(), ['secrets.json', 'secrets.key']);
});

test('SecretStore NEVER overwrites existing secrets.json or regenerates key on unwrap/decrypt failure', async () => {
  const d = tmpDir('secrets-invariant');
  const file = path.join(d, 'secrets.json');
  const keyFile = path.join(d, 'secrets.key');
  const store = new SecretStore(file, new FileKeyProtector());
  await store.setToken('acct-1', TOKEN_1);

  const originalCiphertext = fs.readFileSync(file, 'utf8');
  const originalKey = fs.readFileSync(keyFile, 'utf8');

  // 1. Wrong KeyProtector (decrypt / auth tag mismatch)
  const wrongStore = new SecretStore(file, xorProtector(0xff));
  await assert.rejects(() => wrongStore.read(), /Failed to decrypt|Invalid unwrapped key/);
  await assert.rejects(() => wrongStore.setToken('acct-2', TOKEN_2), /Failed to decrypt|Invalid unwrapped key/);
  assert.equal(fs.readFileSync(file, 'utf8'), originalCiphertext);
  assert.equal(fs.readFileSync(keyFile, 'utf8'), originalKey);

  // 2. Throwing KeyProtector.unwrap
  const failingProtector: KeyProtector = {
    async wrap(k) {
      return k.toString('base64');
    },
    async unwrap() {
      throw new Error('DPAPI unavailable');
    },
  };
  const failingStore = new SecretStore(file, failingProtector);
  await assert.rejects(() => failingStore.read(), /DPAPI unavailable/);
  await assert.rejects(() => failingStore.setToken('acct-2', TOKEN_2), /DPAPI unavailable/);
  assert.equal(fs.readFileSync(file, 'utf8'), originalCiphertext);
  assert.equal(fs.readFileSync(keyFile, 'utf8'), originalKey);

  // 3. Missing key file while secrets.json exists -> must refuse to generate a new key or overwrite secrets.json
  fs.rmSync(keyFile);
  const missingKeyStore = new SecretStore(file, new FileKeyProtector());
  await assert.rejects(() => missingKeyStore.read(), /missing key file/);
  await assert.rejects(() => missingKeyStore.setToken('acct-2', TOKEN_2), /missing key file/);
  assert.equal(fs.existsSync(keyFile), false);
  assert.equal(fs.readFileSync(file, 'utf8'), originalCiphertext);
});

test('StateStore and AccountStore persist activeMode/activeAccountId, reload on external change, and recover stale locks', async () => {
  const d = tmpDir('state');
  const stateFile = path.join(d, 'state.json');
  const secretsFile = path.join(d, 'secrets.json');

  const stateA = new StateStore(stateFile);
  const secretsA = new SecretStore(secretsFile, new FileKeyProtector());
  const accountsA = new AccountStore(stateA, secretsA);

  let changeCount = 0;
  const sub = accountsA.onDidChange(() => changeCount++);

  const a1 = await accountsA.add('work@example.com', TOKEN_1);
  const a2 = await accountsA.add('personal@example.com', TOKEN_2);
  await stateA.mutate((s) => {
    s.activeMode = 'account';
    s.activeAccountId = a1.id;
  });

  assert.equal(accountsA.list().length, 2);
  assert.equal(changeCount, 2);
  assert.equal((await accountsA.findByToken(TOKEN_2))?.id, a2.id);

  // External process instance mutates state.json
  const stateB = new StateStore(stateFile);
  const secretsB = new SecretStore(secretsFile, new FileKeyProtector());
  const accountsB = new AccountStore(stateB, secretsB);
  await accountsB.move(a2.id, -1);
  await stateB.mutate((s) => {
    s.activeAccountId = a2.id;
  });

  assert.deepEqual(
    accountsA.list().map((x) => x.id),
    [a2.id, a1.id],
  );
  assert.equal(stateA.get().activeAccountId, a2.id);

  // Stale lock recovery (> 5s old lockfile)
  const lockFile = `${stateFile}.lock`;
  fs.writeFileSync(lockFile, '99999:dead-owner');
  const past = new Date(Date.now() - 10_000);
  fs.utimesSync(lockFile, past, past);

  await accountsA.update(a1.id, (x) => {
    x.label = 'work-renamed';
  });
  assert.equal(accountsA.get(a1.id)?.label, 'work-renamed');
  assert.equal(fs.existsSync(lockFile), false);

  // Removing active account clears activeAccountId
  await accountsA.remove(a2.id);
  assert.equal(stateA.get().activeAccountId, undefined);
  assert.equal(stateA.get().activeMode, 'other');

  sub.dispose();
  accountsA.dispose();
  assert.deepEqual(fs.readdirSync(d).sort(), ['secrets.json', 'secrets.key', 'state.json']);
});

test('StateStore.mutate leaves cache and disk unchanged when fn throws', async () => {
  const d = tmpDir('state-rollback');
  const stateFile = path.join(d, 'state.json');
  const store = new StateStore(stateFile);

  await store.mutate((s) => {
    s.activeMode = 'account';
    s.activeAccountId = 'a1';
    s.accounts.push({ id: 'a1', label: 'Primary', enabled: true, tokenHint: '…1111', addedAt: 100 });
  });
  const beforeDisk = fs.readFileSync(stateFile, 'utf8');

  await assert.rejects(
    () =>
      store.mutate((s) => {
        s.activeAccountId = 'dirty';
        s.accounts[0].label = 'Mutated';
        s.accounts.push({ id: 'a2', label: 'Uncommitted', enabled: true, tokenHint: '…2222', addedAt: 200 });
        throw new Error('simulated failure');
      }),
    /simulated failure/,
  );

  assert.equal(store.get().activeAccountId, 'a1');
  assert.equal(store.get().accounts.length, 1);
  assert.equal(store.get().accounts[0].label, 'Primary');
  assert.equal(fs.readFileSync(stateFile, 'utf8'), beforeDisk);
});

test('ConfigStore validates ranges, maps legacy afterSwitch, and reloads external updates', async () => {
  const d = tmpDir('config');
  const file = path.join(d, 'config.json');
  const cfgA = new ConfigStore(file);
  const cfgB = new ConfigStore(file);

  assert.equal(cfgA.get().afterSwitch, 'continue');
  assert.equal(cfgA.get().autoSwitch, true);

  await cfgA.update({
    switchAtPercent: 140,
    fallbackCooldownMinutes: -5,
    afterSwitch: 'restartExtensions' as unknown as 'continue',
    projectsDir: '/tmp/proj',
  });
  assert.equal(cfgB.get().switchAtPercent, 100);
  assert.equal(cfgB.get().fallbackCooldownMinutes, 1);
  assert.equal(cfgB.get().afterSwitch, 'continue');
  assert.equal(cfgB.get().projectsDir, '/tmp/proj');

  await cfgB.update({ afterSwitch: 'none', useInTerminals: false });
  assert.equal(cfgA.get().afterSwitch, 'none');
  assert.equal(cfgA.get().useInTerminals, false);
});

test('migrateFromVsCodeIfNeeded copies usage-logins, imports settings non-destructively, and skips once state.json exists', async () => {
  const d = tmpDir('migrate');
  const pluginData = path.join(d, 'plugin_data');
  const vsGlobal = path.join(d, 'vscode-global');
  const vsSettingsFile = path.join(d, 'vscode-settings.json');
  const claudeDir = path.join(d, 'claude-home');

  fs.mkdirSync(path.join(vsGlobal, 'usage-logins', 'acct-uuid-1'), { recursive: true });
  fs.writeFileSync(path.join(vsGlobal, 'usage-logins', 'acct-uuid-1', '.credentials.json'), '{"claudeAiOauth":{}}');

  fs.writeFileSync(
    vsSettingsFile,
    `{
      // user comment in VS Code settings
      "claudeAccounts.autoSwitch": false,
      "claudeAccounts.switchAtPercent": 80,
      "claudeAccounts.afterSwitch": "restartClaude",
      "claudeAccounts.fallbackCooldownMinutes": 45,
      "claudeCode.environmentVariables": [
        { "name": "OTHER", "value": "1" },
        { "name": "${TOKEN_VAR}", "value": "${TOKEN_1}" }
      ],
    }`,
  );

  const res = await migrateFromVsCodeIfNeeded({
    dataDir: pluginData,
    vsCodeGlobalStorageDir: vsGlobal,
    vsCodeSettingsFile: vsSettingsFile,
    claudeConfigDir: claudeDir,
    homeDir: d,
  });

  assert.equal(res.migrated, true);
  assert.equal(res.copiedUsageLogins, 1);
  assert.equal(res.importedConfig, true);
  assert.equal(res.detectedToken, TOKEN_1);

  assert.equal(
    fs.readFileSync(path.join(pluginData, 'usage-logins', 'acct-uuid-1', '.credentials.json'), 'utf8'),
    '{"claudeAiOauth":{}}',
  );
  // VS Code source remained untouched
  assert.ok(fs.existsSync(path.join(vsGlobal, 'usage-logins', 'acct-uuid-1', '.credentials.json')));

  const cfg = new ConfigStore(path.join(pluginData, 'config.json')).get();
  assert.equal(cfg.autoSwitch, false);
  assert.equal(cfg.switchAtPercent, 80);
  assert.equal(cfg.afterSwitch, 'continue');
  assert.equal(cfg.fallbackCooldownMinutes, 45);

  // Subsequent run after state.json exists is a no-op
  await new StateStore(path.join(pluginData, 'state.json')).mutate((s) => {
    s.activeMode = 'login';
  });
  const second = await migrateFromVsCodeIfNeeded({
    dataDir: pluginData,
    vsCodeGlobalStorageDir: vsGlobal,
    vsCodeSettingsFile: vsSettingsFile,
    claudeConfigDir: claudeDir,
    homeDir: d,
  });
  assert.equal(second.migrated, false);
});

test('readClaudeSettingsEnv / writeClaudeSettingsToken preserve unrelated keys and abort on invalid JSON/JSONC', async () => {
  const d = tmpDir('claude-settings');
  const settingsFile = path.join(d, 'settings.json');

  // Missing file: read returns {}, clearing token does not create file
  assert.deepEqual(readClaudeSettingsEnv(d), {});
  assert.equal(readClaudeSettingsToken(d), undefined);
  assert.equal(await writeClaudeSettingsToken(undefined, d), false);
  assert.equal(fs.existsSync(settingsFile), false);

  // Seed unrelated keys and env vars
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({ model: 'sonnet', permissions: { allow: ['Bash'] }, env: { CUSTOM_FLAG: '1' } }, null, 2) + '\n',
  );

  assert.equal(await writeClaudeSettingsToken(TOKEN_1, d), true);
  assert.equal(await writeClaudeSettingsToken(TOKEN_1, d), false); // idempotent
  assert.equal(readClaudeSettingsToken(d), TOKEN_1);

  const written = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(written.model, 'sonnet');
  assert.deepEqual(written.permissions, { allow: ['Bash'] });
  assert.equal(written.env.CUSTOM_FLAG, '1');
  assert.equal(written.env[TOKEN_VAR], TOKEN_1);

  // Clear token -> keeps CUSTOM_FLAG and top-level keys
  assert.equal(await writeClaudeSettingsToken(undefined, d), true);
  assert.equal(readClaudeSettingsToken(d), undefined);
  const afterClear = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(afterClear.model, 'sonnet');
  assert.equal(afterClear.env.CUSTOM_FLAG, '1');
  assert.equal(Object.hasOwn(afterClear.env, TOKEN_VAR), false);

  // Invalid JSON / JSONC must throw ClaudeSettingsError and NEVER overwrite
  const jsonc = '{\n  // user comment\n  "model": "opus",\n}\n';
  fs.writeFileSync(settingsFile, jsonc);
  assert.throws(() => readClaudeSettingsEnv(d), ClaudeSettingsError);
  await assert.rejects(() => writeClaudeSettingsToken(TOKEN_2, d), ClaudeSettingsError);
  await assert.rejects(() => writeClaudeSettingsToken(undefined, d), ClaudeSettingsError);
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), jsonc);
});

test('view.ts buildViewPayload produces pure webview state without vscode', () => {
  const state: ViewState = {
    accounts: [{ id: 'a1', label: 'Work', enabled: true, tokenHint: '…1111', addedAt: 1 }],
    currentId: 'a1',
    now: 1000,
    autoSwitch: true,
    afterSwitch: 'continue',
    usage: {},
    usageLoading: false,
    usageChecking: [],
    using: 'account',
    loginSignedOut: true,
    version: '0.5.12',
    plans: { a1: 'pro' },
  };
  const payload = buildViewPayload(state);
  assert.equal(payload.accounts.length, 1);
  assert.equal(payload.accounts[0].current, true);
  assert.equal(payload.accounts[0].plan, 'pro');
  assert.equal(payload.loginLimit, null);
  assert.equal(COMMANDS.use, 'claudeAccounts.setCurrent');
  assert.equal(ADD_FROM.addBrowser, 'openBrowser');
});

if (process.platform === 'win32') {
  test('DpapiKeyProtector wraps and unwraps 32-byte key on Windows', async () => {
    const d = tmpDir('dpapi');
    const store = new SecretStore(path.join(d, 'secrets.json'), new DpapiKeyProtector());
    await store.setToken('win-acct', TOKEN_1);
    const reader = new SecretStore(path.join(d, 'secrets.json'), new DpapiKeyProtector());
    assert.equal(await reader.getToken('win-acct'), TOKEN_1);
  });
}
