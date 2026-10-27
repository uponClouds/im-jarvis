import { describe, expect, it } from 'vitest';

import {
  buildCodexAppServerArgs,
  buildCodexEnvironment,
  buildSeatbeltAppServerLaunch,
} from './config.js';

describe('Codex app-server configuration', () => {
  it('configures only the required gateway MCP and disables local tools', () => {
    const args = buildCodexAppServerArgs({
      gatewayCommand: '/synthetic/runtime/node',
      gatewayArgs: ['/synthetic/runtime/gateway.js'],
      gatewayEnvironment: {
        IM_STEWARD_GATEWAY_TOKEN: 'synthetic-session-token',
      },
      enabledTools: ['gateway_read', 'im_propose_reply'],
    });

    expect(args.slice(0, 4)).toEqual([
      'app-server',
      '--listen',
      'stdio://',
      '--strict-config',
    ]);
    expect(args).toContain('features.shell_tool=false');
    expect(args).toContain('features.code_mode=false');
    expect(args).toContain('tools.web_search=false');
    expect(args).toContain('web_search="disabled"');
    expect(args).toContain('mcp_servers.gateway.required=true');
    expect(args).toContain(
      'mcp_servers.gateway.enabled_tools=["gateway_read","im_propose_reply"]',
    );
    expect(args).not.toContain('features.shell_tool=true');
    expect(args.join('\n')).not.toContain('mcp_servers.p07');
  });

  it('sorts tools and environment fields and escapes TOML strings', () => {
    const args = buildCodexAppServerArgs({
      gatewayCommand: '/synthetic/runtime/a"b',
      gatewayArgs: ['/synthetic/runtime/gateway\\entry.js'],
      gatewayEnvironment: { Z_VALUE: 'z', A_VALUE: 'a"b' },
      enabledTools: ['z_tool', 'a_tool'],
    });

    expect(args).toContain('mcp_servers.gateway.command="/synthetic/runtime/a\\"b"');
    expect(args).toContain(
      'mcp_servers.gateway.args=["/synthetic/runtime/gateway\\\\entry.js"]',
    );
    expect(args).toContain(
      'mcp_servers.gateway.env={A_VALUE="a\\"b",Z_VALUE="z"}',
    );
    expect(args).toContain(
      'mcp_servers.gateway.enabled_tools=["a_tool","z_tool"]',
    );
  });

  it('rejects an empty or malformed gateway tool catalog', () => {
    const input = {
      gatewayCommand: '/synthetic/runtime/node',
      gatewayArgs: ['/synthetic/runtime/gateway.js'],
      gatewayEnvironment: {},
      enabledTools: [] as string[],
    };
    expect(() => buildCodexAppServerArgs(input)).toThrow(/tool catalog/u);
    expect(() =>
      buildCodexAppServerArgs({
        ...input,
        enabledTools: ['gateway_read\nlocal_tool=true'],
      }),
    ).toThrow(/tool name/u);
  });

  it('passes no source secrets and routes all egress to the loopback gateway', () => {
    expect(
      buildCodexEnvironment(
        {
          LANG: 'en_US.UTF-8',
          LC_ALL: 'en_US.UTF-8',
          OPENAI_API_KEY: 'must-not-pass',
          LARK_TOKEN: 'must-not-pass',
          SSH_AUTH_SOCK: '/synthetic/private.sock',
        },
        {
          codexHome: '/synthetic/task/codex-home',
          gatewayPort: 43_123,
          runtimeBin: '/synthetic/task/runtime/bin',
          userHome: '/synthetic/task/user-home',
        },
      ),
    ).toEqual({
      ALL_PROXY: 'http://127.0.0.1:43123',
      CODEX_HOME: '/synthetic/task/codex-home',
      HOME: '/synthetic/task/user-home',
      HTTP_PROXY: 'http://127.0.0.1:43123',
      HTTPS_PROXY: 'http://127.0.0.1:43123',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      NO_PROXY: '',
      PATH: '/synthetic/task/runtime/bin:/usr/bin:/bin',
      TEMP: '/synthetic/task/user-home',
      TMP: '/synthetic/task/user-home',
      TMPDIR: '/synthetic/task/user-home',
    });
  });

  it('wraps app-server in the outer Seatbelt profile', () => {
    expect(
      buildSeatbeltAppServerLaunch({
        appServerArgs: ['app-server', '--listen', 'stdio://'],
        codexBinary: '/synthetic/task/runtime/bin/codex',
        profilePath: '/synthetic/task/seatbelt.sb',
      }),
    ).toEqual({
      command: '/usr/bin/sandbox-exec',
      args: [
        '-f',
        '/synthetic/task/seatbelt.sb',
        '/synthetic/task/runtime/bin/codex',
        'app-server',
        '--listen',
        'stdio://',
      ],
    });
  });
});
