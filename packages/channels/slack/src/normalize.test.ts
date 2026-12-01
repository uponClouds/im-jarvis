import { describe, expect, it } from 'vitest';
import { messageIdOf, normalizeSlackMessage, slackText } from './normalize.ts';

const names = new Map([['U0TESTA', '同事甲'], ['U0TESTB', '同事乙']]);
const nameOf = (id: string) => names.get(id);

describe('normalizeSlackMessage', () => {
  it('keys a message by channel and ts, with the sender, time and mentions', () => {
    const message = normalizeSlackMessage({ type: 'message', user: 'U0TESTA', text: '<@U0TESTB> 看下 PR', ts: '1700000000.000100' }, 'C0TEST1', nameOf);
    expect(message).toEqual({
      id: 'C0TEST1/1700000000.000100',
      conversationId: 'C0TEST1',
      senderId: 'U0TESTA',
      senderName: '同事甲',
      senderIsBot: false,
      text: '@同事乙 看下 PR',
      mentions: [{ id: 'U0TESTB', name: '同事乙' }],
      parentId: null,
      rootId: null,
      threadId: null,
      createdAt: 1_700_000_000_000,
      recalled: false,
    });
  });

  it('puts a thread reply in its thread, under the thread\'s first message', () => {
    const reply = normalizeSlackMessage({ type: 'message', user: 'U0TESTB', text: '收到', ts: '1700000005.000200', thread_ts: '1700000000.000100' }, 'C0TEST1', nameOf);
    expect(reply).toMatchObject({ threadId: '1700000000.000100', parentId: 'C0TEST1/1700000000.000100', rootId: 'C0TEST1/1700000000.000100' });
    // The first message of a thread stays on the main timeline.
    const root = normalizeSlackMessage({ type: 'message', user: 'U0TESTA', text: '问题', ts: '1700000000.000100', thread_ts: '1700000000.000100' }, 'C0TEST1', nameOf);
    expect(root).toMatchObject({ threadId: null, parentId: null });
  });

  it('marks bots, follows edits and deletions, and skips joins and other notices', () => {
    expect(normalizeSlackMessage({ type: 'message', subtype: 'bot_message', bot_id: 'B0TEST', text: 'CI 挂了', ts: '1.0' }, 'C0TEST1', nameOf)).toMatchObject({ senderId: 'B0TEST', senderIsBot: true });
    expect(normalizeSlackMessage({ type: 'message', subtype: 'message_changed', message: { user: 'U0TESTA', text: '改过的', ts: '2.0' } }, 'C0TEST1', nameOf)).toMatchObject({ id: 'C0TEST1/2.0', text: '改过的' });
    expect(normalizeSlackMessage({ type: 'message', subtype: 'message_deleted', deleted_ts: '3.0', previous_message: { user: 'U0TESTA', ts: '3.0' } }, 'C0TEST1', nameOf)).toMatchObject({ id: 'C0TEST1/3.0', recalled: true, text: null });
    expect(normalizeSlackMessage({ type: 'message', subtype: 'channel_join', user: 'U0TESTA', ts: '4.0' }, 'C0TEST1', nameOf)).toBeNull();
    expect(normalizeSlackMessage({ type: 'message', text: 'no ts' }, 'C0TEST1', nameOf)).toBeNull();
  });

  it('keeps images as keys and placeholders, and other files as placeholders', () => {
    const message = normalizeSlackMessage({
      type: 'message', subtype: 'file_share', user: 'U0TESTA', text: '看图', ts: '5.0',
      files: [{ id: 'F0TESTIMG', mimetype: 'image/png' }, { id: 'F0TESTDOC', mimetype: 'application/pdf' }],
    }, 'C0TEST1', nameOf);
    expect(message).toMatchObject({ text: '看图 [图片] [文件]', images: ['F0TESTIMG'] });
  });

  it('builds message IDs the way it parses them', () => {
    expect(messageIdOf('C0TEST1/1700000000.000100')).toEqual({ channel: 'C0TEST1', ts: '1700000000.000100' });
    expect(messageIdOf('om_test')).toBeNull();
  });
});

describe('slackText', () => {
  it('turns Slack markup into readable text', () => {
    expect(slackText('<!here> 发版了 <https://example.test/r|发布说明> &lt;b&gt; &amp; <#C0TEST2|general> <!subteam^S0TEST|@backend>', nameOf)).toBe(
      '@所有人 发版了 发布说明 (https://example.test/r) <b> & #general @backend',
    );
    expect(slackText('<@U0UNKNOWN> 和 <https://example.test>', nameOf)).toBe('@成员 和 https://example.test');
  });
});
