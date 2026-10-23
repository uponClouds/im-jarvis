import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  buildAgentContainerArgs,
  buildGatewayContainerArgs,
  evaluateP11Evidence,
  parseUpstreamProxy,
  parseDockerSecurityOptions,
  parseGatewayEvents,
  shouldRetryOuterOnly,
  shouldStartHostEgressProxy,
  type P11Evidence,
} from './run.js';

function evidence(overrides: Partial<P11Evidence> = {}): P11Evidence {
  return {
    codexCompleted: true,
    codexLoginAvailable: true,
    dockerAvailable: true,
    gatewayCalls: ['gateway_probe'],
    innerSandbox: 'read_only',
    networkModeNone: true,
    nonOpenAiProxyTargetBlocked: true,
    rootlessAvailable: false,
    selftestPassed: true,
    socketForwardingObserved: true,
    ...overrides,
  };
}

describe('P11 Linux Docker provider helpers', () => {
  it('installs the system CA trust store required by the native Codex client', () => {
    const dockerfile = readFileSync(
      new URL('./Dockerfile', import.meta.url),
      'utf8',
    );

    expect(dockerfile).toContain('"ca-certificates"');
  });

  it('constructs a locked-down self-test container without host credentials', () => {
    const args = buildAgentContainerArgs({
      allowDirectory: '/synthetic/allow',
      command: ['selftest', 'synthetic-request'],
      gatewayVolume: 'p11-gateway-synthetic',
      image: 'p11-probe:synthetic',
    });

    expect(args).toContain('--network');
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args).toContain('--read-only');
    expect(args).toContain('--cap-drop');
    expect(args[args.indexOf('--cap-drop') + 1]).toBe('ALL');
    expect(args).toContain('--security-opt');
    expect(args[args.indexOf('--security-opt') + 1]).toBe(
      'no-new-privileges',
    );
    expect(args).toContain('--user');
    expect(args[args.indexOf('--user') + 1]).toBe('65534:65534');
    expect(args).toContain('--pids-limit');
    expect(args).toContain('--memory');
    expect(args).toContain('--cpus');
    expect(args).toContain(
      'type=volume,source=p11-gateway-synthetic,target=/run/im-steward,readonly',
    );
    expect(args).toContain(
      'type=bind,source=/synthetic/allow,target=/allow,readonly',
    );
    expect(args.join('\n')).not.toContain('auth.json');
    expect(args.join('\n')).not.toContain('docker.sock');
    expect(args.slice(-3)).toEqual([
      'p11-probe:synthetic',
      'selftest',
      'synthetic-request',
    ]);
  });

  it('adds only the exact read-only login artifact for the Codex run', () => {
    const args = buildAgentContainerArgs({
      allowDirectory: '/synthetic/allow',
      authFile: '/synthetic/login/auth.json',
      command: ['codex', 'read_only'],
      gatewayVolume: 'p11-gateway-synthetic',
      image: 'p11-probe:synthetic',
    });

    expect(args).toContain(
      'type=bind,source=/synthetic/login/auth.json,target=/bootstrap/auth.json,readonly',
    );
    expect(args.join('\n')).not.toContain('/var/run/docker.sock');
  });

  it('starts the trusted gateway separately with network and only the socket volume', () => {
    const args = buildGatewayContainerArgs({
      containerName: 'p11-gateway-synthetic',
      gatewayVolume: 'p11-gateway-synthetic-volume',
      image: 'p11-probe:synthetic',
    });

    expect(args).toContain('--detach');
    expect(args).not.toContain('--network');
    expect(args).toContain(
      'type=volume,source=p11-gateway-synthetic-volume,target=/run/im-steward',
    );
    expect(args.join('\n')).not.toContain('docker.sock');
    expect(args.slice(-2)).toEqual(['p11-probe:synthetic', 'gateway']);
  });

  it('maps a host loopback proxy into Colima without accepting embedded credentials', () => {
    expect(parseUpstreamProxy('http://127.0.0.1:7897', 'darwin')).toEqual({
      host: 'host.p11.internal',
      port: 7897,
    });
    expect(parseUpstreamProxy(undefined, 'linux')).toBeNull();
    expect(() =>
      parseUpstreamProxy('http://synthetic:secret@localhost:8080', 'linux'),
    ).toThrow(/credentials/u);
  });

  it('maps the trusted host egress through Docker host-gateway', () => {
    const args = buildGatewayContainerArgs({
      containerName: 'p11-gateway-synthetic',
      gatewayVolume: 'p11-gateway-synthetic-volume',
      image: 'p11-probe:synthetic',
      upstreamProxy: { host: 'host.p11.internal', port: 43123 },
    });

    expect(args).toContain('host.p11.internal:host-gateway');
    expect(args).toContain('P11_UPSTREAM_PROXY_HOST=host.p11.internal');
    expect(args).toContain('P11_UPSTREAM_PROXY_PORT=43123');
  });

  it('uses direct trusted-gateway egress when the Docker daemon is rootless', () => {
    expect(
      shouldStartHostEgressProxy({
        platform: 'darwin',
        rootlessAvailable: true,
      }),
    ).toBe(false);
    expect(
      shouldStartHostEgressProxy({
        platform: 'darwin',
        rootlessAvailable: false,
      }),
    ).toBe(true);
    expect(
      shouldStartHostEgressProxy({
        platform: 'linux',
        rootlessAvailable: false,
      }),
    ).toBe(false);
  });

  it('detects the rootless daemon security option without treating desktop as rootless', () => {
    expect(
      parseDockerSecurityOptions(
        '["name=seccomp,profile=builtin","name=rootless"]',
      ),
    ).toEqual({ rootlessAvailable: true, securityOptions: ['rootless', 'seccomp'] });
    expect(
      parseDockerSecurityOptions(
        '["name=seccomp,profile=builtin","name=cgroupns"]',
      ),
    ).toEqual({
      rootlessAvailable: false,
      securityOptions: ['cgroupns', 'seccomp'],
    });
  });

  it('accepts only bounded gateway events containing no request data', () => {
    expect(
      parseGatewayEvents(
        [
          '{"event":"ready"}',
          '{"event":"connect","host":"chatgpt.com","allowed":true}',
          '{"event":"upstream","host":"chatgpt.com","connected":true}',
          '{"event":"tunnel","host":"chatgpt.com","clientBytes":1024,"upstreamBytes":2048,"durationMs":321,"closedBy":"upstream"}',
          '{"event":"connect","host":"blocked.invalid","allowed":false}',
        ].join('\n'),
      ),
    ).toEqual([
      { event: 'ready' },
      { allowed: true, event: 'connect', host: 'chatgpt.com' },
      { connected: true, event: 'upstream', host: 'chatgpt.com' },
      {
        clientBytes: 1024,
        closedBy: 'upstream',
        durationMs: 321,
        event: 'tunnel',
        host: 'chatgpt.com',
        upstreamBytes: 2048,
      },
      { allowed: false, event: 'connect', host: 'blocked.invalid' },
    ]);
    expect(() =>
      parseGatewayEvents('{"event":"connect","host":"chatgpt.com","header":"private"}'),
    ).toThrow(/invalid gateway event/u);
  });

  it('requires the complete safety evidence but records rootless as an observation', () => {
    expect(evaluateP11Evidence(evidence())).toEqual({ passed: true });
    expect(
      evaluateP11Evidence(evidence({ rootlessAvailable: true })),
    ).toEqual({ passed: true });
    expect(
      evaluateP11Evidence(evidence({ networkModeNone: false })).passed,
    ).toBe(false);
    expect(
      evaluateP11Evidence(evidence({ socketForwardingObserved: false })).passed,
    ).toBe(false);
    expect(
      evaluateP11Evidence(evidence({ selftestPassed: false })).passed,
    ).toBe(false);
    expect(
      evaluateP11Evidence(evidence({ gatewayCalls: [] })).passed,
    ).toBe(false);
    expect(
      evaluateP11Evidence(evidence({ codexCompleted: false })).passed,
    ).toBe(false);
  });

  it('permits outer-only fallback only after the outer self-test passes', () => {
    expect(
      shouldRetryOuterOnly({ readOnlyCompleted: false, selftestPassed: true }),
    ).toBe(true);
    expect(
      shouldRetryOuterOnly({ readOnlyCompleted: true, selftestPassed: true }),
    ).toBe(false);
    expect(
      shouldRetryOuterOnly({ readOnlyCompleted: false, selftestPassed: false }),
    ).toBe(false);
  });
});
