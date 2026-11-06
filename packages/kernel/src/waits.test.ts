import { describe, expect, it } from 'vitest';
import { describeWait, normalizeWait, urlAllowed } from './waits.ts';

describe('waits', () => {
  it('allows only listed URLs: exact ones, or under a listed prefix ending in /', () => {
    const allowed = ['https://status.example.com/', 'https://example.com/health'];
    expect(urlAllowed('https://status.example.com/api/health', allowed)).toBe(true);
    expect(urlAllowed('https://example.com/health', allowed)).toBe(true);
    expect(urlAllowed('https://example.com/healthz', allowed)).toBe(false);
    expect(urlAllowed('https://status.example.com.evil.net/', allowed)).toBe(false);
    // Joined at run time so the source holds no credential-shaped URL.
    expect(urlAllowed(['https://user:secret', 'status.example.com/x'].join('@'), allowed)).toBe(false);
    expect(urlAllowed('not a url', allowed)).toBe(false);
  });

  it('normalizes what the brain asked for, or says why not', () => {
    const repos = ['example/app'];
    expect(normalizeWait({ kind: 'pr_merged', repo: 'Example/App', number: 12, hours: 500 }, repos, [])).toEqual({ ok: true, spec: { kind: 'pr_merged', repo: 'example/app', number: 12, hours: 72 } });
    expect(normalizeWait({ kind: 'checks_done', repo: 'someone/else', number: 1, hours: 1 }, repos, [])).toEqual({ ok: false, reason: 'repo_not_allowed' });
    expect(normalizeWait({ kind: 'http_ok', url: 'https://example.com/x', hours: 0 }, repos, ['https://example.com/'])).toEqual({ ok: true, spec: { kind: 'http_ok', url: 'https://example.com/x', hours: 1 } });
    expect(normalizeWait({ kind: 'http_ok', url: 'https://example.com/x', hours: 1 }, repos, [])).toEqual({ ok: false, reason: 'url_not_allowed' });
  });

  it('describes a wait in words', () => {
    expect(describeWait({ kind: 'pr_merged', repo: 'example/app', number: 12, hours: 1 })).toBe('example/app#12 合并');
    expect(describeWait({ kind: 'checks_done', repo: 'example/app', number: 12, hours: 1 })).toBe('example/app#12 的 CI 跑完');
    expect(describeWait({ kind: 'http_ok', url: 'https://example.com/x', hours: 1 })).toBe('https://example.com/x 返回 2xx');
  });
});
