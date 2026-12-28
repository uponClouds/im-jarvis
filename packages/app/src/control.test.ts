import { Store, buildNoticeCard } from '@im-jarvis/kernel';
import { FakeChannel, makeMessage } from '@im-jarvis/kernel/testing';
import { describe, expect, it } from 'vitest';
import { parseConfig } from './config.ts';
import { controlOrFallback, ownerNotifier } from './control.ts';
import { editableSettings } from './panelEdit.ts';
import { configChanges, formatConfigChangeLines } from './reload.ts';
import { createSlackChannel, engineConfig, ownerGrant, routedChannel, runJarvis } from './runtime.ts';

const base = `
owner: { open_id: ou_test_owner, name: 主人, slack_user_id: U0TESTOWNER }
slack: { enabled: true }
conversations:
  - { id: C0TEST1, kind: group, name: 频道, platform: slack }
`;
const onSlack = `${base}control: { platform: slack }\n`;
const log = { info() {}, warn() {}, error() {} };
const tokens = { SLACK_USER_TOKEN: ['xoxp', 'test'].join('-'), SLACK_APP_TOKEN: ['xapp', 'test'].join('-') };
const withBot = { ...tokens, SLACK_BOT_TOKEN: ['xoxb', 'test'].join('-') };

describe('control.platform', () => {
  it('keeps the owner\'s controls on Lark unless set, and then needs Slack and the owner\'s Slack ID', () => {
    expect(parseConfig(base).control.platform).toBe('lark');
    expect(parseConfig(base).lark.enabled).toBe(true);
    expect(parseConfig(onSlack).control.platform).toBe('slack');
    expect(engineConfig(parseConfig(onSlack)).controlPlatform).toBe('slack');
    expect(() => parseConfig('owner: { open_id: ou_test_owner, name: 主人 }\ncontrol: { platform: slack }\n')).toThrow(/slack\.enabled/u);
    expect(() => parseConfig('owner: { open_id: ou_test_owner, name: 主人 }\nslack: { enabled: true }\ncontrol: { platform: slack }\n')).toThrow(/slack_user_id/u);
    expect(() => parseConfig(`${base}control: { platform: teams }\n`)).toThrow(/control\.platform/u);
  });

  it('lets Lark be switched off only once the controls are on Slack', () => {
    expect(parseConfig(`${onSlack}lark: { enabled: false }\n`).lark.enabled).toBe(false);
    expect(() => parseConfig(`${base}lark: { enabled: false }\n`)).toThrow(/lark\.enabled/u);
  });

  it('takes the bot token from the Keychain only when it is needed', () => {
    expect(parseConfig(base).service.keychainEnv).not.toContain('SLACK_BOT_TOKEN');
    expect(parseConfig(onSlack).service.keychainEnv).toContain('SLACK_BOT_TOKEN');
  });

  it('applies at a restart, warned about in the panel, and is named in the reload notice', () => {
    expect(configChanges(parseConfig(base), parseConfig(onSlack)).restart).toContain('control.platform');
    expect(formatConfigChangeLines(parseConfig(base), parseConfig(onSlack), { live: [], restart: ['control.platform'] }).join('')).toContain('`lark` → `slack`');
    expect(editableSettings.find((setting) => setting.path === 'control.platform')).toMatchObject({ group: 'Slack', applies: 'restart', sensitive: expect.any(String) as unknown });
    expect(editableSettings.find((setting) => setting.path === 'lark.enabled')).toMatchObject({ group: '飞书', applies: 'restart', fallback: true });
  });

  it('grants no Lark tools with Lark off', () => {
    expect(ownerGrant(parseConfig(onSlack)).some((name) => name.startsWith('lark.'))).toBe(true);
    expect(ownerGrant(parseConfig(`${onSlack}lark: { enabled: false }\n`)).some((name) => name.startsWith('lark.'))).toBe(false);
  });
});

describe('the control channel at start', () => {
  it('is Slack when the bot token is there', () => {
    const store = Store.open(':memory:');
    const config = parseConfig(onSlack);
    const slack = createSlackChannel(config, store, log, () => config, withBot);
    expect(controlOrFallback(config, slack)).toEqual({ config, notice: null });
    store.close();
  });

  it('stays on Lark, and says so, when Slack cannot take it; without Lark it refuses to start', () => {
    const store = Store.open(':memory:');
    const config = parseConfig(onSlack);
    const slack = createSlackChannel(config, store, log, () => config, tokens);
    expect(slack).not.toBeNull();
    const fallback = controlOrFallback(config, slack);
    expect(fallback.config.control.platform).toBe('lark');
    expect(fallback.notice).toContain('SLACK_BOT_TOKEN');
    const alone = parseConfig(`${onSlack}lark: { enabled: false }\n`);
    expect(() => controlOrFallback(alone, createSlackChannel(alone, store, log, () => alone, tokens))).toThrow(/SLACK_BOT_TOKEN/u);
    expect(() => controlOrFallback(alone, null)).toThrow(/SLACK_/u);
    store.close();
  });

  it('routes the owner\'s own chat and cards to Slack, also for a chat that is in no list', async () => {
    const store = Store.open(':memory:');
    const config = parseConfig(`${onSlack}lark: { enabled: false }\n`);
    const slack = new FakeChannel();
    slack.downloadImage = async () => ({ mimeType: 'image/png', data: 'aGk=' });
    const channel = routedChannel(null, store, () => config, slack);
    const signal = new AbortController().signal;
    await channel.sendOwnerCard({ card: buildNoticeCard('t', []), idempotencyKey: 'k1', signal });
    expect(slack.cards).toHaveLength(1);
    store.upsertMessage(makeMessage({ id: 'D0TESTBOT/1.000100', conversationId: 'D0TESTBOT' }), 0, false);
    expect(await channel.downloadImage({ messageId: 'D0TESTBOT/1.000100', imageKey: 'F0TEST', signal })).toMatchObject({ mimeType: 'image/png' });
    store.close();
  });
});

describe('running with the controls moved', () => {
  it('moves them at start, forgets a lost Lark login nobody needs, and shows a start-up notice', async () => {
    const store = Store.open(':memory:');
    store.setSetting('lark.auth_failed_at', '500');
    const channel = new FakeChannel();
    await runJarvis({
      config: parseConfig(`${onSlack}lark: { enabled: false }\n`),
      store,
      channel,
      brain: { run: async () => ({ kind: 'ignore', summary: '' }) },
      log,
      signal: new AbortController().signal,
      startupNotice: '仍在飞书上',
    });
    expect(store.getSetting('lark.auth_failed_at')).toBe('');
    expect(store.getSetting('jarvis.control.platform')).toBe('slack');
    expect(channel.cards.map((sent) => sent.card.title)).toEqual(['Jarvis 控制面板', '控制面没有切换']);
    store.close();
  });

  it('has jarvis health tell the owner on the control platform', async () => {
    const lark = new FakeChannel();
    const slack = new FakeChannel();
    const sides = { lark: () => lark, slack: async () => slack };
    await ownerNotifier(parseConfig(onSlack), sides)('Jarvis 卡住了', ['原因'], 'warning');
    expect([lark.cards.length, slack.cards.length]).toEqual([0, 1]);
    await ownerNotifier(parseConfig(base), sides)('Jarvis 卡住了', ['原因'], 'warning');
    expect([lark.cards.length, slack.cards.length]).toEqual([1, 1]);
  });
});
