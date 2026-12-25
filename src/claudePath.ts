import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Where claude is found when it is not on the PATH: the copy that comes with the Claude Code extension. Every claude this
 * extension runs gets this folder at the end of its PATH (withClaudePath), so a claude the user installed comes first.
 */
let fallbackDir: string | undefined;

export function setClaudeFallbackDir(dir: string | undefined): void {
  fallbackDir = dir;
}

export function claudeFallbackDir(): string | undefined {
  return fallbackDir;
}

/** The folder of the claude program inside the Claude Code extension installed at extensionPath, if it is there. */
export function bundledClaudeDir(extensionPath: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!extensionPath) return undefined;
  const dir = path.join(extensionPath, 'resources', 'native-binary');
  return fs.existsSync(path.join(dir, platform === 'win32' ? 'claude.exe' : 'claude')) ? dir : undefined;
}

/**
 * The folder Claude Code's own installer puts claude in (~/.local/bin), if claude is there. A claude installed after
 * VS Code started is not on VS Code's PATH, so it is found here.
 */
export function installedClaudeDir(home: string = os.homedir(), platform: NodeJS.Platform = process.platform): string | undefined {
  const dir = path.join(home, '.local', 'bin');
  return fs.existsSync(path.join(dir, platform === 'win32' ? 'claude.exe' : 'claude')) ? dir : undefined;
}

/** The name of env's PATH variable as it is spelled there (Path, on Windows). */
export function pathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
}

/** env, changed in place: the fallback folder is added at the end of its PATH. */
export function withClaudePath(env: NodeJS.ProcessEnv, dir: string | undefined = fallbackDir): NodeJS.ProcessEnv {
  if (!dir) return env;
  const key = pathKey(env);
  const parts = (env[key] ?? '').split(path.delimiter).filter(Boolean);
  if (!parts.some((p) => samePath(p, dir))) parts.push(dir);
  env[key] = parts.join(path.delimiter);
  return env;
}

/** Whether a claude program is in one of the folders of env's PATH. */
export function claudeOnPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean {
  return findOnPath('claude', env, platform) !== undefined;
}

/**
 * The full path of program in the first folder of env's PATH that has it (on Windows, with one of the PATHEXT
 * extensions, in their order), or undefined.
 */
export function findOnPath(program: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | undefined {
  const names =
    platform === 'win32'
      ? (env[Object.keys(env).find((k) => k.toUpperCase() === 'PATHEXT') ?? 'PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .filter(Boolean)
          .map((ext) => `${program}${ext.toLowerCase()}`)
      : [program];
  for (const dir of (env[pathKey(env)] ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const file = path.join(dir.replace(/^"(.*)"$/, '$1'), name);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {
        /* not here */
      }
    }
  }
  return undefined;
}

/** The claude program a terminal would run: from env's PATH, else the one that comes with the Claude Code extension. */
export function findClaude(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, dir: string | undefined = fallbackDir): string | undefined {
  return findOnPath('claude', withClaudePath({ ...env }, dir), platform);
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
}
