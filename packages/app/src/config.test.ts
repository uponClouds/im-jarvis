import { describe, expect, it } from 'vitest';
import { ConfigError, parseConfig } from './config.ts';

const minimal = `
owner:
  open_id: ou_test_owner
  name: 主人
`;

describe('parseConfig', () => {
  it('takes a conversation\'s platform (Lark when not said) and the owner\'s Slack ID', () => {
    const config = parseConfig(`${minimal}  slack_user_id: U0TESTOWNER
conversations:
  - { id: oc_test_g, kind: group, name: 飞书群 }
  - { id: C0TEST1, kind: group, name: Slack 频道, platform: slack }
`);
    expect(config.owner.slackUserId).toBe('U0TESTOWNER');
    expect(config.conversations.get('oc_test_g')?.platform ?? 'lark').toBe('lark');
    expect(config.conversations.get('C0TEST1')?.platform).toBe('slack');
    expect(parseConfig(minimal).owner.slackUserId).toBeNull();
    expect(() => parseConfig(`${minimal}conversations:\n  - { id: C0TEST1, kind: group, platform: teams }\n`)).toThrow(/platform/u);
    expect(() => parseConfig(`${minimal}  slack_user_id: not-an-id\n`)).toThrow(/slack_user_id/u);
    // A wildcard per platform: every Lark private chat, every Slack one, or both.
    const slackDms = parseConfig(`${minimal}conversations:\n  - { id: '*', kind: p2p, platform: slack, exclude: [D0TESTFAM] }\n`);
    expect(slackDms.conversations.allP2p).toBeNull();
    expect(slackDms.conversations.slackAllP2p).toEqual({ exclude: ['D0TESTFAM'] });
    const both = parseConfig(`${minimal}conversations:\n  - { id: '*', kind: p2p }\n  - { id: '*', kind: p2p, platform: slack }\n`);
    expect([both.conversations.allP2p !== null, both.conversations.slackAllP2p !== null]).toEqual([true, true]);
    expect(() => parseConfig(`${minimal}conversations:\n  - { id: '*', kind: p2p, platform: slack }\n  - { id: '*', kind: p2p, platform: slack }\n`)).toThrow(/通配/u);
  });

  it('keeps Slack off unless switched on, and then reads its two tokens from the Keychain too', () => {
    expect(parseConfig(minimal).slack.enabled).toBe(false);
    expect(parseConfig(minimal).service.keychainEnv).not.toContain('SLACK_USER_TOKEN');
    const on = parseConfig(`${minimal}slack: { enabled: true }\n`);
    expect(on.slack.enabled).toBe(true);
    expect(on.service.keychainEnv).toEqual(expect.arrayContaining(['DEEPSEEK_API_KEY', 'SLACK_USER_TOKEN', 'SLACK_APP_TOKEN']));
    // Every Slack reply carries a mark; it can be changed, not removed.
    expect(on.slack.replyMark).toBe("_— Gentle's Agent 代发_");
    expect(parseConfig(`${minimal}slack: { enabled: true, reply_mark: '[代发]' }\n`).slack.replyMark).toBe('[代发]');
    expect(() => parseConfig(`${minimal}slack: { enabled: true, reply_mark: '' }\n`)).toThrow(/reply_mark/u);
  });

  it('fills safe defaults: ask mode, nothing watched, DeepSeek brain', () => {
    const config = parseConfig(minimal);
    expect(config.mode).toBe('ask');
    expect(config.conversations.listed.size).toBe(0);
    expect(config.conversations.allP2p).toBeNull();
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
    expect([...config.conversations.listed.entries()]).toEqual([
      ['oc_test_dm', { kind: 'p2p', name: '与同事甲的私聊' }],
      ['oc_test_group', { kind: 'group', name: '测试群', mode: 'ask' }],
    ]);
  });

  it('lets listed conversations omit name, using a placeholder until Lark supplies the real one', () => {
    const config = parseConfig(`${minimal}
conversations:
  - { id: oc_test_group, kind: group }
  - { id: oc_test_dm, kind: p2p }
  - { id: oc_test_named, kind: group, name: 测试群 }
`);
    expect(config.conversations.get('oc_test_group')?.name).toBe('群聊');
    expect(config.conversations.get('oc_test_dm')?.name).toBe('私聊');
    expect(config.conversations.unnamed()).toEqual(['oc_test_group', 'oc_test_dm']);
    expect(() => parseConfig(`${minimal}\nconversations:\n  - { id: oc_test_group, kind: group, name: '' }\n`)).toThrow(/name/);
  });

  it('reads the default hand-off length, 6 hours unless set, at most a week', () => {
    expect(parseConfig(minimal).handoff).toEqual({ defaultMs: 6 * 3_600_000 });
    expect(parseConfig(`${minimal}\nhandoff: { default_hours: 2 }\n`).handoff).toEqual({ defaultMs: 2 * 3_600_000 });
    expect(() => parseConfig(`${minimal}\nhandoff: { default_hours: 500 }\n`)).toThrow(/handoff.default_hours/);
  });

  it('reads the largest file a worker may deliver: 50 MB unless set, 1 to 1024', () => {
    expect(parseConfig(minimal).attachments).toEqual({ maxBytes: 50 * 1024 * 1024 });
    expect(parseConfig(`${minimal}\nattachments: { max_mb: 20 }\n`).attachments).toEqual({ maxBytes: 20 * 1024 * 1024 });
    expect(() => parseConfig(`${minimal}\nattachments: { max_mb: 2000 }\n`)).toThrow(/attachments.max_mb/);
    expect(() => parseConfig(`${minimal}\nattachments: { max_mb: 0 }\n`)).toThrow(/attachments.max_mb/);
  });

  it('reads group follow-up and debounce settings, with defaults', () => {
    expect(parseConfig(minimal).groups).toEqual({ followUpMs: 15 * 60_000, debounceMs: 30_000, directDebounceMs: 5_000 });
    expect(parseConfig(`${minimal}\ngroups: { follow_up_minutes: 5, debounce_seconds: 0, direct_debounce_seconds: 2 }\n`).groups).toEqual({ followUpMs: 5 * 60_000, debounceMs: 0, directDebounceMs: 2_000 });
    expect(() => parseConfig(`${minimal}\ngroups: { debounce_seconds: 9999 }\n`)).toThrow(/groups.debounce_seconds/);
  });

  it('reads workers.max_delegations with a default of 5', () => {
    expect(parseConfig(minimal).maxDelegations).toBe(5);
    expect(parseConfig(`${minimal}\nworkers: { max_delegations: 4 }\n`).maxDelegations).toBe(4);
    expect(() => parseConfig(`${minimal}\nworkers: { max_delegations: 0 }\n`)).toThrow(/workers.max_delegations/);
  });

  it('reads the owner time zone, leaving it unset to use this machine\'s', () => {
    expect(parseConfig(minimal).owner.timeZone).toBeNull();
    expect(parseConfig(minimal.replace('name: 主人', 'name: 主人\n  time_zone: Asia/Shanghai')).owner.timeZone).toBe('Asia/Shanghai');
    expect(() => parseConfig(minimal.replace('name: 主人', 'name: 主人\n  time_zone: Mars/Olympus'))).toThrow(/owner.time_zone/);
  });

  it('reads the log directory and retention, defaulting to the state directory', () => {
    expect(parseConfig(minimal).log).toEqual({ dir: null, retentionDays: 7 });
    expect(parseConfig(`${minimal}\nlog: { dir: /var/tmp/jarvis-logs, retention_days: 3 }\n`).log).toEqual({ dir: '/var/tmp/jarvis-logs', retentionDays: 3 });
    expect(() => parseConfig(`${minimal}\nlog: { dir: relative/logs }\n`)).toThrow(/log.dir/);
    expect(() => parseConfig(`${minimal}\nlog: { retention_days: 0 }\n`)).toThrow(/log.retention_days/);
  });

  it('turns the ack reaction on only when asked, with independent Lark and Slack defaults', () => {
    expect(parseConfig(minimal).reply.ackEmoji).toBeNull();
    expect(parseConfig(minimal).slack.ackEmoji).toBeNull();
    const on = parseConfig(`${minimal}\nreply: { ack_reaction: true }\n`);
    expect(on.reply.ackEmoji).toBe('Get');
    expect(on.slack.ackEmoji).toBe('eyes');
    const custom = parseConfig(`${minimal}\nreply: { ack_reaction: true, ack_emoji: OK }\nslack: { ack_emoji: rocket }\n`);
    expect(custom.reply.ackEmoji).toBe('OK');
    expect(custom.slack.ackEmoji).toBe('rocket');
  });

  it('digests held topic messages every 120 minutes by default, 0 turning it off', () => {
    expect(parseConfig(minimal).digest.intervalMs).toBe(120 * 60_000);
    expect(parseConfig(`${minimal}\ndigest: { interval_minutes: 0 }\n`).digest.intervalMs).toBe(0);
    expect(() => parseConfig(`${minimal}\ndigest: { interval_minutes: 99999 }\n`)).toThrow(/digest.interval_minutes/u);
  });

  it('watches GitHub only when asked, and only with repositories', () => {
    expect(parseConfig(minimal).github.watchMs).toBe(0);
    expect(parseConfig(`${minimal}\ngithub: { repos: [example/app], watch_minutes: 5 }\n`).github.watchMs).toBe(5 * 60_000);
    expect(() => parseConfig(`${minimal}\ngithub: { watch_minutes: 5 }\n`)).toThrow(/github.watch_minutes/u);
    expect(() => parseConfig(`${minimal}\ngithub: { repos: [example/app], watch_minutes: 1 }\n`)).toThrow(/github.watch_minutes/u);
  });

  it('checks no URLs for waits unless listed, every 2 minutes by default', () => {
    expect(parseConfig(minimal).probes).toEqual({ httpUrls: [], intervalMs: 2 * 60_000 });
    expect(parseConfig(`${minimal}\nprobes: { http_urls: ['https://status.example.com/'], interval_minutes: 5 }\n`).probes)
      .toEqual({ httpUrls: ['https://status.example.com/'], intervalMs: 5 * 60_000 });
    expect(() => parseConfig(`${minimal}\nprobes: { http_urls: ['ftp://example.com/'] }\n`)).toThrow(/probes.http_urls/u);
  });

  it('looks up DEEPSEEK_API_KEY in the Keychain by default, or the listed variables', () => {
    expect(parseConfig(minimal).service.keychainEnv).toEqual(['DEEPSEEK_API_KEY']);
    expect(parseConfig(`${minimal}\nservice: { keychain_env: [OPENAI_API_KEY] }\n`).service.keychainEnv).toEqual(['OPENAI_API_KEY']);
    expect(() => parseConfig(`${minimal}\nservice: { keychain_env: ['bad name'] }\n`)).toThrow(/service.keychain_env/u);
  });

  it('reads the sandboxed Codex model and reasoning effort, unset by default', () => {
    expect(parseConfig(minimal).codex).toMatchObject({ model: null, reasoningEffort: null });
    expect(parseConfig(`${minimal}\nworkers: { codex: { model: test-model, reasoning_effort: high } }\n`).codex).toMatchObject({ model: 'test-model', reasoningEffort: 'high' });
    expect(() => parseConfig(`${minimal}\nworkers: { codex: { model: 'a b' } }\n`)).toThrow(/workers.codex.model/u);
    expect(() => parseConfig(`${minimal}\nworkers: { codex: { reasoning_effort: 'Very High' } }\n`)).toThrow(/workers.codex.reasoning_effort/u);
  });

  it('leaves local approvals to the owner unless the brain is explicitly allowed', () => {
    expect(parseConfig(minimal).codex).toMatchObject({ autoApprove: false });
    expect(parseConfig(`${minimal}\nworkers: { codex: { auto_approve: true } }\n`).codex).toMatchObject({ autoApprove: true });
    // The daily cap is gone (owner's decision, 2026-11-25): an old setting is ignored, not an error.
    const old = parseConfig(`${minimal}\nworkers: { codex: { auto_approve: true, auto_approve_daily_limit: 20 } }\n`).codex as unknown as Record<string, unknown>;
    expect(old.autoApproveDailyLimit).toBeUndefined();
  });

  it('keeps the owner\'s work sessions out unless enabled', () => {
    expect(parseConfig(minimal, { home: '/Users/example' }).workContext).toEqual({ enabled: false, projectsDir: '/Users/example/.claude/projects', codexSessionsDir: '/Users/example/.codex/sessions', days: 14 });
    expect(parseConfig(`${minimal}\nwork_context: { enabled: true, projects_dir: /srv/claude/projects, codex_sessions_dir: /srv/codex/sessions, days: 7 }\n`).workContext).toEqual({ enabled: true, projectsDir: '/srv/claude/projects', codexSessionsDir: '/srv/codex/sessions', days: 7 });
    expect(() => parseConfig(`${minimal}\nwork_context: { projects_dir: relative }\n`)).toThrow(/work_context.projects_dir/u);
  });

  it('accepts a whole organization as owner/* in the repository allowlist', () => {
    const parsed = parseConfig(`${minimal}\ngithub: { repos: [example-org/*], auto_draft_repos: [example-org/app] }\nworkers: { codex: { owner_trusted: { local_repos: { example-org/app: /srv/app } } } }\n`);
    expect(parsed.github.repos).toEqual(['example-org/*']);
    expect(() => parseConfig(`${minimal}\ngithub: { repos: ['*/*'] }\n`)).toThrow(/github.repos/u);
  });

  it('keeps the Claude worker off unless enabled', () => {
    expect(parseConfig(minimal).claude).toEqual({ enabled: false, binary: 'claude', timeoutMs: 20 * 60_000, model: null, reasoningEffort: null, dailyLimit: 30, autoApprove: false });
    expect(parseConfig(`${minimal}\nworkers: { claude: { reasoning_effort: xhigh, auto_approve: true } }\n`).claude).toMatchObject({ reasoningEffort: 'xhigh', autoApprove: true });
    expect(() => parseConfig(`${minimal}\nworkers: { claude: { reasoning_effort: extreme } }\n`)).toThrow(/workers.claude.reasoning_effort/u);
    expect(parseConfig(minimal).codex.dailyLimit).toBeNull();
    expect(parseConfig(`${minimal}\nworkers: { codex: { daily_limit: 10 } }\n`).codex.dailyLimit).toBe(10);
    expect(parseConfig(`${minimal}\nworkers: { claude: { enabled: true, model: opus, daily_limit: 5 } }\n`).claude).toMatchObject({ enabled: true, model: 'opus', dailyLimit: 5 });
    expect(() => parseConfig(`${minimal}\nworkers: { claude: { model: 'a b' } }\n`)).toThrow(/workers.claude.model/u);
  });

  it('keeps the Antigravity worker off unless enabled', () => {
    expect(parseConfig(minimal).antigravity).toEqual({ enabled: false, binary: 'agy', timeoutMs: 20 * 60_000, model: null, reasoningEffort: null, dailyLimit: 30, autoApprove: false });
    expect(parseConfig(`${minimal}\nworkers: { antigravity: { enabled: true, model: gemini-4-hydrogen-high, reasoning_effort: high, timeout_minutes: 30, daily_limit: 5, auto_approve: true } }\n`).antigravity)
      .toEqual({ enabled: true, binary: 'agy', timeoutMs: 30 * 60_000, model: 'gemini-4-hydrogen-high', reasoningEffort: 'high', dailyLimit: 5, autoApprove: true });
    expect(() => parseConfig(`${minimal}\nworkers: { antigravity: { reasoning_effort: extreme } }\n`)).toThrow(/workers.antigravity.reasoning_effort/u);
    expect(() => parseConfig(`${minimal}\nworkers: { antigravity: { model: '--yolo' } }\n`)).toThrow(/workers.antigravity.model/u);
  });

  it('keeps Codex out of the full environment unless asked', () => {
    expect(parseConfig(minimal).codex.fullEnvironment).toBe(false);
    expect(parseConfig(`${minimal}\nworkers: { codex: { enabled: true, full_environment: true } }\n`).codex.fullEnvironment).toBe(true);
  });

  it('takes a playbook file path only as an absolute path', () => {
    expect(parseConfig(minimal).owner.playbookFile).toBeNull();
    expect(parseConfig('owner: { open_id: ou_test_owner, name: 主人, playbook_file: /Volumes/notes/playbook.md }').owner.playbookFile).toBe('/Volumes/notes/playbook.md');
    expect(() => parseConfig('owner: { open_id: ou_test_owner, name: 主人, playbook_file: notes.md }')).toThrow(/owner.playbook_file/u);
  });

  it('reads local checkouts from workers.local_repos, still from the old place under Codex, the new one first', () => {
    expect(parseConfig(`${minimal}\ngithub: { repos: [example/app] }\nworkers: { local_repos: { example/app: /srv/app } }\n`).codex.ownerTrusted.localRepos).toEqual({ 'example/app': '/srv/app' });
    expect(parseConfig(`${minimal}\ngithub: { repos: [example/app] }\nworkers: { codex: { owner_trusted: { local_repos: { example/app: /srv/old } } } }\n`).codex.ownerTrusted.localRepos).toEqual({ 'example/app': '/srv/old' });
    expect(parseConfig(`${minimal}\ngithub: { repos: [example/app] }\nworkers: { local_repos: { example/app: /srv/app }, codex: { owner_trusted: { local_repos: { example/app: /srv/old } } } }\n`).codex.ownerTrusted.localRepos).toEqual({ 'example/app': '/srv/app' });
    expect(() => parseConfig(`${minimal}\nworkers: { local_repos: { example/app: relative } }\n`)).toThrow(/workers.local_repos/u);
  });

  it('checks the assistants\' command-line tools for updates weekly unless workers.update_check is false', () => {
    expect(parseConfig(minimal).updateCheck).toBe(true);
    expect(parseConfig(`${minimal}\nworkers: { update_check: false }\n`).updateCheck).toBe(false);
  });

  it('turns the router off with brain.router: false, as with the old router_model: off', () => {
    expect(parseConfig(`${minimal}\nbrain: { router: false }\n`).brain.routerModel).toBeNull();
    expect(parseConfig(`${minimal}\nbrain: { router: true, router_model: other }\n`).brain.routerModel).toBe('other');
  });

  it('thinks a little and checks drafts by default, both adjustable', () => {
    expect(parseConfig(minimal).brain).toMatchObject({ thinking: 'low', reviewDrafts: true });
    expect(parseConfig(`${minimal}\nbrain: { thinking: high, review_drafts: false }\n`).brain).toMatchObject({ thinking: 'high', reviewDrafts: false });
    for (const off of ['off', 'false']) expect(parseConfig(`${minimal}\nbrain: { thinking: ${off} }\n`).brain.thinking).toBe('off');
    expect(() => parseConfig(`${minimal}\nbrain: { thinking: hard }\n`)).toThrow(/brain.thinking/u);
  });

  it('starts fresh work with Codex unless another default worker is named', () => {
    expect(parseConfig(minimal).defaultWorker).toBe('codex');
    expect(parseConfig(`${minimal}\nworkers: { default: claude }\n`).defaultWorker).toBe('claude');
    expect(parseConfig(`${minimal}\nworkers: { default: antigravity }\n`).defaultWorker).toBe('antigravity');
    expect(() => parseConfig(`${minimal}\nworkers: { default: gemini }\n`)).toThrow(/workers.default/u);
  });

  it('routes with the brain model unless another router model is named or the router is turned off', () => {
    expect(parseConfig(minimal).brain.routerModel).toBe(parseConfig(minimal).brain.model);
    expect(parseConfig(`${minimal}\nbrain: { router_model: 'off' }\n`).brain.routerModel).toBeNull();
    expect(parseConfig(`${minimal}\nbrain: { router_model: deepseek/deepseek-flash }\n`).brain.routerModel).toBe('deepseek/deepseek-flash');
  });

  it('polls Lark every 30 seconds by default', () => {
    expect(parseConfig(minimal).lark.pollIntervalMs).toBe(30_000);
    expect(parseConfig(minimal).lark.reactions).toBe(false);
    expect(parseConfig(`${minimal}\nlark: { reactions: true }\n`).lark.reactions).toBe(true);
  });

  it('reads the owner-trusted Codex setup, empty by default', () => {
    expect(parseConfig(minimal).codex.ownerTrusted).toEqual({ toolPaths: [], egressHosts: [], localRepos: {} });
    const config = parseConfig(`${minimal}
github: { repos: [example/app] }
workers:
  codex:
    owner_trusted:
      tool_paths: [/opt/homebrew]
      egress_hosts: [github.com, proxy.golang.org]
      local_repos: { example/app: /Volumes/code/app }
`, { home: '/Users/example' });
    expect(config.codex.ownerTrusted).toEqual({ toolPaths: ['/opt/homebrew'], egressHosts: ['github.com', 'proxy.golang.org'], localRepos: { 'example/app': '/Volumes/code/app' } });
    const bad = (body: string) => () => parseConfig(`${minimal}\ngithub: { repos: [example/app] }\nworkers: { codex: { owner_trusted: ${body} } }\n`, { home: '/Users/example' });
    expect(bad('{ tool_paths: [/Users/example/.nvm] }')).toThrow(/owner_trusted.tool_paths.*家目录/u);
    expect(bad('{ tool_paths: [relative] }')).toThrow(/owner_trusted.tool_paths/u);
    expect(bad('{ egress_hosts: ["*.example.com"] }')).toThrow(/owner_trusted.egress_hosts/u);
    expect(bad('{ local_repos: { not-a-repo: /Volumes/code/other } }')).toThrow(/owner_trusted.local_repos/u);
    expect(bad('{ local_repos: { example/app: relative } }')).toThrow(/owner_trusted.local_repos/u);
  });

  it('reads topic seeds by conversation ID, repo and keyword', () => {
    expect(parseConfig(minimal).topics).toEqual([]);
    const config = parseConfig(`${minimal}
github: { repos: [example/app] }
topics:
  - { name: 发布, conversations: [oc_test_group], repos: [example/app], keywords: [release, 发版] }
`);
    expect(config.topics).toEqual([{ name: '发布', conversations: ['oc_test_group'], repos: ['example/app'], keywords: ['release', '发版'] }]);
    expect(parseConfig(`${minimal}\ntopics: [{ name: 计费, description: ' 账单与对账 ' }]\n`).topics)
      .toEqual([{ name: '计费', description: '账单与对账', conversations: [], repos: [], keywords: [] }]);
    expect(() => parseConfig(`${minimal}\ntopics: [{ name: 计费, description: 3 }]\n`)).toThrow(/topics\[0\].description/u);
    expect(() => parseConfig(`${minimal}\ntopics: [{ conversations: [oc_x] }]\n`)).toThrow(/topics\[0\].name/u);
    expect(() => parseConfig(`${minimal}\ntopics: [{ name: a }, { name: a }]\n`)).toThrow(/重复/u);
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

  it('reads the wildcard p2p entry with mode and exclude; listed entries win', () => {
    const config = parseConfig(`${minimal}
conversations:
  - { id: '*', kind: p2p, mode: ask, exclude: [oc_test_family] }
  - { id: oc_test_dm, kind: p2p, name: 与同事甲的私聊, mode: auto }
`);
    expect(config.conversations.allP2p).toEqual({ mode: 'ask', exclude: ['oc_test_family'] });
    expect(config.conversations.discover('oc_test_new', '与同事乙的私聊')).toBe(true);
    expect(config.conversations.get('oc_test_new')).toEqual({ kind: 'p2p', name: '与同事乙的私聊', mode: 'ask' });
    expect(config.conversations.discover('oc_test_family', '家人')).toBe(false);
    expect(config.conversations.get('oc_test_dm')?.mode).toBe('auto');
  });

  it('rejects wildcard groups, duplicate wildcards and wildcard-only fields elsewhere', () => {
    const bad = (body: string) => () => parseConfig(`${minimal}\nconversations:\n${body}`);
    expect(bad("  - { id: '*', kind: group }\n")).toThrow(/只支持 kind: p2p/);
    expect(bad("  - { id: '*', kind: p2p }\n  - { id: '*', kind: p2p }\n")).toThrow(/只能有一条/);
    expect(bad("  - { id: '*', kind: p2p, name: x }\n")).toThrow(/不能设置 name/);
    expect(bad("  - { id: oc_a, kind: p2p, name: a, exclude: [oc_b] }\n")).toThrow(/只能用于通配条目/);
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
      parseConfig('owner: { name: 主人 }\nmode: always\nconversations: [{ id: oc_x, kind: channel, name: \'\' }]');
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

  it('parses forges config (multi-instance, self-hosted, multi-segment subgroups, allow_merge_repos) and migrates legacy github', () => {
    const legacy = parseConfig(`${minimal}
github:
  repos: [example/app]
  auto_draft_repos: [example/app]
  allow_merge_repos: [example/app]
  watch_minutes: 5
`);
    expect(legacy.forges).toEqual([{
      id: 'github',
      type: 'github',
      label: 'GitHub',
      host: 'github.com',
      ghPath: 'gh',
      repos: ['example/app'],
      autoDraftRepos: ['example/app'],
      allowMergeRepos: ['example/app'],
      watchMs: 5 * 60_000,
    }]);

    const multi = parseConfig(`${minimal}
forges:
  - id: github
    type: github
    host: ghe.example.internal
    repos: [my-org/*]
    allow_merge_repos: [my-org/web]
    watch_minutes: 5
  - id: gitlab
    type: gitlab
    host: gitlab.example.internal
    token_env: GITLAB_CORP_TOKEN
    repos: [group/platform/**]
    auto_draft_repos: [group/platform/payments/api]
local_repos:
  internal/legacy-service: /srv/legacy
  group/platform/payments/api: /srv/api
`);
    expect(multi.forges).toHaveLength(2);
    expect(multi.forges[0]).toMatchObject({ id: 'github', host: 'ghe.example.internal', allowMergeRepos: ['my-org/web'] });
    expect(multi.forges[1]).toMatchObject({ id: 'gitlab', type: 'gitlab', host: 'gitlab.example.internal', tokenEnv: 'GITLAB_CORP_TOKEN', repos: ['group/platform/**'] });
    expect(multi.localRepos).toEqual({
      'internal/legacy-service': '/srv/legacy',
      'group/platform/payments/api': '/srv/api',
    });

    expect(() => parseConfig(`${minimal}\nforges:\n  - { id: gh, type: github, repos: [my-org/a], allow_merge_repos: [my-org/b] }\n`)).toThrow(/allow_merge_repos/u);
    expect(() => parseConfig(`${minimal}\nforges:\n  - { id: gh, type: github, repos: [my-org/a] }\n  - { id: gh, type: github, repos: [my-org/b] }\n`)).toThrow(/重复/u);
  });

  it('allows standalone local_repos without configuring any forge', () => {
    const config = parseConfig(`${minimal}
local_repos:
  group/sub/internal-app: /srv/internal-app
`);
    expect(config.forges).toEqual([]);
    expect(config.localRepos).toEqual({ 'group/sub/internal-app': '/srv/internal-app' });
    expect(config.codex.ownerTrusted.localRepos).toEqual({ 'group/sub/internal-app': '/srv/internal-app' });
  });

  it('parses allowlisted mcp_servers (stdio & http) with mandatory explicit risk levels and safe owner default scope', () => {
    expect(parseConfig(minimal).mcpServers).toEqual([]);
    const parsed = parseConfig(`${minimal}
mcp_servers:
  - id: lark-office
    transport: stdio
    command: /usr/local/bin/lark-office-mcp
    args: [--readonly]
    env_keys: [LARK_OFFICE_TOKEN]
    tools:
      approval_get: { risk: 0 }
      approval_approve: { risk: 2, scope: owner }
  - id: docs-http
    transport: http
    url: https://mcp.example.internal/v1
    headers_env: { Authorization: DOCS_MCP_AUTH }
    timeout_seconds: 15
    tools:
      doc_read: { risk: 0, scope: all, taints: true }
`);
    expect(parsed.mcpServers).toHaveLength(2);
    expect(parsed.mcpServers[0]).toMatchObject({
      id: 'lark-office',
      timeoutMs: 30_000,
      tools: {
        approval_get: { risk: 0, scope: 'owner' },
        approval_approve: { risk: 2, scope: 'owner' },
      },
    });
    expect(parsed.mcpServers[1]).toMatchObject({ id: 'docs-http', timeoutMs: 15_000 });

    // Missing tools allowlist or missing/L3 risk must be refused.
    expect(() => parseConfig(`${minimal}\nmcp_servers:\n  - { id: s1, command: /bin/true, tools: {} }\n`)).toThrow(/tools/u);
    expect(() => parseConfig(`${minimal}\nmcp_servers:\n  - { id: s1, command: /bin/true, tools: { a: { risk: 3 } } }\n`)).toThrow(/risk/u);
    expect(() => parseConfig(`${minimal}\nmcp_servers:\n  - { id: s1, transport: http, url: 'https://user:pass@example.com/mcp', tools: { a: { risk: 0 } } }\n`)).toThrow(/账号密码/u);

    // Mapped tool name collisions (mcp.a_b.c vs mcp.a.b_c), >64 char mapped names, and non-boolean taints are refused.
    expect(() => parseConfig(`${minimal}
mcp_servers:
  - { id: a_b, command: /bin/true, tools: { c: { risk: 0 } } }
  - { id: a, command: /bin/true, tools: { b_c: { risk: 0 } } }
`)).toThrow(/冲突/u);
    expect(() => parseConfig(`${minimal}
mcp_servers:
  - { id: very-long-mcp-server-identifier, command: /bin/true, tools: { this_tool_name_pushes_total_over_sixty_four_characters: { risk: 0 } } }
`)).toThrow(/64/u);
    expect(() => parseConfig(`${minimal}
mcp_servers:
  - { id: s1, command: /bin/true, tools: { a: { risk: 0, taints: 'false' } } }
`)).toThrow(/布尔值/u);

    // OAuth HTTP MCP derives MCP_OAUTH_<ID> automatically and registers it in service.keychain_env.
    const oauthParsed = parseConfig(`${minimal}
mcp_servers:
  - id: linear
    url: https://mcp.linear.app/mcp
    auth: oauth
    tools:
      list_issues: { risk: 0 }
`);
    expect(oauthParsed.mcpServers[0]?.transport).toMatchObject({
      transport: 'http',
      url: 'https://mcp.linear.app/mcp',
      oauthEnvKey: 'MCP_OAUTH_LINEAR',
    });
    expect(oauthParsed.service.keychainEnv).toContain('MCP_OAUTH_LINEAR');
    expect(() => parseConfig(`${minimal}\nmcp_servers:\n  - { id: s1, command: /bin/true, auth: oauth, tools: { a: { risk: 0 } } }\n`)).toThrow(/http/u);
  });
});
