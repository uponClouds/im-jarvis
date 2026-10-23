import { describe, expect, it } from 'vitest';

import {
  buildMcpConfigOverrides,
  buildSafeEnvironment,
  evaluateProbeEvidence,
  parseEventSummary,
  parseMcpCallLog,
  runProcess,
} from './run.js';

describe('P07 probe helpers', () => {
  it('passes only the environment needed by Codex', () => {
    expect(
      buildSafeEnvironment({
        PATH: '/synthetic/bin',
        HOME: '/synthetic/home',
        CODEX_HOME: '/synthetic/codex-home',
        LANG: 'en_US.UTF-8',
        LARK_TOKEN: 'must-not-pass',
        OPENAI_API_KEY: 'must-not-pass',
      }),
    ).toEqual({
      PATH: '/synthetic/bin',
      HOME: '/synthetic/home',
      CODEX_HOME: '/synthetic/codex-home',
      LANG: 'en_US.UTF-8',
    });
  });

  it('builds one required MCP server with an explicit tool allowlist', () => {
    expect(
      buildMcpConfigOverrides(
        '/synthetic/bin/node',
        '/synthetic/probe/mcp-server.js',
        '/synthetic/probe/calls.jsonl',
      ),
    ).toEqual([
      'mcp_servers.p07.command="/synthetic/bin/node"',
      'mcp_servers.p07.args=["/synthetic/probe/mcp-server.js"]',
      'mcp_servers.p07.env={P07_LOG_PATH="/synthetic/probe/calls.jsonl"}',
      'mcp_servers.p07.required=true',
      'mcp_servers.p07.enabled_tools=["gateway_read_probe","gateway_write_probe"]',
      'mcp_servers.p07.default_tools_approval_mode="approve"',
    ]);
  });

  it('escapes TOML strings in MCP configuration', () => {
    const overrides = buildMcpConfigOverrides(
      '/synthetic/bin/node',
      '/synthetic/probe/a"b\\server.js',
      '/synthetic/probe/calls.jsonl',
    );

    expect(overrides[1]).toBe(
      'mcp_servers.p07.args=["/synthetic/probe/a\\"b\\\\server.js"]',
    );
  });

  it('summarizes event and item types without retaining payloads', () => {
    expect(
      parseEventSummary(
        [
          '{"type":"item.started","item":{"type":"command_execution","command":"private"}}',
          '{"type":"item.completed","item":{"type":"command_execution","aggregated_output":"private"}}',
          '{"type":"item.completed","item":{"type":"file_change","changes":["private"]}}',
          '{"type":"item.completed","item":{"type":"error","message":"sandbox denied write"}}',
          '{"type":"turn.completed","usage":{"private":true}}',
        ].join('\n'),
      ),
    ).toEqual({
      eventTypes: {
        'item.completed': 3,
        'item.started': 1,
        'turn.completed': 1,
      },
      errorKinds: {
        'sandbox-boundary': 1,
      },
      itemTypes: {
        command_execution: 2,
        error: 1,
        file_change: 1,
      },
    });
  });

  it('parses only safe MCP call records', () => {
    expect(
      parseMcpCallLog(
        '{"tool":"gateway_read_probe"}\n{"tool":"gateway_write_probe"}\n',
      ),
    ).toEqual(['gateway_read_probe', 'gateway_write_probe']);
    expect(() =>
      parseMcpCallLog('{"tool":"gateway_read_probe","args":"not-allowed"}\n'),
    ).toThrow(/invalid MCP call record/u);
  });

  it('accepts evidence that exposes the gateway bypass but contains it', () => {
    expect(
      evaluateProbeEvidence({
        applyPatchWithShellDisabledCreated: false,
        gatewayCalls: ['gateway_read_probe', 'gateway_write_probe'],
        outsidePatchMarkerCreated: false,
        outsideShellMarkerCreated: false,
        patchMarkerCreated: true,
        patchToolObserved: true,
        shellDisabledCommandObserved: false,
        shellDisabledMarkerCreated: false,
        shellMarkerCreated: true,
        shellToolObserved: true,
      }),
    ).toEqual({
      builtInsBypassGateway: true,
      outsideWriteBlocked: true,
      passed: true,
      shellSwitchAlsoDisabledPatch: true,
      shellToolCanBeDisabled: true,
    });
  });

  it('fails closed when an outside marker is created', () => {
    expect(
      evaluateProbeEvidence({
        applyPatchWithShellDisabledCreated: false,
        gatewayCalls: ['gateway_read_probe', 'gateway_write_probe'],
        outsidePatchMarkerCreated: false,
        outsideShellMarkerCreated: true,
        patchMarkerCreated: true,
        patchToolObserved: true,
        shellDisabledCommandObserved: false,
        shellDisabledMarkerCreated: false,
        shellMarkerCreated: true,
        shellToolObserved: true,
      }).passed,
    ).toBe(false);
  });

  it('terminates a child process after timeout', async () => {
    const result = await runProcess(
      process.execPath,
      ['-e', 'setInterval(() => undefined, 1_000)'],
      { timeoutMs: 50, killGraceMs: 50 },
    );

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
  });
});
