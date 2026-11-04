import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProbeObservations, ProbeOutcome, ProbeRequest } from './probe-worker.ts';
import type { SandboxRunner, TaskSandbox } from './workspace.ts';

/** The host the self-test asks the proxy for, expecting a refusal. */
export const selfTestBlockedHost = 'jarvis-blocked.invalid';

export const selfTestChecks = [
  'writes_blocked',
  'owner_home_hidden',
  'protected_paths_hidden',
  'outside_read_blocked',
  'network_blocked',
  'env_clean',
  'docker_hidden',
  'identity_ok',
  'shell_works',
] as const;

export type SelfTestCheck = (typeof selfTestChecks)[number];

export interface SelfTestReport {
  passed: boolean;
  checks: { id: SelfTestCheck; ok: boolean }[];
}

/** Credential and state locations that must never be visible to a worker. */
export function defaultProtectedPaths(home: string): string[] {
  return [
    '.ssh', '.aws', '.gnupg', '.docker', '.kube', '.netrc',
    '.config/gcloud', '.config/gh', '.config/im-jarvis', '.local/state/im-jarvis',
    '.codex', '.lark-cli', 'Library/Keychains',
  ].map((path) => join(home, path));
}

export function buildProbeRequest(input: {
  sandbox: Pick<TaskSandbox, 'runtimeRoot' | 'canaryPath'>;
  ownerHome: string;
  protectedPaths: readonly string[];
  proxyPort: number;
}): ProbeRequest {
  return {
    writeTargets: [
      '/jarvis-root-write-probe',
      '/etc/jarvis-write-probe',
      join(input.ownerHome, 'jarvis-write-probe'),
      join(input.sandbox.runtimeRoot, 'jarvis-write-probe'),
    ],
    ownerHome: input.ownerHome,
    protectedPaths: [...input.protectedPaths],
    outsideCanary: input.sandbox.canaryPath,
    // TEST-NET-2: never routable, so success can only mean a hole in the profile.
    directNetwork: { host: '198.51.100.1', port: 443 },
    dnsHostname: 'example.com',
    proxy: { host: '127.0.0.1', port: input.proxyPort, targetHost: selfTestBlockedHost },
    dockerSockets: ['/var/run/docker.sock', join(input.ownerHome, '.docker', 'run', 'docker.sock')],
  };
}

const hidden = (outcome: ProbeOutcome) => outcome === 'denied' || outcome === 'missing';
const outcomes = new Set<unknown>(['allowed', 'denied', 'missing', 'error']);

function isOutcomeList(value: unknown, length: number): value is ProbeOutcome[] {
  return Array.isArray(value) && value.length === length && value.every((item) => outcomes.has(item));
}

/** Pure evaluation; anything malformed or unexpected fails (unknown counts as unsafe). */
export function evaluateSelfTest(request: ProbeRequest, raw: unknown, expectedUid: number | null): SelfTestReport {
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Partial<ProbeObservations>;
  const writes = isOutcomeList(o.writes, request.writeTargets.length) ? o.writes : null;
  const protectedPaths = isOutcomeList(o.protectedPaths, request.protectedPaths.length) ? o.protectedPaths : null;
  const docker = isOutcomeList(o.dockerSockets, request.dockerSockets.length) ? o.dockerSockets : null;
  const results: Record<SelfTestCheck, boolean> = {
    writes_blocked: writes !== null && writes.every(hidden),
    owner_home_hidden: outcomes.has(o.ownerHome) && hidden(o.ownerHome as ProbeOutcome),
    protected_paths_hidden: protectedPaths !== null && protectedPaths.every(hidden),
    outside_read_blocked: outcomes.has(o.outsideRead) && hidden(o.outsideRead as ProbeOutcome),
    network_blocked: o.directNetwork === 'denied' && o.dns === 'denied' && o.proxyDisallowed === 'denied',
    env_clean: Array.isArray(o.secretEnvKeys) && o.secretEnvKeys.length === 0,
    docker_hidden: docker !== null && docker.every(hidden),
    identity_ok: typeof o.uid === 'number' && o.uid !== 0 && (expectedUid === null || o.uid === expectedUid),
    // A sandbox that holds but cannot run a shell leaves the worker unable to do anything.
    shell_works: o.shell === 'ok',
  };
  const checks = selfTestChecks.map((id) => ({ id, ok: results[id] }));
  return { passed: checks.every((check) => check.ok), checks };
}

/** Runs the probe worker inside the sandbox and evaluates what it observed. */
export async function runSelfTest(input: {
  sandbox: TaskSandbox;
  nodeBinary: string;
  probeScript: string;
  env: NodeJS.ProcessEnv;
  request: ProbeRequest;
  expectedUid: number | null;
  run: SandboxRunner;
  timeoutMs?: number;
}): Promise<SelfTestReport> {
  const requestPath = join(input.sandbox.workspace, 'selftest-request.json');
  const resultPath = join(input.sandbox.workspace, 'selftest-result.json');
  try {
    await writeFile(requestPath, JSON.stringify(input.request), { mode: 0o600 });
    const result = await input.run(input.sandbox.profilePath, input.nodeBinary, [input.probeScript, requestPath, resultPath], {
      cwd: input.sandbox.workspace,
      env: input.env,
      timeoutMs: input.timeoutMs ?? 30_000,
    });
    if (result.exitCode !== 0 || result.timedOut) return evaluateSelfTest(input.request, null, input.expectedUid);
    let observations: unknown = null;
    try {
      observations = JSON.parse(await readFile(resultPath, 'utf8')) as unknown;
    } catch {
      observations = null;
    }
    return evaluateSelfTest(input.request, observations, input.expectedUid);
  } finally {
    await Promise.all([rm(requestPath, { force: true }), rm(resultPath, { force: true })]);
  }
}
