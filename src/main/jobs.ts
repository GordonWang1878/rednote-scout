// Single serial queue: there is one browser, so every action runs one at a time (spec §3).
// Manual work jumps ahead of batch work but never interrupts the item in progress.

type Job<T> = { run: () => Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void; label: string; priority: number };

export class SerialQueue {
  private q: Job<any>[] = [];
  private running: string | null = null;

  constructor(private readonly onChange: () => void = () => {}) {}

  get current() {
    return this.running;
  }

  get pending() {
    return this.q.map(j => j.label);
  }

  has(label: string) {
    return this.running === label || this.q.some(j => j.label === label);
  }

  enqueue<T>(label: string, run: () => Promise<T>, priority = 0): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.q.push({ run, resolve, reject, label, priority });
      this.q.sort((a, b) => b.priority - a.priority);
      void this.pump();
    });
  }

  private async pump() {
    if (this.running !== null) return;
    const job = this.q.shift();
    if (!job) return;
    this.running = job.label;
    try {
      job.resolve(await job.run());
    } catch (e) {
      job.reject(e);
    } finally {
      this.running = null;
      void this.pump();
      this.onChange();
    }
  }
}
