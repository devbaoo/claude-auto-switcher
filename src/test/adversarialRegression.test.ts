import * as assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { Controller } from '../controller';
import { createSidecarRoutes } from '../sidecar';
import { FileKeyProtector } from '../store';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('writeClaudeSettingsToken handles concurrent cross-process writes without EPERM or lost keys', async (t) => {
  const root = makeTempDir('cas-reg-settings-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const claudeDir = path.join(root, 'claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const settingsFile = path.join(claudeDir, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({ model: 'opus', permissions: { allow: ['Bash'] } }, null, 2));

  const terminalEnvJs = path.resolve(__dirname, '..', 'terminalEnv.js');
  const workerScript = path.join(root, 'worker.js');
  fs.writeFileSync(
    workerScript,
    [
      `const { writeClaudeSettingsToken } = require(${JSON.stringify(terminalEnvJs)});`,
      `const [,, dir, prefix, countStr] = process.argv;`,
      `const count = Number(countStr);`,
      `(async () => {`,
      `  for (let i = 0; i < count; i++) {`,
      `    await writeClaudeSettingsToken('sk-ant-oat01-' + prefix + '-' + i + '-abcdefghijklmnop', dir);`,
      `  }`,
      `})().catch((e) => { console.error(e); process.exit(1); });`,
    ].join('\n'),
  );

  const runWorker = (prefix: string) =>
    new Promise<void>((resolve, reject) => {
      const p = spawn(process.execPath, [workerScript, claudeDir, prefix, '25'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      p.stderr.on('data', (d) => {
        err += d.toString();
      });
      p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Worker ${prefix} exited ${code}: ${err}`))));
    });

  await Promise.all([runWorker('W1'), runWorker('W2')]);

  const parsed = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as {
    model?: string;
    permissions?: { allow?: string[] };
    env?: { CLAUDE_CODE_OAUTH_TOKEN?: string };
  };
  assert.equal(parsed.model, 'opus');
  assert.deepEqual(parsed.permissions, { allow: ['Bash'] });
  assert.match(parsed.env?.CLAUDE_CODE_OAUTH_TOKEN ?? '', /^sk-ant-oat01-W[12]-24-/);
  const leftovers = fs.readdirSync(claudeDir).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test('sidecar POST /api/message runSetupToken routes to Controller.runSetupToken', async (t) => {
  const root = makeTempDir('cas-reg-setup-token-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let launchedCount = 0;
  const ctrl = new Controller({
    dataDir: path.join(root, 'data'),
    claudeConfigDir: path.join(root, 'claude'),
    homeDir: path.join(root, 'home'),
    keyProtector: new FileKeyProtector(),
    stderrLog: false,
    launchSetupTokenTerminal: async () => {
      launchedCount++;
      return true;
    },
  });
  t.after(() => ctrl.dispose());
  await ctrl.init({ daemon: false });

  const routes = createSidecarRoutes(ctrl);
  await routes.handleApi('GET', '/api/state', { rev: '-1' });

  const res = await routes.handleApi('POST', '/api/message', {}, { type: 'command', command: 'runSetupToken' });
  assert.equal(res.status, 200);
  const body = res.body as { ok?: boolean; result?: { launched?: boolean } };
  assert.equal(body.ok, true);
  assert.equal(body.result?.launched, true);
  assert.equal(launchedCount, 1);
});

test('sidecar POST /api/message autoContinue toggles afterSwitch and exposes logo.svg', async (t) => {
  const root = makeTempDir('cas-reg-continue-ui-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const ctrl = new Controller({
    dataDir: path.join(root, 'data'),
    claudeConfigDir: path.join(root, 'claude'),
    homeDir: path.join(root, 'home'),
    keyProtector: new FileKeyProtector(),
    stderrLog: false,
  });
  t.after(() => ctrl.dispose());
  await ctrl.init({ daemon: false });

  const routes = createSidecarRoutes(ctrl);
  assert.equal(routes.getMediaAsset('logo.svg').status, 200);
  assert.equal(routes.getMediaAsset('logo.svg').contentType, 'image/svg+xml; charset=utf-8');

  const offRes = await routes.handleApi('POST', '/api/message', {}, { type: 'command', command: 'autoContinueOff' });
  assert.equal(offRes.status, 200);
  assert.equal(ctrl.configStore.get().afterSwitch, 'notify');

  const onRes = await routes.handleApi('POST', '/api/message', {}, { type: 'command', command: 'autoContinueOn' });
  assert.equal(onRes.status, 200);
  assert.equal(ctrl.configStore.get().afterSwitch, 'continue');
});

test('Controller honors process.env.CLAUDE_CONFIG_DIR when options.claudeConfigDir is omitted', async (t) => {
  const root = makeTempDir('cas-reg-env-dir-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const customClaudeDir = path.join(root, 'custom-claude');
  fs.mkdirSync(customClaudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(customClaudeDir, 'settings.json'),
    JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-envdir-11111111111111111111wxyz' } }),
  );

  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = customClaudeDir;
  t.after(() => {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
  });

  const ctrl = new Controller({
    dataDir: path.join(root, 'data'),
    homeDir: path.join(root, 'empty-home'),
    keyProtector: new FileKeyProtector(),
    stderrLog: false,
  });
  t.after(() => ctrl.dispose());
  await ctrl.init({ daemon: false });

  const acc = await ctrl.importCurrentToken();
  assert.equal(acc.tokenHint, '…wxyz');
});
