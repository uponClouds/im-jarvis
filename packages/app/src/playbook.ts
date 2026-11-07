import { readFileSync, statSync } from 'node:fs';

const maxChars = 8_000;

/**
 * The owner's playbook (where to find what, working conventions), read when the
 * brain runs so edits apply at once; re-read only when the file changed. Null
 * when there is no such file.
 */
export function playbookReader(path: string): () => string | null {
  let cached: { mtimeMs: number; size: number; text: string } | null = null;
  return () => {
    let info;
    try {
      info = statSync(path);
    } catch {
      cached = null;
      return null;
    }
    if (cached === null || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
      const chars = [...readFileSync(path, 'utf8').trim()];
      cached = { mtimeMs: info.mtimeMs, size: info.size, text: chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…[截断]` : chars.join('') };
    }
    return cached.text === '' ? null : cached.text;
  };
}
