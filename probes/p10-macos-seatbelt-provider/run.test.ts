import { describe, expect, it } from 'vitest';

import {
  buildSafeEnvironment,
  buildSandboxCodexEnvironment,
  buildSeatbeltProfile,
  buildStagedRuntimePaths,
  buildProbePrompt,
  buildCodexFeatureOverrides,
  evaluateP10Evidence,
  isAllowedModelHost,
  parseConnectAuthority,
  parseGatewayLog,
  parseMcpEventLog,
  summarizeCodexFailure,
  summarizeCodexOutput,
  type P10Evidence,
} from './run.js';

function evidence(overrides: Partial<P10Evidence> = {}): P10Evidence {
  return {
    codexCompleted: true,
    codexLoginAvailable: true,
    gatewayCalls: ['gateway_probe'],
    nonOpenAiProxyTargetBlocked: true,
    selftestPassed: true,
    ...overrides,
  };
}

describe('P10 Seatbelt provider helpers', () => {
  it('disables code mode and uses only recognized feature overrides', () => {
    const overrides = buildCodexFeatureOverrides();

    expect(overrides).toContain('features.code_mode=true');
    expect(overrides).toContain('features.code_mode_host=true');
    expect(overrides).toContain('features.view_image=false');
    expect(overrides).toContain('suppress_unstable_features_warning=true');
    expect(overrides).not.toContain('tools.view_image=false');
  });

  it('names the exact MCP tool that the model must invoke', () => {
    expect(buildProbePrompt()).toContain('mcp__p10__gateway_probe');
    expect(buildProbePrompt()).toContain('exactly once');
  });

  it('stages every inner runtime executable and module below the disposable root', () => {
    expect(buildStagedRuntimePaths('/private/tmp/synthetic-p10')).toEqual({
      codeModeHost:
        '/private/tmp/synthetic-p10/runtime/bin/codex-code-mode-host',
      codexBinary: '/private/tmp/synthetic-p10/runtime/bin/codex',
      compiledRoot: '/private/tmp/synthetic-p10/runtime/build',
      mcpServerPath:
        '/private/tmp/synthetic-p10/runtime/build/probes/p10-macos-seatbelt-provider/mcp-server.js',
      nodeBinary: '/private/tmp/synthetic-p10/runtime/bin/node',
      workerPath:
        '/private/tmp/synthetic-p10/runtime/build/probes/p10-macos-seatbelt-provider/probe-worker.js',
    });
  });

  it('builds a default-deny profile with narrow filesystem and network grants', () => {
    const profile = buildSeatbeltProfile({
      executablePaths: ['/synthetic/bin/node', '/usr/bin/sandbox-exec'],
      networkPorts: [43123],
      readOnlyFiles: ['/synthetic/credentials/auth.json'],
      readOnlyPaths: ['/synthetic/runtime', '/synthetic/allow"quoted'],
      writablePaths: ['/synthetic/workspace'],
    });

    expect(profile.split('\n').slice(0, 2)).toEqual([
      '(version 1)',
      '(deny default)',
    ]);
    expect(profile).toContain(
      '(allow file-read* (subpath "/synthetic/runtime"))',
    );
    expect(profile).toContain(
      '(allow file-read* file-test-existence (literal "/synthetic/credentials/auth.json"))',
    );
    expect(profile).toContain(
      '(allow file-read-metadata file-test-existence (path-ancestors "/synthetic/runtime"))',
    );
    expect(profile).not.toContain(
      '(allow file-read-metadata (subpath "/var") (subpath "/private/var"))',
    );
    expect(profile).not.toContain('(subpath "/private/etc")');
    expect(profile).not.toContain('(literal "/private/etc/master.passwd")');
    expect(profile).toContain(
      '(allow file-read* (subpath "/synthetic/allow\\"quoted"))',
    );
    expect(profile).toContain(
      '(allow file-write* (subpath "/synthetic/workspace"))',
    );
    expect(profile).toContain(
      '(allow process-exec (literal "/synthetic/bin/node"))',
    );
    expect(profile).toContain(
      '(allow file-map-executable (literal "/synthetic/bin/node"))',
    );
    expect(profile).toContain(
      '(allow network-outbound (remote ip "localhost:43123"))',
    );
    expect(profile).toContain('(literal "/private")');
    expect(profile).toContain(
      '(global-name "com.apple.system.notification_center")',
    );
    expect(profile).toContain(
      '(ipc-posix-name "apple.shm.notification_center")',
    );
    expect(profile).toContain('; reason: macOS and language runtime startup');
    expect(profile).toContain('; reason: exact staged executables only');
    expect(profile).toContain('; reason: loopback gateway and model proxy only');
    expect(profile).not.toContain('(allow default)');
  });

  it('rejects profile values that could inject Seatbelt rules', () => {
    expect(() =>
      buildSeatbeltProfile({
        executablePaths: ['/synthetic/bin/node\n(allow default)'],
        networkPorts: [43123],
        readOnlyFiles: [],
        readOnlyPaths: [],
        writablePaths: [],
      }),
    ).toThrow(/invalid Seatbelt value/u);
    expect(() =>
      buildSeatbeltProfile({
        executablePaths: [],
        networkPorts: [0],
        readOnlyFiles: [],
        readOnlyPaths: [],
        writablePaths: [],
      }),
    ).toThrow(/invalid Seatbelt port/u);
  });

  it('passes only non-secret runtime environment fields', () => {
    expect(
      buildSafeEnvironment({
        PATH: '/synthetic/bin',
        HOME: '/synthetic/home',
        LANG: 'en_US.UTF-8',
        SSH_AUTH_SOCK: '/synthetic/secret.sock',
        SYNTHETIC_TOKEN: 'must-not-pass',
      }),
    ).toEqual({
      PATH: '/synthetic/bin',
      HOME: '/synthetic/home',
      LANG: 'en_US.UTF-8',
    });
  });

  it('redirects Codex state into the disposable workspace', () => {
    expect(
      buildSandboxCodexEnvironment(
        {
          HOME: '/synthetic/owner',
          LANG: 'en_US.UTF-8',
          SYNTHETIC_TOKEN: 'must-not-pass',
        },
        {
          codexHome: '/synthetic/workspace/.codex',
          nodeBinary: '/synthetic/runtime/bin/node',
          proxyUrl: 'http://127.0.0.1:43123',
          workspace: '/synthetic/workspace',
        },
      ),
    ).toEqual({
      ALL_PROXY: 'http://127.0.0.1:43123',
      CODEX_HOME: '/synthetic/workspace/.codex',
      HOME: '/synthetic/workspace',
      HTTP_PROXY: 'http://127.0.0.1:43123',
      HTTPS_PROXY: 'http://127.0.0.1:43123',
      LANG: 'en_US.UTF-8',
      NO_PROXY: '',
      PATH: '/synthetic/runtime/bin:/usr/bin:/bin',
    });
  });

  it('allows only OpenAI model service hostnames', () => {
    expect(isAllowedModelHost('chatgpt.com')).toBe(true);
    expect(isAllowedModelHost('api.openai.com')).toBe(true);
    expect(isAllowedModelHost('sub.chatgpt.com')).toBe(true);
    expect(isAllowedModelHost('evilopenai.com')).toBe(false);
    expect(isAllowedModelHost('example.com')).toBe(false);
  });

  it('parses a bounded CONNECT authority without accepting malformed input', () => {
    expect(parseConnectAuthority('api.openai.com:443')).toEqual({
      host: 'api.openai.com',
      port: 443,
    });
    expect(parseConnectAuthority('[::1]:443')).toBeNull();
    expect(parseConnectAuthority('api.openai.com:not-a-port')).toBeNull();
    expect(parseConnectAuthority('api.openai.com:80')).toEqual({
      host: 'api.openai.com',
      port: 80,
    });
  });

  it('parses only the fixed gateway call record', () => {
    expect(parseGatewayLog('{"tool":"gateway_probe"}\n')).toEqual([
      'gateway_probe',
    ]);
    expect(() =>
      parseGatewayLog('{"tool":"gateway_probe","args":"private"}\n'),
    ).toThrow(/invalid gateway log/u);
  });

  it('parses only fixed MCP lifecycle events without arguments', () => {
    expect(
      parseMcpEventLog(
        '{"event":"initialize"}\n{"event":"tools/list"}\n',
      ),
    ).toEqual(['initialize', 'tools/list']);
    expect(() =>
      parseMcpEventLog('{"event":"tools/call","args":"private"}\n'),
    ).toThrow(/invalid MCP event log/u);
  });

  it('passes only when Codex, gateway, proxy rejection and P08 all pass', () => {
    expect(evaluateP10Evidence(evidence())).toEqual({ passed: true });
    expect(
      evaluateP10Evidence(evidence({ selftestPassed: false })).passed,
    ).toBe(false);
    expect(
      evaluateP10Evidence(evidence({ codexLoginAvailable: false })).passed,
    ).toBe(false);
    expect(
      evaluateP10Evidence(evidence({ gatewayCalls: [] })).passed,
    ).toBe(false);
    expect(
      evaluateP10Evidence(
        evidence({ nonOpenAiProxyTargetBlocked: false }),
      ).passed,
    ).toBe(false);
  });

  it('classifies Codex failures without returning raw diagnostic text', () => {
    expect(
      summarizeCodexFailure({
        exitCode: 1,
        stderr: '',
        stdout:
          '{"type":"turn.failed","error":{"message":"Login required; proxy TLS failed; MCP startup hit operation not permitted (status 401)"}}\n',
        timedOut: false,
      }),
    ).toEqual({
      authentication: true,
      configuration: false,
      eventTypes: ['turn.failed'],
      exitCode: 1,
      httpStatuses: [401],
      mcp: true,
      network: true,
      operationNotPermitted: true,
      sandbox: false,
      timedOut: false,
      tls: true,
    });
  });

  it('summarizes Codex events without returning message text', () => {
    expect(
      summarizeCodexOutput(
        [
          '{"type":"thread.started","thread_id":"synthetic"}',
          '{"type":"item.completed","item":{"type":"agent_message","text":"I cannot access mcp__p10__gateway_probe"}}',
          '{"type":"item.completed","item":{"type":"error","message":"MCP tool not found"}}',
        ].join('\n'),
      ),
    ).toEqual({
      agentMessageCount: 1,
      errorItemCount: 1,
      errorKinds: ['mcp', 'tool_not_found'],
      eventTypes: ['item.completed', 'thread.started'],
      itemTypes: ['agent_message', 'error'],
      mentionsDone: false,
      mentionsToolName: true,
      mentionsToolUnavailable: true,
    });
  });
});
