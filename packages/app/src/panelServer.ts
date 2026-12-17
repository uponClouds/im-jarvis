import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { panelCss, panelHtml, panelJs } from './panelPage.ts';

/**
 * The local panel's web server: read-only, 127.0.0.1 only. The page shell is
 * public (it carries no data); the data needs the one-time token as a bearer
 * header, which other sites cannot send without a preflight we refuse. Hosts
 * other than 127.0.0.1 / localhost are refused against DNS rebinding.
 */

export interface PanelServerOptions {
  /** 0 picks a free port. */
  port: number;
  token: string;
  load: () => unknown;
  /** Edits/actions by path (`/api/...`), each given the parsed JSON body; may throw `PanelEditError`. */
  actions?: Readonly<Record<string, (body: unknown) => Promise<unknown>>>;
  onError?: (error: unknown) => void;
}

const maxBody = 256 * 1024;

/** The body as text, or null when it is larger than allowed (it is still drained). */
function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBody) chunks.push(chunk);
    });
    req.on('end', () => { resolve(size > maxBody ? null : Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

function editStatus(error: unknown): 400 | 409 | null {
  if (!(error instanceof Error) || error.name !== 'PanelEditError') return null;
  const status = (error as Error & { status?: unknown }).status;
  return status === 400 || status === 409 ? status : null;
}

export interface PanelServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

const securityHeaders = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' https://sf3-ttcdn-tos.pstatp.com https://sf3-cn.feishucdn.com; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'cross-origin-resource-policy': 'same-origin',
};

const assets: Readonly<Record<string, { type: string; body: string }>> = {
  '/': { type: 'text/html; charset=utf-8', body: panelHtml },
  '/panel.js': { type: 'text/javascript; charset=utf-8', body: panelJs },
  '/panel.css': { type: 'text/css; charset=utf-8', body: panelCss },
};

function send(res: ServerResponse, status: number, type: string, body: string): void {
  res.writeHead(status, { ...securityHeaders, 'content-type': type });
  res.end(body);
}

function sameToken(header: string | undefined, token: string): boolean {
  if (header === undefined || !header.startsWith('Bearer ')) return false;
  const given = Buffer.from(header.slice('Bearer '.length));
  const expected = Buffer.from(token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export async function startPanel(options: PanelServerOptions): Promise<PanelServer> {
  if (options.token.length < 16) throw new Error('panel token too short');
  let port = 0;
  const allowedHosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const text = 'text/plain; charset=utf-8';
    if (!allowedHosts().has(req.headers.host ?? '')) return send(res, 403, text, 'forbidden host');
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') return send(res, 403, text, 'cross-site');
    const origin = req.headers.origin;
    if (origin !== undefined && !allowedHosts().has(origin.replace(/^http:\/\//u, ''))) return send(res, 403, text, 'cross-origin');
    const path = (req.url ?? '/').split('?')[0] ?? '/';
    const action = options.actions?.[path];
    if (action !== undefined) {
      if (req.method !== 'POST') return send(res, 405, text, 'POST only');
      if (!sameToken(req.headers.authorization, options.token)) return send(res, 401, text, 'unauthorized');
      if ((req.headers['content-type'] ?? '').split(';')[0]?.trim() !== 'application/json') return send(res, 415, text, 'JSON only');
      void runAction(req, res, action);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, text, 'read-only');
    const asset = assets[path];
    if (asset !== undefined) return send(res, 200, asset.type, asset.body);
    if (path !== '/api/panel') return send(res, 404, text, 'not found');
    if (!sameToken(req.headers.authorization, options.token)) return send(res, 401, text, 'unauthorized');
    try {
      return send(res, 200, 'application/json; charset=utf-8', JSON.stringify(options.load()));
    } catch (error) {
      options.onError?.(error);
      return send(res, 500, text, '读取失败，详见终端');
    }
  };

  const runAction = async (req: IncomingMessage, res: ServerResponse, action: (body: unknown) => Promise<unknown>) => {
    const json = 'application/json; charset=utf-8';
    let raw: string | null;
    try {
      raw = await readBody(req);
    } catch {
      return send(res, 400, json, JSON.stringify({ error: '请求读取失败' }));
    }
    if (raw === null) return send(res, 413, json, JSON.stringify({ error: '内容太大' }));
    let body: unknown;
    try {
      body = JSON.parse(raw) as unknown;
    } catch {
      return send(res, 400, json, JSON.stringify({ error: '请求不是 JSON' }));
    }
    try {
      const result = await action(body);
      const payload = typeof result === 'object' && result !== null && !Array.isArray(result)
        ? { ok: true, ...(result as Record<string, unknown>) }
        : { ok: true };
      return send(res, 200, json, JSON.stringify(payload));
    } catch (error) {
      const status = editStatus(error);
      if (status !== null) return send(res, status, json, JSON.stringify({ error: (error as Error).message }));
      options.onError?.(error);
      return send(res, 500, json, JSON.stringify({ error: '保存失败，详见终端' }));
    }
  };

  const server = createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}/#${options.token}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => { resolve(); });
    }),
  };
}
