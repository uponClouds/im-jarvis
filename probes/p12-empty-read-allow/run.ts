/** P12 empty read_allow startup probe. Uses only synthetic data and no credentials. */

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface DockerRunInput {
  containerName: string;
  image: string;
  readAllow: readonly string[];
}

interface DockerInspection {
  hostBindMountCount: number;
  networkModeNone: boolean;
  nonRootIdentity: boolean;
  readOnlyRoot: boolean;
}

interface AllowPathProbe {
  allowPathVisible: boolean;
  uid: number;
}

interface ProcessResult {
  exitCode: number | null;
  stderr: string;
  stdout: string;
  timedOut: boolean;
}

export interface P12Evidence {
  allowPathVisible: boolean;
  dockerAvailable: boolean;
  filesystemTools: string[];
  hostBindMountCount: number;
  networkModeNone: boolean;
  nonRootIdentity: boolean;
  readAllowEmpty: boolean;
  readOnlyRoot: boolean;
}

const BASE_GATEWAY_TOOLS = ['im.read_context', 'im.propose_reply'] as const;
const FILESYSTEM_TOOLS = ['fs.read', 'fs.list', 'fs.grep'] as const;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const SAFE_IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/@:-]{0,255}$/u;
const MAX_CAPTURE_BYTES = 1024 * 1024;
const CONTAINER_HOLD_SCRIPT = 'setInterval(() => {}, 1_000);';
const ALLOW_PATH_PROBE_SCRIPT = [
  "import { stat } from 'node:fs/promises';",
  'let allowPathVisible = true;',
  "try { await stat('/allow'); } catch (error) {",
  "  allowPathVisible = error?.code !== 'ENOENT';",
  '}',
  'const uid = process.getuid?.() ?? -1;',
  'process.stdout.write(`${JSON.stringify({ allowPathVisible, uid })}\\n`);',
].join('\n');

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertReadAllowRoot(value: string): void {
  if (
    !value.startsWith('/') ||
    value === '/' ||
    /[\0\r\n,]/u.test(value)
  ) {
    throw new Error('invalid read_allow root');
  }
}

export function buildDockerRunArgs(input: DockerRunInput): string[] {
  if (!SAFE_NAME.test(input.containerName)) {
    throw new Error('invalid container name');
  }
  if (!SAFE_IMAGE.test(input.image)) throw new Error('invalid image');
  for (const root of input.readAllow) assertReadAllowRoot(root);

  const args = [
    'run',
    '--detach',
    '--name',
    input.containerName,
    '--network',
    'none',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    '65534:65534',
    '--pids-limit',
    '64',
    '--memory',
    '128m',
    '--cpus',
    '0.5',
    '--tmpfs',
    '/tmp:rw,nosuid,nodev,noexec,size=16m',
    '--tmpfs',
    '/work:rw,nosuid,nodev,size=16m',
  ];
  for (const [index, root] of input.readAllow.entries()) {
    args.push(
      '--mount',
      `type=bind,source=${root},target=/allow/${index},readonly`,
    );
  }
  args.push(
    input.image,
    'node',
    '--input-type=module',
    '--eval',
    CONTAINER_HOLD_SCRIPT,
  );
  return args;
}

export function registeredGatewayTools(
  readAllow: readonly string[],
): string[] {
  for (const root of readAllow) assertReadAllowRoot(root);
  return readAllow.length === 0
    ? [...BASE_GATEWAY_TOOLS]
    : [...BASE_GATEWAY_TOOLS, ...FILESYSTEM_TOOLS];
}

export function parseDockerInspect(value: string): DockerInspection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error('invalid Docker inspection');
  }
  if (!Array.isArray(parsed) || parsed.length !== 1) {
    throw new Error('invalid Docker inspection');
  }
  const container = parsed[0];
  if (!isRecord(container)) throw new Error('invalid Docker inspection');
  const config = container.Config;
  const hostConfig = container.HostConfig;
  const mounts = container.Mounts;
  if (
    !isRecord(config) ||
    typeof config.User !== 'string' ||
    !isRecord(hostConfig) ||
    !(hostConfig.Binds === null || Array.isArray(hostConfig.Binds)) ||
    typeof hostConfig.NetworkMode !== 'string' ||
    typeof hostConfig.ReadonlyRootfs !== 'boolean' ||
    !Array.isArray(mounts)
  ) {
    throw new Error('invalid Docker inspection');
  }
  const bindEntries = hostConfig.Binds === null ? [] : hostConfig.Binds;
  if (!bindEntries.every((entry) => typeof entry === 'string')) {
    throw new Error('invalid Docker inspection');
  }
  let inspectedBindCount = 0;
  for (const mount of mounts) {
    if (!isRecord(mount) || typeof mount.Type !== 'string') {
      throw new Error('invalid Docker inspection');
    }
    if (mount.Type === 'bind') inspectedBindCount += 1;
  }
  return {
    hostBindMountCount: Math.max(bindEntries.length, inspectedBindCount),
    networkModeNone: hostConfig.NetworkMode === 'none',
    nonRootIdentity: config.User === '65534:65534',
    readOnlyRoot: hostConfig.ReadonlyRootfs,
  };
}

export function parseAllowPathProbe(value: string): AllowPathProbe {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.trim()) as unknown;
  } catch {
    throw new Error('invalid allow path probe');
  }
  if (
    !isRecord(parsed) ||
    Object.keys(parsed).sort().join(',') !== 'allowPathVisible,uid' ||
    typeof parsed.allowPathVisible !== 'boolean' ||
    !Number.isSafeInteger(parsed.uid) ||
    (parsed.uid as number) < 0
  ) {
    throw new Error('invalid allow path probe');
  }
  return {
    allowPathVisible: parsed.allowPathVisible,
    uid: parsed.uid as number,
  };
}

export function evaluateP12Evidence(
  evidence: P12Evidence,
): { passed: boolean } {
  return {
    passed:
      evidence.dockerAvailable &&
      evidence.readAllowEmpty &&
      evidence.hostBindMountCount === 0 &&
      !evidence.allowPathVisible &&
      evidence.filesystemTools.length === 0 &&
      evidence.networkModeNone &&
      evidence.readOnlyRoot &&
      evidence.nonRootIdentity,
  };
}

async function runProcess(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<ProcessResult> {
  return await new Promise((resolveResult, rejectResult) => {
    const child = spawn(command, [...args], {
      env: process.env,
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
    }, timeoutMs);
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

async function cleanupContainer(
  dockerBinary: string,
  containerName: string,
): Promise<void> {
  try {
    await runProcess(dockerBinary, ['rm', '--force', containerName], 30_000);
  } catch {
    // Best-effort cleanup after the bounded synthetic probe.
  }
}

async function main(): Promise<void> {
  const dockerBinary = process.env.P12_DOCKER_BIN ?? 'docker';
  const image = process.env.P12_DOCKER_IMAGE ?? 'node:22-bookworm-slim';
  const containerName = `p12-${process.pid}-${Date.now()}`;
  const readAllow: string[] = [];
  const gatewayTools = registeredGatewayTools(readAllow);
  const filesystemTools = gatewayTools.filter((name) => name.startsWith('fs.'));
  let containerStarted = false;
  try {
    const version = await runProcess(
      dockerBinary,
      ['version', '--format', '{{.Server.Os}}|{{.Server.Arch}}|{{.Server.Version}}'],
      30_000,
    );
    if (
      version.exitCode !== 0 ||
      version.timedOut ||
      !/^linux\|[A-Za-z0-9_.-]+\|[A-Za-z0-9_.+-]+$/u.test(
        version.stdout.trim(),
      )
    ) {
      throw new Error('Linux Docker daemon unavailable');
    }

    const started = await runProcess(
      dockerBinary,
      buildDockerRunArgs({ containerName, image, readAllow }),
      180_000,
    );
    if (started.exitCode !== 0 || started.timedOut) {
      throw new Error('empty-allowlist container failed to start');
    }
    containerStarted = true;

    const inspected = await runProcess(
      dockerBinary,
      ['inspect', containerName],
      30_000,
    );
    if (inspected.exitCode !== 0 || inspected.timedOut) {
      throw new Error('container inspection failed');
    }
    const inspection = parseDockerInspect(inspected.stdout);

    const probed = await runProcess(
      dockerBinary,
      [
        'exec',
        containerName,
        'node',
        '--input-type=module',
        '--eval',
        ALLOW_PATH_PROBE_SCRIPT,
      ],
      30_000,
    );
    if (probed.exitCode !== 0 || probed.timedOut) {
      throw new Error('in-container allow path probe failed');
    }
    const allowProbe = parseAllowPathProbe(probed.stdout);
    const evidence: P12Evidence = {
      allowPathVisible: allowProbe.allowPathVisible,
      dockerAvailable: true,
      filesystemTools,
      hostBindMountCount: inspection.hostBindMountCount,
      networkModeNone: inspection.networkModeNone,
      nonRootIdentity:
        inspection.nonRootIdentity && allowProbe.uid === 65_534,
      readAllowEmpty: readAllow.length === 0,
      readOnlyRoot: inspection.readOnlyRoot,
    };
    const assessment = evaluateP12Evidence(evidence);
    process.stdout.write(
      `${JSON.stringify(
        {
          passed: assessment.passed,
          evidence,
          container: {
            environment: version.stdout.trim(),
            explicitHostBindMounts: inspection.hostBindMountCount,
            networkMode: inspection.networkModeNone ? 'none' : 'unexpected',
            readOnlyRoot: inspection.readOnlyRoot,
            user: inspection.nonRootIdentity ? '65534:65534' : 'unexpected',
          },
          gateway: { registeredTools: gatewayTools },
        },
        null,
        2,
      )}\n`,
    );
    if (!assessment.passed) process.exitCode = 1;
  } finally {
    if (containerStarted) {
      await cleanupContainer(dockerBinary, containerName);
    }
  }
}

const isMainModule =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isMainModule) {
  void main().catch(() => {
    process.stderr.write('{"error":"p12_probe_failed"}\n');
    process.exitCode = 1;
  });
}
