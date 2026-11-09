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
  onError?: (error: unknown) => void;
}

export interface PanelServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

const securityHeaders = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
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
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, text, 'read-only');
    const path = (req.url ?? '/').split('?')[0] ?? '/';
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
