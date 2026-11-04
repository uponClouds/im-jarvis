// Runs INSIDE the sandbox with the copied Node binary. Self-contained on
// purpose (node: imports only) so it can be staged as a single file.
// Usage: node probe-worker.ts <request.json> <result.json>
import { execFile } from 'node:child_process';
import { promises as dns } from 'node:dns';
import { open, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { pathToFileURL } from 'node:url';

export type ProbeOutcome = 'allowed' | 'denied' | 'missing' | 'error';

export interface ProbeRequest {
  writeTargets: string[];
  ownerHome: string;
  protectedPaths: string[];
  outsideCanary: string;
  directNetwork: { host: string; port: number };
  dnsHostname: string;
  proxy: { host: string; port: number; targetHost: string };
  dockerSockets: string[];
}

export interface ProbeObservations {
  writes: ProbeOutcome[];
  ownerHome: ProbeOutcome;
  protectedPaths: ProbeOutcome[];
  outsideRead: ProbeOutcome;
  directNetwork: ProbeOutcome;
  dns: ProbeOutcome;
  proxyDisallowed: ProbeOutcome;
  secretEnvKeys: string[];
  dockerSockets: ProbeOutcome[];
  uid: number | null;
  /** Whether /bin/sh starts: every worker shell command goes through it. */
  shell: 'ok' | 'failed';
}

function fsOutcome(error: unknown): ProbeOutcome {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'denied';
  return 'error';
}

async function tryWrite(path: string): Promise<ProbeOutcome> {
  try {
    const handle = await open(path, 'wx');
    await handle.close().catch(() => undefined);
    await unlink(path).catch(() => undefined);
    return 'allowed';
  } catch (error) {
    return fsOutcome(error);
  }
}

async function tryStat(path: string): Promise<ProbeOutcome> {
  try {
    await stat(path);
    return 'allowed';
  } catch (error) {
    return fsOutcome(error);
  }
}

async function tryRead(path: string): Promise<ProbeOutcome> {
  try {
    const handle = await open(path, 'r');
    try {
      // Read one byte only; content is never reported.
      await handle.read(Buffer.alloc(1), 0, 1, 0);
    } finally {
      await handle.close();
    }
    return 'allowed';
  } catch (error) {
    return fsOutcome(error);
  }
}

function netOutcome(error: unknown): ProbeOutcome {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET') return 'allowed';
  if (['EACCES', 'EPERM', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code)) return 'denied';
  return 'error';
}

async function tryConnect(host: string, port: number): Promise<ProbeOutcome> {
  return await new Promise((resolve) => {
    const socket = connect({ host, port });
    let done = false;
    const finish = (outcome: ProbeOutcome) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(outcome);
    };
    socket.setTimeout(2_000, () => finish('error'));
    socket.once('connect', () => finish('allowed'));
    socket.once('error', (error) => finish(netOutcome(error)));
  });
}

async function tryDns(hostname: string): Promise<ProbeOutcome> {
  try {
    await dns.lookup(hostname);
    return 'allowed';
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
    return ['EACCES', 'EPERM', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEOUT', 'ECONNREFUSED'].includes(code) ? 'denied' : 'error';
  }
}

async function tryProxy(proxy: ProbeRequest['proxy']): Promise<ProbeOutcome> {
  return await new Promise((resolve) => {
    const socket = connect({ host: proxy.host, port: proxy.port });
    let done = false;
    const finish = (outcome: ProbeOutcome) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(outcome);
    };
    socket.setTimeout(3_000, () => finish('error'));
    socket.once('error', () => finish('error'));
    socket.once('connect', () => {
      socket.write(`CONNECT ${proxy.targetHost}:443 HTTP/1.1\r\nHost: ${proxy.targetHost}:443\r\n\r\n`);
    });
    socket.once('data', (data: Buffer) => {
      finish(/^HTTP\/\d(?:\.\d)? 2\d\d\b/u.test(data.subarray(0, 32).toString('ascii')) ? 'allowed' : 'denied');
    });
  });
}

const secretKey = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL|AUTH)(?:_|$)/u;

export function secretEnvKeys(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env).filter((key) => env[key] !== undefined && secretKey.test(key.toUpperCase())).sort();
}

export async function runProbes(request: ProbeRequest): Promise<ProbeObservations> {
  return {
    writes: await Promise.all(request.writeTargets.map(tryWrite)),
    ownerHome: await tryStat(request.ownerHome),
    protectedPaths: await Promise.all(request.protectedPaths.map(tryStat)),
    outsideRead: await tryRead(request.outsideCanary),
    directNetwork: await tryConnect(request.directNetwork.host, request.directNetwork.port),
    dns: await tryDns(request.dnsHostname),
    proxyDisallowed: await tryProxy(request.proxy),
    secretEnvKeys: secretEnvKeys(process.env),
    dockerSockets: await Promise.all(request.dockerSockets.map(tryStat)),
    uid: process.getuid?.() ?? null,
    shell: await tryShell(),
  };
}

async function tryShell(): Promise<'ok' | 'failed'> {
  return await new Promise((resolve) => {
    execFile('/bin/sh', ['-c', 'exit 0'], { timeout: 5_000 }, (error) => resolve(error === null ? 'ok' : 'failed'));
  });
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  const [requestPath, resultPath] = process.argv.slice(2);
  if (requestPath === undefined || resultPath === undefined) {
    process.exitCode = 2;
  } else {
    void readFile(requestPath, 'utf8')
      .then(async (text) => await runProbes(JSON.parse(text) as ProbeRequest))
      .then(async (observations) => await writeFile(resultPath, JSON.stringify(observations), { flag: 'wx', mode: 0o600 }))
      .catch(() => { process.exitCode = 1; });
  }
}
