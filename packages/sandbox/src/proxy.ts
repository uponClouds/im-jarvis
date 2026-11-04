import { lookup as dnsLookup } from 'node:dns/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import {
  BlockList,
  connect as netConnect,
  isIP,
} from 'node:net';
import type { Duplex } from 'node:stream';

export interface ConnectTarget {
  host: string;
  port: 443;
}

/** Why the proxy refused a CONNECT. */
export type EgressRefusal = 'not_allowlisted' | 'dns_failed' | 'private_address' | 'fake_ip';

export interface EgressDecision {
  host: string;
  allowed: boolean;
  /** Set on refusals. */
  reason?: EgressRefusal;
  /** The address that was refused, for `private_address` and `fake_ip`. */
  address?: string;
}

export type LookupAll = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export interface ConnectProxyOptions {
  allowHosts: readonly string[];
  allowFakeIp?: boolean;
  onDecision?: (decision: EgressDecision) => void;
  lookup?: LookupAll;
  connect?: (options: {
    host: string;
    port: number;
    family: 4 | 6;
  }) => Duplex;
  serverFactory?: (
    listener: (request: IncomingMessage, response: ServerResponse) => void,
  ) => Server;
}

function rejected(): never {
  throw new Error('CONNECT target rejected');
}

export function parseConnectAuthority(authority: string): ConnectTarget {
  if (
    authority.includes('/') ||
    authority.includes('?') ||
    authority.includes('#') ||
    authority.includes('@')
  ) {
    return rejected();
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${authority}`);
  } catch {
    return rejected();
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
    return rejected();
  }
  return { host, port: 443 };
}

export class ExactHostnamePolicy {
  private readonly allowed: Set<string>;

  private readonly onDecision: (decision: EgressDecision) => void;

  constructor(hosts: readonly string[], onDecision: (decision: EgressDecision) => void = () => {}) {
    this.onDecision = onDecision;
    this.allowed = new Set(
      hosts.map((host) => parseConnectAuthority(`${host}:443`).host),
    );
  }

  allows(host: string): boolean {
    const normalized = host.toLowerCase();
    const allowed = this.allowed.has(normalized);
    this.onDecision({ host: normalized, allowed });
    return allowed;
  }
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

/** A refused host in words the owner can act on (failure cards, doctor). */
export function describeEgressRefusal(refusal: { host: string; reason?: EgressRefusal; address?: string }): string {
  switch (refusal.reason) {
    case 'fake_ip':
      return `${refusal.host} 解析到 fake-IP ${refusal.address ?? ''}，需在配置里开启 workers.codex.allow_fake_ip`;
    case 'private_address':
      return `${refusal.host} 解析到内网地址 ${refusal.address ?? ''}`;
    case 'dns_failed':
      return `${refusal.host} 无法解析`;
    case 'not_allowlisted':
      return `${refusal.host} 不在出站白名单`;
    default:
      return refusal.host;
  }
}

/** Why none of the resolved addresses may be used: fake-IP (when not allowed) wins over private. */
function refusalFor(
  addresses: ReadonlyArray<{ address: string; family: number }>,
  allowFakeIp: boolean,
): { reason: EgressRefusal; address?: string } {
  const fake = addresses.find((entry) => entry.family === 4 && fakeIpAddresses.check(entry.address, 'ipv4'));
  if (fake !== undefined && !allowFakeIp) return { reason: 'fake_ip', address: fake.address };
  const first = addresses[0];
  return first === undefined ? { reason: 'dns_failed' } : { reason: 'private_address', address: first.address };
}

/**
 * Resolves each allowlisted host as the proxy would and reports the ones it
 * would refuse, so `doctor` can explain a sandbox that cannot reach its model.
 */
export async function diagnoseEgress(input: {
  hosts: readonly string[];
  allowFakeIp: boolean;
  lookup?: LookupAll;
}): Promise<Array<{ host: string; reason: EgressRefusal; address?: string }>> {
  const lookup = input.lookup ?? (async (host: string) => await dnsLookup(host, { all: true, verbatim: true }));
  const problems: Array<{ host: string; reason: EgressRefusal; address?: string }> = [];
  for (const host of input.hosts) {
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await lookup(host);
    } catch {
      problems.push({ host, reason: 'dns_failed' });
      continue;
    }
    const usable = addresses.some((entry) => (entry.family === 4 || entry.family === 6) && resolvedAddressAllowed(entry.address, entry.family, input.allowFakeIp));
    if (!usable) problems.push({ host, ...refusalFor(addresses, input.allowFakeIp) });
  }
  return problems;
}

export function resolvedAddressAllowed(
  address: string,
  family: 4 | 6,
  allowFakeIp = false,
): boolean {
  if (isIP(address) !== family) return false;
  if (
    allowFakeIp &&
    family === 4 &&
    fakeIpAddresses.check(address, 'ipv4')
  ) {
    return true;
  }
  return !privateAddresses.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

/** Proxy variables for a sandboxed process; loopback stays direct. */
export function buildProxyEnvironment(proxyUrl: string): NodeJS.ProcessEnv {
  let parsed: URL;
  try {
    parsed = new URL(proxyUrl);
  } catch {
    throw new TypeError('proxy must be a loopback HTTP URL');
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.port.length === 0 ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.pathname !== '/'
  ) {
    throw new TypeError('proxy must be a loopback HTTP URL');
  }
  return {
    ALL_PROXY: proxyUrl,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    NO_PROXY: '127.0.0.1,localhost',
    all_proxy: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    no_proxy: '127.0.0.1,localhost',
  };
}

/**
 * CONNECT-only egress proxy: exact hostname allowlist, port 443 only, no IP
 * literals, and resolved addresses must be public (v1 probe P21).
 */
export class ConnectProxy {
  private readonly server: Server;
  private readonly policy: ExactHostnamePolicy;
  private readonly sockets = new Set<Duplex>();
  private started = false;
  private readonly options: ConnectProxyOptions;

  constructor(options: ConnectProxyOptions) {
    this.options = options;
    this.policy = new ExactHostnamePolicy(options.allowHosts);
    const serverFactory = options.serverFactory ?? createServer;
    this.server = serverFactory((_request, response) => {
      response.writeHead(405, { Connection: 'close' });
      response.end();
    });
    this.server.on('connect', (request, client, head) => {
      void this.handleConnect(request.url, client, head);
    });
    this.server.on('connection', (socket) => this.track(socket));
  }

  async start(): Promise<string> {
    await new Promise<void>((resolveStart, rejectStart) => {
      this.server.once('error', rejectStart);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', rejectStart);
        resolveStart();
      });
    });
    const address = this.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('proxy failed to bind');
    }
    this.started = true;
    return `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    if (!this.started) return;
    await new Promise<void>((resolveStop) => this.server.close(() => resolveStop()));
    this.started = false;
  }

  private track(socket: Duplex): void {
    socket.on('error', () => socket.destroy());
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
  }

  private deny(socket: Duplex): void {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  }

  private async handleConnect(
    authority: string | undefined,
    client: Duplex,
    head: Buffer,
  ): Promise<void> {
    let target: ConnectTarget;
    try {
      if (authority === undefined) throw new Error('missing authority');
      target = parseConnectAuthority(authority);
    } catch {
      this.deny(client);
      return;
    }
    if (!this.policy.allows(target.host)) {
      this.options.onDecision?.({ host: target.host, allowed: false, reason: 'not_allowlisted' });
      this.deny(client);
      return;
    }
    const lookup = this.options.lookup ?? (async (host: string) =>
      await dnsLookup(host, { all: true, verbatim: true }));
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await lookup(target.host);
    } catch {
      this.options.onDecision?.({ host: target.host, allowed: false, reason: 'dns_failed' });
      this.deny(client);
      return;
    }
    const selected = addresses.find(
      (entry) =>
        (entry.family === 4 || entry.family === 6) &&
        resolvedAddressAllowed(
          entry.address,
          entry.family,
          this.options.allowFakeIp === true,
        ),
    );
    if (selected === undefined || (selected.family !== 4 && selected.family !== 6)) {
      this.options.onDecision?.({ host: target.host, allowed: false, ...refusalFor(addresses, this.options.allowFakeIp === true) });
      this.deny(client);
      return;
    }
    this.options.onDecision?.({ host: target.host, allowed: true });
    const connect = this.options.connect ?? netConnect;
    const upstream = connect({
      host: selected.address,
      port: target.port,
      family: selected.family,
    });
    this.track(upstream);
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  }
}
