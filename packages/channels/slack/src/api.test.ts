import { describe, expect, it } from 'vitest';
import { SlackApi, SlackApiError } from './api.ts';

type Call = { url: string; body: string; auth: string };

function fakeFetch(responses: (Response | (() => Response))[]) {
  const calls: Call[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), body: String(init?.body ?? ''), auth: headers.get('authorization') ?? '' });
    const next = responses.shift();
    if (next === undefined) throw new Error('no scripted response');
    return typeof next === 'function' ? next() : next;
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
const signal = new AbortController().signal;
const token = ['xoxp', 'test', 'synthetic'].join('-');

describe('SlackApi', () => {
  it('calls a method with the token as a bearer header and form parameters', async () => {
    const f = fakeFetch([json({ ok: true, user: { id: 'U0TESTA', real_name: '同事甲' } })]);
    const api = new SlackApi({ token, fetch: f.fetch, sleep: async () => {} });
    expect(await api.call('users.info', { user: 'U0TESTA' }, signal)).toMatchObject({ user: { real_name: '同事甲' } });
    expect(f.calls[0]).toEqual({ url: 'https://slack.com/api/users.info', body: 'user=U0TESTA', auth: `Bearer ${token}` });
  });

  it('turns ok:false into an error naming only Slack\'s error code', async () => {
    const f = fakeFetch([json({ ok: false, error: 'channel_not_found' })]);
    const api = new SlackApi({ token, fetch: f.fetch, sleep: async () => {} });
    const error = await api.call('conversations.history', { channel: 'C0TEST1' }, signal).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SlackApiError);
    expect(String(error)).toContain('channel_not_found');
    expect(String(error)).not.toContain(token);
  });

  it('waits out a rate limit as Slack asks, then tries again', async () => {
    const waits: number[] = [];
    const f = fakeFetch([
      new Response('', { status: 429, headers: { 'retry-after': '3' } }),
      json({ ok: true, messages: [] }),
    ]);
    const api = new SlackApi({ token, fetch: f.fetch, sleep: async (ms) => { waits.push(ms); } });
    expect(await api.call('conversations.history', { channel: 'C0TEST1' }, signal)).toMatchObject({ ok: true });
    expect(waits).toEqual([3_000]);
    expect(f.calls).toHaveLength(2);
  });

  it('gives up after a few rate limits in a row', async () => {
    const limited = () => new Response('', { status: 429, headers: { 'retry-after': '1' } });
    const f = fakeFetch([limited, limited, limited, limited]);
    const api = new SlackApi({ token, fetch: f.fetch, sleep: async () => {} });
    await expect(api.call('conversations.history', {}, signal)).rejects.toThrow(/ratelimited/u);
  });

  it('downloads images only from Slack\'s own file host, with the token', async () => {
    const f = fakeFetch([new Response(new Uint8Array([104, 105]), { status: 200, headers: { 'content-type': 'image/png' } })]);
    const api = new SlackApi({ token, fetch: f.fetch, sleep: async () => {} });
    expect(await api.download('https://files.slack.com/files-pri/T0TEST/F0TEST/a.png', signal)).toEqual({ mimeType: 'image/png', data: 'aGk=' });
    expect(f.calls[0]?.auth).toBe(`Bearer ${token}`);
    await expect(api.download('https://evil.example.test/a.png', signal)).rejects.toThrow(/unexpected_host/u);
    expect(f.calls).toHaveLength(1);
  });

  it('uploads file bytes only to Slack\'s own file host, without the token', async () => {
    const f = fakeFetch([new Response('OK - 3', { status: 200 }), new Response('', { status: 500 })]);
    const api = new SlackApi({ token, fetch: f.fetch, sleep: async () => {} });
    await api.upload('https://files.slack.com/upload/v1/abc', Buffer.from('a,b'), signal);
    expect(f.calls[0]).toEqual({ url: 'https://files.slack.com/upload/v1/abc', body: 'a,b', auth: '' });
    await expect(api.upload('https://evil.example.test/upload', Buffer.from('a'), signal)).rejects.toThrow(/unexpected_host/u);
    await expect(api.upload('https://files.slack.com/upload/v1/abc', Buffer.from('a'), signal)).rejects.toThrow(/http_500/u);
  });

  it('pages through a list by cursor', async () => {
    const f = fakeFetch([
      json({ ok: true, channels: [{ id: 'C0TEST1' }], response_metadata: { next_cursor: 'c2' } }),
      json({ ok: true, channels: [{ id: 'C0TEST2' }], response_metadata: { next_cursor: '' } }),
    ]);
    const api = new SlackApi({ token, fetch: f.fetch, sleep: async () => {} });
    const ids: string[] = [];
    for await (const item of api.paginate('users.conversations', { limit: 200 }, 'channels', signal)) ids.push((item as { id: string }).id);
    expect(ids).toEqual(['C0TEST1', 'C0TEST2']);
    expect(f.calls[1]?.body).toContain('cursor=c2');
  });
});
