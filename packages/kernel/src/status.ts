import { isPaused } from './engine.ts';
import type { Store } from './store.ts';
import type { Capability, Mode } from './types.ts';
import { Type } from 'typebox';

const noParameters = Type.Object({}, { additionalProperties: false });

/**
 * `jarvis.status`: Jarvis's own state for the owner (paused, mode, what waits
 * on the owner). Conversations appear by name only. Owner tasks only.
 */
export function jarvisStatusCapability(options: {
  store: Store;
  mode: () => Mode;
  label: (conversationId: string) => string;
  now: () => number;
}): Capability<typeof noParameters> {
  const { store } = options;
  const conversationOf = (taskId: string) => {
    const task = store.getTask(taskId);
    return task === null ? '未知会话' : options.label(task.conversationId);
  };
  return {
    name: 'jarvis.status',
    description: 'Jarvis 的运行状态：是否暂停、全局模式、等你审批的事项、结果不明的任务、正在运行的委派。',
    parameters: noParameters,
    readOnly: true,
    taints: false,
    risk: () => 0,
    targets: () => ['jarvis'],
    async execute() {
      const now = options.now();
      return {
        paused: isPaused(store),
        mode: options.mode(),
        pendingApprovals: store.pendingApprovals().map((approval) => ({
          conversation: conversationOf(approval.taskId),
          kind: approval.kind,
          waitingMinutes: Math.max(0, Math.floor((now - approval.createdAt) / 60_000)),
        })),
        uncertain: store.tasksInState('uncertain').map((task) => ({ conversation: options.label(task.conversationId), outcome: task.outcome })),
        runningWorkers: store.runningWorkerRuns().map((run) => ({ worker: run.worker, conversation: conversationOf(run.taskId) })),
      };
    },
  };
}
