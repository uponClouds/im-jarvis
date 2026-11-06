import { describe, expect, it } from 'vitest';
import { describeOwnerDecision, describeTrigger, isUpgrade, localClock, normalizeTrigger } from './rules.ts';

describe('rules', () => {
  it('checks triggers against the repo allowlist, the clock format and the owner\'s topics', () => {
    expect(normalizeTrigger({ kind: 'github', events: ['ci_failed', 'ci_failed'], repo: 'Example/App' }, ['example/app'], []))
      .toEqual({ ok: true, trigger: { kind: 'github', events: ['ci_failed'], repo: 'example/app' } });
    expect(normalizeTrigger({ kind: 'github', events: ['ci_failed'], repo: 'someone/else' }, ['example/app'], [])).toMatchObject({ ok: false });
    expect(normalizeTrigger({ kind: 'github', events: ['nonsense' as never], repo: null }, [], [])).toMatchObject({ ok: false });
    expect(normalizeTrigger({ kind: 'daily', at: '9:05' }, [], [])).toEqual({ ok: true, trigger: { kind: 'daily', at: '09:05' } });
    expect(normalizeTrigger({ kind: 'daily', at: '25:00' }, [], [])).toMatchObject({ ok: false });
    expect(normalizeTrigger({ kind: 'topic', topic: '发布' }, [], ['发布'])).toEqual({ ok: true, trigger: { kind: 'topic', topic: '发布' } });
    expect(normalizeTrigger({ kind: 'topic', topic: '别的' }, [], ['发布'])).toMatchObject({ ok: false });
  });

  it('describes triggers and decisions for cards', () => {
    expect(describeTrigger({ kind: 'github', events: ['ci_failed', 'merged'], repo: 'example/app' })).toBe('GitHub example/app：CI 失败 / 已合并');
    expect(describeTrigger({ kind: 'daily', at: '09:00' })).toBe('每天 09:00');
    expect(describeOwnerDecision({ kind: 'respond', text: '今天三件事', summary: 's' })).toBe('告诉你：今天三件事');
    expect(describeOwnerDecision({ kind: 'ignore', summary: 's' })).toBe('不做任何事');
  });

  it('orders modes and reads the local clock', () => {
    expect(isUpgrade('shadow', 'auto')).toBe(true);
    expect(isUpgrade('auto', 'confirm')).toBe(false);
    expect(localClock(Date.parse('2026-11-06T01:30:00Z'), 'Asia/Shanghai')).toEqual({ day: '2026-11-06', minutes: 9 * 60 + 30 });
  });
});
