import { describe, expect, it } from 'vitest';
import { createMcpTransport } from './externalMcp.ts';
import { mcpPresets, oauthKeychainVar, resolveMcpPreset } from './mcpCatalog.ts';
import {
  buildAuthorizationUrl,
  discoverOAuthMetadata,
  exchangeOAuthCode,
  generatePkce,
  McpAuthRequiredError,
  parseOAuthTokenBundle,
  refreshOAuthToken,
  registerOAuthClient,
  serializeOAuthTokenBundle,
  startLoopbackOAuthCallback,
} from './mcpOAuth.ts';

describe('mcpCatalog', () => {
  it('resolves official presets by id and aliases and derives valid Keychain var names', () => {
    expect(mcpPresets.length).toBeGreaterThanOrEqual(8);
    expect(resolveMcpPreset('linear')).toMatchObject({ id: 'linear', url: 'https://mcp.linear.app/mcp' });
    expect(resolveMcpPreset('Linear')).toMatchObject({ id: 'linear' });
    expect(resolveMcpPreset('jira')).toMatchObject({ id: 'atlassian', url: 'https://mcp.atlassian.com/v1/mcp' });
    expect(resolveMcpPreset('confluence')).toMatchObject({ id: 'atlassian' });
    expect(resolveMcpPreset('unknown-xyz')).toBeNull();
    expect(oauthKeychainVar('linear')).toBe('MCP_OAUTH_LINEAR');
    expect(oauthKeychainVar('my-custom_1')).toBe('MCP_OAUTH_MY_CUSTOM_1');
  });
});

describe('mcpOAuth 2.1 flow', () => {
  it('discovers protected resource and authorization server metadata, registers client via DCR, builds PKCE URL, and exchanges/refreshes tokens', async () => {
    const requests: { url: string; method: string; body?: string }[] = [];
    const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      requests.push({ url, method, ...(body === undefined ? {} : { body }) });

      if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
        return new Response(JSON.stringify({
          resource: 'https://mcp.example.com/mcp',
          authorization_servers: ['https://auth.example.com'],
          scopes_supported: ['read', 'write'],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
        return new Response(JSON.stringify({
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: 'https://auth.example.com/token',
          registration_endpoint: 'https://auth.example.com/register',
          code_challenge_methods_supported: ['S256'],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url === 'https://auth.example.com/register' && method === 'POST') {
        return new Response(JSON.stringify({ client_id: 'dyn-client-123' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://auth.example.com/token' && method === 'POST') {
        const params = new URLSearchParams(body ?? '');
        if (params.get('grant_type') === 'authorization_code') {
          expect(params.get('code')).toBe('auth-code-xyz');
          expect(params.get('client_id')).toBe('dyn-client-123');
          expect(params.get('code_verifier')).toBeTruthy();
          return new Response(JSON.stringify({
            access_token: 'synthetic-access-1',
            refresh_token: 'synthetic-refresh-1',
            expires_in: 3600,
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (params.get('grant_type') === 'refresh_token') {
          expect(params.get('refresh_token')).toBe('synthetic-refresh-1');
          return new Response(JSON.stringify({
            access_token: 'synthetic-access-2',
            refresh_token: 'synthetic-refresh-2',
            expires_in: 3600,
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
      return new Response('not found', { status: 404 });
    };

    const wwwAuth = 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"';
    const meta = await discoverOAuthMetadata('https://mcp.example.com/mcp', wwwAuth, AbortSignal.timeout(5_000), fetcher as typeof fetch);
    expect(meta.authorizationEndpoint).toBe('https://auth.example.com/authorize');
    expect(meta.tokenEndpoint).toBe('https://auth.example.com/token');
    expect(meta.registrationEndpoint).toBe('https://auth.example.com/register');

    const reg = await registerOAuthClient(meta.registrationEndpoint!, 'http://127.0.0.1:43210/oauth/callback', AbortSignal.timeout(5_000), fetcher as typeof fetch);
    expect(reg.clientId).toBe('dyn-client-123');

    const pkce = generatePkce();
    expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(pkce.codeChallenge.length).toBeGreaterThanOrEqual(43);

    const authUrl = buildAuthorizationUrl({
      authorizationEndpoint: meta.authorizationEndpoint,
      clientId: reg.clientId,
      redirectUri: 'http://127.0.0.1:43210/oauth/callback',
      state: 'state-token-1',
      codeChallenge: pkce.codeChallenge,
      resource: meta.resource,
      scope: 'read',
    });
    const parsedUrl = new URL(authUrl);
    expect(parsedUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsedUrl.searchParams.get('state')).toBe('state-token-1');
    expect(parsedUrl.searchParams.get('resource')).toBe('https://mcp.example.com/mcp');

    const bundle = await exchangeOAuthCode({
      tokenEndpoint: meta.tokenEndpoint,
      clientId: reg.clientId,
      code: 'auth-code-xyz',
      redirectUri: 'http://127.0.0.1:43210/oauth/callback',
      codeVerifier: pkce.codeVerifier,
      resource: meta.resource,
      signal: AbortSignal.timeout(5_000),
      fetcher: fetcher as typeof fetch,
      now: () => 1_000_000,
    });
    expect(bundle.accessToken).toBe('synthetic-access-1');
    expect(bundle.refreshToken).toBe('synthetic-refresh-1');
    expect(bundle.expiresAt).toBe(1_000_000 + 3_600_000);
    expect(parseOAuthTokenBundle(serializeOAuthTokenBundle(bundle))).toEqual(bundle);

    const refreshed = await refreshOAuthToken({
      bundle,
      signal: AbortSignal.timeout(5_000),
      fetcher: fetcher as typeof fetch,
      now: () => 5_000_000,
    });
    expect(refreshed.accessToken).toBe('synthetic-access-2');
    expect(refreshed.refreshToken).toBe('synthetic-refresh-2');
  });

  it('receives an OAuth code on loopback 127.0.0.1 callback and rejects mismatched state', async () => {
    const server = await startLoopbackOAuthCallback({
      expectedState: 'expected-state-123',
      ttlMs: 10_000,
      signal: AbortSignal.timeout(10_000),
    });
    try {
      const badRes = await fetch(`${server.redirectUri}?code=evil&state=wrong-state`);
      expect(badRes.status).toBe(400);

      const goodRes = await fetch(`${server.redirectUri}?code=good-code-456&state=expected-state-123`);
      expect(goodRes.status).toBe(200);
      const code = await server.waitForCode;
      expect(code).toBe('good-code-456');
    } finally {
      server.close();
    }
  });

  it('HttpMcpClient throws McpAuthRequiredError on 401 and auto-refreshes expired OAuth tokens', async () => {
    // 1) Bare 401 without OAuth token throws McpAuthRequiredError with WWW-Authenticate header.
    const unauthClient = createMcpTransport({
      id: 'linear',
      transport: { transport: 'http', url: 'https://mcp.linear.app/mcp', headersEnv: {} },
      tools: {},
      timeoutMs: 5_000,
    }, {}, {
      fetcher: (async () => new Response('unauthorized', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer resource_metadata="https://mcp.linear.app/.well-known/oauth-protected-resource"' },
      })) as typeof fetch,
    });
    await expect(unauthClient.listTools(AbortSignal.timeout(5_000))).rejects.toBeInstanceOf(McpAuthRequiredError);

    // 2) Expired OAuth bundle refreshes automatically and persists rotated token via onOAuthTokenRefreshed.
    const expiredBundle = serializeOAuthTokenBundle({
      accessToken: 'stale-access',
      refreshToken: 'refresh-old',
      expiresAt: Date.now() - 10_000,
      tokenEndpoint: 'https://auth.example.com/token',
      clientId: 'cli-1',
      resource: 'https://mcp.example.com/mcp',
    });
    const persisted: { key: string; accessToken: string }[] = [];
    const seenAuthHeaders: string[] = [];
    const oauthClient = createMcpTransport({
      id: 'demo',
      transport: { transport: 'http', url: 'https://mcp.example.com/mcp', headersEnv: {}, oauthEnvKey: 'MCP_OAUTH_DEMO' },
      tools: {},
      timeoutMs: 5_000,
    }, { MCP_OAUTH_DEMO: expiredBundle }, {
      onOAuthTokenRefreshed: async (envKey, next) => {
        persisted.push({ key: envKey, accessToken: next.accessToken });
      },
      fetcher: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://auth.example.com/token') {
          return new Response(JSON.stringify({
            access_token: 'fresh-access',
            refresh_token: 'refresh-new',
            expires_in: 3600,
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        const headers = init?.headers as Record<string, string> | undefined;
        if (headers?.authorization !== undefined) seenAuthHeaders.push(headers.authorization);
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (body.method === 'initialize') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'list_issues', description: 'List issues' }] },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
    });

    const tools = await oauthClient.listTools(AbortSignal.timeout(5_000));
    expect(tools.map((t) => t.name)).toEqual(['list_issues']);
    expect(persisted).toEqual([{ key: 'MCP_OAUTH_DEMO', accessToken: 'fresh-access' }]);
    expect(seenAuthHeaders.every((h) => h === 'Bearer fresh-access')).toBe(true);
  });
});
