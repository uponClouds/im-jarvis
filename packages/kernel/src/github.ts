/**
 * GitHub as a source (M7): pull requests and issues become threads
 * (`github:<owner/repo>#<number>`) that tickets subscribe to, and polling
 * turns their changes into events. Everything read from GitHub is data.
 */

export type CheckState = 'none' | 'pending' | 'success' | 'failure';
export type ReviewState = 'none' | 'review_required' | 'approved' | 'changes_requested';

/** What Jarvis tracks of a pull request between polls. */
export interface PullState {
  state: 'open' | 'merged' | 'closed';
  title: string;
  url: string;
  checks: CheckState;
  review: ReviewState;
}

export type NoticeReason = 'review_requested' | 'mention' | 'assign';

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
  return `github:${repo}#${number}`;
}

export function parseGithubKey(key: string): { repo: string; number: number } | null {
  const match = /^github:([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})#([1-9][0-9]{0,9})$/u.exec(key);
  if (match === null) return null;
  return { repo: match[1] ?? '', number: Number(match[2]) };
}

/** Pull request links in a message, for allowlisted repositories only (canonical spelling). */
export function pullLinks(text: string, repos: readonly string[]): { repo: string; number: number }[] {
  const found = new Map<string, { repo: string; number: number }>();
  for (const match of text.matchAll(/github\.com\/([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})\/pull\/([1-9][0-9]{0,9})/gu)) {
    const repo = repos.find((allowed) => allowed.toLowerCase() === (match[1] ?? '').toLowerCase());
    if (repo === undefined) continue;
    const number = Number(match[2]);
    found.set(githubKey(repo, number), { repo, number });
  }
  return [...found.values()];
}

/** The watched conversation a Lark thread key belongs to, or null for other sources. */
export function larkConversationOf(key: string): string | null {
  const match = /^lark:([^#@]+)/u.exec(key);
  return match === null ? null : match[1] ?? null;
}

/** What changed on a pull request since the last poll, in words for the brain and the owner. */
export function pullChanges(before: PullState, after: PullState): string[] {
  const changes: string[] = [];
  if (before.state === 'open' && after.state === 'merged') changes.push('已合并');
  if (before.state === 'open' && after.state === 'closed') changes.push('已关闭（未合并）');
  if (before.state !== 'open' && after.state === 'open') changes.push('重新打开');
  if (after.checks === 'failure' && before.checks !== 'failure') changes.push('CI 失败');
  if (after.checks === 'success' && before.checks === 'failure') changes.push('CI 恢复通过');
  if (after.review === 'approved' && before.review !== 'approved') changes.push('评审通过');
  if (after.review === 'changes_requested' && before.review !== 'changes_requested') changes.push('评审要求修改');
  return changes;
}

export const noticeLabels: Readonly<Record<NoticeReason, string>> = {
  review_requested: '请你评审',
  mention: '提到了你',
  assign: '指派给你',
};
