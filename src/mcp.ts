import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { Controller, ControllerOptions } from './controller';
import { executeMcpTool, IpcRecord, redactAll } from './sidecar';
import { dataDir as defaultDataDir, KeyProtector } from './store';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'claude_accounts_status',
    description:
      'Get the active Claude Code account mode (account | login | other), active account ID, all accounts (with redacted tokenHint only), live 5-hour/weekly usage, /login info, active auto-continue status, and plugin config.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'claude_accounts_refresh_usage',
    description: 'Refresh usage quotas for one account or all accounts.',
    inputSchema: {
      type: 'object',
      properties: {
        accountId: { type: 'string', description: 'Optional account ID or exact label. Omit to refresh all accounts.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'claude_accounts_switch',
    description:
      'Switch the active Claude Code account. Target may be "next", "previous", "login" (Claude Code /login for Remote Control), "mark_limited", or an account ID, label, or 1-based index.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Target: "next", "previous", "login", "mark_limited", account ID, label, or 1-based number.' },
        force: { type: 'boolean', description: 'Switch even if the target account is limited, disabled, or rejected.' },
      },
      required: ['target'],
      additionalProperties: false,
    },
  },
  {
    name: 'claude_accounts_manage',
    description: 'Add, import, enable, disable, rename, update token, clear status, reorder, remove, or manage /login & Remote Control links for an account.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'add_token',
            'import_current',
            'enable',
            'disable',
            'rename',
            'update_token',
            'clear_status',
            'reorder',
            'remove',
            'toggle_login_link',
            'login_for_remote',
            'usage_signout',
          ],
        },
        accountId: { type: 'string', description: 'Target account ID or exact label (required for per-account actions).' },
        label: { type: 'string', description: 'Account label for add_token, import_current, or rename.' },
        token: { type: 'string', description: 'OAuth token (sk-ant-…) for add_token or update_token.' },
        index: { type: 'number', description: '0-based target index for reorder.' },
        confirm: { type: 'boolean', description: 'Required (true) to confirm account removal.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'claude_accounts_signin',
    description: 'Start or cancel a Claude OAuth sign-in flow ("add" via claude setup-token, "usage_login" to save /login for Remote Control, or "cancel").',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['add', 'usage_login', 'cancel'], description: 'Sign-in flow kind.' },
        accountId: { type: 'string', description: 'Optional account ID or label when saving a login for an existing account.' },
        openBrowser: { type: 'boolean', description: 'Whether to open the sign-in URL in the browser (default true).' },
      },
      required: ['kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'claude_accounts_settings',
    description: 'Read or update Claude Auto Switcher settings (including autoSwitch and afterSwitch auto-continue mode).',
    inputSchema: {
      type: 'object',
      properties: {
        updates: {
          type: 'object',
          properties: {
            autoSwitch: { type: 'boolean' },
            switchAtPercent: { type: 'number', minimum: 0, maximum: 100 },
            switchOnAuthError: { type: 'boolean' },
            switchBackWhenReset: { type: 'boolean' },
            afterSwitch: { type: 'string', enum: ['continue', 'notify', 'none'] },
            continuePrompt: { type: 'string' },
            defaultModel: { type: 'string', description: 'Default Claude Code model alias or ID (e.g. "", "opus", "sonnet", "haiku").' },
            defaultEffort: {
              type: 'string',
              enum: ['', 'low', 'medium', 'high', 'xhigh', 'max'],
              description: 'Default thinking effort ("" = Auto per model: haiku->low, sonnet->medium, opus->high; or fixed "low" | "medium" | "high" | "xhigh" | "max").',
            },
            checkForUpdates: {
              type: 'boolean',
              description: 'Check GitHub Releases for newer plugin versions in the background (default: true).',
            },
            bridgePort: {
              type: 'number',
              minimum: 0,
              maximum: 65535,
              description: 'Loopback port for TailSwap OpenAI-compatible bridge (default: 24189, 0 = disabled) used by agy-byom.',
            },
            switchLogins: { type: 'boolean' },
            useInTerminals: { type: 'boolean' },
            fallbackCooldownMinutes: { type: 'number', minimum: 1 },
            projectsDir: { type: 'string' },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'claude_accounts_run',
    description:
      'Run a prompt or coding task using the official Claude Code CLI (opus, sonnet, haiku, or default) on the active Claude account. Automatically switches accounts and resumes the same session (--resume) if a usage limit or token error occurs mid-run. Works on both PC and Antigravity Remote Control.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The task or question for Claude Code CLI.' },
        model: { type: 'string', description: 'Optional model alias or ID: "opus", "sonnet", "haiku", or full model name. Defaults to plugin defaultModel.' },
        cwd: { type: 'string', description: 'Working directory (absolute path) for Claude Code to operate in.' },
        sessionId: { type: 'string', description: 'Optional Claude Code sessionId from a previous run to continue the same conversation.' },
        permissionMode: {
          type: 'string',
          enum: ['bypassPermissions', 'acceptEdits', 'plan', 'dontAsk', 'default', 'auto'],
          description: 'Permission mode for Claude Code CLI (default: "bypassPermissions"). Omit for full coding/shell execution, or pass "plan" for read-only reviews.',
        },
        effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max'],
          description: 'Reasoning effort override for this call. Precedence: per-call effort -> plugin defaultEffort setting -> Auto per model (haiku: low, sonnet: medium, opus: high).',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'build', 'plan', 'review', 'raw'],
          description:
            'Prompt discipline mode (default: "auto"). Auto-detects "review" (Ponytail + Codex adversarial read-only review), "plan" (minimal concrete plan), or "build" (Ponytail smallest complete diff). Pass "raw" for stock Claude output.',
        },
        useMcp: {
          type: 'boolean',
          description: 'Set true only when the Claude task needs external MCP servers (default: false, passes --strict-mcp-config to skip MCP startup latency and schema token overhead).',
        },
        concise: {
          type: 'boolean',
          description: 'Default true: appends a lean senior-engineer prompt and cache-friendly flag to keep output concise and save quota without lowering code quality. Set false for verbose output.',
        },
        maxBudgetUsd: {
          type: 'number',
          minimum: 0.01,
          description: 'Optional maximum spend cap in USD (--max-budget-usd) to prevent runaway loops on large tasks.',
        },
        timeoutSeconds: { type: 'number', minimum: 10, maximum: 900, description: 'Timeout per attempt in seconds (default 300).' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'claude_accounts_logs',
    description: 'Return redacted plugin log lines.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', minimum: 1 },
      },
      additionalProperties: false,
    },
  },
];

export interface McpDispatchOptions {
  dataDir?: string;
  claudeConfigDir?: string;
  homeDir?: string;
  keyProtector?: KeyProtector;
  ipcTimeoutMs?: number;
  controllerOptions?: Partial<ControllerOptions>;
}

export interface McpDispatchResult {
  via: 'ipc' | 'fallback';
  result: unknown;
}

class IpcTransportError extends Error {
  constructor(
    message: string,
    readonly timedOut = false,
    readonly connected = false,
  ) {
    super(message);
  }
}

function readIpcRecord(dataDir: string): IpcRecord | undefined {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'ipc.json'), 'utf8');
    const parsed = JSON.parse(raw) as Partial<IpcRecord>;
    if (typeof parsed.port === 'number' && parsed.port > 0 && typeof parsed.token === 'string' && parsed.token) {
      return { pid: typeof parsed.pid === 'number' ? parsed.pid : 0, port: parsed.port, token: parsed.token };
    }
  } catch {
    /* missing or corrupt ipc.json -> fallback */
  }
  return undefined;
}

function callLiveIpc(ipc: IpcRecord, name: string, args: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let connected = false;
    const payload = JSON.stringify({ name, args });
    const req = http.request(
      {
        host: '127.0.0.1',
        port: ipc.port,
        path: '/ipc/tool',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Authorization: `Bearer ${ipc.token}`,
        },
        timeout: timeoutMs,
      },
      (res) => {
        connected = true;
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: { ok?: boolean; result?: unknown; error?: string };
          try {
            parsed = JSON.parse(text);
          } catch {
            reject(new IpcTransportError(`Invalid JSON from IPC (${res.statusCode})`, false, true));
            return;
          }
          if (res.statusCode === 200 && parsed.ok) {
            resolve(parsed.result);
            return;
          }
          if (res.statusCode === 401) {
            reject(new IpcTransportError('IPC unauthorized (stale ipc.json)', false, false));
            return;
          }
          reject(new Error(parsed.error || `IPC tool error (${res.statusCode})`));
        });
      },
    );
    req.on('socket', (socket) => {
      socket.setKeepAlive(true, 15_000);
      socket.once('connect', () => {
        connected = true;
      });
    });
    req.on('timeout', () => {
      req.destroy(new IpcTransportError('IPC request timed out', true, connected));
    });
    req.on('error', (err) => {
      if (err instanceof IpcTransportError) {
        reject(err);
        return;
      }
      reject(new IpcTransportError(err.message, false, connected));
    });
    req.end(payload);
  });
}

/**
 * Re-reads `<dataDir>/ipc.json` on EVERY call, probes the live Sidecar IPC server,
 * and falls back cleanly to a one-shot non-daemon Controller on missing/refused/timed-out IPC.
 */
export async function dispatchMcpTool(
  name: string,
  args: Record<string, unknown> = {},
  opts: McpDispatchOptions = {},
): Promise<McpDispatchResult> {
  const dir = opts.dataDir ?? defaultDataDir();
  const ipc = readIpcRecord(dir);
  if (ipc) {
    try {
      const perAttemptSec = Math.max(10, Math.min(900, typeof args.timeoutSeconds === 'number' ? args.timeoutSeconds : 300));
      // Allow enough headroom for multi-account failover (up to 3 attempts + switch overhead)
      const requestedTimeout =
        name === 'claude_accounts_run' ? Math.max(600, perAttemptSec * 3 + 120) * 1000 : (opts.ipcTimeoutMs ?? 30_000);
      const result = await callLiveIpc(ipc, name, args, requestedTimeout);
      return { via: 'ipc', result };
    } catch (err) {
      if (!(err instanceof IpcTransportError)) throw err;
      // Never spawn a duplicate claude_accounts_run if the live IPC server already accepted it
      // (timed out or disconnected mid-run, e.g. EOF / socket hang up).
      if (name === 'claude_accounts_run' && (err.timedOut || err.connected)) {
        throw new Error(
          `IPC connection dropped while claude_accounts_run was in flight (${err.message}). Avoided spawning a duplicate run; check claude_accounts_logs or break large tasks into smaller steps using sessionId.`,
        );
      }
    }
  }

  const ctrl = new Controller({
    dataDir: dir,
    claudeConfigDir: opts.claudeConfigDir,
    homeDir: opts.homeDir,
    keyProtector: opts.keyProtector,
    stderrLog: false,
    ...(opts.controllerOptions ?? {}),
  });
  await ctrl.init({ daemon: false });
  try {
    const result = await executeMcpTool(ctrl, name, args, { isLiveIpc: false });
    return { via: 'fallback', result };
  } finally {
    ctrl.dispose();
  }
}

function readPackageVersion(): string {
  for (const name of ['plugin.json', 'package.json']) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', name), 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version) return parsed.version;
    } catch {
      /* next candidate */
    }
  }
  return '0.5.12';
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

export async function handleJsonRpcRequest(
  req: JsonRpcRequest,
  opts: McpDispatchOptions = {},
  notify?: (notification: JsonRpcNotification) => void,
): Promise<JsonRpcResponse | null> {
  const id = req.id !== undefined ? req.id : null;
  const method = req.method;

  if (!method || typeof method !== 'string') {
    if (req.id === undefined) return null;
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
  }

  // Notifications have no id and expect no response
  if (req.id === undefined && method.startsWith('notifications/')) {
    return null;
  }

  try {
    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'claude-auto-switcher', version: readPackageVersion() },
          },
        };

      case 'notifications/initialized':
        return req.id === undefined ? null : { jsonrpc: '2.0', id, result: {} };

      case 'ping':
        return { jsonrpc: '2.0', id, result: {} };

      case 'tools/list':
        return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };

      case 'tools/call': {
        const params = (req.params ?? {}) as { name?: unknown; arguments?: unknown; _meta?: { progressToken?: string | number } };
        const toolName = typeof params.name === 'string' ? params.name : '';
        if (!toolName) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Tool name is required.' } };
        }
        const toolArgs =
          params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {};
        const progressToken = params._meta?.progressToken;
        let progressTick = 0;
        let progressTimer: NodeJS.Timeout | undefined;
        if (toolName === 'claude_accounts_run' && progressToken !== undefined && notify) {
          progressTimer = setInterval(() => {
            progressTick++;
            notify({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken, progress: progressTick, message: `Running Claude CLI (${progressTick * 15}s elapsed)...` },
            });
          }, 15_000);
          progressTimer.unref?.();
        }
        try {
          const dispatched = await dispatchMcpTool(toolName, toolArgs, opts);
          const text = redactAll(JSON.stringify(dispatched.result, null, 2) ?? 'null');
          return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } };
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: redactAll((err as Error).message) }],
            },
          };
        } finally {
          if (progressTimer) clearInterval(progressTimer);
        }
      }

      default:
        if (req.id === undefined) return null;
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  } catch (err) {
    return { jsonrpc: '2.0', id, error: { code: -32603, message: redactAll((err as Error).message) } };
  }
}

export interface StdioMcpServerOptions extends McpDispatchOptions {
  stdin?: NodeJS.ReadableStream;
  stdout?: NodeJS.WritableStream;
  onExit?: (code: number) => void;
  requestHandler?: (
    req: JsonRpcRequest,
    opts: McpDispatchOptions,
    notify?: (notification: JsonRpcNotification) => void,
  ) => Promise<JsonRpcResponse | null>;
}

export function startStdioMcpServer(opts: StdioMcpServerOptions = {}): void {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const onExit = opts.onExit ?? ((code: number) => process.exit(code));
  const requestHandler = opts.requestHandler ?? handleJsonRpcRequest;

  let buf = Buffer.alloc(0);
  const inFlight = new Set<Promise<void>>();
  let useContentLength = false;

  const writeFrame = (msg: JsonRpcResponse | JsonRpcNotification) => {
    const json = JSON.stringify(msg);
    if (useContentLength) {
      const len = Buffer.byteLength(json, 'utf8');
      stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      stdout.write(json + '\n');
    }
  };

  // Dispatch requests concurrently so fast read-only tools (e.g. /usage status, logs)
  // are never head-of-line blocked behind long-running claude_accounts_run calls.
  const dispatchLine = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const task = (async () => {
      let req: JsonRpcRequest;
      try {
        req = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      const resp = await requestHandler(req, opts, writeFrame);
      if (resp) writeFrame(resp);
    })().finally(() => {
      inFlight.delete(task);
    });
    inFlight.add(task);
  };

  const drain = () => {
    while (buf.length > 0) {
      const headStr = buf.slice(0, Math.min(buf.length, 64)).toString('utf8');
      if (/^Content-Length:/i.test(headStr)) {
        useContentLength = true;
        const sep = buf.indexOf('\r\n\r\n');
        if (sep < 0) return;
        const headers = buf.slice(0, sep).toString('utf8');
        const m = /Content-Length:\s*(\d+)/i.exec(headers);
        if (!m) {
          buf = buf.slice(sep + 4);
          continue;
        }
        const len = Number(m[1]);
        const bodyStart = sep + 4;
        if (buf.length < bodyStart + len) return;
        const body = buf.slice(bodyStart, bodyStart + len).toString('utf8');
        buf = buf.slice(bodyStart + len);
        dispatchLine(body);
      } else {
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl).toString('utf8');
        buf = buf.slice(nl + 1);
        dispatchLine(line);
      }
    }
  };

  stdin.on('data', (chunk: Buffer | string) => {
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    drain();
  });

  stdin.on('end', () => {
    if (buf.length > 0) {
      dispatchLine(buf.toString('utf8'));
      buf = Buffer.alloc(0);
    }
    void Promise.allSettled([...inFlight]).finally(() => onExit(0));
  });
}

if (require.main === module) {
  startStdioMcpServer();
}
