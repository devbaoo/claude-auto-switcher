import { strict as assert } from 'assert';
import { ChildProcess, execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import { after, test } from 'node:test';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import { promisify } from 'util';
import * as vm from 'vm';
import { startOpenAiBridge } from '../bridge';
import { Controller, ControllerOptions } from '../controller';
import { dispatchMcpTool, startStdioMcpServer } from '../mcp';
import { createSidecarRoutes, startIpcServer } from '../sidecar';
import { FileKeyProtector } from '../store';
import { readClaudeSettingsToken } from '../terminalEnv';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(__dirname, '..', '..');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-acct-ag-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

let seq = 0;
function makeDirs(name = 'case') {
  const base = path.join(root, `${name}-${seq++}`);
  const dataDir = path.join(base, 'data');
  const homeDir = path.join(base, 'home');
  const claudeDir = path.join(homeDir, '.claude');
  const geminiConfigDir = path.join(base, 'gemini-config');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(geminiConfigDir, { recursive: true });
  return { base, dataDir, homeDir, claudeDir, geminiConfigDir };
}

const TOKEN_1 = 'sk-ant-oat01-' + '1'.repeat(95);
const TOKEN_2 = 'sk-ant-oat01-' + '2'.repeat(95);

const ORIGINAL_34_COMMANDS = [
  'claudeAccounts.add',
  'claudeAccounts.signIn',
  'claudeAccounts.addWithToken',
  'claudeAccounts.importCurrent',
  'claudeAccounts.enableAutoSwitch',
  'claudeAccounts.disableAutoSwitch',
  'claudeAccounts.pick',
  'claudeAccounts.setCurrent',
  'claudeAccounts.useClaudeLogin',
  'claudeAccounts.toggleLoginAccount',
  'claudeAccounts.switchNext',
  'claudeAccounts.switchPrevious',
  'claudeAccounts.markLimitedAndSwitch',
  'claudeAccounts.enable',
  'claudeAccounts.disable',
  'claudeAccounts.rename',
  'claudeAccounts.updateToken',
  'claudeAccounts.clearStatus',
  'claudeAccounts.moveUp',
  'claudeAccounts.moveDown',
  'claudeAccounts.remove',
  'claudeAccounts.runSetupToken',
  'claudeAccounts.usageSignIn',
  'claudeAccounts.usageSignOut',
  'claudeAccounts.loginForRemote',
  'claudeAccounts.telegram',
  'claudeAccounts.telegramConnect',
  'claudeAccounts.telegramOpen',
  'claudeAccounts.telegramStop',
  'claudeAccounts.telegramAllow',
  'claudeAccounts.telegramDisconnect',
  'claudeAccounts.refreshUsage',
  'claudeAccounts.checkingUsage',
  'claudeAccounts.showLog',
];

const ORIGINAL_9_SETTINGS = [
  'claudeAccounts.autoSwitch',
  'claudeAccounts.switchAtPercent',
  'claudeAccounts.switchOnAuthError',
  'claudeAccounts.switchBackWhenReset',
  'claudeAccounts.afterSwitch',
  'claudeAccounts.switchLogins',
  'claudeAccounts.useInTerminals',
  'claudeAccounts.fallbackCooldownMinutes',
  'claudeAccounts.projectsDir',
];

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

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

function httpGetJson(
  port: number,
  urlPath: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

class StdioMcpClient {
  private readonly child: ChildProcess;
  private readonly pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private buf = '';
  private stderr = '';

  constructor(env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [path.join(repoRoot, 'out', 'mcp.js')], {
      cwd: repoRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout!.setEncoding('utf8');
    this.child.stdout!.on('data', (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (typeof msg.id === 'number') {
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            this.pending.delete(msg.id);
            waiter.resolve(msg);
          }
        }
      }
    });
    this.child.stderr!.setEncoding('utf8');
    this.child.stderr!.on('data', (chunk: string) => {
      this.stderr += chunk;
    });
    this.child.on('exit', (code) => {
      for (const [, waiter] of this.pending) {
        waiter.reject(new Error(`MCP process exited (${code}): ${this.stderr}`));
      }
      this.pending.clear();
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out. stderr=${this.stderr}`));
      }, 25_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n');
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string; data?: unknown }> {
    const resp = await this.request('tools/call', { name, arguments: args });
    assert.equal(resp.error, undefined, `Unexpected JSON-RPC error: ${JSON.stringify(resp.error)}`);
    const result = resp.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
    const text = result.content[0]?.text ?? '';
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      /* error message text is plain text */
    }
    return { isError: result.isError === true, text, data };
  }

  close(): Promise<number | null> {
    return new Promise((resolve) => {
      if (this.child.exitCode !== null) {
        resolve(this.child.exitCode);
        return;
      }
      this.child.once('exit', (code) => resolve(code));
      this.child.stdin!.end();
    });
  }
}

test('VS Code packaging removal, Antigravity manifests, docs, and PLAN.md feature parity', async () => {
  for (const removed of ['.vscodeignore', '.github/workflows/publish.yml', 'src/claudeTabs.ts', 'src/extension.ts']) {
    assert.equal(fs.existsSync(path.join(repoRoot, removed)), false, `${removed} must be removed`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
  assert.equal((pkg.engines as Record<string, unknown> | undefined)?.vscode, undefined);
  for (const field of ['publisher', 'contributes', 'activationEvents', 'main']) {
    assert.equal(pkg[field], undefined, `package.json must not have ${field}`);
  }
  const devDeps = (pkg.devDependencies ?? {}) as Record<string, unknown>;
  assert.equal(devDeps['@types/vscode'], undefined);
  assert.equal(devDeps['@vscode/vsce'], undefined);

  const tsconfig = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tsconfig.json'), 'utf8')) as {
    compilerOptions?: { types?: string[] };
  };
  assert.ok(!tsconfig.compilerOptions?.types?.includes('vscode'), 'tsconfig.json must not include vscode types');

  const vscodeImportPattern = /^\s*import\s+(?:type\s+)?[\s\S]*?\bfrom\s+['"]vscode['"]/m;
  const vscodeRequirePattern = /\brequire\(\s*['"]vscode['"]\s*\)/;
  for (const tsFile of collectTsFiles(path.join(repoRoot, 'src'))) {
    const srcText = fs.readFileSync(tsFile, 'utf8');
    assert.equal(vscodeImportPattern.test(srcText), false, `Unexpected vscode import in ${tsFile}`);
    assert.equal(vscodeRequirePattern.test(srcText), false, `Unexpected vscode require in ${tsFile}`);
  }

  const pluginJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(pluginJson.name, 'claude-auto-switcher');
  assert.equal(pluginJson.displayName, 'TailSwap');
  assert.equal(pluginJson.version, pkg.version);
  assert.equal(pluginJson.mcpConfig, './mcp_config.json');
  assert.ok(fs.existsSync(path.join(repoRoot, String(pluginJson.logo))));

  const mcpConfig = JSON.parse(fs.readFileSync(path.join(repoRoot, 'mcp_config.json'), 'utf8')) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  assert.equal(mcpConfig.mcpServers.cas?.command, 'node');
  assert.deepEqual(mcpConfig.mcpServers.cas?.args, ['${PLUGIN_ROOT}/out/mcp.js']);

  const sidecarJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'sidecars', 'claude_accounts', 'sidecar.json'), 'utf8'),
  ) as {
    command: string;
    args: string[];
    restart_policy: string;
    has_web_ui: boolean;
    ui_config: { views: Array<{ path: string; entrypoint: string; title: string }> };
  };
  assert.equal(sidecarJson.command, 'node');
  assert.deepEqual(sidecarJson.args, ['main.mjs']);
  assert.equal(sidecarJson.restart_policy, 'always');
  assert.equal(sidecarJson.has_web_ui, true);
  assert.equal(sidecarJson.ui_config.views[0]?.path, '/');
  assert.equal(sidecarJson.ui_config.views[0]?.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');

  const mainMjsPath = path.join(repoRoot, 'sidecars', 'claude_accounts', 'main.mjs');
  await execFileAsync(process.execPath, ['--check', mainMjsPath]);
  const mainMjs = fs.readFileSync(mainMjsPath, 'utf8');
  assert.match(mainMjs, /SidecarApp/);
  assert.match(mainMjs, /createSidecarRoutes/);
  assert.match(mainMjs, /startIpcServer/);

  const skillMd = fs.readFileSync(path.join(repoRoot, 'skills', 'claude-accounts', 'SKILL.md'), 'utf8');
  const agentsMd = fs.readFileSync(path.join(repoRoot, 'rules', 'AGENTS.md'), 'utf8');
  assert.match(skillMd, /claude_accounts_status/);
  assert.match(agentsMd, /claude_accounts_status/);
  assert.match(agentsMd, /tokenHint/i);

  const planMd = fs.readFileSync(path.join(repoRoot, 'PLAN.md'), 'utf8');
  for (const cmd of ORIGINAL_34_COMMANDS) {
    assert.ok(planMd.includes(cmd), `PLAN.md must account for command ${cmd}`);
  }
  for (const setting of ORIGINAL_9_SETTINGS) {
    assert.ok(planMd.includes(setting), `PLAN.md must account for setting ${setting}`);
  }
});

test('Sidecar HTTP routes and ui.html bridge contract work end-to-end without leaking secrets', async () => {
  const dirs = makeDirs('sidecar');
  const ctrl = createController(dirs);
  await ctrl.init({ daemon: false });

  try {
    const routes = createSidecarRoutes(ctrl);

    const html = routes.getUiHtml();
    assert.match(html, /^<!DOCTYPE html>/i);
    assert.match(html, /<script src="\/preload\.js"><\/script>/);
    assert.match(html, /<link rel="stylesheet" href="\/media\/view\.css">/);
    assert.match(html, /<script src="\/media\/view\.js"><\/script>/);
    assert.match(html, /window\.sidecar\.fetch/);
    assert.match(html, /window\.sidecar\.ui\.openExternal/);
    assert.match(html, /window\.acquireVsCodeApi/);

    const cssRes = routes.getMediaAsset('view.css');
    assert.equal(cssRes.status, 200);
    assert.equal(cssRes.contentType, 'text/css; charset=utf-8');
    assert.ok(cssRes.body.includes('--cas-fg'));

    const logoRes = routes.getMediaAsset('logo.svg');
    assert.equal(logoRes.status, 200);
    assert.equal(logoRes.contentType, 'image/svg+xml; charset=utf-8');
    assert.match(logoRes.body, /<svg\b/);

    const jsRes = routes.getMediaAsset('view.js');
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.contentType, 'application/javascript; charset=utf-8');
    new vm.Script(jsRes.body);

    assert.equal(routes.getMediaAsset('other.txt').status, 404);

    // Inline script in ui.html must parse cleanly
    const inlineScripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
    assert.equal(inlineScripts.length, 1);
    new vm.Script(inlineScripts[0]);

    // GET /api/state?rev=0 -> changed: true + state + config + rev
    const initial = await routes.handleApi('GET', '/api/state', { rev: '0' });
    assert.equal(initial.status, 200);
    const initialBody = initial.body as { changed: boolean; rev: number; state?: unknown; config?: Record<string, unknown> };
    assert.equal(initialBody.changed, true);
    assert.ok(initialBody.state);
    assert.equal(initialBody.config?.autoSwitch, true);

    // GET /api/state?rev=<current> -> changed: false without state/config payload
    const unchanged = await routes.handleApi('GET', '/api/state', { rev: String(initialBody.rev) });
    assert.equal(unchanged.status, 200);
    assert.deepEqual(unchanged.body, { changed: false, rev: initialBody.rev, pendingPrompt: null });

    // POST /api/message addPaste + interactive /api/prompt roundtrip
    const addMsgPromise = routes.handleApi('POST', '/api/message', {}, { type: 'command', command: 'addPaste' });
    await new Promise((r) => setTimeout(r, 15));
    const pollWithPrompt = await routes.handleApi('GET', '/api/state', { rev: String(initialBody.rev) });
    const prompt = (pollWithPrompt.body as { pendingPrompt?: { id: string; kind: string } | null }).pendingPrompt;
    assert.ok(prompt && prompt.kind === 'input', 'expected pending input prompt for addPaste');

    const promptRes = await routes.handleApi('POST', '/api/prompt', {}, { id: prompt.id, action: 'submit', value: TOKEN_1 });
    assert.equal(promptRes.status, 200);
    assert.deepEqual(promptRes.body, { ok: true });

    const addMsgRes = await addMsgPromise;
    assert.equal(addMsgRes.status, 200);
    assert.equal(ctrl.accountStore.list().length, 1);
    const acct1 = ctrl.accountStore.list()[0];

    // Add a second account and exercise `use`, `settings`, and `command` via POST /api/message
    const acct2 = await ctrl.addAccountWithToken(TOKEN_2, 'Second');
    const useRes = await routes.handleApi('POST', '/api/message', {}, { type: 'command', command: 'use', id: acct2.id });
    assert.equal(useRes.status, 200);
    assert.equal(ctrl.stateStore.get().activeAccountId, acct2.id);

    const settingsCmdRes = await routes.handleApi('POST', '/api/message', {}, { type: 'command', command: 'settings' });
    assert.equal(settingsCmdRes.status, 200);
    const afterSettingsPoll = await routes.handleApi('GET', '/api/state', { rev: '0' });
    const actions = (afterSettingsPoll.body as { actions?: Array<{ type: string }> }).actions ?? [];
    assert.ok(actions.some((a) => a.type === 'openSettings'));

    // POST /api/config validation (valid updates + invalid range/enum rejection)
    const badPct = await routes.handleApi('POST', '/api/config', {}, { switchAtPercent: 101 });
    assert.equal(badPct.status, 400);
    const badCooldown = await routes.handleApi('POST', '/api/config', {}, { fallbackCooldownMinutes: 0 });
    assert.equal(badCooldown.status, 400);
    const badEnum = await routes.handleApi('POST', '/api/config', {}, { afterSwitch: 'restartExtensions' });
    assert.equal(badEnum.status, 400);

    const goodCfg = await routes.handleApi('POST', '/api/config', {}, { switchAtPercent: 75, afterSwitch: 'none' });
    assert.equal(goodCfg.status, 200);
    assert.equal((goodCfg.body as { config: { switchAtPercent: number; afterSwitch: string } }).config.switchAtPercent, 75);
    assert.equal((goodCfg.body as { config: { afterSwitch: string } }).config.afterSwitch, 'none');

    // Secret redaction in /api/state and /api/logs
    ctrl.log.info(`checking ${TOKEN_1} for ${acct1.id}`);

    const stateCheck = await routes.handleApi('GET', '/api/state', { rev: '-1' });
    const stateJson = JSON.stringify(stateCheck.body);
    assert.ok(!stateJson.includes(TOKEN_1));
    assert.ok(!stateJson.includes(TOKEN_2));

    const logsRes = await routes.handleApi('GET', '/api/logs');
    assert.equal(logsRes.status, 200);
    const logsJson = JSON.stringify(logsRes.body);
    assert.ok(!logsJson.includes(TOKEN_1));
    assert.ok(logsJson.includes('sk-ant-…'));

    // Method/path guards
    assert.equal((await routes.handleApi('POST', '/api/state')).status, 405);
    assert.equal((await routes.handleApi('GET', '/api/unknown')).status, 404);
  } finally {
    ctrl.dispose();
  }
});

test(
  'Loopback IPC and stdio MCP server handle live IPC calls and stale-IPC fallback cleanly',
  { timeout: 30_000 },
  async () => {
    const dirs = makeDirs('mcp-ipc');
    // Use default KeyProtector so in-process Controller and spawned `node out/mcp.js` fallback agree on key wrapping
    const ctrl = new Controller({
      dataDir: dirs.dataDir,
      claudeConfigDir: dirs.claudeDir,
      homeDir: dirs.homeDir,
      version: '0.5.12',
    });
    await ctrl.init({ daemon: false });

    const ipc = await startIpcServer(ctrl, dirs.dataDir);
    let ipcStopped = false;
    const mcpEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CLAUDE_AUTO_SWITCHER_DATA_DIR: dirs.dataDir,
      CLAUDE_CONFIG_DIR: dirs.claudeDir,
      HOME: dirs.homeDir,
      USERPROFILE: dirs.homeDir,
      APPDATA: path.join(dirs.homeDir, 'AppData', 'Roaming'),
    };
    delete mcpEnv.CLAUDE_CODE_OAUTH_TOKEN;

    const client = new StdioMcpClient(mcpEnv);
    try {
      // Verify ipc.json created atomically and rejects unauthorized requests
      assert.ok(fs.existsSync(ipc.ipcFile));
      const leftoverTmp = fs.readdirSync(dirs.dataDir).filter((f) => f.includes('.tmp'));
      assert.deepEqual(leftoverTmp, []);

      assert.equal((await httpGetJson(ipc.port, '/ipc/health')).status, 401);
      assert.equal((await httpGetJson(ipc.port, '/ipc/health', { Authorization: 'Bearer wrong-token' })).status, 401);
      const authed = await httpGetJson(ipc.port, '/ipc/health', { Authorization: `Bearer ${ipc.token}` });
      assert.equal(authed.status, 200);
      assert.equal(authed.body.ok, true);

      // MCP handshake & tools/list
      const initResp = await client.request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      });
      assert.equal((initResp.result as { serverInfo: { name: string } }).serverInfo.name, 'claude-auto-switcher');
      client.notify('notifications/initialized');

      const listResp = await client.request('tools/list');
      const tools = (listResp.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name).sort();
      for (const toolName of tools) {
        const fullName = `mcp_claude-auto-switcher_cas_${toolName}`;
        assert.match(fullName, /^[a-zA-Z0-9_-]{1,64}$/, `${fullName} exceeds Antigravity 64-char MCP tool limit`);
      }
      assert.deepEqual(tools, [
        'claude_accounts_logs',
        'claude_accounts_manage',
        'claude_accounts_refresh_usage',
        'claude_accounts_run',
        'claude_accounts_settings',
        'claude_accounts_signin',
        'claude_accounts_status',
        'claude_accounts_switch',
      ]);

      // Live IPC tool calls
      const add1 = await client.callTool('claude_accounts_manage', { action: 'add_token', label: 'Alpha', token: TOKEN_1 });
      assert.equal(add1.isError, false);
      const add2 = await client.callTool('claude_accounts_manage', { action: 'add_token', label: 'Beta', token: TOKEN_2 });
      assert.equal(add2.isError, false);
      assert.ok(!add1.text.includes(TOKEN_1) && !add2.text.includes(TOKEN_2), 'MCP add_token must not echo raw token');

      const sw = await client.callTool('claude_accounts_switch', { target: 'Beta', force: true });
      assert.equal(sw.isError, false);
      assert.equal((sw.data as { switched: boolean; label: string }).switched, true);
      assert.equal((sw.data as { label: string }).label, 'Beta');
      assert.equal(readClaudeSettingsToken(dirs.claudeDir, dirs.homeDir), TOKEN_2);

      const cfgRes = await client.callTool('claude_accounts_settings', { updates: { switchAtPercent: 85 } });
      assert.equal(cfgRes.isError, false);
      assert.equal((cfgRes.data as { switchAtPercent: number }).switchAtPercent, 85);

      const statusLive = await client.callTool('claude_accounts_status');
      assert.equal(statusLive.isError, false);
      assert.ok(!statusLive.text.includes(TOKEN_1) && !statusLive.text.includes(TOKEN_2));
      assert.equal((statusLive.data as { accounts: Array<{ label: string }> }).accounts.length, 2);

      ctrl.log.info(`live ipc log ${TOKEN_1}`);
      const logsLive = await client.callTool('claude_accounts_logs', {});
      assert.equal(logsLive.isError, false);
      assert.ok(!logsLive.text.includes(TOKEN_1));

      // Stop IPC server and write a stale ipc.json pointing to the closed port
      await ipc.stop();
      ipcStopped = true;
      ctrl.dispose();
      assert.equal(fs.existsSync(ipc.ipcFile), false);

      fs.writeFileSync(ipc.ipcFile, JSON.stringify({ pid: 999999, port: ipc.port, token: 'stale-token' }));

      // Per-call IPC probe on the ALREADY-RUNNING MCP server must fall back cleanly to one-shot Controller
      const statusFallback = await client.callTool('claude_accounts_status');
      assert.equal(statusFallback.isError, false);
      const fbData = statusFallback.data as {
        activeMode: string;
        accounts: Array<{ label: string; current: boolean }>;
        config: { switchAtPercent: number };
      };
      assert.equal(fbData.activeMode, 'account');
      assert.equal(fbData.accounts.find((a) => a.current)?.label, 'Beta');
      assert.equal(fbData.config.switchAtPercent, 85);
      assert.ok(!statusFallback.text.includes(TOKEN_1) && !statusFallback.text.includes(TOKEN_2));

      // Interactive browser sign-in must fail cleanly when Sidecar is offline
      const signInOffline = await client.callTool('claude_accounts_signin', { kind: 'add' });
      assert.equal(signInOffline.isError, true);
      assert.match(signInOffline.text, /Sidecar|Claude Accounts panel/i);

      const exitCode = await client.close();
      assert.equal(exitCode, 0);
    } finally {
      await client.close().catch(() => undefined);
      if (!ipcStopped) await ipc.stop().catch(() => undefined);
      ctrl.dispose();
    }
  },
);

test('install-plugin.mjs supports --dry-run, idempotent install, config.json preservation, and --uninstall', async () => {
  const dirs = makeDirs('installer');
  const scriptPath = path.join(repoRoot, 'scripts', 'install-plugin.mjs');
  const env = { ...process.env, GEMINI_CONFIG_DIR: dirs.geminiConfigDir };
  const cfgPath = path.join(dirs.geminiConfigDir, 'config.json');
  const pluginDest = path.join(dirs.geminiConfigDir, 'plugins', 'claude-auto-switcher');

  // Seed existing config.json with unrelated keys and another plugin
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ theme: 'dark', plugins: { 'other-plugin': { enabled: true } } }, null, 2) + '\n',
  );
  const seededRaw = fs.readFileSync(cfgPath, 'utf8');

  // 1. --dry-run makes zero filesystem mutations
  await execFileAsync(process.execPath, [scriptPath, '--dry-run'], { env });
  assert.equal(fs.existsSync(pluginDest), false);
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), seededRaw);

  // 2. Real install registers plugin and preserves existing config.json keys
  await execFileAsync(process.execPath, [scriptPath], { env });
  assert.ok(fs.existsSync(path.join(pluginDest, 'plugin.json')));
  const afterInstall = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
    theme: string;
    plugins: Record<string, { enabled: boolean }>;
  };
  assert.equal(afterInstall.theme, 'dark');
  assert.equal(afterInstall.plugins['other-plugin']?.enabled, true);
  assert.equal(afterInstall.plugins['claude-auto-switcher']?.enabled, true);

  // 3. Re-running install is idempotent
  await execFileAsync(process.execPath, [scriptPath], { env });
  const afterReinstall = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as typeof afterInstall;
  assert.deepEqual(afterReinstall, afterInstall);

  // 4. --uninstall removes plugin link/dir and entry while preserving unrelated config
  await execFileAsync(process.execPath, [scriptPath, '--uninstall'], { env });
  assert.equal(fs.existsSync(pluginDest), false);
  const afterUninstall = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as typeof afterInstall;
  assert.equal(afterUninstall.theme, 'dark');
  assert.equal(afterUninstall.plugins['other-plugin']?.enabled, true);
  assert.equal(afterUninstall.plugins['claude-auto-switcher'], undefined);
});

test('startStdioMcpServer dispatches JSON-RPC requests concurrently without head-of-line blocking', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const responses: Array<{ id: number; result?: unknown }> = [];
  let outBuf = '';
  stdout.on('data', (chunk: Buffer) => {
    outBuf += chunk.toString('utf8');
    let nl = outBuf.indexOf('\n');
    while (nl >= 0) {
      const line = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line) as { id: number; result?: unknown });
      nl = outBuf.indexOf('\n');
    }
  });

  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  let slowStarted!: () => void;
  const slowStartedPromise = new Promise<void>((resolve) => {
    slowStarted = resolve;
  });
  let fastWritten!: () => void;
  const fastWrittenPromise = new Promise<void>((resolve) => {
    fastWritten = resolve;
  });
  let exitCode: number | undefined;
  let exitDone!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    exitDone = resolve;
  });

  startStdioMcpServer({
    stdin,
    stdout,
    onExit: (code) => {
      exitCode = code;
      exitDone();
    },
    requestHandler: async (req) => {
      if (req.id === 1) {
        slowStarted();
        await slowGate;
        return { jsonrpc: '2.0', id: 1, result: { slow: true } };
      }
      if (req.id === 2) {
        queueMicrotask(() => fastWritten());
        return { jsonrpc: '2.0', id: 2, result: { fast: true } };
      }
      return { jsonrpc: '2.0', id: req.id ?? null, result: {} };
    },
  });

  stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'claude_accounts_run' } }) + '\n');
  await slowStartedPromise;

  // Send fast request while slow request is still blocked
  stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'claude_accounts_status' } }) + '\n');
  await fastWrittenPromise;
  await new Promise((r) => setImmediate(r));

  // Fast request MUST complete BEFORE slow request finishes
  assert.equal(responses.length, 1);
  assert.equal(responses[0].id, 2);
  assert.deepEqual(responses[0].result, { fast: true });

  // End stdin while slow request is still running; exit must wait for slow request
  stdin.end();
  assert.equal(exitCode, undefined);

  releaseSlow();
  await exitPromise;

  assert.equal(exitCode, 0);
  assert.deepEqual(
    responses.map((r) => r.id),
    [2, 1],
  );
});

test('dispatchMcpTool does not spawn duplicate fallback claude_accounts_run when live IPC drops mid-flight', async () => {
  const dirs = makeDirs('ipc-drop');
  let fallbackRuns = 0;
  const server = http.createServer((req) => {
    // Accept request, then abruptly destroy socket mid-flight (simulates EOF / socket hang up)
    req.resume();
    setTimeout(() => req.socket.destroy(), 20);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  fs.writeFileSync(path.join(dirs.dataDir, 'ipc.json'), JSON.stringify({ pid: process.pid, port, token: 'test-token' }));

  try {
    await assert.rejects(
      () =>
        dispatchMcpTool(
          'claude_accounts_run',
          { prompt: 'long refactor' },
          {
            dataDir: dirs.dataDir,
            claudeConfigDir: dirs.claudeDir,
            homeDir: dirs.homeDir,
            keyProtector: new FileKeyProtector(),
            controllerOptions: {
              runClaudeCli: async () => {
                fallbackRuns++;
                return { stdout: '{}', stderr: '', code: 0 };
              },
            },
          },
        ),
      /IPC connection dropped while claude_accounts_run was in flight/i,
    );
    assert.equal(fallbackRuns, 0, 'Must never spawn a duplicate fallback run after IPC already accepted the request');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('startOpenAiBridge serves /v1/models and /v1/chat/completions (JSON & SSE) with effort and cwd forwarding', async () => {
  const dirs = makeDirs('openai-bridge');
  const seenCalls: Array<{ args: string[]; cwd: string }> = [];
  const ctrl = new Controller({
    dataDir: dirs.dataDir,
    claudeConfigDir: dirs.claudeDir,
    homeDir: dirs.homeDir,
    keyProtector: new FileKeyProtector(),
    runClaudeCli: async ({ args, cwd, onProgress }) => {
      seenCalls.push({ args: [...args], cwd });
      onProgress?.('• Edit src/app.ts');
      return { stdout: JSON.stringify({ result: 'Bridge reply OK', session_id: 'bs1', is_error: false }), stderr: '', code: 0 };
    },
  });
  await ctrl.init({ daemon: false });
  await ctrl.addAccountWithToken(TOKEN_1, 'Alpha', { interactive: false });
  const bridge = await startOpenAiBridge(ctrl, 0);

  const reqJson = (method: string, urlPath: string, body?: unknown) =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const payload = body !== undefined ? JSON.stringify(body) : undefined;
      const req = http.request(
        {
          host: '127.0.0.1',
          port: bridge.port,
          path: urlPath,
          method,
          headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      if (payload) req.end(payload);
      else req.end();
    });

  try {
    // 1. GET /v1/models
    const modelsRes = await reqJson('GET', '/v1/models');
    assert.equal(modelsRes.status, 200);
    const modelsJson = JSON.parse(modelsRes.text) as { data: Array<{ id: string }> };
    assert.deepEqual(
      modelsJson.data.map((m) => m.id),
      ['claude-sonnet', 'claude-opus', 'claude-haiku'],
    );

    // 2. Non-streaming POST /v1/chat/completions
    const jsonRes = await reqJson('POST', '/v1/chat/completions', {
      model: 'claude-opus',
      reasoning_effort: 'xhigh',
      stream: false,
      messages: [
        { role: 'system', content: `Command Working Directory: ${dirs.dataDir}` },
        { role: 'user', content: '<USER_REQUEST>\nhello opus\n</USER_REQUEST>' },
      ],
    });
    assert.equal(jsonRes.status, 200);
    const parsed = JSON.parse(jsonRes.text) as { choices: Array<{ message: { content: string } }> };
    assert.equal(parsed.choices[0].message.content, 'Bridge reply OK');
    assert.equal(seenCalls[0].cwd, dirs.dataDir);
    assert.equal(seenCalls[0].args[seenCalls[0].args.indexOf('--model') + 1], 'opus');
    assert.equal(seenCalls[0].args[seenCalls[0].args.indexOf('--effort') + 1], 'xhigh');

    // 3. Streaming SSE POST /v1/chat/completions
    const sseRes = await reqJson('POST', '/v1/chat/completions', {
      model: 'claude-sonnet',
      stream: true,
      messages: [{ role: 'user', content: 'stream test' }],
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.text.includes('reasoning_content'));
    assert.ok(sseRes.text.includes('Edit src/app.ts'));
    assert.ok(sseRes.text.includes('Bridge reply OK'));
    assert.ok(sseRes.text.includes('data: [DONE]'));
  } finally {
    await bridge.stop();
    ctrl.dispose();
  }
});
