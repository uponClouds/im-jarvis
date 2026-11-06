import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { controlCommand, doctorCommand, loadConfig, openStore, readConfigText, pauseCommand, resolveCommand, resumeCommand, selftestCommand, statusCommand } from './commands.ts';
import type { Output } from './commands.ts';
import { createFileLogSink, createLogger } from './log.ts';
import { resolvePaths } from './paths.ts';
import { parseConfig } from './config.ts';
import { createBrain, createLarkChannel, larkChannelSettings, runJarvis } from './runtime.ts';

const usage = `用法：jarvis <命令>

  run              启动 Jarvis（常驻）
  pause            暂停：只收消息，不唤醒大脑，不发送（Kill Switch）
  resume           恢复
  status           查看状态
  control          让 Jarvis 发一张新的控制面板卡片（手机上暂停/恢复）
  resolve <task>   确认一个结果不明的任务已由你处理
  doctor           检查运行环境
  selftest         运行 Codex 沙箱自检（不启动 Codex）`;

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
        const channel = createLarkChannel(config, store, log);
        await runJarvis({
          config,
          store,
          log,
          channel,
          brain: createBrain(config),
          signal: controller.signal,
          workdirRoot: join(paths.stateDir, 'workdirs'),
          reload: { text, read: () => readFileSync(paths.configFile, 'utf8'), reconfigureChannel: (next) => channel.reconfigure(larkChannelSettings(next)) },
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
