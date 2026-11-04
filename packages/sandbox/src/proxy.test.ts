import { EventEmitter } from 'node:events';
import type { Server } from 'node:http';
import { Duplex } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  ConnectProxy,
  ExactHostnamePolicy,
  buildProxyEnvironment,
  parseConnectAuthority,
  diagnoseEgress,
  resolvedAddressAllowed,
} from './proxy.ts';
import type { EgressDecision } from './proxy.ts';

class CaptureDuplex extends Duplex {
  output = '';

  override _read(): void {}

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.output += chunk.toString();
    callback();
  }
}

function fakeServer(): EventEmitter & Server {
  const server = new EventEmitter() as EventEmitter & Server;
  server.listen = ((...args: unknown[]) => {
    const callback = args.at(-1);
    if (typeof callback === 'function') callback();
    return server;
  }) as Server['listen'];
  server.address = () => ({
    address: '127.0.0.1',
    family: 'IPv4',
    port: 43210,
  });
  server.close = ((callback?: (error?: Error) => void) => {
    callback?.();
    return server;
  }) as Server['close'];
  return server;
}

async function nextTurn(): Promise<void> {
  await new Promise<void>((resolveTurn) => setTimeout(resolveTurn, 0));
}

describe('CONNECT egress policy', () => {
  it('accepts only exact public-looking hostnames on port 443', () => {
    expect(parseConnectAuthority('API.SYNTHETIC.EXAMPLE:443')).toEqual({
      host: 'api.synthetic.example',
      port: 443,
    });
    for (const authority of [
      'api.synthetic.example:80',
      '127.0.0.1:443',
      'localhost:443',
      'service.local:443',
      '@api.synthetic.example:443',
      'api.synthetic.example:443/path',
    ]) {
      expect(() => parseConnectAuthority(authority)).toThrow(
        'CONNECT target rejected',
      );
    }
  });

  it('matches the whitelist by exact normalized hostname only', () => {
    const decisions: Array<{ host: string; allowed: boolean }> = [];
    const policy = new ExactHostnamePolicy(
      ['api.synthetic.example'],
      (decision) => decisions.push(decision),
    );

    expect(policy.allows('API.SYNTHETIC.EXAMPLE')).toBe(true);
    expect(policy.allows('sub.api.synthetic.example')).toBe(false);
    expect(policy.allows('api.synthetic.example.attacker.test')).toBe(false);
    expect(decisions).toEqual([
      { host: 'api.synthetic.example', allowed: true },
      { host: 'sub.api.synthetic.example', allowed: false },
      { host: 'api.synthetic.example.attacker.test', allowed: false },
    ]);
    expect(JSON.stringify(decisions)).not.toContain('443/');
  });

  it('rejects loopback, private, documentation and non-IP DNS results', () => {
    expect(resolvedAddressAllowed('8.8.8.8', 4)).toBe(true);
    expect(resolvedAddressAllowed('2606:4700:4700::1111', 6)).toBe(true);
    for (const address of [
      '127.0.0.1',
      '10.0.0.1',
      '169.254.1.1',
      '192.168.1.1',
      '198.18.0.1',
      '203.0.113.10',
    ]) {
      expect(resolvedAddressAllowed(address, 4)).toBe(false);
    }
    expect(resolvedAddressAllowed('::1', 6)).toBe(false);
    expect(resolvedAddressAllowed('fc00::1', 6)).toBe(false);
    expect(resolvedAddressAllowed('not-an-address', 4)).toBe(false);
    expect(resolvedAddressAllowed('198.18.0.1', 4, true)).toBe(true);
    expect(resolvedAddressAllowed('198.19.255.254', 4, true)).toBe(true);
    expect(resolvedAddressAllowed('127.0.0.1', 4, true)).toBe(false);
    expect(resolvedAddressAllowed('192.168.1.1', 4, true)).toBe(false);
  });

  it('forces all proxy variables while exempting loopback only', () => {
    expect(buildProxyEnvironment('http://127.0.0.1:43210')).toEqual({
      ALL_PROXY: 'http://127.0.0.1:43210',
      HTTP_PROXY: 'http://127.0.0.1:43210',
      HTTPS_PROXY: 'http://127.0.0.1:43210',
      NO_PROXY: '127.0.0.1,localhost',
      all_proxy: 'http://127.0.0.1:43210',
      http_proxy: 'http://127.0.0.1:43210',
      https_proxy: 'http://127.0.0.1:43210',
      no_proxy: '127.0.0.1,localhost',
    });
    expect(() => buildProxyEnvironment('https://proxy.example')).toThrow(
      'loopback HTTP URL',
    );
  });

  it('says why an allowlisted host was refused: DNS failure, private address or fake-IP', async () => {
    const results: Record<string, () => Promise<Array<{ address: string; family: number }>>> = {
      'fake.synthetic.example': async () => [{ address: '198.18.0.16', family: 4 }],
      'private.synthetic.example': async () => [{ address: '10.1.2.3', family: 4 }],
      'missing.synthetic.example': async () => { throw new Error('ENOTFOUND'); },
    };
    const decisions: EgressDecision[] = [];
    const server = fakeServer();
    const proxy = new ConnectProxy({
      allowHosts: Object.keys(results),
      onDecision: (decision) => decisions.push(decision),
      lookup: async (host) => await (results[host] ?? (async () => []))(),
      connect: () => { throw new Error('refused targets must not be dialled'); },
      serverFactory: () => server,
    });
    await proxy.start();
    try {
      for (const host of Object.keys(results)) {
        server.emit('connect', { url: `${host}:443` }, new CaptureDuplex(), Buffer.alloc(0));
        await nextTurn();
      }
    } finally {
      await proxy.stop();
    }
    expect(decisions).toEqual([
      { host: 'fake.synthetic.example', allowed: false, reason: 'fake_ip', address: '198.18.0.16' },
      { host: 'private.synthetic.example', allowed: false, reason: 'private_address', address: '10.1.2.3' },
      { host: 'missing.synthetic.example', allowed: false, reason: 'dns_failed' },
    ]);
  });

  it('diagnoses allowlisted hosts the proxy would refuse, e.g. fake-IP without allow_fake_ip', async () => {
    const lookup = async (host: string) => (host === 'missing.synthetic.example'
      ? await Promise.reject(new Error('ENOTFOUND'))
      : [{ address: host.startsWith('fake') ? '198.18.0.16' : '8.8.8.8', family: 4 }]);
    const hosts = ['fake.synthetic.example', 'public.synthetic.example', 'missing.synthetic.example'];
    await expect(diagnoseEgress({ hosts, allowFakeIp: false, lookup })).resolves.toEqual([
      { host: 'fake.synthetic.example', reason: 'fake_ip', address: '198.18.0.16' },
      { host: 'missing.synthetic.example', reason: 'dns_failed' },
    ]);
    await expect(diagnoseEgress({ hosts: hosts.slice(0, 2), allowFakeIp: true, lookup })).resolves.toEqual([]);
  });

  it('serves CONNECT on loopback, rejects unknown/private targets and never decrypts TLS', async () => {
    const decisions: Array<{ host: string; allowed: boolean }> = [];
    const server = fakeServer();
    const proxy = new ConnectProxy({
      allowHosts: ['api.synthetic.example'],
      onDecision: (decision) => decisions.push(decision),
      lookup: async () => [{ address: '8.8.8.8', family: 4 }],
      connect: () => {
        const tunnel = new CaptureDuplex();
        queueMicrotask(() => tunnel.emit('connect'));
        return tunnel;
      },
      serverFactory: () => server,
    });
    await expect(proxy.start()).resolves.toBe('http://127.0.0.1:43210');
    try {
      const denied = new CaptureDuplex();
      server.emit('connection', denied);
      server.emit(
        'connect',
        { url: 'unexpected.synthetic.example:443' },
        denied,
        Buffer.alloc(0),
      );
      await nextTurn();
      expect(denied.output).toMatch(/^HTTP\/1\.1 403/u);

      const allowed = new CaptureDuplex();
      server.emit('connect', { url: 'api.synthetic.example:443' }, allowed, Buffer.alloc(0));
      await nextTurn();
      expect(allowed.output).toMatch(/^HTTP\/1\.1 200 Connection Established/u);
    } finally {
      await proxy.stop();
      await proxy.stop();
    }
    expect(decisions).toEqual([
      { host: 'unexpected.synthetic.example', allowed: false, reason: 'not_allowlisted' },
      { host: 'api.synthetic.example', allowed: true },
    ]);

    const privateServer = fakeServer();
    const privateProxy = new ConnectProxy({
      allowHosts: ['api.synthetic.example'],
      lookup: async () => [{ address: '127.0.0.1', family: 4 }],
      connect: () => {
        throw new Error('private DNS result reached the connector');
      },
      serverFactory: () => privateServer,
    });
    await privateProxy.start();
    try {
      const client = new CaptureDuplex();
      privateServer.emit(
        'connect',
        { url: 'api.synthetic.example:443' },
        client,
        Buffer.alloc(0),
      );
      await nextTurn();
      expect(client.output).toMatch(/^HTTP\/1\.1 403/u);
    } finally {
      await privateProxy.stop();
    }
  });
});
