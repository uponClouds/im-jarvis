import { describe, expect, it } from 'vitest';
import { buildFollowUpCard, formatLocalTime, localNow, parseDueAt } from './followups.ts';

const now = Date.parse('2026-11-03T06:00:00Z');

describe('parseDueAt', () => {
  it('accepts an ISO time with offset between one minute and 30 days ahead', () => {
    expect(parseDueAt('2026-11-04T15:00:00+08:00', now)).toEqual({ ok: true, dueAt: Date.parse('2026-11-04T07:00:00Z') });
  });

  it('explains times it cannot use', () => {
    expect(parseDueAt('明天下午', now)).toEqual({ ok: false, reason: '时间格式不对' });
    expect(parseDueAt('2026-11-03T06:00:30Z', now)).toEqual({ ok: false, reason: '时间已过或离现在不到 1 分钟' });
    expect(parseDueAt('2026-12-10T06:00:00Z', now)).toEqual({ ok: false, reason: '最多只能设 30 天以内的提醒' });
  });
});

describe('local time', () => {
  it('formats in the given time zone for the owner and the brain', () => {
    expect(formatLocalTime(Date.parse('2026-11-04T07:00:00Z'), 'Asia/Shanghai')).toBe('11月4日 周三 15:00');
    expect(localNow(now, 'Asia/Shanghai')).toBe('2026-11-03 14:00 周二（Asia/Shanghai，GMT+08:00）');
  });
});

describe('buildFollowUpCard', () => {
  it('offers done, snooze and dismiss, each bound to the nonce', () => {
    const card = buildFollowUpCard({ what: '跟进 CI 迁移', dueAt: Date.parse('2026-11-04T07:00:00Z'), nonce: 'n1' }, 'Asia/Shanghai');
    expect(card.title).toBe('提醒 · 跟进 CI 迁移');
    expect(card.buttons.map((button) => [button.label, button.value])).toEqual([
      ['已完成', { verb: 'done', nonce: 'n1' }],
      ['延后 1 小时', { verb: 'snooze', nonce: 'n1' }],
      ['不再提醒', { verb: 'dismiss', nonce: 'n1' }],
    ]);
  });
});
