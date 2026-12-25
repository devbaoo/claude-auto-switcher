import { strict as assert } from 'assert';
import * as fs from 'fs';
import { after, test } from 'node:test';
import * as os from 'os';
import * as path from 'path';
import { bundledClaudeDir, claudeOnPath, installedClaudeDir, pathKey, withClaudePath } from '../claudePath';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-acct-path-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('withClaudePath adds the folder last, keeps the spelling of PATH, and adds it once', () => {
  const dir = path.join(root, 'bundled');
  const env: NodeJS.ProcessEnv = { Path: ['a', 'b'].join(path.delimiter), OTHER: 'x' };
  withClaudePath(env, dir);
  assert.equal(env.Path, ['a', 'b', dir].join(path.delimiter), "the user's own claude still comes first");
  assert.equal(env.PATH, undefined, 'no second PATH variable');
  withClaudePath(env, dir);
  assert.equal(env.Path, ['a', 'b', dir].join(path.delimiter));
  assert.equal(env.OTHER, 'x');
});

test('withClaudePath without a folder leaves env alone; an empty PATH gets just the folder', () => {
  const env: NodeJS.ProcessEnv = { PATH: 'a' };
  withClaudePath(env, undefined);
  assert.equal(env.PATH, 'a');
  const empty: NodeJS.ProcessEnv = {};
  withClaudePath(empty, 'dir');
  assert.equal(empty.PATH, 'dir');
  assert.equal(pathKey({ pAtH: 'x' }), 'pAtH');
});

test('claudeOnPath finds claude by the extensions of PATHEXT on Windows, by name elsewhere', () => {
  const winDir = path.join(root, 'win');
  fs.mkdirSync(winDir, { recursive: true });
  fs.writeFileSync(path.join(winDir, 'claude.cmd'), '');
  assert.equal(claudeOnPath({ PATH: winDir, PATHEXT: '.EXE;.CMD' }, 'win32'), true);
  assert.equal(claudeOnPath({ PATH: winDir, PATHEXT: '.EXE' }, 'win32'), false);
  assert.equal(claudeOnPath({ PATH: `"${winDir}"`, PATHEXT: '.CMD' }, 'win32'), true, 'a quoted folder');

  const unixDir = path.join(root, 'unix');
  fs.mkdirSync(path.join(unixDir, 'claude'), { recursive: true }); // a folder named claude is not the program
  assert.equal(claudeOnPath({ PATH: unixDir }, 'linux'), false);
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, 'claude'), '');
  assert.equal(claudeOnPath({ PATH: [unixDir, binDir].join(path.delimiter) }, 'linux'), true);
  assert.equal(claudeOnPath({}, 'linux'), false);
});

test('bundledClaudeDir: the native-binary folder of the Claude Code extension, when the program is there', () => {
  const ext = path.join(root, 'anthropic.claude-code-9.9.9');
  assert.equal(bundledClaudeDir(ext, 'win32'), undefined);
  assert.equal(bundledClaudeDir(undefined, 'win32'), undefined);
  const dir = path.join(ext, 'resources', 'native-binary');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'claude.exe'), '');
  assert.equal(bundledClaudeDir(ext, 'win32'), dir);
  assert.equal(bundledClaudeDir(ext, 'linux'), undefined, 'claude, not claude.exe, elsewhere');
});

test('installedClaudeDir: where the native installer puts claude, when it is there', () => {
  const home = path.join(root, 'home');
  assert.equal(installedClaudeDir(home, 'win32'), undefined);
  const dir = path.join(home, '.local', 'bin');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'claude'), '');
  assert.equal(installedClaudeDir(home, 'linux'), dir);
  assert.equal(installedClaudeDir(home, 'win32'), undefined, 'claude.exe on Windows');
  fs.writeFileSync(path.join(dir, 'claude.exe'), '');
  assert.equal(installedClaudeDir(home, 'win32'), dir);
});
