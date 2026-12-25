import * as fs from 'fs';
import * as path from 'path';
import { parseTranscriptLine, TranscriptEvent } from './core';

/** How much of an already-existing transcript to read the first time it changes. */
const TAIL_BYTES = 64 * 1024;
/** At a switch, unseen transcripts modified this recently are assumed to belong to sessions using the old token. */
const RECENT_MS = 6 * 60 * 60 * 1000;

interface FileState {
  offset: number;
  rest: Buffer;
  dropFirstLine: boolean;
  busy: boolean;
  again: boolean;
}

export interface Owner {
  /** Account the session in this transcript is believed to use (undefined: a token not in the list). */
  id: string | undefined;
  /** Ownership was decided before the latest switch. */
  pinned: boolean;
}

export interface WatcherOptions {
  dir: string;
  onEvent(ev: TranscriptEvent, file: string): void;
  log(msg: string): void;
  /** The account in use now; a transcript seen for the first time is attributed to it. */
  currentAccount(): string | undefined;
}

/**
 * Watches Claude Code transcripts and reports usage-limit and auth errors as they are appended.
 * Only lines written after the extension starts (plus a short tail of each file) are read.
 */
export class TranscriptWatcher {
  private fsw?: fs.FSWatcher;
  private retry?: NodeJS.Timeout;
  private readonly files = new Map<string, FileState>();
  private readonly owners = new Map<string, Owner>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly seen = new Set<string>();
  private disposed = false;

  constructor(private readonly opts: WatcherOptions) {}

  get dir(): string {
    return this.opts.dir;
  }

  start(): void {
    if (this.disposed) return;
    try {
      this.fsw = fs.watch(this.opts.dir, { recursive: true }, (_event, name) => {
        const rel = name?.toString();
        if (rel && rel.endsWith('.jsonl')) this.schedule(path.join(this.opts.dir, rel));
      });
      this.fsw.on('error', (err) => {
        this.opts.log(`Watching ${this.opts.dir} failed: ${err.message}. Retrying in 60 seconds.`);
        this.restartLater();
      });
      this.opts.log(`Watching transcripts in ${this.opts.dir}`);
    } catch (err) {
      this.opts.log(`Cannot watch ${this.opts.dir}: ${(err as Error).message}. Retrying in 60 seconds.`);
      this.restartLater();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.fsw?.close();
    clearTimeout(this.retry);
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  ownerOf(file: string): Owner {
    return this.owners.get(file) ?? { id: this.opts.currentAccount(), pinned: false };
  }

  /** Sessions attributed to fromId now belong to toId: two entries of one Claude account were merged into toId. */
  reassign(fromId: string, toId: string): void {
    for (const owner of this.owners.values()) if (owner.id === fromId) owner.id = toId;
  }

  /** Re-attributes a transcript file to a new account (for example when auto-continuing a paused session). */
  setOwner(file: string, id: string | undefined, pinned = false): void {
    this.owners.set(file, { id, pinned });
  }

  /**
   * Call just before switching away from `oldId`. Running sessions keep the token they started with,
   * so every transcript known so far, and every recent one not seen yet, stays attributed to the old account.
   */
  async pinBeforeSwitch(oldId: string | undefined): Promise<void> {
    for (const owner of this.owners.values()) owner.pinned = true;
    const cutoff = Date.now() - RECENT_MS;
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 4) return;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) await walk(p, depth + 1);
        else if (e.name.endsWith('.jsonl') && !this.owners.has(p)) {
          try {
            if ((await fs.promises.stat(p)).mtimeMs >= cutoff) this.owners.set(p, { id: oldId, pinned: true });
          } catch {
            /* file vanished */
          }
        }
      }
    };
    await walk(this.opts.dir, 0);
  }

  private restartLater(): void {
    this.fsw?.close();
    this.fsw = undefined;
    clearTimeout(this.retry);
    if (!this.disposed) this.retry = setTimeout(() => this.start(), 60_000);
  }

  private schedule(file: string): void {
    clearTimeout(this.timers.get(file));
    this.timers.set(
      file,
      setTimeout(() => {
        this.timers.delete(file);
        void this.read(file);
      }, 200),
    );
  }

  private async read(file: string): Promise<void> {
    let st = this.files.get(file);
    if (st?.busy) {
      st.again = true;
      return;
    }
    let size: number;
    try {
      size = (await fs.promises.stat(file)).size;
    } catch {
      return;
    }
    if (!st) {
      st = { offset: Math.max(0, size - TAIL_BYTES), rest: Buffer.alloc(0), dropFirstLine: size > TAIL_BYTES, busy: false, again: false };
      this.files.set(file, st);
      if (!this.owners.has(file)) this.owners.set(file, { id: this.opts.currentAccount(), pinned: false });
    }
    if (size < st.offset) {
      st.offset = 0; // truncated or replaced
      st.rest = Buffer.alloc(0);
      st.dropFirstLine = false;
    }
    if (size === st.offset) return;

    st.busy = true;
    try {
      const fh = await fs.promises.open(file, 'r');
      try {
        const buf = Buffer.alloc(size - st.offset);
        const { bytesRead } = await fh.read(buf, 0, buf.length, st.offset);
        st.offset += bytesRead;
        const data = Buffer.concat([st.rest, buf.subarray(0, bytesRead)]);
        const lastNl = data.lastIndexOf(0x0a); // never inside a multi-byte UTF-8 sequence
        if (lastNl < 0) {
          st.rest = data;
          return;
        }
        st.rest = Buffer.from(data.subarray(lastNl + 1));
        const lines = data.subarray(0, lastNl).toString('utf8').split('\n');
        if (st.dropFirstLine) {
          lines.shift(); // we started reading mid-line
          st.dropFirstLine = false;
        }
        for (const line of lines) this.handleLine(line, file);
      } finally {
        await fh.close();
      }
    } catch (err) {
      this.opts.log(`Cannot read ${file}: ${(err as Error).message}`);
    } finally {
      st.busy = false;
      if (st.again) {
        st.again = false;
        this.schedule(file);
      }
    }
  }

  private handleLine(line: string, file: string): void {
    const ev = parseTranscriptLine(line.trim());
    if (!ev) return;
    if (ev.uuid) {
      if (this.seen.has(ev.uuid)) return;
      this.seen.add(ev.uuid);
      if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value!);
    }
    this.opts.onEvent(ev, file);
  }
}
