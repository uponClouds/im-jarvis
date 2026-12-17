import { execFile, spawn } from 'node:child_process';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const serviceLabels = { run: 'com.im-jarvis.run', health: 'com.im-jarvis.health' } as const;

/** Variables the service gets from the installing shell. Never secrets: those come from the Keychain. */
const passedEnv = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'IM_JARVIS_CONFIG', 'IM_JARVIS_STATE_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'] as const;

const xml = (value: string) => value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');

function plist(input: { label: string; args: string[]; workdir: string; env: Record<string, string>; log: string; keepAlive: boolean; intervalSeconds?: number }): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xml(input.label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...input.args.map((arg) => `    <string>${xml(arg)}</string>`),
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xml(input.workdir)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...Object.entries(input.env).flatMap(([key, value]) => [`    <key>${xml(key)}</key>`, `    <string>${xml(value)}</string>`]),
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    ...(input.keepAlive ? ['  <key>KeepAlive</key>', '  <true/>', '  <key>ThrottleInterval</key>', '  <integer>30</integer>'] : []),
    ...(input.intervalSeconds === undefined ? [] : ['  <key>StartInterval</key>', `  <integer>${input.intervalSeconds}</integer>`]),
    '  <key>StandardOutPath</key>',
    `  <string>${xml(input.log)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(input.log)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** The two launchd agents: Jarvis itself (kept alive) and `jarvis health` every 5 minutes. */
export function servicePlists(input: { node: string; main: string; workdir: string; logDir: string; env: NodeJS.ProcessEnv }): { label: string; xml: string }[] {
  const env: Record<string, string> = {};
  for (const key of passedEnv) {
    const value = input.env[key];
    if (value !== undefined && value !== '') env[key] = value;
  }
  return [
    { label: serviceLabels.run, xml: plist({ label: serviceLabels.run, args: [input.node, input.main, 'run'], workdir: input.workdir, env, log: join(input.logDir, 'launchd-run.log'), keepAlive: true }) },
    { label: serviceLabels.health, xml: plist({ label: serviceLabels.health, args: [input.node, input.main, 'health'], workdir: input.workdir, env, log: join(input.logDir, 'launchd-health.log'), keepAlive: false, intervalSeconds: 300 }) },
  ];
}

export type ExecResult = { ok: boolean };
export type Exec = (file: string, args: readonly string[]) => Promise<ExecResult>;

export const nodeExec: Exec = async (file, args) =>
  await new Promise((resolve) => {
    execFile(file, [...args], { timeout: 30_000 }, (error) => resolve({ ok: error === null }));
  });

const launchctl = '/bin/launchctl';

/** Writes each plist to the LaunchAgents directory and (re)loads it for the user's GUI session. */
export async function installService(input: { agentsDir: string; plists: { label: string; xml: string }[]; uid: number; exec?: Exec }): Promise<string[]> {
  const exec = input.exec ?? nodeExec;
  await mkdir(input.agentsDir, { recursive: true });
  const paths: string[] = [];
  for (const { label, xml: content } of input.plists) {
    const path = join(input.agentsDir, `${label}.plist`);
    await writeFile(path, content, { mode: 0o644 });
    // Unloading a service that is not loaded fails; that is fine.
    await exec(launchctl, ['bootout', `gui/${input.uid}/${label}`]);
    const loaded = await exec(launchctl, ['bootstrap', `gui/${input.uid}`, path]);
    if (!loaded.ok) throw new Error(`launchctl bootstrap ${label} 失败，请检查 ${path}`);
    paths.push(path);
  }
  return paths;
}

export async function uninstallService(input: { agentsDir: string; labels: readonly string[]; uid: number; exec?: Exec }): Promise<void> {
  const exec = input.exec ?? nodeExec;
  for (const label of input.labels) {
    await exec(launchctl, ['bootout', `gui/${input.uid}/${label}`]);
    await rm(join(input.agentsDir, `${label}.plist`), { force: true });
  }
}

/** Reads one secret from the login Keychain (service `im-jarvis`, account = variable name); null if absent. */
export async function readKeychain(name: string): Promise<string | null> {
  return await new Promise((resolve) => {
    execFile('/usr/bin/security', ['find-generic-password', '-s', 'im-jarvis', '-a', name, '-w'], { timeout: 15_000 }, (error, stdout) => {
      const value = typeof stdout === 'string' ? stdout.trim() : '';
      resolve(error === null && value.length > 0 ? value : null);
    });
  });
}

export type StdinExec = (file: string, args: readonly string[], stdin: string) => Promise<{ ok: boolean }>;

const envVarNameRule = /^[A-Z][A-Z0-9_]{0,63}$/u;
const maxKeychainValueBytes = 16 * 1024;

export const nodeStdinExec: StdinExec = async (file, args, stdin) =>
  await new Promise((resolve) => {
    const child = spawn(file, [...args], { stdio: ['pipe', 'ignore', 'ignore'], shell: false });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok });
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(false);
    }, 15_000);
    child.once('error', () => finish(false));
    child.stdin.once('error', () => finish(false));
    child.once('close', (code) => finish(code === 0));
    child.stdin.end(stdin, 'utf8');
  });

/**
 * Writes or updates one secret in the login Keychain (`service: im-jarvis`, `account: name`).
 * Passes the hex-encoded secret over stdin to `/usr/bin/security -i` so the value never appears on argv.
 */
export async function writeKeychain(name: string, value: string, exec: StdinExec = nodeStdinExec): Promise<void> {
  if (!envVarNameRule.test(name)) throw new Error(`非法的环境变量名：${name}`);
  if (value.length === 0) throw new Error(`密钥 ${name} 不能为空`);
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > maxKeychainValueBytes) throw new Error(`密钥 ${name} 过长`);
  const hex = bytes.toString('hex');
  const result = await exec('/usr/bin/security', ['-i'], `add-generic-password -U -s im-jarvis -a ${name} -X ${hex}\n`);
  if (!result.ok) throw new Error(`钥匙串写入失败（${name}）`);
}

/**
 * Fills variables the environment lacks from the Keychain, so the launchd
 * service needs no secret in its plist. Returns the names it filled, never values.
 */
export async function fillFromKeychain(names: readonly string[], env: NodeJS.ProcessEnv, read: (name: string) => Promise<string | null> = readKeychain): Promise<string[]> {
  const filled: string[] = [];
  for (const name of names) {
    if (env[name] !== undefined && env[name] !== '') continue;
    const value = await read(name);
    if (value === null) continue;
    env[name] = value;
    filled.push(name);
  }
  return filled;
}

/** Restarts the launchd-run Jarvis (`kickstart -k`); refuses when Jarvis is not installed as a service. */
export async function restartService(input: { agentsDir: string; uid: number; exec?: Exec }): Promise<void> {
  const exec = input.exec ?? nodeExec;
  const plist = join(input.agentsDir, `${serviceLabels.run}.plist`);
  try {
    await stat(plist);
  } catch {
    throw new Error('Jarvis 不是由 launchd 托管的（没有运行 jarvis service install）：请在运行它的终端里 Ctrl-C 后重新 jarvis run');
  }
  const result = await exec(launchctl, ['kickstart', '-k', `gui/${input.uid}/${serviceLabels.run}`]);
  if (!result.ok) throw new Error('重启失败：launchctl kickstart 没有成功，请在终端运行 launchctl kickstart -k gui/$(id -u)/com.im-jarvis.run 查看原因');
}
