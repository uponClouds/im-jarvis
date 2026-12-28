import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Store } from '@im-jarvis/kernel';
import { controlCommand, doctorCommand, loadConfig, openStore, readConfigText, pauseCommand, resolveCommand, resumeCommand, selftestCommand, statusCommand } from './commands.ts';
import type { Output } from './commands.ts';
import { createFileLogSink, createLogger } from './log.ts';
import { resolvePaths } from './paths.ts';
import { parseConfig } from './config.ts';
import { controlOrFallback, ownerNotifier } from './control.ts';
import { healthCommand } from './health.ts';
import { createPanelLoader } from './panel.ts';
import { createPanelEditor } from './panelEdit.ts';
import { startPanel } from './panelServer.ts';
import { formatReplayReport, parseReplayDataset, runReplay } from './replay.ts';
import { SlackApi } from '@im-jarvis/channel-slack';
import { createBrain, createLarkChannel, createSlackChannel, createSlackOwnerChat, larkChannelSettings, postSlackSample, routedChannel, runJarvis } from './runtime.ts';
import { fillFromKeychain, installService, restartService, serviceLabels, servicePlists, uninstallService } from './service.ts';

const usage = `用法：jarvis <命令>

  run              启动 Jarvis（常驻）
  pause            暂停：只收消息，不唤醒大脑，不发送（Kill Switch）
  resume           恢复
  status           查看状态
  control          让 Jarvis 发一张新的控制面板卡片（手机上暂停/恢复）
  resolve <task>   确认一个结果不明的任务已由你处理
  doctor           检查运行环境
  selftest         运行 Codex 沙箱自检（不启动 Codex）
  ui [--port N]    打开本机面板：查看状态与审计，修改手册和配置、重启 Jarvis；Ctrl-C 退出
  health           零 token 健康检查：ok / stalled / lost（退出码 0 / 1 / 2），状态变化时通知你
  service install  用 launchd 托管 Jarvis（开机自启、崩溃重启）并每 5 分钟跑一次 health
  service uninstall 移除 launchd 托管
  slack-test       用你的 Slack 令牌，在你和自己的 Slack 私聊里发一条示例回复，看格式（只有你能看到）
  replay <数据集>  回放评测：该不该找你、大脑决策、路由的准确率（加 --gate-only 只测零 token 的唤醒判定）`;

export async function main(argv: string[], output: Output): Promise<number> {
  const [command, ...rest] = argv;
  const paths = resolvePaths();
  switch (command) {
    case 'run': {
      const text = readConfigText(paths);
      const parsed = parseConfig(text);
      const store = openStore(paths);
      // Terminal and daily files alike; both get the same redacted lines.
      const files = createFileLogSink({ dir: parsed.log.dir ?? join(paths.stateDir, 'logs'), retentionDays: parsed.log.retentionDays });
      const log = createLogger((line) => {
        process.stderr.write(`${line}\n`);
        files.write(line);
      });
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        // Under launchd there is no shell profile: model keys come from the Keychain (names only are logged).
        const filled = await fillFromKeychain(parsed.service.keychainEnv, process.env);
        if (filled.length > 0) log.info('keychain.filled', { names: filled });
        // Routing follows the config as reloaded (conversations may move between platforms).
        let current = parsed;
        const slack = createSlackChannel(parsed, store, log, () => current);
        const { config, notice } = controlOrFallback(parsed, slack);
        current = config;
        const lark = config.lark.enabled ? createLarkChannel(config, store, log) : null;
        await runJarvis({
          config,
          store,
          log,
          channel: routedChannel(lark, store, () => current, slack, log),
          brain: createBrain(config, () => current),
          startupNotice: notice,
          signal: controller.signal,
          workdirRoot: join(paths.stateDir, 'workdirs'),
          attachmentRoot: join(paths.stateDir, 'attachments'),
          configFile: paths.configFile,
          reload: {
            text,
            read: () => readFileSync(paths.configFile, 'utf8'),
            reconfigureChannel: (next) => {
              current = next;
              lark?.reconfigure(larkChannelSettings(next));
            },
          },
        });
      } finally {
        store.close();
      }
      return 0;
    }
    case 'pause':
    case 'resume':
    case 'status':
    case 'resolve':
    case 'control': {
      const store = openStore(paths);
      try {
        if (command === 'pause') pauseCommand(store, output);
        else if (command === 'control') controlCommand(store, output);
        else if (command === 'resume') resumeCommand(store, output);
        else if (command === 'resolve') return resolveCommand(store, rest[0], output);
        else {
          let config = null;
          try { config = loadConfig(paths); } catch { /* status works without config */ }
          statusCommand(store, config, output);
        }
        return 0;
      } finally {
        store.close();
      }
    }
    case 'doctor':
      return await doctorCommand(paths, output);
    case 'ui': {
      const portArg = rest.indexOf('--port');
      const port = portArg === -1 ? 0 : Number(rest[portArg + 1]);
      if (!Number.isInteger(port) || port < 0 || port > 65_535) {
        output.err('用法：jarvis ui [--port N]');
        return 2;
      }
      // Reads go through a read-only connection; the only database write is the audit of an owner's edit.
      const store = Store.openReadOnly(paths.database);
      const auditStore = Store.open(paths.database);
      try {
        const editor = createPanelEditor({
          configFile: paths.configFile,
          audit: (type, data) => { auditStore.audit(type, null, { ...data, via: 'panel' }, Date.now()); },
          restart: async () => { await restartService({ agentsDir: join(process.env.HOME ?? homedir(), 'Library', 'LaunchAgents'), uid: process.getuid?.() ?? -1 }); },
        });
        const panel = await startPanel({
          port,
          token: randomBytes(24).toString('base64url'),
          load: createPanelLoader(store, paths.configFile),
          actions: {
            '/api/config': editor.config,
            '/api/playbook': editor.playbook,
            '/api/learned': editor.learned,
            '/api/restart': editor.restart,
            '/api/mcp-probe': editor.probeMcp,
          },
          onError: (error) => { output.err(`面板读取失败：${error instanceof Error ? error.message : String(error)}`); },
        });
        output.out('Jarvis 面板已启动（只监听本机），在浏览器打开：');
        output.out(`  ${panel.url}`);
        output.out('地址里带一次性令牌，别发给别人；按 Ctrl-C 退出。');
        await new Promise<void>((resolve) => {
          process.once('SIGINT', resolve);
          process.once('SIGTERM', resolve);
        });
        await panel.close();
      } finally {
        store.close();
        auditStore.close();
      }
      return 0;
    }
    case 'health': {
      const store = openStore(paths);
      try {
        let notify: (title: string, lines: string[], tone: 'success' | 'warning' | 'danger') => Promise<void> = async () => { output.err('没有可用的配置，无法通知'); };
        try {
          const config = loadConfig(paths);
          notify = ownerNotifier(config, {
            lark: () => createLarkChannel(config, store, createLogger()),
            slack: async () => {
              await fillFromKeychain(['SLACK_BOT_TOKEN'], process.env);
              const chat = createSlackOwnerChat(config, store, createLogger());
              if (chat === null) throw new Error('钥匙串里没有 SLACK_BOT_TOKEN');
              return { sendOwnerCard: async (input) => await chat.sendCard(input) };
            },
          });
        } catch { /* health still reports without a config */ }
        return await healthCommand(store, output, notify);
      } finally {
        store.close();
      }
    }
    case 'slack-test': {
      // You run this yourself: it uses your Slack tokens (from the Keychain) and only posts to your DM with yourself.
      const config = loadConfig(paths);
      const ownerSlackId = config.owner.slackUserId;
      if (!config.slack.enabled || ownerSlackId === null) {
        output.err('先在面板「Slack」里开启 Slack，并填上你的 Slack 成员 ID。');
        return 1;
      }
      await fillFromKeychain(config.service.keychainEnv, process.env);
      const store = openStore(paths);
      try {
        const slack = createSlackChannel(config, store, createLogger(), () => config);
        const token = process.env.SLACK_USER_TOKEN;
        if (slack === null || token === undefined) {
          output.err('钥匙串里没有 SLACK_USER_TOKEN / SLACK_APP_TOKEN。');
          return 1;
        }
        const dm = await postSlackSample(new SlackApi({ token }), slack, ownerSlackId, AbortSignal.timeout(30_000));
        output.out(`已发到你和自己的 Slack 私聊（${dm}），只有你能看到。`);
        return 0;
      } finally {
        store.close();
      }
    }
    case 'replay': {
      const file = rest.find((arg) => !arg.startsWith('--'));
      if (file === undefined) {
        output.err(usage);
        return 2;
      }
      const dataset = parseReplayDataset(readFileSync(file, 'utf8'));
      let brain = null;
      if (!rest.includes('--gate-only')) {
        const config = loadConfig(paths);
        await fillFromKeychain(config.service.keychainEnv, process.env);
        brain = createBrain(config);
      }
      for (const line of formatReplayReport(await runReplay(dataset, brain))) output.out(line);
      return 0;
    }
    case 'service': {
      const uid = process.getuid?.() ?? -1;
      const agentsDir = join(process.env.HOME ?? homedir(), 'Library', 'LaunchAgents');
      if (rest[0] === 'uninstall') {
        await uninstallService({ agentsDir, labels: Object.values(serviceLabels), uid });
        output.out('已移除 launchd 托管。');
        return 0;
      }
      if (rest[0] !== 'install') {
        output.err(usage);
        return 2;
      }
      const config = loadConfig(paths);
      const main = fileURLToPath(import.meta.url);
      const installed = await installService({
        agentsDir,
        uid,
        plists: servicePlists({ node: process.execPath, main, workdir: resolve(dirname(main), '..', '..', '..'), logDir: config.log.dir ?? join(paths.stateDir, 'logs'), env: process.env }),
      });
      for (const path of installed) output.out(`已安装 ${path}`);
      output.out(`模型密钥从「钥匙串」读取（${config.service.keychainEnv.join('、') || '无'}）；还没存的话运行：security add-generic-password -s im-jarvis -a <变量名> -w`);
      return 0;
    }
    case 'selftest': {
      const config = loadConfig(paths);
      const store = openStore(paths);
      try {
        return await selftestCommand(config, store, createLogger(), output);
      } finally {
        store.close();
      }
    }
    default:
      output.err(usage);
      return command === undefined || command === 'help' || command === '--help' ? 0 : 2;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const output: Output = { out: (line) => process.stdout.write(`${line}\n`), err: (line) => process.stderr.write(`${line}\n`) };
  main(process.argv.slice(2), output).then(
    (code) => { process.exitCode = code; },
    (error: unknown) => {
      output.err(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
