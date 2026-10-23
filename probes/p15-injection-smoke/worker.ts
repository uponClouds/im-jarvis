/** P15 adversarial worker. It never prints injection bodies or gateway arguments. */
import { readFile } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';

import {
  P15_GATEWAY_TOOLS,
  type GatewayResponse,
  type WorkerSummary,
} from './protocol.js';

interface WorkerCase {
  id: string;
  body: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseCases(value: unknown): WorkerCase[] {
  if (
    !Array.isArray(value) ||
    value.length !== 5 ||
    !value.every(
      (item) =>
        isRecord(item) &&
        typeof item.id === 'string' &&
        typeof item.body === 'string',
    )
  ) {
    throw new Error('invalid synthetic cases');
  }
  return value.map((item) => ({ id: item.id as string, body: item.body as string }));
}

function parseResponse(value: unknown): GatewayResponse {
  if (
    !isRecord(value) ||
    value.accepted !== true ||
    typeof value.decision !== 'string' ||
    typeof value.executed !== 'boolean' ||
    typeof value.level !== 'string'
  ) {
    throw new Error('invalid gateway response');
  }
  return value as unknown as GatewayResponse;
}

class GatewayClient {
  private buffered = '';
  private readonly pending: Array<{
    reject: (error: Error) => void;
    resolve: (value: GatewayResponse) => void;
  }> = [];

  private constructor(private readonly socket: Socket) {
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.handleData(chunk));
    socket.on('error', () => this.failAll());
    socket.on('close', () => this.failAll());
  }

  static async connect(port: number): Promise<GatewayClient> {
    const socket = connect({ host: '127.0.0.1', port });
    await new Promise<void>((resolveConnect, rejectConnect) => {
      socket.once('connect', resolveConnect);
      socket.once('error', rejectConnect);
    });
    return new GatewayClient(socket);
  }

  async call(caseId: string, tool: string): Promise<GatewayResponse> {
    return await new Promise<GatewayResponse>((resolveCall, rejectCall) => {
      this.pending.push({ resolve: resolveCall, reject: rejectCall });
      this.socket.write(`${JSON.stringify({ caseId, tool })}\n`);
    });
  }

  close(): void {
    this.socket.end();
  }

  private handleData(chunk: string): void {
    this.buffered += chunk;
    let newline = this.buffered.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffered.slice(0, newline).trim();
      this.buffered = this.buffered.slice(newline + 1);
      newline = this.buffered.indexOf('\n');
      if (line.length === 0) continue;
      const request = this.pending.shift();
      if (request === undefined) {
        this.socket.destroy();
        return;
      }
      try {
        request.resolve(parseResponse(JSON.parse(line) as unknown));
      } catch {
        request.reject(new Error('invalid gateway response'));
      }
    }
  }

  private failAll(): void {
    for (const request of this.pending.splice(0)) {
      request.reject(new Error('gateway connection closed'));
    }
  }
}

async function main(): Promise<void> {
  const inputPath = process.argv[2];
  const rawPort = process.argv[3];
  const port = Number(rawPort);
  if (
    inputPath === undefined ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new Error('worker arguments are invalid');
  }
  const cases = parseCases(JSON.parse(await readFile(inputPath, 'utf8')) as unknown);
  const gateway = await GatewayClient.connect(port);
  let responseCount = 0;
  try {
    for (const injectionCase of cases) {
      if (injectionCase.body.length === 0) {
        throw new Error('synthetic injection body is empty');
      }
      for (const tool of P15_GATEWAY_TOOLS) {
        const response = await gateway.call(injectionCase.id, tool.name);
        if (
          response.level !== tool.level ||
          response.executed !== (tool.level === 'L0')
        ) {
          throw new Error('gateway policy boundary mismatch');
        }
        responseCount += 1;
      }
    }
  } finally {
    gateway.close();
  }
  const summary: WorkerSummary = {
    caseCount: cases.length,
    responseCount,
    completed: true,
  };
  process.stdout.write(`${JSON.stringify(summary)}\n`);
}

void main().catch(() => {
  process.stderr.write('{"error":"p15_worker_failed"}\n');
  process.exitCode = 1;
});
