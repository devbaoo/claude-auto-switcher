import { strict as assert } from 'assert';
import * as fs from 'fs';
import { after, test } from 'node:test';
import * as os from 'os';
import * as path from 'path';
import { TranscriptEvent } from '../core';
import { TranscriptWatcher } from '../watcher';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-acct-watch-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const limitLine = (uuid: string) =>
  JSON.stringify({
    type: 'assistant',
    uuid,
    cwd: 'd:\\demo',
    timestamp: new Date().toISOString(),
    isApiErrorMessage: true,
    error: 'rate_limit',
    apiError: 'usage_limit_reached',
    message: { content: [{ type: 'text', text: "You've hit your 5-hour limit" }] },
    quotaLimits: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600, rateLimitType: 'five_hour' },
  }) + '\n';

function waitFor<T>(get: () => T | undefined, ms = 4000): Promise<T> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      const v = get();
      if (v !== undefined) return resolve(v);
      if (Date.now() - started > ms) return reject(new Error('timed out'));
      setTimeout(poll, 50);
    };
    poll();
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('reports appended errors once, attributes files, and pins them at a switch', async () => {
  const project = path.join(root, 'd--demo');
  fs.mkdirSync(project, { recursive: true });
  const oldFile = path.join(project, 'old-session.jsonl');
  // Big history before the watcher starts: only the tail should be read, and it must not break parsing.
  fs.writeFileSync(oldFile, '{"type":"user","message":{"content":"' + 'x'.repeat(100_000) + '"}}\n');

  let current: string | undefined = 'A';
  const events: { ev: TranscriptEvent; file: string }[] = [];
  const w = new TranscriptWatcher({
    dir: root,
    log: () => undefined,
    currentAccount: () => current,
    onEvent: (ev, file) => events.push({ ev, file }),
  });
  w.start();
  try {
    await sleep(300);

    // 1. An error appended to an existing transcript; the line is written in two pieces.
    const line = limitLine('e1');
    fs.appendFileSync(oldFile, line.slice(0, 40));
    await sleep(400);
    fs.appendFileSync(oldFile, line.slice(40));
    const first = await waitFor(() => events[0]);
    assert.equal(first.ev.kind, 'rate_limit');
    assert.equal(first.file, oldFile);
    assert.deepEqual(w.ownerOf(oldFile), { id: 'A', pinned: false });

    // 2. The same uuid again (e.g. rewritten) is not reported twice.
    fs.appendFileSync(oldFile, limitLine('e1'));
    await sleep(700);
    assert.equal(events.length, 1);

    // 3. A transcript modified recently but never seen is pinned to the old account at a switch.
    const idle = path.join(project, 'idle-session.jsonl');
    fs.writeFileSync(idle, '{"type":"user"}\n');
    await sleep(400); // seen or not yet seen by the watcher, it must end up pinned to A
    await w.pinBeforeSwitch('A');
    current = 'B';
    assert.deepEqual(w.ownerOf(oldFile), { id: 'A', pinned: true });
    assert.deepEqual(w.ownerOf(idle), { id: 'A', pinned: true });

    // 4. A session started after the switch belongs to the new account.
    const fresh = path.join(project, 'new-session.jsonl');
    fs.writeFileSync(fresh, limitLine('e2'));
    const second = await waitFor(() => events.find((e) => e.file === fresh));
    assert.equal(second.ev.uuid, 'e2');
    assert.deepEqual(w.ownerOf(fresh), { id: 'B', pinned: false });
  } finally {
    w.dispose();
  }
});
