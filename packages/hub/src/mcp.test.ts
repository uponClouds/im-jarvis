import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import type { CapabilitySession } from '@im-jarvis/kernel';
import { Type } from 'typebox';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mcpBridgePath } from './index.ts';
import { HubMcpServer } from './mcp.ts';

const session = (invoke: CapabilitySession['invoke'] = vi.fn(async () => ({ status: 'ok' as const, data: { title: 'bug' } }))): CapabilitySession => ({
  capabilities: [{ name: 'github.issue.read', description: '读 issue', parameters: Type.Object({ number: Type.Integer() }) }],
  invoke,
});

function client(port: number) {
  const socket = connect({ host: '127.0.0.1', port });
  const lines = createInterface({ input: socket });
  const queue: unknown[] = [];
  const waiters: ((value: unknown) => void)[] = [];
  lines.on('line', (line) => {
    const value = JSON.parse(line) as unknown;
    const waiter = waiters.shift();
    if (waiter === undefined) queue.push(value);
    else waiter(value);
  });
  return {
    socket,
    send: (value: unknown) => socket.write(`${JSON.stringify(value)}\n`),
    next: async () => (queue.length > 0 ? queue.shift() : await new Promise((resolve) => waiters.push(resolve))),
    closed: new Promise<void>((resolve) => socket.once('close', () => resolve())),
  };
}

let server: HubMcpServer;
afterEach(async () => { await server.stop(); });

describe('HubMcpServer', () => {
  it('serves tools/list and tools/call for a registered session', async () => {
    server = new HubMcpServer();
    const port = await server.start();
    const invoke = vi.fn(async () => ({ status: 'ok' as const, data: { title: 'bug' } }));
    const { key } = server.register(session(invoke));
    const c = client(port);
    c.send({ session: key });
    c.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    expect(await c.next()).toMatchObject({ id: 1, result: { serverInfo: { name: 'jarvis-hub' } } });
    c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    c.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(await c.next()).toMatchObject({ id: 2, result: { tools: [{ name: 'github_issue_read' }] } });
    c.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'github_issue_read', arguments: { number: 7 } } });
    expect(await c.next()).toEqual({ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: '{"title":"bug"}' }], isError: false } });
    expect(invoke).toHaveBeenCalledWith('github.issue.read', { number: 7 });
    c.socket.destroy();
  });

  it('reports hub refusals as tool errors', async () => {
    server = new HubMcpServer();
    const port = await server.start();
    const { key } = server.register(session(vi.fn(async () => ({ status: 'denied' as const, reason: 'forbidden' }))));
    const c = client(port);
    c.send({ session: key });
    c.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'github_issue_read', arguments: {} } });
    expect(await c.next()).toMatchObject({ result: { isError: true, content: [{ text: 'denied: forbidden' }] } });
    c.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'shell_exec', arguments: {} } });
    expect(await c.next()).toMatchObject({ error: { code: -32602 } });
    c.socket.destroy();
  });

  it('drops connections with an unknown or revoked session key', async () => {
    server = new HubMcpServer();
    const port = await server.start();
    const bad = client(port);
    bad.send({ session: 'nope' });
    await bad.closed;
    const { key, revoke } = server.register(session());
    const c = client(port);
    c.send({ session: key });
    revoke();
    c.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    await c.closed;
  });

  it('is reachable through the stdio bridge script', async () => {
    server = new HubMcpServer();
    const port = await server.start();
    const { key } = server.register(session());
    const child = spawn(process.execPath, [mcpBridgePath], {
      env: { JARVIS_HUB_PORT: String(port), JARVIS_HUB_SESSION: key },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const lines = createInterface({ input: child.stdout });
    const first = new Promise((resolve) => lines.once('line', (line) => resolve(JSON.parse(line))));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' })}\n`);
    expect(await first).toMatchObject({ id: 9, result: { tools: [{ name: 'github_issue_read' }] } });
    child.stdin.end();
    await new Promise((resolve) => child.once('exit', resolve));
  });
});
