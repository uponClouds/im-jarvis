import { forgeEventLabels, matchRepo, parseScopedRepo } from './forge.ts';
import type { ForgeEventKind } from './forge.ts';
import type { OwnerDecision } from './types.ts';

/**
 * Proactive rules (7.3): the owner's own instruction ("when X, do Y"), a
 * trigger matched without the model, and a mode the owner raises step by
 * step. A shadow rule only records what it would do; confirm asks each time;
 * auto acts — within what owner tasks may do, and a message to anyone else
 * always waits for the owner's approval.
 */
export type RuleMode = 'shadow' | 'confirm' | 'auto';

export type RuleTrigger =
  | { kind: 'github'; events: ForgeEventKind[]; repo: string | null }
  | { kind: 'forge'; events: ForgeEventKind[]; repo: string | null; forgeId?: string }
  | { kind: 'daily'; at: string }
  | { kind: 'topic'; topic: string };

/** Firings per rule per local day; past it the rule drops to shadow and stops for the day. */
export const ruleDailyLimit = 20;

/** The only decisions a rule run may lead to. */
export const ruleActions: ReadonlySet<OwnerDecision['kind']> = new Set(['respond', 'delegate', 'add_follow_up', 'propose_message', 'ignore']);

export const ruleModeLabels: Readonly<Record<RuleMode, string>> = { shadow: '影子', confirm: '确认', auto: '自动' };

const modeOrder: Readonly<Record<RuleMode, number>> = { shadow: 0, confirm: 1, auto: 2 };

export function isUpgrade(from: RuleMode, to: RuleMode): boolean {
  return modeOrder[to] > modeOrder[from];
}

export type TriggerCheck = { ok: true; trigger: RuleTrigger } | { ok: false; reason: string };

/** The trigger as the brain wrote it, checked against the allowlists and the owner's topics. */
export function normalizeTrigger(trigger: RuleTrigger, repos: readonly string[], topics: readonly string[]): TriggerCheck {
  switch (trigger.kind) {
    case 'github':
    case 'forge': {
      const events = [...new Set(trigger.events.filter((event) => event in forgeEventLabels))];
      if (events.length === 0) return { ok: false, reason: '没有可用的代码托管事件' };
      if (trigger.repo === null || trigger.repo.trim() === '') {
        return trigger.kind === 'forge'
          ? { ok: true, trigger: { kind: 'forge', events, repo: null, ...(trigger.forgeId === undefined ? {} : { forgeId: trigger.forgeId }) } }
          : { ok: true, trigger: { kind: 'github', events, repo: null } };
      }
      const parsed = parseScopedRepo(trigger.repo);
      const plainRepos = repos.map((entry) => parseScopedRepo(entry).repo);
      const repo = matchRepo(plainRepos, parsed.repo);
      if (repo === null) return { ok: false, reason: `仓库 ${trigger.repo} 不在仓库白名单里` };
      if (trigger.kind === 'forge') {
        const forgeId = trigger.forgeId ?? parsed.forgeId ?? undefined;
        return { ok: true, trigger: { kind: 'forge', events, repo, ...(forgeId === undefined ? {} : { forgeId }) } };
      }
      return { ok: true, trigger: { kind: 'github', events, repo } };
    }
    case 'daily': {
      const match = /^([01]?[0-9]|2[0-3]):([0-5][0-9])$/u.exec(trigger.at.trim());
      if (match === null) return { ok: false, reason: '时间要写成 HH:MM' };
      return { ok: true, trigger: { kind: 'daily', at: `${(match[1] ?? '').padStart(2, '0')}:${match[2] ?? ''}` } };
    }
    case 'topic': {
      const topic = topics.find((name) => name === trigger.topic.trim());
      return topic === undefined ? { ok: false, reason: `没有叫「${trigger.topic}」的主题` } : { ok: true, trigger: { kind: 'topic', topic } };
    }
  }
}

export function describeTrigger(trigger: RuleTrigger): string {
  switch (trigger.kind) {
    case 'github':
      return `GitHub${trigger.repo === null ? '' : ` ${trigger.repo}`}：${trigger.events.map((event) => forgeEventLabels[event]).join(' / ')}`;
    case 'forge': {
      const label = trigger.forgeId ?? '代码托管';
      return `${label}${trigger.repo === null ? '' : ` ${trigger.repo}`}：${trigger.events.map((event) => forgeEventLabels[event]).join(' / ')}`;
    }
    case 'daily':
      return `每天 ${trigger.at}`;
    case 'topic':
      return `主题「${trigger.topic}」有群消息`;
  }
}

const clip = (text: string, max: number) => {
  const chars = [...text.replace(/\s+/gu, ' ').trim()];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
};

/** What a rule run's decision would do, in a line for the owner. */
export function describeOwnerDecision(decision: OwnerDecision): string {
  switch (decision.kind) {
    case 'respond':
      return `告诉你：${clip(decision.text, 80)}`;
    case 'delegate':
      return `委派 ${decision.worker}${decision.mode === 'fix' ? '修复' : '排查'}：${clip(decision.brief, 80)}`;
    case 'add_follow_up':
      return `加提醒：${clip(decision.what, 60)}（${decision.dueAt}）`;
    case 'propose_message':
      return `起草发给「${decision.conversation}」的消息（需你批准）：${clip(decision.text, 60)}`;
    case 'ignore':
      return '不做任何事';
    default:
      return decision.kind;
  }
}

/** The local day (YYYY-MM-DD) and minutes since local midnight. */
export function localClock(now: number, timeZone: string): { day: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(now));
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return { day: `${part('year')}-${part('month')}-${part('day')}`, minutes: Number(part('hour')) * 60 + Number(part('minute')) };
}

export function minutesOf(at: string): number {
  const [hours, minutes] = at.split(':');
  return Number(hours) * 60 + Number(minutes);
}
