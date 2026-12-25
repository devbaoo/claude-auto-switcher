import { execFile } from 'child_process';
import * as path from 'path';

/**
 * A Claude Code chat, in a tab or in the side bar: Claude Code runs one claude process per open chat, started by the
 * extension host of its window, and talks to it in stream-json. The process reads the account token once, when it
 * starts: a chat started before a switch runs on the previous account until it restarts, Remote Control included.
 */
export interface ChatProcess {
  pid: number;
  /** When the process started (ms). */
  startedAt: number;
}

/** A chat's process takes its prompts on stdin in stream-json. `claude -p` (usage checks) only prints it. */
const CHAT_ARGS = /--input-format[= ]stream-json/;
const isClaude = (exe: string) => /^claude(\.exe)?$/i.test(path.basename(exe.trim()));

/**
 * Reads lines of "pid<TAB>start (ISO)<TAB>name<TAB>command line", as claudeChatsOf asks PowerShell for them on Windows:
 * the children of one process.
 */
export function parseWindowsChats(text: string): ChatProcess[] {
  const out: ChatProcess[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [pid, started, name, ...rest] = line.split('\t');
    const startedAt = Date.parse(started ?? '');
    if (!/^\d+$/.test(pid ?? '') || Number.isNaN(startedAt) || !isClaude(name ?? '') || !CHAT_ARGS.test(rest.join('\t'))) continue;
    out.push({ pid: Number(pid), startedAt });
  }
  return out;
}

/** `ps` elapsed time, [[dd-]hh:]mm:ss, in ms. Undefined when it is not one. */
export function etimeMs(etime: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime.trim());
  if (!m) return undefined;
  const [, d, h, min, s] = m;
  return (((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(min)) * 60 + Number(s)) * 1000;
}

/** Reads `ps -A -o pid=,ppid=,etime=,args=`: the chats among the children of parent, started etime before now. */
export function parsePsChats(text: string, parent: number, now: number): ChatProcess[] {
  const out: ChatProcess[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m || Number(m[2]) !== parent) continue;
    const args = m[4];
    const age = etimeMs(m[3]);
    // The program comes before the first option; its path may hold spaces.
    if (age === undefined || !isClaude(args.split(' --')[0]) || !CHAT_ARGS.test(args)) continue;
    out.push({ pid: Number(m[1]), startedAt: now - age });
  }
  return out;
}

/** The chats of the windows whose extension host is parent: this window's, with process.pid. Empty when they cannot be listed. */
export function claudeChatsOf(parent: number, now = Date.now()): Promise<ChatProcess[]> {
  const options = { timeout: 15_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true };
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const script =
        `Get-CimInstance Win32_Process -Filter "ParentProcessId=${parent}" | Where-Object { $_.CreationDate } | ` +
        'ForEach-Object { "$($_.ProcessId)`t$($_.CreationDate.ToUniversalTime().ToString(\'o\'))`t$($_.Name)`t$($_.CommandLine)" }';
      const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], options, (err, stdout) => resolve(err ? [] : parseWindowsChats(stdout)));
    } else {
      execFile('ps', ['-A', '-o', 'pid=,ppid=,etime=,args='], options, (err, stdout) => resolve(err ? [] : parsePsChats(stdout, parent, now)));
    }
  });
}
