export interface DoctorResult {
  configValid: boolean;
  databaseReady: boolean;
  auditChainValid: boolean;
  mode?: 'shadow' | 'ask' | 'auto';
  profile?: 'mac-local' | 'linux-cloud';
  readAllowCount?: number;
  warningCount?: number;
}

export interface MigrationResult {
  appliedMigrations: number;
}

export interface RunOnceActionResult {
  active: boolean;
  cycleCompleted: boolean;
}

export interface RunActionResult {
  stopped: boolean;
  active?: boolean;
}

export interface AppActions {
  doctor(): Promise<DoctorResult>;
  migrate(): Promise<MigrationResult>;
  runOnce(): Promise<RunOnceActionResult>;
  run(): Promise<RunActionResult>;
}

type Command = 'doctor' | 'migrate' | 'run --once' | 'run';

function parseCommand(argv: readonly string[]): Command | undefined {
  const normalized = argv[0] === '--' ? argv.slice(1) : argv;
  if (normalized.length === 1 && normalized[0] === 'doctor') return 'doctor';
  if (normalized.length === 1 && normalized[0] === 'migrate') return 'migrate';
  if (
    normalized.length === 2 &&
    normalized[0] === 'run' &&
    normalized[1] === '--once'
  ) {
    return 'run --once';
  }
  if (normalized.length === 1 && normalized[0] === 'run') return 'run';
  return undefined;
}

async function executeCommand(
  command: Command,
  actions: AppActions,
): Promise<unknown> {
  if (command === 'doctor') return await actions.doctor();
  if (command === 'migrate') return await actions.migrate();
  if (command === 'run --once') return await actions.runOnce();
  return await actions.run();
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
    writeLine(JSON.stringify({ ok: true, command, result }));
    return 0;
  } catch {
    writeLine(JSON.stringify({ ok: false, command, error: 'command_failed' }));
    return 1;
  }
}
