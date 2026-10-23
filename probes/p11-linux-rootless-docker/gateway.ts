/** Trusted P11 HTTP CONNECT gateway over a Unix socket. */

import { chmod, unlink } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';

const SOCKET_PATH = '/run/im-steward/gw.sock';

interface UpstreamProxy {
  host: string;
  port: number;
}

function isAllowedModelHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return [
    'chatgpt.com',
    'openai.com',
    'oaistatic.com',
    'oaiusercontent.com',
  ].some((suffix) => normalized === suffix || normalized.endsWith(`.${suffix}`));
}

function parseAuthority(authority: string): { host: string; port: number } | null {
  const match = authority.match(/^([A-Za-z0-9.-]+):(\d{1,5})$/u);
  if (match === null) return null;
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;
  return { host: (match[1] ?? '').toLowerCase(), port };
}

function log(value: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function observeTunnel(
  client: Socket,
  upstream: Socket,
  host: string,
  initialClientBytes: number,
  initialUpstreamBytes: number,
): void {
  const startedAt = Date.now();
  let clientBytes = initialClientBytes;
  let upstreamBytes = initialUpstreamBytes;
  let logged = false;
  client.on('data', (chunk: Buffer) => {
    clientBytes += chunk.length;
  });
  upstream.on('data', (chunk: Buffer) => {
    upstreamBytes += chunk.length;
  });
  const finish = (closedBy: 'client' | 'upstream'): void => {
    if (logged) return;
    logged = true;
    log({
      event: 'tunnel',
      host,
      clientBytes,
      upstreamBytes,
      durationMs: Math.max(0, Date.now() - startedAt),
      closedBy,
    });
  };
  client.once('close', () => finish('client'));
  upstream.once('close', () => finish('upstream'));
}

function upstreamProxy(): UpstreamProxy | null {
  const host = process.env.P11_UPSTREAM_PROXY_HOST;
  const rawPort = process.env.P11_UPSTREAM_PROXY_PORT;
  if (host === undefined && rawPort === undefined) return null;
  const port = Number(rawPort);
  if (
    host === undefined ||
    !/^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/u.test(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new Error('invalid upstream proxy configuration');
  }
  return { host, port };
}

function connectDirect(
  client: Socket,
  buffered: Buffer,
  boundary: number,
  host: string,
  port: number,
  sockets: Set<Socket>,
): void {
  const upstream = connect({ host, port });
  sockets.add(upstream);
  upstream.once('close', () => sockets.delete(upstream));
  upstream.once('connect', () => {
    log({ event: 'upstream', host, connected: true });
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    const remainder = buffered.subarray(boundary + 4);
    observeTunnel(client, upstream, host, remainder.length, 0);
    if (remainder.length > 0) upstream.write(remainder);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  upstream.once('error', () => {
    log({ event: 'upstream', host, connected: false });
    client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  client.once('error', () => upstream.destroy());
}

function connectThroughProxy(
  client: Socket,
  buffered: Buffer,
  boundary: number,
  host: string,
  port: number,
  proxy: UpstreamProxy,
  sockets: Set<Socket>,
): void {
  const upstream = connect({ host: proxy.host, port: proxy.port });
  sockets.add(upstream);
  upstream.once('close', () => sockets.delete(upstream));
  let response = Buffer.alloc(0);
  upstream.once('connect', () => {
    upstream.write(
      `CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`,
    );
  });
  upstream.on('data', function onProxyData(chunk: Buffer) {
    response = Buffer.concat([response, chunk]);
    if (response.length > 8_192) {
      upstream.removeListener('data', onProxyData);
      log({ event: 'upstream', host, connected: false });
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      upstream.destroy();
      return;
    }
    const responseBoundary = response.indexOf('\r\n\r\n');
    if (responseBoundary < 0) return;
    upstream.removeListener('data', onProxyData);
    const status = response.subarray(0, 32).toString('ascii');
    if (!/^HTTP\/1\.[01] 2\d\d\b/u.test(status)) {
      log({ event: 'upstream', host, connected: false });
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      upstream.destroy();
      return;
    }
    log({ event: 'upstream', host, connected: true });
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    const proxyRemainder = response.subarray(responseBoundary + 4);
    const clientRemainder = buffered.subarray(boundary + 4);
    observeTunnel(
      client,
      upstream,
      host,
      clientRemainder.length,
      proxyRemainder.length,
    );
    if (proxyRemainder.length > 0) client.write(proxyRemainder);
    if (clientRemainder.length > 0) upstream.write(clientRemainder);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  upstream.once('error', () => {
    log({ event: 'upstream', host, connected: false });
    client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  client.once('error', () => upstream.destroy());
}

function handle(
  client: Socket,
  sockets: Set<Socket>,
  proxy: UpstreamProxy | null,
): void {
  sockets.add(client);
  client.once('close', () => sockets.delete(client));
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
    const target = authority === undefined ? null : parseAuthority(authority);
    if (target === null) {
      client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    const allowed = target.port === 443 && isAllowedModelHost(target.host);
    log({ event: 'connect', host: target.host, allowed });
    if (!allowed) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    if (proxy === null) {
      connectDirect(
        client,
        buffered,
        boundary,
        target.host,
        target.port,
        sockets,
      );
    } else {
      connectThroughProxy(
        client,
        buffered,
        boundary,
        target.host,
        target.port,
        proxy,
        sockets,
      );
    }
  });
}

async function removeStaleSocket(): Promise<void> {
  try {
    await unlink(SOCKET_PATH);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function listen(server: Server): Promise<void> {
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(SOCKET_PATH, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
}

export async function runGateway(): Promise<void> {
  await removeStaleSocket();
  const sockets = new Set<Socket>();
  const proxy = upstreamProxy();
  const server = createServer((client) => handle(client, sockets, proxy));
  await listen(server);
  await chmod(SOCKET_PATH, 0o666);
  log({ event: 'ready' });
  await new Promise<void>((resolveStop) => {
    const stop = (): void => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolveStop());
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  });
}
