export interface DoctorResult {
  configValid: boolean;
  databaseReady: boolean;
  auditChainValid: boolean;
  mode?: 'shadow' | 'ask' | 'auto';
  profile?: 'mac-local' | 'linux-cloud';
  readAllowCount?: number;
  warningCount?: number;
  ready?: boolean;
  operational?: {
    larkIdentityValid: boolean;
    codexLoginValid: boolean;
    codexVersionBound: boolean;
    seatbeltSelfTestFresh: boolean;
    egressAllowlistValid: boolean;
    singleInstanceLeaseValid: boolean;
    runtimeWorkerConfigured: boolean;
  };
  alerts?: string[];
}

export interface MigrationResult {
  appliedMigrations: number;
}

export interface SelftestActionResult {
  passed: true;
  selftestId: number;
}

export interface RunOnceActionResult {
  active: boolean;
  cycleCompleted: boolean;
}

export interface RunActionResult {
  stopped: boolean;
  active?: boolean;
}

export interface CleanupResult {
  deletedMessages: number;
  rotatedLogs: number;
  deletedLogs: number;
}

export interface KillSwitchResult {
  cancelledTasks: number;
  revokedGrants: number;
}

export interface LaunchAgentGenerateResult {
  generated: true;
  plistSha256: string;
  configSha256: string;
}

export interface LaunchAgentStatusResult {
  installed: boolean;
  loaded: boolean;
}

export interface HealthActionResult {
  healthy: boolean;
  pendingApprovalCount: number;
  overdueApprovalCount: number;
  alerts: string[];
}

export interface ShadowAcceptanceActionResult {
  passed: boolean;
  durationMs: number;
  sentReplies: number;
  executedIntents: number;
  nonShadowTasks: number;
  plaintextLogViolations: number;
  auditChainValid: boolean;
  operationalReady: boolean;
}

export interface AppActions {
  doctor(): Promise<DoctorResult>;
  migrate(): Promise<MigrationResult>;
  selftest(): Promise<SelftestActionResult>;
  runOnce(): Promise<RunOnceActionResult>;
  run(): Promise<RunActionResult>;
  health(): Promise<HealthActionResult>;
  cleanup(): Promise<CleanupResult>;
  killSwitch(): Promise<KillSwitchResult>;
  launchAgentGenerate(): Promise<LaunchAgentGenerateResult>;
  launchAgentInstall(
    reviewedPlistSha256: string,
    reviewedConfigSha256: string,
  ): Promise<LaunchAgentStatusResult>;
  launchAgentUninstall(): Promise<LaunchAgentStatusResult>;
  launchAgentStatus(): Promise<LaunchAgentStatusResult>;
  shadowAcceptanceStart(): Promise<{ started: true; startedAt: number }>;
  shadowAcceptanceFinish(): Promise<ShadowAcceptanceActionResult>;
}

type Command =
  | { name: 'doctor' | 'migrate' | 'selftest' | 'run --once' | 'run' | 'health' | 'cleanup' | 'kill-switch' | 'launch-agent generate' | 'launch-agent uninstall' | 'launch-agent status' | 'shadow-acceptance start' | 'shadow-acceptance finish' }
  | {
      name: 'launch-agent install';
      reviewedPlistSha256: string;
      reviewedConfigSha256: string;
    };

const sha256Pattern = /^[a-f0-9]{64}$/u;

function parseCommand(argv: readonly string[]): Command | undefined {
  const normalized = argv[0] === '--' ? argv.slice(1) : argv;
  if (normalized.length === 1 && normalized[0] === 'doctor') return { name: 'doctor' };
  if (normalized.length === 1 && normalized[0] === 'migrate') return { name: 'migrate' };
  if (normalized.length === 1 && normalized[0] === 'selftest') return { name: 'selftest' };
  if (
    (normalized.length === 2 || normalized.length === 3) &&
    normalized[0] === 'run' &&
    normalized[1] === '--once' &&
    (normalized.length === 2 ||
      normalized[2] === '--shadow' ||
      normalized[2] === '--ask' ||
      normalized[2] === '--auto')
  ) {
    return { name: 'run --once' };
  }
  if (
    normalized[0] === 'run' &&
    (normalized.length === 1 ||
      (normalized.length === 2 &&
        (normalized[1] === '--shadow' ||
          normalized[1] === '--ask' ||
          normalized[1] === '--auto')))
  ) {
    return { name: 'run' };
  }
  for (const name of ['health', 'cleanup', 'kill-switch'] as const) {
    if (normalized.length === 1 && normalized[0] === name) return { name };
  }
  for (const operation of ['generate', 'uninstall', 'status'] as const) {
    if (
      normalized.length === 2 &&
      normalized[0] === 'launch-agent' &&
      normalized[1] === operation
    ) {
      return { name: `launch-agent ${operation}` };
    }
  }
  for (const operation of ['start', 'finish'] as const) {
    if (
      normalized.length === 2 &&
      normalized[0] === 'shadow-acceptance' &&
      normalized[1] === operation
    ) {
      return { name: `shadow-acceptance ${operation}` };
    }
  }
  if (
    normalized.length === 6 &&
    normalized[0] === 'launch-agent' &&
    normalized[1] === 'install' &&
    normalized[2] === '--reviewed-plist-sha256' &&
    normalized[4] === '--reviewed-config-sha256' &&
    sha256Pattern.test(normalized[3] ?? '') &&
    sha256Pattern.test(normalized[5] ?? '')
  ) {
    return {
      name: 'launch-agent install',
      reviewedPlistSha256: normalized[3]!,
      reviewedConfigSha256: normalized[5]!,
    };
  }
  return undefined;
}

async function executeCommand(
  command: Command,
  actions: AppActions,
): Promise<unknown> {
  if (command.name === 'doctor') return await actions.doctor();
  if (command.name === 'migrate') return await actions.migrate();
  if (command.name === 'selftest') return await actions.selftest();
  if (command.name === 'run --once') return await actions.runOnce();
  if (command.name === 'run') return await actions.run();
  if (command.name === 'health') return await actions.health();
  if (command.name === 'cleanup') return await actions.cleanup();
  if (command.name === 'kill-switch') return await actions.killSwitch();
  if (command.name === 'launch-agent generate') {
    return await actions.launchAgentGenerate();
  }
  if (command.name === 'launch-agent uninstall') {
    return await actions.launchAgentUninstall();
  }
  if (command.name === 'launch-agent status') {
    return await actions.launchAgentStatus();
  }
  if (command.name === 'shadow-acceptance start') {
    return await actions.shadowAcceptanceStart();
  }
  if (command.name === 'shadow-acceptance finish') {
    return await actions.shadowAcceptanceFinish();
  }
  if ('reviewedPlistSha256' in command) {
    return await actions.launchAgentInstall(
      command.reviewedPlistSha256,
      command.reviewedConfigSha256,
    );
  }
  throw new Error('unsupported command');
}

export async function executeCli(
  argv: readonly string[],
  actions: AppActions,
  writeLine: (line: string) => void,
): Promise<number> {
  const command = parseCommand(argv);
  if (command === undefined) {
    writeLine(JSON.stringify({ ok: false, error: 'usage' }));
    return 2;
  }

  try {
    const result = await executeCommand(command, actions);
    writeLine(JSON.stringify({ ok: true, command: command.name, result }));
    return 0;
  } catch {
    writeLine(JSON.stringify({ ok: false, command: command.name, error: 'command_failed' }));
    return 1;
  }
}
