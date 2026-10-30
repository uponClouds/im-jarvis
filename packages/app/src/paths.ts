import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export interface Paths {
  configFile: string;
  stateDir: string;
  database: string;
}

function absolute(value: string | undefined, name: string): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  if (!isAbsolute(value)) throw new Error(`${name} must be an absolute path`);
  return value;
}

/** Config and state live outside the repository; tests override via env. */
export function resolvePaths(env: NodeJS.ProcessEnv = process.env): Paths {
  const home = env.HOME ?? homedir();
  const configFile = absolute(env.IM_JARVIS_CONFIG, 'IM_JARVIS_CONFIG') ?? join(home, '.config', 'im-jarvis', 'config.yaml');
  const stateDir = absolute(env.IM_JARVIS_STATE_DIR, 'IM_JARVIS_STATE_DIR') ?? join(home, '.local', 'state', 'im-jarvis');
  return { configFile, stateDir, database: join(stateDir, 'jarvis.db') };
}
