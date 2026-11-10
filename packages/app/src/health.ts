import type { Store } from '@im-jarvis/kernel';
import type { Output } from './commands.ts';

export type HealthStatus = 'ok' | 'stalled' | 'lost';

export interface HealthReport {
  status: HealthStatus;
  /** Why it is not ok, in words for the owner. */
  reasons: string[];
  /** What the verdict rests on: heartbeat, last delivery, last tool call. */
  facts: string[];
}

const minute = 60_000;

const ago = (now: number, at: number | null) => (at === null ? '没有记录' : `${Math.max(0, Math.round((now - at) / minute))} 分钟前`);

/**
 * Zero-token health from facts in the state database (7.4): the lease says
 * whether a Jarvis runs at all; its tick heartbeat, rounds stuck in `working`
 * and work waiting to start say whether it makes progress.
 */
export function assessHealth(store: Store, now: number): HealthReport {
  const lease = store.leaseInfo();
  const tickSetting = store.getSetting('jarvis.tick_at');
  const tickAt = tickSetting === null || tickSetting === '' ? null : Number(tickSetting);
  const facts = [
    `上次心跳：${ago(now, tickAt)}`,
    `最近一次发出回复：${ago(now, store.lastAuditAt(['reply.sent', 'owner_task.answered']))}`,
    `最近一次工具调用：${ago(now, store.lastAuditAt(['capability.executed']))}`,
  ];
  if (lease === null || lease.expiresAt <= now) {
    return { status: 'lost', reasons: ['没有在运行的 Jarvis（单实例锁已过期）'], facts };
  }
  const reasons: string[] = [];
  const loginLost = store.getSetting('lark.auth_failed_at') ?? '';
  if (loginLost !== '') {
    reasons.push(`飞书用户登录失效 ${Math.max(0, Math.round((now - Number(loginLost)) / minute))} 分钟：读不到同事的会话（Bot 私聊仍可用）。请在终端运行 lark-cli auth login 重新登录`);
  }
  if (tickAt === null || now - tickAt > 5 * minute) reasons.push(tickAt === null ? '还没有心跳' : `${Math.round((now - tickAt) / minute)} 分钟没有心跳`);
  // A delegated round waits on its worker, which has its own timeout.
  if (store.tasksInState('working').some((task) => task.outcome !== 'delegated' && now - task.updatedAt > 30 * minute)) reasons.push('有一轮处理卡住超过 30 分钟');
  const waiting = store.tasksInState('open').reduce<number | null>((oldest, task) => (oldest === null || task.createdAt < oldest ? task.createdAt : oldest), null);
  if (waiting !== null && now - waiting > 15 * minute) reasons.push(`有任务等了 ${Math.round((now - waiting) / minute)} 分钟还没开始处理`);
  return { status: reasons.length === 0 ? 'ok' : 'stalled', reasons, facts };
}

const titles: Readonly<Record<HealthStatus, { title: string; tone: 'success' | 'warning' | 'danger' }>> = {
  ok: { title: 'Jarvis 已恢复', tone: 'success' },
  stalled: { title: 'Jarvis 卡住了', tone: 'warning' },
  lost: { title: 'Jarvis 不在运行', tone: 'danger' },
};

/**
 * `jarvis health`: prints the verdict and its facts, exits 0 / 1 / 2 for
 * ok / stalled / lost, and tells the owner only when the verdict changes.
 */
export async function healthCommand(
  store: Store,
  output: Output,
  notify: (title: string, lines: string[], tone: 'success' | 'warning' | 'danger') => Promise<void>,
  now = Date.now(),
): Promise<number> {
  const report = assessHealth(store, now);
  output.out(report.status === 'ok' ? 'ok' : `${report.status}：${report.reasons.join('；')}`);
  for (const fact of report.facts) output.out(`  ${fact}`);
  const previous = store.getSetting('health.status') ?? 'ok';
  if (previous !== report.status) {
    store.setSetting('health.status', report.status);
    const { title, tone } = titles[report.status];
    const lines = [...report.reasons, ...report.facts, ...(report.status === 'lost' ? ['launchd 会自动重启它；一直不恢复请查看日志或运行 pnpm jarvis doctor。'] : [])];
    try {
      await notify(title, lines, tone);
    } catch (error) {
      output.err(`通知失败：${String(error instanceof Error ? error.message : error)}`);
    }
  }
  return report.status === 'ok' ? 0 : report.status === 'stalled' ? 1 : 2;
}
