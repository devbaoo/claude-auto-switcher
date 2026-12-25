import { strict as assert } from 'assert';
import * as fs from 'fs';
import { after, before, test } from 'node:test';
import * as os from 'os';
import * as path from 'path';
import { findVsCodeConsoleHost, setVsCodeConsoleHost, SetupTokenRun } from '../signin';

/**
 * A stand-in for `claude setup-token`: hands a sign-in address to BROWSER, as Claude Code does, then draws the screen that
 * shows the token. FAKE_TOKEN_DELAY_MS stands for the time the user takes in the browser.
 */
const FAKE_CLAUDE = `
const { execFileSync } = require('child_process');
if (process.argv[2] !== 'setup-token') process.exit(2);
const url = 'https://claude.ai/oauth/authorize?code=true&state=fake-state';
if (process.platform === 'win32') {
  // As written on a command line: the address in quotes, for its &.
  execFileSync(process.env.ComSpec || 'cmd.exe', ['/d /s /c ""' + process.env.BROWSER + '" "' + url + '""'], { windowsVerbatimArguments: true });
} else execFileSync(process.env.BROWSER, [url]);
setTimeout(() => {
  process.stdout.write('Long-lived authentication token created\\r\\n\\r\\nYour OAuth token (valid for 1 year):\\r\\n\\r\\n');
  process.stdout.write('sk-ant-oat01-${'x'.repeat(40)}-FAKE\\r\\n\\r\\nStore this token securely. You won\\'t be able to see it again.\\r\\n');
}, Number(process.env.FAKE_TOKEN_DELAY_MS || 300));
`;

/**
 * A stand-in for a console host that works: runs the command after "--" and passes on what it prints. Windows' own
 * conhost is tried first; where it is refused (as on some machines when started by node), the run must come here.
 */
const FAKE_HOST = `
const { spawn } = require('child_process');
const argv = process.argv.slice(2);
const cmd = argv.slice(argv.indexOf('--') + 1);
const c = spawn(cmd[0], cmd.slice(1), { stdio: ['ignore', 'inherit', 'inherit'] });
c.on('close', (code) => process.exit(code ?? 1));
`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-acct-setup-'));
const bin = path.join(root, 'bin');
const savedPath = process.env.PATH;

before(() => {
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'fake-claude.js'), FAKE_CLAUDE);
  fs.writeFileSync(path.join(root, 'fake-host.js'), FAKE_HOST);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'claude.cmd'), `@"${process.execPath}" "%~dp0fake-claude.js" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake-claude.js" "$@"\n`);
    fs.chmodSync(path.join(bin, 'claude'), 0o755);
  }
  process.env.PATH = bin + path.delimiter + savedPath;
  setVsCodeConsoleHost(process.execPath, [path.join(root, 'fake-host.js')]);
});
after(async () => {
  process.env.PATH = savedPath;
  setVsCodeConsoleHost(undefined);
  // A cancelled run's processes may still be ending, with the folder as working directory.
  for (let waited = 0; ; waited += 250) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch (e) {
      if (waited >= 10_000) throw e;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
});

test('SetupTokenRun hands over the sign-in address, then reads the token off the screen', { timeout: 60_000 }, async () => {
  const run = new SetupTokenRun(path.join(root, 'storage'), 50_000);
  try {
    const url = await run.url;
    assert.match(url, /^https:\/\/claude\.ai\/oauth\/authorize\?.*state=fake-state/);
    const token = await run.token;
    assert.equal(token, `sk-ant-oat01-${'x'.repeat(40)}-FAKE`);
  } finally {
    run.cancel();
  }
});

test('SetupTokenRun.cancel ends the run: both promises reject', { timeout: 60_000 }, async () => {
  process.env.FAKE_TOKEN_DELAY_MS = '30000';
  try {
    const run = new SetupTokenRun(path.join(root, 'storage2'), 50_000);
    await run.url;
    run.cancel();
    await assert.rejects(run.token, /cancelled/);
  } finally {
    delete process.env.FAKE_TOKEN_DELAY_MS;
  }
});

test('findVsCodeConsoleHost: OpenConsole.exe of node-pty, unpacked or not', () => {
  const app = path.join(root, 'app');
  assert.equal(findVsCodeConsoleHost(app), undefined);
  const dir = path.join(app, 'node_modules.asar.unpacked', 'node-pty', 'build', 'Release', 'conpty');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'OpenConsole.exe'), '');
  assert.equal(findVsCodeConsoleHost(app), path.join(dir, 'OpenConsole.exe'));
});
