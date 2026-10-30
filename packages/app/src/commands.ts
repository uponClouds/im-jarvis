import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { modelAuthSource } from '@im-jarvis/brain';
import { isPaused, pause, resume, Store } from '@im-jarvis/kernel';
import { parseConfig } from './config.ts';
import type { JarvisConfig } from './config.ts';
import type { Paths } from './paths.ts';

export interface Output {
  out(line: string): void;
  err(line: string): void;
}

export function loadConfig(paths: Paths): JarvisConfig {
  let text: string;
  try {
    text = readFileSync(paths.configFile, 'utf8');
  } catch {
    throw new Error(`找不到配置文件 ${paths.configFile}（可参考 docs/config.example.yaml）`);
  }
  return parseConfig(text);
}

export function openStore(paths: Paths): Store {
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  return Store.open(paths.database);
}

export function pauseCommand(store: Store, output: Output): void {
  const cancelled = pause(store, Date.now());
  output.out(`Jarvis 已暂停：只收消息，不唤醒大脑，不发送任何内容。已作废 ${cancelled} 个待审批项。`);
}

export function resumeCommand(store: Store, output: Output): void {
  resume(store, Date.now());
  output.out('Jarvis 已恢复。暂停期间收到的消息会按会话重新处理。');
}

export function statusCommand(store: Store, config: JarvisConfig | null, output: Output): void {
  output.out(`状态：${isPaused(store) ? '已暂停（paused）' : '运行中'}`);
  if (config !== null) {
    output.out(`模式：${config.mode}　监听会话：${config.conversations.size} 个　决策播报：${config.reportAllDecisions ? '开' : '关'}`);
  }
  output.out(`待审批：${store.pendingApprovals().length}　待处理任务：${store.tasksInState('open').length + store.tasksInState('working').length}`);
  const uncertain = store.tasksInState('uncertain');
  output.out(`结果不明的任务：${uncertain.length}`);
  for (const task of uncertain) output.out(`  - ${task.id}（${task.outcome ?? 'unknown'}）`);
}

/** R6: an uncertain task leaves that state only by the owner's word. */
export function resolveCommand(store: Store, taskId: string | undefined, output: Output): number {
  if (taskId === undefined) {
    output.err('用法：jarvis resolve <task-id>');
    return 2;
  }
  const task = store.getTask(taskId);
  if (task === null || task.state !== 'uncertain') {
    output.err('没有这个结果不明的任务。');
    return 1;
  }
  const now = Date.now();
  store.updateTask(task.id, { state: 'done', outcome: 'owner_resolved' }, now);
  store.audit('task.owner_resolved', task.id, {}, now);
  output.out('已标记为由你确认处理，Jarvis 不会重发。');
  return 0;
}

async function commandWorks(file: string, args: string[]): Promise<boolean> {
  return await new Promise((resolve) => {
    execFile(file, args, { timeout: 10_000, shell: false }, (error) => resolve(error === null));
  });
}

export async function doctorCommand(paths: Paths, output: Output): Promise<number> {
  let failures = 0;
  const check = (ok: boolean, label: string, hint = '') => {
    output.out(`${ok ? '✓' : '✗'} ${label}${ok || hint === '' ? '' : ` — ${hint}`}`);
    if (!ok) failures += 1;
  };
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  check(major > 22 || (major === 22 && minor >= 19), `Node ${process.versions.node}`, '需要 Node 22.19 或更高');

  let config: JarvisConfig | null = null;
  try {
    config = loadConfig(paths);
    check(true, `配置 ${paths.configFile}`);
  } catch (error) {
    check(false, '配置', String(error instanceof Error ? error.message : error));
  }
  if (config !== null) {
    check(config.conversations.size > 0, `监听会话 ${config.conversations.size} 个`, '未配置任何会话，Jarvis 不会处理消息');
    try {
      const source = await modelAuthSource(config.brain.model);
      check(source !== null, `大脑模型 ${config.brain.model}${source === null ? '' : `（凭据来源 ${source}）`}`, '未找到模型凭据，例如设置 DEEPSEEK_API_KEY');
    } catch (error) {
      check(false, `大脑模型 ${config.brain.model}`, String(error instanceof Error ? error.message : error));
    }
    check(await commandWorks(config.lark.cliPath, ['--version']), `lark-cli（${config.lark.cliPath}）`, '找不到 lark-cli');
  }
  try {
    const store = openStore(paths);
    check(true, `状态库 ${paths.database}${isPaused(store) ? '（当前已暂停）' : ''}`);
    store.close();
  } catch (error) {
    check(false, '状态库', String(error));
  }
  return failures === 0 ? 0 : 1;
}
