import { matchRepo } from './github.ts';
/**
 * Condition waits (M7): a ticket waits for something outside the chat — a pull
 * request to merge, its CI to finish, a URL to answer 2xx — checked by the
 * kernel without the model, and wakes up when it holds or the time runs out.
 */

export type WaitSpec =
  | { kind: 'pr_merged'; repo: string; number: number; hours: number }
  | { kind: 'checks_done'; repo: string; number: number; hours: number }
  | { kind: 'http_ok'; url: string; hours: number };

/** Read-only HTTP check for allowlisted URLs: the status code, or null when unreachable. */
export interface HttpProbe {
  status(url: string, signal: AbortSignal): Promise<number | null>;
}

export const maxWaitHours = 72;

/** Exact URLs, or anything under a listed prefix that ends in `/`. No credentials in the URL. */
export function urlAllowed(url: string, allowed: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '' || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return false;
  return allowed.some((entry) => (entry.endsWith('/') ? url.startsWith(entry) : url === entry));
}

export type WaitCheck = { ok: true; spec: WaitSpec } | { ok: false; reason: 'repo_not_allowed' | 'url_not_allowed' | 'invalid' };

/** What the brain asked for, limited to allowlisted targets and 1–72 hours. */
export function normalizeWait(spec: WaitSpec, repos: readonly string[], urls: readonly string[]): WaitCheck {
  const hours = Math.min(maxWaitHours, Math.max(1, Math.round(Number.isFinite(spec.hours) ? spec.hours : 24)));
  if (spec.kind === 'http_ok') {
    return urlAllowed(spec.url, urls) ? { ok: true, spec: { kind: 'http_ok', url: spec.url, hours } } : { ok: false, reason: 'url_not_allowed' };
  }
  if (!Number.isInteger(spec.number) || spec.number <= 0) return { ok: false, reason: 'invalid' };
  const repo = matchRepo(repos, spec.repo) ?? undefined;
  if (repo === undefined) return { ok: false, reason: 'repo_not_allowed' };
  return { ok: true, spec: { kind: spec.kind, repo, number: spec.number, hours } };
}

export function describeWait(spec: WaitSpec): string {
  if (spec.kind === 'http_ok') return `${spec.url} 返回 2xx`;
  return spec.kind === 'pr_merged' ? `${spec.repo}#${spec.number} 合并` : `${spec.repo}#${spec.number} 的 CI 跑完`;
}
