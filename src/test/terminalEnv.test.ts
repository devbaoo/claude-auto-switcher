import { strict as assert } from 'assert';
import { test } from 'node:test';
import { TOKEN_VAR } from '../core';
import { EnvCollection, TerminalToken } from '../terminalEnv';

/** A stand-in for vscode.EnvironmentVariableCollection that records what is done to it. */
function fake() {
  const vars = new Map<string, string>();
  const calls: string[] = [];
  const env: EnvCollection = {
    persistent: true,
    description: undefined,
    replace(variable, value) {
      vars.set(variable, value);
      calls.push(`replace ${variable}`);
    },
    delete(variable) {
      vars.delete(variable);
      calls.push(`delete ${variable}`);
    },
  };
  return { env, vars, calls };
}

const TOKEN_A = 'sk-ant-oat01-' + 'a'.repeat(95);
const TOKEN_B = 'sk-ant-oat01-' + 'b'.repeat(95);

test('TerminalToken is never persistent: VS Code must not store the token', () => {
  const { env } = fake();
  new TerminalToken(env);
  assert.equal(env.persistent, false);
});

test('TerminalToken sets the token, names the account in the hover, never the token', () => {
  const { env, vars } = fake();
  const t = new TerminalToken(env);
  assert.equal(t.set(TOKEN_A, 'work'), true);
  assert.equal(vars.get(TOKEN_VAR), TOKEN_A);
  assert.match(String(env.description), /"work"/);
  assert.ok(!String(env.description).includes(TOKEN_A));
});

test('TerminalToken changes the variable only when the token changes', () => {
  const { env, vars, calls } = fake();
  const t = new TerminalToken(env);
  t.set(TOKEN_A, 'work');
  assert.equal(t.set(TOKEN_A, 'work'), false, 'same token and name: nothing to do');
  assert.equal(t.set(TOKEN_A, 'office'), false, 'a rename is not a new token');
  assert.match(String(env.description), /"office"/, 'but the hover follows it');
  assert.deepEqual(calls, [`replace ${TOKEN_VAR}`], 'terminals are not asked to relaunch for a rename');
  assert.equal(t.set(TOKEN_B, 'home'), true);
  assert.equal(vars.get(TOKEN_VAR), TOKEN_B);
});

test("TerminalToken takes the token out on Claude Code's own login", () => {
  const { env, vars } = fake();
  const t = new TerminalToken(env);
  t.set(TOKEN_A, 'work');
  assert.equal(t.set(undefined), true);
  assert.equal(vars.has(TOKEN_VAR), false);
  assert.equal(env.description, undefined);
  assert.equal(t.set(undefined), false);
});

test('TerminalToken clears a variable left from before at the first call, even with no token', () => {
  const { env, calls } = fake();
  const t = new TerminalToken(env);
  assert.equal(t.set(undefined), true);
  assert.deepEqual(calls, [`delete ${TOKEN_VAR}`]);
});

test('TerminalToken with a token not in the list says "the account in use"', () => {
  const { env } = fake();
  new TerminalToken(env).set(TOKEN_A);
  assert.match(String(env.description), /the account in use/);
});
