import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { capabilityToolName } from '@im-jarvis/kernel';
import type { CapabilitySession } from '@im-jarvis/kernel';

const maxLine = 1024 * 1024;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Serves a task's capability session to a sandboxed worker as a minimal MCP
 * server over loopback TCP. The worker reaches it through `mcp-bridge.ts`,
 * which first sends `{"session": "<key>"}`; each key maps to one session and
 * is revoked when the worker run ends.
 */
export class HubMcpServer {
  readonly #sessions = new Map<string, CapabilitySession>();
  readonly #sockets = new Set<Socket>();
  #server: Server | null = null;

  async start(): Promise<number> {
    const server = createServer((socket) => this.#accept(socket));
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('hub MCP server failed to bind');
    return address.port;
  }

  register(session: CapabilitySession): { key: string; revoke(): void } {
    const key = randomBytes(32).toString('hex');
    this.#sessions.set(key, session);
    return { key, revoke: () => { this.#sessions.delete(key); } };
  }

  async stop(): Promise<void> {
    for (const socket of this.#sockets) socket.destroy();
    this.#sessions.clear();
    const server = this.#server;
    this.#server = null;
    if (server !== null) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  #accept(socket: Socket): void {
    this.#sockets.add(socket);
    socket.once('close', () => this.#sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(10 * 60_000, () => socket.destroy());
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    // readline re-emits the socket's errors (e.g. ECONNRESET when a bridge dies); unhandled,
    // one worker's broken connection would take the whole process down.
    lines.on('error', () => socket.destroy());
    let session: CapabilitySession | null = null;
    let key = '';
    const send = (message: Json) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
    };
    lines.on('line', (line) => {
      if (line.length > maxLine) {
        socket.destroy();
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(line) as unknown;
      } catch {
        socket.destroy();
        return;
      }
      if (session === null) {
        const candidate = isRecord(message) && typeof message.session === 'string' ? this.#sessions.get(message.session) : undefined;
        if (candidate === undefined) {
          socket.destroy();
          return;
        }
        session = candidate;
        key = (message as Json).session as string;
        return;
      }
      // A revoked session stops answering immediately.
      if (!this.#sessions.has(key)) {
        socket.destroy();
        return;
      }
      void handle(session, message).then((reply) => {
        if (reply !== null) send(reply);
      });
    });
  }
}

async function handle(session: CapabilitySession, message: unknown): Promise<Json | null> {
  if (!isRecord(message) || typeof message.method !== 'string') return null;
  const id = message.id;
  const hasId = typeof id === 'string' || typeof id === 'number';
  const params = isRecord(message.params) ? message.params : {};
  const result = (value: Json): Json | null => (hasId ? { jsonrpc: '2.0', id, result: value } : null);
  const error = (code: number, text: string): Json | null => (hasId ? { jsonrpc: '2.0', id, error: { code, message: text } } : null);

  switch (message.method) {
    case 'initialize':
      return result({
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'jarvis-hub', version: '0.0.0' },
      });
    case 'ping':
      return result({});
    case 'tools/list':
      return result({
        tools: session.capabilities.map((capability) => ({
          name: capabilityToolName(capability.name),
          description: capability.description,
          inputSchema: capability.parameters,
        })),
      });
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const capability = session.capabilities.find((candidate) => capabilityToolName(candidate.name) === name);
      if (capability === undefined) return error(-32602, 'unknown tool');
      const outcome = await session.invoke(capability.name, params.arguments ?? {});
      return outcome.status === 'ok'
        ? result({ content: [{ type: 'text', text: JSON.stringify(outcome.data) }], isError: false })
        : result({ content: [{ type: 'text', text: `${outcome.status}: ${outcome.reason}` }], isError: true });
    }
    default:
      return message.method.startsWith('notifications/') ? null : error(-32601, 'method not found');
  }
}
