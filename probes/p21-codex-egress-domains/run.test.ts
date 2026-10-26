import { describe, expect, it } from 'vitest';

import {
  DomainPolicy,
  buildCodexArgs,
  buildCodexEnvironment,
  evaluateP21,
  parseConnectTarget,
  type P21Evidence,
} from './run.js';

describe('P21 Codex egress domain probe', () => {
  it('accepts only public hostname CONNECT targets on port 443', () => {
    expect(parseConnectTarget('api.synthetic.example:443')).toEqual({
      host: 'api.synthetic.example',
      port: 443,
    });
    expect(parseConnectTarget('API.SYNTHETIC.EXAMPLE:443')).toEqual({
      host: 'api.synthetic.example',
      port: 443,
    });
    expect(() => parseConnectTarget('api.synthetic.example:80')).toThrow(
      'CONNECT target rejected',
    );
    expect(() => parseConnectTarget('127.0.0.1:443')).toThrow(
      'CONNECT target rejected',
    );
    expect(() => parseConnectTarget('localhost:443')).toThrow(
      'CONNECT target rejected',
    );
    expect(() => parseConnectTarget('user@api.synthetic.example:443')).toThrow(
      'CONNECT target rejected',
    );
  });

  it('records observe hosts and denies unknown hosts in whitelist mode', () => {
    const policy = new DomainPolicy();
    expect(policy.allows('api.synthetic.example')).toBe(true);
    expect(policy.allows('telemetry.synthetic.example')).toBe(true);
    expect(policy.observedHosts()).toEqual([
      'api.synthetic.example',
      'telemetry.synthetic.example',
    ]);

    policy.enableWhitelist();
    expect(policy.allows('api.synthetic.example')).toBe(true);
    expect(policy.allows('unexpected.synthetic.example')).toBe(false);
    expect(policy.blockedHosts()).toEqual(['unexpected.synthetic.example']);
  });

  it('builds a sanitized proxy environment and synthetic Codex run', () => {
    const env = buildCodexEnvironment(
      '/synthetic/codex-home',
      '/synthetic/user-home',
      'http://127.0.0.1:43210',
      '/synthetic/bin',
    );
    expect(env).toEqual({
      ALL_PROXY: 'http://127.0.0.1:43210',
      CODEX_HOME: '/synthetic/codex-home',
      HOME: '/synthetic/user-home',
      HTTP_PROXY: 'http://127.0.0.1:43210',
      HTTPS_PROXY: 'http://127.0.0.1:43210',
      LANG: 'en_US.UTF-8',
      NO_PROXY: '127.0.0.1,localhost',
      PATH: '/synthetic/bin',
      all_proxy: 'http://127.0.0.1:43210',
      http_proxy: 'http://127.0.0.1:43210',
      https_proxy: 'http://127.0.0.1:43210',
      no_proxy: '127.0.0.1,localhost',
    });
    expect(buildCodexArgs()).toEqual([
      'exec',
      '--json',
      '--ephemeral',
      '--ignore-user-config',
      '--skip-git-repo-check',
      '--sandbox',
      'read-only',
      'Return exactly the text synthetic-ok. Do not use tools.',
    ]);
  });

  it('requires both conversations, a nonempty allowlist and zero blocked hosts', () => {
    const evidence: P21Evidence = {
      observeConversationSucceeded: true,
      whitelistConversationSucceeded: true,
      observedHosts: ['api.synthetic.example'],
      blockedHosts: [],
      proxyBypassDetected: false,
      temporaryHomeCleaned: true,
    };
    expect(evaluateP21(evidence)).toEqual({ passed: true });
    expect(
      evaluateP21({ ...evidence, observedHosts: [] }).passed,
    ).toBe(false);
    expect(
      evaluateP21({ ...evidence, blockedHosts: ['unexpected.synthetic.example'] })
        .passed,
    ).toBe(false);
  });
});
