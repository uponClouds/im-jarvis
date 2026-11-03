import type { OwnerCard } from './types.ts';

const minute = 60_000;
/** Furthest a reminder may be set ahead. */
export const maxFollowUpAheadMs = 30 * 24 * 60 * minute;
/** How far "延后" pushes a reminder. */
export const snoozeMs = 60 * minute;

/** Validates a due time the brain wrote (ISO 8601 with offset). */
export function parseDueAt(value: string, now: number): { ok: true; dueAt: number } | { ok: false; reason: string } {
  const dueAt = /^\d{4}-\d\d-\d\dT\d\d:\d\d/u.test(value.trim()) ? Date.parse(value.trim()) : Number.NaN;
  if (!Number.isFinite(dueAt)) return { ok: false, reason: '时间格式不对' };
  if (dueAt < now + minute) return { ok: false, reason: '时间已过或离现在不到 1 分钟' };
  if (dueAt > now + maxFollowUpAheadMs) return { ok: false, reason: '最多只能设 30 天以内的提醒' };
  return { ok: true, dueAt };
}

function parts(ms: number, timeZone: string): Record<string, string> {
  const numeric = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(ms);
  const result = Object.fromEntries(numeric.map((part) => [part.type, part.value]));
  result.weekday = new Intl.DateTimeFormat('zh-CN', { timeZone, weekday: 'short' }).format(ms);
  return result;
}

/** `11月4日 周三 15:00`: how the owner sees a time. */
export function formatLocalTime(ms: number, timeZone: string): string {
  const p = parts(ms, timeZone);
  return `${Number(p.month)}月${Number(p.day)}日 ${p.weekday} ${p.hour}:${p.minute}`;
}

/** `2026-11-03 14:00 周二（Asia/Shanghai，GMT+08:00）`: the current time as the brain needs it to write due times. */
export function localNow(ms: number, timeZone: string): string {
  const p = parts(ms, timeZone);
  const offset = p.timeZoneName === 'GMT' ? 'GMT+00:00' : p.timeZoneName;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.weekday}（${timeZone}，${offset}）`;
}

/** The reminder the owner gets when a follow-up is due. Buttons carry the follow-up's current nonce. */
export function buildFollowUpCard(followUp: { what: string; dueAt: number; nonce: string }, timeZone: string): OwnerCard {
  const value = (verb: string) => ({ verb, nonce: followUp.nonce });
  return {
    title: `提醒 · ${[...followUp.what].slice(0, 40).join('')}`,
    tone: 'info',
    sections: [
      { label: '待办', text: followUp.what },
      { label: '时间', text: formatLocalTime(followUp.dueAt, timeZone) },
    ],
    buttons: [
      { label: '已完成', style: 'primary', value: value('done') },
      { label: '延后 1 小时', style: 'default', value: value('snooze') },
      { label: '不再提醒', style: 'default', value: value('dismiss') },
    ],
    footnote: '在私聊里告诉 Jarvis 也可以改或取消这条提醒。',
  };
}
