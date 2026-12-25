import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TOKEN_VAR } from './core';

/** What TerminalToken needs of an environment variable collection, so tests can pass a stand-in. */
export interface EnvCollection {
  persistent: boolean;
  description: string | undefined;
  replace(variable: string, value: string): void;
  delete(variable: string): void;
}

/**
 * Tracks the token in an EnvCollection (preserved for unit tests and legacy collection callers).
 */
export class TerminalToken {
  private applied?: { token: string | undefined; label: string | undefined };

  constructor(private readonly env: EnvCollection) {
    env.persistent = false;
  }

  set(token: string | undefined, label?: string): boolean {
    const name = token ? label : undefined;
    if (this.applied && this.applied.token === token && this.applied.label === name) return false;
    const tokenChanged = !this.applied || this.applied.token !== token;
    this.applied = { token, label: name };
    if (token) {
      if (tokenChanged) this.env.replace(TOKEN_VAR, token);
      this.env.description = `Claude Auto Switcher: \`${TOKEN_VAR}\` of ${name ? `"${name}"` : 'the account in use'}, so \`claude\` here uses it too.`;
    } else {
      this.env.delete(TOKEN_VAR);
      this.env.description = undefined;
    }
    return tokenChanged;
  }
}

export class ClaudeSettingsError extends Error {
  constructor(
    readonly code: 'INVALID_JSON' | 'INVALID_SHAPE',
    readonly file: string,
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'ClaudeSettingsError';
  }
}

export function claudeSettingsFile(claudeConfigDir?: string, home: string = os.homedir()): string {
  return path.join(claudeConfigDir || path.join(home, '.claude'), 'settings.json');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function parseSettingsObject(raw: string, file: string): Record<string, unknown> {
  const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch (err) {
    throw new ClaudeSettingsError(
      'INVALID_JSON',
      file,
      `Refusing to modify ${file}: contains invalid JSON or JSONC comments/trailing commas.`,
      err,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new ClaudeSettingsError('INVALID_SHAPE', file, `Refusing to modify ${file}: root value must be a JSON object.`);
  }
  if (parsed.env !== undefined && !isPlainObject(parsed.env)) {
    throw new ClaudeSettingsError('INVALID_SHAPE', file, `Refusing to modify ${file}: "env" must be a JSON object.`);
  }
  return parsed;
}

/**
 * Reads `env` from `<CLAUDE_CONFIG_DIR or ~/.claude>/settings.json`.
 * Returns `{}` if the file does not exist; throws ClaudeSettingsError if invalid JSON/JSONC.
 */
export function readClaudeSettingsEnv(claudeConfigDir?: string, home: string = os.homedir()): Record<string, unknown> {
  const file = claudeSettingsFile(claudeConfigDir, home);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  const obj = parseSettingsObject(raw, file);
  return isPlainObject(obj.env) ? { ...obj.env } : {};
}

export function readClaudeSettingsToken(claudeConfigDir?: string, home: string = os.homedir()): string | undefined {
  const env = readClaudeSettingsEnv(claudeConfigDir, home);
  const v = env[TOKEN_VAR];
  return typeof v === 'string' && v ? v : undefined;
}

const LOCK_STALE_MS = 5_000;
const LOCK_TIMEOUT_MS = 10_000;

const settingsQueues = new Map<string, Promise<unknown>>();

function serializeSettingsWrite<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const prev = settingsQueues.get(key) ?? Promise.resolve();
  const run = prev.then(fn);
  settingsQueues.set(
    key,
    run.catch(() => undefined),
  );
  return run;
}

async function withSettingsLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  return serializeSettingsWrite(file, async () => {
    const lockFile = `${file}.lock`;
    const owner = `${process.pid}:${crypto.randomUUID()}`;
    await fs.promises.mkdir(path.dirname(lockFile), { recursive: true });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    while (true) {
      try {
        await fs.promises.writeFile(lockFile, owner, { flag: 'wx', mode: 0o600 });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        try {
          const st = await fs.promises.stat(lockFile);
          if (Date.now() - st.mtimeMs >= LOCK_STALE_MS) {
            await fs.promises.rm(lockFile, { force: true }).catch(() => undefined);
            continue;
          }
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') continue;
        }
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock ${lockFile}`);
        await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 15)));
      }
    }
    try {
      return await fn();
    } finally {
      const current = await fs.promises.readFile(lockFile, 'utf8').catch(() => undefined);
      if (current === owner) await fs.promises.rm(lockFile, { force: true }).catch(() => undefined);
    }
  });
}

function mutateClaudeSettings(
  claudeConfigDir: string | undefined,
  home: string,
  mutate: (obj: Record<string, unknown> | undefined) => Record<string, unknown> | undefined,
): Promise<boolean> {
  const file = claudeSettingsFile(claudeConfigDir, home);
  return withSettingsLock(file, async () => {
    let obj: Record<string, unknown> | undefined;
    try {
      const raw = await fs.promises.readFile(file, 'utf8');
      obj = parseSettingsObject(raw, file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    const next = mutate(obj);
    if (!next) return false;

    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await fs.promises.writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.promises.rename(tmp, file);
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY') && attempt < 5) {
            await new Promise((r) => setTimeout(r, 15));
            continue;
          }
          throw err;
        }
      }
    } finally {
      await fs.promises.rm(tmp, { force: true }).catch(() => undefined);
    }
    return true;
  });
}

/**
 * Updates `env.CLAUDE_CODE_OAUTH_TOKEN` in `<CLAUDE_CONFIG_DIR or ~/.claude>/settings.json`,
 * preserving all unrelated keys. Aborts with ClaudeSettingsError (never overwriting) on invalid JSON/JSONC.
 */
export function writeClaudeSettingsToken(
  token: string | undefined,
  claudeConfigDir?: string,
  home: string = os.homedir(),
): Promise<boolean> {
  return mutateClaudeSettings(claudeConfigDir, home, (obj) => {
    if (!obj) {
      return token ? { env: { [TOKEN_VAR]: token } } : undefined;
    }
    const existingEnv = isPlainObject(obj.env) ? { ...obj.env } : undefined;
    if (token) {
      if (existingEnv?.[TOKEN_VAR] === token) return undefined;
      return { ...obj, env: { ...(existingEnv ?? {}), [TOKEN_VAR]: token } };
    }
    if (!existingEnv || !Object.hasOwn(existingEnv, TOKEN_VAR)) return undefined;
    delete existingEnv[TOKEN_VAR];
    const next = { ...obj };
    if (Object.keys(existingEnv).length === 0) delete next.env;
    else next.env = existingEnv;
    return next;
  });
}

/**
 * Updates `model` in `<CLAUDE_CONFIG_DIR or ~/.claude>/settings.json` (clears it when model is empty/undefined),
 * preserving all unrelated keys.
 */
export function writeClaudeSettingsModel(
  model: string | undefined,
  claudeConfigDir?: string,
  home: string = os.homedir(),
): Promise<boolean> {
  const clean = model?.trim() || undefined;
  return mutateClaudeSettings(claudeConfigDir, home, (obj) => {
    if (!obj) {
      return clean ? { model: clean } : undefined;
    }
    if (clean) {
      if (obj.model === clean) return undefined;
      return { ...obj, model: clean };
    }
    if (!Object.hasOwn(obj, 'model')) return undefined;
    const next = { ...obj };
    delete next.model;
    return next;
  });
}
