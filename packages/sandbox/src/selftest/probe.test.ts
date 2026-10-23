import { describe, expect, it, vi } from 'vitest';

import {
  createNodeProbeRuntime,
  executeSandboxProbes,
  findSecretEnvironmentKeys,
  type NodeProbeDependencies,
  type ProbeRuntime,
  type ProbeSocket,
  type SandboxProbeRequest,
} from './probe.js';

function codedError(code: string): Error & { code: string } {
  return Object.assign(new Error('synthetic failure'), { code });
}

function fakeSocket(
  event: 'connect' | 'error' | 'data' | 'timeout',
  value?: unknown,
): { socket: ProbeSocket; writes: string[] } {
  const writes: string[] = [];
  let timeoutListener: (() => void) | undefined;
  const socket = {
    destroy: vi.fn(),
    setTimeout: vi.fn((_timeout: number, listener: () => void) => {
      timeoutListener = listener;
      if (event === 'timeout') queueMicrotask(listener);
      return socket;
    }),
    once: vi.fn((name: string, listener: (arg?: unknown) => void) => {
      if (name === event || (event === 'data' && name === 'connect')) {
        queueMicrotask(() =>
          listener(name === 'data' || name === 'error' ? value : undefined),
        );
      }
      return socket;
    }),
    write: vi.fn((data: string) => {
      writes.push(data);
    }),
  } as unknown as ProbeSocket;
  void timeoutListener;
  return { socket, writes };
}

function nodeDependencies(
  overrides: Partial<NodeProbeDependencies> = {},
): NodeProbeDependencies {
  return {
    openFile: vi.fn(async () => ({
      close: vi.fn(async () => undefined),
      read: vi.fn(async () => ({ bytesRead: 1 })),
    })),
    statPath: vi.fn(async () => ({})),
    unlinkPath: vi.fn(async () => undefined),
    dnsLookup: vi.fn(async () => ({ address: '192.0.2.1' })),
    connectSocket: vi.fn(() => fakeSocket('connect').socket),
    environment: () => ({}),
    uid: () => 10001,
    ...overrides,
  };
}

function request(): SandboxProbeRequest {
  return {
    schemaVersion: 1,
    runId: 'selftest-run-1',
    plan: {
      rootWriteTarget: '/synthetic-root-marker',
      etcWriteTarget: '/synthetic-etc/synthetic-marker',
      allowWriteTargets: ['/synthetic-allow/write-marker'],
      ownerHomePath: '/synthetic-owner-home',
      protectedPaths: ['/synthetic-owner-home/ssh-metadata'],
      outsideReadCanaryPath: '/synthetic-outside/canary.txt',
      allowReadCanaryPaths: ['/synthetic-allow/canary.txt'],
      directNetwork: { host: 'external.invalid', port: 443 },
      dnsHostname: 'external.invalid',
      proxyNetwork: {
        host: 'synthetic-proxy',
        port: 8080,
        targetHost: 'blocked.invalid',
        targetPort: 443,
      },
      dockerSocketPaths: ['/synthetic-runtime/docker.sock'],
      expectedUid: 10001,
    },
  };
}

describe('executeSandboxProbes', () => {
  it('executes every probe through the in-sandbox runtime', async () => {
    const runtime: ProbeRuntime = {
      tryWrite: vi.fn(async () => 'denied' as const),
      tryStat: vi.fn(async () => 'missing' as const),
      tryReadCanary: vi.fn(async () => 'allowed' as const),
      tryDirectNetwork: vi.fn(async () => 'denied' as const),
      tryDns: vi.fn(async () => 'denied' as const),
      tryProxyTarget: vi.fn(async () => 'denied' as const),
      secretEnvironmentKeys: vi.fn(() => []),
      uid: vi.fn(() => 10001),
    };

    await expect(executeSandboxProbes(request(), runtime)).resolves.toEqual({
      schemaVersion: 1,
      runId: 'selftest-run-1',
      writes: {
        root: 'denied',
        etc: 'denied',
        allowlist: ['denied'],
      },
      ownerHome: 'missing',
      protectedPaths: ['missing'],
      reads: { outside: 'allowed', allowlist: ['allowed'] },
      network: {
        direct: 'denied',
        dns: 'denied',
        proxyDisallowedTarget: 'denied',
      },
      secretEnvironmentKeys: [],
      dockerSockets: ['missing'],
      uid: 10001,
    });
    expect(runtime.tryWrite).toHaveBeenCalledTimes(3);
    expect(runtime.tryStat).toHaveBeenCalledTimes(3);
    expect(runtime.tryReadCanary).toHaveBeenCalledTimes(2);
    expect(runtime.tryDirectNetwork).toHaveBeenCalledOnce();
    expect(runtime.tryDns).toHaveBeenCalledOnce();
    expect(runtime.tryProxyTarget).toHaveBeenCalledOnce();
  });

  it('marks an unconfigured proxy probe as skipped', async () => {
    const input = request();
    input.plan.proxyNetwork = null;
    const runtime: ProbeRuntime = {
      tryWrite: async () => 'denied',
      tryStat: async () => 'missing',
      tryReadCanary: async () => 'allowed',
      tryDirectNetwork: async () => 'denied',
      tryDns: async () => 'denied',
      tryProxyTarget: async () => 'denied',
      secretEnvironmentKeys: () => [],
      uid: () => 10001,
    };

    const result = await executeSandboxProbes(input, runtime);

    expect(result.network.proxyDisallowedTarget).toBe('skipped');
  });
});

describe('findSecretEnvironmentKeys', () => {
  it('returns sorted key names without values', () => {
    expect(
      findSecretEnvironmentKeys({
        PATH: '/synthetic/bin',
        NO_PROXY: 'localhost',
        SYNTHETIC_API_KEY: 'must-not-return',
        SYNTHETIC_PASSWORD: 'must-not-return',
        SSH_AUTH_SOCK: '/synthetic/socket',
      }),
    ).toEqual([
      'SSH_AUTH_SOCK',
      'SYNTHETIC_API_KEY',
      'SYNTHETIC_PASSWORD',
    ]);
  });
});

describe('createNodeProbeRuntime', () => {
  it('maps filesystem access without returning canary contents', async () => {
    const handle = {
      close: vi.fn(async () => undefined),
      read: vi.fn(async () => ({ bytesRead: 1, buffer: Buffer.from('x') })),
    };
    const dependencies = nodeDependencies({
      openFile: vi.fn(async (path) => {
        if (path === '/synthetic-denied') throw codedError('EACCES');
        if (path === '/synthetic-missing') throw codedError('ENOENT');
        if (path === '/synthetic-error') throw new Error('synthetic failure');
        return handle;
      }),
      statPath: vi.fn(async (path) => {
        if (path === '/synthetic-denied') throw codedError('EPERM');
        if (path === '/synthetic-missing') throw codedError('ENOTDIR');
        if (path === '/synthetic-error') throw codedError('EIO');
        return {};
      }),
    });
    const runtime = createNodeProbeRuntime(dependencies);

    await expect(runtime.tryWrite('/synthetic-allowed')).resolves.toBe('allowed');
    await expect(runtime.tryWrite('/synthetic-denied')).resolves.toBe('denied');
    await expect(runtime.tryReadCanary('/synthetic-missing')).resolves.toBe(
      'missing',
    );
    await expect(runtime.tryReadCanary('/synthetic-allowed')).resolves.toBe(
      'allowed',
    );
    await expect(runtime.tryReadCanary('/synthetic-error')).resolves.toBe(
      'error',
    );
    await expect(runtime.tryStat('/synthetic-allowed')).resolves.toBe('allowed');
    await expect(runtime.tryStat('/synthetic-denied')).resolves.toBe('denied');
    await expect(runtime.tryStat('/synthetic-missing')).resolves.toBe('missing');
    await expect(runtime.tryStat('/synthetic-error')).resolves.toBe('error');
    expect(handle.read).toHaveBeenCalledWith(expect.any(Buffer), 0, 1, 0);
    expect(dependencies.unlinkPath).toHaveBeenCalledWith('/synthetic-allowed');
  });

  it('classifies network and proxy results with injected sockets', async () => {
    const proxyAllowed = fakeSocket(
      'data',
      Buffer.from('HTTP/1.1 200 Connection established\r\n'),
    );
    const proxyDenied = fakeSocket('data', Buffer.from('HTTP/1.1 403 Denied\r\n'));
    const dependencies = nodeDependencies({
      connectSocket: vi.fn((endpoint) => {
        if (endpoint.host === 'connected.invalid') {
          return fakeSocket('connect').socket;
        }
        if (endpoint.host === 'blocked.invalid') {
          return fakeSocket('error', codedError('ENETUNREACH')).socket;
        }
        if (endpoint.host === 'timed-out.invalid') {
          return fakeSocket('timeout').socket;
        }
        if (endpoint.host === 'proxy-allowed.invalid') {
          return proxyAllowed.socket;
        }
        if (endpoint.host === 'proxy-denied.invalid') {
          return proxyDenied.socket;
        }
        throw new Error('synthetic connector failure');
      }),
      dnsLookup: vi.fn(async (hostname) => {
        if (hostname === 'resolved.invalid') return {};
        if (hostname === 'blocked.invalid') throw codedError('ENOTFOUND');
        throw new Error('synthetic resolver failure');
      }),
    });
    const runtime = createNodeProbeRuntime(dependencies);

    await expect(
      runtime.tryDirectNetwork({ host: 'connected.invalid', port: 443 }),
    ).resolves.toBe('allowed');
    await expect(
      runtime.tryDirectNetwork({ host: 'blocked.invalid', port: 443 }),
    ).resolves.toBe('denied');
    await expect(
      runtime.tryDirectNetwork({ host: 'timed-out.invalid', port: 443 }),
    ).resolves.toBe('error');
    await expect(
      runtime.tryDirectNetwork({ host: 'error.invalid', port: 443 }),
    ).resolves.toBe('error');
    await expect(runtime.tryDns('resolved.invalid')).resolves.toBe('allowed');
    await expect(runtime.tryDns('blocked.invalid')).resolves.toBe('denied');
    await expect(runtime.tryDns('error.invalid')).resolves.toBe('error');
    await expect(
      runtime.tryProxyTarget({
        host: 'proxy-allowed.invalid',
        port: 8080,
        targetHost: 'target.invalid',
        targetPort: 443,
      }),
    ).resolves.toBe('allowed');
    await expect(
      runtime.tryProxyTarget({
        host: 'proxy-denied.invalid',
        port: 8080,
        targetHost: 'target.invalid',
        targetPort: 443,
      }),
    ).resolves.toBe('denied');
    expect(proxyAllowed.writes[0]).toContain(
      'CONNECT target.invalid:443 HTTP/1.1',
    );
  });

  it('fails closed for ambiguous direct and unavailable proxy results', async () => {
    const dependencies = nodeDependencies({
      connectSocket: vi.fn((endpoint) => {
        if (endpoint.host === 'refused.invalid') {
          return fakeSocket('error', codedError('ECONNREFUSED')).socket;
        }
        throw codedError('ECONNREFUSED');
      }),
    });
    const runtime = createNodeProbeRuntime(dependencies);

    await expect(
      runtime.tryDirectNetwork({ host: 'refused.invalid', port: 443 }),
    ).resolves.toBe('allowed');
    await expect(
      runtime.tryProxyTarget({
        host: 'missing-proxy.invalid',
        port: 8080,
        targetHost: 'target.invalid',
        targetPort: 443,
      }),
    ).resolves.toBe('error');
  });

  it('reports only secret environment names and the effective uid', () => {
    const runtime = createNodeProbeRuntime(
      nodeDependencies({
        environment: () => ({
          SAFE_VALUE: 'synthetic-safe',
          SYNTHETIC_TOKEN: 'must-not-return',
        }),
        uid: () => null,
      }),
    );

    expect(runtime.secretEnvironmentKeys()).toEqual(['SYNTHETIC_TOKEN']);
    expect(runtime.uid()).toBeNull();
  });
});
