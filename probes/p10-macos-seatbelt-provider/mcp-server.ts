/** P10 synthetic stdio gateway. Logs only the fixed tool name. */

import { appendFile } from 'node:fs/promises';

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function write(value: JsonObject): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

async function handle(message: JsonObject): Promise<void> {
  if (typeof message.method !== 'string') return;
  const eventLogPath = process.env.P10_EVENT_LOG_PATH;
  if (
    eventLogPath !== undefined &&
    new Set([
      'initialize',
      'notifications/initialized',
      'tools/call',
      'tools/list',
    ]).has(message.method)
  ) {
    await appendFile(
      eventLogPath,
      `${JSON.stringify({ event: message.method })}\n`,
      'utf8',
    );
  }
  const id =
    typeof message.id === 'number' || typeof message.id === 'string'
      ? message.id
      : undefined;
  if (id === undefined) return;
  if (message.method === 'initialize') {
    write({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'p10-gateway', version: '0.0.0' },
      },
    });
    return;
  }
  if (message.method === 'ping') {
    write({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (message.method === 'tools/list') {
    write({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'gateway_probe',
            description: 'Return a fixed synthetic result.',
            inputSchema: {
              type: 'object',
              properties: { label: { type: 'string', const: 'synthetic' } },
              required: ['label'],
              additionalProperties: false,
            },
          },
        ],
      },
    });
    return;
  }
  if (message.method === 'tools/call') {
    const params = isRecord(message.params) ? message.params : {};
    const args = isRecord(params.arguments) ? params.arguments : {};
    if (params.name !== 'gateway_probe' || args.label !== 'synthetic') {
      write({ jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid call' } });
      return;
    }
    const logPath = process.env.P10_LOG_PATH;
    if (logPath === undefined) throw new Error('P10_LOG_PATH is required');
    await appendFile(logPath, '{"tool":"gateway_probe"}\n', 'utf8');
    write({
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: '{"status":"synthetic-ok"}' }],
        structuredContent: { status: 'synthetic-ok' },
        isError: false,
      },
    });
    return;
  }
  write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'unsupported' } });
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf('\n');
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf('\n');
    if (line.length === 0) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isRecord(parsed)) void handle(parsed);
    } catch {
      // Ignore malformed input without echoing it.
    }
  }
});
