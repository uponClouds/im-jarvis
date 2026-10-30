import { redact } from '@im-jarvis/kernel';
import type { Logger } from '@im-jarvis/kernel';

/** JSON-lines logger on stderr; every payload goes through `redact()`. */
export function createLogger(write: (line: string) => void = (line) => process.stderr.write(`${line}\n`)): Logger {
  const emit = (level: string) => (event: string, data: Record<string, unknown> = {}) => {
    write(JSON.stringify({ at: new Date().toISOString(), level, event, ...(redact(data) as Record<string, unknown>) }));
  };
  return { info: emit('info'), warn: emit('warn'), error: emit('error') };
}
