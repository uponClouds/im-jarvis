/**
 * 运行者：OWNER
 * 凭据：显式提供独立 Codex 登录文件；代理只记录 CONNECT hostname。
 */
import { spawn, type SpawnOptions } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import {
  access,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  rm,
} from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import {
  BlockList,
  connect,
  isIP,
  type Socket,
} from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
import { pathToFileURL } from 'node:url';

export interface ConnectTarget {
  host: string;
  port: 443;
}

export interface P21Evidence {
  observeConversationSucceeded: boolean;
  whitelistConversationSucceeded: boolean;
  observedHosts: string[];
  blockedHosts: string[];
  fakeIpCompatibilityEnabled: boolean;
  proxyBypassDetected: boolean;
  temporaryHomeCleaned: boolean;
}

export type P21Verdict =
  | { passed: true }
  | { passed: false; failures: string[] };

export function parseConnectTarget(authority: string): ConnectTarget {
  if (
    authority.includes('/') ||
    authority.includes('?') ||
    authority.includes('#') ||
    authority.includes('@')
  ) {
    throw new Error('CONNECT target rejected');
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${authority}`);
  } catch {
    throw new Error('CONNECT target rejected');
  }
  const host = parsed.hostname.toLowerCase();
  const port = Number(parsed.port || '80');
  const labels = host.split('.');
  if (
    port !== 443 ||
    isIP(host) !== 0 ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.length > 253 ||
    labels.length < 2 ||
    labels.some(
      (label) =>
        label.length === 0 ||
        label.length > 63 ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(label),
    )
  ) {
    throw new Error('CONNECT target rejected');
  }
  return { host, port: 443 };
}

export class DomainPolicy {
  private mode: 'observe' | 'whitelist' = 'observe';
  private readonly observed = new Set<string>();
  private readonly allowlist = new Set<string>();
  private readonly blocked = new Set<string>();

  allows(host: string): boolean {
    const normalized = host.toLowerCase();
    if (this.mode === 'observe') {
      this.observed.add(normalized);
      return true;
    }
    if (this.allowlist.has(normalized)) return true;
    this.blocked.add(normalized);
    return false;
  }

  reject(host: string): void {
    this.blocked.add(host.toLowerCase());
  }

  enableWhitelist(): void {
    this.allowlist.clear();
    for (const host of this.observed) this.allowlist.add(host);
    this.mode = 'whitelist';
  }

  observedHosts(): string[] {
    return [...this.observed].sort();
  }

  blockedHosts(): string[] {
    return [...this.blocked].sort();
  }
}

export function buildCodexEnvironment(
  codexHome: string,
  userHome: string,
  proxyUrl: string,
  path: string | undefined,
): NodeJS.ProcessEnv {
  return {
    ALL_PROXY: proxyUrl,
    CODEX_HOME: codexHome,
    HOME: userHome,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    LANG: 'en_US.UTF-8',
    NO_PROXY: '127.0.0.1,localhost',
    PATH: path,
    all_proxy: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    no_proxy: '127.0.0.1,localhost',
  };
}

export function buildCodexArgs(): string[] {
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--ignore-user-config',
    '--skip-git-repo-check',
    '--sandbox',
    'read-only',
    'Return exactly the text synthetic-ok. Do not use tools.',
  ];
}

export function buildCodexSpawnOptions(
  cwd: string,
  env: NodeJS.ProcessEnv,
): SpawnOptions {
  return {
    cwd,
    env,
    shell: false,
    stdio: ['ignore', 'ignore', 'ignore'],
    timeout: 120_000,
  };
}

export function evaluateP21(evidence: P21Evidence): P21Verdict {
  const failures: string[] = [];
  if (!evidence.observeConversationSucceeded) {
    failures.push('observe-mode conversation failed');
  }
  if (evidence.observedHosts.length === 0) {
    failures.push('no CONNECT hostnames were observed');
  }
  if (!evidence.whitelistConversationSucceeded) {
    failures.push('whitelist-mode conversation failed');
  }
  if (evidence.proxyBypassDetected) failures.push('proxy bypass detected');
  if (!evidence.temporaryHomeCleaned) failures.push('temporary home was not cleaned');
  return failures.length === 0 ? { passed: true } : { passed: false, failures };
}

function privateAddressBlockList(): BlockList {
  const list = new BlockList();
  list.addSubnet('0.0.0.0', 8, 'ipv4');
  list.addSubnet('10.0.0.0', 8, 'ipv4');
  list.addSubnet('100.64.0.0', 10, 'ipv4');
  list.addSubnet('127.0.0.0', 8, 'ipv4');
  list.addSubnet('169.254.0.0', 16, 'ipv4');
  list.addSubnet('172.16.0.0', 12, 'ipv4');
  list.addSubnet('192.0.0.0', 24, 'ipv4');
  list.addSubnet('192.0.2.0', 24, 'ipv4');
  list.addSubnet('192.168.0.0', 16, 'ipv4');
  list.addSubnet('198.18.0.0', 15, 'ipv4');
  list.addSubnet('198.51.100.0', 24, 'ipv4');
  list.addSubnet('203.0.113.0', 24, 'ipv4');
  list.addSubnet('224.0.0.0', 4, 'ipv4');
  list.addSubnet('240.0.0.0', 4, 'ipv4');
  list.addSubnet('::', 128, 'ipv6');
  list.addSubnet('::1', 128, 'ipv6');
  list.addSubnet('fc00::', 7, 'ipv6');
  list.addSubnet('fe80::', 10, 'ipv6');
  list.addSubnet('ff00::', 8, 'ipv6');
  list.addSubnet('2001:db8::', 32, 'ipv6');
  return list;
}

const privateAddresses = privateAddressBlockList();

const fakeIpAddresses = new BlockList();
fakeIpAddresses.addSubnet('198.18.0.0', 15, 'ipv4');

export function protectSocket(socket: Socket): void {
  socket.on('error', () => socket.destroy());
}

export function resolvedAddressAllowed(
  address: string,
  family: 4 | 6,
  allowFakeIp: boolean,
): boolean {
  const familyName = family === 4 ? 'ipv4' : 'ipv6';
  if (!privateAddresses.check(address, familyName)) return true;
  return allowFakeIp && fakeIpAddresses.check(address, familyName);
}

async function publicAddress(
  host: string,
  allowFakeIp: boolean,
): Promise<{ address: string; family: 4 | 6 }> {
  const addresses = await lookup(host, { all: true, verbatim: true });
  const selected = addresses.find(
    (item) =>
      (item.family === 4 || item.family === 6) &&
      resolvedAddressAllowed(item.address, item.family, allowFakeIp),
  );
  if (selected === undefined) throw new Error('hostname resolved only to blocked addresses');
  if (selected.family !== 4 && selected.family !== 6) {
    throw new Error('hostname resolved to an unsupported address family');
  }
  return { address: selected.address, family: selected.family };
}

class ConnectProxy {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private started = false;

  constructor(
    private readonly policy: DomainPolicy,
    private readonly allowFakeIp: boolean,
  ) {
    this.server = createServer((_request, response) => {
      response.writeHead(405, { Connection: 'close' });
      response.end();
    });
    this.server.on('connect', (request, clientSocket, head) => {
      void this.handleConnect(request.url, clientSocket, head);
    });
    this.server.on('connection', (socket) => this.track(socket));
  }

  async start(): Promise<string> {
    await new Promise<void>((resolveListen, rejectListen) => {
      this.server.once('error', rejectListen);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', rejectListen);
        resolveListen();
      });
    });
    const address = this.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('proxy did not bind a TCP port');
    }
    this.started = true;
    return `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    if (!this.started) return;
    await new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose());
    });
    this.started = false;
  }

  private track(socket: Socket): void {
    protectSocket(socket);
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
  }

  private deny(socket: Duplex, host?: string): void {
    if (host !== undefined) this.policy.reject(host);
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  }

  private async handleConnect(
    authority: string | undefined,
    clientSocket: Duplex,
    head: Buffer,
  ): Promise<void> {
    let target: ConnectTarget;
    try {
      if (authority === undefined) throw new Error('missing authority');
      target = parseConnectTarget(authority);
    } catch {
      this.deny(clientSocket);
      return;
    }
    if (!this.policy.allows(target.host)) {
      this.deny(clientSocket);
      return;
    }
    let resolved: { address: string; family: 4 | 6 };
    try {
      resolved = await publicAddress(target.host, this.allowFakeIp);
    } catch {
      this.deny(clientSocket, target.host);
      return;
    }
    const upstream = connect({
      host: resolved.address,
      family: resolved.family,
      port: target.port,
    });
    this.track(upstream);
    upstream.once('connect', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    upstream.once('error', () => {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    });
  }
}

function dedicatedAuthFile(): string {
  const configured = process.env.P21_CODEX_AUTH_FILE;
  if (configured === undefined || !isAbsolute(configured)) {
    throw new Error('P21_CODEX_AUTH_FILE must be an absolute path');
  }
  const source = resolve(configured);
  const daily = resolve(join(homedir(), '.codex', 'auth.json'));
  const repository = resolve(process.cwd());
  if (source === daily) throw new Error('daily Codex auth file is forbidden');
  if (source === repository || source.startsWith(`${repository}/`)) {
    throw new Error('credential files inside the repository are forbidden');
  }
  return source;
}

async function runCodex(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return await new Promise<boolean>((resolveChild) => {
    const child = spawn(
      'codex',
      buildCodexArgs(),
      buildCodexSpawnOptions(cwd, env),
    );
    child.once('error', () => resolveChild(false));
    child.once('close', (code, signal) => {
      resolveChild(code === 0 && signal === null);
    });
  });
}

async function isAbsent(path: string): Promise<boolean> {
  try {
    await access(path);
    return false;
  } catch {
    return true;
  }
}

async function main(): Promise<void> {
  if (process.env.IM_STEWARD_OWNER_CONFIRMED !== 'P21') {
    throw new Error('OWNER confirmation missing');
  }
  const sourceAuth = dedicatedAuthFile();
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'im-steward-p21-'));
  const codexHome = join(temporaryRoot, 'codex-home');
  const userHome = join(temporaryRoot, 'user-home');
  const policy = new DomainPolicy();
  const fakeIpValue = process.env.P21_ALLOW_FAKE_IP;
  if (fakeIpValue !== undefined && fakeIpValue !== '1') {
    throw new Error('P21_ALLOW_FAKE_IP must be 1 when set');
  }
  const fakeIpCompatibilityEnabled = fakeIpValue === '1';
  const proxy = new ConnectProxy(policy, fakeIpCompatibilityEnabled);
  let observeConversationSucceeded = false;
  let whitelistConversationSucceeded = false;
  try {
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    await mkdir(userHome, { recursive: true, mode: 0o700 });
    const authDestination = join(codexHome, 'auth.json');
    await copyFile(sourceAuth, authDestination);
    await chmod(authDestination, 0o600);
    const proxyUrl = await proxy.start();
    const env = buildCodexEnvironment(
      codexHome,
      userHome,
      proxyUrl,
      process.env.PATH,
    );
    observeConversationSucceeded = await runCodex(temporaryRoot, env);
    policy.enableWhitelist();
    whitelistConversationSucceeded = await runCodex(temporaryRoot, env);
  } finally {
    await proxy.stop();
    await rm(temporaryRoot, { recursive: true, force: true });
  }
  const observedHosts = policy.observedHosts();
  const evidence: P21Evidence = {
    observeConversationSucceeded,
    whitelistConversationSucceeded,
    observedHosts,
    blockedHosts: policy.blockedHosts(),
    fakeIpCompatibilityEnabled,
    proxyBypassDetected:
      observeConversationSucceeded && observedHosts.length === 0,
    temporaryHomeCleaned: await isAbsent(temporaryRoot),
  };
  const verdict = evaluateP21(evidence);
  process.stdout.write(`${JSON.stringify({ evidence, verdict }, null, 2)}\n`);
  if (!verdict.passed) process.exitCode = 1;
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  void main().catch(() => {
    process.stderr.write('{"error":"p21_probe_failed"}\n');
    process.exitCode = 1;
  });
}
