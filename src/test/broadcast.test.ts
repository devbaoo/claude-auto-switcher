import { strict as assert } from 'assert';
import * as fs from 'fs';
import { after, test } from 'node:test';
import * as os from 'os';
import * as path from 'path';
import { SIGNAL_FILE, SwitchBroadcast } from '../broadcast';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-acct-broadcast-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function waitFor(cond: () => boolean, ms = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      if (cond()) return resolve();
      if (Date.now() - started > ms) return reject(new Error('timed out'));
      setTimeout(poll, 50);
    };
    poll();
  });
}

test('a switch in one window reaches the other windows, not itself, and not windows started after it', async () => {
  const dir = path.join(root, 'storage'); // does not exist yet: start creates it
  const heard = { a: 0, b: 0, c: 0 };
  const a = new SwitchBroadcast(dir, () => heard.a++, () => undefined);
  const b = new SwitchBroadcast(dir, () => heard.b++, () => undefined);
  let c: SwitchBroadcast | undefined;
  a.start();
  b.start();
  try {
    await sleep(100);

    // 1. A switches: B hears it once, A does not hear itself.
    await a.announce();
    await waitFor(() => heard.b === 1);
    await sleep(500);
    assert.deepEqual(heard, { a: 0, b: 1, c: 0 });
    assert.deepEqual(fs.readdirSync(dir), [SIGNAL_FILE]); // the temporary file is gone

    // 2. A window started after that switch has the new setting already: the old signal, rewritten, means nothing to it.
    await sleep(20);
    c = new SwitchBroadcast(dir, () => heard.c++, () => undefined);
    c.start();
    await sleep(100);
    fs.writeFileSync(path.join(dir, SIGNAL_FILE), fs.readFileSync(path.join(dir, SIGNAL_FILE)));
    await sleep(500);
    assert.equal(heard.c, 0);

    // 3. Then B switches: A and C hear it.
    await b.announce();
    await waitFor(() => heard.a === 1 && heard.c === 1);
    await sleep(500);
    assert.deepEqual(heard, { a: 1, b: 1, c: 1 });

    // 4. A broken file is ignored.
    fs.writeFileSync(path.join(dir, SIGNAL_FILE), '{"at":');
    await sleep(500);
    assert.deepEqual(heard, { a: 1, b: 1, c: 1 });

    // 5. A switch away from an account that ran out says so; any other does not.
    const limits: boolean[] = [];
    const d = new SwitchBroadcast(dir, (limit) => limits.push(limit), () => undefined);
    d.start();
    try {
      await sleep(100);
      await a.announce(true);
      await waitFor(() => limits.length === 1);
      await sleep(20);
      await b.announce();
      await waitFor(() => limits.length === 2);
      assert.deepEqual(limits, [true, false]);
    } finally {
      d.dispose();
    }
  } finally {
    a.dispose();
    b.dispose();
    c?.dispose();
  }
});
