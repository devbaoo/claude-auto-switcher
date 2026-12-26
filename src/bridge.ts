import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'http';
import { ClaudeEffortLevel, Controller } from './controller';
import { redactTokens } from './core';

export const DEFAULT_BRIDGE_PORT = 24189;
const MAX_BRIDGE_BODY_BYTES = 4 * 1024 * 1024; // 4 MB

export interface BridgeHandle {
  readonly port: number;
  stop(): Promise<void>;
}

interface ChatMessage {
  role?: string;
  content?: unknown;
}

interface ChatCompletionRequest {
  model?: unknown;
  messages?: unknown;
  stream?: unknown;
  reasoning_effort?: unknown;
}

const BRIDGE_MODELS = [
  { id: 'claude-sonnet', object: 'model', created: 1735084800, owned_by: 'tailswap' },
  { id: 'claude-opus', object: 'model', created: 1735084800, owned_by: 'tailswap' },
  { id: 'claude-haiku', object: 'model', created: 1735084800, owned_by: 'tailswap' },
];

export function mapBridgeModel(raw: unknown): { cliModel: string; displayModel: string } {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s.includes('opus')) return { cliModel: 'opus', displayModel: 'claude-opus' };
  if (s.includes('haiku')) return { cliModel: 'haiku', displayModel: 'claude-haiku' };
  return { cliModel: 'sonnet', displayModel: 'claude-sonnet' };
}

export function mapReasoningEffort(raw: unknown): ClaudeEffortLevel | undefined {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!s) return undefined;
  if (s === 'minimal' || s === 'low') return 'low';
  if (s === 'medium') return 'medium';
  if (s === 'high') return 'high';
  if (s === 'xhigh') return 'xhigh';
  if (s === 'max' || s === 'ultra') return 'max';
  return undefined;
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
        parts.push((part as { text: string }).text);
      }
    }
    return parts.join('\n');
  }
  return '';
}

/** Extracts an existing workspace path from Antigravity's injected metadata, if present. */
export function extractWorkspaceFromMessages(messages: ChatMessage[]): string | undefined {
  for (const msg of messages) {
    const text = extractTextContent(msg.content);
    if (!text) continue;
    const cmdDir = /Command Working Directory:\s*([^\r\n]+)/i.exec(text);
    if (cmdDir && cmdDir[1]) {
      const p = cmdDir[1].trim();
      if (p && fs.existsSync(p)) return p;
    }
    const activeWs = /Active Workspaces:\s*\r?\n\s*-\s*([^\r\n]+)/i.exec(text);
    if (activeWs && activeWs[1]) {
      const p = activeWs[1].trim();
      if (p && fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

function stripAntigravityWrappers(text: string): string {
  // Extract inner <USER_REQUEST> when Antigravity wraps user messages with metadata tags
  const reqMatches = [...text.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/gi)];
  if (reqMatches.length > 0) {
    return reqMatches.map((m) => m[1].trim()).filter(Boolean).join('\n\n');
  }
  return text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim();
}

/**
 * Builds a clean, quota-efficient prompt from OpenAI messages while stripping Antigravity's
 * massive system-prompt boilerplate (saving 10k-20k wasted input tokens per turn).
 */
export function buildBridgePrompt(messages: ChatMessage[]): string {
  const convo = messages
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
    .map((m) => ({
      role: m.role as 'user' | 'assistant',
      text: m.role === 'user' ? stripAntigravityWrappers(extractTextContent(m.content)) : extractTextContent(m.content).trim(),
    }))
    .filter((m) => m.text.length > 0);

  if (convo.length === 0) return '';
  if (convo.length === 1) return convo[0].text;

  // Keep up to the last 6 turns of compact context before the latest user prompt
  const recent = convo.slice(-7);
  const last = recent[recent.length - 1];
  const history = recent.slice(0, -1);
  if (history.length === 0) return last.text;

  const historyLines = history.map((m) => {
    const snippet = m.text.length > 1200 ? m.text.slice(0, 1200) + '…' : m.text;
    return `${m.role === 'user' ? 'User' : 'Assistant'}: ${snippet}`;
  });
  return `Recent conversation context:\n${historyLines.join('\n')}\n\nCurrent request:\n${last.text}`;
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BRIDGE_BODY_BYTES) {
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
 * Starts a loopback-only (127.0.0.1) OpenAI-compatible HTTP bridge for agy-byom.
 * Routes /v1/chat/completions to Controller.runClaudePrompt() with full TailSwap auto-switch,
 * lean CLI flags, Ponytail/Review modes, and configurable Thinking effort.
 */
export async function startOpenAiBridge(controller: Controller, port: number = DEFAULT_BRIDGE_PORT): Promise<BridgeHandle> {
  const server = http.createServer(async (req, res) => {
    const sendJson = (status: number, body: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };

    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(200, { ok: true, service: 'tailswap-bridge', port });
      return;
    }

    if (req.method === 'GET' && (pathname === '/v1/models' || pathname === '/models')) {
      sendJson(200, { object: 'list', data: BRIDGE_MODELS });
      return;
    }

    if (req.method === 'POST' && (pathname === '/v1/chat/completions' || pathname === '/chat/completions')) {
      req.socket.setKeepAlive(true, 15_000);
      req.setTimeout(0);
      res.setTimeout(0);

      let body: ChatCompletionRequest;
      try {
        body = (await readJsonBody(req)) as ChatCompletionRequest;
      } catch (err) {
        sendJson(400, { error: { message: (err as Error).message, type: 'invalid_request_error' } });
        return;
      }

      const messages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : [];
      const prompt = buildBridgePrompt(messages);
      if (!prompt) {
        sendJson(400, { error: { message: 'messages must contain at least one non-empty user message.', type: 'invalid_request_error' } });
        return;
      }

      const { cliModel, displayModel } = mapBridgeModel(body.model);
      const effort = mapReasoningEffort(body.reasoning_effort);
      const cwd = extractWorkspaceFromMessages(messages);
      const stream = body.stream === true;
      const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
      const created = Math.floor(Date.now() / 1000);

      if (stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        const writeChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
          if (res.writableEnded || res.destroyed) return;
          const chunk = {
            id,
            object: 'chat.completion.chunk',
            created,
            model: displayModel,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          };
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        };

        // Emit initial role frame + periodic SSE keepalives so agy-byom/Antigravity never drop idle streams
        writeChunk({ role: 'assistant', content: '' }, null);
        const keepAlive = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n');
        }, 10_000);
        keepAlive.unref?.();

        try {
          const runRes = await controller.runClaudePrompt({
            prompt,
            model: cliModel,
            cwd,
            effort,
            onProgress: (line) => {
              writeChunk({ reasoning_content: `${redactTokens(line)}\n` }, null);
            },
          });
          const text = redactTokens(runRes.result || runRes.error || '(empty response)');
          writeChunk({ content: text }, null);
          writeChunk({}, 'stop');
          if (!res.writableEnded && !res.destroyed) {
            res.write('data: [DONE]\n\n');
            res.end();
          }
        } catch (err) {
          const msg = redactTokens((err as Error).message || 'Claude CLI error');
          writeChunk({ content: `TailSwap bridge error: ${msg}` }, null);
          writeChunk({}, 'stop');
          if (!res.writableEnded && !res.destroyed) {
            res.write('data: [DONE]\n\n');
            res.end();
          }
        } finally {
          clearInterval(keepAlive);
        }
        return;
      }

      try {
        const runRes = await controller.runClaudePrompt({ prompt, model: cliModel, cwd, effort });
        const text = redactTokens(runRes.result || runRes.error || '');
        sendJson(200, {
          id,
          object: 'chat.completion',
          created,
          model: displayModel,
          choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        });
      } catch (err) {
        sendJson(502, {
          error: {
            message: redactTokens((err as Error).message || 'Claude CLI error'),
            type: 'server_error',
          },
        });
      }
      return;
    }

    sendJson(404, { error: { message: `Not found: ${pathname}`, type: 'invalid_request_error' } });
  });

  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.setTimeout(0);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  controller.log.info(`TailSwap OpenAI bridge listening on http://127.0.0.1:${actualPort}/v1 (for agy-byom).`);

  return {
    port: actualPort,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
