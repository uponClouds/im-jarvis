import { posix } from 'node:path';

/**
 * macOS Seatbelt profile for one worker run. Default deny; adapted from the v1
 * profile that passed probes P08/P09/P10 (outer Seatbelt + Codex read-only).
 */
export interface SeatbeltProfileInput {
  /** Copied executables and scripts; readable, nothing else of ours is. */
  runtimeRoot: string;
  /** Disposable per-task directory; the only writable place. */
  taskWorkspace: string;
  /** Exact files inside the two roots above that may be executed. */
  executables: readonly string[];
  ownerHome: string;
  /** Never readable, even if a root above would include them. */
  protectedPaths: readonly string[];
  /** Loopback ports the worker may connect to (egress proxy, hub MCP). */
  loopbackPorts: readonly number[];
  /** Owner-trusted runs only: extra tool directories, read and execute (e.g. /opt/homebrew). */
  toolPaths?: readonly string[];
}

const systemReadPaths = [
  '/Library/Apple',
  '/System',
  '/private/etc/ssl',
  '/private/var/db/dyld',
  '/private/var/db/timezone',
  '/usr/lib',
  '/usr/share',
] as const;

/** System binaries a shell-enabled worker may run; still bound by this profile. */
const systemExecPaths = ['/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/libexec'] as const;

/**
 * Apple's Command Line Tools (git, python3, make, clang). /usr/bin/git is only an
 * xcrun stub that needs a writable system cache, so the sandbox PATH points here.
 */
export const commandLineToolsRoot = '/Library/Developer/CommandLineTools';
export const commandLineToolsBin = `${commandLineToolsRoot}/usr/bin`;

export function assertProfilePath(path: string): void {
  if (!path.startsWith('/') || path.includes('\\') || /[\r\n\0"]/u.test(path) || posix.normalize(path) !== path) {
    throw new Error('invalid Seatbelt path');
  }
}

function quote(path: string): string {
  assertProfilePath(path);
  return `"${path}"`;
}

export function isWithin(root: string, path: string): boolean {
  if (root === '/') return path.startsWith('/');
  return path === root || path.startsWith(`${root}/`);
}

function intersects(a: string, b: string): boolean {
  return isWithin(a, b) || isWithin(b, a);
}

export function validateProfileInput(input: SeatbeltProfileInput): void {
  for (const path of [input.runtimeRoot, input.taskWorkspace, ...input.executables, input.ownerHome, ...input.protectedPaths]) {
    assertProfilePath(path);
  }
  if (input.loopbackPorts.length === 0 || input.loopbackPorts.some((port) => !Number.isInteger(port) || port < 1 || port > 65_535)) {
    throw new Error('invalid Seatbelt port');
  }
  if (intersects(input.runtimeRoot, input.taskWorkspace)) throw new Error('runtime and workspace must be separate');
  for (const path of input.executables) {
    if (!isWithin(input.runtimeRoot, path)) throw new Error('executable is outside the copied runtime');
  }
  for (const path of input.toolPaths ?? []) {
    assertProfilePath(path);
    if (isWithin(path, input.ownerHome) || isWithin(input.ownerHome, path)) throw new Error('tool path overlaps the owner home');
    if (input.protectedPaths.some((protectedPath) => intersects(path, protectedPath))) throw new Error('tool path intersects a protected path');
    if (intersects(path, input.runtimeRoot) || intersects(path, input.taskWorkspace)) throw new Error('tool path overlaps the sandbox roots');
  }
  for (const readable of [input.runtimeRoot, input.taskWorkspace]) {
    if (isWithin(readable, input.ownerHome) || isWithin(input.ownerHome, readable)) {
      throw new Error('Seatbelt grant overlaps the owner home');
    }
    if (input.protectedPaths.some((path) => intersects(readable, path))) {
      throw new Error('Seatbelt grant intersects a protected path');
    }
  }
}

export function buildSeatbeltProfile(input: SeatbeltProfileInput): string {
  validateProfileInput(input);
  const rules = [
    '(version 1)',
    '(deny default)',
    '; macOS and language runtime startup',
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
    '(allow file-read* file-test-existence file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty"))',
    '(allow file-read-data file-test-existence file-write-data (subpath "/dev/fd"))',
    '(allow file-read-metadata (literal "/dev") (regex "^/dev/.*$"))',
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.SecurityServer") (global-name "com.apple.TrustEvaluationAgent") (global-name "com.apple.analyticsd") (global-name "com.apple.logd") (global-name "com.apple.logd.events") (global-name "com.apple.secinitd") (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent"))',
    '(allow network-outbound (literal "/private/var/run/syslog"))',
    '; system runtime reads',
    ...systemReadPaths.map((path) => `(allow file-read* (subpath ${quote(path)}))`),
    '; system binaries for the worker shell (reads limited by this profile)',
    ...systemExecPaths.map((path) => `(allow file-read* process-exec file-map-executable (subpath ${quote(path)}))`),
    '; /bin/sh and xcode-select read these links to pick their implementation',
    '(allow file-read* (literal "/private/var/select/sh") (literal "/private/var/select/developer_dir"))',
    '; Command Line Tools, read and execute only',
    `(allow file-read* process-exec file-map-executable (subpath ${quote(commandLineToolsRoot)}))`,
    ...((input.toolPaths ?? []).length === 0 ? [] : ['; owner-trusted tool directories, read and execute only']),
    ...[...new Set(input.toolPaths ?? [])].sort().map((path) => `(allow file-read* process-exec file-map-executable (subpath ${quote(path)}))`),
    '; metadata traversal to our roots only',
    ...[input.runtimeRoot, input.taskWorkspace].sort().map((path) => `(allow file-read-metadata file-test-existence (path-ancestors ${quote(path)}))`),
    '; copied runtime, read-only',
    `(allow file-read* (subpath ${quote(input.runtimeRoot)}))`,
    '; disposable task workspace',
    `(allow file-read* file-write* (subpath ${quote(input.taskWorkspace)}))`,
    '; staged executables',
    ...[...new Set(input.executables)].sort().flatMap((path) => [
      `(allow process-exec (literal ${quote(path)}))`,
      `(allow file-map-executable (literal ${quote(path)}))`,
    ]),
    '; loopback ports only (egress proxy, hub)',
    ...[...new Set(input.loopbackPorts)].sort((a, b) => a - b).map((port) => `(allow network-outbound (remote ip "localhost:${port}"))`),
    '; protected paths stay invisible even if a rule above matched',
    ...input.protectedPaths.map((path) => `(deny file-read* file-write* file-test-existence (subpath ${quote(path)}))`),
    `(deny file-read-data file-write* (subpath ${quote(input.ownerHome)}))`,
  ];
  return `${rules.join('\n')}\n`;
}
