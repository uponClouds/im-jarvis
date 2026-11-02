import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

interface Fingerprint {
  size: number;
  mtimeMs: number;
  ino: number;
}

async function fingerprint(path: string): Promise<Fingerprint | null> {
  try {
    const info = await stat(path);
    return { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino };
  } catch {
    return null;
  }
}

const same = (a: Fingerprint | null, b: Fingerprint | null) =>
  a !== null && b !== null && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino;

async function atomicCopy(source: string, target: string): Promise<void> {
  const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
  try {
    await copyFile(source, temporary);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Lends the owner's Codex login to one run at a time. The file is copied, never
 * parsed. If Codex refreshed it during the run, the new copy is written back,
 * unless the original changed meanwhile (the owner's own Codex refreshed it),
 * in which case the original wins.
 */
export class CodexLogin {
  readonly #authFile: string;
  #queue: Promise<void> = Promise.resolve();

  constructor(authFile: string) {
    if (!isAbsolute(authFile)) throw new Error('Codex auth file must be an absolute path');
    this.#authFile = authFile;
  }

  async lend<T>(codexHome: string, run: () => Promise<T>): Promise<T> {
    let release = () => {};
    const turn = new Promise<void>((resolve) => { release = resolve; });
    const previous = this.#queue;
    this.#queue = previous.then(() => turn);
    await previous;
    const copy = join(codexHome, 'auth.json');
    try {
      await mkdir(codexHome, { recursive: true, mode: 0o700 });
      const original = await fingerprint(this.#authFile);
      if (original === null) throw new Error('Codex is not logged in on this machine');
      await copyFile(this.#authFile, copy);
      const lent = await fingerprint(copy);
      try {
        return await run();
      } finally {
        const returned = await fingerprint(copy);
        if (returned !== null && !same(returned, lent) && same(await fingerprint(this.#authFile), original)) {
          await atomicCopy(copy, this.#authFile);
        }
        await rm(copy, { force: true });
      }
    } finally {
      release();
    }
  }
}
