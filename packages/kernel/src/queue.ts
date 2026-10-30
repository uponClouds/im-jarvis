/**
 * Runs jobs one at a time per key, with a global concurrency cap. A key that is
 * requested again while running is re-run once after the current job finishes.
 */
export class KeyedRunner {
  readonly #limit: number;
  readonly #running = new Set<string>();
  readonly #dirty = new Set<string>();
  readonly #waiting: string[] = [];
  readonly #idle: (() => void)[] = [];
  readonly #job: (key: string) => Promise<void>;
  readonly #onError: (key: string, error: unknown) => void;

  constructor(limit: number, job: (key: string) => Promise<void>, onError: (key: string, error: unknown) => void) {
    this.#limit = limit;
    this.#job = job;
    this.#onError = onError;
  }

  request(key: string): void {
    if (this.#running.has(key)) {
      this.#dirty.add(key);
      return;
    }
    if (!this.#waiting.includes(key)) this.#waiting.push(key);
    this.#pump();
  }

  /** Resolves when nothing is running or waiting. */
  async idle(): Promise<void> {
    if (this.#running.size === 0 && this.#waiting.length === 0) return;
    await new Promise<void>((resolve) => this.#idle.push(resolve));
  }

  #pump(): void {
    while (this.#running.size < this.#limit && this.#waiting.length > 0) {
      const key = this.#waiting.shift();
      if (key === undefined) break;
      this.#running.add(key);
      void this.#job(key)
        .catch((error: unknown) => this.#onError(key, error))
        .finally(() => {
          this.#running.delete(key);
          if (this.#dirty.delete(key)) this.#waiting.push(key);
          this.#pump();
          if (this.#running.size === 0 && this.#waiting.length === 0) {
            for (const resolve of this.#idle.splice(0)) resolve();
          }
        });
    }
  }
}
