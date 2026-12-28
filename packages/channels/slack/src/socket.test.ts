import { describe, expect, it } from 'vitest';
import { SocketMode } from './socket.ts';
import type { SocketLike, SocketSignal } from './socket.ts';

class FakeSocket implements SocketLike {
  readonly sent: string[] = [];
  closed = false;
  readonly #listeners = new Map<string, ((event: { data?: unknown }) => void)[]>();

  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.emit('close');
  }

  emit(type: string, data?: unknown): void {
    for (const listener of this.#listeners.get(type) ?? []) listener({ data: data === undefined ? undefined : JSON.stringify(data) });
  }
}

describe('SocketMode', () => {
  it('acknowledges every envelope, hands over its payload, and reconnects when Slack says disconnect', async () => {
    const sockets: FakeSocket[] = [];
    const opened: string[] = [];
    const controller = new AbortController();
    const socketMode = new SocketMode({
      openConnection: async () => {
        opened.push('open');
        return `wss://example.test/link/${opened.length}`;
      },
      connect: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        // Slack greets, then sends work.
        queueMicrotask(() => {
          socket.emit('message', { type: 'hello' });
          if (sockets.length === 1) {
            socket.emit('message', { type: 'events_api', envelope_id: 'env-1', payload: { event: { type: 'message', text: 'hi' } } });
            socket.emit('message', { type: 'disconnect', reason: 'refresh_requested' });
          } else {
            socket.emit('message', { type: 'events_api', envelope_id: 'env-2', payload: { event: { type: 'message', text: 'again' } } });
          }
        });
        return socket;
      },
      sleep: async () => {},
    });
    const seen: SocketSignal[] = [];
    for await (const signal of socketMode.signals(controller.signal)) {
      seen.push(signal);
      if (seen.filter((entry) => entry.kind === 'event').length === 2) controller.abort();
    }
    expect(seen.map((entry) => entry.kind)).toEqual(['connected', 'event', 'connected', 'event']);
    expect(seen[1]).toMatchObject({ kind: 'event', payload: { event: { text: 'hi' } } });
    expect(sockets[0]?.sent.map((data) => JSON.parse(data) as unknown)).toEqual([{ envelope_id: 'env-1' }]);
    expect(sockets[0]?.closed).toBe(true);
    expect(opened).toHaveLength(2);
  });

  it('acknowledges a click on a card and hands it over as one', async () => {
    const socket = new FakeSocket();
    const controller = new AbortController();
    const socketMode = new SocketMode({
      openConnection: async () => 'wss://example.test/link',
      connect: () => {
        queueMicrotask(() => { socket.emit('message', { type: 'interactive', envelope_id: 'env-1', payload: { type: 'block_actions' } }); });
        return socket;
      },
    });
    const seen: SocketSignal[] = [];
    for await (const signal of socketMode.signals(controller.signal)) {
      seen.push(signal);
      controller.abort();
    }
    expect(seen).toEqual([{ kind: 'interactive', payload: { type: 'block_actions' } }]);
    expect(socket.sent).toEqual([JSON.stringify({ envelope_id: 'env-1' })]);
  });

  it('backs off and opens a new link when the connection drops or cannot be opened', async () => {
    const waits: number[] = [];
    let attempts = 0;
    const controller = new AbortController();
    const socketMode = new SocketMode({
      openConnection: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('slack apps.connections.open: http_503');
        return 'wss://example.test/link';
      },
      connect: () => {
        const socket = new FakeSocket();
        queueMicrotask(() => {
          socket.emit('message', { type: 'hello' });
          if (attempts === 2) socket.emit('close');
        });
        return socket;
      },
      sleep: async (ms) => { waits.push(ms); },
    });
    const seen: string[] = [];
    for await (const signal of socketMode.signals(controller.signal)) {
      seen.push(signal.kind);
      if (seen.length === 2) controller.abort();
    }
    expect(seen).toEqual(['connected', 'connected']);
    expect(waits.length).toBeGreaterThanOrEqual(2);
    expect(waits[0]).toBe(1_000);
  });
});
