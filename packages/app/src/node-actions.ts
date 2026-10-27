import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { appendAudit, verifyChain } from '../../core/src/audit/index.js';
import {
  loadConfig,
  type LoadOptions,
  type ProductionRuntimeConfig,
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
  SelftestActionResult,
} from './cli.js';
import {
  LaunchAgentManager,
  applyKillSwitch,
  buildLaunchAgentPlist,
  cleanupExpiredState,
  collectHealthSnapshot,
  rotateStructuredLogs,
  finishShadowAcceptance,
  startShadowAcceptance,
  writeHealthSnapshot,
  type OperationalCheckSummary,
} from './operations.js';
import {
  bindSeatbeltProfile,
  evaluateSeatbeltSelfTestFreshness,
} from '../../sandbox/src/providers/seatbelt/freshness.js';
import type { SandboxSelfTestReport } from '../../sandbox/src/selftest/index.js';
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
  selftest?(
    context: RuntimeContext,
  ): Promise<{ passed: boolean; selftestId: number }>;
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
  uid?: number;
  selfTestMaxAgeMs?: number;
  commandRunner?: SystemCommandRunner;
  shadowAcceptanceMinDurationMs?: number;
}

export interface SystemCommandResult {
  exitCode: number;
  stdout: string;
}

export type SystemCommandRunner = (
  file: string,
  args: readonly string[],
  options: {
    env: Record<string, string | undefined>;
    signal: AbortSignal;
  },
) => Promise<SystemCommandResult>;

interface LoadedNodeConfig {
  configText: string;
  options: LoadOptions;
  profile: Profile;
  mode: 'shadow' | 'ask' | 'auto';
  replyEnabled: boolean;
  replyIdentity: 'owner' | 'bot' | 'auto_by_scope';
  readAllowCount: number;
  warningCount: number;
  codexVersion: string | null;
  egressDomains: readonly string[];
  retentionDays: number;
  runtime: ProductionRuntimeConfig | null;
  watchConfigured: boolean;
}

interface MigrationNameRow {
  name: string;
}

const emptyWorker: RuntimeWorker = {
  components: [],
  async runOnce() {},
};
const launchAgentLabel = 'com.im-steward.agent';
const exactHostnamePattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

function defaultSystemCommandRunner(
  file: string,
  args: readonly string[],
  options: { env: Record<string, string | undefined>; signal: AbortSignal },
): Promise<SystemCommandResult> {
  return new Promise((resolveResult) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        env: options.env,
        maxBuffer: 64 * 1024,
        signal: options.signal,
        timeout: 10_000,
      },
      (error, stdout) => {
        const exitCode = error === null
          ? 0
          : typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
            ? (error as NodeJS.ErrnoException & { code: number }).code
            : 1;
        resolveResult({ exitCode, stdout: typeof stdout === 'string' ? stdout : '' });
      },
    );
  });
}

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
  const repositoryRoot = injectedRealpath(resolve(options.cwd ?? process.cwd())) ??
    resolve(options.cwd ?? process.cwd());
  const configFile = injectedRealpath(resolve(paths.configFile)) ??
    resolve(paths.configFile);
  if (
    configFile === repositoryRoot ||
    configFile.startsWith(`${repositoryRoot}${sep}`)
  ) {
    throw new Error('configuration file must be outside the repository');
  }
  const configText = readFileSync(paths.configFile, 'utf8');
  const loadOptions: LoadOptions = {
    env: {
      ...options.env,
      IM_STEWARD_PLATFORM: options.platform,
    },
    hostname: options.hostname,
    realpath: injectedRealpath,
    repositoryRoot,
  };
  const loaded = loadConfig(configText, loadOptions);
  const retention = loaded.config.retention;
  return {
    configText,
    options: loadOptions,
    profile: loaded.profile,
    mode: loaded.config.mode.global,
    replyEnabled: loaded.config.reply.enabled,
    replyIdentity: loaded.config.reply.identity ?? 'owner',
    readAllowCount:
      loaded.config.host.profiles[loaded.profile]?.read_allow.length ?? 0,
    warningCount: loaded.warnings.length,
    codexVersion: loaded.config.agent?.codex?.version ?? null,
    egressDomains: Object.freeze([
      ...(loaded.config.agent?.codex?.egress_allow_domains ?? []),
    ]),
    runtime: loaded.config.runtime ?? null,
    watchConfigured:
      loaded.config.watch.dms === 'all' ||
      loaded.config.watch.groups.mode === 'all' ||
      (loaded.config.watch.groups.mode === 'allowlist' &&
        loaded.config.watch.groups.allow.length > 0),
    retentionDays:
      typeof retention === 'object' &&
      retention !== null &&
      'days' in retention &&
      typeof retention.days === 'number'
        ? retention.days
        : 7,
  };
}

function egressAllowlistValid(domains: readonly string[]): boolean {
  return (
    domains.length > 0 &&
    new Set(domains).size === domains.length &&
    domains.every(
      (domain) => domain === domain.toLowerCase() && exactHostnamePattern.test(domain),
    )
  );
}

function parseCodexVersion(stdout: string): string | null {
  return stdout.trim().match(/^codex-cli ([0-9A-Za-z.-]+)$/u)?.[1] ?? null;
}

function parseSelfTestReport(value: string): SandboxSelfTestReport | null {
  try {
    const parsed = JSON.parse(value) as Partial<SandboxSelfTestReport>;
    return parsed !== null &&
      typeof parsed === 'object' &&
      parsed.schemaVersion === 1 &&
      typeof parsed.provider === 'string' &&
      typeof parsed.profile === 'string' &&
      typeof parsed.timestamp === 'number' &&
      Array.isArray(parsed.checks) &&
      typeof parsed.passed === 'boolean'
      ? parsed as SandboxSelfTestReport
      : null;
  } catch {
    return null;
  }
}

function dedicatedCodexHome(
  authFile: string | undefined,
  env: Record<string, string | undefined>,
  forbiddenRoot: string,
): string | null {
  const home = env.HOME;
  const codexHome = authFile === undefined ? undefined : dirname(authFile);
  const normalizedCodexHome = resolve(codexHome ?? '.');
  const dailyCodexHome = resolve(home ?? '.', '.codex');
  const resolvedCodexHome = injectedRealpath(normalizedCodexHome) ?? normalizedCodexHome;
  const resolvedDailyCodexHome = injectedRealpath(dailyCodexHome) ?? dailyCodexHome;
  const resolvedForbiddenRoot =
    injectedRealpath(resolve(forbiddenRoot)) ?? resolve(forbiddenRoot);
  if (
    home === undefined ||
    codexHome === undefined ||
    !isAbsolute(codexHome) ||
    resolve(codexHome) !== codexHome ||
    resolvedCodexHome === resolvedDailyCodexHome ||
    resolvedCodexHome === resolvedForbiddenRoot ||
    resolvedCodexHome.startsWith(`${resolvedForbiddenRoot}${sep}`)
  ) {
    return null;
  }
  return codexHome;
}

function subprocessEnvironment(
  source: Record<string, string | undefined>,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = {};
  for (const key of [
    'HOME',
    'PATH',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TMPDIR',
    'XDG_CONFIG_HOME',
  ]) {
    if (source[key] !== undefined) environment[key] = source[key];
  }
  return { ...environment, ...extra };
}

function leaseValid(
  database: SqliteDatabase,
  now: number,
  profile: Profile,
): boolean {
  const rows = database.prepare<[], { profile: string; expires_at: number }>(
    'SELECT profile, expires_at FROM instance_lease',
  ).all();
  return rows.length <= 1 && rows.every(
    (row) => row.expires_at <= now || row.profile === profile,
  );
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
  components: readonly RuntimeComponent[] = worker.components,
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
    components,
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
  const workingDirectory = options.cwd ?? process.cwd();
  const paths = resolveNodePaths(options.env, workingDirectory);
  const worker = options.worker ?? emptyWorker;
  const commandRunner = options.commandRunner ?? defaultSystemCommandRunner;

  const safeCommand = async (
    file: string,
    args: readonly string[],
    env: Record<string, string | undefined> = options.env,
  ): Promise<SystemCommandResult> => {
    try {
      return await commandRunner(file, args, { env, signal: options.signal });
    } catch {
      return { exitCode: 1, stdout: '' };
    }
  };

  const inspectOperational = async (
    loaded: LoadedNodeConfig,
    database: SqliteDatabase | null,
  ): Promise<OperationalCheckSummary> => {
    const larkProfile = loaded.runtime?.lark.profile;
    const codexBinary = loaded.runtime?.codex.binary;
    const codexHome = dedicatedCodexHome(
      loaded.runtime?.codex.auth_file,
      options.env,
      workingDirectory,
    );
    const baseCommandEnv = subprocessEnvironment(options.env);
    const codexEnv = subprocessEnvironment(options.env, {
      CODEX_HOME: codexHome ?? undefined,
    });
    const [lark, codexLogin, codexVersionResult, macosVersionResult] =
      await Promise.all([
        larkProfile === undefined || larkProfile.length === 0
          ? Promise.resolve({ exitCode: 1, stdout: '' })
          : safeCommand(
            'lark-cli',
            ['auth', 'status', '--json', '--verify', '--profile', larkProfile],
            baseCommandEnv,
          ),
        codexHome === null
          ? Promise.resolve({ exitCode: 1, stdout: '' })
          : safeCommand(codexBinary ?? '', ['login', 'status'], codexEnv),
        codexHome === null
          ? Promise.resolve({ exitCode: 1, stdout: '' })
          : safeCommand(codexBinary ?? '', ['--version'], codexEnv),
        options.platform === 'darwin' && codexHome !== null
          ? safeCommand('sw_vers', ['-productVersion'], baseCommandEnv)
          : Promise.resolve({ exitCode: 1, stdout: '' }),
      ]);
    const codexVersion = codexVersionResult.exitCode === 0
      ? parseCodexVersion(codexVersionResult.stdout)
      : null;
    const macosVersion = macosVersionResult.exitCode === 0
      ? macosVersionResult.stdout.trim()
      : '';
    let seatbeltSelfTestFresh = false;
    if (
      database !== null &&
      codexVersion !== null &&
      macosVersion.length > 0
    ) {
      const row = database.prepare<[], { results_json: string }>(
        `SELECT results_json FROM selftests
         WHERE provider = 'seatbelt'
         ORDER BY ts DESC, id DESC LIMIT 1`,
      ).get();
      const report = row === undefined
        ? null
        : parseSelfTestReport(row.results_json);
      if (report !== null) {
        seatbeltSelfTestFresh = evaluateSeatbeltSelfTestFreshness(report, {
          currentProfile: bindSeatbeltProfile({
            macosVersion,
            codexVersion,
          }),
          maxAgeMs: options.selfTestMaxAgeMs ?? 86_400_000,
          now: options.now(),
        }).fresh;
      }
    }
    return {
      larkIdentityValid: lark.exitCode === 0,
      codexLoginValid: codexLogin.exitCode === 0,
      codexVersionBound:
        loaded.codexVersion !== null && codexVersion === loaded.codexVersion,
      seatbeltSelfTestFresh,
      egressAllowlistValid: egressAllowlistValid(loaded.egressDomains),
      singleInstanceLeaseValid:
        database !== null && leaseValid(database, options.now(), loaded.profile),
      runtimeWorkerConfigured:
        options.worker !== undefined &&
        loaded.runtime !== null &&
        loaded.watchConfigured,
    };
  };

  const launchAgentManager = (): LaunchAgentManager => {
    if (options.platform !== 'darwin') {
      throw new Error('LaunchAgent operations require macOS');
    }
    const home = requiredAbsolutePath(options.env.HOME, 'HOME');
    const uid = options.uid ?? process.getuid?.();
    if (uid === undefined) throw new Error('current uid is unavailable');
    return new LaunchAgentManager({
      draftPath: join(
        paths.stateDirectory,
        'launch-agent',
        `${launchAgentLabel}.plist`,
      ),
      installedPath: join(
        home,
        'Library',
        'LaunchAgents',
        `${launchAgentLabel}.plist`,
      ),
      configFile: paths.configFile,
      label: launchAgentLabel,
      uid,
      run: async (file, args) => await safeCommand(file, args),
    });
  };

  const actions: AppActions = {
    async doctor(): Promise<DoctorResult> {
      const loaded = loadNodeConfig(paths, options);
      if (!existsSync(paths.databaseFile)) {
        const operational = await inspectOperational(loaded, null);
        return {
          configValid: true,
          databaseReady: false,
          auditChainValid: false,
          mode: loaded.mode,
          profile: loaded.profile,
          readAllowCount: loaded.readAllowCount,
          warningCount: loaded.warningCount,
          ready: false,
          operational,
          alerts: ['database_unavailable'],
        };
      }
      const database = openReadOnlyDatabase(paths.databaseFile);
      try {
        const databaseReady = migrationsReady(
          database,
          paths.migrationsDirectory,
        );
        const auditChainValid = databaseReady && verifyChain(database).ok;
        const operational = await inspectOperational(
          loaded,
          databaseReady ? database : null,
        );
        const health = collectHealthSnapshot(database, options.now(), operational);
        return {
          configValid: true,
          databaseReady,
          auditChainValid,
          mode: loaded.mode,
          profile: loaded.profile,
          readAllowCount: loaded.readAllowCount,
          warningCount: loaded.warningCount,
          ready:
            (loaded.mode === 'shadow' ||
              (loaded.mode === 'ask' &&
                loaded.replyEnabled &&
                loaded.replyIdentity === 'owner')) &&
            databaseReady &&
            auditChainValid &&
            health.healthy,
          operational,
          alerts: health.alerts,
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

    async selftest(): Promise<SelftestActionResult> {
      if (worker.selftest === undefined) {
        throw new Error('production self-test worker is not configured');
      }
      const loaded = loadNodeConfig(paths, options);
      const database = openStateDatabase(paths);
      const captured: { value?: SelftestActionResult } = {};
      const execution = await runOnceRuntime(
        runtimeInput(paths, options, loaded, database, worker, []),
        async (context) => {
          const report = await worker.selftest!(context);
          if (
            !report.passed ||
            !Number.isSafeInteger(report.selftestId) ||
            report.selftestId <= 0
          ) {
            throw new Error('production Seatbelt self-test failed');
          }
          captured.value = { passed: true, selftestId: report.selftestId };
        },
      );
      if (
        !execution.active ||
        !execution.cycleCompleted ||
        captured.value === undefined
      ) {
        throw new Error('production Seatbelt self-test did not run');
      }
      return captured.value;
    },

    async runOnce(): Promise<RunOnceActionResult> {
      const loaded = loadNodeConfig(paths, options);
      const database = openStateDatabase(paths);
      return await runOnceRuntime(
        runtimeInput(paths, options, loaded, database, worker, []),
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

    async health() {
      const doctor = await actions.doctor();
      if (!doctor.databaseReady || doctor.operational === undefined) {
        throw new Error('health database is unavailable');
      }
      const database = openReadOnlyDatabase(paths.databaseFile);
      try {
        const snapshot = collectHealthSnapshot(
          database,
          options.now(),
          doctor.operational,
        );
        writeHealthSnapshot(join(paths.stateDirectory, 'health.json'), snapshot);
        return snapshot;
      } finally {
        database.close();
      }
    },

    async cleanup() {
      const loaded = loadNodeConfig(paths, options);
      const database = openStateDatabase(paths);
      try {
        runMigrations(database, paths.migrationsDirectory);
        const state = cleanupExpiredState(database, options.now());
        const logs = rotateStructuredLogs(
          join(paths.stateDirectory, 'logs'),
          options.now(),
          {
            maxBytes: 5 * 1024 * 1024,
            retentionMs: loaded.retentionDays * 86_400_000,
          },
        );
        appendAudit(
          database,
          {
            kind: 'operations.cleanup',
            payload: {
              deletedMessages: state.deletedMessages,
              deletedLogs: logs.deleted,
              rotatedLogs: logs.rotated,
            },
          },
          options.now(),
        );
        return {
          deletedMessages: state.deletedMessages,
          rotatedLogs: logs.rotated,
          deletedLogs: logs.deleted,
        };
      } finally {
        database.close();
      }
    },

    async killSwitch() {
      const database = openStateDatabase(paths);
      try {
        runMigrations(database, paths.migrationsDirectory);
        return applyKillSwitch(database, options.now());
      } finally {
        database.close();
      }
    },

    async launchAgentGenerate() {
      const loaded = loadNodeConfig(paths, options);
      if (loaded.mode !== 'shadow') {
        throw new Error('LaunchAgent requires shadow mode');
      }
      if (loaded.runtime === null) {
        throw new Error('LaunchAgent runtime identity is incomplete');
      }
      const plist = buildLaunchAgentPlist({
        label: launchAgentLabel,
        nodePath: process.execPath,
        mainPath: join(
          workingDirectory,
          '.build',
          'runtime',
          'packages',
          'app',
          'src',
          'main.js',
        ),
        workingDirectory,
        configFile: paths.configFile,
        stateDirectory: paths.stateDirectory,
        migrationsDirectory: paths.migrationsDirectory,
        homeDirectory: requiredAbsolutePath(options.env.HOME, 'HOME'),
      });
      return launchAgentManager().generate(plist);
    },

    async launchAgentInstall(reviewedPlistSha256, reviewedConfigSha256) {
      const doctor = await actions.doctor();
      if (doctor.ready !== true) {
        throw new Error('doctor must pass before LaunchAgent installation');
      }
      return await launchAgentManager().install({
        reviewedPlistSha256,
        reviewedConfigSha256,
      });
    },

    async launchAgentUninstall() {
      return await launchAgentManager().uninstall();
    },

    async launchAgentStatus() {
      return await launchAgentManager().status();
    },

    async shadowAcceptanceStart() {
      const doctor = await actions.doctor();
      if (doctor.ready !== true || doctor.mode !== 'shadow') {
        throw new Error('doctor must pass in shadow mode before acceptance');
      }
      const now = options.now();
      const database = openStateDatabase(paths);
      try {
        runMigrations(database, paths.migrationsDirectory);
        startShadowAcceptance(database, now);
        return { started: true, startedAt: now };
      } finally {
        database.close();
      }
    },

    async shadowAcceptanceFinish() {
      const doctor = await actions.doctor();
      const database = openStateDatabase(paths);
      try {
        runMigrations(database, paths.migrationsDirectory);
        return finishShadowAcceptance(database, {
          now: options.now(),
          minimumDurationMs:
            options.shadowAcceptanceMinDurationMs ?? 8 * 60 * 60 * 1_000,
          logDirectory: join(paths.stateDirectory, 'logs'),
          operationalReady: doctor.ready === true && doctor.mode === 'shadow',
        });
      } finally {
        database.close();
      }
    },
  };
  return actions;
}
