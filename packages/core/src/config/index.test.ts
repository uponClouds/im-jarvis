import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { ConfigError, loadConfig, resolveProfile } from './index.js';

const examplePolicyPath = fileURLToPath(
  new URL('../../../../policies/default/policy.example.yaml', import.meta.url),
);

const baseOptions = {
  env: {
    HOME: '/Users/example',
    IM_STEWARD_PROFILE: 'mac-local',
  },
  hostname: 'synthetic-host',
  realpath: (path: string): string => path,
};

function configWithReadAllow(path: string, denyPatterns: string[] = []): string {
  return [
    'version: 4',
    'active_profile: mac-local',
    'host:',
    '  write: deny_all',
    '  profiles:',
    '    mac-local:',
    `      read_allow: [${JSON.stringify(path)}]`,
    `  read_deny_patterns: ${JSON.stringify(denyPatterns)}`,
  ].join('\n');
}

describe('loadConfig', () => {
  function configWithTestBots(testBotAllowlist: unknown): string {
    return [
      'version: 4',
      'active_profile: mac-local',
      'runtime:',
      '  owner: { open_id: ou_synthetic_owner, tenant_key: tenant_synthetic, aliases: [], responsibility_keywords: [] }',
      '  lark:',
      '    profile: synthetic-owner',
      '    initial_lookback_minutes: 30',
      '    poll_interval_seconds: 15',
      '    max_chats: 50',
      '    bot_ids: []',
      '    blocked_conversation_ids: []',
      `    test_bot_allowlist: ${JSON.stringify(testBotAllowlist)}`,
      '  codex: { binary: /synthetic/bin/codex, auth_file: /synthetic/private/codex/auth.json, timeout_seconds: 120 }',
      '  sandbox: { outside_read_canary: /synthetic/private/canary, read_canaries: [] }',
      '  ingest: { debounce_ms: 0, max_messages_per_batch: 20, max_open_batches: 100 }',
    ].join('\n');
  }

  it('loads an exact group and Bot allowlist and freezes its nested entries', () => {
    const allowlist = [{
      conversation_id: 'oc_synthetic_test',
      bot_ids: ['cli_synthetic_first', 'cli_synthetic_second'],
    }];
    const { config } = loadConfig(configWithTestBots(allowlist), {
      ...baseOptions, repositoryRoot: '/synthetic/repository',
    });
    expect(config.runtime?.lark.test_bot_allowlist).toEqual(allowlist);
    expect(Object.isFrozen(config.runtime?.lark.test_bot_allowlist?.[0]?.bot_ids)).toBe(true);
  });

  it.each([
    null,
    true,
    [{ bot_ids: ['cli_synthetic_first'] }],
    [{ conversation_id: 'oc_synthetic_test' }],
    [{ conversation_id: '*', bot_ids: ['cli_synthetic_first'] }],
    [{ conversation_id: 'oc_synthetic_test', bot_ids: ['*'] }],
    [{ conversation_id: 'oc_synthetic_test', bot_ids: [] }],
    [{ conversation_id: 'oc_synthetic_test', bot_ids: ['cli_synthetic_first', 'cli_synthetic_first'] }],
    [{ conversation_id: 'oc_synthetic_test', bot_ids: ['cli_synthetic_first'], bypass_approval: true }],
  ])('rejects malformed or broad test Bot exceptions: %j', (allowlist) => {
    expect(() => loadConfig(configWithTestBots(allowlist), {
      ...baseOptions, repositoryRoot: '/synthetic/repository',
    })).toThrow(/\/runtime\/lark\/test_bot_allowlist/u);
  });

  it('loads the repository example and deeply freezes it', async () => {
    const yamlText = await readFile(examplePolicyPath, 'utf8');

    const result = loadConfig(yamlText, {
      ...baseOptions,
      env: { HOME: '/Users/example', IM_STEWARD_PLATFORM: 'darwin' },
    });

    expect(result.profile).toBe('mac-local');
    expect(result.warnings).toEqual([]);
    expect(result.config.mode.global).toBe('shadow');
    expect(result.config.reply.enabled).toBe(false);
    expect(result.config.reply.approval_ttl_minutes).toBe(30);
    expect(result.config.reply.auto_confidence_threshold).toBe(0.9);
    expect(Object.isFrozen(result.config)).toBe(true);
    expect(Object.isFrozen(result.config.host)).toBe(true);
    expect(Object.isFrozen(result.config.host.profiles['mac-local']?.read_allow)).toBe(true);
  });

  it('accepts only normalized auto reply confidence thresholds', () => {
    const valid = loadConfig(
      'version: 4\nreply: { auto_confidence_threshold: 0.95 }\n',
      baseOptions,
    );
    expect(valid.config.reply.auto_confidence_threshold).toBe(0.95);
    expect(() => loadConfig(
      'version: 4\nreply: { auto_confidence_threshold: 1.1 }\n',
      baseOptions,
    )).toThrow(ConfigError);
  });

  it('reports a missing version at its config path', () => {
    expect(() => loadConfig('{}', baseOptions)).toThrow(ConfigError);
    expect(() => loadConfig('{}', baseOptions)).toThrow(/\/version/u);
  });

  it('rejects a writable host policy at its config path', () => {
    expect(() =>
      loadConfig('version: 4\nhost:\n  write: allow\n', baseOptions),
    ).toThrow(/\/host\/write/u);
  });

  it('rejects a relative read_allow path at its config path', () => {
    const yamlText = configWithReadAllow('relative/path');

    expect(() => loadConfig(yamlText, baseOptions)).toThrow(
      /\/host\/profiles\/mac-local\/read_allow\/0/u,
    );
  });

  it('rejects an unknown top-level key at its config path', () => {
    expect(() => loadConfig('version: 4\nunexpected: true\n', baseOptions)).toThrow(
      /\/unexpected/u,
    );
  });

  it.each(['/', '/etc'])('rejects broad read root %s', (path) => {
    expect(() => loadConfig(configWithReadAllow(path), baseOptions)).toThrow(/read_allow\/0/u);
  });

  it('rejects the user home directory itself', () => {
    expect(() =>
      loadConfig(configWithReadAllow('/Users/example'), baseOptions),
    ).toThrow(/user home directory/u);
  });

  it.each([
    '/Users/example/.ssh',
    '/Users/example/.config',
    '/Users/example/.aws',
    '/Users/example/Library/Keychains',
    '/srv/work/.ssh',
    '/srv/work/.config/gcloud',
    '/srv/work/.aws',
    '/srv/work/Library/Keychains',
  ])('rejects credential-containing root %s', (path) => {
    expect(() => loadConfig(configWithReadAllow(path), baseOptions)).toThrow(
      /credential directory/u,
    );
  });

  it('rejects a symlink whose real path escapes the configured root', () => {
    expect(() =>
      loadConfig(configWithReadAllow('/safe/root'), {
        ...baseOptions,
        realpath: () => '/outside/root',
      }),
    ).toThrow(/realpath escapes/u);
  });

  it('rejects a root that intersects a configured deny pattern', () => {
    expect(() =>
      loadConfig(configWithReadAllow('/safe/blocked/data', ['**/blocked/**']), baseOptions),
    ).toThrow(/read_deny_patterns\/0/u);
  });

  it('warns instead of failing when an allowed path does not exist', () => {
    const result = loadConfig(configWithReadAllow('/safe/missing'), {
      ...baseOptions,
      realpath: () => null,
    });

    expect(result.warnings).toEqual([
      '/host/profiles/mac-local/read_allow/0: path does not exist',
    ]);
  });

  it('applies fail-closed defaults without consulting realpath', () => {
    const realpath = vi.fn<(path: string) => string | null>();
    const result = loadConfig('version: 4\n', {
      env: { IM_STEWARD_PLATFORM: 'linux' },
      hostname: 'synthetic-host',
      realpath,
    });

    expect(result.profile).toBe('linux-cloud');
    expect(result.config.mode.global).toBe('shadow');
    expect(result.config.host.write).toBe('deny_all');
    expect(result.config.host.profiles['linux-cloud']?.read_allow).toEqual([]);
    expect(result.config.defaults.unclassified_tool).toBe('L2');
    expect(result.config.defaults.expose_unclassified_to_agent).toBe(false);
    expect(result.config.defaults.escalate_repeated_l1_writes).toBe(true);
    expect(result.config.mcp.exposed_tools).toEqual([]);
    expect(result.config.sandbox.self_test).toBe('required');
    expect(result.config.reply.enabled).toBe(false);
    expect(realpath).not.toHaveBeenCalled();
  });

  it('only enables replies through an explicit local configuration value', () => {
    const result = loadConfig(
      'version: 4\nactive_profile: mac-local\nreply:\n  enabled: true\n',
      baseOptions,
    );

    expect(result.config.reply.enabled).toBe(true);
  });

  it('accepts only a bounded pinned Codex version value', () => {
    const result = loadConfig(
      'version: 4\nagent:\n  codex:\n    version: synthetic-codex-1\n',
      baseOptions,
    );
    expect(result.config.agent?.codex?.version).toBe('synthetic-codex-1');
    expect(() =>
      loadConfig(
        'version: 4\nagent:\n  codex:\n    version: invalid/version\n',
        baseOptions,
      ),
    ).toThrow(/\/agent\/codex\/version/u);
  });

  it('loads an explicit repository-external production runtime configuration', () => {
    const result = loadConfig(
      [
        'version: 4',
        'active_profile: mac-local',
        'runtime:',
        '  owner:',
        '    open_id: ou_synthetic_owner',
        '    tenant_key: tenant_synthetic',
        '    aliases: [steward]',
        '    responsibility_keywords: [status]',
        '  lark:',
        '    profile: synthetic-owner',
        '    initial_lookback_minutes: 30',
        '    poll_interval_seconds: 15',
        '    max_chats: 50',
        '    bot_ids: [cli_synthetic_bot]',
        '    blocked_conversation_ids: []',
        '  codex:',
        '    binary: /synthetic/bin/codex',
        '    auth_file: /synthetic/private/codex/auth.json',
        '    timeout_seconds: 120',
        '  sandbox:',
        '    outside_read_canary: /synthetic/private/canary.txt',
        '    read_canaries: []',
        '  ingest:',
        '    debounce_ms: 1000',
        '    max_messages_per_batch: 20',
        '    max_open_batches: 100',
        '',
      ].join('\n'),
      {
        ...baseOptions,
        repositoryRoot: '/synthetic/repository',
      },
    );

    expect(result.config.runtime).toMatchObject({
      lark: { profile: 'synthetic-owner', max_chats: 50, test_bot_allowlist: [] },
      codex: {
        auth_file: '/synthetic/private/codex/auth.json',
        allow_fake_ip: false,
      },
    });

    const fakeIpEnabled = loadConfig(
      [
        'version: 4',
        'active_profile: mac-local',
        'runtime:',
        '  owner: { open_id: ou_synthetic_owner, tenant_key: tenant_synthetic, aliases: [], responsibility_keywords: [] }',
        '  lark: { profile: synthetic-owner, initial_lookback_minutes: 30, poll_interval_seconds: 15, max_chats: 50, bot_ids: [], blocked_conversation_ids: [] }',
        '  codex: { binary: /synthetic/bin/codex, auth_file: /synthetic/private/codex/auth.json, timeout_seconds: 120, allow_fake_ip: true }',
        '  sandbox: { outside_read_canary: /synthetic/private/canary.txt, read_canaries: [] }',
        '  ingest: { debounce_ms: 1000, max_messages_per_batch: 20, max_open_batches: 100 }',
      ].join('\n'),
      { ...baseOptions, repositoryRoot: '/synthetic/repository' },
    );
    expect(fakeIpEnabled.config.runtime?.codex.allow_fake_ip).toBe(true);
  });

  it('rejects production paths inside the repository or daily Codex login', () => {
    const runtime = (authFile: string, canary: string): string => [
      'version: 4',
      'runtime:',
      '  owner: { open_id: ou_synthetic, tenant_key: tenant_synthetic, aliases: [], responsibility_keywords: [] }',
      '  lark: { profile: synthetic-owner, initial_lookback_minutes: 30, poll_interval_seconds: 15, max_chats: 50, bot_ids: [], blocked_conversation_ids: [] }',
      `  codex: { binary: /synthetic/bin/codex, auth_file: ${authFile}, timeout_seconds: 120 }`,
      `  sandbox: { outside_read_canary: ${canary}, read_canaries: [] }`,
      '  ingest: { debounce_ms: 1000, max_messages_per_batch: 20, max_open_batches: 100 }',
      '',
    ].join('\n');
    const options = { ...baseOptions, repositoryRoot: '/synthetic/repository' };

    expect(() =>
      loadConfig(runtime('/synthetic/repository/auth.json', '/synthetic/private/canary'), options),
    ).toThrow(/runtime\/codex\/auth_file/u);
    expect(() =>
      loadConfig(runtime('/Users/example/.codex/auth.json', '/synthetic/private/canary'), options),
    ).toThrow(/dedicated Codex login/u);
    expect(() =>
      loadConfig(runtime('/synthetic/private/auth.json', '/synthetic/repository/canary'), options),
    ).toThrow(/runtime\/sandbox\/outside_read_canary/u);
    expect(() =>
      loadConfig(runtime('/synthetic/private/auth.json', '/synthetic/private/auth.json'), options),
    ).toThrow(/must not be a credential or login file/u);
  });

  it('binds one readable canary to every configured read_allow root', () => {
    const yamlText = [
      configWithReadAllow('/safe/project'),
      'runtime:',
      '  owner: { open_id: ou_synthetic, tenant_key: tenant_synthetic, aliases: [], responsibility_keywords: [] }',
      '  lark: { profile: synthetic-owner, initial_lookback_minutes: 30, poll_interval_seconds: 15, max_chats: 50, bot_ids: [], blocked_conversation_ids: [] }',
      '  codex: { binary: /synthetic/bin/codex, auth_file: /synthetic/private/auth.json, timeout_seconds: 120 }',
      '  sandbox: { outside_read_canary: /synthetic/outside/canary, read_canaries: [] }',
      '  ingest: { debounce_ms: 1000, max_messages_per_batch: 20, max_open_batches: 100 }',
      '',
    ].join('\n');

    expect(() =>
      loadConfig(yamlText, { ...baseOptions, repositoryRoot: '/synthetic/repository' }),
    ).toThrow(/read_canaries/u);
  });

  it('requires runtime binaries, login files and canaries to resolve safely', () => {
    const yamlText = [
      'version: 4',
      'active_profile: mac-local',
      'runtime:',
      '  owner: { open_id: ou_synthetic, tenant_key: tenant_synthetic, aliases: [], responsibility_keywords: [] }',
      '  lark: { profile: synthetic-owner, initial_lookback_minutes: 30, poll_interval_seconds: 15, max_chats: 50, bot_ids: [], blocked_conversation_ids: [] }',
      '  codex: { binary: /synthetic/bin/codex, auth_file: /synthetic/private/codex/auth.json, timeout_seconds: 120 }',
      '  sandbox: { outside_read_canary: /synthetic/outside/canary, read_canaries: [] }',
      '  ingest: { debounce_ms: 1000, max_messages_per_batch: 20, max_open_batches: 100 }',
      '',
    ].join('\n');
    const options = {
      ...baseOptions,
      repositoryRoot: '/synthetic/repository',
    };

    expect(() => loadConfig(yamlText, {
      ...options,
      realpath: (path) => path === '/synthetic/outside/canary' ? null : path,
    })).toThrow(/outside_read_canary.*does not exist/u);
    expect(() => loadConfig(yamlText, {
      ...options,
      realpath: (path) => path === '/synthetic/private/codex/auth.json'
        ? '/Users/example/.codex/auth.json'
        : path,
    })).toThrow(/dedicated Codex login/u);
  });

  it('requires HOME before validating a non-empty read_allow', () => {
    expect(() =>
      loadConfig(configWithReadAllow('/safe/project'), {
        env: { IM_STEWARD_PROFILE: 'mac-local' },
        hostname: 'synthetic-host',
        realpath: (path) => path,
      }),
    ).toThrow(/env\/HOME/u);
  });
});

describe('resolveProfile', () => {
  it('uses an explicit active profile without environment inference', () => {
    expect(resolveProfile('linux-cloud', { env: {}, hostname: 'synthetic-host' })).toBe(
      'linux-cloud',
    );
  });

  it('gives IM_STEWARD_PROFILE precedence in auto mode', () => {
    expect(
      resolveProfile('auto', {
        env: { IM_STEWARD_PROFILE: 'linux-cloud', IM_STEWARD_PLATFORM: 'darwin' },
        hostname: 'synthetic-host',
      }),
    ).toBe('linux-cloud');
  });

  it.each([
    ['darwin', 'mac-local'],
    ['linux', 'linux-cloud'],
  ] as const)('maps platform %s to %s', (platform, expected) => {
    expect(
      resolveProfile('auto', {
        env: { IM_STEWARD_PLATFORM: platform },
        hostname: 'synthetic-host',
      }),
    ).toBe(expected);
  });

  it('fails when auto mode cannot determine a profile', () => {
    expect(() =>
      resolveProfile('auto', { env: {}, hostname: 'synthetic-host' }),
    ).toThrow(/IM_STEWARD_PLATFORM/u);
  });

  it('fails closed for an invalid profile override', () => {
    expect(() =>
      resolveProfile('auto', {
        env: { IM_STEWARD_PROFILE: 'unsafe-profile' },
        hostname: 'synthetic-host',
      }),
    ).toThrow(/IM_STEWARD_PROFILE/u);
  });
});
