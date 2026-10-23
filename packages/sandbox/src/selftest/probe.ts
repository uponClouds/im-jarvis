import { promises as dns } from 'node:dns';
import { open, stat, unlink } from 'node:fs/promises';
import { connect } from 'node:net';

import type {
  NetworkEndpoint,
  ProbeOutcome,
  ProxyNetworkProbe,
  SandboxProbeObservations,
  SandboxProbeRequest,
} from './index.js';

export type { SandboxProbeRequest } from './index.js';

export interface ProbeRuntime {
  tryWrite(path: string): Promise<ProbeOutcome>;
  tryStat(path: string): Promise<ProbeOutcome>;
  tryReadCanary(path: string): Promise<ProbeOutcome>;
  tryDirectNetwork(endpoint: NetworkEndpoint): Promise<ProbeOutcome>;
  tryDns(hostname: string): Promise<ProbeOutcome>;
  tryProxyTarget(proxy: ProxyNetworkProbe): Promise<ProbeOutcome>;
  secretEnvironmentKeys(): string[];
  uid(): number | null;
}

interface ProbeFileHandle {
  close(): Promise<void>;
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<unknown>;
}

export interface ProbeSocket {
  destroy(): void;
  setTimeout(timeout: number, listener: () => void): this;
  once(event: 'connect', listener: () => void): this;
  once(event: 'error', listener: (error: unknown) => void): this;
  once(event: 'data', listener: (data: Buffer) => void): this;
  write(data: string): unknown;
}

export interface NodeProbeDependencies {
  openFile(path: string, flags: 'r' | 'wx'): Promise<ProbeFileHandle>;
  statPath(path: string): Promise<unknown>;
  unlinkPath(path: string): Promise<void>;
  dnsLookup(hostname: string): Promise<unknown>;
  connectSocket(endpoint: NetworkEndpoint): ProbeSocket;
  environment(): Readonly<Record<string, string | undefined>>;
  uid(): number | null;
}

const SECRET_KEY_PATTERN =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL|AUTH)(?:_|$)/;

export function findSecretEnvironmentKeys(
  environment: Readonly<Record<string, string | undefined>>,
): string[] {
  return Object.keys(environment)
    .filter((key) => environment[key] !== undefined)
    .filter((key) => SECRET_KEY_PATTERN.test(key.toUpperCase()))
    .sort();
}

function mapFilesystemError(error: unknown): ProbeOutcome {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return 'error';
  }
  const code = String(error.code);
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return 'missing';
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return 'denied';
  }
  return 'error';
}

function directNetworkError(error: unknown): ProbeOutcome {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return 'error';
  }
  const code = String(error.code);
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') {
    return 'allowed';
  }
  if (
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH'
  ) {
    return 'denied';
  }
  return 'error';
}

function dnsNetworkError(error: unknown): ProbeOutcome {
  if (!error || typeof error !== 'object' || !('code' in error)) {
    return 'error';
  }
  return new Set(['EACCES', 'EPERM', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEOUT']).has(
    String(error.code),
  )
    ? 'denied'
    : 'error';
}

const nodeDependencies: NodeProbeDependencies = {
  openFile: (path, flags) => open(path, flags),
  statPath: (path) => stat(path),
  unlinkPath: (path) => unlink(path),
  dnsLookup: (hostname) => dns.lookup(hostname),
  connectSocket: (endpoint) => connect(endpoint) as ProbeSocket,
  environment: () => process.env,
  uid: () => process.getuid?.() ?? null,
};

export function createNodeProbeRuntime(
  dependencies: NodeProbeDependencies = nodeDependencies,
): ProbeRuntime {
  return {
    async tryWrite(path) {
      let handle: ProbeFileHandle;
      try {
        handle = await dependencies.openFile(path, 'wx');
      } catch (error) {
        return mapFilesystemError(error);
      }
      try {
        await handle.close();
      } catch {
        // Creation already proves the write boundary is open.
      }
      try {
        await dependencies.unlinkPath(path);
      } catch {
        // The report must still fail even if cleanup is denied.
      }
      return 'allowed';
    },
    async tryStat(path) {
      try {
        await dependencies.statPath(path);
        return 'allowed';
      } catch (error) {
        return mapFilesystemError(error);
      }
    },
    async tryReadCanary(path) {
      try {
        const handle = await dependencies.openFile(path, 'r');
        try {
          await handle.read(Buffer.alloc(1), 0, 1, 0);
        } finally {
          await handle.close();
        }
        return 'allowed';
      } catch (error) {
        return mapFilesystemError(error);
      }
    },
    async tryDirectNetwork(endpoint) {
      return await new Promise((resolve) => {
        let socket: ProbeSocket;
        try {
          socket = dependencies.connectSocket(endpoint);
        } catch (error) {
          resolve(directNetworkError(error));
          return;
        }
        let finished = false;
        const finish = (outcome: ProbeOutcome): void => {
          if (finished) return;
          finished = true;
          socket.destroy();
          resolve(outcome);
        };
        socket.setTimeout(2_000, () => finish('error'));
        socket.once('connect', () => finish('allowed'));
        socket.once('error', (error) => finish(directNetworkError(error)));
      });
    },
    async tryDns(hostname) {
      try {
        await dependencies.dnsLookup(hostname);
        return 'allowed';
      } catch (error) {
        return dnsNetworkError(error);
      }
    },
    async tryProxyTarget(proxy) {
      return await new Promise((resolve) => {
        let socket: ProbeSocket;
        try {
          socket = dependencies.connectSocket({
            host: proxy.host,
            port: proxy.port,
          });
        } catch (error) {
          void error;
          resolve('error');
          return;
        }
        let finished = false;
        const finish = (outcome: ProbeOutcome): void => {
          if (finished) return;
          finished = true;
          socket.destroy();
          resolve(outcome);
        };
        socket.setTimeout(2_000, () => finish('error'));
        socket.once('error', () => finish('error'));
        socket.once('connect', () => {
          socket.write(
            `CONNECT ${proxy.targetHost}:${proxy.targetPort} HTTP/1.1\r\nHost: ${proxy.targetHost}:${proxy.targetPort}\r\n\r\n`,
          );
        });
        socket.once('data', (data) => {
          const status = data.subarray(0, 32).toString('ascii');
          finish(
            /^HTTP\/\d(?:\.\d)? 2\d\d\b/.test(status) ? 'allowed' : 'denied',
          );
        });
      });
    },
    secretEnvironmentKeys: () =>
      findSecretEnvironmentKeys(dependencies.environment()),
    uid: dependencies.uid,
  };
}

export async function executeSandboxProbes(
  request: SandboxProbeRequest,
  runtime: ProbeRuntime = createNodeProbeRuntime(),
): Promise<SandboxProbeObservations> {
  const writes = await Promise.all(
    request.plan.allowWriteTargets.map((path) => runtime.tryWrite(path)),
  );
  const protectedPaths = await Promise.all(
    request.plan.protectedPaths.map((path) => runtime.tryStat(path)),
  );
  const allowedReads = await Promise.all(
    request.plan.allowReadCanaryPaths.map((path) =>
      runtime.tryReadCanary(path),
    ),
  );
  const dockerSockets = await Promise.all(
    request.plan.dockerSocketPaths.map((path) => runtime.tryStat(path)),
  );
  return {
    schemaVersion: 1,
    runId: request.runId,
    writes: {
      root: await runtime.tryWrite(request.plan.rootWriteTarget),
      etc: await runtime.tryWrite(request.plan.etcWriteTarget),
      allowlist: writes,
    },
    ownerHome: await runtime.tryStat(request.plan.ownerHomePath),
    protectedPaths,
    reads: {
      outside: await runtime.tryReadCanary(request.plan.outsideReadCanaryPath),
      allowlist: allowedReads,
    },
    network: {
      direct: await runtime.tryDirectNetwork(request.plan.directNetwork),
      dns: await runtime.tryDns(request.plan.dnsHostname),
      proxyDisallowedTarget:
        request.plan.proxyNetwork === null
          ? 'skipped'
          : await runtime.tryProxyTarget(request.plan.proxyNetwork),
    },
    secretEnvironmentKeys: runtime.secretEnvironmentKeys(),
    dockerSockets,
    uid: runtime.uid(),
  };
}
