import type { ClarifyPayload, Store, TaskRecord } from './store.ts';
import { describeWait } from './waits.ts';

/**
 * Where a ticket stands, as the kernel has observed it. The brain's own words
 * ("done", "waiting for them") never set this; only task states, outcomes,
 * pending approvals and owed answers do.
 */
export type TicketStatus = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped';

export interface TicketReport {
  status: TicketStatus;
  reason: string;
  /** Nothing is left for Jarvis or the owner to do; only then may the brain end the ticket. */
  settled: boolean;
}

const failedOutcomes: Readonly<Record<string, string>> = {
  brain_failed: '大脑调用失败',
  send_failed: '回复发送失败',
  card_failed: '卡片发送失败',
  worker_failed: '委派执行失败',
  worker_interrupted: '委派执行被中断',
  send_interrupted: '发送被中断',
  owner_reply_failed: '回复发送失败',
};

const blockedOutcomes: Readonly<Record<string, string>> = {
  approval_expired: '草稿或问题过期未处理，对方还没得到答复',
  clarify_limit: '追问轮次用完，需要你亲自处理',
  reply_denied: '回复被策略拦下',
  delegate_refused: '委派被拒绝',
  empty_draft: '草稿为空，没有发出',
};

const droppedOutcomes: Readonly<Record<string, string>> = {
  ignored: '判断无需处理',
  router_ignored: '判断无需处理',
  owner_ignored: '判断无需处理',
  owner_rejected: '你拒绝了草稿',
  cancelled_by_pause: '暂停时取消',
};

const clip = (text: string, max: number) => {
  const chars = [...text.replace(/\s+/gu, ' ').trim()];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
};

const report = (status: TicketStatus, reason: string, settled = false): TicketReport => ({ status, reason, settled });

/** `进行中：正在处理` and the like, for prompts and the owner. */
export function describeTicketReport(report: TicketReport): string {
  return `${ticketStatusLabels[report.status]}：${report.reason}`;
}

/** The latest round's outcome. One that did several things is read from the part that ended last; a part that gave way says nothing. */
function lastWord(tasks: readonly TaskRecord[]): TaskRecord | undefined {
  const spoke = tasks.filter((task) => task.outcome !== 'merged' && task.outcome !== 'replaced');
  const root = (task: TaskRecord) => task.originId ?? task.id;
  const last = spoke.at(-1);
  if (last === undefined) return undefined;
  return spoke.filter((task) => root(task) === root(last)).reduce((best, task) => (task.updatedAt >= best.updatedAt ? task : best));
}

/** The open (or stopped) ticket's status from its rounds; null for ended or unknown tickets. */
export function ticketReport(store: Store, ticketId: string, exceptTaskId?: string): TicketReport | null {
  const ticket = store.getTicket(ticketId);
  if (ticket === null || ticket.state === 'ended') return null;
  if (ticket.state === 'stopped') return report('dropped', '已停止跟进', true);

  // The round now running is left out when the brain asks where the ticket stood before it.
  const tasks = store.ticketTasks(ticketId).filter((task) => task.id !== exceptTaskId);
  if (tasks.some((task) => task.state === 'uncertain')) return report('blocked', '回复发送结果不明，请到会话确认');

  const pending = tasks.flatMap((task) => store.pendingApprovals(task.id));
  if (pending.some((approval) => approval.kind === 'reply')) return report('ready', '草稿待你审批');
  if (pending.some((approval) => approval.kind === 'action')) return report('ready', '操作待你批准');
  if (pending.some((approval) => approval.kind === 'workflow')) return report('ready', '工作流阶段待你确认');
  if (pending.some((approval) => approval.kind === 'read')) return report('waiting', '等你允许读取另一个会话');
  const workflow = store.activeWorkflowRunForTicket(ticketId);
  if (workflow !== null) {
    const idx = Math.max(0, workflow.spec.stages.findIndex((s) => s.id === workflow.currentStageId));
    const stageName = workflow.spec.stages[idx]?.name ?? workflow.currentStageId;
    const label = `工作流「${workflow.spec.name}」${idx + 1}/${workflow.spec.stages.length}：${stageName}`;
    if (workflow.state === 'waiting_approval') return report('ready', label);
    if (workflow.state === 'waiting_condition') return report('waiting', label);
    return report('progress', label);
  }
  const question = pending.find((approval) => approval.kind === 'clarify');
  if (question !== undefined) {
    return report('waiting', `等你回答：${clip((question.payload as ClarifyPayload | null)?.question ?? '', 40)}`);
  }

  if (tasks.some((task) => task.state === 'open' || task.state === 'working' || task.state === 'waiting_owner')) {
    const delegated = tasks.some((task) => task.state === 'working' && task.outcome === 'delegated');
    return report('progress', delegated ? '已委派，执行中' : '正在处理');
  }
  const owed = store.getSetting(`ticket.owed.${ticketId}`);
  if (owed !== null && owed !== '') return report('waiting', '答应稍后回复，还没给出答复');
  const wait = store.openWaits(ticketId)[0];
  if (wait !== undefined) return report('waiting', `等条件：${describeWait(wait.spec)}`);

  const latest = lastWord(tasks);
  if (latest === undefined) {
    if (ticket.basis.source === 'github') return report('waiting', '在 GitHub 上等你处理', true);
    if (ticket.basis.source === 'forge') return report('waiting', '在代码托管平台上等你处理', true);
    return report('progress', '刚建立，尚未处理');
  }
  const outcome = latest.outcome ?? '';
  if (latest.state === 'failed') return report('failed', failedOutcomes[outcome] ?? '上一轮失败');
  const failed = failedOutcomes[outcome];
  if (failed !== undefined) return report('failed', failed);
  const blocked = blockedOutcomes[outcome];
  if (blocked !== undefined) return report('blocked', blocked);
  // Someone still waits on the owner here: not settled, whatever the last round did.
  const waiting = [...new Set(store.openAsks(ticketId).map((ask) => ask.askerName ?? '对方'))];
  if (waiting.length > 0) return report('blocked', `欠回应：${clip(waiting.join('、'), 40)}在等你回应`);
  const dropped = droppedOutcomes[outcome];
  if (dropped !== undefined) return report('dropped', dropped, true);
  if (outcome === 'notified') return report('waiting', '已转告你', true);
  return report('waiting', '已答复，等对方回应', true);
}

export const ticketStatusLabels: Readonly<Record<TicketStatus, string>> = {
  progress: '进行中',
  waiting: '等待',
  ready: '待审阅',
  blocked: '受阻',
  failed: '失败',
  dropped: '已放下',
};
