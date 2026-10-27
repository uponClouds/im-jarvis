import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';

import { verifyChain } from '../../core/src/audit/index.js';
import {
  loadConfig,
  type LoadOptions,
  type Profile,
} from '../../core/src/config/index.js';
import {
  openDatabase,
  openReadOnlyDatabase,
  runMigrations,
  type SqliteDatabase,
} from '../../core/src/store/index.js';
import type {
  AppActions,
  DoctorResult,
  MigrationResult,
  RunActionResult,
  RunOnceActionResult,
} from './cli.js';
import {
  runOnce as runOnceRuntime,
  startRuntime,
  type RuntimeComponent,
  type RuntimeContext,
  type RuntimeInput,
} from './runtime.js';

export interface NodePaths {
  configFile: string;
  stateDirectory: string;
  databaseFile: string;
  migrationsDirectory: string;
}

export interface RuntimeWorker {
  components: readonly RuntimeComponent[];
  runOnce(context: RuntimeContext): Promise<void>;
}

export interface NodeActionOptions {
  env: Record<string, string | undefined>;
  hostname: string;
  instanceId: string;
  now: () => number;
  platform: NodeJS.Platform;
  signal: AbortSignal;
  cwd?: string;
  heartbeatIntervalMs?: number;
  leaseTtlMs?: number;
  worker?: RuntimeWorker;
}

interface LoadedNodeConfig {
  configText: string;
  options: LoadOptions;
  profile: Profile;
  mode: 'shadow' | 'ask' | 'auto';
  readAllowCount: number;
  warningCount: number;
}

interface MigrationNameRow {
  name: string;
}

const emptyWorker: RuntimeWorker = {
  components: [],
  async runOnce() {},
};

function requiredAbsolutePath(path: string | undefined, label: string): string {
  if (path === undefined || path.length === 0 || !isAbsolute(path)) {
    throw new Error(`${label} must be an absolute path`);
  }
  return path;
}

export function resolveNodePaths(
  env: Record<string, string | undefined>,
  cwd: string,
): NodePaths {
  const home = requiredAbsolutePath(env.HOME, 'HOME');
  const stateDirectory = env.IM_STEWARD_STATE_DIR ??
    join(home, '.local', 'state', 'im-steward');
  const configFile = env.IM_STEWARD_CONFIG_FILE ??
    join(home, '.config', 'im-steward', 'config.yaml');
  const migrationsDirectory = env.IM_STEWARD_MIGRATIONS_DIR ??
    join(cwd, 'db', 'migrations');
  return {
    configFile: requiredAbsolutePath(configFile, 'IM_STEWARD_CONFIG_FILE'),
    stateDirectory: requiredAbsolutePath(
      stateDirectory,
      'IM_STEWARD_STATE_DIR',
    ),
    databaseFile: join(stateDirectory, 'state.sqlite'),
    migrationsDirectory: requiredAbsolutePath(
      migrationsDirectory,
      'IM_STEWARD_MIGRATIONS_DIR',
    ),
  };
}

function injectedRealpath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return null;
    }
    throw error;
  }
}

function loadNodeConfig(
  paths: NodePaths,
  options: NodeActionOptions,
): LoadedNodeConfig {
  const configText = readFileSync(paths.configFile, 'utf8');
  const loadOptions: LoadOptions = {
    env: {
      ...options.env,
      IM_STEWARD_PLATFORM: options.platform,
    },
    hostname: options.hostname,
    realpath: injectedRealpath,
  };
  const loaded = loadConfig(configText, loadOptions);
  return {
    configText,
    options: loadOptions,
    profile: loaded.profile,
    mode: loaded.config.mode.global,
    readAllowCount:
      loaded.config.host.profiles[loaded.profile]?.read_allow.length ?? 0,
    warningCount: loaded.warnings.length,
  };
}

function prepareStateDirectory(paths: NodePaths): void {
  mkdirSync(paths.stateDirectory, { mode: 0o700, recursive: true });
  chmodSync(paths.stateDirectory, 0o700);
}

function openStateDatabase(paths: NodePaths): SqliteDatabase {
  prepareStateDirectory(paths);
  const database = openDatabase(paths.databaseFile);
  chmodSync(paths.databaseFile, 0o600);
  return database;
}

function migrationsReady(
  database: SqliteDatabase,
  directory: string,
): boolean {
  const expected = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();
  let rows: MigrationNameRow[];
  try {
    rows = database
      .prepare<[], MigrationNameRow>(
        'SELECT name FROM schema_migrations ORDER BY name',
      )
      .all();
  } catch {
    return false;
  }
  return JSON.stringify(rows.map((row) => row.name)) === JSON.stringify(expected);
}

function runtimeInput(
  paths: NodePaths,
  options: NodeActionOptions,
  loaded: LoadedNodeConfig,
  database: SqliteDatabase,
  worker: RuntimeWorker,
): RuntimeInput {
  return {
    configText: loaded.configText,
    configOptions: loaded.options,
    database,
    migrationsDirectory: paths.migrationsDirectory,
    identity: {
      holder: options.instanceId,
      host: options.hostname,
      profile: loaded.profile,
    },
    leaseTtlMs: options.leaseTtlMs ?? 30_000,
    now: options.now,
    components: worker.components,
  };
}

async function waitForStop(
  signal: AbortSignal,
  heartbeatIntervalMs: number,
  heartbeat: () => boolean,
): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolveStop, rejectStop) => {
    const interval = setInterval(() => {
      if (!heartbeat()) {
        clearInterval(interval);
        signal.removeEventListener('abort', onAbort);
        rejectStop(new Error('runtime lease lost'));
      }
    }, heartbeatIntervalMs);
    const onAbort = (): void => {
      clearInterval(interval);
      resolveStop();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createNodeActions(options: NodeActionOptions): AppActions {
  const paths = resolveNodePaths(options.env, options.cwd ?? process.cwd());
  const worker = options.worker ?? emptyWorker;
  return {
    async doctor(): Promise<DoctorResult> {
      const loaded = loadNodeConfig(paths, options);
      if (!existsSync(paths.databaseFile)) {
        return {
          configValid: true,
          databaseReady: false,
          auditChainValid: false,
          mode: loaded.mode,
          profile: loaded.profile,
          readAllowCount: loaded.readAllowCount,
          warningCount: loaded.warningCount,
        };
      }
      const database = openReadOnlyDatabase(paths.databaseFile);
      try {
        const databaseReady = migrationsReady(
          database,
          paths.migrationsDirectory,
        );
        return {
          configValid: true,
          databaseReady,
          auditChainValid: databaseReady && verifyChain(database).ok,
          mode: loaded.mode,
          profile: loaded.profile,
          readAllowCount: loaded.readAllowCount,
          warningCount: loaded.warningCount,
        };
      } finally {
        database.close();
      }
    },

    async migrate(): Promise<MigrationResult> {
      const database = openStateDatabase(paths);
      try {
        const applied = runMigrations(database, paths.migrationsDirectory);
        return { appliedMigrations: applied.length };
      } finally {
        database.close();
      }
    },

    async runOnce(): Promise<RunOnceActionResult> {
      const loaded = loadNodeConfig(paths, options);
      const database = openStateDatabase(paths);
      return await runOnceRuntime(
        runtimeInput(paths, options, loaded, database, worker),
        worker.runOnce,
      );
    },

    async run(): Promise<RunActionResult> {
      const loaded = loadNodeConfig(paths, options);
      const database = openStateDatabase(paths);
      const runtime = await startRuntime(
        runtimeInput(paths, options, loaded, database, worker),
      );
      try {
        if (runtime.active) {
          await waitForStop(
            options.signal,
            options.heartbeatIntervalMs ?? 10_000,
            runtime.heartbeat,
          );
        }
        return { stopped: true, active: runtime.active };
      } finally {
        await runtime.stop();
      }
    },
  };
}
