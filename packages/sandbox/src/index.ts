export { assertProfilePath, buildSeatbeltProfile, commandLineToolsBin, commandLineToolsRoot, isWithin, validateProfileInput } from './profile.ts';
export type { SeatbeltProfileInput } from './profile.ts';
export { ConnectProxy, describeEgressRefusal, diagnoseEgress, ExactHostnamePolicy, parseConnectAuthority, resolvedAddressAllowed } from './proxy.ts';
export type { ConnectProxyOptions, EgressDecision, EgressRefusal } from './proxy.ts';
export { buildProbeRequest, defaultProtectedPaths, evaluateSelfTest, runSelfTest, selfTestBlockedHost, selfTestChecks } from './selftest.ts';
export type { SelfTestCheck, SelfTestReport } from './selftest.ts';
export { createTaskSandbox, runSandboxed, sandboxEnvironment } from './workspace.ts';
export type { SandboxedResult, SandboxRunner, TaskSandbox } from './workspace.ts';
export type { ProbeObservations, ProbeOutcome, ProbeRequest } from './probe-worker.ts';

/** Absolute path of the in-sandbox probe script, for staging. */
export const probeWorkerPath = new URL('./probe-worker.ts', import.meta.url).pathname;

/** OpenAI hostnames Codex needs (v1 probe P21, codex-cli 0.162.1). Re-probe after upgrades. */
export const codexEgressHosts = [
  'ab.chatgpt.com',
  // OpenAI sign-in: token refresh and, since Codex 0.162, workspace routing discovery at startup.
  'auth.openai.com',
  'chatgpt.com',
  'sdmntprcentralus.oaiusercontent.com',
  'sdmntpreastus2.oaiusercontent.com',
  'sdmntprsouthcentralus.oaiusercontent.com',
  'sdmntprwestus3.oaiusercontent.com',
] as const;
