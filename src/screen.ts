// A small VT screen that keeps only characters, so the text a terminal program draws can be read back.
// It understands what conhost --headless (the pseudo console behind ConPTY) emits: cursor moves, erases,
// scrolling, inserts and deletes. Colours, modes, queries and OSC strings are skipped.

const BLANK = ' ';
const HISTORY_LIMIT = 2000;

export class Screen {
  private rows: string[][];
  /** Cursor column. Equal to cols right after writing the last column: the next character wraps. */
  private x = 0;
  private y = 0;
  private top = 0;
  private bottom: number;
  private saved = { x: 0, y: 0 };
  /** An escape sequence cut off at the end of the last write. */
  private rest = '';
  private readonly history: string[] = [];

  constructor(
    readonly cols: number,
    readonly height: number,
  ) {
    this.rows = Array.from({ length: height }, () => this.blankRow());
    this.bottom = height - 1;
  }

  /** Lines that scrolled off the top, then the screen, without trailing spaces. */
  lines(): string[] {
    return [...this.history, ...this.rows.map((r) => r.join('').trimEnd())];
  }

  write(data: string): void {
    const s = this.rest + data;
    this.rest = '';
    let i = 0;
    while (i < s.length) {
      const c = s.charCodeAt(i);
      if (c === 0x1b) {
        const end = this.escape(s, i);
        if (end < 0) {
          this.rest = s.slice(i);
          return;
        }
        i = end;
      } else if (c < 0x20 || c === 0x7f) {
        this.control(c);
        i++;
      } else {
        const cp = s.codePointAt(i)!;
        const ch = String.fromCodePoint(cp);
        this.print(ch, charWidth(cp));
        i += ch.length;
      }
    }
  }

  // ---------------------------------------------------------------- parsing

  /** Handles the sequence starting at s[i] (ESC) and returns where the next one starts, or -1 if it is incomplete. */
  private escape(s: string, i: number): number {
    if (i + 1 >= s.length) return -1;
    const kind = s[i + 1];
    if (kind === '[') {
      for (let j = i + 2; j < s.length; j++) {
        const c = s.charCodeAt(j);
        if (c >= 0x40 && c <= 0x7e) {
          this.csi(s.slice(i + 2, j), s[j]);
          return j + 1;
        }
      }
      return -1;
    }
    if (kind === ']' || kind === 'P' || kind === '_' || kind === '^' || kind === 'X') {
      // OSC, DCS, APC, PM, SOS: a string ended by BEL or ST (ESC \).
      for (let j = i + 2; j < s.length; j++) {
        if (s[j] === '\x07') return j + 1;
        if (s[j] === '\x1b') {
          if (j + 1 >= s.length) return -1;
          return s[j + 1] === '\\' ? j + 2 : j;
        }
      }
      return -1;
    }
    if ('()*+-./#%'.includes(kind)) return i + 2 < s.length ? i + 3 : -1; // charset and line-size selection
    switch (kind) {
      case '7':
        this.saved = { x: this.x, y: this.y };
        break;
      case '8':
        this.moveTo(this.saved.x, this.saved.y);
        break;
      case 'D':
        this.lineFeed();
        break;
      case 'E':
        this.x = 0;
        this.lineFeed();
        break;
      case 'M':
        if (this.y === this.top) this.scrollDown(1);
        else if (this.y > 0) this.y--;
        break;
      case 'c':
        this.rows = Array.from({ length: this.height }, () => this.blankRow());
        this.top = 0;
        this.bottom = this.height - 1;
        this.moveTo(0, 0);
        break;
    }
    return i + 2;
  }

  private csi(body: string, final: string): void {
    // Private modes, queries and sequences with intermediates (cursor style, ...) draw nothing.
    if (/^[?<=>]/.test(body) || /[\x20-\x2f]/.test(body)) return;
    const p = body.split(';').map((v) => parseInt(v, 10));
    const n = (k: number, d = 1) => (p[k] > 0 ? p[k] : d);
    switch (final) {
      case 'A':
        this.moveTo(this.x, this.y - n(0));
        break;
      case 'B':
      case 'e':
        this.moveTo(this.x, this.y + n(0));
        break;
      case 'C':
      case 'a':
        this.moveTo(this.x + n(0), this.y);
        break;
      case 'D':
        this.moveTo(this.x - n(0), this.y);
        break;
      case 'E':
        this.moveTo(0, this.y + n(0));
        break;
      case 'F':
        this.moveTo(0, this.y - n(0));
        break;
      case 'G':
      case '`':
        this.moveTo(n(0) - 1, this.y);
        break;
      case 'd':
        this.moveTo(this.x, n(0) - 1);
        break;
      case 'H':
      case 'f':
        this.moveTo(n(1) - 1, n(0) - 1);
        break;
      case 'J':
        this.eraseDisplay(p[0] || 0);
        break;
      case 'K':
        this.eraseLine(p[0] || 0);
        break;
      case 'X': {
        const x = this.col();
        this.fill(this.rows[this.y], x, x + n(0));
        break;
      }
      case 'P': {
        const row = this.rows[this.y];
        row.splice(this.col(), n(0));
        while (row.length < this.cols) row.push(BLANK);
        break;
      }
      case '@': {
        const row = this.rows[this.y];
        row.splice(this.col(), 0, ...Array<string>(n(0)).fill(BLANK));
        row.length = this.cols;
        break;
      }
      case 'L':
        if (this.y >= this.top && this.y <= this.bottom) {
          for (let k = 0; k < n(0); k++) {
            this.rows.splice(this.bottom, 1);
            this.rows.splice(this.y, 0, this.blankRow());
          }
          this.x = 0;
        }
        break;
      case 'M':
        if (this.y >= this.top && this.y <= this.bottom) {
          for (let k = 0; k < n(0); k++) {
            this.rows.splice(this.y, 1);
            this.rows.splice(this.bottom, 0, this.blankRow());
          }
          this.x = 0;
        }
        break;
      case 'S':
        this.scrollUp(n(0));
        break;
      case 'T':
        this.scrollDown(n(0));
        break;
      case 'r': {
        const top = n(0) - 1;
        const bottom = Math.min(n(1, this.height), this.height) - 1;
        if (top < bottom) {
          this.top = top;
          this.bottom = bottom;
          this.moveTo(0, 0);
        }
        break;
      }
      case 's':
        this.saved = { x: this.x, y: this.y };
        break;
      case 'u':
        this.moveTo(this.saved.x, this.saved.y);
        break;
    }
  }

  private control(c: number): void {
    switch (c) {
      case 0x0d:
        this.x = 0;
        break;
      case 0x0a:
      case 0x0b:
      case 0x0c:
        this.lineFeed();
        break;
      case 0x08:
        this.x = Math.max(0, this.col() - 1);
        break;
      case 0x09:
        this.x = Math.min(this.cols - 1, (Math.floor(this.col() / 8) + 1) * 8);
        break;
    }
  }

  // ---------------------------------------------------------------- drawing

  private print(ch: string, width: number): void {
    if (width === 0) {
      const prev = Math.min(this.x, this.cols) - 1;
      if (prev >= 0) this.rows[this.y][prev] += ch;
      return;
    }
    if (this.x + width > this.cols) {
      this.x = 0;
      this.lineFeed();
    }
    const row = this.rows[this.y];
    row[this.x] = ch;
    if (width === 2) row[this.x + 1] = '';
    this.x += width;
  }

  private lineFeed(): void {
    this.x = this.col();
    if (this.y === this.bottom) this.scrollUp(1);
    else if (this.y < this.height - 1) this.y++;
  }

  private scrollUp(count: number): void {
    for (let k = 0; k < count; k++) {
      const [gone] = this.rows.splice(this.top, 1);
      if (this.top === 0) {
        this.history.push(gone.join('').trimEnd());
        if (this.history.length > HISTORY_LIMIT) this.history.shift();
      }
      this.rows.splice(this.bottom, 0, this.blankRow());
    }
  }

  private scrollDown(count: number): void {
    for (let k = 0; k < count; k++) {
      this.rows.splice(this.bottom, 1);
      this.rows.splice(this.top, 0, this.blankRow());
    }
  }

  private eraseDisplay(mode: number): void {
    if (mode === 0) {
      this.eraseLine(0);
      for (let r = this.y + 1; r < this.height; r++) this.rows[r] = this.blankRow();
    } else if (mode === 1) {
      this.eraseLine(1);
      for (let r = 0; r < this.y; r++) this.rows[r] = this.blankRow();
    } else {
      this.rows = Array.from({ length: this.height }, () => this.blankRow());
      if (mode === 3) this.history.length = 0;
    }
  }

  private eraseLine(mode: number): void {
    const row = this.rows[this.y];
    if (mode === 0) this.fill(row, this.col(), this.cols);
    else if (mode === 1) this.fill(row, 0, this.col() + 1);
    else this.fill(row, 0, this.cols);
  }

  private fill(row: string[], from: number, to: number): void {
    for (let i = Math.max(0, from); i < Math.min(to, this.cols); i++) row[i] = BLANK;
  }

  private moveTo(x: number, y: number): void {
    this.x = Math.max(0, Math.min(x, this.cols - 1));
    this.y = Math.max(0, Math.min(y, this.height - 1));
  }

  /** The cursor column, counting a pending wrap as the last column. */
  private col(): number {
    return Math.min(this.x, this.cols - 1);
  }

  private blankRow(): string[] {
    return Array<string>(this.cols).fill(BLANK);
  }
}

/** Columns a character takes: 0 for combining marks, 2 for East Asian wide characters and emoji. */
export function charWidth(cp: number): number {
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}
