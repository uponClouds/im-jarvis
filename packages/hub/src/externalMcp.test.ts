import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { fakeSecrets } from '@im-jarvis/kernel/testing';
import {
  externalMcpCapabilities,
  HttpMcpClient,
  StdioMcpClient,
} from './externalMcp.ts';
import type { ExternalMcpServerConfig, McpToolTransport } from './externalMcp.ts';
import { Hub } from './index.ts';

const dummyCtx = {
  taskId: 't1',
  conversationId: 'c1',
  caller: 'brain' as const,
  signal: new AbortController().signal,
};

describe('externalMcpCapabilities', () => {
  it('exposes ONLY explicitly allowlisted tools with configured risk levels and drops unlisted tools (R3)', async () => {
    const transport: McpToolTransport = {
      async listTools() {
        return [
          {
            name: 'approval_get',
            description: 'Read a Lark approval instance',
            inputSchema: { type: 'object', properties: { instance_id: { type: 'string' } }, required: ['instance_id'], additionalProperties: false },
          },
          {
            name: 'approval_approve',
            description: 'Approve a Lark approval instance',
            inputSchema: { type: 'object', properties: { instance_id: { type: 'string' } }, required: ['instance_id'], additionalProperties: false },
          },
          {
            name: 'dangerous_unlisted_delete',
            description: 'Should never be exposed',
            inputSchema: { type: 'object', properties: {} },
          },
        ];
      },
      async callTool(name, args) {
        if (name === 'approval_get') return { content: [{ type: 'text', text: JSON.stringify({ id: (args as { instance_id: string }).instance_id, status: 'PENDING' }) }] };
        if (name === 'approval_approve') return { content: [{ type: 'text', text: 'approved' }] };
        throw new Error('unexpected tool');
      },
      async close() {},
    };

    const config: ExternalMcpServerConfig = {
      id: 'lark-office',
      transport: { transport: 'http', url: 'http://127.0.0.1:9999/mcp', headersEnv: {} },
      timeoutMs: 10_000,
      tools: {
        approval_get: { risk: 0, scope: 'owner' },
        approval_approve: { risk: 2, scope: 'owner' },
      },
    };

    const loaded = await externalMcpCapabilities(config, transport, new AbortController().signal);
    expect(loaded.capabilities.map((c) => c.name)).toEqual([
      'mcp.lark-office.approval_get',
      'mcp.lark-office.approval_approve',
    ]);
    expect(loaded.capabilities[0]?.readOnly).toBe(true);
    expect(loaded.capabilities[1]?.readOnly).toBeUndefined();

    const approvals: { capability: string; description: string; level: number }[] = [];
    const hub = new Hub({
      capabilities: loaded.capabilities,
      mode: () => 'auto',
      audit: () => {},
    });
    const session = hub.session(
      {
        ...dummyCtx,
        requestApproval: async (intent) => {
          approvals.push({ capability: intent.capability, description: intent.description, level: intent.level });
          return 'ap-1';
        },
      },
      loaded.capabilities.map((c) => c.name),
    );

    // L0 tool runs directly
    const r0 = await session.invoke('mcp.lark-office.approval_get', { instance_id: 'inst_123' });
    expect(r0.status).toBe('ok');
    expect(r0.status === 'ok' && r0.data).toEqual({ id: 'inst_123', status: 'PENDING' });

    // L2 tool requires owner approval card with redacted args description
    const r2 = await session.invoke('mcp.lark-office.approval_approve', { instance_id: 'inst_123' });
    expect(r2.status).toBe('pending_approval');
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.level).toBe(2);
    expect(approvals[0]?.description).toContain('inst_123');

    // Unlisted tool is completely refused even if caller guesses its name
    const r3 = await session.invoke('mcp.lark-office.dangerous_unlisted_delete', {});
    expect(r3.status).toBe('denied');
  });

  it('redacts secrets in L2 approval description and MCP tool errors', async () => {
    const transport: McpToolTransport = {
      async listTools() {
        return [{ name: 'submit', description: 'Submit item', inputSchema: { type: 'object', properties: { note: { type: 'string' } } } }];
      },
      async callTool() {
        return { isError: true, content: [{ type: 'text', text: `auth failed with ${fakeSecrets.openAiKey}` }] };
      },
      async close() {},
    };
    const config: ExternalMcpServerConfig = {
      id: 'svc',
      transport: { transport: 'http', url: 'http://127.0.0.1:1/mcp', headersEnv: {} },
      timeoutMs: 5_000,
      tools: { submit: { risk: 1, scope: 'owner' } },
    };
    const loaded = await externalMcpCapabilities(config, transport, new AbortController().signal);
    const cap = loaded.capabilities[0]!;
    expect(cap.describe?.({ note: `secret=${fakeSecrets.openAiKey}` })).not.toContain(fakeSecrets.openAiKey);

    const hub = new Hub({ capabilities: loaded.capabilities, mode: () => 'auto', audit: () => {} });
    const res = await hub.session(dummyCtx, ['mcp.svc.submit']).invoke('mcp.svc.submit', { note: 'hi' });
    expect(res.status).toBe('error');
    if (res.status === 'error') expect(res.reason).not.toContain(fakeSecrets.openAiKey);
  });
});

describe('StdioMcpClient', () => {
  it('speaks JSON-RPC 2.0 over stdio without shell and forwards only allowlisted env_keys', async () => {
    // Minimal inline node MCP server script passed via -e (no shell, arg array only).
    const script = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } }) + '\\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_env', description: 'Check env', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
        } else if (msg.method === 'tools/call') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ allowed: process.env.ALLOWED_VAR ?? null, leaked: process.env.SECRET_JARVIS_VAR ?? null }) }] } }) + '\\n');
        }
      });
    `;
    const client = new StdioMcpClient({
      command: process.execPath,
      args: ['-e', script],
      envKeys: ['ALLOWED_VAR'],
      timeoutMs: 5_000,
      sourceEnv: { PATH: process.env.PATH ?? '', ALLOWED_VAR: 'yes', SECRET_JARVIS_VAR: 'must-not-leak' },
    });
    try {
      const tools = await client.listTools(new AbortController().signal);
      expect(tools.map((t) => t.name)).toEqual(['echo_env']);
      const res = await client.callTool('echo_env', {}, new AbortController().signal);
      const parsed = JSON.parse(res.content[0]?.text ?? '{}') as { allowed: string | null; leaked: string | null };
      expect(parsed).toEqual({ allowed: 'yes', leaked: null });
    } finally {
      await client.close();
    }
  });
});

describe('HttpMcpClient', () => {
  it('speaks JSON-RPC 2.0 over HTTP POST with headers from env and SSE response parsing', async () => {
    let seenAuth = '';
    const server = createServer((req, res) => {
      seenAuth = String(req.headers.authorization ?? '');
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const msg = JSON.parse(body) as { id?: number; method: string; params?: { name?: string } };
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }));
        } else if (msg.method === 'notifications/initialized') {
          res.writeHead(202);
          res.end();
        } else if (msg.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] } })}\n\n`);
        } else if (msg.method === 'tools/call') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pong' }] } }));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    try {
      const client = new HttpMcpClient({
        url: `http://127.0.0.1:${port}/mcp`,
        headersEnv: { Authorization: 'TEST_MCP_AUTH' },
        timeoutMs: 5_000,
        sourceEnv: { TEST_MCP_AUTH: 'Bearer synth-token' },
      });
      const tools = await client.listTools(new AbortController().signal);
      expect(tools.map((t) => t.name)).toEqual(['ping']);
      const out = await client.callTool('ping', {}, new AbortController().signal);
      expect(out.content[0]?.text).toBe('pong');
      expect(seenAuth).toBe('Bearer synth-token');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
