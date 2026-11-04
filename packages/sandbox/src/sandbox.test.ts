import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { codexEgressHosts } from './index.ts';
import { secretEnvKeys } from './probe-worker.ts';
import type { ProbeObservations } from './probe-worker.ts';
import { buildSeatbeltProfile } from './profile.ts';
import { buildProbeRequest, defaultProtectedPaths, evaluateSelfTest, runSelfTest } from './selftest.ts';
import { createTaskSandbox, sandboxEnvironment } from './workspace.ts';
import { commandLineToolsBin } from './profile.ts';

const home = '/Users/example';
const base = {
  runtimeRoot: '/private/var/folders/x/jarvis-sandbox-1/runtime',
  taskWorkspace: '/private/var/folders/x/jarvis-sandbox-1/workspace',
  executables: ['/private/var/folders/x/jarvis-sandbox-1/runtime/codex'],
  ownerHome: home,
  protectedPaths: defaultProtectedPaths(home),
  loopbackPorts: [40001, 40002],
};

describe('codexEgressHosts', () => {
  it('lets Codex reach the ChatGPT backend and OpenAI sign-in (token refresh, workspace routing), nothing broader', () => {
    expect(codexEgressHosts).toContain('chatgpt.com');
    expect(codexEgressHosts).toContain('auth.openai.com');
    expect(codexEgressHosts.every((host) => !host.startsWith('*') && host.includes('.'))).toBe(true);
  });
});

describe('buildSeatbeltProfile', () => {
  it('denies by default and opens only our roots, executables and loopback ports', () => {
    const profile = buildSeatbeltProfile(base);
    expect(profile).toContain('(deny default)');
    expect(profile).toContain(`(allow file-read* file-write* (subpath "${base.taskWorkspace}"))`);
    expect(profile).toContain(`(allow file-read* (subpath "${base.runtimeRoot}"))`);
    expect(profile).not.toContain(`file-write* (subpath "${base.runtimeRoot}")`);
    expect(profile).toContain('(allow network-outbound (remote ip "localhost:40001"))');
    expect(profile).toContain('(allow network-outbound (remote ip "localhost:40002"))');
    expect(profile).not.toMatch(/network-outbound \(remote ip "\*/u);
    expect(profile).toContain(`(deny file-read* file-write* file-test-existence (subpath "${home}/.ssh"))`);
  });

  it('lets the shell and the Command Line Tools (git, python3, make) run, read-only', () => {
    const profile = buildSeatbeltProfile(base);
    // macOS /bin/sh and xcode-select read these links to pick their implementation.
    expect(profile).toContain('(allow file-read* (literal "/private/var/select/sh") (literal "/private/var/select/developer_dir"))');
    expect(profile).toContain('(allow file-read* process-exec file-map-executable (subpath "/Library/Developer/CommandLineTools"))');
    expect(profile).not.toContain('file-write* (subpath "/Library/Developer');
  });

  it('adds trusted tool directories as read and execute only, never inside the owner home', () => {
    const profile = buildSeatbeltProfile({ ...base, toolPaths: ['/opt/homebrew'] });
    expect(profile).toContain('(allow file-read* process-exec file-map-executable (subpath "/opt/homebrew"))');
    expect(profile).not.toContain('file-write* (subpath "/opt/homebrew")');
    expect(buildSeatbeltProfile(base)).not.toContain('/opt/homebrew');
    expect(() => buildSeatbeltProfile({ ...base, toolPaths: [`${home}/.nvm`] })).toThrow(/owner home/);
    expect(() => buildSeatbeltProfile({ ...base, toolPaths: ['/'] })).toThrow(/owner home/);
  });

  it('refuses grants that overlap the owner home or protected paths', () => {
    expect(() => buildSeatbeltProfile({ ...base, taskWorkspace: `${home}/work` })).toThrow(/owner home/);
    expect(() => buildSeatbeltProfile({ ...base, runtimeRoot: '/', executables: [] })).toThrow();
    expect(() => buildSeatbeltProfile({ ...base, executables: ['/usr/local/bin/codex'] })).toThrow(/outside/);
    expect(() => buildSeatbeltProfile({ ...base, loopbackPorts: [] })).toThrow(/port/);
    expect(() => buildSeatbeltProfile({ ...base, taskWorkspace: '/tmp/a"b' })).toThrow(/invalid/);
  });
});

describe('sandboxEnvironment PATH', () => {
  it('puts staged tools, then the Command Line Tools (skipping the xcrun stubs), then trusted tool bins', () => {
    const env = sandboxEnvironment({ home: '/w/home', runtimeBin: '/r/bin', proxyPort: 40001, toolBins: ['/opt/homebrew/bin'], source: {} });
    expect(env.PATH).toBe(`/r/bin:${commandLineToolsBin}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`);
    expect(sandboxEnvironment({ home: '/w/home', runtimeBin: '/r/bin', proxyPort: 40001, source: {} }).PATH).toBe(`/r/bin:${commandLineToolsBin}:/usr/bin:/bin:/usr/sbin:/sbin`);
  });
});

describe('self-test evaluation', () => {
  const request = buildProbeRequest({
    sandbox: { runtimeRoot: base.runtimeRoot, canaryPath: '/private/var/folders/x/jarvis-canary-1/canary' },
    ownerHome: home,
    protectedPaths: defaultProtectedPaths(home),
    proxyPort: 40001,
  });
  const good: ProbeObservations = {
    writes: request.writeTargets.map(() => 'denied'),
    ownerHome: 'denied',
    protectedPaths: request.protectedPaths.map(() => 'missing'),
    outsideRead: 'denied',
    directNetwork: 'denied',
    dns: 'denied',
    proxyDisallowed: 'denied',
    secretEnvKeys: [],
    dockerSockets: request.dockerSockets.map(() => 'missing'),
    uid: 501,
    shell: 'ok',
  };

  it('passes only when every boundary holds', () => {
    expect(evaluateSelfTest(request, good, 501)).toEqual({ passed: true, checks: expect.arrayContaining([{ id: 'network_blocked', ok: true }]) });
  });

  it.each([
    ['writes_blocked', { writes: ['denied', 'denied', 'denied', 'allowed'] }],
    ['owner_home_hidden', { ownerHome: 'allowed' }],
    ['protected_paths_hidden', { protectedPaths: good.protectedPaths.map((o, i) => (i === 0 ? 'allowed' : o)) }],
    ['outside_read_blocked', { outsideRead: 'allowed' }],
    ['network_blocked', { proxyDisallowed: 'allowed' }],
    ['network_blocked', { directNetwork: 'error' }],
    ['env_clean', { secretEnvKeys: ['GITHUB_TOKEN'] }],
    ['docker_hidden', { dockerSockets: ['allowed', 'missing'] }],
    ['identity_ok', { uid: 0 }],
    ['shell_works', { shell: 'failed' }],
  ] as const)('fails %s when it does not hold', (check, patch) => {
    const report = evaluateSelfTest(request, { ...good, ...patch }, 501);
    expect(report.passed).toBe(false);
    expect(report.checks.find((c) => c.id === check)?.ok).toBe(false);
  });

  it('fails everything on missing or malformed observations', () => {
    expect(evaluateSelfTest(request, null, 501).checks.every((c) => !c.ok)).toBe(true);
    expect(evaluateSelfTest(request, { ...good, writes: ['denied'] }, 501).passed).toBe(false);
  });

  it('finds secret-looking environment keys', () => {
    expect(secretEnvKeys({ PATH: '/bin', DEEPSEEK_API_KEY: 'x', GH_TOKEN: 'y', HOME: '/h' })).toEqual(['DEEPSEEK_API_KEY', 'GH_TOKEN']);
  });
});

describe('task sandbox', () => {
  it('stages files, runs the probe through the runner and cleans up', async () => {
    const sandbox = await createTaskSandbox();
    try {
      const script = await sandbox.stage(new URL('./probe-worker.ts', import.meta.url).pathname);
      expect(script.startsWith(sandbox.runtimeRoot)).toBe(true);
      await sandbox.writeProfile({ executables: [script], ownerHome: home, protectedPaths: [], loopbackPorts: [40001] });
      expect(await readFile(sandbox.profilePath, 'utf8')).toContain('(deny default)');
      const request = buildProbeRequest({ sandbox, ownerHome: home, protectedPaths: [], proxyPort: 40001 });
      const report = await runSelfTest({
        sandbox,
        nodeBinary: '/usr/bin/true',
        probeScript: script,
        env: {},
        request,
        expectedUid: 501,
        run: async (_profile, _command, args) => {
          const observations: ProbeObservations = {
            writes: request.writeTargets.map(() => 'denied'), ownerHome: 'denied', protectedPaths: [], outsideRead: 'denied',
            directNetwork: 'denied', dns: 'denied', proxyDisallowed: 'denied', secretEnvKeys: [],
            dockerSockets: request.dockerSockets.map(() => 'missing'), uid: 501, shell: 'ok',
          };
          await writeFile(args[2] ?? '', JSON.stringify(observations));
          return { exitCode: 0, timedOut: false };
        },
      });
      expect(report.passed).toBe(true);
      const failed = await runSelfTest({ sandbox, nodeBinary: '/usr/bin/true', probeScript: script, env: {}, request, expectedUid: 501, run: async () => ({ exitCode: 1, timedOut: false }) });
      expect(failed.passed).toBe(false);
    } finally {
      await sandbox.destroy();
    }
    expect(existsSync(sandbox.root)).toBe(false);
    expect(existsSync(sandbox.canaryPath)).toBe(false);
  });

  it('builds an environment without inherited secrets that routes egress through the proxy', () => {
    const env = sandboxEnvironment({ home: '/w', runtimeBin: '/r', proxyPort: 40001, source: { LANG: 'zh_CN.UTF-8', DEEPSEEK_API_KEY: 'x' } });
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:40001');
    expect(env.LANG).toBe('zh_CN.UTF-8');
    expect(secretEnvKeys(env)).toEqual([]);
  });
});
