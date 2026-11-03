import { appendFileSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { redact } from '@im-jarvis/kernel';
import type { Logger } from '@im-jarvis/kernel';

/** JSON-lines logger on stderr; every payload goes through `redact()`. */
export function createLogger(write: (line: string) => void = (line) => process.stderr.write(`${line}\n`)): Logger {
  const emit = (level: string) => (event: string, data: Record<string, unknown> = {}) => {
    write(JSON.stringify({ at: new Date().toISOString(), level, event, ...(redact(data) as Record<string, unknown>) }));
  };
  return { info: emit('info'), warn: emit('warn'), error: emit('error') };
}

const dayFile = /^jarvis-(\d{4}-\d\d-\d\d)\.log$/u;

function localDay(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/**
 * Daily log files (`jarvis-YYYY-MM-DD.log`, local date) in `dir`, private to
 * the owner. Files older than `retentionDays` are deleted at start and on each
 * new day; nothing else in `dir` is ever touched. A failing disk never stops
 * Jarvis: it warns once and carries on with stderr only.
 */
export function createFileLogSink(options: {
  dir: string;
  retentionDays: number;
  now?: () => number;
  warn?: (message: string) => void;
}): { write: (line: string) => void } {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => process.stderr.write(`${message}\n`));
  let today: string | null = null;
  let warned = false;
  const fail = (error: unknown) => {
    if (warned) return;
    warned = true;
    warn(`jarvis: cannot write log files in ${options.dir}: ${error instanceof Error ? error.message : String(error)}`);
  };
  const roll = () => {
    const day = localDay(now());
    if (day === today) return;
    // Only creates the directory (0700); an existing one keeps its permissions.
    mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    const cutoff = localDay(now() - options.retentionDays * 86_400_000);
    for (const name of readdirSync(options.dir)) {
      const match = dayFile.exec(name);
      if (match?.[1] !== undefined && match[1] < cutoff) rmSync(join(options.dir, name), { force: true });
    }
    today = day;
  };
  try {
    roll();
  } catch (error) {
    fail(error);
  }
  return {
    write(line: string) {
      try {
        roll();
        appendFileSync(join(options.dir, `jarvis-${today ?? localDay(now())}.log`), `${line}\n`, { mode: 0o600 });
      } catch (error) {
        fail(error);
      }
    },
  };
}

