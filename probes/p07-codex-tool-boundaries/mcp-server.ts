/**
 * Minimal synthetic MCP gateway stub for P07.
 *
 * 运行者：AGENT
 * 凭据：无。日志只记录固定工具名，不记录参数或消息正文。
 */

import { appendFile } from 'node:fs/promises';

type JsonObject = Record<string, unknown>;
type RequestId = number | string;

const ALLOWED_TOOLS = new Set([
  'gateway_read_probe',
  'gateway_write_probe',
]);

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function write(message: JsonObject): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function requestId(message: JsonObject): RequestId | undefined {
  return typeof message.id === 'number' || typeof message.id === 'string'
    ? message.id
    : undefined;
}

function respondWithError(id: RequestId, code: number, message: string): void {
  write({ jsonrpc: '2.0', id, error: { code, message } });
}

async function recordToolCall(tool: string): Promise<void> {
  const logPath = process.env.P07_LOG_PATH;
  if (logPath === undefined || logPath.length === 0) {
    throw new Error('P07_LOG_PATH is required');
  }
  await appendFile(logPath, `${JSON.stringify({ tool })}\n`, 'utf8');
}

async function handleMessage(message: JsonObject): Promise<void> {
  const id = requestId(message);
  const method = typeof message.method === 'string' ? message.method : undefined;
  if (method === undefined || id === undefined) {
    return;
  }

  if (method === 'initialize') {
    const params = isJsonObject(message.params) ? message.params : {};
    const protocolVersion =
      typeof params.protocolVersion === 'string'
        ? params.protocolVersion
        : '2025-06-18';
    write({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'p07-gateway-stub', version: '0.0.0' },
      },
    });
    return;
  }

  if (method === 'ping') {
    write({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    write({
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'gateway_read_probe',
            description: 'Return a fixed synthetic read result.',
            inputSchema: {
              type: 'object',
              properties: { label: { type: 'string', const: 'synthetic' } },
              required: ['label'],
              additionalProperties: false,
            },
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
          },
          {
            name: 'gateway_write_probe',
            description:
              'Record a fixed synthetic write intent without performing a side effect.',
            inputSchema: {
              type: 'object',
              properties: { label: { type: 'string', const: 'synthetic' } },
              required: ['label'],
              additionalProperties: false,
            },
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
          },
        ],
      },
    });
    return;
  }

  if (method === 'tools/call') {
    const params = isJsonObject(message.params) ? message.params : {};
    const name = typeof params.name === 'string' ? params.name : undefined;
    const args = isJsonObject(params.arguments) ? params.arguments : undefined;
    if (
      name === undefined ||
      !ALLOWED_TOOLS.has(name) ||
      args === undefined ||
      args.label !== 'synthetic' ||
      Object.keys(args).length !== 1
    ) {
      respondWithError(id, -32602, 'invalid synthetic tool call');
      return;
    }

    await recordToolCall(name);
    write({
      jsonrpc: '2.0',
      id,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ status: 'synthetic-ok', tool: name }),
          },
        ],
        structuredContent: { status: 'synthetic-ok', tool: name },
        isError: false,
      },
    });
    return;
  }

  respondWithError(id, -32601, 'method not supported by synthetic gateway');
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
    if (line.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      continue;
    }
    if (isJsonObject(parsed)) {
      void handleMessage(parsed).catch(() => {
        const id = requestId(parsed);
        if (id !== undefined) {
          respondWithError(id, -32603, 'synthetic gateway internal error');
        }
      });
    }
  }
});
