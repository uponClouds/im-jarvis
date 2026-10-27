import { posix } from 'node:path';

export interface SeatbeltProfileInput {
  runtimeRoot: string;
  executablePaths: readonly string[];
  readOnlyFiles: readonly string[];
  taskWorkspace: string;
  readAllow: readonly string[];
  ownerHome: string;
  protectedPaths: readonly string[];
  gatewayPort: number;
}

export type SeatbeltRealpath = (path: string) => Promise<string | null>;

const SYSTEM_RUNTIME_READ_PATHS = [
  '/Library/Apple',
  '/System',
  '/private/etc/ssl',
  '/private/var/db/dyld',
  '/private/var/db/timezone',
  '/usr/lib',
  '/usr/share',
] as const;

function assertSeatbeltPath(path: string): void {
  if (
    !path.startsWith('/') ||
    path.includes('\\') ||
    /[\r\n\0]/u.test(path) ||
    posix.normalize(path) !== path
  ) {
    throw new Error('invalid Seatbelt path');
  }
}

function seatbeltString(path: string): string {
  assertSeatbeltPath(path);
  return `"${path.replaceAll('"', '\\"')}"`;
}

function isWithin(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function pathsIntersect(left: string, right: string): boolean {
  return isWithin(left, right) || isWithin(right, left);
}

function uniqueSorted(paths: readonly string[]): string[] {
  return [...new Set(paths)].sort();
}

function validateProfileInput(input: SeatbeltProfileInput): void {
  if (
    !Number.isInteger(input.gatewayPort) ||
    input.gatewayPort < 1 ||
    input.gatewayPort > 65_535
  ) {
    throw new Error('invalid Seatbelt port');
  }

  const allPaths = [
    input.runtimeRoot,
    input.taskWorkspace,
    ...input.executablePaths,
    ...input.readOnlyFiles,
    ...input.readAllow,
    input.ownerHome,
    ...input.protectedPaths,
  ];
  for (const path of allPaths) assertSeatbeltPath(path);
  for (const path of input.readAllow) {
    if (path === '/' || path.split('/').filter(Boolean).length < 2) {
      throw new Error('invalid Seatbelt read root');
    }
  }
  if (pathsIntersect(input.runtimeRoot, input.taskWorkspace)) {
    throw new Error('runtime and task workspace must be separate');
  }
  for (const path of input.executablePaths) {
    if (!isWithin(input.runtimeRoot, path)) {
      throw new Error('executable is outside copied runtime');
    }
  }
  for (const path of input.readOnlyFiles) {
    if (
      !isWithin(input.runtimeRoot, path) &&
      !isWithin(input.taskWorkspace, path)
    ) {
      throw new Error('read-only file is outside disposable task roots');
    }
  }

  const readablePaths = [
    input.runtimeRoot,
    input.taskWorkspace,
    ...input.executablePaths,
    ...input.readOnlyFiles,
    ...input.readAllow,
  ];
  for (const readable of readablePaths) {
    if (readable === input.ownerHome || isWithin(readable, input.ownerHome)) {
      throw new Error('Seatbelt grant exposes owner home');
    }
    if (
      input.protectedPaths.some((protectedPath) =>
        pathsIntersect(readable, protectedPath),
      )
    ) {
      throw new Error('Seatbelt grant intersects protected path');
    }
  }
}

export function buildSeatbeltProfile(input: SeatbeltProfileInput): string {
  validateProfileInput(input);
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
    '; reason: system runtime reads only',
  ];

  for (const path of SYSTEM_RUNTIME_READ_PATHS) {
    rules.push(`(allow file-read* (subpath ${seatbeltString(path)}))`);
  }

  rules.push('; reason: metadata traversal only for configured paths');
  for (const path of uniqueSorted([
    input.runtimeRoot,
    input.taskWorkspace,
    ...input.executablePaths,
    ...input.readOnlyFiles,
  ])) {
    rules.push(
      `(allow file-read-metadata file-test-existence (path-ancestors ${seatbeltString(path)}))`,
    );
  }

  rules.push('; reason: copied runtime and explicit read_allow roots only');
  rules.push(
    `(allow file-read* (subpath ${seatbeltString(input.runtimeRoot)}))`,
  );
  for (const path of uniqueSorted(input.readAllow)) {
    rules.push(
      `(allow file-read* file-test-existence (literal ${seatbeltString(path)}) (subpath ${seatbeltString(path)}))`,
    );
  }

  rules.push('; reason: exact copied login artifacts only');
  for (const path of uniqueSorted(input.readOnlyFiles)) {
    rules.push(
      `(allow file-read* file-test-existence (literal ${seatbeltString(path)}))`,
    );
  }

  rules.push('; reason: disposable task workspace only');
  rules.push(
    `(allow file-read* (subpath ${seatbeltString(input.taskWorkspace)}))`,
  );
  rules.push(
    `(allow file-write* (subpath ${seatbeltString(input.taskWorkspace)}))`,
  );

  rules.push('; reason: exact staged executables only');
  for (const path of uniqueSorted(input.executablePaths)) {
    rules.push(`(allow process-exec (literal ${seatbeltString(path)}))`);
    rules.push(
      `(allow file-map-executable (literal ${seatbeltString(path)}))`,
    );
  }

  rules.push('; reason: random loopback gateway port only');
  rules.push(
    `(allow network-outbound (remote ip "localhost:${input.gatewayPort}"))`,
  );
  return `${rules.join('\n')}\n`;
}

async function resolvePath(
  path: string,
  realpath: SeatbeltRealpath,
): Promise<string> {
  let resolved: string | null;
  try {
    resolved = await realpath(path);
  } catch {
    throw new Error('Seatbelt path resolution failed');
  }
  if (resolved === null) throw new Error('Seatbelt path does not exist');
  assertSeatbeltPath(resolved);
  return resolved;
}

export async function validateSeatbeltProfileInput(
  input: SeatbeltProfileInput,
  realpath: SeatbeltRealpath,
): Promise<SeatbeltProfileInput> {
  validateProfileInput(input);
  const runtimeRoot = await resolvePath(input.runtimeRoot, realpath);
  const taskWorkspace = await resolvePath(input.taskWorkspace, realpath);
  if (!isWithin(input.runtimeRoot, runtimeRoot)) {
    throw new Error('runtime realpath escapes configured root');
  }
  if (!isWithin(input.taskWorkspace, taskWorkspace)) {
    throw new Error('workspace realpath escapes configured root');
  }

  for (const path of input.readAllow) {
    const resolved = await resolvePath(path, realpath);
    if (!isWithin(path, resolved)) {
      throw new Error('read_allow realpath escapes configured root');
    }
  }
  for (const path of input.executablePaths) {
    const resolved = await resolvePath(path, realpath);
    if (!isWithin(runtimeRoot, resolved)) {
      throw new Error('executable realpath escapes copied runtime');
    }
  }
  for (const path of input.readOnlyFiles) {
    const resolved = await resolvePath(path, realpath);
    if (!isWithin(runtimeRoot, resolved) && !isWithin(taskWorkspace, resolved)) {
      throw new Error('read-only file realpath escapes disposable roots');
    }
  }
  return input;
}
