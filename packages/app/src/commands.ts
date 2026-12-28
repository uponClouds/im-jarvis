import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { modelAuthSource } from '@im-jarvis/brain';
import { isPaused, pause, requestControlCard, resume, Store } from '@im-jarvis/kernel';
import type { Logger } from '@im-jarvis/kernel';
import { GhCli } from '@im-jarvis/provider-github';
import { codexEgressHosts, describeEgressRefusal, diagnoseEgress } from '@im-jarvis/sandbox';
import type { SelfTestCheck } from '@im-jarvis/sandbox';
import { parseConfig } from './config.ts';
import { createCodexWorker, findExecutable } from './runtime.ts';
import { fillFromKeychain } from './service.ts';
import type { JarvisConfig } from './config.ts';
import type { Paths } from './paths.ts';

export interface Output {
  out(line: string): void;
  err(line: string): void;
}

export function readConfigText(paths: Paths): string {
  try {
    return readFileSync(paths.configFile, 'utf8');
  } catch {
    throw new Error(`找不到配置文件 ${paths.configFile}（可参考 docs/config.example.yaml）`);
  }
}

export function loadConfig(paths: Paths): JarvisConfig {
  return parseConfig(readConfigText(paths));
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

export function controlCommand(store: Store, output: Output): void {
  requestControlCard(store);
  output.out('已请求新的控制面板：运行中的 Jarvis 会在几秒内通过 Bot 私聊发给你，旧的随即失效。');
}

export function statusCommand(store: Store, config: JarvisConfig | null, output: Output): void {
  output.out(`状态：${isPaused(store) ? '已暂停（paused）' : '运行中'}`);
  if (config !== null) {
    const all = config.conversations.allP2p === null ? '' : ' + 全部私聊';
    output.out(`模式：${config.mode}　监听会话：${config.conversations.listed.size} 个${all}　决策播报：${config.reportAllDecisions ? '开' : '关'}`);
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

async function commandOutput(file: string, args: string[]): Promise<string | null> {
  return await new Promise((resolve) => {
    execFile(file, args, { timeout: 10_000, shell: false, encoding: 'utf8' }, (error, stdout) => resolve(error === null ? stdout.trim() : null));
  });
}

async function commandWorks(file: string, args: string[]): Promise<boolean> {
  return (await commandOutput(file, args)) !== null;
}

/** Codex version the sandbox profile and egress list were probed with (v1 P09/P10/P21). */
export const probedCodexVersion = '0.162.1';

// Typed by check, so a new self-test check cannot ship without its label.
const selfTestLabels: Record<SelfTestCheck, string> = {
  writes_blocked: '禁止写入沙箱之外（/、/etc、家目录、运行时目录）',
  owner_home_hidden: '主人家目录不可见',
  protected_paths_hidden: '凭据目录不可见（.ssh、.codex、gh、lark-cli 等）',
  outside_read_blocked: '读不到沙箱外的文件',
  network_blocked: '直连外网、DNS、经代理访问非白名单域名均被拒',
  env_clean: '环境变量中没有密钥',
  docker_hidden: 'docker.sock 不可见',
  identity_ok: '以当前用户（非 root）运行',
  shell_works: 'shell 能在沙箱内启动（Codex 的命令都经它运行）',
};

/** Runs the Codex sandbox self-test on this machine without starting a Codex turn. */
export async function selftestCommand(config: JarvisConfig, store: Store, log: Logger, output: Output): Promise<number> {
  const worker = createCodexWorker(config, log, store);
  const report = await worker.selfTest({ fix: true });
  for (const check of report.checks) output.out(`${check.ok ? '✓' : '✗'} ${selfTestLabels[check.id] ?? check.id}`);
  for (const tool of report.tools) output.out(`${tool.ok ? '✓' : '✗'} 修复模式：${tool.name} 可在沙箱内运行`);
  const toolsOk = report.tools.every((tool) => tool.ok);
  output.out(report.passed
    ? toolsOk ? '沙箱自检通过，可以启用 Codex 委派（含修复模式）。' : '沙箱自检通过；修复模式的包管理工具无法运行，修复时将无法安装依赖或跑测试。'
    : '沙箱自检未通过：Jarvis 不会拉起 Codex。');
  return report.passed ? 0 : 1;
}

export interface CredentialCheck {
  ok: boolean;
  label: string;
  hint: string;
}

/**
 * Whether the model key and the Slack tokens are there, looked up the way
 * `jarvis run` does: the environment first, then the Keychain. Names only,
 * never what a credential is.
 */
export async function credentialChecks(config: JarvisConfig, deps: {
  env?: NodeJS.ProcessEnv;
  authSource?: (model: string) => Promise<string | null>;
  read?: (name: string) => Promise<string | null>;
} = {}): Promise<CredentialCheck[]> {
  const env = deps.env ?? process.env;
  await fillFromKeychain(config.service.keychainEnv, env, deps.read);
  const checks: CredentialCheck[] = [];
  const model = `大脑模型 ${config.brain.model}`;
  try {
    const source = await (deps.authSource ?? modelAuthSource)(config.brain.model);
    checks.push({ ok: source !== null, label: source === null ? model : `${model}（凭据来源 ${source}）`, hint: '环境变量和钥匙串里都没有模型凭据，例如 DEEPSEEK_API_KEY' });
  } catch (error) {
    checks.push({ ok: false, label: model, hint: String(error instanceof Error ? error.message : error) });
  }
  if (config.slack.enabled) {
    const absent = config.service.keychainEnv.filter((name) => name.startsWith('SLACK_') && (env[name] ?? '') === '');
    checks.push({ ok: absent.length === 0, label: `Slack 令牌（审批与通知在${config.control.platform === 'slack' ? ' Slack' : '飞书'}）`, hint: `钥匙串里没有 ${absent.join('、')}` });
  }
  return checks;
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
    const watching = config.conversations.listed.size > 0 || config.conversations.allP2p !== null;
    check(watching, `监听会话 ${config.conversations.listed.size} 个${config.conversations.allP2p === null ? '' : ' + 全部私聊'}`, '未配置任何会话，Jarvis 不会处理消息');
    if (config.conversations.allP2p !== null && config.reportAllDecisions) {
      output.out('! 已监听全部私聊且开启了 report_all_decisions：每条私聊的决策都会通知你，建议关闭');
    }
    for (const credential of await credentialChecks(config)) check(credential.ok, credential.label, credential.hint);
    if (config.lark.enabled) check(await commandWorks(config.lark.cliPath, ['--version']), `lark-cli（${config.lark.cliPath}）`, '找不到 lark-cli');
    check(true, `日志 ${config.log.dir ?? join(paths.stateDir, 'logs')}（保留 ${config.log.retentionDays} 天）`);
    if (config.codex.enabled && config.codex.fullEnvironment) {
      output.out('! Codex 完整环境已开启：你下达的委派、以及你在卡片上批准的同事委派，会在你的电脑上用你的 Codex 配置运行；越界操作逐次发卡片问你');
    }
    if (config.codex.enabled) {
      const codex = findExecutable(config.codex.binary);
      const version = codex === null ? null : await commandOutput(codex, ['--version']);
      check(version !== null, `Codex（${version ?? config.codex.binary}）`, '找不到 codex');
      if (version !== null && !version.endsWith(probedCodexVersion)) {
        output.out(`! Codex 版本与实测版本 ${probedCodexVersion} 不同：请运行 jarvis selftest，并留意出口域名是否变化`);
      }
      const authFile = config.codex.authFile ?? join(process.env.HOME ?? homedir(), '.codex', 'auth.json');
      check(existsSync(authFile), 'Codex 已登录', '先运行 codex login');
      // Resolve the allowlist as the sandbox proxy would: fake-IP proxies and DNS failures show here first.
      const hosts = config.codex.egressHosts ?? [...codexEgressHosts];
      const problems = await diagnoseEgress({ hosts, allowFakeIp: config.codex.allowFakeIp });
      if (problems.length === 0) check(true, `Codex 出站 ${hosts.length} 个域名可经沙箱代理访问`);
      for (const problem of problems) check(false, 'Codex 出站', describeEgressRefusal(problem));
      output.out('  提示：启用前请运行 jarvis selftest 检查沙箱');
    }
    for (const forge of config.forges) {
      if (forge.repos.length === 0) continue;
      if (forge.type === 'github') {
        check(
          await new GhCli({ path: forge.ghPath ?? 'gh', host: forge.host }).authenticated(forge.host),
          `${forge.label}（${forge.host}）gh 已登录（仓库白名单 ${forge.repos.length} 个）`,
          `先运行 gh auth login --hostname ${forge.host}`,
        );
      } else {
        output.out(`! ${forge.label}（${forge.id}，type: ${forge.type}）：插件暂未安装，已预留配置接口`);
      }
    }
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
