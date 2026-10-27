import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { bindSeatbeltProfile } from '../../sandbox/src/providers/seatbelt/freshness.js';
import { SELF_TEST_CHECK_IDS } from '../../sandbox/src/selftest/index.js';
import { createNodeActions, resolveNodePaths } from './node-actions.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'im-steward-app-'));
  temporaryDirectories.push(directory);
  return directory;
}

describe('Node app actions', () => {
  it('resolves production paths from injected environment only', () => {
    const home = temporaryDirectory();
    expect(resolveNodePaths({ HOME: home }, '/synthetic/cwd')).toEqual({
      configFile: join(home, '.config', 'im-steward', 'config.yaml'),
      stateDirectory: join(home, '.local', 'state', 'im-steward'),
      databaseFile: join(home, '.local', 'state', 'im-steward', 'state.sqlite'),
      migrationsDirectory: join('/synthetic/cwd', 'db', 'migrations'),
    });
  });

  it('runs migrate, doctor and a synthetic once cycle in temporary paths', async () => {
    const root = temporaryDirectory();
    const configFile = join(root, 'config.yaml');
    const stateDirectory = join(root, 'state');
    const migrationsDirectory = fileURLToPath(
      new URL('../../../db/migrations/', import.meta.url),
    );
    writeFileSync(configFile, 'version: 4\nactive_profile: mac-local\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
    const cycles: string[] = [];
    const controller = new AbortController();
    controller.abort();
    const actions = createNodeActions({
      env: {
        HOME: root,
        IM_STEWARD_CONFIG_FILE: configFile,
        IM_STEWARD_STATE_DIR: stateDirectory,
        IM_STEWARD_MIGRATIONS_DIR: migrationsDirectory,
      },
      hostname: 'synthetic-host',
      instanceId: 'synthetic-instance',
      now: () => 1_000,
      platform: 'darwin',
      signal: controller.signal,
      worker: {
        components: [],
        async selftest(context) {
          cycles.push(`selftest:${context.profile}`);
          return { passed: true, selftestId: 7 };
        },
        async runOnce(context) {
          cycles.push(context.profile);
        },
      },
    });

    expect(await actions.migrate()).toEqual({ appliedMigrations: 3 });
    expect(await actions.selftest()).toEqual({ passed: true, selftestId: 7 });
    expect(await actions.doctor()).toMatchObject({
      configValid: true,
      databaseReady: true,
      auditChainValid: true,
      mode: 'shadow',
      profile: 'mac-local',
      readAllowCount: 0,
    });
    expect(await actions.runOnce()).toEqual({
      active: true,
      cycleCompleted: true,
    });
    expect(cycles).toEqual(['selftest:mac-local', 'mac-local']);
    expect(await actions.run()).toEqual({ stopped: true, active: true });
  });

  it('does not start continuous worker components for a once-only run', async () => {
    const root = temporaryDirectory();
    const configFile = join(root, 'config.yaml');
    writeFileSync(configFile, 'version: 4\nactive_profile: mac-local\n', 'utf8');
    let componentStarts = 0;
    let cycles = 0;
    const actions = createNodeActions({
      env: {
        HOME: root,
        IM_STEWARD_CONFIG_FILE: configFile,
        IM_STEWARD_STATE_DIR: join(root, 'state'),
        IM_STEWARD_MIGRATIONS_DIR: fileURLToPath(
          new URL('../../../db/migrations/', import.meta.url),
        ),
      },
      hostname: 'synthetic-host',
      instanceId: 'synthetic-instance',
      now: () => 1_000,
      platform: 'darwin',
      signal: new AbortController().signal,
      worker: {
        components: [{
          name: 'continuous-loop',
          async start() { componentStarts += 1; },
          async stop() {},
        }],
        async runOnce() { cycles += 1; },
      },
    });

    await expect(actions.runOnce()).resolves.toEqual({
      active: true,
      cycleCompleted: true,
    });
    expect(componentStarts).toBe(0);
    expect(cycles).toBe(1);
  });

  it('reports an absent database without creating it during doctor', async () => {
    const root = temporaryDirectory();
    const configFile = join(root, 'config.yaml');
    const stateDirectory = join(root, 'state');
    writeFileSync(configFile, 'version: 4\nactive_profile: mac-local\n', 'utf8');
    const actions = createNodeActions({
      env: {
        HOME: root,
        IM_STEWARD_CONFIG_FILE: configFile,
        IM_STEWARD_STATE_DIR: stateDirectory,
        IM_STEWARD_MIGRATIONS_DIR: fileURLToPath(
          new URL('../../../db/migrations/', import.meta.url),
        ),
      },
      hostname: 'synthetic-host',
      instanceId: 'synthetic-instance',
      now: () => 1_000,
      platform: 'darwin',
      signal: new AbortController().signal,
    });

    expect(await actions.doctor()).toMatchObject({
      configValid: true,
      databaseReady: false,
      auditChainValid: false,
    });
  });

  it('refuses to run when the configured file does not exist', async () => {
    const root = temporaryDirectory();
    const actions = createNodeActions({
      env: {
        HOME: root,
        IM_STEWARD_CONFIG_FILE: join(root, 'missing-config.yaml'),
        IM_STEWARD_STATE_DIR: join(root, 'state'),
        IM_STEWARD_MIGRATIONS_DIR: fileURLToPath(
          new URL('../../../db/migrations/', import.meta.url),
        ),
      },
      hostname: 'synthetic-host',
      instanceId: 'synthetic-instance',
      now: () => 1_000,
      platform: 'darwin',
      signal: new AbortController().signal,
    });

    await expect(actions.runOnce()).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a production configuration stored inside the repository root', async () => {
    const root = temporaryDirectory();
    const configFile = join(root, 'config.yaml');
    writeFileSync(configFile, 'version: 4\nactive_profile: mac-local\n', 'utf8');
    const actions = createNodeActions({
      cwd: root,
      env: {
        HOME: join(root, 'home'),
        IM_STEWARD_CONFIG_FILE: configFile,
        IM_STEWARD_STATE_DIR: join(root, 'state'),
        IM_STEWARD_MIGRATIONS_DIR: fileURLToPath(
          new URL('../../../db/migrations/', import.meta.url),
        ),
      },
      hostname: 'synthetic-host',
      instanceId: 'synthetic-instance',
      now: () => 1_000,
      platform: 'darwin',
      signal: new AbortController().signal,
    });

    await expect(actions.runOnce()).rejects.toThrow(
      'configuration file must be outside the repository',
    );
  });

  it('stops a running instance when the injected signal aborts', async () => {
    const root = temporaryDirectory();
    const configFile = join(root, 'config.yaml');
    const stateDirectory = join(root, 'state');
    writeFileSync(configFile, 'version: 4\nactive_profile: mac-local\n', 'utf8');
    const controller = new AbortController();
    const actions = createNodeActions({
      env: {
        HOME: root,
        IM_STEWARD_CONFIG_FILE: configFile,
        IM_STEWARD_STATE_DIR: stateDirectory,
        IM_STEWARD_MIGRATIONS_DIR: fileURLToPath(
          new URL('../../../db/migrations/', import.meta.url),
        ),
      },
      heartbeatIntervalMs: 5,
      hostname: 'synthetic-host',
      instanceId: 'synthetic-instance',
      now: () => 1_000,
      platform: 'darwin',
      signal: controller.signal,
    });

    setTimeout(() => controller.abort(), 10);
    await expect(actions.run()).resolves.toEqual({ stopped: true, active: true });
  });

  it('checks every C09 operational dependency without exposing command output', async () => {
    const root = temporaryDirectory();
    const configFile = join(root, 'config.yaml');
    const stateDirectory = join(root, 'state');
    const codexHome = join(root, 'dedicated-codex');
    const codexBinary = join(root, 'bin', 'codex');
    const outsideCanary = join(root, 'outside-canary');
    const migrationsDirectory = fileURLToPath(
      new URL('../../../db/migrations/', import.meta.url),
    );
    writeFileSync(
      configFile,
      [
        'version: 4',
        'active_profile: mac-local',
        'agent:',
        '  codex:',
        '    version: synthetic-codex-1',
        '    egress_allow_domains: [api.synthetic.invalid]',
        'runtime:',
        '  owner: { open_id: ou_synthetic_owner, tenant_key: tenant_synthetic, aliases: [], responsibility_keywords: [] }',
        '  lark: { profile: synthetic-owner, initial_lookback_minutes: 30, poll_interval_seconds: 15, max_chats: 50, bot_ids: [], blocked_conversation_ids: [] }',
        `  codex: { binary: ${JSON.stringify(codexBinary)}, auth_file: ${JSON.stringify(join(codexHome, 'auth.json'))}, timeout_seconds: 120 }`,
        `  sandbox: { outside_read_canary: ${JSON.stringify(outsideCanary)}, read_canaries: [] }`,
        '  ingest: { debounce_ms: 1000, max_messages_per_batch: 20, max_open_batches: 100 }',
        'watch: { dms: all, groups: { mode: allowlist, allow: [] } }',
        '',
      ].join('\n'),
      'utf8',
    );
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(join(codexHome, 'auth.json'), '{}', { mode: 0o600 });
    writeFileSync(codexBinary, 'synthetic executable', { mode: 0o700 });
    writeFileSync(outsideCanary, 'synthetic canary', { mode: 0o600 });
    const commandEnvironments: Array<{
      file: string;
      env: Record<string, string | undefined>;
    }> = [];
    const commandRunner = async (
      file: string,
      args: readonly string[],
      commandOptions: { env: Record<string, string | undefined> },
    ) => {
      commandEnvironments.push({ file, env: commandOptions.env });
      if (file === 'sw_vers') return { exitCode: 0, stdout: 'synthetic-macos-1\n' };
      if (file === codexBinary && args[0] === '--version') {
        return { exitCode: 0, stdout: 'codex-cli synthetic-codex-1\n' };
      }
      if (file === codexBinary && args[0] === 'login') {
        return { exitCode: 0, stdout: 'private login detail ignored' };
      }
      if (file === 'lark-cli') {
        return { exitCode: 0, stdout: 'private identity detail ignored' };
      }
      if (file === 'launchctl') return { exitCode: 0, stdout: '' };
      return { exitCode: 1, stdout: '' };
    };
    let currentTime = 2_000;
    const actions = createNodeActions({
      env: {
        HOME: root,
        IM_STEWARD_CONFIG_FILE: configFile,
        IM_STEWARD_STATE_DIR: stateDirectory,
        IM_STEWARD_MIGRATIONS_DIR: migrationsDirectory,
        UNRELATED_ENV: 'synthetic-value',
      },
      hostname: 'synthetic-host',
      instanceId: 'synthetic-instance',
      now: () => currentTime,
      platform: 'darwin',
      signal: new AbortController().signal,
      commandRunner,
      uid: 501,
      selfTestMaxAgeMs: 5_000,
      shadowAcceptanceMinDurationMs: 100,
      worker: { components: [], async runOnce() {} },
    });
    await actions.migrate();
    const database = (await import('../../core/src/store/index.js')).openDatabase(
      join(stateDirectory, 'state.sqlite'),
    );
    const profile = bindSeatbeltProfile({
      macosVersion: 'synthetic-macos-1',
      codexVersion: 'synthetic-codex-1',
    });
    const report = {
      schemaVersion: 1,
      provider: 'seatbelt',
      profile,
      timestamp: 1_000,
      checks: SELF_TEST_CHECK_IDS.map((id) => ({
        id,
        status: 'pass',
        reason: 'synthetic_pass',
      })),
      passed: true,
    };
    database.prepare(
      `INSERT INTO selftests (ts, provider, profile, results_json, passed)
       VALUES (?, 'seatbelt', ?, ?, 1)`,
    ).run(1_000, profile, JSON.stringify(report));
    database.close();

    await expect(actions.doctor()).resolves.toMatchObject({
      ready: true,
      operational: {
        larkIdentityValid: true,
        codexLoginValid: true,
        codexVersionBound: true,
        seatbeltSelfTestFresh: true,
        egressAllowlistValid: true,
        singleInstanceLeaseValid: true,
        runtimeWorkerConfigured: true,
      },
      alerts: [],
    });
    await expect(actions.health()).resolves.toMatchObject({
      healthy: true,
      alerts: [],
    });
    expect(readFileSync(join(stateDirectory, 'health.json'), 'utf8')).toContain(
      '"healthy":true',
    );
    await expect(actions.cleanup()).resolves.toEqual({
      deletedMessages: 0,
      rotatedLogs: 0,
      deletedLogs: 0,
    });
    await expect(actions.launchAgentStatus()).resolves.toEqual({
      installed: false,
      loaded: false,
    });
    const generated = await actions.launchAgentGenerate();
    expect(generated).toMatchObject({ generated: true });
    expect(generated.plistSha256).toMatch(/^[a-f0-9]{64}$/u);
    await expect(actions.shadowAcceptanceStart()).resolves.toEqual({
      started: true,
      startedAt: 2_000,
    });
    currentTime = 2_100;
    await expect(actions.shadowAcceptanceFinish()).resolves.toMatchObject({
      passed: true,
      durationMs: 100,
      operationalReady: true,
    });
    await expect(actions.killSwitch()).resolves.toEqual({
      cancelledTasks: 0,
      revokedGrants: 0,
    });
    await expect(actions.launchAgentUninstall()).resolves.toEqual({
      installed: false,
      loaded: false,
    });
    for (const command of commandEnvironments.filter(
      (entry) => entry.file === codexBinary || entry.file === 'lark-cli',
    )) {
      expect(command.env.UNRELATED_ENV).toBeUndefined();
      expect(command.env.IM_STEWARD_LARK_PROFILE).toBeUndefined();
    }
  });
});
