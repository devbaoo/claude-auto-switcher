import { strict as assert } from 'assert';
import { test } from 'node:test';
import { findSetupToken } from '../core';
import { Screen } from '../screen';

const rows = (s: Screen) => s.lines().slice(-s.height);

test('prints text, moves with CR/LF, CUP and CUF', () => {
  const s = new Screen(20, 4);
  s.write('ab\r\ncd\x1b[4;3Hxy\x1b[2Cz');
  assert.deepEqual(rows(s), ['ab', 'cd', '', '  xy  z']);
});

test('cells skipped with cursor moves keep what was drawn before', () => {
  const s = new Screen(20, 2);
  s.write('abcdef');
  // a redraw that only writes the cells that changed
  s.write('\x1b[1;1Hx\x1b[2Cy');
  assert.deepEqual(rows(s), ['xbcyef', '']);
});

test('writing the last column wraps only when the next character comes', () => {
  const s = new Screen(5, 3);
  s.write('12345\r\nab');
  assert.deepEqual(rows(s), ['12345', 'ab', '']);
  const t = new Screen(5, 3);
  t.write('1234567');
  assert.deepEqual(rows(t), ['12345', '67', '']);
});

test('escape sequences split across writes', () => {
  const s = new Screen(10, 2);
  s.write('\x1b[');
  s.write('2;3Hz\x1b]8;;https://x');
  s.write('.y\x1b\\link\x1b]8;;\x07!\x1b');
  s.write('[?25l');
  assert.deepEqual(rows(s), ['', '  zlink!']);
});

test('erases: EL, ECH, ED', () => {
  const s = new Screen(10, 3);
  s.write('abcdefgh\r\nijklmnop\r\nqrst');
  s.write('\x1b[1;3H\x1b[K\x1b[2;2H\x1b[3X\x1b[3;1H\x1b[2K');
  assert.deepEqual(rows(s), ['ab', 'i   mnop', '']);
  s.write('\x1b[2J');
  assert.deepEqual(rows(s), ['', '', '']);
});

test('scrolling keeps lines that leave the top', () => {
  const s = new Screen(10, 3);
  s.write('a\r\nb\r\nc\r\nd\x1b[S');
  assert.deepEqual(s.lines(), ['a', 'b', 'c', 'd', '']);
});

test('insert and delete lines and characters', () => {
  const s = new Screen(10, 3);
  s.write('a\r\nb\r\nc\x1b[2;1H\x1b[L');
  assert.deepEqual(rows(s), ['a', '', 'b']);
  s.write('\x1b[1;1H\x1b[M');
  assert.deepEqual(rows(s), ['', 'b', '']);
  s.write('\x1b[1;1Hxyz\x1b[1;2H\x1b[P');
  assert.deepEqual(rows(s)[0], 'xz');
  s.write('\x1b[1;2H\x1b[2@');
  assert.deepEqual(rows(s)[0], 'x  z');
});

test('wide characters take two columns', () => {
  const s = new Screen(10, 1);
  s.write('中x');
  assert.deepEqual(rows(s), ['中x']);
  s.write('\x1b[1;4Hy');
  assert.deepEqual(rows(s), ['中xy']);
});

test('reads the token from a setup-token success screen drawn over the sign-in screen', () => {
  const token = 'sk-ant-oat01-' + 'Ab9_-xYz'.repeat(12) + 'QAA';
  const s = new Screen(200, 30);
  // Sign-in screen, as conhost draws it: spaces become cursor moves. Row 14 happens to hold token[40] at the same column.
  s.write('\x1b[?25l\x1b[2J\x1b[m\x1b[H\x1b[38;2;215;119;87mWelcome\x1b[1Cto\x1b[1CClaude\x1b[1CCode\x1b[m\r\n');
  s.write("\x1b[12;2HBrowser\x1b[1Cdidn't\x1b[1Copen?");
  s.write('\x1b[14;2H' + 'h'.repeat(40) + token[40] + 'q'.repeat(100));
  s.write('\x1b[16;2HPaste\x1b[1Ccode\x1b[1Chere\x1b[1Cif\x1b[1Cprompted\x1b[1C>');
  assert.equal(findSetupToken(s.lines()), undefined);
  // Success screen: only changed cells are written, so token[40] is skipped with a cursor move.
  s.write('\x1b[10;2H\x1b[32m✓\x1b[1CLong-lived\x1b[1Cauthentication\x1b[1Ctoken\x1b[1Ccreated\x1b[1Csuccessfully!\x1b[m');
  // Rows that had other text get real spaces; only unchanged cells are skipped.
  s.write('\x1b[12;2HYour OAuth token (valid for 1 year):\x1b[K');
  s.write('\x1b[14;2H\x1b[33m' + token.slice(0, 40) + '\x1b[1C' + token.slice(41) + '\x1b[m\x1b[K');
  s.write('\x1b[16;2HStore this token securely.\x1b[K\r\n');
  assert.equal(findSetupToken(s.lines()), token);
});
