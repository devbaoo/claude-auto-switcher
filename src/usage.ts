import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { credentialsFile, parseProbeOutput, parseStoredLogin, parseUsageCommand, redactTokens, StoredLogin, UsageWindow } from './core';
import { withClaudePath } from './claudePath';
import { killTree, noBrowserEnv, system32 } from './signin';

const PROBE_TIMEOUT_MS = 60_000;
const PROBE_MAX_OUTPUT = 2 * 1024 * 1024;

/**
 * One short Haiku request through Claude Code, the way Claude Code checks its own quota. The prompt comes last:
 * --tools takes several values and would swallow it.
 */
const PROBE_ARGS = [
  '-p',
  '--safe-mode', // no hooks, plugins, MCP servers or CLAUDE.md from the user's setup
  '--strict-mcp-config',
  '--no-session-persistence', // no transcript, so the transcript watcher never sees the probe
  '--tools',
  '',
  '--model',
  'haiku',
  '--max-turns',
  '1',
  '--output-format',
  'stream-json',
  '--verbose', // stream-json needs it with -p
  '--system-prompt',
  'Reply with the single word OK.',
  'quota',
];

/**
 * Claude Code's /usage, which it runs itself without asking a model. The other options only matter to a version of Claude
 * Code that does not know /usage with -p: it sends the text as a prompt, and they keep that request as small as the probe's.
 */
const USAGE_COMMAND_ARGS = [
  '-p',
  '--safe-mode',
  '--strict-mcp-config',
  '--no-session-persistence',
  '--tools',
  '',
  '--model',
  'haiku',
  '--max-turns',
  '1',
  '--output-format',
  'json',
  '--system-prompt',
  'Reply with the single word OK.',
  '/usage',
];

/** Variables that would win over CLAUDE_CODE_OAUTH_TOKEN, or send the probe to another provider. */
const PROBE_UNSET = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];

export type UsageResult = { ok: true; windows: UsageWindow[] } | { ok: false; error: string; retryAt?: number; signedOut?: boolean };

export interface ClaudeRun {
  stdout: string;
  stderr: string;
  code: number | null;
  /** Set when claude could not start or took too long. */
  failure?: string;
}

/**
 * Runs claude with these arguments and environment, in workDir (the extension's storage folder: no project settings),
 * and collects what it prints. cmd /c also finds claude.cmd installs.
 */
export function runClaude(
  args: string[],
  env: NodeJS.ProcessEnv,
  workDir: string,
  timeoutMs = PROBE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<ClaudeRun> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ stdout: '', stderr: '', code: null, failure: 'Cancelled' });
    try {
      fs.mkdirSync(workDir, { recursive: true });
    } catch {
      /* spawn reports it */
    }
    env = withClaudePath({ ...env });
    const child =
      process.platform === 'win32'
        ? spawn(system32('cmd.exe'), ['/d', '/c', 'claude', ...args], { env, cwd: workDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn('claude', args, { env, cwd: workDir, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (code: number | null, failure?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      resolve({ stdout, stderr, code, failure });
    };
    const timer = setTimeout(() => {
      killTree(child);
      finish(null, 'Claude Code took too long to answer');
    }, timeoutMs);
    const stop = () => {
      killTree(child);
      finish(null, 'Cancelled');
    };
    signal?.addEventListener('abort', stop, { once: true });
    child.stdout!.on('data', (d: Buffer) => {
      if (stdout.length < PROBE_MAX_OUTPUT) stdout += d.toString('utf8');
    });
    child.stderr!.on('data', (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString('utf8');
    });
    child.on('error', (e) => finish(null, `Could not start Claude Code (${e.message})`));
    child.on('close', (code) => finish(code));
  });
}

/** The last line Claude Code wrote to stderr, with tokens hidden. */
function lastLine(stderr: string): string | undefined {
  return redactTokens(stderr).trim().split('\n').pop()?.trim() || undefined;
}

/**
 * The environment for claude on a login: configDir as CLAUDE_CONFIG_DIR (Claude Code's own config when undefined), and
 * nothing that would win over that login.
 */
function loginEnv(configDir: string | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [...PROBE_UNSET, 'CLAUDE_CODE_OAUTH_TOKEN']) delete env[name];
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  else delete env.CLAUDE_CONFIG_DIR;
  return env;
}

/**
 * Reads how much of its 5-hour and weekly windows an account has used, by running `claude -p` with the account's
 * token for one tiny Haiku request: Claude Code reports the windows from the answer's rate-limit headers.
 *
 * A setup-token token cannot run /usage (see fetchLoginUsage): /usage reads Anthropic's usage endpoint
 * (/api/oauth/usage), which needs the user:profile scope, and these tokens only have user:inference.
 *
 * Each check costs a few tokens of the account's quota and a few seconds. The token goes to the claude process in
 * its environment only, never on its command line. workDir is the process's working folder.
 */
export async function fetchUsage(token: string, workDir: string): Promise<UsageResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token };
  for (const name of PROBE_UNSET) delete env[name];
  const run = await runClaude(PROBE_ARGS, env, workDir);
  if (run.failure) return { ok: false, error: run.failure.replace('to answer', 'to report usage') };
  const r = parseProbeOutput(run.stdout);
  if (r) return r;
  const last = lastLine(run.stderr);
  return { ok: false, error: `Claude Code did not report usage${last ? `: ${last.slice(0, 150)}` : ` (exit ${run.code})`}` };
}

/**
 * Reads an account's usage with Claude Code's /usage, on the login saved in configDir (Claude Code's own login when
 * undefined). /usage runs inside Claude Code and asks no model, so it costs no quota; it needs a login made with
 * /login or `claude auth login`, whose token has the user:profile scope. signedOut: that folder has no Claude
 * subscription login (signed out, or the login expired).
 */
export async function fetchLoginUsage(configDir: string | undefined, workDir: string): Promise<UsageResult> {
  const run = await runClaude(USAGE_COMMAND_ARGS, loginEnv(configDir), workDir);
  if (run.failure) return { ok: false, error: run.failure.replace('to answer', 'to report usage') };
  const r = parseUsageCommand(run.stdout, Date.now());
  if (r) return r;
  const last = lastLine(run.stderr);
  return { ok: false, error: `Claude Code did not report usage${last ? `: ${last.slice(0, 150)}` : ` (exit ${run.code})`}` };
}

export interface LoginStatus {
  loggedIn: boolean;
  /** claude.ai for a Claude subscription login. */
  authMethod?: string;
  email?: string;
  subscriptionType?: string;
}

/** What `claude auth status` says about the login in configDir. Rejects when Claude Code gives no answer. */
export async function loginStatus(configDir: string, workDir: string): Promise<LoginStatus> {
  const run = await runClaude(['auth', 'status', '--json'], loginEnv(configDir), workDir);
  if (run.failure) throw new Error(run.failure);
  let o: any;
  try {
    o = JSON.parse(run.stdout);
  } catch {
    const last = lastLine(run.stderr);
    throw new Error(`claude auth status gave no answer${last ? `: ${last.slice(0, 150)}` : ` (exit ${run.code})`}`);
  }
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return { loggedIn: o?.loggedIn === true, authMethod: str(o?.authMethod), email: str(o?.email), subscriptionType: str(o?.subscriptionType) };
}

/**
 * The subscription login Claude Code saved in configDir (its own config when undefined), read from .credentials.json.
 * null: no login there, or none Claude Code keeps in that file (macOS keeps it in the Keychain; Windows can use Credential
 * Manager). A file caught half-written is read again once.
 */
export async function readStoredLogin(configDir: string | undefined): Promise<StoredLogin | null> {
  const file = credentialsFile(configDir, os.homedir());
  for (let attempt = 0; attempt < 3; attempt++) {
    let text: string;
    try {
      text = await fs.promises.readFile(file, 'utf8');
    } catch {
      return null;
    }
    const login = parseStoredLogin(text);
    if (login !== undefined) return login;
    await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}

/**
 * Signs configDir (Claude Code's own config when undefined) in to the account of a saved login, with `claude auth login`
 * and the login's refresh token in CLAUDE_CODE_OAUTH_REFRESH_TOKEN: Claude Code trades it for a new login and saves that
 * wherever it keeps logins, taking its own locks. No browser opens. The refresh token is spent: only the new login works
 * afterwards. The token goes to claude in its environment only. Rejects when Claude Code did not sign in.
 */
export async function signInWithRefreshToken(configDir: string | undefined, login: StoredLogin, workDir: string): Promise<void> {
  // A Claude Code that does not know CLAUDE_CODE_OAUTH_REFRESH_TOKEN starts a browser sign-in: none opens, and it times out.
  const env: NodeJS.ProcessEnv = { ...loginEnv(configDir), ...noBrowserEnv(workDir, path.join(workDir, 'unused-sign-in.url')) };
  env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN = login.refreshToken;
  env.CLAUDE_CODE_OAUTH_SCOPES = login.scopes.join(' ');
  const run = await runClaude(['auth', 'login'], env, workDir);
  if (run.failure) {
    throw new Error(run.failure.includes('too long') ? 'this version of Claude Code cannot sign in from a saved login: update Claude Code' : run.failure);
  }
  if (run.code !== 0) {
    const last = lastLine(run.stderr) ?? lastLine(run.stdout);
    throw new Error(`claude auth login failed${last ? `: ${last.slice(0, 150)}` : ` (exit ${run.code})`}`);
  }
}

/** Signs the login in configDir out (`claude auth logout`), so its credentials are deleted wherever Claude Code keeps them. */
export async function logout(configDir: string, workDir: string): Promise<void> {
  const run = await runClaude(['auth', 'logout'], loginEnv(configDir), workDir);
  if (run.failure) throw new Error(run.failure);
  if (run.code !== 0) throw new Error(`claude auth logout failed${lastLine(run.stderr) ? `: ${lastLine(run.stderr)!.slice(0, 150)}` : ` (exit ${run.code})`}`);
}
