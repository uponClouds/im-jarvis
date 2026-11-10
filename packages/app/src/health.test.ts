import { Store } from '@im-jarvis/kernel';
import { describe, expect, it } from 'vitest';
import { assessHealth, healthCommand } from './health.ts';

const minute = 60_000;
const now = 100 * minute;

function store() {
  const s = Store.open(':memory:');
  return s;
}

describe('assessHealth', () => {
  it('is lost when no Jarvis holds the lease', () => {
    const s = store();
    expect(assessHealth(s, now).status).toBe('lost');
    s.acquireLease('h', now - 2 * minute, 30_000);
    expect(assessHealth(s, now)).toMatchObject({ status: 'lost', reasons: ['没有在运行的 Jarvis（单实例锁已过期）'] });
  });

  it('is ok while ticks keep coming and nothing is stuck, and reports the facts it used', () => {
    const s = store();
    s.acquireLease('h', now, 30_000);
    s.setSetting('jarvis.tick_at', String(now - minute));
    s.audit('reply.sent', 't1', {}, now - 10 * minute);
    s.audit('capability.executed', 't1', {}, now - 3 * minute);
    const report = assessHealth(s, now);
    expect(report.status).toBe('ok');
    expect(report.facts).toEqual(['上次心跳：1 分钟前', '最近一次发出回复：10 分钟前', '最近一次工具调用：3 分钟前']);
  });

  it('is stalled while the Lark user login is lost, saying how to fix it', () => {
    const s = store();
    s.acquireLease('h', now, 30_000);
    s.setSetting('jarvis.tick_at', String(now));
    s.setSetting('lark.auth_failed_at', String(now - 12 * minute));
    const report = assessHealth(s, now);
    expect(report.status).toBe('stalled');
    expect(report.reasons[0]).toContain('飞书用户登录失效 12 分钟');
    expect(report.reasons[0]).toContain('lark-cli auth login');
    s.setSetting('lark.auth_failed_at', '');
    expect(assessHealth(s, now).status).toBe('ok');
  });

  it('is stalled when ticks stop, a round hangs, or work waits too long to start', () => {
    const s = store();
    s.acquireLease('h', now, 30_000);
    s.setSetting('jarvis.tick_at', String(now - 6 * minute));
    expect(assessHealth(s, now)).toMatchObject({ status: 'stalled', reasons: ['6 分钟没有心跳'] });
    s.setSetting('jarvis.tick_at', String(now));
    s.createTask('t1', 'oc_test_dm', now - 40 * minute);
    s.updateTask('t1', { state: 'working' }, now - 31 * minute);
    s.createTask('t2', 'oc_test_group', now - 20 * minute);
    expect(assessHealth(s, now).reasons).toEqual(['有一轮处理卡住超过 30 分钟', '有任务等了 20 分钟还没开始处理']);
    s.updateTask('t1', { state: 'working', outcome: 'delegated' }, now - 31 * minute);
    s.updateTask('t2', { state: 'done' }, now);
    expect(assessHealth(s, now).status).toBe('ok');
  });
});

describe('healthCommand', () => {
  it('prints the status, exits by it, and tells the owner only when it changes', async () => {
    const s = store();
    const lines: string[] = [];
    const notices: { title: string; tone: string }[] = [];
    const notify = async (title: string, _lines: string[], tone: 'success' | 'warning' | 'danger') => { notices.push({ title, tone }); };
    const output = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
    expect(await healthCommand(s, output, notify, now)).toBe(2);
    expect(lines[0]).toBe('lost：没有在运行的 Jarvis（单实例锁已过期）');
    expect(await healthCommand(s, output, notify, now)).toBe(2);
    expect(notices).toEqual([{ title: 'Jarvis 不在运行', tone: 'danger' }]);
    s.acquireLease('h', now, 30_000);
    s.setSetting('jarvis.tick_at', String(now));
    expect(await healthCommand(s, output, notify, now)).toBe(0);
    expect(notices.at(-1)).toEqual({ title: 'Jarvis 已恢复', tone: 'success' });
  });
});
