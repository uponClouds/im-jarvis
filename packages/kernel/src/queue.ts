/** `human`: a person is waiting on this run (a new message, an answer); `background`: everything else. */
export type RunKind = 'human' | 'background';

/**
 * Runs jobs one at a time per key, with a global concurrency cap. A key that is
 * requested again while running is re-run once after the current job finishes.
 * With a cap above one, the last slot is kept for people: background runs never
 * take it, and waiting human runs start first.
 */
export class KeyedRunner {
  readonly #limit: number;
  readonly #running = new Map<string, RunKind>();
  readonly #dirty = new Map<string, RunKind>();
  readonly #waiting: { key: string; kind: RunKind }[] = [];
  readonly #idle: (() => void)[] = [];
  readonly #job: (key: string) => Promise<void>;
  readonly #onError: (key: string, error: unknown) => void;

  constructor(limit: number, job: (key: string) => Promise<void>, onError: (key: string, error: unknown) => void) {
    this.#limit = limit;
    this.#job = job;
    this.#onError = onError;
  }

  request(key: string, kind: RunKind = 'human'): void {
    if (this.#running.has(key)) {
      this.#dirty.set(key, this.#dirty.get(key) === 'human' ? 'human' : kind);
      return;
    }
    this.#enqueue(key, kind);
    this.#pump();
  }

  #enqueue(key: string, kind: RunKind): void {
    const waiting = this.#waiting.find((entry) => entry.key === key);
    if (waiting === undefined) this.#waiting.push({ key, kind });
    else if (kind === 'human') waiting.kind = 'human';
  }

  /** The next waiting run allowed to start now, or -1. */
  #next(): number {
    const human = this.#waiting.findIndex((entry) => entry.kind === 'human');
    if (human !== -1) return human;
    const backgroundLimit = this.#limit > 1 ? this.#limit - 1 : this.#limit;
    const background = [...this.#running.values()].filter((kind) => kind === 'background').length;
    return this.#waiting.length > 0 && background < backgroundLimit ? 0 : -1;
  }

  /** True while a job runs or waits. */
  get busy(): boolean {
    return this.#running.size > 0 || this.#waiting.length > 0;
  }

  /** Resolves when nothing is running or waiting. */
  async idle(): Promise<void> {
    if (this.#running.size === 0 && this.#waiting.length === 0) return;
    await new Promise<void>((resolve) => this.#idle.push(resolve));
  }

  #pump(): void {
    while (this.#running.size < this.#limit) {
      const index = this.#next();
      if (index === -1) break;
      const [entry] = this.#waiting.splice(index, 1);
      if (entry === undefined) break;
      const { key, kind } = entry;
      this.#running.set(key, kind);
      void this.#job(key)
        .catch((error: unknown) => this.#onError(key, error))
        .finally(() => {
          this.#running.delete(key);
          const again = this.#dirty.get(key);
          if (again !== undefined) {
            this.#dirty.delete(key);
            this.#enqueue(key, again);
          }
          this.#pump();
          if (this.#running.size === 0 && this.#waiting.length === 0) {
            for (const resolve of this.#idle.splice(0)) resolve();
          }
        });
    }
  }
}
