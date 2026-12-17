import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Standard MCP OAuth 2.1 client primitives (RFC 9728 + RFC 8414 + RFC 7591 + PKCE S256 + RFC 8707).
 *
 * Security invariants:
 * - Only HTTPS endpoints are accepted for remote discovery/authorization/token endpoints
 *   (http://127.0.0.1 / http://localhost allowed only for local loopback tests).
 * - Loopback callback binds strictly to `127.0.0.1` on an ephemeral port, verifies `state`
 *   with `timingSafeEqual`, and auto-closes on receipt, cancel, or timeout.
 * - Redirects are never silently followed on metadata/token HTTP calls (`redirect: 'error'`).
 */

export class McpAuthRequiredError extends Error {
  override readonly name = 'McpAuthRequiredError';
  readonly status = 401;
  readonly wwwAuthenticate: string | null;

  constructor(wwwAuthenticate: string | null) {
    super('MCP HTTP 401');
    this.wwwAuthenticate = wwwAuthenticate;
  }
}

export interface McpOAuthMetadata {
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
}

export interface McpOAuthTokenBundle {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  resource?: string;
  scope?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertSafeOAuthUrl(raw: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`无效的 ${label} URL`);
  }
  const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(`${label} 必须使用 HTTPS`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`${label} 不能包含账号密码`);
  }
  return parsed;
}

function parseWwwAuthenticate(header: string | null): { resourceMetadata?: string; scope?: string } {
  if (header === null || header.trim() === '') return {};
  const out: { resourceMetadata?: string; scope?: string } = {};
  const pattern = /([a-z_]+)="([^"]*)"/giu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(header)) !== null) {
    const key = match[1]?.toLowerCase();
    const val = match[2]?.trim();
    if (val === undefined || val === '') continue;
    if (key === 'resource_metadata') out.resourceMetadata = val;
    else if (key === 'scope') out.scope = val;
  }
  return out;
}

async function fetchJson(
  url: string,
  signal: AbortSignal,
  fetcher: typeof fetch,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; data: unknown }> {
  const response = await fetcher(url, {
    ...init,
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  const text = await response.text();
  let data: unknown = null;
  try {
    data = JSON.parse(text) as unknown;
  } catch {
    data = null;
  }
  return { ok: response.ok, status: response.status, data };
}

export async function discoverOAuthMetadata(
  mcpUrl: string,
  wwwAuthenticate: string | null,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<McpOAuthMetadata> {
  const target = assertSafeOAuthUrl(mcpUrl, 'MCP URL');
  const parsedHeader = parseWwwAuthenticate(wwwAuthenticate);
  const resourcePath = target.pathname === '/' ? '' : target.pathname.replace(/\/+$/u, '');
  const prmCandidates = [
    ...(parsedHeader.resourceMetadata === undefined ? [] : [parsedHeader.resourceMetadata]),
    ...(resourcePath === '' ? [] : [`${target.origin}/.well-known/oauth-protected-resource${resourcePath}`]),
    `${target.origin}/.well-known/oauth-protected-resource`,
  ];

  let resource = mcpUrl;
  let authServerBase = target.origin;
  let scopesSupported: string[] | undefined = parsedHeader.scope === undefined
    ? undefined
    : parsedHeader.scope.split(/\s+/u).filter(Boolean);

  for (const candidate of prmCandidates) {
    try {
      assertSafeOAuthUrl(candidate, 'OAuth resource_metadata');
      const res = await fetchJson(candidate, signal, fetcher, { headers: { accept: 'application/json' } });
      if (!res.ok || !isRecord(res.data)) continue;
      if (typeof res.data.resource === 'string' && res.data.resource.trim() !== '') {
        resource = res.data.resource.trim();
      }
      if (Array.isArray(res.data.authorization_servers)) {
        const first = res.data.authorization_servers.find((s): s is string => typeof s === 'string' && s.trim() !== '');
        if (first !== undefined) authServerBase = first.trim();
      }
      if (scopesSupported === undefined && Array.isArray(res.data.scopes_supported)) {
        const list = res.data.scopes_supported.filter((s): s is string => typeof s === 'string' && s.trim() !== '');
        if (list.length > 0) scopesSupported = list;
      }
      break;
    } catch {
      // try next well-known location
    }
  }

  const authUrl = assertSafeOAuthUrl(authServerBase, 'OAuth authorization server');
  const authPath = authUrl.pathname === '/' ? '' : authUrl.pathname.replace(/\/+$/u, '');
  const asCandidates = authPath === ''
    ? [
      `${authUrl.origin}/.well-known/oauth-authorization-server`,
      `${authUrl.origin}/.well-known/openid-configuration`,
    ]
    : [
      `${authUrl.origin}/.well-known/oauth-authorization-server${authPath}`,
      `${authUrl.origin}/.well-known/openid-configuration${authPath}`,
      `${authUrl.origin}${authPath}/.well-known/openid-configuration`,
    ];

  for (const candidate of asCandidates) {
    try {
      const res = await fetchJson(candidate, signal, fetcher, { headers: { accept: 'application/json' } });
      if (!res.ok || !isRecord(res.data)) continue;
      const authorizationEndpoint = typeof res.data.authorization_endpoint === 'string' ? res.data.authorization_endpoint.trim() : '';
      const tokenEndpoint = typeof res.data.token_endpoint === 'string' ? res.data.token_endpoint.trim() : '';
      if (authorizationEndpoint === '' || tokenEndpoint === '') continue;
      assertSafeOAuthUrl(authorizationEndpoint, 'authorization_endpoint');
      assertSafeOAuthUrl(tokenEndpoint, 'token_endpoint');
      const registrationEndpoint = typeof res.data.registration_endpoint === 'string' && res.data.registration_endpoint.trim() !== ''
        ? res.data.registration_endpoint.trim()
        : undefined;
      if (registrationEndpoint !== undefined) assertSafeOAuthUrl(registrationEndpoint, 'registration_endpoint');
      return {
        resource,
        authorizationEndpoint,
        tokenEndpoint,
        ...(registrationEndpoint === undefined ? {} : { registrationEndpoint }),
        ...(scopesSupported === undefined ? {} : { scopesSupported }),
      };
    } catch {
      // try next candidate
    }
  }

  throw new Error('未能发现该 MCP 的 OAuth 2.1 授权服务器元数据（.well-known/oauth-authorization-server）');
}

export async function registerOAuthClient(
  registrationEndpoint: string,
  redirectUri: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<{ clientId: string; clientSecret?: string }> {
  assertSafeOAuthUrl(registrationEndpoint, 'registration_endpoint');
  const res = await fetchJson(registrationEndpoint, signal, fetcher, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'im-jarvis',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  if (!res.ok || !isRecord(res.data) || typeof res.data.client_id !== 'string' || res.data.client_id.trim() === '') {
    throw new Error(`OAuth 动态客户端注册（DCR）失败（HTTP ${res.status}）`);
  }
  const clientSecret = typeof res.data.client_secret === 'string' && res.data.client_secret.trim() !== ''
    ? res.data.client_secret.trim()
    : undefined;
  return {
    clientId: res.data.client_id.trim(),
    ...(clientSecret === undefined ? {} : { clientSecret }),
  };
}

export function generatePkce(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function buildAuthorizationUrl(input: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  resource?: string;
  scope?: string;
}): string {
  const url = assertSafeOAuthUrl(input.authorizationEndpoint, 'authorization_endpoint');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', input.clientId);
  url.searchParams.set('redirect_uri', input.redirectUri);
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', input.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (input.resource !== undefined && input.resource !== '') url.searchParams.set('resource', input.resource);
  if (input.scope !== undefined && input.scope !== '') url.searchParams.set('scope', input.scope);
  return url.toString();
}

export async function exchangeOAuthCode(input: {
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  resource?: string;
  signal: AbortSignal;
  fetcher?: typeof fetch;
  now?: () => number;
}): Promise<McpOAuthTokenBundle> {
  assertSafeOAuthUrl(input.tokenEndpoint, 'token_endpoint');
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    redirect_uri: input.redirectUri,
    client_id: input.clientId,
    code_verifier: input.codeVerifier,
  });
  if (input.clientSecret !== undefined && input.clientSecret !== '') form.set('client_secret', input.clientSecret);
  if (input.resource !== undefined && input.resource !== '') form.set('resource', input.resource);

  const res = await fetchJson(input.tokenEndpoint, input.signal, input.fetcher ?? fetch, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  if (!res.ok || !isRecord(res.data) || typeof res.data.access_token !== 'string' || res.data.access_token.trim() === '') {
    throw new Error(`换取 OAuth Token 失败（HTTP ${res.status}）`);
  }
  const now = (input.now ?? Date.now)();
  const expiresIn = typeof res.data.expires_in === 'number' && Number.isFinite(res.data.expires_in) && res.data.expires_in > 0
    ? res.data.expires_in
    : undefined;
  const refreshToken = typeof res.data.refresh_token === 'string' && res.data.refresh_token.trim() !== ''
    ? res.data.refresh_token.trim()
    : undefined;
  const scope = typeof res.data.scope === 'string' && res.data.scope.trim() !== ''
    ? res.data.scope.trim()
    : undefined;
  return {
    accessToken: res.data.access_token.trim(),
    ...(refreshToken === undefined ? {} : { refreshToken }),
    ...(expiresIn === undefined ? {} : { expiresAt: now + expiresIn * 1_000 }),
    tokenEndpoint: input.tokenEndpoint,
    clientId: input.clientId,
    ...(input.clientSecret === undefined ? {} : { clientSecret: input.clientSecret }),
    ...(input.resource === undefined ? {} : { resource: input.resource }),
    ...(scope === undefined ? {} : { scope }),
  };
}

export async function refreshOAuthToken(input: {
  bundle: McpOAuthTokenBundle;
  signal: AbortSignal;
  fetcher?: typeof fetch;
  now?: () => number;
}): Promise<McpOAuthTokenBundle> {
  if (input.bundle.refreshToken === undefined || input.bundle.refreshToken === '') {
    throw new Error('没有可用的 OAuth refresh_token，需重新授权');
  }
  assertSafeOAuthUrl(input.bundle.tokenEndpoint, 'token_endpoint');
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: input.bundle.refreshToken,
    client_id: input.bundle.clientId,
  });
  if (input.bundle.clientSecret !== undefined && input.bundle.clientSecret !== '') {
    form.set('client_secret', input.bundle.clientSecret);
  }
  if (input.bundle.resource !== undefined && input.bundle.resource !== '') {
    form.set('resource', input.bundle.resource);
  }
  const res = await fetchJson(input.bundle.tokenEndpoint, input.signal, input.fetcher ?? fetch, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  if (!res.ok || !isRecord(res.data) || typeof res.data.access_token !== 'string' || res.data.access_token.trim() === '') {
    throw new Error(`刷新 OAuth Token 失败（HTTP ${res.status}）`);
  }
  const now = (input.now ?? Date.now)();
  const expiresIn = typeof res.data.expires_in === 'number' && Number.isFinite(res.data.expires_in) && res.data.expires_in > 0
    ? res.data.expires_in
    : undefined;
  const nextRefresh = typeof res.data.refresh_token === 'string' && res.data.refresh_token.trim() !== ''
    ? res.data.refresh_token.trim()
    : input.bundle.refreshToken;
  const nextScope = typeof res.data.scope === 'string' && res.data.scope.trim() !== ''
    ? res.data.scope.trim()
    : input.bundle.scope;
  return {
    accessToken: res.data.access_token.trim(),
    ...(nextRefresh === undefined ? {} : { refreshToken: nextRefresh }),
    ...(expiresIn === undefined ? {} : { expiresAt: now + expiresIn * 1_000 }),
    tokenEndpoint: input.bundle.tokenEndpoint,
    clientId: input.bundle.clientId,
    ...(input.bundle.clientSecret === undefined ? {} : { clientSecret: input.bundle.clientSecret }),
    ...(input.bundle.resource === undefined ? {} : { resource: input.bundle.resource }),
    ...(nextScope === undefined ? {} : { scope: nextScope }),
  };
}

export function serializeOAuthTokenBundle(bundle: McpOAuthTokenBundle): string {
  return JSON.stringify(bundle);
}

export function parseOAuthTokenBundle(raw: string | undefined): McpOAuthTokenBundle | null {
  if (raw === undefined || raw.trim() === '') return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    if (
      typeof parsed.accessToken !== 'string' || parsed.accessToken === ''
      || typeof parsed.tokenEndpoint !== 'string' || parsed.tokenEndpoint === ''
      || typeof parsed.clientId !== 'string' || parsed.clientId === ''
    ) {
      return null;
    }
    return {
      accessToken: parsed.accessToken,
      ...(typeof parsed.refreshToken === 'string' && parsed.refreshToken !== '' ? { refreshToken: parsed.refreshToken } : {}),
      ...(typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) ? { expiresAt: parsed.expiresAt } : {}),
      tokenEndpoint: parsed.tokenEndpoint,
      clientId: parsed.clientId,
      ...(typeof parsed.clientSecret === 'string' && parsed.clientSecret !== '' ? { clientSecret: parsed.clientSecret } : {}),
      ...(typeof parsed.resource === 'string' && parsed.resource !== '' ? { resource: parsed.resource } : {}),
      ...(typeof parsed.scope === 'string' && parsed.scope !== '' ? { scope: parsed.scope } : {}),
    };
  } catch {
    return null;
  }
}

function sameState(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

const okHtml = '<!doctype html><meta charset="utf-8"><title>Jarvis OAuth</title><body style="font-family:system-ui;padding:40px;max-width:480px;margin:auto"><h2>授权成功</h2><p>Jarvis 正在自动拉取只读工具并启用该 MCP，请返回飞书查看确认消息。你可以关闭此页面。</p></body>';
const errHtml = (msg: string) => `<!doctype html><meta charset="utf-8"><title>Jarvis OAuth</title><body style="font-family:system-ui;padding:40px;max-width:480px;margin:auto"><h2>授权未完成</h2><p>${msg}</p></body>`;

/** Starts a temporary 127.0.0.1 loopback HTTP server to receive one OAuth callback code. */
export async function startLoopbackOAuthCallback(options: {
  expectedState: string;
  ttlMs?: number;
  signal?: AbortSignal;
}): Promise<{
  redirectUri: string;
  waitForCode: Promise<string>;
  close(): void;
}> {
  const ttlMs = options.ttlMs ?? 5 * 60_000;
  let settled = false;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const waitForCode = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET' || reqUrl.pathname !== '/oauth/callback') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const errorParam = reqUrl.searchParams.get('error');
    const state = reqUrl.searchParams.get('state') ?? '';
    const code = reqUrl.searchParams.get('code') ?? '';
    if (!sameState(state, options.expectedState)) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(errHtml('状态校验失败（state 不匹配），请回到飞书重新发起授权。'));
      return;
    }
    if (errorParam !== null && errorParam !== '') {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(errHtml('授权已被取消或拒绝，请返回飞书。'));
      finish(null, new Error(`OAuth 授权被拒绝：${errorParam}`));
      return;
    }
    if (code === '') {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(errHtml('缺少授权码（code）。'));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(okHtml);
    finish(code, null);
  });

  const timer = setTimeout(() => {
    finish(null, new Error('OAuth 授权已超时（5 分钟内未完成）'));
  }, ttlMs);
  timer.unref?.();

  const onAbort = () => {
    finish(null, new Error('OAuth 授权已取消'));
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  function close(): void {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    server.closeAllConnections?.();
    server.close();
  }

  function finish(code: string | null, error: Error | null): void {
    if (settled) return;
    settled = true;
    close();
    if (code !== null) resolveCode(code);
    else rejectCode(error ?? new Error('OAuth 授权失败'));
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  return {
    redirectUri: `http://127.0.0.1:${port}/oauth/callback`,
    waitForCode,
    close: () => finish(null, new Error('OAuth 授权已取消')),
  };
}
