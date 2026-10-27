import { Socket } from 'node:net';

import { describe, expect, it } from 'vitest';

import {
  DomainPolicy,
  buildCodexArgs,
  buildCodexEnvironment,
  buildCodexSpawnOptions,
  evaluateP21,
  parseConnectTarget,
  protectSocket,
  resolvedAddressAllowed,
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
    expect(() => parseConnectTarget('@api.synthetic.example:443')).toThrow(
      'CONNECT target rejected',
    );
  });

  it('allows proxy fake IPs only with the explicit owner override', () => {
    expect(resolvedAddressAllowed('198.18.0.1', 4, false)).toBe(false);
    expect(resolvedAddressAllowed('198.18.0.1', 4, true)).toBe(true);
    expect(resolvedAddressAllowed('127.0.0.1', 4, true)).toBe(false);
    expect(resolvedAddressAllowed('203.0.113.10', 4, true)).toBe(false);
    expect(resolvedAddressAllowed('8.8.8.8', 4, false)).toBe(true);
  });

  it('destroys a broken tunnel socket instead of leaving EPIPE unhandled', () => {
    const socket = new Socket();
    protectSocket(socket);
    const error = Object.assign(new Error('synthetic pipe close'), {
      code: 'EPIPE',
    });
    expect(() => socket.emit('error', error)).not.toThrow();
    expect(socket.destroyed).toBe(true);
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
    expect(buildCodexSpawnOptions('/synthetic/task', env)).toMatchObject({
      cwd: '/synthetic/task',
      env,
      shell: false,
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 120_000,
    });
  });

  it('requires both conversations and a nonempty allowlist while permitting rejected extras', () => {
    const evidence: P21Evidence = {
      observeConversationSucceeded: true,
      whitelistConversationSucceeded: true,
      observedHosts: ['api.synthetic.example'],
      blockedHosts: [],
      fakeIpCompatibilityEnabled: false,
      proxyBypassDetected: false,
      temporaryHomeCleaned: true,
    };
    expect(evaluateP21(evidence)).toEqual({ passed: true });
    expect(
      evaluateP21({ ...evidence, observedHosts: [] }).passed,
    ).toBe(false);
    expect(
      evaluateP21({ ...evidence, blockedHosts: ['optional.synthetic.example'] }),
    ).toEqual({ passed: true });
  });
});
