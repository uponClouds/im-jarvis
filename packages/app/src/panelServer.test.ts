import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { PanelEditError } from './panelEdit.ts';
import { startPanel } from './panelServer.ts';

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: options.method ?? 'GET', headers: { host: `127.0.0.1:${port}`, ...options.headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body }); });
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

const token = 'test-token-0123456789abcdef';

describe('startPanel', () => {
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function start(load: () => unknown = () => ({ ok: true }), actions: Record<string, (body: unknown) => Promise<unknown>> = {}) {
    const panel = await startPanel({ port: 0, token, load, actions });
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
    expect(page.headers['content-security-policy']).toContain("img-src 'self' https://sf3-ttcdn-tos.pstatp.com https://sf3-cn.feishucdn.com");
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

  it('runs an edit only with the token, a JSON body of sane size, from this origin', async () => {
    const seen: unknown[] = [];
    const panel = await start(undefined, {
      '/api/playbook': async (body) => { seen.push(body); },
      '/api/config': async () => { throw new PanelEditError(409, '文件改过了'); },
      '/api/learned': async () => { throw new Error('secret path /x'); },
    });
    const json = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const body = JSON.stringify({ version: 'missing', text: '- 一条' });
    expect((await call(panel.port, '/api/playbook', { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status).toBe(401);
    expect((await call(panel.port, '/api/playbook', { method: 'POST', headers: { ...json, 'content-type': 'text/plain' }, body })).status).toBe(415);
    expect((await call(panel.port, '/api/playbook', { method: 'POST', headers: { ...json, origin: 'https://evil.example' }, body })).status).toBe(403);
    expect((await call(panel.port, '/api/playbook', { method: 'POST', headers: json, body: 'not json' })).status).toBe(400);
    expect((await call(panel.port, '/api/playbook', { method: 'POST', headers: json, body: 'x'.repeat(300_000) })).status).toBe(413);
    expect(seen).toEqual([]);
    const ok = await call(panel.port, '/api/playbook', { method: 'POST', headers: { ...json, origin: `http://127.0.0.1:${panel.port}` }, body });
    expect(ok.status).toBe(200);
    expect(seen).toEqual([{ version: 'missing', text: '- 一条' }]);
    const conflict = await call(panel.port, '/api/config', { method: 'POST', headers: json, body: '{}' });
    expect(conflict.status).toBe(409);
    expect(JSON.parse(conflict.body)).toEqual({ error: '文件改过了' });
    const failed = await call(panel.port, '/api/learned', { method: 'POST', headers: json, body: '{}' });
    expect(failed.status).toBe(500);
    expect(failed.body).not.toContain('/x');
    expect((await call(panel.port, '/api/playbook', { method: 'GET', headers: json })).status).toBe(405);
  });

  it('merges JSON payload returned by an action into { ok: true, ... }', async () => {
    const panel = await start(undefined, {
      '/api/mcp-probe': async () => ({ tools: [{ name: 'ping', description: 'Ping' }] }),
    });
    const json = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const reply = await call(panel.port, '/api/mcp-probe', { method: 'POST', headers: json, body: '{}' });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ ok: true, tools: [{ name: 'ping', description: 'Ping' }] });
  });

  it('refuses a short token', async () => {
    await expect(startPanel({ port: 0, token: 'short', load: () => ({}) })).rejects.toThrow();
  });
});
