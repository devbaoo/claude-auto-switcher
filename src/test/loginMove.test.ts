import { strict as assert } from 'assert';
import * as fs from 'fs';
import { after, before, test } from 'node:test';
import * as os from 'os';
import * as path from 'path';
import { SESSIONS_SCOPE, StoredLogin } from '../core';
import { readStoredLogin, signInWithRefreshToken } from '../usage';

/**
 * A stand-in for `claude auth login` with CLAUDE_CODE_OAUTH_REFRESH_TOKEN, as Claude Code 2.1.339 behaves: it needs
 * CLAUDE_CODE_OAUTH_SCOPES, refuses a refresh token used before (400), and saves a new login (a new refresh token for
 * the same account) in CLAUDE_CONFIG_DIR/.credentials.json, keeping the file's other entries. Tokens read
 * sk-ant-ort01-<account>-<n>; spent ones are listed in a file of the fake server.
 */
const FAKE = `
const fs = require('fs'), path = require('path');
const [cmd, sub] = process.argv.slice(2);
if (cmd !== 'auth' || sub !== 'login') process.exit(2);
const token = process.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN;
if (!token) { console.error('would open a browser'); process.exit(3); }
if (!process.env.CLAUDE_CODE_OAUTH_SCOPES) { console.error('CLAUDE_CODE_OAUTH_SCOPES is required'); process.exit(1); }
const spentFile = path.join(__dirname, 'spent.txt');
const spent = fs.existsSync(spentFile) ? fs.readFileSync(spentFile, 'utf8').split('\\n') : [];
if (spent.includes(token)) { console.error("Couldn't log in: Request failed with status code 400 (" + token + ')'); process.exit(1); }
fs.appendFileSync(spentFile, token + '\\n');
const m = /^sk-ant-ort01-(\\w+)-(\\d+)$/.exec(token);
const dir = process.env.CLAUDE_CONFIG_DIR;
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, '.credentials.json');
const old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
old.claudeAiOauth = { accessToken: 'sk-ant-oat01-a', refreshToken: 'sk-ant-ort01-' + m[1] + '-' + (Number(m[2]) + 1),
  scopes: process.env.CLAUDE_CODE_OAUTH_SCOPES.split(' '), accountUuid: m[1] };
fs.writeFileSync(file, JSON.stringify(old));
console.log('Login successful.');
`;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-acct-login-'));
const bin = path.join(root, 'bin');
const work = path.join(root, 'work');
const savedPath = process.env.PATH;
const savedVars = { ...process.env };

before(() => {
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'fake-claude.js'), FAKE);
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'claude.cmd'), `@"${process.execPath}" "%~dp0fake-claude.js" %*\r\n`);
  } else {
    fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake-claude.js" "$@"\n`);
    fs.chmodSync(path.join(bin, 'claude'), 0o755);
  }
  process.env.PATH = bin + path.delimiter + savedPath;
  // Must not reach the fake: they would win over the login.
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-from-the-environment';
});
after(() => {
  process.env.PATH = savedPath;
  if (savedVars.CLAUDE_CODE_OAUTH_TOKEN === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  else process.env.CLAUDE_CODE_OAUTH_TOKEN = savedVars.CLAUDE_CODE_OAUTH_TOKEN;
  fs.rmSync(root, { recursive: true, force: true });
});

const scopes = ['user:profile', 'user:inference', SESSIONS_SCOPE];
const loginOf = (account: string, n: number): StoredLogin => ({ refreshToken: `sk-ant-ort01-${account}-${n}`, scopes, accountUuid: account });

test('signInWithRefreshToken moves a login: the new folder holds a new one, of the same account', { timeout: 30_000 }, async () => {
  const a = path.join(root, 'acct-a');
  const main = path.join(root, 'main');
  fs.mkdirSync(main, { recursive: true });
  fs.writeFileSync(path.join(main, '.credentials.json'), JSON.stringify({ mcpOAuth: { s: { accessToken: 'keep' } } }));
  await signInWithRefreshToken(a, loginOf('aaa', 1), work);
  const inA = await readStoredLogin(a);
  assert.equal(inA?.accountUuid, 'aaa');
  assert.equal(inA?.refreshToken, 'sk-ant-ort01-aaa-2');
  assert.deepEqual(inA?.scopes, scopes, 'scopes reach claude');

  await signInWithRefreshToken(main, inA!, work);
  const inMain = await readStoredLogin(main);
  assert.equal(inMain?.refreshToken, 'sk-ant-ort01-aaa-3');
  const file = JSON.parse(fs.readFileSync(path.join(main, '.credentials.json'), 'utf8'));
  assert.equal(file.mcpOAuth.s.accessToken, 'keep', "claude keeps the file's other entries");
});

test('signInWithRefreshToken rejects a spent refresh token, with the token hidden', { timeout: 30_000 }, async () => {
  const dir = path.join(root, 'acct-b');
  await signInWithRefreshToken(dir, loginOf('bbb', 1), work);
  await assert.rejects(signInWithRefreshToken(path.join(root, 'acct-b2'), loginOf('bbb', 1), work), (e: Error) => {
    assert.match(e.message, /status code 400/);
    assert.ok(!e.message.includes('sk-ant-ort01-bbb'), 'no token in the message');
    return true;
  });
  assert.equal(await readStoredLogin(path.join(root, 'acct-b2')), null, 'nothing saved');
});

test('readStoredLogin: null without a file or without a subscription login', async () => {
  assert.equal(await readStoredLogin(path.join(root, 'nowhere')), null);
  const dir = path.join(root, 'api-key');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ mcpOAuth: {} }));
  assert.equal(await readStoredLogin(dir), null);
});
