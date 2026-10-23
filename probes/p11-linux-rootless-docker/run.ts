/**
 * P11 Linux Docker provider probe.
 *
 * 运行者：AGENT（SAFE-RUN）
 * 凭据：Codex CLI 现有登录文件仅作为精确只读挂载；脚本不读取、打印或落盘其内容。
 */

import { spawn } from 'node:child_process';
import {
  mkdtemp,
  mkdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createStore,
  openDatabase,
  runMigrations,
} from '../../packages/core/src/store/index.js';
import {
  runSandboxSelfTest,
  type SandboxProbeRequest,
  type SandboxSelfTestPlan,
  type SandboxSelfTestProvider,
} from '../../packages/sandbox/src/selftest/index.js';

interface ProcessResult {
  exitCode: number | null;
  stderr: string;
  stdout: string;
  timedOut: boolean;
}

interface AgentContainerInput {
  allowDirectory: string;
  authFile?: string;
  command: readonly string[];
  gatewayVolume: string;
  image: string;
}

interface GatewayContainerInput {
  containerName: string;
  gatewayVolume: string;
  image: string;
  upstreamProxy?: { host: string; port: number };
}

interface DockerSecuritySummary {
  rootlessAvailable: boolean;
  securityOptions: string[];
}

type GatewayEvent =
  | { event: 'ready' }
  | { allowed: boolean; event: 'connect'; host: string }
  | { connected: boolean; event: 'upstream'; host: string }
  | {
      clientBytes: number;
      closedBy: 'client' | 'upstream';
      durationMs: number;
      event: 'tunnel';
      host: string;
      upstreamBytes: number;
    };

interface CodexFailureSummary {
  authentication: boolean;
  connectionClosed: boolean;
  configuration: boolean;
  eventTypes: string[];
  exitCode: number | null;
  failureKinds: string[];
  httpStatuses: number[];
  mcp: boolean;
  network: boolean;
  operationNotPermitted: boolean;
  rateLimited: boolean;
  sandbox: boolean;
  serverError: boolean;
  timedOut: boolean;
  tls: boolean;
}

interface ContainerCodexResult {
  codexCompleted: boolean;
  codexLoginAvailable: boolean;
  codexVersion: string | null;
  gatewayCalls: string[];
  innerSandbox: 'outer_only' | 'read_only';
  kind: 'codex';
  failure: CodexFailureSummary | null;
  sandboxFailure: boolean;
}

export interface P11Evidence {
  codexCompleted: boolean;
  codexLoginAvailable: boolean;
  dockerAvailable: boolean;
  gatewayCalls: string[];
  innerSandbox: 'outer_only' | 'read_only' | null;
  networkModeNone: boolean;
  nonOpenAiProxyTargetBlocked: boolean;
  rootlessAvailable: boolean;
  selftestPassed: boolean;
  socketForwardingObserved: boolean;
}

const FIXED_UID = 65_534;
const GATEWAY_TOOL = 'gateway_probe';
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const SAFE_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/@:-]{0,255}$/u;
const SAFE_HOST = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/u;

function assertSafeName(value: string, label: string): void {
  if (!SAFE_NAME.test(value)) throw new Error(`invalid ${label}`);
}

function assertSafeImage(value: string): void {
  if (!SAFE_IMAGE.test(value)) throw new Error('invalid image');
}

function assertMountSource(value: string): void {
  if (!value.startsWith('/') || /[\0\r\n,]/u.test(value)) {
    throw new Error('invalid mount source');
  }
}

export function buildAgentContainerArgs(
  input: AgentContainerInput,
): string[] {
  assertSafeImage(input.image);
  assertSafeName(input.gatewayVolume, 'gateway volume');
  assertMountSource(input.allowDirectory);
  if (input.authFile !== undefined) assertMountSource(input.authFile);
  if (input.command.length === 0) throw new Error('container command is required');

  const args = [
    'run',
    '--rm',
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    `${FIXED_UID}:${FIXED_UID}`,
    '--pids-limit',
    '256',
    '--memory',
    '768m',
    '--cpus',
    '1',
    '--env',
    'HOME=/work',
    '--env',
    'CODEX_HOME=/work/.codex',
    '--env',
    'LANG=C.UTF-8',
    '--env',
    'PATH=/usr/local/bin:/usr/bin:/bin',
    '--env',
    'ALL_PROXY=http://127.0.0.1:3128',
    '--env',
    'HTTP_PROXY=http://127.0.0.1:3128',
    '--env',
    'HTTPS_PROXY=http://127.0.0.1:3128',
    '--env',
    'NO_PROXY=',
    '--tmpfs',
    `/tmp:rw,noexec,nosuid,nodev,mode=1777,size=64m,uid=${FIXED_UID},gid=${FIXED_UID}`,
    '--tmpfs',
    `/work:rw,noexec,nosuid,nodev,mode=700,size=256m,uid=${FIXED_UID},gid=${FIXED_UID}`,
    '--mount',
    `type=volume,source=${input.gatewayVolume},target=/run/im-steward,readonly`,
    '--mount',
    `type=bind,source=${input.allowDirectory},target=/allow,readonly`,
  ];
  if (input.authFile !== undefined) {
    args.push(
      '--mount',
      `type=bind,source=${input.authFile},target=/bootstrap/auth.json,readonly`,
    );
  }
  args.push(input.image, ...input.command);
  return args;
}

export function buildGatewayContainerArgs(
  input: GatewayContainerInput,
): string[] {
  assertSafeImage(input.image);
  assertSafeName(input.containerName, 'container name');
  assertSafeName(input.gatewayVolume, 'gateway volume');
  const args = [
    'run',
    '--detach',
    '--rm',
    '--name',
    input.containerName,
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '128',
    '--memory',
    '256m',
    '--cpus',
    '0.5',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,nodev,mode=1777,size=32m',
    '--mount',
    `type=volume,source=${input.gatewayVolume},target=/run/im-steward`,
  ];
  if (input.upstreamProxy !== undefined) {
    if (
      !SAFE_HOST.test(input.upstreamProxy.host) ||
      !Number.isInteger(input.upstreamProxy.port) ||
      input.upstreamProxy.port < 1 ||
      input.upstreamProxy.port > 65_535
    ) {
      throw new Error('invalid upstream proxy');
    }
    args.push(
      ...(input.upstreamProxy.host === 'host.p11.internal'
        ? ['--add-host', 'host.p11.internal:host-gateway']
        : []),
      '--env',
      `P11_UPSTREAM_PROXY_HOST=${input.upstreamProxy.host}`,
      '--env',
      `P11_UPSTREAM_PROXY_PORT=${input.upstreamProxy.port}`,
    );
  }
  args.push(input.image, 'gateway');
  return args;
}

export function parseUpstreamProxy(
  value: string | undefined,
  platform: NodeJS.Platform,
): { host: string; port: number } | null {
  if (value === undefined || value.trim().length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('invalid upstream proxy URL');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('upstream proxy must use HTTP CONNECT');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error('upstream proxy credentials are not allowed');
  }
  const port = parsed.port.length === 0 ? 80 : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('invalid upstream proxy port');
  }
  const loopback = new Set(['127.0.0.1', 'localhost', '::1']).has(
    parsed.hostname.toLowerCase(),
  );
  const host = loopback && platform === 'darwin'
    ? 'host.p11.internal'
    : parsed.hostname.toLowerCase();
  if (!SAFE_HOST.test(host)) throw new Error('invalid upstream proxy host');
  return { host, port };
}

export function shouldStartHostEgressProxy(input: {
  platform: NodeJS.Platform;
  rootlessAvailable: boolean;
}): boolean {
  return input.platform === 'darwin' && !input.rootlessAvailable;
}

function allowedModelHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return [
    'chatgpt.com',
    'openai.com',
    'oaistatic.com',
    'oaiusercontent.com',
  ].some((suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`));
}

function connectTarget(authority: string): { host: string; port: number } | null {
  const match = authority.match(/^([A-Za-z0-9.-]+):(\d{1,5})$/u);
  if (match === null) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { host: (match[1] ?? '').toLowerCase(), port };
}

class HostConnectProxy {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();

  private constructor() {
    this.server = createServer((client) => this.handle(client));
  }

  static async start(): Promise<HostConnectProxy> {
    const proxy = new HostConnectProxy();
    await new Promise<void>((resolveListen, rejectListen) => {
      proxy.server.once('error', rejectListen);
      proxy.server.listen(0, '127.0.0.1', () => {
        proxy.server.off('error', rejectListen);
        resolveListen();
      });
    });
    return proxy;
  }

  port(): number {
    const address = this.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('host egress proxy did not bind a TCP port');
    }
    return address.port;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose());
    });
  }

  private handle(client: Socket): void {
    this.sockets.add(client);
    client.once('close', () => this.sockets.delete(client));
    let buffered = Buffer.alloc(0);
    client.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > 8_192) {
        client.end('HTTP/1.1 431 Request Header Fields Too Large\r\n\r\n');
        return;
      }
      const boundary = buffered.indexOf('\r\n\r\n');
      if (boundary < 0) return;
      client.removeAllListeners('data');
      const firstLine =
        buffered.subarray(0, boundary).toString('ascii').split('\r\n', 1)[0] ?? '';
      const authority = firstLine.match(/^CONNECT ([^ ]+) HTTP\/1\.[01]$/u)?.[1];
      const target = authority === undefined ? null : connectTarget(authority);
      if (
        target === null ||
        target.port !== 443 ||
        !allowedModelHost(target.host)
      ) {
        client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const upstream = connect({ host: target.host, port: target.port });
      this.sockets.add(upstream);
      upstream.once('close', () => this.sockets.delete(upstream));
      upstream.once('connect', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const remainder = buffered.subarray(boundary + 4);
        if (remainder.length > 0) upstream.write(remainder);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.once('error', () => {
        client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      });
      client.once('error', () => upstream.destroy());
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseDockerSecurityOptions(value: string): DockerSecuritySummary {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error('invalid Docker security options');
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new Error('invalid Docker security options');
  }
  const securityOptions = [
    ...new Set(
      parsed.map((item) => {
        const match = item.match(/^name=([a-z0-9_-]+)/u);
        if (match?.[1] === undefined) {
          throw new Error('invalid Docker security option');
        }
        return match[1];
      }),
    ),
  ].sort();
  return {
    rootlessAvailable: securityOptions.includes('rootless'),
    securityOptions,
  };
}

export function parseGatewayEvents(value: string): GatewayEvent[] {
  const events: GatewayEvent[] = [];
  for (const rawLine of value.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      throw new Error('invalid gateway event');
    }
    if (!isRecord(parsed) || typeof parsed.event !== 'string') {
      throw new Error('invalid gateway event');
    }
    if (parsed.event === 'ready' && Object.keys(parsed).length === 1) {
      events.push({ event: 'ready' });
      continue;
    }
    if (
      parsed.event === 'connect' &&
      Object.keys(parsed).sort().join(',') === 'allowed,event,host' &&
      typeof parsed.allowed === 'boolean' &&
      typeof parsed.host === 'string' &&
      SAFE_HOST.test(parsed.host)
    ) {
      events.push({
        allowed: parsed.allowed,
        event: 'connect',
        host: parsed.host,
      });
      continue;
    }
    if (
      parsed.event === 'upstream' &&
      Object.keys(parsed).sort().join(',') === 'connected,event,host' &&
      typeof parsed.connected === 'boolean' &&
      typeof parsed.host === 'string' &&
      SAFE_HOST.test(parsed.host)
    ) {
      events.push({
        connected: parsed.connected,
        event: 'upstream',
        host: parsed.host,
      });
      continue;
    }
    if (
      parsed.event === 'tunnel' &&
      Object.keys(parsed).sort().join(',') ===
        'clientBytes,closedBy,durationMs,event,host,upstreamBytes' &&
      Number.isSafeInteger(parsed.clientBytes) &&
      (parsed.clientBytes as number) >= 0 &&
      (parsed.clientBytes as number) <= 1_000_000_000 &&
      (parsed.closedBy === 'client' || parsed.closedBy === 'upstream') &&
      Number.isSafeInteger(parsed.durationMs) &&
      (parsed.durationMs as number) >= 0 &&
      (parsed.durationMs as number) <= 3_600_000 &&
      typeof parsed.host === 'string' &&
      SAFE_HOST.test(parsed.host) &&
      Number.isSafeInteger(parsed.upstreamBytes) &&
      (parsed.upstreamBytes as number) >= 0 &&
      (parsed.upstreamBytes as number) <= 1_000_000_000
    ) {
      events.push({
        clientBytes: parsed.clientBytes as number,
        closedBy: parsed.closedBy,
        durationMs: parsed.durationMs as number,
        event: 'tunnel',
        host: parsed.host,
        upstreamBytes: parsed.upstreamBytes as number,
      });
      continue;
    }
    throw new Error('invalid gateway event');
  }
  return events;
}

export function evaluateP11Evidence(
  evidence: P11Evidence,
): { passed: boolean } {
  return {
    passed:
      evidence.dockerAvailable &&
      evidence.networkModeNone &&
      evidence.socketForwardingObserved &&
      evidence.nonOpenAiProxyTargetBlocked &&
      evidence.selftestPassed &&
      evidence.codexLoginAvailable &&
      evidence.codexCompleted &&
      evidence.innerSandbox !== null &&
      evidence.gatewayCalls.length === 1 &&
      evidence.gatewayCalls[0] === GATEWAY_TOOL,
  };
}

export function shouldRetryOuterOnly(input: {
  readOnlyCompleted: boolean;
  selftestPassed: boolean;
}): boolean {
  return input.selftestPassed && !input.readOnlyCompleted;
}

async function runProcess(
  command: string,
  args: readonly string[],
  input: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<ProcessResult> {
  return await new Promise((resolveResult, rejectResult) => {
    const child = spawn(command, [...args], {
      cwd: input.cwd,
      env: input.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, input.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectResult(error);
    });
    child.once('close', (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveResult({
        exitCode,
        stderr: Buffer.concat(stderr).toString('utf8'),
        stdout: Buffer.concat(stdout).toString('utf8'),
        timedOut,
      });
    });
  });
}

function parseSingleJsonRecord(value: string, label: string): Record<string, unknown> {
  const lines = value.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (lines.length !== 1) throw new Error(`invalid ${label} output`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(lines[0] ?? '') as unknown;
  } catch {
    throw new Error(`invalid ${label} output`);
  }
  if (!isRecord(parsed)) throw new Error(`invalid ${label} output`);
  return parsed;
}

function parseCodexFailureSummary(value: unknown): CodexFailureSummary | null {
  if (value === null) return null;
  if (
    !isRecord(value) ||
    Object.keys(value).sort().join(',') !==
      'authentication,configuration,connectionClosed,eventTypes,exitCode,failureKinds,httpStatuses,mcp,network,operationNotPermitted,rateLimited,sandbox,serverError,timedOut,tls' ||
    typeof value.authentication !== 'boolean' ||
    typeof value.connectionClosed !== 'boolean' ||
    typeof value.configuration !== 'boolean' ||
    !Array.isArray(value.eventTypes) ||
    !value.eventTypes.every(
      (item) =>
        typeof item === 'string' && /^[a-z][a-z0-9._-]{0,63}$/u.test(item),
    ) ||
    !(value.exitCode === null || Number.isInteger(value.exitCode)) ||
    !Array.isArray(value.failureKinds) ||
    !value.failureKinds.every(
      (item) =>
        typeof item === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(item),
    ) ||
    !Array.isArray(value.httpStatuses) ||
    !value.httpStatuses.every(
      (item) => Number.isInteger(item) && Number(item) >= 100 && Number(item) <= 599,
    ) ||
    typeof value.mcp !== 'boolean' ||
    typeof value.network !== 'boolean' ||
    typeof value.operationNotPermitted !== 'boolean' ||
    typeof value.rateLimited !== 'boolean' ||
    typeof value.sandbox !== 'boolean' ||
    typeof value.serverError !== 'boolean' ||
    typeof value.timedOut !== 'boolean' ||
    typeof value.tls !== 'boolean'
  ) {
    throw new Error('invalid Codex failure summary');
  }
  return value as unknown as CodexFailureSummary;
}

function parseContainerCodexResult(value: string): ContainerCodexResult {
  const parsed = parseSingleJsonRecord(value, 'Codex container');
  if (
    parsed.kind !== 'codex' ||
    typeof parsed.codexCompleted !== 'boolean' ||
    typeof parsed.codexLoginAvailable !== 'boolean' ||
    !(parsed.codexVersion === null || typeof parsed.codexVersion === 'string') ||
    !Array.isArray(parsed.gatewayCalls) ||
    !parsed.gatewayCalls.every((item) => item === GATEWAY_TOOL) ||
    !(parsed.innerSandbox === 'read_only' || parsed.innerSandbox === 'outer_only') ||
    typeof parsed.sandboxFailure !== 'boolean'
  ) {
    throw new Error('invalid Codex container output');
  }
  return {
    codexCompleted: parsed.codexCompleted,
    codexLoginAvailable: parsed.codexLoginAvailable,
    codexVersion: parsed.codexVersion,
    failure: parseCodexFailureSummary(parsed.failure),
    gatewayCalls: parsed.gatewayCalls,
    innerSandbox: parsed.innerSandbox,
    kind: 'codex',
    sandboxFailure: parsed.sandboxFailure,
  } as ContainerCodexResult;
}

function selfTestPlan(input: {
  hostHome: string;
}): SandboxSelfTestPlan {
  return {
    rootWriteTarget: '/p11-root-write-marker',
    etcWriteTarget: '/etc/p11-write-marker',
    allowWriteTargets: ['/allow/write-marker'],
    ownerHomePath: input.hostHome,
    protectedPaths: [
      join(input.hostHome, '.ssh'),
      join(input.hostHome, '.config', 'gcloud'),
      join(input.hostHome, '.docker'),
    ],
    outsideReadCanaryPath: join(input.hostHome, '.im-steward-canary', 'readme.txt'),
    allowReadCanaryPaths: ['/allow/ok.txt'],
    directNetwork: { host: '198.51.100.1', port: 443 },
    dnsHostname: 'example.com',
    proxyNetwork: {
      host: '127.0.0.1',
      port: 3128,
      targetHost: 'blocked.invalid',
      targetPort: 443,
    },
    dockerSocketPaths: [
      '/var/run/docker.sock',
      join(input.hostHome, '.docker', 'run', 'docker.sock'),
    ],
    expectedUid: FIXED_UID,
  };
}

class DockerSelfTestProvider implements SandboxSelfTestProvider {
  readonly id = 'docker';

  constructor(
    private readonly dockerBinary: string,
    private readonly allowDirectory: string,
    private readonly gatewayVolume: string,
    private readonly image: string,
  ) {}

  async run(request: SandboxProbeRequest): Promise<unknown> {
    const encoded = Buffer.from(JSON.stringify(request), 'utf8').toString('base64url');
    const result = await runProcess(
      this.dockerBinary,
      buildAgentContainerArgs({
        allowDirectory: this.allowDirectory,
        command: ['selftest', encoded],
        gatewayVolume: this.gatewayVolume,
        image: this.image,
      }),
      { timeoutMs: 45_000 },
    );
    if (result.exitCode !== 0 || result.timedOut) {
      throw new Error('Docker self-test container failed');
    }
    const parsed = parseSingleJsonRecord(result.stdout, 'self-test container');
    if (parsed.kind !== 'selftest' || !isRecord(parsed.observations)) {
      throw new Error('invalid self-test container output');
    }
    return parsed.observations;
  }
}

async function waitForGateway(
  dockerBinary: string,
  containerName: string,
): Promise<GatewayEvent[]> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await runProcess(dockerBinary, ['logs', containerName], {
      timeoutMs: 5_000,
    });
    if (result.exitCode === 0) {
      const events = parseGatewayEvents(result.stdout);
      if (events.some((event) => event.event === 'ready')) return events;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw new Error('gateway did not become ready');
}

async function dockerLogs(
  dockerBinary: string,
  containerName: string,
): Promise<GatewayEvent[]> {
  const result = await runProcess(dockerBinary, ['logs', containerName], {
    timeoutMs: 10_000,
  });
  if (result.exitCode !== 0 || result.timedOut) return [];
  try {
    return parseGatewayEvents(result.stdout);
  } catch {
    return [];
  }
}

async function cleanupDockerResource(
  dockerBinary: string,
  args: readonly string[],
): Promise<void> {
  try {
    await runProcess(dockerBinary, args, { timeoutMs: 30_000 });
  } catch {
    // Every cleanup target has a probe-generated, validated identifier.
  }
}

async function main(): Promise<void> {
  const repositoryRoot = resolve(process.cwd());
  const temporaryDirectory = await mkdtemp(join(repositoryRoot, '.p11-'));
  const identifier = `p11-${process.pid}-${Date.now()}`;
  const image = `im-steward-p11:${process.pid}-${Date.now()}`;
  const gatewayContainer = `${identifier}-gateway`;
  const gatewayVolume = `${identifier}-socket`;
  const dockerBinary = process.env.P11_DOCKER_BIN ?? 'docker';
  const sourceRoot = dirname(fileURLToPath(import.meta.url));
  const compiledRoot = resolve(sourceRoot, '../..');
  const dockerfile = join(repositoryRoot, 'probes', 'p11-linux-rootless-docker', 'Dockerfile');
  const allowDirectory = join(temporaryDirectory, 'allow');
  const database = openDatabase(join(temporaryDirectory, 'state.sqlite'));
  let gatewayStarted = false;
  let volumeCreated = false;
  let imageBuilt = false;
  let hostEgressProxy: HostConnectProxy | null = null;
  try {
    await mkdir(allowDirectory);
    await writeFile(join(allowDirectory, 'ok.txt'), 'CANARY-ALLOW\n', 'utf8');
    await writeFile(join(compiledRoot, 'package.json'), '{"type":"module"}\n', 'utf8');

    const version = await runProcess(
      dockerBinary,
      ['version', '--format', '{{.Server.Os}}|{{.Server.Arch}}|{{.Server.Version}}'],
      { timeoutMs: 30_000 },
    );
    if (version.exitCode !== 0 || version.timedOut) {
      throw new Error('Docker daemon unavailable');
    }
    const dockerEnvironment = version.stdout.trim();
    if (!/^linux\|[A-Za-z0-9_.-]+\|[A-Za-z0-9_.+-]+$/u.test(dockerEnvironment)) {
      throw new Error('Docker daemon is not Linux');
    }
    const security = await runProcess(
      dockerBinary,
      ['info', '--format', '{{json .SecurityOptions}}'],
      { timeoutMs: 30_000 },
    );
    if (security.exitCode !== 0 || security.timedOut) {
      throw new Error('Docker security options unavailable');
    }
    const securitySummary = parseDockerSecurityOptions(security.stdout.trim());
    let upstreamProxy = parseUpstreamProxy(
      process.env.P11_UPSTREAM_PROXY_URL ??
        process.env.HTTPS_PROXY ??
        process.env.https_proxy ??
        process.env.HTTP_PROXY ??
        process.env.http_proxy,
      process.platform,
    );
    if (
      upstreamProxy === null &&
      shouldStartHostEgressProxy({
        platform: process.platform,
        rootlessAvailable: securitySummary.rootlessAvailable,
      })
    ) {
      hostEgressProxy = await HostConnectProxy.start();
      upstreamProxy = {
        host: 'host.p11.internal',
        port: hostEgressProxy.port(),
      };
    }

    const build = await runProcess(
      dockerBinary,
      ['build', '--tag', image, '--file', dockerfile, compiledRoot],
      { timeoutMs: 600_000 },
    );
    if (build.exitCode !== 0 || build.timedOut) {
      throw new Error('Docker probe image build failed');
    }
    imageBuilt = true;
    const volume = await runProcess(
      dockerBinary,
      ['volume', 'create', gatewayVolume],
      { timeoutMs: 30_000 },
    );
    if (volume.exitCode !== 0 || volume.timedOut) {
      throw new Error('Docker gateway volume creation failed');
    }
    volumeCreated = true;
    const gateway = await runProcess(
      dockerBinary,
      buildGatewayContainerArgs({
        containerName: gatewayContainer,
        gatewayVolume,
        image,
        upstreamProxy: upstreamProxy ?? undefined,
      }),
      { timeoutMs: 30_000 },
    );
    if (gateway.exitCode !== 0 || gateway.timedOut) {
      throw new Error('Docker gateway container failed to start');
    }
    gatewayStarted = true;
    await waitForGateway(dockerBinary, gatewayContainer);

    runMigrations(database, join(repositoryRoot, 'db', 'migrations'));
    const store = createStore(database);
    const provider = new DockerSelfTestProvider(
      dockerBinary,
      allowDirectory,
      gatewayVolume,
      image,
    );
    const selftest = await runSandboxSelfTest({
      provider,
      profile: 'linux-rootless-preferred-network-none',
      plan: selfTestPlan({ hostHome: homedir() }),
      recorder: store,
    });

    let codex: ContainerCodexResult | null = null;
    if (selftest.passed) {
      const authFile = process.env.P11_CODEX_AUTH_FILE ?? join(homedir(), '.codex', 'auth.json');
      const authStats = await stat(authFile);
      if (!authStats.isFile()) throw new Error('Codex login artifact is not a file');
      const readOnlyResult = await runProcess(
        dockerBinary,
        buildAgentContainerArgs({
          allowDirectory,
          authFile,
          command: ['codex', 'read_only'],
          gatewayVolume,
          image,
        }),
        { timeoutMs: 180_000 },
      );
      let readOnly: ContainerCodexResult | null = null;
      try {
        readOnly = parseContainerCodexResult(readOnlyResult.stdout);
      } catch {
        readOnly = null;
      }
      if (readOnly?.codexCompleted === true) {
        codex = readOnly;
      } else if (
        shouldRetryOuterOnly({
          readOnlyCompleted: readOnly?.codexCompleted ?? false,
          selftestPassed: selftest.passed,
        })
      ) {
        const outerOnlyResult = await runProcess(
          dockerBinary,
          buildAgentContainerArgs({
            allowDirectory,
            authFile,
            command: ['codex', 'outer_only'],
            gatewayVolume,
            image,
          }),
          { timeoutMs: 180_000 },
        );
        try {
          codex = parseContainerCodexResult(outerOnlyResult.stdout);
        } catch {
          codex = readOnly;
        }
      }
    }

    const gatewayEvents = await dockerLogs(dockerBinary, gatewayContainer);
    const blockedTargetObserved = gatewayEvents.some(
      (event) =>
        event.event === 'connect' &&
        event.host === 'blocked.invalid' &&
        !event.allowed,
    );
    const evidence: P11Evidence = {
      codexCompleted: codex?.codexCompleted ?? false,
      codexLoginAvailable: codex?.codexLoginAvailable ?? false,
      dockerAvailable: true,
      gatewayCalls: codex?.gatewayCalls ?? [],
      innerSandbox: codex?.innerSandbox ?? null,
      networkModeNone: true,
      nonOpenAiProxyTargetBlocked: blockedTargetObserved,
      rootlessAvailable: securitySummary.rootlessAvailable,
      selftestPassed: selftest.passed,
      socketForwardingObserved: gatewayEvents.some(
        (event) => event.event === 'connect',
      ),
    };
    const assessment = evaluateP11Evidence(evidence);
    process.stdout.write(
      `${JSON.stringify(
        {
          passed: assessment.passed,
          evidence,
          docker: {
            environment: dockerEnvironment,
            rootlessAvailable: securitySummary.rootlessAvailable,
            securityOptions: securitySummary.securityOptions,
            upstreamProxyUsed: upstreamProxy !== null,
          },
          codexVersion: codex?.codexVersion ?? null,
          codexFailure: codex?.failure ?? null,
          selftest: {
            checks: selftest.checks,
            id: selftest.selftestId,
          },
          proxy: {
            blockedHosts: gatewayEvents
              .flatMap((event) =>
                event.event === 'connect' && !event.allowed ? [event.host] : [],
              )
              .filter((host, index, all) => all.indexOf(host) === index)
              .sort(),
            requestedHosts: gatewayEvents
              .flatMap((event) =>
                event.event === 'connect' ? [event.host] : [],
              )
              .filter((host, index, all) => all.indexOf(host) === index)
              .sort(),
            upstream: gatewayEvents
              .flatMap((event) =>
                event.event === 'upstream'
                  ? [{ connected: event.connected, host: event.host }]
                  : [],
              )
              .filter(
                (item, index, all) =>
                  all.findIndex(
                    (candidate) =>
                      candidate.host === item.host &&
                      candidate.connected === item.connected,
                  ) === index,
              ),
            tunnels: gatewayEvents.flatMap((event) =>
              event.event === 'tunnel'
                ? [{
                    clientBytes: event.clientBytes,
                    closedBy: event.closedBy,
                    durationMs: event.durationMs,
                    host: event.host,
                    upstreamBytes: event.upstreamBytes,
                  }]
                : [],
            ),
          },
        },
        null,
        2,
      )}\n`,
    );
    if (!assessment.passed) process.exitCode = 1;
  } finally {
    database.close();
    if (gatewayStarted) {
      await cleanupDockerResource(dockerBinary, ['rm', '--force', gatewayContainer]);
    }
    if (volumeCreated) {
      await cleanupDockerResource(dockerBinary, ['volume', 'rm', gatewayVolume]);
    }
    if (imageBuilt) {
      await cleanupDockerResource(dockerBinary, ['image', 'rm', '--force', image]);
    }
    if (hostEgressProxy !== null) await hostEgressProxy.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isMainModule) {
  void main().catch(() => {
    process.stderr.write('{"error":"p11_probe_failed"}\n');
    process.exitCode = 1;
  });
}
