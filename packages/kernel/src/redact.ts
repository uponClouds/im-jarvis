import { secretPatterns } from './policy.ts';

const bodyKeys = new Set(['text', 'draft', 'question', 'answer', 'notice', 'summary', 'content', 'body', 'brief', 'report']);
const secretKeys = /token|secret|password|api[_-]?key|authorization|cookie/iu;

/** Returns a copy safe for logs and audit: no message bodies, no credentials. */
export function redact(value: unknown, key = ''): unknown {
  if (secretKeys.test(key)) return '[redacted]';
  if (typeof value === 'string') {
    if (bodyKeys.has(key)) return `[${[...value].length} chars]`;
    return secretPatterns.some((pattern) => pattern.test(value)) ? '[redacted]' : value;
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, key));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]));
  }
  return value;
}
