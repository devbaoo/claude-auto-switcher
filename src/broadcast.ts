import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** The file a window writes when it switches accounts. */
export const SIGNAL_FILE = 'switched.json';
/** A signal read later than this after it was written is not acted on. */
const MAX_AGE_MS = 60_000;

interface Signal {
  /** When the switch happened (epoch ms). */
  at: number;
  /** The id of the window that switched. */
  by: string;
  /** The switch left an account that ran out (see Controller.forLimit): chats it stopped are to continue. */
  limit?: boolean;
}

/**
 * Tells the other VS Code windows that this one switched accounts. A switch rewrites a user setting that every window
 * shares, but Claude sessions read it only when they start, so open chats in the other windows keep the old token
 * until those windows reload. The signal is a small file in the extension's global storage folder, which all windows
 * of one profile share. Each window (extension host) has its own id, so it ignores its own signal.
 */
export class SwitchBroadcast {
  readonly id = crypto.randomUUID();
  private readonly startedAt = Date.now();
  private fsw?: fs.FSWatcher;
  private timer?: NodeJS.Timeout;
  private lastAt = 0;
  private disposed = false;

  constructor(
    private readonly dir: string,
    /** Another window switched accounts after this one started. limit: away from an account that ran out. */
    private readonly onOtherSwitch: (limit: boolean) => void,
    private readonly log: (msg: string) => void,
  ) {}

  start(): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      this.fsw = fs.watch(this.dir, (_event, name) => {
        if (!name || name.toString() === SIGNAL_FILE) this.schedule();
      });
      this.fsw.on('error', (err) => this.log(`Watching for switches in other windows failed: ${err.message}`));
    } catch (err) {
      this.log(`Cannot watch for switches in other windows: ${(err as Error).message}`);
    }
  }

  /** Says that this window switched accounts, limit: away from an account that ran out. Never rejects: a failure is logged. */
  async announce(limit = false): Promise<void> {
    const file = path.join(this.dir, SIGNAL_FILE);
    const body = JSON.stringify({ at: Date.now(), by: this.id, ...(limit && { limit }) } satisfies Signal);
    try {
      await fs.promises.mkdir(this.dir, { recursive: true });
      // Written whole, then renamed over the signal, so no window reads half a file.
      const tmp = `${file}.${this.id}.tmp`;
      await fs.promises.writeFile(tmp, body);
      try {
        await fs.promises.rename(tmp, file);
      } catch {
        // Windows refuses the rename while another program holds the file open.
        await fs.promises.writeFile(file, body);
        await fs.promises.rm(tmp, { force: true });
      }
    } catch (err) {
      this.log(`Could not tell the other windows about the switch: ${(err as Error).message}`);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.fsw?.close();
    clearTimeout(this.timer);
  }

  /** One file write raises several watch events: read the file once they stop. */
  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.check(), 200);
  }

  private async check(): Promise<void> {
    if (this.disposed) return;
    let s: Partial<Signal>;
    try {
      s = JSON.parse(await fs.promises.readFile(path.join(this.dir, SIGNAL_FILE), 'utf8')) as Partial<Signal>;
    } catch {
      return; // removed, or caught mid-write: the end of the write raises another event
    }
    if (typeof s.at !== 'number' || typeof s.by !== 'string' || s.by === this.id) return;
    // A window started after the switch has read the new setting already.
    if (s.at < this.startedAt || s.at <= this.lastAt || Date.now() - s.at > MAX_AGE_MS) return;
    this.lastAt = s.at;
    this.onOtherSwitch(s.limit === true);
  }
}
