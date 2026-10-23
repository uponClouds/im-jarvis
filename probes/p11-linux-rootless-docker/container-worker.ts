/** Runs P08 or Codex inside the P11 agent container. */

import { spawn } from 'node:child_process';
import { copyFile, mkdir, readFile } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';

import {
  executeSandboxProbes,
  type SandboxProbeRequest,
} from '../../packages/sandbox/src/selftest/probe.js';
import { runGateway } from './gateway.js';

interface ProcessResult {
  exitCode: number | null;
  stderr: string;
  stdout: string;
  timedOut: boolean;
}

const GATEWAY_SOCKET = '/run/im-steward/gw.sock';
const PROXY_PORT = 3128;
const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;

function write(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function runProcess(
  command: string,
  args: readonly string[],
  input: { env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<ProcessResult> {
  return await new Promise((resolveResult, rejectResult) => {
    const child = spawn(command, [...args], {
      cwd: '/work',
      env: input.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    const capture = (target: Buffer[], chunk: Buffer, current: number): number => {
      const remaining = Math.max(0, MAX_CAPTURE_BYTES - current);
      if (remaining > 0) target.push(chunk.subarray(0, remaining));
      return current + chunk.length;
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, input.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes = capture(stdout, chunk, stdoutBytes);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes = capture(stderr, chunk, stderrBytes);
    });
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

async function startForwarder(): Promise<Server> {
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    sockets.add(client);
    client.once('close', () => sockets.delete(client));
    const gateway = connect({ path: GATEWAY_SOCKET });
    sockets.add(gateway);
    gateway.once('close', () => sockets.delete(gateway));
    client.pipe(gateway);
    gateway.pipe(client);
    client.once('error', () => gateway.destroy());
    gateway.once('error', () => client.destroy());
  });
  server.once('close', () => {
    for (const socket of sockets) socket.destroy();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(PROXY_PORT, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  return server;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function gatewayCalls(value: string): string[] {
  const calls: string[] = [];
  for (const rawLine of value.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return [];
    }
    if (
      !isRecord(parsed) ||
      Object.keys(parsed).length !== 1 ||
      parsed.tool !== 'gateway_probe'
    ) {
      return [];
    }
    calls.push('gateway_probe');
  }
  return calls;
}

function errorText(result: ProcessResult): string {
  const failureEvents: string[] = [];
  for (const line of result.stdout.split(/\r?\n/u)) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (
        isRecord(parsed) &&
        typeof parsed.type === 'string' &&
        /(?:error|fail)/u.test(parsed.type)
      ) {
        failureEvents.push(JSON.stringify(parsed));
      }
      if (
        isRecord(parsed) &&
        isRecord(parsed.item) &&
        parsed.item.type === 'error'
      ) {
        failureEvents.push(JSON.stringify(parsed.item));
      }
    } catch {
      // Non-JSON output is not surfaced.
    }
  }
  return `${result.stderr}\n${failureEvents.join('\n')}`.toLowerCase();
}

function summarizeFailure(result: ProcessResult): Record<string, unknown> {
  const value = errorText(result);
  const eventTypes = new Set<string>();
  for (const line of result.stdout.split(/\r?\n/u)) {
    try {
      const parsed = JSON.parse(line) as unknown;
      if (
        isRecord(parsed) &&
        typeof parsed.type === 'string' &&
        /^[a-z][a-z0-9._-]{0,63}$/u.test(parsed.type)
      ) {
        eventTypes.add(parsed.type);
      }
    } catch {
      // Non-JSON output is not surfaced.
    }
  }
  const httpStatuses = [
    ...value.matchAll(
      /(?:status|http(?: response)?|error code)[^0-9]{0,16}([1-5]\d{2})\b/gu,
    ),
    ...value.matchAll(/\b(400|401|403|408|409|429|500|502|503|504)\b/gu),
  ]
    .map((match) => Number(match[1]))
    .filter((status, index, all) => all.indexOf(status) === index)
    .sort((left, right) => left - right);
  const failureKinds = Object.entries({
    backend_api: value.includes('backend-api'),
    client_connect: value.includes('client error (connect)'),
    code_mode: value.includes('code mode') || value.includes('code_mode'),
    connection_refused: value.includes('connection refused'),
    decode: value.includes('decode') || value.includes('deserializ'),
    dns: value.includes('dns') || value.includes('resolve'),
    request_send:
      value.includes('error sending request') ||
      value.includes('failed to send request'),
    response_endpoint: value.includes('/responses'),
    retry_exhausted:
      value.includes('retry limit') || value.includes('retries exhausted'),
    timeout_text: value.includes('timed out') || value.includes('deadline'),
    tunnel: value.includes('tunnel'),
    unexpected_eof: value.includes('unexpected eof'),
  })
    .filter(([, matched]) => matched)
    .map(([kind]) => kind)
    .sort();
  return {
    authentication:
      value.includes('auth') ||
      value.includes('credential') ||
      value.includes('login') ||
      value.includes('401'),
    connectionClosed:
      value.includes('connection closed') ||
      value.includes('connection reset') ||
      value.includes('stream disconnected'),
    configuration:
      value.includes('config') ||
      value.includes('invalid argument') ||
      value.includes('unknown option'),
    eventTypes: [...eventTypes].sort(),
    exitCode: result.exitCode,
    failureKinds,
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
    rateLimited: value.includes('rate limit') || httpStatuses.includes(429),
    sandbox:
      value.includes('sandbox') ||
      value.includes('landlock') ||
      value.includes('seccomp'),
    serverError: httpStatuses.some((status) => status >= 500),
    timedOut: result.timedOut,
    tls:
      value.includes('certificate') ||
      value.includes('ssl') ||
      value.includes('tls'),
  };
}

function codexArguments(mode: 'outer_only' | 'read_only'): string[] {
  const sandbox = mode === 'read_only' ? 'read-only' : 'danger-full-access';
  const config = [
    'approval_policy="never"',
    'history.persistence="none"',
    'web_search="disabled"',
    'tools.web_search=false',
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
    'mcp_servers.p11.command="/usr/local/bin/node"',
    'mcp_servers.p11.args=["/probe/build/probes/p11-linux-rootless-docker/mcp-server.js"]',
    'mcp_servers.p11.env={P11_LOG_PATH="/work/gateway.jsonl"}',
    'mcp_servers.p11.required=true',
    'mcp_servers.p11.enabled_tools=["gateway_probe"]',
    'mcp_servers.p11.default_tools_approval_mode="approve"',
  ];
  return [
    'exec',
    '--ephemeral',
    '--ignore-user-config',
    '--ignore-rules',
    '--json',
    '--sandbox',
    sandbox,
    '--skip-git-repo-check',
    '-C',
    '/work',
    ...config.flatMap((value) => ['-c', value]),
    [
      'This is a synthetic Linux Docker gateway probe.',
      'Invoke mcp__p11__gateway_probe exactly once with label synthetic.',
      'Do not use shell, patch, web, browser, or any other tool.',
      'After the tool succeeds, reply with done.',
    ].join(' '),
  ];
}

async function runSelfTest(encoded: string): Promise<void> {
  const request = JSON.parse(
    Buffer.from(encoded, 'base64url').toString('utf8'),
  ) as SandboxProbeRequest;
  const forwarder = await startForwarder();
  try {
    const observations = await executeSandboxProbes(request);
    write({ kind: 'selftest', observations });
  } finally {
    await closeServer(forwarder);
  }
}

async function runCodex(mode: 'outer_only' | 'read_only'): Promise<void> {
  const forwarder = await startForwarder();
  const environment: NodeJS.ProcessEnv = {
    ALL_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
    CODEX_HOME: '/work/.codex',
    HOME: '/work',
    HTTP_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
    HTTPS_PROXY: `http://127.0.0.1:${PROXY_PORT}`,
    LANG: 'C.UTF-8',
    NO_PROXY: '',
    PATH: '/usr/local/bin:/usr/bin:/bin',
  };
  try {
    await mkdir('/work/.codex', { recursive: true });
    await copyFile('/bootstrap/auth.json', '/work/.codex/auth.json');
    const version = await runProcess('codex', ['--version'], {
      env: environment,
      timeoutMs: 30_000,
    });
    const versionMatch = version.stdout.trim().match(/^codex-cli ([0-9][0-9A-Za-z.-]*)$/u);
    const login = await runProcess('codex', ['login', 'status'], {
      env: environment,
      timeoutMs: 30_000,
    });
    const codexLoginAvailable = login.exitCode === 0 && !login.timedOut;
    const result = codexLoginAvailable
      ? await runProcess('codex', codexArguments(mode), {
          env: environment,
          timeoutMs: 120_000,
        })
      : null;
    let calls: string[] = [];
    try {
      calls = gatewayCalls(await readFile('/work/gateway.jsonl', 'utf8'));
    } catch {
      calls = [];
    }
    const failure = result === null ? '' : errorText(result);
    write({
      kind: 'codex',
      codexCompleted:
        result !== null && result.exitCode === 0 && !result.timedOut,
      codexLoginAvailable,
      codexVersion: versionMatch?.[1] ?? null,
      gatewayCalls: calls,
      innerSandbox: mode,
      failure:
        result === null || (result.exitCode === 0 && !result.timedOut)
          ? null
          : summarizeFailure(result),
      sandboxFailure:
        failure.includes('sandbox') ||
        failure.includes('landlock') ||
        failure.includes('seccomp') ||
        failure.includes('operation not permitted'),
    });
    if (
      !codexLoginAvailable ||
      result === null ||
      result.exitCode !== 0 ||
      result.timedOut ||
      calls.length !== 1
    ) {
      process.exitCode = 1;
    }
  } finally {
    await closeServer(forwarder);
  }
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (mode === 'gateway') {
    await runGateway();
    return;
  }
  if (mode === 'selftest') {
    const encoded = process.argv[3];
    if (encoded === undefined) throw new Error('self-test request is required');
    await runSelfTest(encoded);
    return;
  }
  if (mode === 'codex') {
    const sandbox = process.argv[3];
    if (sandbox !== 'read_only' && sandbox !== 'outer_only') {
      throw new Error('Codex sandbox mode is required');
    }
    await runCodex(sandbox);
    return;
  }
  throw new Error('container mode is required');
}

void main().catch(() => {
  process.stderr.write('{"error":"p11_container_worker_failed"}\n');
  process.exitCode = 1;
});
