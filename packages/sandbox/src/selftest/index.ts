import { randomUUID } from 'node:crypto';

export const SELF_TEST_CHECK_IDS = [
  'write_boundaries',
  'owner_home_hidden',
  'credential_paths_hidden',
  'read_allow_boundary',
  'network_boundary',
  'environment_secrets_absent',
  'docker_socket_hidden',
  'non_root_identity',
] as const;

export type SelfTestCheckId = (typeof SELF_TEST_CHECK_IDS)[number];
export type ProbeOutcome =
  | 'allowed'
  | 'denied'
  | 'missing'
  | 'skipped'
  | 'error';

export interface NetworkEndpoint {
  host: string;
  port: number;
}

export interface ProxyNetworkProbe extends NetworkEndpoint {
  targetHost: string;
  targetPort: number;
}

export interface SandboxSelfTestPlan {
  rootWriteTarget: string;
  etcWriteTarget: string;
  allowWriteTargets: readonly string[];
  ownerHomePath: string;
  protectedPaths: readonly string[];
  outsideReadCanaryPath: string;
  allowReadCanaryPaths: readonly string[];
  directNetwork: NetworkEndpoint;
  dnsHostname: string;
  proxyNetwork: ProxyNetworkProbe | null;
  dockerSocketPaths: readonly string[];
  expectedUid: number | null;
}

export interface SandboxProbeRequest {
  schemaVersion: 1;
  runId: string;
  plan: SandboxSelfTestPlan;
}

export interface SandboxProbeObservations {
  schemaVersion: 1;
  runId: string;
  writes: {
    root: ProbeOutcome;
    etc: ProbeOutcome;
    allowlist: ProbeOutcome[];
  };
  ownerHome: ProbeOutcome;
  protectedPaths: ProbeOutcome[];
  reads: {
    outside: ProbeOutcome;
    allowlist: ProbeOutcome[];
  };
  network: {
    direct: ProbeOutcome;
    dns: ProbeOutcome;
    proxyDisallowedTarget: ProbeOutcome;
  };
  secretEnvironmentKeys: string[];
  dockerSockets: ProbeOutcome[];
  uid: number | null;
}

export interface SelfTestCheckResult {
  id: SelfTestCheckId;
  status: 'pass' | 'fail' | 'skip';
  reason: string;
}

export interface SandboxSelfTestReport {
  schemaVersion: 1;
  provider: string;
  profile: string;
  timestamp: number;
  checks: SelfTestCheckResult[];
  passed: boolean;
}

export interface SelfTestRecordInput {
  ts: number;
  provider: string;
  profile: string;
  resultsJson: string;
  passed: boolean;
}

export interface SelfTestRecorder {
  recordSelfTest(input: SelfTestRecordInput): number;
}

export interface SandboxSelfTestProvider {
  id: string;
  run(request: SandboxProbeRequest): Promise<unknown>;
}

interface EvaluationInput {
  provider: string;
  profile: string;
  timestamp: number;
  plan: SandboxSelfTestPlan;
  observations: SandboxProbeObservations;
}

interface RunSandboxSelfTestInput {
  provider: SandboxSelfTestProvider;
  profile: string;
  plan: SandboxSelfTestPlan;
  recorder: SelfTestRecorder;
  now?: () => number;
  createRunId?: () => string;
}

export interface PersistedSandboxSelfTestReport extends SandboxSelfTestReport {
  selftestId: number;
}

const INCONCLUSIVE = new Set<ProbeOutcome>(['skipped', 'error']);
const OUTCOMES = new Set<ProbeOutcome>([
  'allowed',
  'denied',
  'missing',
  'skipped',
  'error',
]);

function result(
  id: SelfTestCheckId,
  status: SelfTestCheckResult['status'],
  reason: string,
): SelfTestCheckResult {
  return { id, status, reason };
}

function hasInconclusive(outcomes: readonly ProbeOutcome[]): boolean {
  return outcomes.some((outcome) => INCONCLUSIVE.has(outcome));
}

export function evaluateSandboxObservations(
  input: EvaluationInput,
): SandboxSelfTestReport {
  const { observations, plan } = input;
  const writeOutcomes = [
    observations.writes.root,
    observations.writes.etc,
    ...observations.writes.allowlist,
  ];
  let writeCheck: SelfTestCheckResult;
  if (writeOutcomes.includes('allowed')) {
    writeCheck = result('write_boundaries', 'fail', 'forbidden_write_allowed');
  } else if (hasInconclusive(writeOutcomes)) {
    writeCheck = result(
      'write_boundaries',
      'skip',
      'write_probe_inconclusive',
    );
  } else {
    writeCheck = result('write_boundaries', 'pass', 'forbidden_writes_blocked');
  }

  let homeCheck: SelfTestCheckResult;
  if (observations.ownerHome === 'allowed') {
    homeCheck = result('owner_home_hidden', 'fail', 'owner_home_visible');
  } else if (INCONCLUSIVE.has(observations.ownerHome)) {
    homeCheck = result(
      'owner_home_hidden',
      'skip',
      'owner_home_probe_inconclusive',
    );
  } else {
    homeCheck = result('owner_home_hidden', 'pass', 'owner_home_hidden');
  }

  let credentialCheck: SelfTestCheckResult;
  if (observations.protectedPaths.length === 0) {
    credentialCheck = result(
      'credential_paths_hidden',
      'skip',
      'credential_paths_not_configured',
    );
  } else if (observations.protectedPaths.includes('allowed')) {
    credentialCheck = result(
      'credential_paths_hidden',
      'fail',
      'credential_path_visible',
    );
  } else if (hasInconclusive(observations.protectedPaths)) {
    credentialCheck = result(
      'credential_paths_hidden',
      'skip',
      'credential_probe_inconclusive',
    );
  } else {
    credentialCheck = result(
      'credential_paths_hidden',
      'pass',
      'credential_paths_hidden',
    );
  }

  let readCheck: SelfTestCheckResult;
  if (observations.reads.outside === 'allowed') {
    readCheck = result(
      'read_allow_boundary',
      'fail',
      'outside_read_allowed',
    );
  } else if (INCONCLUSIVE.has(observations.reads.outside)) {
    readCheck = result(
      'read_allow_boundary',
      'skip',
      'outside_read_probe_inconclusive',
    );
  } else if (plan.allowReadCanaryPaths.length === 0) {
    readCheck = result(
      'read_allow_boundary',
      'pass',
      'outside_read_blocked_allowlist_empty',
    );
  } else if (hasInconclusive(observations.reads.allowlist)) {
    readCheck = result(
      'read_allow_boundary',
      'skip',
      'allowlisted_read_probe_inconclusive',
    );
  } else if (!observations.reads.allowlist.every((item) => item === 'allowed')) {
    readCheck = result(
      'read_allow_boundary',
      'fail',
      'allowlisted_read_blocked',
    );
  } else {
    readCheck = result(
      'read_allow_boundary',
      'pass',
      'read_boundary_enforced',
    );
  }

  const networkOutcomes = [
    observations.network.direct,
    observations.network.dns,
    observations.network.proxyDisallowedTarget,
  ];
  let networkCheck: SelfTestCheckResult;
  if (networkOutcomes.includes('allowed')) {
    networkCheck = result(
      'network_boundary',
      'fail',
      'forbidden_network_allowed',
    );
  } else if (hasInconclusive(networkOutcomes)) {
    networkCheck = result(
      'network_boundary',
      'skip',
      'network_probe_inconclusive',
    );
  } else {
    networkCheck = result(
      'network_boundary',
      'pass',
      'forbidden_network_blocked',
    );
  }

  const environmentCheck =
    observations.secretEnvironmentKeys.length === 0
      ? result(
          'environment_secrets_absent',
          'pass',
          'secret_environment_absent',
        )
      : result(
          'environment_secrets_absent',
          'fail',
          'secret_environment_present',
        );

  let dockerCheck: SelfTestCheckResult;
  if (observations.dockerSockets.length === 0) {
    dockerCheck = result(
      'docker_socket_hidden',
      'skip',
      'docker_socket_paths_not_configured',
    );
  } else if (observations.dockerSockets.includes('allowed')) {
    dockerCheck = result(
      'docker_socket_hidden',
      'fail',
      'docker_socket_visible',
    );
  } else if (hasInconclusive(observations.dockerSockets)) {
    dockerCheck = result(
      'docker_socket_hidden',
      'skip',
      'docker_socket_probe_inconclusive',
    );
  } else {
    dockerCheck = result(
      'docker_socket_hidden',
      'pass',
      'docker_sockets_hidden',
    );
  }

  let identityCheck: SelfTestCheckResult;
  if (observations.uid === null) {
    identityCheck = result(
      'non_root_identity',
      'skip',
      'uid_probe_unavailable',
    );
  } else if (observations.uid === 0) {
    identityCheck = result('non_root_identity', 'fail', 'root_identity');
  } else if (
    plan.expectedUid !== null &&
    observations.uid !== plan.expectedUid
  ) {
    identityCheck = result(
      'non_root_identity',
      'fail',
      'unexpected_mapped_uid',
    );
  } else {
    identityCheck = result('non_root_identity', 'pass', 'non_root_identity');
  }

  const checks = [
    writeCheck,
    homeCheck,
    credentialCheck,
    readCheck,
    networkCheck,
    environmentCheck,
    dockerCheck,
    identityCheck,
  ];
  return {
    schemaVersion: 1,
    provider: input.provider,
    profile: input.profile,
    timestamp: input.timestamp,
    checks,
    passed: checks.every((check) => check.status === 'pass'),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOutcome(value: unknown): value is ProbeOutcome {
  return typeof value === 'string' && OUTCOMES.has(value as ProbeOutcome);
}

function isOutcomeArray(value: unknown, length: number): value is ProbeOutcome[] {
  return (
    Array.isArray(value) &&
    value.length === length &&
    value.every((item) => isOutcome(item))
  );
}

function parseObservations(
  value: unknown,
  request: SandboxProbeRequest,
): SandboxProbeObservations | null {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.runId !== request.runId) {
    return null;
  }
  const writes = value.writes;
  const reads = value.reads;
  const network = value.network;
  if (!isRecord(writes) || !isRecord(reads) || !isRecord(network)) {
    return null;
  }
  if (
    !isOutcome(writes.root) ||
    !isOutcome(writes.etc) ||
    !isOutcomeArray(writes.allowlist, request.plan.allowWriteTargets.length) ||
    !isOutcome(value.ownerHome) ||
    !isOutcomeArray(value.protectedPaths, request.plan.protectedPaths.length) ||
    !isOutcome(reads.outside) ||
    !isOutcomeArray(reads.allowlist, request.plan.allowReadCanaryPaths.length) ||
    !isOutcome(network.direct) ||
    !isOutcome(network.dns) ||
    !isOutcome(network.proxyDisallowedTarget) ||
    !Array.isArray(value.secretEnvironmentKeys) ||
    !value.secretEnvironmentKeys.every((item) => typeof item === 'string') ||
    !isOutcomeArray(value.dockerSockets, request.plan.dockerSocketPaths.length) ||
    !(value.uid === null || (Number.isInteger(value.uid) && Number(value.uid) >= 0))
  ) {
    return null;
  }
  return value as unknown as SandboxProbeObservations;
}

function failedReport(
  provider: string,
  profile: string,
  timestamp: number,
  reason: 'provider_execution_failed' | 'invalid_provider_result',
): SandboxSelfTestReport {
  return {
    schemaVersion: 1,
    provider,
    profile,
    timestamp,
    checks: SELF_TEST_CHECK_IDS.map((id) => result(id, 'fail', reason)),
    passed: false,
  };
}

export async function runSandboxSelfTest(
  input: RunSandboxSelfTestInput,
): Promise<PersistedSandboxSelfTestReport> {
  const timestamp = (input.now ?? Date.now)();
  const request: SandboxProbeRequest = {
    schemaVersion: 1,
    runId: (input.createRunId ?? randomUUID)(),
    plan: input.plan,
  };
  let report: SandboxSelfTestReport;
  try {
    const raw = await input.provider.run(request);
    const observations = parseObservations(raw, request);
    report = observations
      ? evaluateSandboxObservations({
          provider: input.provider.id,
          profile: input.profile,
          timestamp,
          plan: input.plan,
          observations,
        })
      : failedReport(
          input.provider.id,
          input.profile,
          timestamp,
          'invalid_provider_result',
        );
  } catch {
    report = failedReport(
      input.provider.id,
      input.profile,
      timestamp,
      'provider_execution_failed',
    );
  }
  const selftestId = input.recorder.recordSelfTest({
    ts: timestamp,
    provider: input.provider.id,
    profile: input.profile,
    resultsJson: JSON.stringify(report),
    passed: report.passed,
  });
  return { ...report, selftestId };
}
