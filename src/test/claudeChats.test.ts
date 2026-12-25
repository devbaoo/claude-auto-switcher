import { strict as assert } from 'assert';
import { test } from 'node:test';
import { etimeMs, parsePsChats, parseWindowsChats } from '../claudeChats';

const native = 'c:\\Users\\me\\.vscode\\extensions\\anthropic.claude-code-2.1.339-win32-x64\\resources\\native-binary\\claude.exe';
const chatArgs = '--output-format stream-json --verbose --input-format stream-json --max-thinking-tokens=31999 --resume=c1587732';

test('parseWindowsChats: the chats among the children of the extension host', () => {
  const lines = [
    `26288\t2026-12-10T06:53:38.9159260Z\tclaude.exe\t${native} ${chatArgs}`,
    // A usage check: claude -p prints stream-json, takes no prompts on stdin.
    `26300\t2026-12-10T06:53:39.0000000Z\tclaude.exe\t${native} -p --output-format stream-json --verbose /usage`,
    `3536\t2026-12-10T06:53:41.1932450Z\tpet.exe\tpet.exe server`,
    `28300\t2026-12-10T06:53:46.1499140Z\tcodex.exe\tcodex.exe app-server --input-format stream-json`,
    'not a line',
    '',
  ];
  assert.deepEqual(parseWindowsChats(lines.join('\r\n')), [{ pid: 26288, startedAt: Date.parse('2026-12-10T06:53:38.9159260Z') }]);
  assert.deepEqual(parseWindowsChats(''), []);
});

test('etimeMs: ps elapsed time', () => {
  assert.equal(etimeMs('00:05'), 5_000);
  assert.equal(etimeMs('12:34'), (12 * 60 + 34) * 1000);
  assert.equal(etimeMs('01:02:03'), (3600 + 2 * 60 + 3) * 1000);
  assert.equal(etimeMs('2-01:02:03'), ((2 * 24 + 1) * 3600 + 2 * 60 + 3) * 1000);
  assert.equal(etimeMs('soon'), undefined);
});

test('parsePsChats: the chats among the children of the extension host, by elapsed time', () => {
  const now = Date.parse('2026-12-10T07:00:00Z');
  const out = [
    '  101   900    05:00 /home/me/.vscode/extensions/anthropic.claude-code-2.1.339-linux-x64/resources/native-binary/claude ' + chatArgs,
    // Its path holds spaces.
    '  102   900 01:00:00 /Users/me/Library/Application Support/Code/claude ' + chatArgs,
    '  103   900    00:10 /home/me/claude -p --output-format stream-json --verbose /usage',
    '  104   777    05:00 /home/me/claude ' + chatArgs, // another window's
    '  105   900    05:00 /usr/bin/node /home/me/server.js --input-format stream-json',
  ];
  assert.deepEqual(parsePsChats(out.join('\n'), 900, now), [
    { pid: 101, startedAt: now - 5 * 60_000 },
    { pid: 102, startedAt: now - 3_600_000 },
  ]);
});
