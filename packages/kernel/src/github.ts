import {
  changeEventKinds,
  changeEvents,
  forgeEventLabels,
  forgeKey,
  matchRepo,
  parseForgeKey,
  repoPatternRule,
} from './forge.ts';
import type { ChangeState, CheckState, ForgeEventKind, NoticeReason, ReviewState } from './forge.ts';

/**
 * GitHub as a source (M7): pull requests and issues become threads
 * (`github:<owner/repo>#<number>`) that tickets subscribe to, and polling
 * turns their changes into events. Everything read from GitHub is data.
 *
 * Kept as a backwards-compatible façade over the platform-neutral `forge.ts`.
 */

export { matchRepo, repoPatternRule };
export type { CheckState, NoticeReason, ReviewState };

/** What Jarvis tracks of a pull request between polls. */
export type PullState = ChangeState;

/** One of the owner's GitHub notifications, already limited to allowlisted repositories. */
export interface GitHubNotice {
  /** Stable per thread; with `updatedAt` it identifies one notification. */
  id: string;
  repo: string;
  number: number;
  kind: 'pull' | 'issue';
  reason: NoticeReason;
  title: string;
  updatedAt: number;
}

/** Read-only GitHub port; the app backs it with the owner's `gh`. */
export interface GitHubWatch {
  notifications(since: number, signal: AbortSignal): Promise<GitHubNotice[]>;
  /** Null when the pull request cannot be read (deleted, not a PR, no access). */
  pull(repo: string, number: number, signal: AbortSignal): Promise<PullState | null>;
}

export function githubKey(repo: string, number: number): string {
  return forgeKey(repo, number, 'github');
}

export function parseGithubKey(key: string): { repo: string; number: number } | null {
  const parsed = parseForgeKey(key);
  if (parsed === null || parsed.forgeId !== 'github') return null;
  return { repo: parsed.repo, number: parsed.number };
}

export function pullLinks(text: string, repos: readonly string[]): { repo: string; number: number }[] {
  const found = new Map<string, { repo: string; number: number }>();
  for (const match of text.matchAll(/github\.com\/([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})\/pull\/([1-9][0-9]{0,9})/gu)) {
    const repo = matchRepo(repos, match[1] ?? '');
    if (repo === null) continue;
    const number = Number(match[2]);
    found.set(githubKey(repo, number), { repo, number });
  }
  return [...found.values()];
}

/** Kinds of GitHub events proactive rules can trigger on (7.3). */
export type GitHubEventKind = ForgeEventKind;

export const githubEventLabels: Readonly<Record<GitHubEventKind, string>> = forgeEventLabels;

/** What changed on a pull request since the last poll, by kind. */
export const pullChangeKinds = changeEventKinds;

/** What changed on a pull request since the last poll, in words for the brain and the owner. */
export const pullChanges = changeEvents;

export const noticeLabels: Readonly<Record<NoticeReason, string>> = forgeEventLabels;
