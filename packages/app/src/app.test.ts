import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { PiBrain } from '@im-jarvis/brain';
import { Store } from '@im-jarvis/kernel';
import type { Brain, BrainDecision, BrainInput, ChannelEvent, Worker } from '@im-jarvis/kernel';
import { FakeChannel, makeMessage } from '@im-jarvis/kernel/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pauseCommand, resolveCommand, resumeCommand, statusCommand } from './commands.ts';
import { parseConfig } from './config.ts';
import { createLogger } from './log.ts';
import { main } from './main.ts';
import { resolvePaths } from './paths.ts';
import { antigravityBackground, antigravityIndexes, antigravitySessionSource, brainGrant, connectExternalMcpServers, createAntigravityWorker, createEngine, createSlackChannel, engineConfig, findExecutable, httpStatus, larkChannelSettings, postSlackSample, routedChannel, runJarvis } from './runtime.ts';

const config = parseConfig(`
owner: { open_id: ou_test_owner, name: 主人 }
report_all_decisions: false
conversations:
  - { id: oc_test_dm, kind: p2p, name: 与同事甲的私聊 }
`);

function capture() {
  const lines: string[] = [];
  return { lines, output: { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) } };
}

describe('end to end with the Pi brain', () => {
  it('drafts with the brain, reads history through the hub, and sends after approval', async () => {
    const store = Store.open(':memory:');
    const channel = new FakeChannel();
    const faux = fauxProvider();
    const models = createModels();
    models.setProvider(faux.provider);
    const brain = new PiBrain({ model: faux.getModel(), streamFn: models.streamSimple.bind(models) });
    let clock = 1_000_000;
    const engine = createEngine(config, { store, channel, brain, log: createLogger(() => {}), now: () => clock });

    store.upsertMessage(makeMessage({ id: 'om_old', createdAt: 900_000, text: '发版定在周五' }), 0);
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('im_history_read', { days: 1, limit: 10 })], { stopReason: 'toolUse' }),
      (context) => {
        expect(JSON.stringify(context.messages)).toContain('发版定在周五');
        // The colleague waits on the owner: the reply names the ask it answers.
        const ask = /\[(ask-[^\]]+)\]/u.exec(JSON.stringify(context.messages))?.[1] ?? 'missing';
        return fauxAssistantMessage([fauxToolCall('reply', { draft: '周五发版。', confidence: 0.9, risk: 1, summary: '问发版时间', resolves: [ask] })], { stopReason: 'toolUse' });
      },
    ]);

    await engine.handle({ type: 'message', message: makeMessage({ id: 'om_1', createdAt: clock, text: '哪天发版？' }) });
    await engine.idle();
    expect(channel.cards[0]?.card.sections.find((s) => s.label === '拟回复')?.text).toBe('周五发版。');

    clock += 1_000;
    const card = channel.cards[0];
    await engine.handle({
      type: 'card_action',
      action: { eventId: 'e1', operatorId: 'ou_test_owner', cardMessageId: card?.messageId ?? '', value: card?.card.buttons[0]?.value ?? {}, formValue: {} },
    });
    await engine.idle();
    expect(channel.replies.map((r) => r.text)).toEqual(['周五发版。']);
    const audit = store.auditLog().map((r) => r.type);
    expect(audit).toEqual(expect.arrayContaining(['capability.executed', 'brain.decision', 'approval.approved', 'reply.sent']));
    expect(JSON.stringify(store.auditLog())).not.toContain('周五发版');
  });
});

describe('delivered files', () => {
  it('gives a worker a delivery directory under the attachment root and shows the brain the file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jarvis-app-files-'));
    try {
      const store = Store.open(':memory:');
      const inputs: BrainInput[] = [];
      const decisions: BrainDecision[] = [
        { kind: 'delegate', worker: 'codex', mode: 'investigate', brief: '做个表', repo: null, summary: '要表' },
        { kind: 'ignore', summary: '只看文件' },
      ];
      const brain: Brain = { run: async (input) => { inputs.push(input); return decisions.shift() ?? { kind: 'ignore', summary: 'done' }; } };
      const dirs: string[] = [];
      const worker: Worker = {
        name: 'codex',
        description: '做表',
        run: async (task) => {
          const dir = task.deliverDir ?? '';
          dirs.push(dir);
          if (dir.startsWith(root)) writeFileSync(join(dir, '统计.csv'), 'a,b\n1,2\n');
          return { report: '好了' };
        },
      };
      const channel = new FakeChannel();
      const engine = createEngine(config, { store, channel, brain, log: createLogger(() => {}), workers: [worker], attachmentRoot: root });
      await engine.handle({ type: 'message', message: makeMessage({ id: 'om_1', createdAt: Date.now(), text: '做个表' }) });
      await engine.idle();
      expect(dirs[0]?.startsWith(join(root, 'deliver'))).toBe(true);
      expect(inputs[1]?.files?.map((file) => file.name)).toEqual(['统计.csv']);
      store.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('commands', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'jarvis-app-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('pauses, reports status, resumes', () => {
    const store = Store.open(join(dir, 'jarvis.db'));
    const { lines, output } = capture();
    pauseCommand(store, output);
    statusCommand(store, config, output);
    resumeCommand(store, output);
    statusCommand(store, null, output);
    expect(lines.join('\n')).toContain('已暂停（paused）');
    expect(lines.at(-3)).toBe('状态：运行中');
  });

  it('resolves only uncertain tasks', () => {
    const store = Store.open(':memory:');
    store.createTask('t1', 'oc_test_dm', 0);
    const { output } = capture();
    expect(resolveCommand(store, 't1', output)).toBe(1);
    store.updateTask('t1', { state: 'uncertain' }, 0);
    expect(resolveCommand(store, 't1', output)).toBe(0);
    expect(store.getTask('t1')?.state).toBe('done');
    expect(resolveCommand(store, undefined, output)).toBe(2);
  });

  it('runs CLI commands against the configured state directory', async () => {
    process.env.IM_JARVIS_STATE_DIR = dir;
    process.env.IM_JARVIS_CONFIG = join(dir, 'config.yaml');
    writeFileSync(join(dir, 'config.yaml'), 'owner: { open_id: ou_test_owner, name: 主人 }\n');
    try {
      const { lines, output } = capture();
      expect(await main(['pause'], output)).toBe(0);
      expect(await main(['status'], output)).toBe(0);
      expect(await main(['bogus'], output)).toBe(2);
      expect(lines.join('\n')).toContain('已暂停');
      expect(lines.join('\n')).toContain('监听会话：0 个');
    } finally {
      delete process.env.IM_JARVIS_STATE_DIR;
      delete process.env.IM_JARVIS_CONFIG;
    }
  });
});

describe('wiring', () => {
  it('grants platform-neutral forge tools to the brain only when repositories are configured, and forge.change.merge only with allow_merge_repos', () => {
    expect(brainGrant(config)).toEqual(['im.history.read']);
    const withRepos = parseConfig(`
owner: { open_id: ou_test_owner, name: 主人 }
github: { repos: [example/app] }
workers: { codex: { enabled: true } }
`);
    const forgeRead = ['forge.issue.read', 'forge.branches.list', 'forge.change.list', 'forge.change.checks'];
    expect(brainGrant(withRepos)).toEqual(['im.history.read', ...forgeRead, 'forge.change.ready']);
    expect(engineConfig(withRepos)).toMatchObject({ repos: ['example/app'], maxDelegations: 5 });
    const withMerge = parseConfig(`
owner: { open_id: ou_test_owner, name: 主人 }
github: { repos: [example/app], allow_merge_repos: [example/app] }
`);
    expect(brainGrant(withMerge)).toEqual(['im.history.read', ...forgeRead, 'forge.change.ready', 'forge.change.merge']);
    const standaloneLocal = parseConfig(`
owner: { open_id: ou_test_owner, name: 主人 }
local_repos: { group/sub/app: /srv/app }
`);
    expect(brainGrant(standaloneLocal)).toEqual(['im.history.read']);
    expect(engineConfig(standaloneLocal).repos).toEqual(['group/sub/app']);
    // Workers get nothing from the hub: it is the brain's (owner's decision, 2026-11-25).
    expect(engineConfig(withRepos)).not.toHaveProperty('workerGrants');
    expect(engineConfig(config)).not.toHaveProperty('autoLocalDailyLimit');
  });

  it('passes the delivered-file size limit to the engine', () => {
    expect(engineConfig(config)).toMatchObject({ attachmentMaxBytes: 50 * 1024 * 1024 });
  });

  it('passes the configured time zone to the engine, and none when unset', () => {
    expect(engineConfig(config)).not.toHaveProperty('timeZone');
    expect(engineConfig(config)).not.toHaveProperty('githubPollMs');
    expect(engineConfig(config)).toMatchObject({ probeIntervalMs: 2 * 60_000, probeUrls: [] });
    expect(engineConfig(config)).not.toHaveProperty('fullEnvironment');
    expect(engineConfig(parseConfig('owner: { open_id: ou_test_owner, name: 主人 }\nworkers: { codex: { enabled: true, full_environment: true } }')).fullEnvironment).toBe(true);
    expect(engineConfig(parseConfig('owner: { open_id: ou_test_owner, name: 主人 }\ngithub: { repos: [example/app], watch_minutes: 5 }')).githubPollMs).toBe(5 * 60_000);
    expect(engineConfig(parseConfig('owner: { open_id: ou_test_owner, name: 主人, time_zone: Asia/Tokyo }')).timeZone).toBe('Asia/Tokyo');
  });

  it('sets up Antigravity like Claude only when enabled: its limit, its own judge switch, its time', () => {
    const off = engineConfig(config);
    expect(off.workerDailyLimits).not.toHaveProperty('antigravity');
    expect(off.workerTimeoutsMs).not.toHaveProperty('antigravity');
    const on = engineConfig(parseConfig('owner: { open_id: ou_test_owner, name: 主人 }\nworkers: { default: antigravity, antigravity: { enabled: true, daily_limit: 7, timeout_minutes: 30, auto_approve: true } }'));
    expect(on).toMatchObject({ defaultWorker: 'antigravity', workerDailyLimits: { antigravity: 7 }, workerTimeoutsMs: { antigravity: 30 * 60_000 }, autoLocal: ['antigravity'] });
    expect(() => createAntigravityWorker(parseConfig('owner: { open_id: ou_test_owner, name: 主人 }\nworkers: { antigravity: { enabled: true, binary: jarvis-no-such-agy } }'))).toThrow(/找不到 agy/u);
    expect(createAntigravityWorker(parseConfig('owner: { open_id: ou_test_owner, name: 主人 }\nworkers: { antigravity: { enabled: true, binary: /bin/sh } }')).name).toBe('antigravity');
  });

  it('reads the owner\'s Antigravity conversations from both of agy\'s indexes, without Jarvis\'s own, and gives one as background', () => {
    const home = mkdtempSync(join(tmpdir(), 'jarvis-home-'));
    try {
      const owners = '11111111-2222-4333-8444-555555555555';
      const jarvis = 'cccccccc-0000-4000-8000-000000000001';
      const desktop = join(home, '.gemini', 'antigravity', 'conversation_summaries.db');
      const cli = join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
      expect(antigravityIndexes(home)).toEqual([desktop, cli]);
      for (const [path, id] of [[desktop, owners], [cli, jarvis]] as const) {
        mkdirSync(dirname(path), { recursive: true });
        const db = new DatabaseSync(path);
        db.exec('CREATE TABLE conversation_summaries (conversation_id text, title text, workspace_uris text, last_modified_time text)');
        db.exec('CREATE TABLE conversations_fts (conversation_id, chunk_index, user_step_byte_offsets, agent_step_byte_offsets, user_body, agent_body)');
        db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run(id, '断连排查', '["file:///work/app"]', '2026-12-01 10:00:00+00:00');
        db.prepare('INSERT INTO conversations_fts VALUES (?, 0, ?, ?, ?, ?)').run(id, '[[0,0]]', '[[1,0]]', '查断连', '网关超时');
        db.close();
      }
      const workdirs = join(home, 'workdirs');
      mkdirSync(join(workdirs, 'k1', 'antigravity'), { recursive: true });
      writeFileSync(join(workdirs, 'k1', 'antigravity', 'state.json'), JSON.stringify({ session: 'fresh', conversation: jarvis }));
      const sessions = antigravitySessionSource(workdirs, home);
      expect(sessions(0).map((session) => session.id)).toEqual([owners]);
      const background = antigravityBackground(sessions);
      expect(background(owners)).toEqual({ title: '断连排查', turns: '主人：查断连\n\nAntigravity：网关超时' });
      expect(background(jarvis)).toBeNull();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('finds executables on PATH', () => {
    expect(findExecutable('sh', { PATH: '/usr/bin:/bin' })).toMatch(/\/sh$/u);
    expect(findExecutable('jarvis-no-such-binary', { PATH: '/usr/bin' })).toBeNull();
    expect(findExecutable('/bin/sh')).toBe('/bin/sh');
  });
});

describe('paths and logging', () => {
  it('keeps state out of the repository and rejects relative overrides', () => {
    expect(resolvePaths({ HOME: '/home/example' })).toEqual({
      configFile: '/home/example/.config/im-jarvis/config.yaml',
      stateDir: '/home/example/.local/state/im-jarvis',
      database: '/home/example/.local/state/im-jarvis/jarvis.db',
    });
    expect(() => resolvePaths({ HOME: '/home/example', IM_JARVIS_STATE_DIR: 'state' })).toThrow(/absolute/);
  });

  it('redacts message bodies in logs', () => {
    const lines: string[] = [];
    createLogger((line) => lines.push(line)).info('x', { text: '机密', count: 1 });
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ event: 'x', text: '[2 chars]', count: 1 });
  });
});

describe('httpStatus', () => {
  it('gets the status without following redirects, and null when unreachable', async () => {
    const seen: RequestInit[] = [];
    const fetcher = async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Response(null, { status: 302 });
    };
    expect(await httpStatus('https://status.example.com/health', new AbortController().signal, fetcher as typeof fetch)).toBe(302);
    expect(seen[0]).toMatchObject({ method: 'GET', redirect: 'manual' });
    const failing = async () => { throw new Error('offline'); };
    expect(await httpStatus('https://status.example.com/health', new AbortController().signal, failing as typeof fetch)).toBeNull();
  });
});

describe('routedChannel', () => {
  it('sends Lark conversations to Lark, follows config reloads, and knows the owner by one ID', async () => {
    const lark = new FakeChannel();
    const store = Store.open(':memory:');
    let current = parseConfig(`
owner: { open_id: ou_test_owner, name: 主人, slack_user_id: U0TESTOWNER }
conversations:
  - { id: oc_test_dm, kind: p2p, name: 私聊 }
`);
    const channel = routedChannel(lark, store, () => current);
    await channel.reply({ conversationId: 'oc_test_dm', text: '好', idempotencyKey: 'k1', signal: new AbortController().signal });
    expect(lark.replies).toHaveLength(1);
    // A Slack conversation with no Slack set up yet is refused, never sent to Lark.
    current = parseConfig(`
owner: { open_id: ou_test_owner, name: 主人, slack_user_id: U0TESTOWNER }
conversations:
  - { id: C0TEST1, kind: group, name: 频道, platform: slack }
`);
    await expect(channel.reply({ conversationId: 'C0TEST1', text: '好', idempotencyKey: 'k2', signal: new AbortController().signal })).rejects.toThrow(/slack/u);
    expect(lark.replies).toHaveLength(1);
    // With Slack set up, the same reply goes there.
    const slack = new FakeChannel();
    const both = routedChannel(lark, store, () => current, slack);
    await both.reply({ conversationId: 'C0TEST1', text: '好', idempotencyKey: 'k3', signal: new AbortController().signal });
    expect(slack.replies.map((reply) => reply.conversationId)).toEqual(['C0TEST1']);
    store.close();
  });

  it('gives the Lark channel only Lark conversations to read, search and name', () => {
    const both = parseConfig(`
owner: { open_id: ou_test_owner, name: 主人 }
conversations:
  - { id: oc_test_group, kind: group, name: 飞书群 }
  - { id: oc_test_unnamed, kind: group }
  - { id: C0TEST1, kind: group, name: 频道, platform: slack }
  - { id: C0TEST2, kind: group, platform: slack }
`);
    const settings = larkChannelSettings(both);
    expect(settings.conversations).toEqual(['oc_test_group', 'oc_test_unnamed']);
    expect(settings.atMeSearch?.conversationIds).toEqual(['oc_test_group', 'oc_test_unnamed']);
    expect(settings.unnamed?.conversationIds).toEqual(['oc_test_unnamed']);
  });

  it('posts the Slack sample to the owner\'s DM with themself, through the normal reply path', async () => {
    const replies: { conversationId: string; text: string }[] = [];
    const api = {
      async *paginate() {
        yield { id: 'D0TESTOTHER', user: 'U0TESTA' };
        yield { id: 'D0TESTSELF', user: 'U0TESTOWNER' };
      },
    };
    const channel = { reply: async (input: { conversationId: string; text: string }) => { replies.push(input); return { messageId: 'D0TESTSELF/1.0' }; } };
    expect(await postSlackSample(api, channel, 'U0TESTOWNER', new AbortController().signal)).toBe('D0TESTSELF');
    expect(replies[0]?.conversationId).toBe('D0TESTSELF');
    expect(replies[0]?.text).toContain('**');
    await expect(postSlackSample(api, channel, 'U0TESTNOBODY', new AbortController().signal)).rejects.toThrow(/私聊/u);
  });

  it('builds the Slack channel only with both tokens, never failing Lark for want of them', () => {
    const store = Store.open(':memory:');
    const on = parseConfig(`
owner: { open_id: ou_test_owner, name: 主人, slack_user_id: U0TESTOWNER }
slack: { enabled: true }
`);
    const logged: string[] = [];
    const log = { info() {}, warn() {}, error: (event: string) => { logged.push(event); } };
    expect(createSlackChannel(on, store, log, () => on, {})).toBeNull();
    expect(logged).toEqual(['slack.tokens_missing']);
    const tokens = { SLACK_USER_TOKEN: ['xoxp', 'test'].join('-'), SLACK_APP_TOKEN: ['xapp', 'test'].join('-') };
    expect(createSlackChannel(on, store, log, () => on, tokens)).not.toBeNull();
    expect(createSlackChannel(parseConfig('owner: { open_id: ou_test_owner, name: 主人 }\n'), store, log, () => on, tokens)).toBeNull();
    store.close();
  });

  it('connects external MCP servers in parallel with fault isolation and aggregates owner/brain grants', async () => {
    const cfg = parseConfig(`
owner: { open_id: ou_test_owner, name: 主人 }
mcp_servers:
  - id: ok_svc
    command: /bin/true
    tools:
      read_a: { risk: 0, scope: all }
      write_b: { risk: 2, scope: owner }
  - id: broken_svc
    command: /bin/false
    tools:
      fail_c: { risk: 0 }
`);
    const closed: string[] = [];
    const warnings: string[] = [];
    const connected = await connectExternalMcpServers(
      cfg,
      { info() {}, warn: (event) => warnings.push(event), error() {} },
      new AbortController().signal,
      (serverCfg) => ({
        async listTools() {
          if (serverCfg.id === 'broken_svc') throw new Error('connection refused');
          return [
            { name: 'read_a', inputSchema: { type: 'object', properties: {} } },
            { name: 'write_b', inputSchema: { type: 'object', properties: {} } },
          ];
        },
        async callTool() { return { content: [{ type: 'text', text: 'ok' }] }; },
        async close() { closed.push(serverCfg.id); },
      }),
    );
    expect(connected.capabilities.map((c) => c.name)).toEqual(['mcp.ok_svc.read_a', 'mcp.ok_svc.write_b']);
    expect(connected.ownerGrants).toEqual(['mcp.ok_svc.read_a', 'mcp.ok_svc.write_b']);
    expect(connected.brainGrants).toEqual(['mcp.ok_svc.read_a']);
    expect(warnings).toContain('mcp.connect_failed');
    await connected.close();
    expect(closed).toContain('broken_svc');
    expect(closed).toContain('ok_svc');
  });

  it('hot-reloads mcp_servers and service.keychain_env without restarting runJarvis', async () => {
    const store = Store.open(':memory:');
    const queue: ChannelEvent[] = [];
    let wake: (() => void) | null = null;
    class LiveFakeChannel extends FakeChannel {
      push(event: ChannelEvent): void {
        queue.push(event);
        wake?.();
        wake = null;
      }
      override async *events(signal?: AbortSignal) {
        while (!(signal?.aborted ?? false)) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          await new Promise<void>((resolve) => {
            const done = () => { signal?.removeEventListener('abort', done); resolve(); };
            wake = done;
            signal?.addEventListener('abort', done, { once: true });
          });
        }
      }
    }
    const channel = new LiveFakeChannel();
    const initialYaml = `
owner: { open_id: ou_test_owner, name: 主人 }
mode: ask
conversations:
  - { id: oc_test_group, kind: group, name: 测试群 }
`;
    const updatedYaml = `
owner: { open_id: ou_test_owner, name: 主人 }
mode: ask
conversations:
  - { id: oc_test_group, kind: group, name: 测试群 }
service:
  keychain_env: [DEEPSEEK_API_KEY, MCP_LIVE_TOKEN]
mcp_servers:
  - id: live_svc
    command: /bin/true
    env_keys: [MCP_LIVE_TOKEN]
    tools:
      lookup: { risk: 0 }
`;
    let currentYaml = initialYaml;
    const filledCalls: string[][] = [];
    const connectedIds: string[] = [];
    const closedIds: string[] = [];
    let seenCapabilities: string[] = [];
    const controller = new AbortController();

    const brain: Brain = {
      async run() { return { kind: 'ignore', summary: 'noop' }; },
      async runOwnerTask(input) {
        seenCapabilities = input.capabilities.capabilities.map((c) => c.name);
        return { kind: 'respond', text: 'ok', summary: 'ok' };
      },
    };

    const running = runJarvis({
      config: parseConfig(initialYaml),
      store,
      channel,
      brain,
      log: { info() {}, warn() {}, error() {} },
      signal: controller.signal,
      tickMs: 25,
      reload: { text: initialYaml, read: () => currentYaml },
      fillKeychain: async (names) => {
        filledCalls.push([...names]);
        return names.includes('MCP_LIVE_TOKEN') ? ['MCP_LIVE_TOKEN'] : [];
      },
      mcpTransportFactory: (serverCfg) => {
        connectedIds.push(serverCfg.id);
        return {
          async listTools() { return [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }]; },
          async callTool() { return { content: [{ type: 'text', text: 'found' }] }; },
          async close() { closedIds.push(serverCfg.id); },
        };
      },
    });

    currentYaml = updatedYaml;
    // Wait for reload tick to pick up the new MCP server.
    for (let i = 0; i < 40 && !connectedIds.includes('live_svc'); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(connectedIds).toEqual(['live_svc']);
    expect(filledCalls.some((names) => names.includes('MCP_LIVE_TOKEN'))).toBe(true);

    // Send an owner DM to verify the hot-reloaded MCP tool is immediately available to Brain.
    channel.push({
      type: 'owner_message',
      message: makeMessage({
        id: 'om_live_1',
        conversationId: 'oc_owner_dm',
        senderId: 'ou_test_owner',
        senderName: '主人',
        text: '测试热加载 MCP',
      }),
    });
    for (let i = 0; i < 40 && !seenCapabilities.includes('mcp.live_svc.lookup'); i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(seenCapabilities).toContain('mcp.live_svc.lookup');

    controller.abort();
    await running;
    expect(closedIds).toContain('live_svc');
    store.close();
  });
});
