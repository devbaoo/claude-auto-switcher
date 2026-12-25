import { ChildProcess, execFile, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { StringDecoder } from 'string_decoder';
import { withClaudePath } from './claudePath';
import { findSetupToken, isPlainEmail, parseSignInUrl, redactTokens } from './core';
import { Screen } from './screen';

/** Wide enough that the token (about 110 characters) is drawn on one line. */
const COLS = 200;
const ROWS = 60;
const URL_FILE_VAR = 'CLAUDE_ACCOUNTS_URL_FILE';
const POLL_MS = 250;
/** setup-token exits on its own about half a second after showing the token. */
const EXIT_GRACE_MS = 10_000;
/** A pseudo console that ends this soon, having drawn nothing, did not start (see SetupTokenRun.start). */
const PSEUDO_CONSOLE_GRACE_MS = 10_000;

export class SignInCancelled extends Error {
  constructor() {
    super('Sign-in cancelled.');
  }
}

export class SignInFailed extends Error {
  constructor(
    message: string,
    /** What setup-token had on its screen, with tokens hidden. */
    readonly screen: string,
  ) {
    super(message);
  }
}

/**
 * Runs `claude setup-token` with no visible terminal and reads the token it prints.
 *
 * The command needs a real terminal, so it runs under a pseudo console: conhost --headless on Windows,
 * `script` elsewhere. What it draws comes back as VT sequences and is replayed on a {@link Screen}.
 * BROWSER points at a small script that writes the sign-in address to a file instead of opening a browser,
 * so the extension can open it, or copy it for a private window.
 */
export class SetupTokenRun {
  /** Resolves with the sign-in address once setup-token asks for a browser. */
  readonly url: Promise<string>;
  /** Resolves with the new token. Rejects with SignInCancelled or SignInFailed. */
  readonly token: Promise<string>;
  private resolveUrl!: (url: string) => void;
  private rejectUrl!: (e: Error) => void;
  private resolveToken!: (token: string) => void;
  private rejectToken!: (e: Error) => void;
  private screen = new Screen(COLS, ROWS);
  private decoder = new StringDecoder('utf8');
  private stderr = '';
  private readonly urlFile: string;
  private child!: ChildProcess;
  private readonly poll: NodeJS.Timeout;
  private readonly deadline: NodeJS.Timeout;
  private gotUrl = false;
  private done = false;

  constructor(
    private readonly storageDir: string,
    timeoutMs: number,
  ) {
    this.url = new Promise((resolve, reject) => {
      this.resolveUrl = resolve;
      this.rejectUrl = reject;
    });
    this.token = new Promise((resolve, reject) => {
      this.resolveToken = resolve;
      this.rejectToken = reject;
    });
    // Callers may await only one of the two.
    this.url.catch(() => undefined);
    this.token.catch(() => undefined);

    fs.mkdirSync(storageDir, { recursive: true });
    this.urlFile = path.join(storageDir, `sign-in-${crypto.randomUUID()}.url`);
    this.start(0);
    this.poll = setInterval(() => this.check(), POLL_MS);
    this.deadline = setTimeout(
      () => this.finish(new SignInFailed(`no sign-in within ${Math.round(timeoutMs / 60_000)} minutes.`, this.screenText())),
      timeoutMs,
    );
  }

  cancel(): void {
    this.finish(new SignInCancelled());
  }

  /**
   * Starts setup-token under the console host at index attempt of consoleHosts(). Some Windows setups refuse Windows' own
   * headless console from a program like VS Code (it ends at once, access denied, having drawn nothing): then setup-token
   * runs again under the next host, the console that comes with VS Code's terminals.
   */
  private start(attempt: number): void {
    const started = Date.now();
    const hosts = consoleHosts();
    const env = withClaudePath({ ...process.env, BROWSER: writeBrowserHelper(this.storageDir), [URL_FILE_VAR]: this.urlFile });
    delete env.CLAUDE_CODE_OAUTH_TOKEN; // only makes setup-token print a warning
    // The storage folder as working directory: no project settings, and no stray claude.cmd picked up from a workspace.
    const child = spawnInPseudoConsole(['claude', 'setup-token'], env, this.storageDir, hosts[attempt]);
    this.child = child;
    child.stdout!.on('data', (d: Buffer) => this.screen.write(this.decoder.write(d)));
    child.stderr!.on('data', (d: Buffer) => {
      if (this.stderr.length < 4000) this.stderr += d.toString('utf8');
    });
    child.on('error', (e) => {
      if (child === this.child) this.finish(new SignInFailed(`could not start claude setup-token (${e.message})`, ''));
    });
    child.on('close', (code) => {
      if (this.done || child !== this.child) return;
      this.screen.write(this.decoder.end());
      const token = findSetupToken(this.screen.lines());
      if (token) return this.finish(undefined, token);
      const blank = this.screen.lines().every((l) => !l.trim()) && !this.stderr.trim();
      if (blank && code !== 0 && !this.gotUrl && attempt + 1 < hosts.length && Date.now() - started < PSEUDO_CONSOLE_GRACE_MS) {
        this.screen = new Screen(COLS, ROWS);
        this.decoder = new StringDecoder('utf8');
        this.start(attempt + 1);
        return;
      }
      const detail = blank ? ` (it showed nothing and ended with code ${code})` : '';
      this.finish(new SignInFailed(`claude setup-token ended without creating a token${detail}.`, this.screenText()));
    });
  }

  /** The text on setup-token's screen (and anything it wrote to stderr), with tokens hidden. */
  screenText(): string {
    return redactTokens([...this.screen.lines(), this.stderr].join('\n')).trim();
  }

  private check(): void {
    if (!this.gotUrl) this.readUrlFile();
    const token = findSetupToken(this.screen.lines());
    if (token) this.finish(undefined, token);
  }

  private readUrlFile(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.urlFile, 'utf8');
    } catch {
      return;
    }
    const url = parseSignInUrl(raw);
    if (!url) return; // still being written
    this.gotUrl = true;
    this.resolveUrl(url);
    fs.rm(this.urlFile, { force: true }, () => undefined);
  }

  private finish(error: Error | undefined, token?: string): void {
    if (this.done) return;
    this.done = true;
    clearInterval(this.poll);
    clearTimeout(this.deadline);
    fs.rm(this.urlFile, { force: true }, () => undefined);
    if (error) {
      this.rejectUrl(error);
      this.rejectToken(error);
      killTree(this.child);
      return;
    }
    this.rejectUrl(new SignInCancelled()); // no-op once the address has arrived
    this.resolveToken(token!);
    // setup-token is already finishing; make sure it does not linger.
    setTimeout(() => killTree(this.child), EXIT_GRACE_MS).unref();
  }
}

/**
 * Runs `claude auth login` with CLAUDE_CONFIG_DIR set to configDir and no visible terminal, so the login is saved in that
 * folder only: Claude Code's own login (/login) is not touched. Unlike setup-token it needs no terminal: it prints the
 * address and waits for the browser to come back to it. BROWSER hands the address to the extension, as for SetupTokenRun.
 * Such a login can run /usage (its token has the user:profile scope), which a setup-token token cannot.
 */
export class LoginRun {
  /** Resolves with the sign-in address once claude asks for a browser. */
  readonly url: Promise<string>;
  /** Resolves once claude auth login has saved the login. Rejects with SignInCancelled or SignInFailed. */
  readonly done: Promise<void>;
  private resolveUrl!: (url: string) => void;
  private rejectUrl!: (e: Error) => void;
  private resolveDone!: () => void;
  private rejectDone!: (e: Error) => void;
  private output = '';
  private readonly urlFile: string;
  private readonly child: ChildProcess;
  private readonly poll: NodeJS.Timeout;
  private readonly deadline: NodeJS.Timeout;
  private gotUrl = false;
  private finished = false;

  /** email, when given, is filled in on the sign-in page. */
  constructor(storageDir: string, configDir: string, email: string | undefined, timeoutMs: number) {
    this.url = new Promise((resolve, reject) => {
      this.resolveUrl = resolve;
      this.rejectUrl = reject;
    });
    this.done = new Promise((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
    this.url.catch(() => undefined);
    this.done.catch(() => undefined);

    fs.mkdirSync(storageDir, { recursive: true });
    fs.mkdirSync(configDir, { recursive: true });
    this.urlFile = path.join(storageDir, `sign-in-${crypto.randomUUID()}.url`);
    const env = withClaudePath({ ...process.env, BROWSER: writeBrowserHelper(storageDir), [URL_FILE_VAR]: this.urlFile, CLAUDE_CONFIG_DIR: configDir });
    for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete env[name];
    // Only a plain email goes on the command line: on Windows it passes through cmd.exe.
    const args = ['auth', 'login', '--claudeai', ...(email && isPlainEmail(email) ? ['--email', email.trim()] : [])];
    this.child =
      process.platform === 'win32'
        ? spawn(system32('cmd.exe'), ['/d', '/c', 'claude', ...args], { env, cwd: storageDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        : spawn('claude', args, { env, cwd: storageDir, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const collect = (d: Buffer) => {
      if (this.output.length < 8000) this.output += d.toString('utf8');
    };
    this.child.stdout!.on('data', collect);
    this.child.stderr!.on('data', collect);
    this.child.on('error', (e) => this.finish(new SignInFailed(`could not start claude auth login (${e.message})`, '')));
    this.child.on('close', (code) => {
      if (code === 0) this.finish();
      else this.finish(new SignInFailed(`claude auth login ended without signing in (exit ${code}).`, this.screenText()));
    });
    this.poll = setInterval(() => {
      if (!this.gotUrl) this.readUrlFile();
    }, POLL_MS);
    this.deadline = setTimeout(
      () => this.finish(new SignInFailed(`no sign-in within ${Math.round(timeoutMs / 60_000)} minutes.`, this.screenText())),
      timeoutMs,
    );
  }

  cancel(): void {
    this.finish(new SignInCancelled());
  }

  /** What claude auth login printed, with tokens hidden. */
  screenText(): string {
    return redactTokens(this.output).trim();
  }

  private readUrlFile(): void {
    let raw: string;
    try {
      raw = fs.readFileSync(this.urlFile, 'utf8');
    } catch {
      return;
    }
    const url = parseSignInUrl(raw);
    if (!url) return; // still being written
    this.gotUrl = true;
    this.resolveUrl(url);
    fs.rm(this.urlFile, { force: true }, () => undefined);
  }

  private finish(error?: Error): void {
    if (this.finished) return;
    this.finished = true;
    clearInterval(this.poll);
    clearTimeout(this.deadline);
    fs.rm(this.urlFile, { force: true }, () => undefined);
    if (error) {
      this.rejectUrl(error);
      this.rejectDone(error);
      killTree(this.child);
      return;
    }
    this.rejectUrl(new SignInCancelled()); // no-op once the address has arrived
    this.resolveDone();
  }
}

/**
 * The environment that makes claude hand a sign-in address to urlFile instead of opening a browser (see
 * writeBrowserHelper).
 */
export function noBrowserEnv(dir: string, urlFile: string): NodeJS.ProcessEnv {
  fs.mkdirSync(dir, { recursive: true });
  return { BROWSER: writeBrowserHelper(dir), [URL_FILE_VAR]: urlFile };
}

/** Writes the program set as BROWSER: it saves the address it is given to the file named by URL_FILE_VAR. */
function writeBrowserHelper(dir: string): string {
  const note = 'Claude Auto Switcher: saves the sign-in address from "claude setup-token" or "claude auth login" for VS Code instead of opening a browser.';
  if (process.platform === 'win32') {
    const file = path.join(dir, 'open-url.cmd');
    fs.writeFileSync(file, ['@echo off', `rem ${note}`, 'setlocal DisableDelayedExpansion', `>"%${URL_FILE_VAR}%" echo(%*`, ''].join('\r\n'));
    return file;
  }
  const file = path.join(dir, 'open-url.sh');
  fs.writeFileSync(file, ['#!/bin/sh', `# ${note}`, `printf '%s\\n' "$1" > "$${URL_FILE_VAR}"`, ''].join('\n'));
  fs.chmodSync(file, 0o755);
  return file;
}

export function system32(file: string): string {
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', file);
}

/**
 * The console that comes with VS Code's terminals (OpenConsole.exe, the open-source build of conhost), tried after Windows'
 * own conhost. Set by the extension, which knows where VS Code is installed.
 */
let vscodeConsoleHost: ConsoleHost | undefined;

interface ConsoleHost {
  file: string;
  /** Arguments before conhost's own (tests run a stand-in through node). */
  args: string[];
}

export function setVsCodeConsoleHost(file: string | undefined, args: string[] = []): void {
  vscodeConsoleHost = file ? { file, args } : undefined;
}

/** Where OpenConsole.exe is in the VS Code installed at appRoot (vscode.env.appRoot), if it is there. */
export function findVsCodeConsoleHost(appRoot: string): string | undefined {
  const conpty = ['node-pty', 'build', 'Release', 'conpty', 'OpenConsole.exe'];
  for (const modules of ['node_modules.asar.unpacked', 'node_modules']) {
    const file = path.join(appRoot, modules, ...conpty);
    if (fs.existsSync(file)) return file;
  }
  return undefined;
}

/** The console hosts setup-token runs under, in the order they are tried (see SetupTokenRun.start). */
function consoleHosts(): ConsoleHost[] {
  if (process.platform !== 'win32') return [{ file: 'script', args: [] }];
  return [{ file: system32('conhost.exe'), args: [] }, ...(vscodeConsoleHost ? [vscodeConsoleHost] : [])];
}

function spawnInPseudoConsole(argv: string[], env: NodeJS.ProcessEnv, cwd: string, host: ConsoleHost): ChildProcess {
  if (process.platform === 'win32') {
    // conhost --headless is the console host behind ConPTY: the command gets a real console,
    // and the console's contents come back on stdout as VT sequences. cmd /c also finds claude.cmd installs.
    const args = [...host.args, '--headless', '--width', String(COLS), '--height', String(ROWS), '--', system32('cmd.exe'), '/d', '/c', ...argv];
    return spawn(host.file, args, { env, cwd, windowsHide: true });
  }
  const line = `stty cols ${COLS} rows ${ROWS} 2>/dev/null; exec ${argv.join(' ')}`;
  const args = process.platform === 'darwin' ? ['-q', '/dev/null', '/bin/sh', '-c', line] : ['-q', '-e', '-f', '-c', line, '/dev/null'];
  return spawn('script', args, { env, cwd, detached: true });
}

/** Stops the process and everything it started (cmd.exe, conhost and claude on Windows). */
export function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  if (process.platform === 'win32') {
    execFile(system32('taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    child.kill('SIGTERM');
  }
}
