import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { Controller } from './controller';
import { Account, redactTokens } from './core';
import { PluginConfig } from './store';
import { ViewMessage } from './view';

export interface RouteResponse {
  status: number;
  contentType?: string;
  body: unknown;
}

export interface SidecarRoutes {
  getUiHtml(): string;
  getMediaAsset(name: string): { status: number; contentType: string; body: string };
  handleApi(
    method: string,
    urlPath: string,
    query?: Record<string, string | undefined>,
    body?: unknown,
  ): Promise<RouteResponse>;
}

export interface SidecarRoutesOptions {
  uiHtmlPath?: string;
  mediaDir?: string;
}

export interface IpcRecord {
  pid: number;
  port: number;
  token: string;
}

export interface IpcServerHandle {
  readonly port: number;
  readonly token: string;
  readonly ipcFile: string;
  stop(): Promise<void>;
}

const MAX_IPC_BODY_BYTES = 1024 * 1024;

export function redactAll(text: string): string {
  return redactTokens(text);
}

function redactValue<T>(value: T): T {
  if (typeof value === 'string') return redactAll(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactValue(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'token' || k === 'refreshToken') continue;
      out[k] = redactValue(v);
    }
    return out as T;
  }
  return value;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function resolveAccountByRef(accounts: Account[], ref: string): Account | undefined {
  const byId = accounts.find((a) => a.id === ref);
  if (byId) return byId;
  const lower = ref.trim().toLowerCase();
  if (!lower) return undefined;
  const byLabel = accounts.filter((a) => a.label.trim().toLowerCase() === lower);
  if (byLabel.length === 1) return byLabel[0];
  if (/^\d+$/.test(ref.trim())) {
    const idx = Number(ref.trim()) - 1;
    if (idx >= 0 && idx < accounts.length) return accounts[idx];
  }
  return undefined;
}

function resolveAccountId(controller: Controller, ref: string | undefined): string | undefined {
  if (!ref) return undefined;
  const hit = resolveAccountByRef(controller.accountStore.list(), ref);
  return hit ? hit.id : ref;
}

/**
 * Shared MCP tool dispatcher used by both the live Sidecar IPC server and the offline MCP fallback.
 */
export async function executeMcpTool(
  controller: Controller,
  name: string,
  args: Record<string, unknown> = {},
  opts: { isLiveIpc?: boolean } = {},
): Promise<unknown> {
  const isLiveIpc = opts.isLiveIpc ?? true;

  switch (name) {
    case 'claude_accounts_status':
      return redactValue(await controller.getStatusSnapshot());

    case 'claude_accounts_refresh_usage': {
      const accountId = resolveAccountId(controller, str(args.accountId));
      await controller.refreshUsage(accountId);
      return redactValue(await controller.getStatusSnapshot());
    }

    case 'claude_accounts_switch': {
      const target = str(args.target)?.trim() ?? '';
      if (!target) throw new Error('target is required.');
      const force = args.force === true;
      if (target === 'next') return redactValue(await controller.switchNext(1));
      if (target === 'previous') return redactValue(await controller.switchNext(-1));
      if (target === 'login') return redactValue(await controller.useClaudeLogin({ force, interactive: false }));
      if (target === 'mark_limited') return redactValue(await controller.markLimitedAndSwitch());
      const match = resolveAccountByRef(controller.accountStore.list(), target);
      if (!match) throw new Error(`Account "${target}" not found.`);
      return redactValue(await controller.switchTo(match.id, { reason: 'manual', force, interactive: false }));
    }

    case 'claude_accounts_manage': {
      const action = str(args.action) ?? '';
      if (!action) throw new Error('action is required.');
      const accountId = resolveAccountId(controller, str(args.accountId));
      const res = await controller.manageAccount({
        action,
        accountId,
        label: str(args.label),
        token: str(args.token),
        index: num(args.index),
        confirm: args.confirm === true,
        interactive: false,
      });
      return redactValue(res);
    }

    case 'claude_accounts_signin': {
      const kind = (str(args.kind) ?? 'add') as 'add' | 'usage_login' | 'cancel';
      if (kind !== 'add' && kind !== 'usage_login' && kind !== 'cancel') {
        throw new Error(`Invalid sign-in kind: ${kind}`);
      }
      if (!isLiveIpc && kind !== 'cancel') {
        throw new Error(
          'Browser sign-in requires the Claude Accounts Sidecar to be running. Open the Claude Accounts panel in Antigravity, or use claude_accounts_manage with action "add_token".',
        );
      }
      const accountId = resolveAccountId(controller, str(args.accountId));
      const res = await controller.signIn({
        kind,
        accountId,
        openBrowser: args.openBrowser === undefined ? true : Boolean(args.openBrowser),
        interactive: false,
      });
      return redactValue(res);
    }

    case 'claude_accounts_settings': {
      const updates = args.updates;
      if (updates !== undefined) {
        if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
          throw new Error('updates must be an object.');
        }
        return redactValue(await controller.updateConfig(updates as Partial<PluginConfig>));
      }
      return redactValue(controller.configStore.get());
    }

    case 'claude_accounts_run': {
      const prompt = str(args.prompt)?.trim() ?? '';
      if (!prompt) throw new Error('prompt is required.');
      const perm = str(args.permissionMode);
      const validPerms = new Set(['bypassPermissions', 'acceptEdits', 'plan', 'dontAsk', 'default', 'auto']);
      if (perm !== undefined && !validPerms.has(perm)) {
        throw new Error(`Invalid permissionMode: ${perm}`);
      }
      const effort = str(args.effort);
      const validEfforts = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
      if (effort !== undefined && !validEfforts.has(effort)) {
        throw new Error(`Invalid effort: ${effort}`);
      }
      const mode = str(args.mode);
      const validModes = new Set(['auto', 'build', 'plan', 'review', 'raw']);
      if (mode !== undefined && !validModes.has(mode)) {
        throw new Error(`Invalid mode: ${mode}`);
      }
      return redactValue(
        await controller.runClaudePrompt({
          prompt,
          model: str(args.model),
          cwd: str(args.cwd),
          sessionId: str(args.sessionId),
          permissionMode: perm as 'bypassPermissions' | 'acceptEdits' | 'plan' | 'dontAsk' | 'default' | 'auto' | undefined,
          effort: effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined,
          mode: mode as 'auto' | 'build' | 'plan' | 'review' | 'raw' | undefined,
          useMcp: typeof args.useMcp === 'boolean' ? args.useMcp : undefined,
          concise: typeof args.concise === 'boolean' ? args.concise : undefined,
          maxBudgetUsd: num(args.maxBudgetUsd),
          timeoutSeconds: num(args.timeoutSeconds),
        }),
      );
    }

    case 'claude_accounts_logs': {
      const limit = num(args.limit);
      return redactValue(controller.getLogs(limit));
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function validatePartialConfig(raw: unknown): Partial<PluginConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Config body must be a JSON object.');
  }
  const o = raw as Record<string, unknown>;
  if (o.switchAtPercent !== undefined) {
    if (typeof o.switchAtPercent !== 'number' || !Number.isFinite(o.switchAtPercent) || o.switchAtPercent < 0 || o.switchAtPercent > 100) {
      throw new Error('switchAtPercent must be a number between 0 and 100.');
    }
  }
  if (o.fallbackCooldownMinutes !== undefined) {
    if (typeof o.fallbackCooldownMinutes !== 'number' || !Number.isFinite(o.fallbackCooldownMinutes) || o.fallbackCooldownMinutes < 1) {
      throw new Error('fallbackCooldownMinutes must be >= 1.');
    }
  }
  if (o.afterSwitch !== undefined && o.afterSwitch !== 'continue' && o.afterSwitch !== 'notify' && o.afterSwitch !== 'none') {
    throw new Error('afterSwitch must be "continue", "notify", or "none".');
  }
  if (
    o.defaultEffort !== undefined &&
    o.defaultEffort !== '' &&
    o.defaultEffort !== 'low' &&
    o.defaultEffort !== 'medium' &&
    o.defaultEffort !== 'high' &&
    o.defaultEffort !== 'xhigh' &&
    o.defaultEffort !== 'max'
  ) {
    throw new Error('defaultEffort must be "", "low", "medium", "high", "xhigh", or "max".');
  }
  if (o.continuePrompt !== undefined && typeof o.continuePrompt !== 'string') {
    throw new Error('continuePrompt must be a string.');
  }
  if (o.defaultModel !== undefined && typeof o.defaultModel !== 'string') {
    throw new Error('defaultModel must be a string.');
  }
  return o as Partial<PluginConfig>;
}

/**
 * Pure-Node route handlers decoupled from sidecar_sdk so unit tests can exercise every route directly.
 */
export function createSidecarRoutes(controller: Controller, opts: SidecarRoutesOptions = {}): SidecarRoutes {
  const uiHtmlPath = opts.uiHtmlPath ?? path.resolve(__dirname, '..', 'sidecars', 'claude_accounts', 'ui.html');
  const mediaDir = opts.mediaDir ?? path.resolve(__dirname, '..', 'media');
  let htmlCache: { mtimeMs: number; html: string } | undefined;

  return {
    getUiHtml(): string {
      const mtimeMs = fs.statSync(uiHtmlPath).mtimeMs;
      if (!htmlCache || htmlCache.mtimeMs !== mtimeMs) {
        htmlCache = { mtimeMs, html: fs.readFileSync(uiHtmlPath, 'utf8') };
      }
      return htmlCache.html;
    },

    getMediaAsset(name: string): { status: number; contentType: string; body: string } {
      if (name !== 'view.css' && name !== 'view.js' && name !== 'logo.svg') {
        return { status: 404, contentType: 'text/plain; charset=utf-8', body: 'Not found' };
      }
      const filePath = path.join(mediaDir, name);
      try {
        const body = fs.readFileSync(filePath, 'utf8');
        const contentType = name.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : name.endsWith('.svg')
            ? 'image/svg+xml; charset=utf-8'
            : 'application/javascript; charset=utf-8';
        return { status: 200, contentType, body };
      } catch {
        return { status: 404, contentType: 'text/plain; charset=utf-8', body: 'Not found' };
      }
    },

    async handleApi(
      method: string,
      urlPath: string,
      query: Record<string, string | undefined> = {},
      body?: unknown,
    ): Promise<RouteResponse> {
      const m = method.toUpperCase();
      try {
        if (urlPath === '/api/state') {
          if (m !== 'GET') return { status: 405, body: { error: 'Method Not Allowed' } };
          const rawRev = query.rev !== undefined ? Number(query.rev) : -1;
          const sinceRev = Number.isFinite(rawRev) ? rawRev : -1;
          return { status: 200, body: controller.getPollState(sinceRev) };
        }

        if (urlPath === '/api/message') {
          if (m !== 'POST') return { status: 405, body: { error: 'Method Not Allowed' } };
          if (!body || typeof body !== 'object' || Array.isArray(body) || typeof (body as { type?: unknown }).type !== 'string') {
            return { status: 400, body: { error: 'Invalid ViewMessage payload.' } };
          }
          const result = await controller.handleViewMessage(body as ViewMessage & { workspaceUris?: string[] }, { interactive: true });
          return { status: 200, body: { ok: true, rev: controller.getRev(), result } };
        }

        if (urlPath === '/api/config') {
          if (m !== 'POST') return { status: 405, body: { error: 'Method Not Allowed' } };
          const partial = validatePartialConfig(body);
          const config = await controller.updateConfig(partial);
          return { status: 200, body: { ok: true, config } };
        }

        if (urlPath === '/api/prompt') {
          if (m !== 'POST') return { status: 405, body: { error: 'Method Not Allowed' } };
          const o = body as { id?: unknown; action?: unknown; value?: unknown } | undefined;
          if (!o || typeof o.id !== 'string' || typeof o.action !== 'string') {
            return { status: 400, body: { error: 'Prompt id and action are required.' } };
          }
          const ok = controller.resolvePrompt(o.id, o.action, typeof o.value === 'string' ? o.value : undefined);
          return { status: 200, body: { ok } };
        }

        if (urlPath === '/api/logs') {
          if (m !== 'GET') return { status: 405, body: { error: 'Method Not Allowed' } };
          const rawLimit = query.limit !== undefined ? Number(query.limit) : undefined;
          const limit = rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
          return { status: 200, body: controller.getLogs(limit) };
        }

        return { status: 404, body: { error: 'Not found' } };
      } catch (err) {
        return { status: 400, body: { error: redactAll((err as Error).message) } };
      }
    },
  };
}

async function atomicWriteJson(file: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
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

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_IPC_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Starts the authenticated loopback-only (127.0.0.1) IPC server for MCP <-> Sidecar communication
 * and writes `<dataDir>/ipc.json` atomically.
 */
export async function startIpcServer(controller: Controller, dataDir: string = controller.dataDir): Promise<IpcServerHandle> {
  const token = crypto.randomBytes(32).toString('hex');
  const expectedDigest = crypto.createHash('sha256').update(token).digest();
  const ipcFile = path.join(dataDir, 'ipc.json');

  const isAuthorized = (header: string | undefined): boolean => {
    if (!header || !header.startsWith('Bearer ')) return false;
    const provided = header.slice('Bearer '.length).trim();
    if (!provided) return false;
    const actualDigest = crypto.createHash('sha256').update(provided).digest();
    return crypto.timingSafeEqual(actualDigest, expectedDigest);
  };

  const server = http.createServer(async (req, res) => {
    const send = (status: number, payload: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload));
    };

    if (!isAuthorized(req.headers.authorization)) {
      send(401, { ok: false, error: 'Unauthorized' });
      return;
    }

    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/ipc/health') {
      send(200, { ok: true, pid: process.pid });
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/ipc/tool') {
      req.socket.setKeepAlive(true, 15_000);
      req.setTimeout(0);
      res.setTimeout(0);
      try {
        const body = (await readJsonBody(req)) as { name?: unknown; args?: unknown };
        if (!body || typeof body.name !== 'string') {
          send(400, { ok: false, error: 'Tool name is required.' });
          return;
        }
        const args = body.args && typeof body.args === 'object' && !Array.isArray(body.args) ? (body.args as Record<string, unknown>) : {};
        const result = await executeMcpTool(controller, body.name, args, { isLiveIpc: true });
        send(200, { ok: true, result });
      } catch (err) {
        send(400, { ok: false, error: redactAll((err as Error).message) });
      }
      return;
    }

    send(404, { ok: false, error: 'Not found' });
  });

  // Disable Node's default 5-minute requestTimeout so long-running claude_accounts_run
  // calls (including multi-account failover) never get abruptly closed with EOF.
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.setTimeout(0);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const record: IpcRecord = { pid: process.pid, port, token };
  await atomicWriteJson(ipcFile, record);

  return {
    port,
    token,
    ipcFile,
    async stop(): Promise<void> {
      try {
        const raw = await fs.promises.readFile(ipcFile, 'utf8');
        const parsed = JSON.parse(raw) as Partial<IpcRecord>;
        if (parsed.token === token) {
          await fs.promises.rm(ipcFile, { force: true }).catch(() => undefined);
        }
      } catch {
        /* already removed or unreadable */
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
