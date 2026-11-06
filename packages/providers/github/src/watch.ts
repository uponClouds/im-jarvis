import type { CheckState, GitHubNotice, GitHubWatch, NoticeReason, PullState, ReviewState } from '@im-jarvis/kernel';
import type { GhCli } from './gh.ts';
import type { RepoAllowlist } from './index.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const reasons: ReadonlySet<string> = new Set<NoticeReason>(['review_requested', 'mention', 'assign']);

const failedConclusions = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

function checkState(rollup: unknown): CheckState {
  if (!Array.isArray(rollup) || rollup.length === 0) return 'none';
  let pending = false;
  for (const item of rollup.filter(isRecord)) {
    const conclusion = typeof item.conclusion === 'string' ? item.conclusion.toUpperCase() : '';
    const state = typeof item.state === 'string' ? item.state.toUpperCase() : '';
    const status = typeof item.status === 'string' ? item.status.toUpperCase() : '';
    if (failedConclusions.has(conclusion) || state === 'FAILURE' || state === 'ERROR') return 'failure';
    if ((status !== '' && status !== 'COMPLETED') || state === 'PENDING' || state === 'EXPECTED') pending = true;
  }
  return pending ? 'pending' : 'success';
}

function reviewState(value: unknown): ReviewState {
  if (value === 'APPROVED') return 'approved';
  if (value === 'CHANGES_REQUESTED') return 'changes_requested';
  if (value === 'REVIEW_REQUIRED') return 'review_required';
  return 'none';
}

/**
 * GitHub as a read-only source, through the owner's `gh` (decision 3 of the
 * M4–M7 plan). Only allowlisted repositories are read; nothing is marked read
 * or written on GitHub.
 */
export class GhWatch implements GitHubWatch {
  readonly #gh: GhCli;
  readonly #repos: RepoAllowlist;

  constructor(options: { gh: GhCli; repos: RepoAllowlist }) {
    this.#gh = options.gh;
    this.#repos = options.repos;
  }

  async notifications(since: number, signal: AbortSignal): Promise<GitHubNotice[]> {
    const path = `notifications?participating=true&per_page=50&since=${new Date(since).toISOString()}`;
    const raw = JSON.parse(await this.#gh.gh(['api', '-X', 'GET', path], { signal })) as unknown;
    if (!Array.isArray(raw)) throw new Error('unexpected gh api output');
    const notices: GitHubNotice[] = [];
    for (const item of raw.filter(isRecord)) {
      const reason = typeof item.reason === 'string' ? item.reason : '';
      if (!reasons.has(reason)) continue;
      const repo = isRecord(item.repository) && typeof item.repository.full_name === 'string' ? this.#repos.resolve(item.repository.full_name) : null;
      if (repo === null || !isRecord(item.subject)) continue;
      const type = item.subject.type;
      if (type !== 'PullRequest' && type !== 'Issue') continue;
      const match = /\/(?:pulls|issues)\/([1-9][0-9]{0,9})$/u.exec(typeof item.subject.url === 'string' ? item.subject.url : '');
      const updatedAt = Date.parse(typeof item.updated_at === 'string' ? item.updated_at : '');
      if (match === null || typeof item.id !== 'string' || Number.isNaN(updatedAt)) continue;
      notices.push({
        id: item.id,
        repo,
        number: Number(match[1]),
        kind: type === 'PullRequest' ? 'pull' : 'issue',
        reason: reason as NoticeReason,
        title: typeof item.subject.title === 'string' ? [...item.subject.title].slice(0, 300).join('') : '',
        updatedAt,
      });
    }
    return notices;
  }

  async pull(repo: string, number: number, signal: AbortSignal): Promise<PullState | null> {
    const allowed = this.#repos.resolve(repo);
    if (allowed === null) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(await this.#gh.gh(['pr', 'view', String(number), '--repo', allowed, '--json', 'state,title,url,statusCheckRollup,reviewDecision'], { signal }));
    } catch {
      return null;
    }
    if (!isRecord(raw)) return null;
    const state = raw.state === 'MERGED' ? 'merged' : raw.state === 'CLOSED' ? 'closed' : 'open';
    return {
      state,
      title: typeof raw.title === 'string' ? [...raw.title].slice(0, 300).join('') : '',
      url: typeof raw.url === 'string' ? raw.url : `https://github.com/${allowed}/pull/${number}`,
      checks: checkState(raw.statusCheckRollup),
      review: reviewState(raw.reviewDecision),
    };
  }
}
