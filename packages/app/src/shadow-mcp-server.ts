import { pathToFileURL } from 'node:url';

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function handleShadowMcpMessage(value: unknown): JsonObject | null {
  if (!isRecord(value)) return null;
  const message = value;
  const id = typeof message.id === 'string' || typeof message.id === 'number'
    ? message.id
    : undefined;
  if (id === undefined || typeof message.method !== 'string') return null;
  if (message.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'im-steward-shadow-gateway', version: '0.0.0' },
      },
    };
  }
  if (message.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  if (message.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [{
          name: 'shadow_context',
          description: 'Return fixed local shadow-mode capability metadata.',
          inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
          },
        }],
      },
    };
  }
  if (message.method === 'tools/call') {
    const params = isRecord(message.params) ? message.params : {};
    const args = isRecord(params.arguments) ? params.arguments : {};
    if (params.name !== 'shadow_context' || Object.keys(args).length !== 0) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32_602, message: 'invalid shadow tool call' },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{
          type: 'text',
          text: '{"mode":"shadow","remoteWriteCount":0}',
        }],
        structuredContent: { mode: 'shadow', remoteWriteCount: 0 },
        isError: false,
      },
    };
  }
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32_601, message: 'unsupported request' },
  };
}

export function startShadowMcpServer(): void {
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 1024 * 1024) {
      process.exitCode = 1;
      process.stdin.destroy();
      return;
    }
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
      if (line.length === 0) continue;
      try {
        const response = handleShadowMcpMessage(JSON.parse(line) as unknown);
        if (response !== null) {
          process.stdout.write(`${JSON.stringify(response)}\n`);
        }
      } catch {
        // Malformed data is ignored and never echoed.
      }
    }
  });
}

const entrypoint = process.argv[1];
if (
  entrypoint !== undefined &&
  import.meta.url === pathToFileURL(entrypoint).href
) {
  startShadowMcpServer();
}
