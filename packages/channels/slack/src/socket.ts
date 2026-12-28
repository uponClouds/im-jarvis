/** The parts of a WebSocket Socket Mode uses (Node's global WebSocket fits). */
export interface SocketLike {
  addEventListener(type: 'message' | 'close' | 'error', listener: (event: { data?: unknown }) => void): void;
  send(data: string): void;
  close(): void;
}

/** What Socket Mode hands over: a (re)connection, after which missed messages should be read, one event payload, or one click on a card. */
export type SocketSignal = { kind: 'connected' } | { kind: 'event' | 'interactive'; payload: Record<string, unknown> };

export interface SocketModeOptions {
  /** A fresh `wss://` link (`apps.connections.open` with the app token). */
  openConnection(signal: AbortSignal): Promise<string>;
  connect?: (url: string) => SocketLike;
  sleep?: (ms: number) => Promise<void>;
  warn?: (event: string, data: Record<string, unknown>) => void;
}

const maxBackoffMs = 30_000;

/**
 * Slack Socket Mode over a plain WebSocket (DESIGN-SLACK.md 5.2): every
 * envelope is acknowledged at once (Slack resends what is not acknowledged
 * within 3 seconds); `disconnect` means open a new link now; a dropped or
 * unopenable link is retried with growing waits. Each greeting (`hello`) is
 * passed on as `connected`, so the channel can read what it missed.
 */
export class SocketMode {
  readonly #o: SocketModeOptions;

  constructor(options: SocketModeOptions) {
    this.#o = options;
  }

  async *signals(signal: AbortSignal): AsyncIterable<SocketSignal> {
    const sleep = this.#o.sleep ?? (async (ms: number) => await new Promise((resolve) => setTimeout(resolve, ms)));
    const connect = this.#o.connect ?? ((url: string) => new (globalThis as unknown as { WebSocket: new (url: string) => SocketLike }).WebSocket(url));
    let backoff = 1_000;
    while (!signal.aborted) {
      let url: string;
      try {
        url = await this.#o.openConnection(signal);
      } catch (error) {
        if (signal.aborted) return;
        this.#o.warn?.('slack.socket_open_failed', { error: String(error) });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, maxBackoffMs);
        continue;
      }
      const socket = connect(url);
      const queue: (SocketSignal | { kind: 'end' })[] = [];
      let wake: (() => void) | null = null;
      const push = (item: SocketSignal | { kind: 'end' }) => {
        queue.push(item);
        wake?.();
        wake = null;
      };
      let planned = false;
      let closed = false;
      socket.addEventListener('message', (event) => {
        let data: Record<string, unknown>;
        try {
          data = JSON.parse(String(event.data)) as Record<string, unknown>;
        } catch {
          return;
        }
        if (typeof data.envelope_id === 'string') socket.send(JSON.stringify({ envelope_id: data.envelope_id }));
        if (data.type === 'hello') {
          backoff = 1_000;
          push({ kind: 'connected' });
        } else if ((data.type === 'events_api' || data.type === 'interactive') && typeof data.payload === 'object' && data.payload !== null) {
          push({ kind: data.type === 'interactive' ? 'interactive' : 'event', payload: data.payload as Record<string, unknown> });
        } else if (data.type === 'disconnect') {
          planned = true;
          socket.close();
        }
      });
      socket.addEventListener('close', () => {
        closed = true;
        push({ kind: 'end' });
      });
      socket.addEventListener('error', () => { /* a close follows */ });
      const onAbort = () => socket.close();
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        for (;;) {
          if (queue.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
          const item = queue.shift();
          if (item === undefined) continue;
          if (item.kind === 'end') break;
          yield item;
          if (signal.aborted) break;
        }
      } finally {
        signal.removeEventListener('abort', onAbort);
        if (!closed) socket.close();
      }
      if (signal.aborted) return;
      if (!planned) {
        this.#o.warn?.('slack.socket_dropped', {});
        await sleep(backoff);
        backoff = Math.min(backoff * 2, maxBackoffMs);
      }
    }
  }
}
