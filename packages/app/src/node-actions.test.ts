import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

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
        async runOnce(context) {
          cycles.push(context.profile);
        },
      },
    });

    expect(await actions.migrate()).toEqual({ appliedMigrations: 2 });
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
    expect(cycles).toEqual(['mac-local']);
    expect(await actions.run()).toEqual({ stopped: true, active: true });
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
});
