import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fillFromKeychain, installService, restartService, servicePlists, uninstallService, writeKeychain } from './service.ts';

describe('servicePlists', () => {
  it('runs Jarvis kept alive and the health check every 5 minutes, passing only safe variables', () => {
    const plists = servicePlists({
      node: '/opt/node/bin/node',
      main: '/srv/jarvis/packages/app/src/main.ts',
      workdir: '/srv/jarvis',
      logDir: '/state/logs',
      env: { PATH: '/usr/bin:/opt/bin', HOME: '/home/example', DEEPSEEK_API_KEY: 'synthetic-secret', IM_JARVIS_STATE_DIR: '/state', SHELL: '/bin/zsh' },
    });
    expect(plists.map((plist) => plist.label)).toEqual(['com.im-jarvis.run', 'com.im-jarvis.health']);
    const [run, health] = plists.map((plist) => plist.xml);
    expect(run).toContain('<string>/opt/node/bin/node</string>\n    <string>/srv/jarvis/packages/app/src/main.ts</string>\n    <string>run</string>');
    expect(run).toContain('<key>KeepAlive</key>\n  <true/>');
    expect(run).toContain('<key>IM_JARVIS_STATE_DIR</key>\n    <string>/state</string>');
    expect(run).toContain('/state/logs/launchd-run.log');
    expect(run).not.toContain('synthetic-secret');
    expect(run).not.toContain('SHELL');
    expect(health).toContain('<string>health</string>');
    expect(health).toContain('<key>StartInterval</key>\n  <integer>300</integer>');
    expect(health).not.toContain('KeepAlive');
  });

  it('escapes values for XML', () => {
    const [run] = servicePlists({ node: '/n', main: '/m', workdir: '/a&b', logDir: '/l', env: { PATH: '/x<y' } });
    expect(run?.xml).toContain('<string>/a&amp;b</string>');
    expect(run?.xml).toContain('<string>/x&lt;y</string>');
  });
});

describe('installService', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'jarvis-service-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('writes the plists and loads them with launchctl, and unloads and removes them again', async () => {
    const calls: string[][] = [];
    const exec = async (file: string, args: readonly string[]) => { calls.push([file, ...args]); return { ok: args[0] !== 'bootout' }; };
    const plists = [{ label: 'com.im-jarvis.run', xml: '<plist/>' }];
    await installService({ agentsDir: join(dir, 'LaunchAgents'), plists, uid: 501, exec });
    const path = join(dir, 'LaunchAgents', 'com.im-jarvis.run.plist');
    expect(readFileSync(path, 'utf8')).toBe('<plist/>');
    expect(calls).toEqual([
      ['/bin/launchctl', 'bootout', 'gui/501/com.im-jarvis.run'],
      ['/bin/launchctl', 'bootstrap', 'gui/501', path],
    ]);
    await uninstallService({ agentsDir: join(dir, 'LaunchAgents'), labels: ['com.im-jarvis.run'], uid: 501, exec });
    expect(existsSync(path)).toBe(false);
  });

  it('fails clearly when launchctl cannot load a plist', async () => {
    const exec = async () => ({ ok: false });
    await expect(installService({ agentsDir: join(dir, 'LaunchAgents'), plists: [{ label: 'com.im-jarvis.run', xml: '<plist/>' }], uid: 501, exec }))
      .rejects.toThrow(/launchctl bootstrap com.im-jarvis.run/);
  });
});

describe('restartService', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'jarvis-service-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('kickstarts the launchd service when it is installed', async () => {
    const calls: string[][] = [];
    const exec = async (file: string, args: readonly string[]) => { calls.push([file, ...args]); return { ok: true }; };
    mkdirSync(join(dir, 'LaunchAgents'));
    writeFileSync(join(dir, 'LaunchAgents', 'com.im-jarvis.run.plist'), '<plist/>');
    await restartService({ agentsDir: join(dir, 'LaunchAgents'), uid: 501, exec });
    expect(calls).toEqual([['/bin/launchctl', 'kickstart', '-k', 'gui/501/com.im-jarvis.run']]);
  });

  it('says so when Jarvis is not run by launchd, or the restart fails', async () => {
    const exec = async () => ({ ok: false });
    await expect(restartService({ agentsDir: join(dir, 'LaunchAgents'), uid: 501, exec })).rejects.toThrow(/launchd/u);
    mkdirSync(join(dir, 'LaunchAgents'));
    writeFileSync(join(dir, 'LaunchAgents', 'com.im-jarvis.run.plist'), '<plist/>');
    await expect(restartService({ agentsDir: join(dir, 'LaunchAgents'), uid: 501, exec })).rejects.toThrow(/重启失败/u);
  });
});

describe('fillFromKeychain', () => {
  it('fills only missing variables, from the im-jarvis Keychain items, and reports names only', async () => {
    const env: NodeJS.ProcessEnv = { OTHER_KEY: 'from-env' };
    const asked: string[] = [];
    const filled = await fillFromKeychain(['DEEPSEEK_API_KEY', 'OTHER_KEY', 'MISSING_KEY'], env, async (name) => {
      asked.push(name);
      return name === 'DEEPSEEK_API_KEY' ? 'synthetic-value' : null;
    });
    expect(filled).toEqual(['DEEPSEEK_API_KEY']);
    expect(asked).toEqual(['DEEPSEEK_API_KEY', 'MISSING_KEY']);
    expect(env.DEEPSEEK_API_KEY).toBe('synthetic-value');
    expect(env.OTHER_KEY).toBe('from-env');
  });
});

describe('writeKeychain', () => {
  it('writes hex-encoded secret via interactive stdin so the secret never appears on argv', async () => {
    const calls: { file: string; args: readonly string[]; stdin: string }[] = [];
    await writeKeychain('MCP_DEMO_TOKEN', 'synthetic-secret-value', async (file, args, stdin) => {
      calls.push({ file, args, stdin });
      return { ok: true };
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe('/usr/bin/security');
    expect(calls[0]?.args).toEqual(['-i']);
    const hex = Buffer.from('synthetic-secret-value', 'utf8').toString('hex');
    expect(calls[0]?.stdin).toBe(`add-generic-password -U -s im-jarvis -a MCP_DEMO_TOKEN -X ${hex}\n`);
  });

  it('rejects invalid variable names, empty values, and never leaks the secret on failure', async () => {
    const secret = 'synthetic-top-secret-xyz';
    await expect(writeKeychain('bad-name', secret, async () => ({ ok: true }))).rejects.toThrow(/环境变量名/u);
    await expect(writeKeychain('MCP_DEMO_TOKEN', '', async () => ({ ok: true }))).rejects.toThrow(/不能为空/u);
    await expect(writeKeychain('MCP_DEMO_TOKEN', secret, async () => ({ ok: false }))).rejects.toThrow(/钥匙串写入失败/u);
    try {
      await writeKeychain('MCP_DEMO_TOKEN', secret, async () => ({ ok: false }));
    } catch (error) {
      expect(String(error)).not.toContain(secret);
    }
  });
});
