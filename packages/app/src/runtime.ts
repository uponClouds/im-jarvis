import { fileURLToPath } from 'node:url';

import { appendAudit, verifyChain } from '../../core/src/audit/index.js';
import { recoverInterruptedOperations } from '../../core/src/orchestrator/shadow.js';
import {
  loadConfig,
  type Config,
  type LoadOptions,
  type Profile,
} from '../../core/src/config/index.js';
import {
  InstanceLease,
  type LeaseIdentity,
} from '../../core/src/lease/index.js';
import {
  createStore,
  runMigrations,
  type SqliteDatabase,
  type Store,
} from '../../core/src/store/index.js';

export interface RuntimeContext {
  config: Config;
  profile: Profile;
  warnings: readonly string[];
  database: SqliteDatabase;
  store: Store;
  lease: InstanceLease;
}

export interface RuntimeComponent {
  name: string;
  start(context: RuntimeContext): Promise<void>;
  stop(context: RuntimeContext): Promise<void>;
}

export interface RuntimeInput {
  configText: string;
  configOptions: LoadOptions;
  database: SqliteDatabase;
  migrationsDirectory: string | URL;
  identity: LeaseIdentity;
  leaseTtlMs: number;
  now: () => number;
  components: readonly RuntimeComponent[];
}

export interface RuntimeHandle {
  active: boolean;
  context: RuntimeContext;
  heartbeat(): boolean;
  stop(): Promise<void>;
}

export interface RunOnceResult {
  active: boolean;
  cycleCompleted: boolean;
}

function migrationPath(directory: string | URL): string {
  return directory instanceof URL ? fileURLToPath(directory) : directory;
}

function shadowOnly(config: Config): boolean {
  if (config.mode.global !== 'shadow') return false;
  return config.mode.overrides.every(
    (override) =>
      typeof override === 'object' &&
      override !== null &&
      'mode' in override &&
      override.mode === 'shadow',
  );
}

function validateRuntimeMode(config: Config): void {
  if (shadowOnly(config)) return;
  if (
    (config.mode.global !== 'ask' && config.mode.global !== 'auto') ||
    config.reply.enabled !== true ||
    config.reply.identity !== 'owner'
  ) {
    throw new Error(
      `${config.mode.global} runtime requires explicitly enabled owner replies`,
    );
  }
  const supportedOverrides = config.mode.overrides.every(
    (override) =>
      typeof override === 'object' &&
      override !== null &&
      'mode' in override &&
      (override.mode === 'ask' ||
        override.mode === 'auto' ||
        override.mode === 'shadow'),
  );
  if (!supportedOverrides) throw new Error('runtime mode is not implemented');
}

async function stopComponents(
  components: readonly RuntimeComponent[],
  context: RuntimeContext,
): Promise<boolean> {
  let failed = false;
  for (const component of [...components].reverse()) {
    try {
      await component.stop(context);
    } catch {
      failed = true;
    }
  }
  return failed;
}

export async function startRuntime(input: RuntimeInput): Promise<RuntimeHandle> {
  let context: RuntimeContext | undefined;
  let leaseOwned = false;
  const started: RuntimeComponent[] = [];
  try {
    const loaded = loadConfig(input.configText, input.configOptions);
    validateRuntimeMode(loaded.config);
    if (loaded.profile !== input.identity.profile) {
      throw new Error('runtime identity profile does not match loaded config');
    }
    runMigrations(input.database, migrationPath(input.migrationsDirectory));
    const chain = verifyChain(input.database);
    if (!chain.ok) {
      throw new Error('audit chain verification failed');
    }

    const lease = new InstanceLease(
      input.database,
      input.identity,
      input.leaseTtlMs,
    );
    const attempt = lease.tryAcquire(input.now());
    leaseOwned = attempt.active;
    context = {
      config: loaded.config,
      profile: loaded.profile,
      warnings: Object.freeze([...loaded.warnings]),
      database: input.database,
      store: createStore(input.database),
      lease,
    };

    if (leaseOwned) {
      recoverInterruptedOperations(input.database, input.now());
      appendAudit(
        input.database,
        {
          kind: 'runtime.started',
          payload: {
            active: true,
            componentCount: input.components.length,
            profile: loaded.profile,
          },
        },
        input.now(),
      );
      for (const component of input.components) {
        try {
          await component.start(context);
          started.push(component);
        } catch {
          throw new Error(`runtime component failed: ${component.name}`);
        }
      }
    }

    let stopped = false;
    return {
      active: leaseOwned,
      context,
      heartbeat() {
        return leaseOwned && !stopped
          ? context!.lease.heartbeat(input.now())
          : false;
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        const componentFailure = await stopComponents(started, context!);
        if (leaseOwned && input.database.open) {
          appendAudit(
            input.database,
            {
              kind: 'runtime.stopped',
              payload: { profile: context!.profile },
            },
            input.now(),
          );
          context!.lease.release();
        }
        if (input.database.open) input.database.close();
        if (componentFailure) {
          throw new Error('runtime component cleanup failed');
        }
      },
    };
  } catch (error) {
    if (context !== undefined) {
      await stopComponents(started, context);
      if (leaseOwned && input.database.open) context.lease.release();
    }
    if (input.database.open) input.database.close();
    throw error;
  }
}

export async function runOnce(
  input: RuntimeInput,
  cycle: (context: RuntimeContext) => Promise<void>,
): Promise<RunOnceResult> {
  const runtime = await startRuntime(input);
  let cycleCompleted = false;
  try {
    if (runtime.active) {
      await cycle(runtime.context);
      cycleCompleted = true;
    }
    return { active: runtime.active, cycleCompleted };
  } finally {
    await runtime.stop();
  }
}
