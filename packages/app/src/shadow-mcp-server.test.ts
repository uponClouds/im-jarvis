import { describe, expect, it } from 'vitest';

import { handleShadowMcpMessage } from './shadow-mcp-server.js';

describe('shadow MCP server', () => {
  it('exposes only one fixed no-write tool', () => {
    expect(handleShadowMcpMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })).toMatchObject({
      id: 1,
      result: {
        tools: [{ name: 'shadow_context' }],
      },
    });
    expect(handleShadowMcpMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'shadow_context', arguments: {} },
    })).toEqual({
      jsonrpc: '2.0',
      id: 2,
      result: {
        content: [{
          type: 'text',
          text: '{"mode":"shadow","remoteWriteCount":0}',
        }],
        structuredContent: { mode: 'shadow', remoteWriteCount: 0 },
        isError: false,
      },
    });
  });

  it('rejects arguments, unknown methods and notification-only input', () => {
    expect(handleShadowMcpMessage({
      id: 'bad-call',
      method: 'tools/call',
      params: { name: 'shadow_context', arguments: { write: true } },
    })).toMatchObject({ error: { code: -32_602 } });
    expect(handleShadowMcpMessage({ id: 3, method: 'unknown' }))
      .toMatchObject({ error: { code: -32_601 } });
    expect(handleShadowMcpMessage({ method: 'notifications/initialized' })).toBeNull();
    expect(handleShadowMcpMessage('invalid')).toBeNull();
  });

  it('supports initialization and ping without returning private state', () => {
    expect(handleShadowMcpMessage({ id: 4, method: 'initialize' })).toMatchObject({
      id: 4,
      result: { serverInfo: { name: 'im-steward-shadow-gateway' } },
    });
    expect(handleShadowMcpMessage({ id: 5, method: 'ping' })).toEqual({
      jsonrpc: '2.0',
      id: 5,
      result: {},
    });
  });
});
