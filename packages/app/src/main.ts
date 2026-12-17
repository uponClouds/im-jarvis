import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildNoticeCard, Store } from '@im-jarvis/kernel';
import { controlCommand, doctorCommand, loadConfig, openStore, readConfigText, pauseCommand, resolveCommand, resumeCommand, selftestCommand, statusCommand } from './commands.ts';
import type { Output } from './commands.ts';
import { createFileLogSink, createLogger } from './log.ts';
import { resolvePaths } from './paths.ts';
import { parseConfig } from './config.ts';
import { healthCommand } from './health.ts';
import { importLocalMcps, scanLocalAgentMcps, toPublicScannedMcp } from './mcpImport.ts';
import { createPanelLoader } from './panel.ts';
import { createPanelEditor } from './panelEdit.ts';
import { startPanel } from './panelServer.ts';
import { formatReplayReport, parseReplayDataset, runReplay } from './replay.ts';
import { SlackApi } from '@im-jarvis/channel-slack';
import { createBrain, createLarkChannel, createSlackChannel, larkChannelSettings, postSlackSample, routedChannel, runJarvis } from './runtime.ts';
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
  mcp import [...] 扫描并导入本地 Claude / Codex 的 MCP（不带参数只预览，加 --all 或名称执行导入并热生效）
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
      const config = parseConfig(text);
      const store = openStore(paths);
      // Terminal and daily files alike; both get the same redacted lines.
      const files = createFileLogSink({ dir: config.log.dir ?? join(paths.stateDir, 'logs'), retentionDays: config.log.retentionDays });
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
        const filled = await fillFromKeychain(config.service.keychainEnv, process.env);
        if (filled.length > 0) log.info('keychain.filled', { names: filled });
        const channel = createLarkChannel(config, store, log);
        // Routing follows the config as reloaded (conversations may move between platforms).
        let current = config;
        await runJarvis({
          config,
          store,
          log,
          channel: routedChannel(channel, store, () => current, createSlackChannel(config, store, log, () => current), log),
          brain: createBrain(config),
          signal: controller.signal,
          workdirRoot: join(paths.stateDir, 'workdirs'),
          attachmentRoot: join(paths.stateDir, 'attachments'),
          configFile: paths.configFile,
          reload: {
            text,
            read: () => readFileSync(paths.configFile, 'utf8'),
            reconfigureChannel: (next) => {
              current = next;
              channel.reconfigure(larkChannelSettings(next));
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
            '/api/mcp-import-scan': editor.scanLocalMcps,
            '/api/mcp-import-apply': editor.importLocalMcps,
            '/api/mcp-import-migrate-env': editor.migrateLocalMcpEnv,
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
          const channel = createLarkChannel(config, store, createLogger());
          notify = async (title, lines, tone) => {
            await channel.sendOwnerCard({ card: buildNoticeCard(title, lines.map((text) => ({ text })), tone), idempotencyKey: randomUUID(), signal: AbortSignal.timeout(30_000) });
          };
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
    case 'mcp': {
      if (rest[0] !== 'import') {
        output.err('用法：jarvis mcp import [--all | <名称...>]');
        return 2;
      }
      const args = rest.slice(1);
      const config = loadConfig(paths);
      const configuredIds = new Set(config.mcpServers.map((s) => s.id));
      const scanned = scanLocalAgentMcps();
      const pub = scanned.map((item) => toPublicScannedMcp(item, configuredIds));
      if (pub.length === 0) {
        output.out('未在本地 Claude / Claude 插件 / Codex / Cursor / Antigravity 配置中发现任何 MCP 服务器。');
        return 0;
      }
      if (args.length === 0) {
        output.out(`在本地发现 ${pub.length} 个 MCP 服务器（只读扫描，未改动任何文件）：`);
        for (const item of pub) {
          const target = item.transport === 'http' ? item.url ?? '' : [item.command ?? '', ...(item.args ?? [])].join(' ');
          const tags: string[] = [item.sourceLabel, item.transport];
          if (item.alreadyConfigured) tags.push('已接入');
          if (item.disabled) tags.push('原配置已禁用');
          if (item.unsupportedReason !== undefined) tags.push(`不支持：${item.unsupportedReason}`);
          else if (item.authNote === 'keychain-migrate') {
            const envCount = item.secretEnvKeys.length;
            const hdrCount = item.secretHeaderNames.length;
            const label = envCount === 0 ? `${hdrCount} 项认证头` : `${envCount + hdrCount} 项环境变量`;
            tags.push(`含 ${label}→导入时自动存钥匙串`);
          }
          else if (item.authNote === 'possible-oauth') tags.push('可能需要 OAuth');
          output.out(`  - ${item.suggestedId}（${tags.join(' · ')}）${target === '' ? '' : ` — ${target}`}`);
        }
        output.out('');
        output.out('执行导入：');
        output.out('  pnpm jarvis mcp import <名称...>   导入指定 MCP（自动探测只读工具、迁移密钥到钥匙串并热生效）');
        output.out('  pnpm jarvis mcp import --all       导入以上全部未接入且启用的 MCP');
        return 0;
      }
      const importAll = args.includes('--all');
      const wantedNames = new Set(args.filter((a) => !a.startsWith('--')).map((a) => a.toLowerCase()));
      const selectedKeys = pub
        .filter((item) => {
          if (importAll) return !item.alreadyConfigured && !item.disabled && item.unsupportedReason === undefined;
          return wantedNames.has(item.suggestedId.toLowerCase()) || wantedNames.has(item.rawName.toLowerCase()) || wantedNames.has(item.sourceKey.toLowerCase());
        })
        .map((item) => item.sourceKey);
      if (selectedKeys.length === 0) {
        output.err(importAll ? '没有需要新导入的 MCP（均已接入、禁用或暂不支持）。' : `未匹配到指定的 MCP：${[...wantedNames].join('、')}`);
        return 1;
      }
      const result = await importLocalMcps({
        configFile: paths.configFile,
        items: scanned,
        sourceKeys: selectedKeys,
      });
      for (const item of result.imported) {
        const migrated = item.migratedKeys.length > 0 ? `；已将 ${item.migratedKeys.join(', ')} 存入钥匙串` : '';
        output.out(`✓ 已导入 ${item.id}（自动启用 ${item.tools.length}/${item.totalDiscovered} 个只读工具${migrated}）`);
        for (const warn of item.warnings) output.out(`  ! ${warn}`);
      }
      for (const item of result.manualPick) {
        const names = item.discoveredTools.map((t) => t.name).slice(0, 6).join('、');
        output.out(`! 需手动勾选工具：${item.id}（发现 ${item.discoveredTools.length} 个非只读工具：${names}${item.discoveredTools.length > 6 ? ' 等' : ''}）— 请运行 pnpm jarvis ui 在面板点「载入下方手动勾选」`);
      }
      for (const item of result.needsOAuth) {
        output.out(`! 需要 OAuth 授权：${item.id}（${item.url}）— ${item.reason}`);
      }
      for (const item of result.failed) {
        output.err(`✗ 导入失败 ${item.id}：${item.reason}`);
      }
      if (result.imported.length > 0) {
        output.out('运行中的 Jarvis 会在几秒内热加载上述 MCP（无需重启）。');
      }
      return result.imported.length > 0 || result.manualPick.length > 0 || result.needsOAuth.length > 0 ? 0 : 1;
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
