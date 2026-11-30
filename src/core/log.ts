// JSONL logging with daily rotation. A resident process runs for weeks, so one ever-growing file is
// not acceptable; and a failed write (full disk, bad permissions) must stay visible instead of
// silently losing the evidence an unattended night is judged by.
import fs from 'node:fs';
import path from 'node:path';

export interface LogFailures {
  count: number;
  lastError: string;
}

export class Logger {
  readonly failures: LogFailures = { count: 0, lastError: '' };
  file = '';

  constructor(
    public dir: string,
    private readonly now: () => number = () => Date.now(),
    private readonly onError: (message: string) => void = m => console.error('log write failed', m),
  ) {}

  /** Log file for the current UTC day (the date boundary of every other rotation in the app). */
  fileFor(day: string) {
    return path.join(this.dir, `${day}.jsonl`);
  }

  log(msg: string, data?: unknown) {
    try {
      const at = new Date(this.now());
      const line = JSON.stringify({ ts: at.toISOString(), msg, data });
      const target = this.fileFor(at.toISOString().slice(0, 10));
      // Re-check every time: a directory deleted mid-run must not stay missing until the next day.
      if (!fs.existsSync(this.dir)) fs.mkdirSync(this.dir, { recursive: true });
      this.file = target;
      fs.appendFileSync(target, line + '\n');
    } catch (e) {
      this.failures.count++;
      this.failures.lastError = (e as Error).message;
      this.onError(this.failures.lastError);
    }
  }
}
