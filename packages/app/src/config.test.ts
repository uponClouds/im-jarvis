import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig } from './config.ts';

const minimal = `
owner:
  open_id: ou_test_owner
  name: 主人
`;

describe('parseConfig', () => {
  it('fills safe defaults: ask mode, nothing watched, DeepSeek brain', () => {
    const config = parseConfig(minimal);
    expect(config.mode).toBe('ask');
    expect(config.conversations.size).toBe(0);
    expect(config.reportAllDecisions).toBe(false);
    expect(config.brain.model).toBe('deepseek/deepseek-flash');
    expect(config.reply.mark).toBe('Agent Reply');
    expect(config.retentionMs).toBe(7 * 86_400_000);
  });

  it('reads watched conversations', () => {
    const config = parseConfig(`${minimal}
conversations:
  - { id: oc_test_dm, kind: p2p, name: 与同事甲的私聊 }
  - { id: oc_test_group, kind: group, name: 测试群, mode: ask }
`);
    expect([...config.conversations.entries()]).toEqual([
      ['oc_test_dm', { kind: 'p2p', name: '与同事甲的私聊' }],
      ['oc_test_group', { kind: 'group', name: '测试群', mode: 'ask' }],
    ]);
  });

  it('keeps Codex and GitHub off unless configured', () => {
    const config = parseConfig(minimal);
    expect(config.codex).toMatchObject({ enabled: false, binary: 'codex', authFile: null, allowFakeIp: false, egressHosts: null });
    expect(config.github.repos).toEqual([]);
  });

  it('reads the Codex worker and the GitHub allowlist', () => {
    const config = parseConfig(`${minimal}
workers:
  codex: { enabled: true, binary: /opt/codex, auth_file: /Users/example/.codex/auth.json, timeout_minutes: 10, allow_fake_ip: true }
github:
  repos: [example/app]
`);
    expect(config.codex).toMatchObject({ enabled: true, binary: '/opt/codex', authFile: '/Users/example/.codex/auth.json', timeoutMs: 600_000, allowFakeIp: true });
    expect(config.github.repos).toEqual(['example/app']);
    expect(config.codex.packageRegistries).toEqual(['registry.npmjs.org']);
    expect(config.github.autoDraftRepos).toEqual([]);
    expect(() => parseConfig(`${minimal}\ngithub: { repos: ['not a repo'] }\n`)).toThrow(/github.repos/);
    expect(() => parseConfig(`${minimal}\ngithub: { repos: [example/app], auto_draft_repos: [example/other] }\n`)).toThrow(/不在 github.repos/);
    expect(() => parseConfig(`${minimal}\nworkers: { codex: { auth_file: relative/auth.json } }\n`)).toThrow(/绝对路径/);
  });

  it('accepts auto globally and ask overrides per conversation', () => {
    const config = parseConfig(`${minimal}
mode: auto
conversations:
  - { id: oc_test_group, kind: group, name: 测试群, mode: ask }
`);
    expect(config.mode).toBe('auto');
    expect(config.conversations.get('oc_test_group')?.mode).toBe('ask');
  });

  it('accepts test bots on groups only', () => {
    const config = parseConfig(`${minimal}
conversations:
  - { id: oc_test_group, kind: group, name: 测试群, test_bots: [cli_test1] }
`);
    expect(config.conversations.get('oc_test_group')?.testBots).toEqual(['cli_test1']);
    expect(() => parseConfig(`${minimal}
conversations:
  - { id: oc_test_dm, kind: p2p, name: 私聊, test_bots: [cli_test1] }
`)).toThrow(/只能用于群聊/);
    expect(() => parseConfig(`${minimal}
conversations:
  - { id: oc_test_group, kind: group, name: 测试群, test_bots: [ou_not_a_bot] }
`)).toThrow(/cli_ 开头/);
  });

  it('collects every problem in one error', () => {
    expect(() => parseConfig(`
owner: { name: 主人 }
mode: always
conversations:
  - { id: oc_test_dm, kind: channel }
reply: { approval_ttl_minutes: 0 }
`)).toThrow(ConfigError);
    try {
      parseConfig('owner: { name: 主人 }\nmode: always\nconversations: [{ id: oc_x, kind: channel }]');
    } catch (error) {
      const message = String(error);
      expect(message).toContain('owner.open_id');
      expect(message).toContain('mode 只能是 ask 或 auto');
      expect(message).toContain('conversations[0].kind');
      expect(message).toContain('conversations[0].name');
    }
  });

  it('rejects non-objects and invalid YAML', () => {
    expect(() => parseConfig('- a')).toThrow(ConfigError);
    expect(() => parseConfig('owner: [')).toThrow(ConfigError);
  });
});
