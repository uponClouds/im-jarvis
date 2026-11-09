import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { startPanel } from './panelServer.ts';

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(port: number, path: string, options: { method?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: { host: `127.0.0.1:${port}`, ...options.headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body }); });
    });
    req.on('error', reject);
    req.end();
  });
}

const token = 'test-token-0123456789abcdef';

describe('startPanel', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function start(load: () => unknown = () => ({ ok: true })) {
    const panel = await startPanel({ port: 0, token, load });
    close = panel.close;
    return panel;
  }

  it('listens on 127.0.0.1 only and puts the token in the URL fragment', async () => {
    const panel = await start();
    expect(panel.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${panel.port}/#${token}$`, 'u'));
  });

  it('serves the page shell without the token, with strict headers', async () => {
    const panel = await start();
    const page = await call(panel.port, '/');
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/text\/html/u);
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.headers['x-frame-options']).toBe('DENY');
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.body).not.toContain(token);
    expect((await call(panel.port, '/panel.js')).status).toBe(200);
    expect((await call(panel.port, '/panel.css')).status).toBe(200);
  });

  it('gives the data only with the right bearer token', async () => {
    const panel = await start(() => ({ hello: '世界' }));
    expect((await call(panel.port, '/api/panel')).status).toBe(401);
    expect((await call(panel.port, '/api/panel', { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    const ok = await call(panel.port, '/api/panel', { headers: { authorization: `Bearer ${token}` } });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ hello: '世界' });
  });

  it('refuses other hosts (DNS rebinding), cross-site requests and anything but GET', async () => {
    const panel = await start();
    const auth = { authorization: `Bearer ${token}` };
    expect((await call(panel.port, '/api/panel', { headers: { ...auth, host: `evil.example:${panel.port}` } })).status).toBe(403);
    expect((await call(panel.port, '/', { headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await call(panel.port, '/api/panel', { headers: { ...auth, 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await call(panel.port, '/api/panel', { headers: { ...auth, origin: 'https://evil.example' } })).status).toBe(403);
    expect((await call(panel.port, '/api/panel', { headers: { ...auth, host: `localhost:${panel.port}` } })).status).toBe(200);
    expect((await call(panel.port, '/api/panel', { method: 'POST', headers: auth })).status).toBe(405);
    expect((await call(panel.port, '/api/panel', { method: 'OPTIONS' })).status).toBe(405);
    expect((await call(panel.port, '/nope')).status).toBe(404);
  });

  it('answers 500 without details when loading fails', async () => {
    const panel = await start(() => { throw new Error('secret path /x'); });
    const reply = await call(panel.port, '/api/panel', { headers: { authorization: `Bearer ${token}` } });
    expect(reply.status).toBe(500);
    expect(reply.body).not.toContain('/x');
  });

  it('refuses a short token', async () => {
    await expect(startPanel({ port: 0, token: 'short', load: () => ({}) })).rejects.toThrow();
  });
});
