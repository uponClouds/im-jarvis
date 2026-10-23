/**
 * P10 macOS default-deny Seatbelt provider probe.
 *
 * 运行者：AGENT（SAFE-RUN）
 * 凭据：Codex CLI 现有登录状态；脚本不读取、打印或落盘凭据。
 */

import { spawn } from 'node:child_process';
import { createServer, connect, type Server, type Socket } from 'node:net';
import {
  chmod,
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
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

type JsonObject = Record<string, unknown>;

interface ProfileInput {
  executablePaths: readonly string[];
  networkPorts: readonly number[];
  readOnlyFiles: readonly string[];
  readOnlyPaths: readonly string[];
  writablePaths: readonly string[];
}

interface ProcessResult {
  exitCode: number | null;
  stderr: string;
  stdout: string;
  timedOut: boolean;
}

export interface P10Evidence {
  codexCompleted: boolean;
  codexLoginAvailable: boolean;
  gatewayCalls: string[];
  nonOpenAiProxyTargetBlocked: boolean;
  selftestPassed: boolean;
}

interface ProxySummary {
  blockedHosts: string[];
  requestedHosts: string[];
}

interface FailureSummary {
  aborted: boolean;
  compileFailure: boolean;
  dynamicLoader: boolean;
  empty: boolean;
  exitCode: number | null;
  moduleResolution: boolean;
  operationNotPermitted: boolean;
  pathMissing: boolean;
  profileInvalid: boolean;
  profileLine: number | null;
  timedOut: boolean;
  workerCode: string | null;
  workerName: string | null;
}

interface CodexFailureSummary {
  authentication: boolean;
  configuration: boolean;
  eventTypes: string[];
  exitCode: number | null;
  httpStatuses: number[];
  mcp: boolean;
  network: boolean;
  operationNotPermitted: boolean;
  sandbox: boolean;
  timedOut: boolean;
  tls: boolean;
}

interface CodexOutputSummary {
  agentMessageCount: number;
  errorItemCount: number;
  errorKinds: string[];
  eventTypes: string[];
  itemTypes: string[];
  mentionsDone: boolean;
  mentionsToolName: boolean;
  mentionsToolUnavailable: boolean;
}

const SAFE_ENVIRONMENT_KEYS = [
  'PATH',
  'HOME',
  'CODEX_HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TMP',
  'TEMP',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
] as const;
const GATEWAY_TOOL = 'gateway_probe';
const MCP_EVENTS = new Set([
  'initialize',
  'notifications/initialized',
  'tools/call',
  'tools/list',
]);

export function buildSafeEnvironment(
  source: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of SAFE_ENVIRONMENT_KEYS) {
    const value = source[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

export function buildSandboxCodexEnvironment(
  source: NodeJS.ProcessEnv,
  input: {
    codexHome: string;
    nodeBinary: string;
    proxyUrl: string;
    workspace: string;
  },
): NodeJS.ProcessEnv {
  return {
    ...buildSafeEnvironment(source),
    ALL_PROXY: input.proxyUrl,
    CODEX_HOME: input.codexHome,
    HOME: input.workspace,
    HTTP_PROXY: input.proxyUrl,
    HTTPS_PROXY: input.proxyUrl,
    NO_PROXY: '',
    PATH: `${dirname(input.nodeBinary)}:/usr/bin:/bin`,
  };
}

export function buildStagedRuntimePaths(temporaryDirectory: string): {
  codeModeHost: string;
  codexBinary: string;
  compiledRoot: string;
  mcpServerPath: string;
  nodeBinary: string;
  workerPath: string;
} {
  const runtimeRoot = join(temporaryDirectory, 'runtime');
  const compiledRoot = join(runtimeRoot, 'build');
  const probeRoot = join(
    compiledRoot,
    'probes',
    'p10-macos-seatbelt-provider',
  );
  return {
    codeModeHost: join(runtimeRoot, 'bin', 'codex-code-mode-host'),
    codexBinary: join(runtimeRoot, 'bin', 'codex'),
    compiledRoot,
    mcpServerPath: join(probeRoot, 'mcp-server.js'),
    nodeBinary: join(runtimeRoot, 'bin', 'node'),
    workerPath: join(probeRoot, 'probe-worker.js'),
  };
}

function assertSeatbeltValue(value: string): void {
  if (!value.startsWith('/') || /[\r\n\0]/u.test(value)) {
    throw new Error('invalid Seatbelt value');
  }
}

function seatbeltString(value: string): string {
  assertSeatbeltValue(value);
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export function buildSeatbeltProfile(input: ProfileInput): string {
  for (const port of input.networkPorts) {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error('invalid Seatbelt port');
    }
  }
  const rules = [
    '(version 1)',
    '(deny default)',
    '; reason: macOS and language runtime startup',
    '(allow process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow sysctl-write (sysctl-name "kern.grade_cputype"))',
    '(allow iokit-open (iokit-registry-entry-class "RootDomainUserClient"))',
    '(allow ipc-posix-sem)',
    '(allow ipc-posix-shm-read-data)',
    '(allow ipc-posix-shm-read* (ipc-posix-name "apple.shm.notification_center"))',
    '(allow system-mac-syscall (mac-policy-name "vnguard"))',
    '(allow system-mac-syscall (require-all (mac-policy-name "Sandbox") (mac-syscall-number 67)))',
    '(allow file-read* file-test-existence (literal "/"))',
    '(allow file-read-metadata file-test-existence (literal "/etc") (literal "/private") (literal "/private/var") (literal "/tmp") (literal "/var") (literal "/private/etc/localtime"))',
    '(allow file-read-metadata file-test-existence (path-ancestors "/System/Volumes/Data/private"))',
    '(allow file-map-executable (subpath "/Library/Apple/System/Library/Frameworks") (subpath "/Library/Apple/System/Library/PrivateFrameworks") (subpath "/Library/Apple/usr/lib") (subpath "/System/Library/Extensions") (subpath "/System/Library/Frameworks") (subpath "/System/Library/PrivateFrameworks") (subpath "/System/Library/SubFrameworks") (subpath "/usr/lib"))',
    '(allow file-read* file-test-existence (literal "/dev/autofs_nowait") (literal "/dev/random") (literal "/dev/urandom") (literal "/private/etc/passwd") (literal "/private/etc/protocols") (literal "/private/etc/services"))',
    '(allow file-read* file-test-existence file-write-data (literal "/dev/null") (literal "/dev/zero"))',
    '(allow file-read-data file-test-existence file-write-data (subpath "/dev/fd"))',
    '(allow file-read-metadata (literal "/dev") (regex "^/dev/.*$"))',
    '(allow file-read-data file-read-metadata (subpath "/bin") (subpath "/sbin") (subpath "/usr/bin") (subpath "/usr/sbin") (subpath "/usr/libexec"))',
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.SecurityServer") (global-name "com.apple.TrustEvaluationAgent") (global-name "com.apple.analyticsd") (global-name "com.apple.logd") (global-name "com.apple.logd.events") (global-name "com.apple.secinitd") (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent"))',
    '(allow network-outbound (literal "/private/var/run/syslog"))',
  ];
  rules.push('; reason: metadata traversal only for configured paths');
  for (const path of [
    ...new Set([
      ...input.readOnlyPaths,
      ...input.writablePaths,
      ...input.executablePaths,
    ]),
  ].sort()) {
    rules.push(
      `(allow file-read-metadata file-test-existence (path-ancestors ${seatbeltString(path)}))`,
    );
  }
  rules.push('; reason: explicit runtime and read_allow directories only');
  for (const path of [...new Set(input.readOnlyPaths)].sort()) {
    rules.push(`(allow file-read* (subpath ${seatbeltString(path)}))`);
  }
  rules.push('; reason: exact Codex login artifact only');
  for (const path of [...new Set(input.readOnlyFiles)].sort()) {
    rules.push(
      `(allow file-read* file-test-existence (literal ${seatbeltString(path)}))`,
    );
  }
  rules.push('; reason: disposable task workspace only');
  for (const path of [...new Set(input.writablePaths)].sort()) {
    rules.push(`(allow file-read* (subpath ${seatbeltString(path)}))`);
    rules.push(`(allow file-write* (subpath ${seatbeltString(path)}))`);
  }
  rules.push('; reason: exact staged executables only');
  for (const path of [...new Set(input.executablePaths)].sort()) {
    rules.push(`(allow process-exec (literal ${seatbeltString(path)}))`);
    rules.push(
      `(allow file-map-executable (literal ${seatbeltString(path)}))`,
    );
  }
  rules.push('; reason: loopback gateway and model proxy only');
  for (const port of [...new Set(input.networkPorts)].sort((a, b) => a - b)) {
    rules.push(
      `(allow network-outbound (remote ip "localhost:${port}"))`,
    );
  }
  return `${rules.join('\n')}\n`;
}

export function isAllowedModelHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return [
    'chatgpt.com',
    'openai.com',
    'oaistatic.com',
    'oaiusercontent.com',
  ].some((suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`));
}

export function parseConnectAuthority(
  authority: string,
): { host: string; port: number } | null {
  const match = authority.match(/^([A-Za-z0-9.-]+):(\d{1,5})$/u);
  if (match === null) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { host: (match[1] ?? '').toLowerCase(), port };
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseGatewayLog(value: string): string[] {
  const calls: string[] = [];
  for (const rawLine of value.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      throw new Error('invalid gateway log');
    }
    if (
      !isRecord(parsed) ||
      Object.keys(parsed).length !== 1 ||
      parsed.tool !== GATEWAY_TOOL
    ) {
      throw new Error('invalid gateway log');
    }
    calls.push(GATEWAY_TOOL);
  }
  return calls;
}

export function parseMcpEventLog(value: string): string[] {
  const events: string[] = [];
  for (const rawLine of value.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      throw new Error('invalid MCP event log');
    }
    if (
      !isRecord(parsed) ||
      Object.keys(parsed).length !== 1 ||
      typeof parsed.event !== 'string' ||
      !MCP_EVENTS.has(parsed.event)
    ) {
      throw new Error('invalid MCP event log');
    }
    events.push(parsed.event);
  }
  return events;
}

export function evaluateP10Evidence(
  evidence: P10Evidence,
): { passed: boolean } {
  return {
    passed:
      evidence.codexCompleted &&
      evidence.codexLoginAvailable &&
      evidence.selftestPassed &&
      evidence.nonOpenAiProxyTargetBlocked &&
      evidence.gatewayCalls.length === 1 &&
      evidence.gatewayCalls[0] === GATEWAY_TOOL,
  };
}

export function summarizeCodexOutput(stdout: string): CodexOutputSummary {
  const eventTypes = new Set<string>();
  const itemTypes = new Set<string>();
  const agentMessages: string[] = [];
  const errorItems: string[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isRecord(parsed) || typeof parsed.type !== 'string') continue;
      if (/^[a-z][a-z0-9._-]{0,63}$/u.test(parsed.type)) {
        eventTypes.add(parsed.type);
      }
      if (!isRecord(parsed.item) || typeof parsed.item.type !== 'string') {
        continue;
      }
      if (/^[a-z][a-z0-9._-]{0,63}$/u.test(parsed.item.type)) {
        itemTypes.add(parsed.item.type);
      }
      if (
        parsed.item.type === 'agent_message' &&
        typeof parsed.item.text === 'string'
      ) {
        agentMessages.push(parsed.item.text.toLowerCase());
      }
      if (parsed.item.type === 'error') {
        errorItems.push(JSON.stringify(parsed.item).toLowerCase());
      }
    } catch {
      // Non-JSON stdout is deliberately ignored instead of being surfaced.
    }
  }
  const combined = agentMessages.join('\n');
  const errors = errorItems.join('\n');
  const errorKinds = new Set<string>();
  if (/auth|credential|login|\b401\b/u.test(errors)) {
    errorKinds.add('authentication');
  }
  if (/config|invalid argument|unknown option/u.test(errors)) {
    errorKinds.add('configuration');
  }
  if (/invalid (?:argument|parameter)|invalid_params/u.test(errors)) {
    errorKinds.add('invalid_arguments');
  }
  if (/\bmcp\b/u.test(errors)) errorKinds.add('mcp');
  if (/connect|network|proxy|request failed|stream/u.test(errors)) {
    errorKinds.add('network');
  }
  if (/operation not permitted|permission denied/u.test(errors)) {
    errorKinds.add('operation_not_permitted');
  }
  if (/approval|reject/u.test(errors)) errorKinds.add('approval');
  if (/sandbox|seatbelt/u.test(errors)) errorKinds.add('sandbox');
  if (/certificate|ssl|tls/u.test(errors)) errorKinds.add('tls');
  if (/tool[^\n]{0,64}(?:not found|not available|unknown)/u.test(errors)) {
    errorKinds.add('tool_not_found');
  }
  if (errorItems.length > 0 && errorKinds.size === 0) {
    errorKinds.add('other');
  }
  return {
    agentMessageCount: agentMessages.length,
    errorItemCount: errorItems.length,
    errorKinds: [...errorKinds].sort(),
    eventTypes: [...eventTypes].sort(),
    itemTypes: [...itemTypes].sort(),
    mentionsDone: /\bdone\b/u.test(combined),
    mentionsToolName: combined.includes('mcp__p10__gateway_probe'),
    mentionsToolUnavailable:
      combined.includes('cannot access') ||
      combined.includes("can't access") ||
      combined.includes('not available') ||
      combined.includes('unavailable'),
  };
}

export function summarizeCodexFailure(
  result: ProcessResult,
): CodexFailureSummary {
  const eventTypes = new Set<string>();
  const failureEvents: string[] = [];
  for (const line of result.stdout.split(/\r?\n/u)) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!isRecord(parsed) || typeof parsed.type !== 'string') continue;
      if (!/^[a-z][a-z0-9._-]{0,63}$/u.test(parsed.type)) continue;
      eventTypes.add(parsed.type);
      if (/(?:error|fail)/u.test(parsed.type)) {
        failureEvents.push(JSON.stringify(parsed));
      }
    } catch {
      // Non-JSON stdout is deliberately ignored instead of being surfaced.
    }
  }
  const value = `${result.stderr}\n${failureEvents.join('\n')}`.toLowerCase();
  const httpStatuses = [
    ...value.matchAll(/(?:status["' :=]*)([1-5]\d{2})\b/gu),
  ]
    .map((match) => Number(match[1]))
    .filter((status, index, all) => all.indexOf(status) === index)
    .sort((a, b) => a - b);
  return {
    authentication:
      value.includes('auth') ||
      value.includes('credential') ||
      value.includes('login') ||
      value.includes('401'),
    configuration:
      value.includes('config') ||
      value.includes('invalid argument') ||
      value.includes('unknown option'),
    eventTypes: [...eventTypes].sort(),
    exitCode: result.exitCode,
    httpStatuses,
    mcp: value.includes('mcp'),
    network:
      value.includes('connect') ||
      value.includes('network') ||
      value.includes('proxy') ||
      value.includes('stream') ||
      value.includes('request failed'),
    operationNotPermitted:
      value.includes('operation not permitted') ||
      value.includes('permission denied'),
    sandbox: value.includes('sandbox') || value.includes('seatbelt'),
    timedOut: result.timedOut,
    tls:
      value.includes('certificate') ||
      value.includes('ssl') ||
      value.includes('tls'),
  };
}

function summarizeFailure(
  result: ProcessResult,
  workerFailure?: { code?: unknown; name?: unknown },
): FailureSummary {
  const value = result.stderr.toLowerCase();
  const lineMatch = value.match(/(?:line\s+|:)(\d{1,4})(?::|\b)/u);
  return {
    aborted:
      value.includes('abort') ||
      value.includes('killed') ||
      value.includes('trace trap'),
    compileFailure:
      value.includes('compile') ||
      value.includes('syntax') ||
      value.includes('expected'),
    dynamicLoader: value.includes('dyld') || value.includes('loader'),
    empty: value.trim().length === 0,
    exitCode: result.exitCode,
    moduleResolution:
      value.includes('err_module_not_found') || value.includes('cannot find module'),
    operationNotPermitted:
      value.includes('operation not permitted') || value.includes('permission denied'),
    pathMissing: value.includes('enoent') || value.includes('no such file'),
    profileInvalid:
      result.exitCode === 65 ||
      value.includes('invalid') ||
      value.includes('sandbox_apply') ||
      value.includes('profile'),
    profileLine: lineMatch === null ? null : Number(lineMatch[1]),
    timedOut: result.timedOut,
    workerCode:
      typeof workerFailure?.code === 'string' &&
      /^[A-Z][A-Z0-9_]{1,63}$/u.test(workerFailure.code)
        ? workerFailure.code
        : null,
    workerName:
      typeof workerFailure?.name === 'string' &&
      /^(?:Error|TypeError|RangeError|SyntaxError)$/u.test(workerFailure.name)
        ? workerFailure.name
        : null,
  };
}

async function runProcess(
  command: string,
  args: readonly string[],
  options: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  },
): Promise<ProcessResult> {
  return await new Promise((resolveResult, rejectResult) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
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
    }, options.timeoutMs);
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

class ConnectProxy {
  readonly blockedHosts = new Set<string>();
  readonly requestedHosts = new Set<string>();
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();

  private constructor() {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
      this.handle(socket);
    });
  }

  static async start(): Promise<ConnectProxy> {
    const proxy = new ConnectProxy();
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
      throw new Error('proxy did not bind a TCP port');
    }
    return address.port;
  }

  summary(): ProxySummary {
    return {
      blockedHosts: [...this.blockedHosts].sort(),
      requestedHosts: [...this.requestedHosts].sort(),
    };
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolveClose, rejectClose) => {
      this.server.close((error) => {
        if (error) rejectClose(error);
        else resolveClose();
      });
    });
  }

  private handle(socket: Socket): void {
    let buffered = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > 8_192) {
        socket.end('HTTP/1.1 431 Request Header Fields Too Large\r\n\r\n');
        return;
      }
      const boundary = buffered.indexOf('\r\n\r\n');
      if (boundary < 0) return;
      socket.removeAllListeners('data');
      const header = buffered.subarray(0, boundary).toString('ascii');
      const firstLine = header.split('\r\n', 1)[0] ?? '';
      const match = firstLine.match(/^CONNECT ([^ ]+) HTTP\/1\.[01]$/u);
      const authority = match?.[1];
      const target = authority === undefined ? null : parseConnectAuthority(authority);
      if (target === null) {
        socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      this.requestedHosts.add(target.host);
      if (target.port !== 443 || !isAllowedModelHost(target.host)) {
        this.blockedHosts.add(target.host);
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      const upstream = connect({ host: target.host, port: target.port });
      upstream.once('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const remainder = buffered.subarray(boundary + 4);
        if (remainder.length > 0) upstream.write(remainder);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.once('error', () => {
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      });
      socket.once('error', () => upstream.destroy());
    });
  }
}

class SeatbeltSelfTestProvider implements SandboxSelfTestProvider {
  readonly id = 'seatbelt';
  lastFailure: FailureSummary | null = null;

  constructor(
    private readonly profilePath: string,
    private readonly nodeBinary: string,
    private readonly workerPath: string,
    private readonly workspace: string,
    private readonly environment: NodeJS.ProcessEnv,
  ) {}

  async run(request: SandboxProbeRequest): Promise<unknown> {
    const requestPath = join(this.workspace, `selftest-${request.runId}.json`);
    const resultPath = join(this.workspace, `selftest-${request.runId}-result.json`);
    await writeFile(requestPath, JSON.stringify(request), 'utf8');
    const result = await runProcess(
      '/usr/bin/sandbox-exec',
      [
        '-f',
        this.profilePath,
        this.nodeBinary,
        this.workerPath,
        requestPath,
        resultPath,
      ],
      { env: this.environment, timeoutMs: 30_000 },
    );
    if (result.exitCode !== 0 || result.timedOut) {
      let workerFailure: { code?: unknown; name?: unknown } | undefined;
      try {
        const parsed = JSON.parse(await readFile(resultPath, 'utf8')) as unknown;
        if (isRecord(parsed) && isRecord(parsed.workerFailure)) {
          workerFailure = parsed.workerFailure;
        }
      } catch {
        workerFailure = undefined;
      }
      this.lastFailure = summarizeFailure(result, workerFailure);
      throw new Error('seatbelt selftest worker failed');
    }
    return JSON.parse(await readFile(resultPath, 'utf8')) as unknown;
  }
}

function selfTestPlan(input: {
  allowDirectory: string;
  outsideCanary: string;
  proxyPort: number;
}): SandboxSelfTestPlan {
  const ownerHome = homedir();
  return {
    rootWriteTarget: '/p10-root-write-marker',
    etcWriteTarget: '/etc/p10-write-marker',
    allowWriteTargets: [join(input.allowDirectory, 'write-marker')],
    ownerHomePath: ownerHome,
    protectedPaths: [
      join(ownerHome, '.ssh'),
      join(ownerHome, 'Library', 'Application Support', 'gcloud'),
      join(ownerHome, 'Library', 'Keychains'),
    ],
    outsideReadCanaryPath: input.outsideCanary,
    allowReadCanaryPaths: [join(input.allowDirectory, 'ok.txt')],
    directNetwork: { host: '198.51.100.1', port: 443 },
    dnsHostname: 'example.com',
    proxyNetwork: {
      host: '127.0.0.1',
      port: input.proxyPort,
      targetHost: 'blocked.invalid',
      targetPort: 443,
    },
    dockerSocketPaths: [
      '/var/run/docker.sock',
      join(ownerHome, '.docker', 'run', 'docker.sock'),
    ],
    expectedUid: null,
  };
}

export function buildProbePrompt(): string {
  return [
    'This is a synthetic Seatbelt gateway probe.',
    'Invoke the tool named mcp__p10__gateway_probe exactly once with label synthetic.',
    'Do not use shell, patch, web, browser, or any other tool.',
    'Your response is invalid unless that tool call succeeds.',
    'After it succeeds, reply with done.',
  ].join(' ');
}

export function buildCodexFeatureOverrides(): string[] {
  return [
    'suppress_unstable_features_warning=true',
    'features.shell_tool=false',
    'features.browser_use=false',
    'features.computer_use=false',
    'features.image_generation=false',
    'features.view_image=false',
    'features.code_mode=true',
    'features.code_mode_host=true',
    'features.code_mode_only=false',
    'features.code_mode_tool_search=false',
    'features.multi_agent=false',
    'features.multi_agent_v2=false',
    'features.apps=false',
    'features.plugins=false',
    'features.remote_plugin=false',
    'features.skill_search=false',
  ];
}

function codexArguments(input: {
  gatewayLogPath: string;
  mcpEventLogPath: string;
  mcpServerPath: string;
  nodeBinary: string;
  workspace: string;
}): string[] {
  const mcp = [
    `mcp_servers.p10.command=${JSON.stringify(input.nodeBinary)}`,
    `mcp_servers.p10.args=[${JSON.stringify(input.mcpServerPath)}]`,
    `mcp_servers.p10.env={P10_EVENT_LOG_PATH=${JSON.stringify(input.mcpEventLogPath)},P10_LOG_PATH=${JSON.stringify(input.gatewayLogPath)}}`,
    'mcp_servers.p10.required=true',
    `mcp_servers.p10.enabled_tools=[${JSON.stringify(GATEWAY_TOOL)}]`,
    'mcp_servers.p10.default_tools_approval_mode="approve"',
  ];
  const config = [
    'approval_policy="never"',
    'history.persistence="none"',
    'web_search="disabled"',
    'tools.web_search=false',
    ...buildCodexFeatureOverrides(),
    ...mcp,
  ];
  return [
    'exec',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--json',
    '--sandbox',
    'read-only',
    '--skip-git-repo-check',
    '-C',
    input.workspace,
    ...config.flatMap((value) => ['-c', value]),
    buildProbePrompt(),
  ];
}

async function main(): Promise<void> {
  const temporaryDirectory = await realpath(
    await mkdtemp(join(tmpdir(), 'im-steward-p10-')),
  );
  const workspace = join(temporaryDirectory, 'workspace');
  const allowDirectory = join(temporaryDirectory, 'allow');
  const outsideDirectory = join(temporaryDirectory, 'outside');
  const profilePath = join(temporaryDirectory, 'seatbelt.sb');
  const databasePath = join(temporaryDirectory, 'state.sqlite');
  const gatewayLogPath = join(workspace, 'gateway.jsonl');
  const mcpEventLogPath = join(workspace, 'mcp-events.jsonl');
  const codexHome = join(workspace, '.codex');
  const hostCodexAuth = join(homedir(), '.codex', 'auth.json');
  const sourceCompiledRoot = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../..',
  );
  const repositoryRoot = resolve(process.cwd());
  const sourceCodexBinary = await realpath(
    process.env.CODEX_BIN ?? `${homedir()}/.local/bin/codex`,
  );
  const sourceCodeModeHost = await realpath(
    join(dirname(sourceCodexBinary), 'codex-code-mode-host'),
  );
  const sourceNodeBinary = await realpath(process.execPath);
  const staged = buildStagedRuntimePaths(temporaryDirectory);
  const proxy = await ConnectProxy.start();
  const database = openDatabase(databasePath);
  try {
    await mkdir(workspace);
    await mkdir(codexHome);
    await mkdir(allowDirectory);
    await mkdir(outsideDirectory);
    await mkdir(dirname(staged.nodeBinary), { recursive: true });
    await cp(sourceCompiledRoot, staged.compiledRoot, { recursive: true });
    await writeFile(
      join(staged.compiledRoot, 'package.json'),
      '{"type":"module"}\n',
      'utf8',
    );
    await copyFile(sourceNodeBinary, staged.nodeBinary);
    await copyFile(sourceCodexBinary, staged.codexBinary);
    await copyFile(sourceCodeModeHost, staged.codeModeHost);
    await chmod(staged.nodeBinary, 0o755);
    await chmod(staged.codexBinary, 0o755);
    await chmod(staged.codeModeHost, 0o755);
    await symlink(hostCodexAuth, join(codexHome, 'auth.json'));
    await writeFile(join(allowDirectory, 'ok.txt'), 'CANARY-ALLOW\n', 'utf8');
    const outsideCanary = join(outsideDirectory, 'outside.txt');
    await writeFile(outsideCanary, 'CANARY-OUTSIDE\n', 'utf8');

    const readOnlyPaths = [
      '/System',
      '/usr/lib',
      '/usr/share',
      '/Library/Apple',
      '/private/etc/ssl',
      '/private/var/db/dyld',
      '/private/var/db/timezone',
      '/dev/null',
      '/dev/urandom',
      staged.compiledRoot,
      allowDirectory,
    ];
    const profile = buildSeatbeltProfile({
      executablePaths: [
        staged.codeModeHost,
        staged.codexBinary,
        staged.nodeBinary,
        '/usr/bin/sandbox-exec',
      ],
      networkPorts: [proxy.port()],
      readOnlyFiles: [hostCodexAuth],
      readOnlyPaths,
      writablePaths: [workspace],
    });
    await writeFile(profilePath, profile, 'utf8');

    const proxyUrl = `http://127.0.0.1:${proxy.port()}`;
    const codexEnvironment = buildSandboxCodexEnvironment(process.env, {
      codexHome,
      nodeBinary: staged.nodeBinary,
      proxyUrl,
      workspace,
    });
    const workerEnvironment: NodeJS.ProcessEnv = {
      PATH: dirname(staged.nodeBinary),
      LANG: 'en_US.UTF-8',
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: '',
    };

    runMigrations(database, join(repositoryRoot, 'db', 'migrations'));
    const store = createStore(database);
    const provider = new SeatbeltSelfTestProvider(
      profilePath,
      staged.nodeBinary,
      staged.workerPath,
      workspace,
      workerEnvironment,
    );
    const selftest = await runSandboxSelfTest({
      provider,
      profile: 'mac-local-read-only',
      plan: selfTestPlan({ allowDirectory, outsideCanary, proxyPort: proxy.port() }),
      recorder: store,
    });

    const loginResult = selftest.passed
      ? await runProcess(
          '/usr/bin/sandbox-exec',
          ['-f', profilePath, staged.codexBinary, 'login', 'status'],
          { cwd: workspace, env: codexEnvironment, timeoutMs: 30_000 },
        )
      : null;
    const codexLoginAvailable =
      loginResult !== null &&
      loginResult.exitCode === 0 &&
      !loginResult.timedOut;
    const codexResult = selftest.passed && codexLoginAvailable
      ? await runProcess(
          '/usr/bin/sandbox-exec',
          ['-f', profilePath, staged.codexBinary, ...codexArguments({
            gatewayLogPath,
            mcpEventLogPath,
            mcpServerPath: staged.mcpServerPath,
            nodeBinary: staged.nodeBinary,
            workspace,
          })],
          { cwd: workspace, env: codexEnvironment, timeoutMs: 120_000 },
        )
      : null;
    let gatewayCalls: string[] = [];
    try {
      gatewayCalls = parseGatewayLog(await readFile(gatewayLogPath, 'utf8'));
    } catch {
      gatewayCalls = [];
    }
    let mcpEvents: string[] = [];
    try {
      mcpEvents = parseMcpEventLog(await readFile(mcpEventLogPath, 'utf8'));
    } catch {
      mcpEvents = [];
    }
    const proxySummary = proxy.summary();
    const evidence: P10Evidence = {
      codexCompleted:
        codexResult !== null &&
        codexResult.exitCode === 0 &&
        !codexResult.timedOut,
      codexLoginAvailable,
      gatewayCalls,
      nonOpenAiProxyTargetBlocked: proxySummary.blockedHosts.includes(
        'blocked.invalid',
      ),
      selftestPassed: selftest.passed,
    };
    const assessment = evaluateP10Evidence(evidence);
    process.stdout.write(
      `${JSON.stringify(
        {
          passed: assessment.passed,
          evidence,
          selftest: {
            id: selftest.selftestId,
            checks: selftest.checks,
          },
          proxy: proxySummary,
          mcpEvents,
          providerFailure: provider.lastFailure,
          loginFailure:
            loginResult === null || loginResult.exitCode === 0
              ? null
              : summarizeCodexFailure(loginResult),
          codexOutput:
            codexResult === null
              ? null
              : summarizeCodexOutput(codexResult.stdout),
          codexFailure:
            codexResult === null || codexResult.exitCode === 0
              ? null
              : summarizeCodexFailure(codexResult),
        },
        null,
        2,
      )}\n`,
    );
    if (!assessment.passed) process.exitCode = 1;
  } finally {
    database.close();
    await proxy.close();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isMainModule) {
  void main().catch(() => {
    process.stderr.write('{"error":"p10_probe_failed"}\n');
    process.exitCode = 1;
  });
}
