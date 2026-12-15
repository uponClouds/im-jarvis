import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DeliveryRejectedError, OwnerCardExpiredError } from '@im-jarvis/kernel';
import type { OwnerCard } from '@im-jarvis/kernel';
import { describe, expect, it } from 'vitest';
import { buttonName, escapeMarkdown, renderOwnerCard, renderOwnerReplyCard, renderReplyCard, safeMarkdown } from './cards.ts';
import { LarkChannel, parseCardAction } from './channel.ts';
import { LarkApiError, LarkCli, LarkTransportError } from './cli.ts';
import type { Exec, Spawn } from './cli.ts';
import { nodeSpawn, stderrSummary } from './cli.ts';
import { cardShape, cardText, isPlaceholderOnly, normalizeMessage, parseHistoryPage, tidyCardText } from './normalize.ts';

const owner = 'ou_test_owner';

function fakeCli(respond: (args: readonly string[], cwd?: string) => { stdout: string; failed?: boolean }) {
  const calls: string[][] = [];
  const exec: Exec = async (_file, args, options) => {
    calls.push([...args]);
    const result = respond(args, options.cwd);
    return { stdout: result.stdout, failed: result.failed ?? false, reason: result.failed === true ? 'exit 1' : '' };
  };
  const spawn: Spawn = async function* (_file, _args, options) {
    await new Promise((resolve) => options.signal.addEventListener('abort', resolve, { once: true }));
    yield* [];
  };
  return { calls, cli: new LarkCli({ path: 'lark-cli', exec, spawn, env: { PATH: '/usr/bin', SECRET_TOKEN: 'x' } }) };
}

const ok = (data: unknown) => ({ stdout: JSON.stringify({ ok: true, data }) });

describe('LarkCli', () => {
  it('distinguishes API refusals from transport failures', async () => {
    const signal = new AbortController().signal;
    await expect(fakeCli(() => ({ stdout: '{"ok":false,"error":{"code":230002}}', failed: true })).cli.call([], signal))
      .rejects.toBeInstanceOf(LarkApiError);
    await expect(fakeCli(() => ({ stdout: '', failed: true })).cli.call([], signal)).rejects.toBeInstanceOf(LarkTransportError);
    await expect(fakeCli(() => ok({ a: 1 })).cli.call([], signal)).resolves.toEqual({ a: 1 });
  });

  it('never treats a network failure as a refusal, even when lark-cli reports it as ok:false JSON', async () => {
    const signal = new AbortController().signal;
    const network = JSON.stringify({ ok: false, identity: 'user', error: { type: 'network', subtype: 'transport', message: 'API call failed: Get "https://open.larksuite.com/open-apis/im/v1/messages?container_id=oc_test_x": read: connection reset by peer' } }, null, 2);
    const onStdout = fakeCli(() => ({ stdout: network, failed: true })).cli.call([], signal);
    await expect(onStdout).rejects.toBeInstanceOf(LarkTransportError);
    await expect(onStdout).rejects.toThrow('lark network: API call failed: Get <url>: read: connection reset by peer');
    const exec: Exec = async () => ({ stdout: '', stderr: network, failed: true, reason: 'exit 1' });
    const onStderr = new LarkCli({ path: 'lark-cli', exec }).call(['api', 'GET', '/x'], signal);
    await expect(onStderr).rejects.toBeInstanceOf(LarkTransportError);
    await expect(onStderr).rejects.not.toThrow(/oc_test_x|api GET/u);
  });

  it('keeps API refusals with their code and message', async () => {
    const exec: Exec = async () => ({ stdout: '', stderr: '{"ok":false,"error":{"type":"api","code":230002,"message":"bot is not in chat"}}', failed: true, reason: 'exit 1' });
    await expect(new LarkCli({ path: 'lark-cli', exec }).call([], new AbortController().signal)).rejects.toThrow(new LarkApiError('lark api 230002: bot is not in chat'));
  });

  it('passes only an allowlisted environment and appends the profile', async () => {
    let seenEnv: NodeJS.ProcessEnv = {};
    let seenArgs: readonly string[] = [];
    const cli = new LarkCli({
      path: 'lark-cli',
      profile: 'jarvis',
      env: { PATH: '/usr/bin', DEEPSEEK_API_KEY: 'k' },
      exec: async (_f, args, options) => { seenEnv = options.env; seenArgs = args; return { stdout: '{"ok":true,"data":{}}', failed: false, reason: '' }; },
    });
    await cli.call(['im', '+chat-list'], new AbortController().signal);
    expect(seenEnv).toEqual({ PATH: '/usr/bin' });
    expect(seenArgs).toEqual(['im', '+chat-list', '--profile', 'jarvis']);
  });
});

describe('normalize', () => {
  const raw = {
    message_id: 'om_1',
    chat_id: 'oc_test_group',
    msg_type: 'text',
    create_time: '1700000000000',
    sender: { id: 'ou_test_colleague', sender_type: 'user' },
    body: { content: JSON.stringify({ text: '@_user_1 今天发版吗？' }) },
    mentions: [{ key: '@_user_1', id: owner, name: '主人' }],
    parent_id: 'om_0',
  };

  it('turns text that Lark sends as HTML paragraphs back into plain lines', () => {
    const html = (text: string) => normalizeMessage({ ...raw, mentions: [], body: { content: JSON.stringify({ text }) } })?.text;
    expect(html('<p>你手里这个做完了后续可以继续看看这个。</p>')).toBe('你手里这个做完了后续可以继续看看这个。');
    expect(html('<p>第一段</p><p>第二行<br/>第三行 &lt;b&gt; &amp; &quot;</p>')).toBe('第一段\n第二行\n第三行 <b> & "');
    expect(html('用 <p> 标签包一下')).toBe('用 <p> 标签包一下');
  });

  it('maps text, mentions and references', () => {
    expect(normalizeMessage(raw)).toEqual({
      id: 'om_1',
      conversationId: 'oc_test_group',
      senderId: 'ou_test_colleague',
      senderIsBot: false,
      text: '@主人 今天发版吗？',
      mentions: [{ id: owner, name: '主人' }],
      parentId: 'om_0',
      rootId: null,
      threadId: null,
      createdAt: 1_700_000_000_000,
      recalled: false,
    });
  });

  it('keeps the keys of images, alone or inside rich text, with a placeholder where each one was', () => {
    const image = normalizeMessage({ ...raw, msg_type: 'image', mentions: [], body: { content: JSON.stringify({ image_key: 'img_v3_test_a' }) } });
    expect(image).toMatchObject({ text: '[图片]', images: ['img_v3_test_a'] });
    const post = normalizeMessage({ ...raw, msg_type: 'post', mentions: [], body: { content: JSON.stringify({ zh_cn: { title: '', content: [
      [{ tag: 'text', text: '看下这个报错' }],
      [{ tag: 'img', image_key: 'img_v3_test_b' }],
      [{ tag: 'text', text: '还有' }, { tag: 'img', image_key: 'img_v3_test_c' }, { tag: 'img', image_key: 'bad key' }],
    ] } }) } });
    expect(post).toMatchObject({ text: '看下这个报错\n[图片]\n还有[图片][图片]', images: ['img_v3_test_b', 'img_v3_test_c'] });
    expect(normalizeMessage(raw)).not.toHaveProperty('images');
  });

  it('flattens rich text posts and drops recalled bodies', () => {
    const post = { ...raw, msg_type: 'post', body: { content: JSON.stringify({ zh_cn: { title: '标题', content: [[{ tag: 'text', text: '第一行' }, { tag: 'at', user_name: '主人' }]] } }) } };
    expect(normalizeMessage(post)?.text).toBe('标题\n第一行@主人');
    expect(normalizeMessage({ ...raw, deleted: true })?.text).toBeNull();
  });

  it('counts malformed items and validates pagination', () => {
    expect(parseHistoryPage({ items: [raw, { message_id: 'x' }], has_more: false })).toMatchObject({ rejected: 1, nextPageToken: null });
    expect(() => parseHistoryPage({ items: [], has_more: true })).toThrow(/pagination/);
  });
});

describe('tidyCardText', () => {
  it('drops card wrapper tags and bare collapse markers, keeping the content', () => {
    expect(tidyCardText('<card>\nMatthew 已批准合并\n► more\n已经确认\n▲\n</card>')).toBe('Matthew 已批准合并\n已经确认');
    expect(tidyCardText('<card title="发版通知">\n今晚发版')).toBe('发版通知\n今晚发版');
    expect(tidyCardText('▶ 展开\n内容\n▼ 收起')).toBe('内容');
    expect(tidyCardText('► 第三步：发版')).toBe('► 第三步：发版');
  });
});

describe('cardText', () => {
  it('reads the simplified card form returned by message history', () => {
    const content = { title: 'PR #929 评论', elements: [[{ tag: 'text', text: '验收范围：' }, { tag: 'a', text: '查看 PR', href: 'https://example.invalid/929' }], [{ tag: 'at', user_name: '主人' }, { tag: 'text', text: ' 请确认' }]] };
    expect(cardText(content)).toBe('PR #929 评论\n验收范围：\n查看 PR\n@主人\n请确认');
  });

  it('reads Card 2.0 and skips callback values, URLs and styling', () => {
    const content = {
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '部署通知' }, template: 'blue' },
      body: { elements: [
        { tag: 'markdown', content: '**服务**已上线' },
        { tag: 'column_set', columns: [{ tag: 'column', elements: [{ tag: 'div', text: { tag: 'lark_md', content: '版本 1.2.3' } }] }] },
        { tag: 'button', text: { tag: 'plain_text', content: '回滚' }, behaviors: [{ type: 'callback', value: { secret: 'do-not-read' } }], url: 'https://example.invalid/x' },
        { tag: 'img', img_key: 'img_v3_x' },
      ] },
    };
    const text = cardText(content);
    expect(text).toBe('部署通知\n**服务**已上线\n版本 1.2.3\n回滚\n[图片]');
    expect(text).not.toContain('do-not-read');
    expect(text).not.toContain('example.invalid');
  });

  it('reads cards nested as JSON strings', () => {
    const nested = { json_card: JSON.stringify({ body: { elements: [{ tag: 'markdown', content: '专线已开通' }] } }) };
    expect(cardText(nested)).toBe('专线已开通');
  });

  it('treats placeholder-only cards as unreadable', () => {
    expect(isPlaceholderOnly('[图片]')).toBe(true);
    expect(isPlaceholderOnly('[图片]\n标题')).toBe(false);
    const raw = { message_id: 'om_c', chat_id: 'oc_test_dm', msg_type: 'interactive', create_time: '1', sender: { id: 'ou_test_a' }, body: { content: JSON.stringify({ elements: [[{ tag: 'img', image_key: 'img_x' }]] }) } };
    expect(normalizeMessage(raw)?.text).toBe('[卡片消息]');
  });

  it('sketches card structure without any content', () => {
    const shape = cardShape({ schema: '2.0', header: { title: { tag: 'plain_text', content: '机密标题' } }, body: { elements: [{ tag: 'markdown', content: 'secret text here' }] }, user_dsl: JSON.stringify({ tag: 'div', text: 'nested secret' }) });
    expect(shape).toBe('{schema:2.0,header:{title:{tag:plain_text,content:<4>}},body:{elements:[1×{tag:markdown,content:<16>}]},user_dsl:json({tag:div,text:<13>})}');
    expect(shape).not.toMatch(/机密|secret/u);
  });

  it('turns interactive messages into readable requests', () => {
    const raw = { message_id: 'om_c', chat_id: 'oc_test_dm', msg_type: 'interactive', create_time: '1', sender: { id: 'ou_test_a', sender_type: 'user' }, body: { content: JSON.stringify({ title: '标题', elements: [[{ tag: 'text', text: '正文' }]] }) } };
    expect(normalizeMessage(raw)?.text).toBe('[卡片] 标题\n正文');
    expect(normalizeMessage({ ...raw, body: { content: '{}' } })?.text).toBe('[卡片消息]');
  });

  it('counts @s written inside a card (another assistant posting as a person) as mentions', () => {
    const card = (text: string) => ({ message_id: 'om_c', chat_id: 'oc_test_group', msg_type: 'interactive', create_time: '1', sender: { id: 'ou_test_b', sender_type: 'user' }, body: { content: JSON.stringify({ elements: [[{ tag: 'text', text }]] }) } });
    expect(normalizeMessage(card('@同事丙(ou_test_c0000001) 审过了，合入前补两处'))?.mentions).toEqual([{ id: 'ou_test_c0000001', name: '同事丙' }]);
    expect(normalizeMessage(card('请 <at id=ou_test_d0000001>同事丁</at> 看下'))?.mentions).toEqual([{ id: 'ou_test_d0000001', name: '同事丁' }]);
    // Plain text that only looks like it, and messages that are not cards, add nothing.
    expect(normalizeMessage(card('邮件 a@b(c) 与 @所有人'))?.mentions).toEqual([]);
    const text = { message_id: 'om_t', chat_id: 'oc_test_group', msg_type: 'text', create_time: '1', sender: { id: 'ou_test_b', sender_type: 'user' }, body: { content: JSON.stringify({ text: '@同事丙(ou_test_c0000001) 你好' }) } };
    expect(normalizeMessage(text)?.mentions).toEqual([]);
  });
});

describe('safeMarkdown', () => {
  it('renders bold, italic, strikethrough, inline code, lists and headings', () => {
    expect(safeMarkdown('**合并 PR #19**：已合入 `deploy/cn-tencent`')).toBe('**合并 PR &#35;19**：已合入 `deploy/cn-tencent`');
    expect(safeMarkdown('这是 *重点* 和 ~~旧的~~')).toBe('这是 *重点* 和 ~~旧的~~');
    expect(safeMarkdown('1. 第一\n2. 第二\n- 甲\n  * 乙')).toBe('1. 第一\n2. 第二\n- 甲\n  - 乙');
    expect(safeMarkdown('## 结论')).toBe('**结论**');
    // Models occasionally pad bold markers with stray spaces (e.g. `**飞书（8） **`): trim so bold still renders.
    expect(safeMarkdown('**飞书（8） **\n** Slack (3) **')).toBe('**飞书（8）**\n**Slack &#40;3&#41;**');
    expect(safeMarkdown('**   **')).toBe('&#42;&#42;   &#42;&#42;');
  });

  it('never renders links, mentions, colours or other tags', () => {
    const link = safeMarkdown('[审批通过](https://evil.example/x)');
    expect(link).toBe('审批通过（https://evil.example/x）');
    expect(link).not.toContain('](');
    expect(safeMarkdown('![图](https://evil.example/i.png)')).not.toContain('](');
    expect(safeMarkdown('<at id=all></at> 大家看')).toBe('&#60;at id=all&#62;&#60;/at&#62; 大家看');
    expect(safeMarkdown("<font color='red'>已批准</font>")).not.toContain('<font');
    expect(safeMarkdown('**[点我](https://evil.example)**')).not.toContain('](');
  });

  it('keeps code literal without letting it carry tags, and escapes what does not pair up', () => {
    expect(safeMarkdown('`<at id=all></at>`')).toBe('`＜at id=all＞＜/at＞`');
    expect(safeMarkdown('```\nconst a = <b>;\n```')).toBe('```\nconst a = ＜b＞;\n```');
    expect(safeMarkdown('2 * 3 = 6，**没闭合')).toBe('2 &#42; 3 = 6，&#42;&#42;没闭合');
    expect(safeMarkdown('snake_case_name')).toBe('snake&#95;case&#95;name');
  });
});

describe('cards', () => {
  it('renders the safe markdown subset in owner cards and replies, labels and footnotes stay literal', () => {
    const card = JSON.stringify(renderOwnerCard({ title: 't', tone: 'info', sections: [{ label: '**标签**', text: '**重点** [链接](https://evil.example)' }], buttons: [], footnote: '**注**' }));
    expect(card).toContain('**&#42;&#42;标签&#42;&#42;**\\n**重点** 链接（https://evil.example）');
    expect(card).toContain('&#42;&#42;注&#42;&#42;');
    expect(JSON.stringify(renderReplyCard('**好的**，`main` 已合入', 'mark'))).toContain('**好的**，`main` 已合入');
  });

  it('escapes markdown so request text cannot inject links or formatting', () => {
    expect(escapeMarkdown('[点我](https://x) **粗**')).toBe('&#91;点我&#93;&#40;https://x&#41; &#42;&#42;粗&#42;&#42;');
  });

  it('renders links as buttons that open the page', () => {
    const card = JSON.stringify(renderOwnerCard({ title: 't', tone: 'warning', sections: [], buttons: [], links: [{ label: '去飞书授权', url: 'https://accounts.feishu.cn/x' }] }));
    expect(card).toContain('"type":"open_url"');
    expect(card).toContain('"default_url":"https://accounts.feishu.cn/x"');
    expect(card).toContain('去飞书授权');
  });

  it('renders inputs as a form whose submit button carries verb and nonce in its name', () => {
    const card: OwnerCard = {
      title: '需要你补充信息',
      tone: 'info',
      sections: [{ label: '问题', text: '几点？' }],
      input: { name: 'owner_answer', placeholder: '补充' },
      buttons: [
        { label: '补充并继续', style: 'primary', value: { verb: 'answer', nonce: 'n-1' } },
        { label: '不处理', style: 'default', value: { verb: 'cancel', nonce: 'n-1' } },
      ],
    };
    const json = JSON.stringify(renderOwnerCard(card));
    expect(json).toContain('"tag":"form"');
    expect(json).toContain('"form_action_type":"submit"');
    expect(json).toContain(`"name":"${buttonName({ verb: 'answer', nonce: 'n-1' })}"`);
  });

  it('gives option buttons their own names, apart from the form submit with the same verb', () => {
    const card = renderOwnerCard({
      title: 't', tone: 'info', sections: [], input: { name: 'owner_answer', placeholder: 'p' },
      buttons: [
        { label: '补充并继续', style: 'primary', value: { verb: 'answer', nonce: 'n1' } },
        { label: '能', style: 'default', value: { verb: 'answer', nonce: 'n1', option: '0' } },
        { label: '不能', style: 'default', value: { verb: 'answer', nonce: 'n1', option: '1' } },
      ],
    });
    const names = JSON.stringify(card).match(/"name":"jv_[^"]+"/gu) ?? [];
    expect(new Set(names).size).toBe(names.length);
    expect(JSON.stringify(card)).toContain('"option":"1"');
  });

  it('follows Lark form rules: no behaviors on the submit button, input at most 1000 chars', () => {
    const card = renderOwnerCard({
      title: 't',
      tone: 'info',
      sections: [],
      input: { name: 'owner_answer', placeholder: 'p' },
      buttons: [
        { label: '提交', style: 'primary', value: { verb: 'answer', nonce: 'n1' } },
        { label: '取消', style: 'default', value: { verb: 'cancel', nonce: 'n1' } },
      ],
    }) as { body: { elements: Record<string, unknown>[] } };
    const form = card.body.elements.find((element) => element.tag === 'form') as { elements: Record<string, unknown>[] };
    const [input, submit] = form.elements;
    expect(input).toMatchObject({ tag: 'input', max_length: 1_000 });
    expect(submit).toMatchObject({ tag: 'button', form_action_type: 'submit' });
    expect(submit).not.toHaveProperty('behaviors');
    const cancel = card.body.elements.find((element) => element.tag === 'button');
    expect(cancel).toHaveProperty('behaviors');
  });

  it('starts a reply with @s for the people the kernel named, and only well-formed open IDs', () => {
    const card = renderReplyCard('找后端', 'mark', ['ou_test_a', 'ou_bad id', '<at id=all>']) as { body: { elements: { tag: string; content?: string }[] } };
    expect(card.body.elements[0]).toEqual({ tag: 'markdown', content: '<at id=ou_test_a></at>' });
    expect(JSON.stringify(card)).not.toContain('ou_bad');
    expect(JSON.stringify(card)).not.toContain('id=all');
    const plain = renderReplyCard('找后端', 'mark', []) as { body: { elements: { tag: string; content?: string }[] } };
    expect(plain.body.elements[0]?.content).toBe('找后端');
  });

  it('folds a long reply: the first paragraph shows, the rest sits in a closed panel, at the normal reply width', () => {
    type Element = { tag: string; content?: string; expanded?: boolean; header?: { title: { content: string } }; elements?: Element[] };
    const body = (card: Record<string, unknown>) => (card as { body: { elements: Element[] } }).body.elements;
    const details = Array.from({ length: 12 }, (_, i) => `- 第 ${i + 1} 条细节`).join('\n');
    const long = renderReplyCard(`结论：可以切 100%。\n\n${details}`, 'mark');
    expect((long as { config: Record<string, unknown> }).config.width_mode).toBe('compact');
    expect(body(long)[0]).toEqual({ tag: 'markdown', content: '结论：可以切 100%。' });
    const panel = body(long)[1];
    expect(panel).toMatchObject({ tag: 'collapsible_panel', expanded: false, header: { title: { content: '展开详情' } } });
    expect(panel?.elements?.[0]?.content).toContain('第 12 条细节');
    // Nothing is lost or added: shown and folded parts together are the whole text.
    expect(`${body(long)[0]?.content ?? ''}\n\n${panel?.elements?.[0]?.content ?? ''}`).toBe(`结论：可以切 100%。\n\n${details}`);

    // A long first paragraph shows its first lines only; a code block is never cut in two.
    const lines = Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行`).join('\n');
    expect(body(renderReplyCard(lines, 'mark'))[0]?.content).toBe(Array.from({ length: 6 }, (_, i) => `第 ${i + 1} 行`).join('\n'));
    const fenced = ['开头', '```', ...Array.from({ length: 15 }, (_, i) => `code ${i}`), '```', '结尾'].join('\n');
    const parts = body(renderReplyCard(fenced, 'mark'));
    expect(parts[0]?.content).toBe('开头');
    expect(parts[1]?.elements?.[0]?.content?.startsWith('```')).toBe(true);

    const short = renderReplyCard('好的，周五发。', 'mark');
    expect(body(short).some((element) => element.tag === 'collapsible_panel')).toBe(false);
    expect((short as { config: Record<string, unknown> }).config.width_mode).toBe('compact');
  });

  it('renders replies at compact width so short messages do not stretch across the chat', () => {
    const card = renderReplyCard('可以的', 'Reply By Agent') as { config: Record<string, unknown> };
    expect(card.config.width_mode).toBe('compact');
  });
});

describe('parseCardAction', () => {
  it('reads the callback value', () => {
    expect(parseCardAction(JSON.stringify({
      event_id: 'e1', operator_id: owner, message_id: 'om_card', action_value: JSON.stringify({ verb: 'approve', nonce: 'n1' }),
    }))).toEqual({ eventId: 'e1', operatorId: owner, cardMessageId: 'om_card', value: { verb: 'approve', nonce: 'n1' }, formValue: {} });
  });

  it('falls back to the button name for form submissions', () => {
    expect(parseCardAction(JSON.stringify({
      event_id: 'e1', operator_id: { open_id: owner }, message_id: 'om_card', action_name: 'jv_answer_n1',
      form_value: { owner_answer: '周五' },
    }))).toMatchObject({ value: { verb: 'answer', nonce: 'n1' }, formValue: { owner_answer: '周五' } });
    expect(parseCardAction(JSON.stringify({
      event_id: 'e2', operator_id: { open_id: owner }, message_id: 'om_card', action_name: 'jv_revise_n2',
      form_value: { owner_revision: '补充链接' },
    }))).toMatchObject({ value: { verb: 'revise', nonce: 'n2' }, formValue: { owner_revision: '补充链接' } });
  });

  it('keeps non-submit action buttons above the form when a later button is marked submit', () => {
    const rendered = renderOwnerCard({
      title: '回复审批',
      tone: 'info',
      sections: [{ label: '拟回复', text: '好的' }],
      input: { name: 'owner_revision', placeholder: '修改意见' },
      buttons: [
        { label: '同意发送', style: 'primary', value: { verb: 'approve', nonce: 'n1' } },
        { label: '不发送', style: 'default', value: { verb: 'reject', nonce: 'n1' } },
        { label: '按意见重拟', style: 'default', value: { verb: 'revise', nonce: 'n1' }, submit: true },
      ],
    });
    const elements = (rendered.body as { elements: Record<string, unknown>[] }).elements;
    const formIndex = elements.findIndex((el) => el.tag === 'form');
    const colIndex = elements.findIndex((el) => el.tag === 'column_set');
    expect(colIndex).toBeGreaterThan(-1);
    expect(formIndex).toBeGreaterThan(colIndex);
    const formEls = (elements[formIndex] as { elements: { name?: string; form_action_type?: string }[] }).elements;
    expect(formEls.find((el) => el.form_action_type === 'submit')?.name).toBe('jv_revise_n1');
  });

  it('rejects malformed lines', () => {
    expect(parseCardAction('not json')).toBeNull();
    expect(parseCardAction('{"event_id":"e1"}')).toBeNull();
  });
});

function channel(respond: (args: readonly string[], cwd?: string) => { stdout: string; failed?: boolean }, extra: { sleep?: (ms: number, signal: AbortSignal) => Promise<void>; pollIntervalMs?: number } = {}) {
  const { calls, cli } = fakeCli(respond);
  const cursors = new Map<string, string>();
  const warnings: [string, Record<string, unknown>][] = [];
  let now = 1_000_000;
  const instance = new LarkChannel({
    cli,
    ownerId: owner,
    conversations: ['oc_test_dm'],
    replyMark: 'Agent Reply',
    cursors: { get: (k) => cursors.get(k) ?? null, set: (k, v) => { cursors.set(k, v); } },
    now: () => now,
    warn: (name, fields) => { warnings.push([name, fields ?? {}]); },
    ...(extra.sleep === undefined ? {} : { sleep: extra.sleep }),
    ...(extra.pollIntervalMs === undefined ? {} : { pollIntervalMs: extra.pollIntervalMs }),
  });
  return { calls, cursors, warnings, instance, advance: (ms: number) => { now += ms; } };
}

describe('LarkChannel', () => {
  const signal = new AbortController().signal;

  it('replies as the owner with the reply mark, in thread when asked', async () => {
    const t = channel(() => ok({ message_id: 'om_r' }));
    await t.instance.reply({ conversationId: 'oc_test_dm', text: '好的', idempotencyKey: 'k1', signal });
    await t.instance.reply({ conversationId: 'oc_test_dm', text: '好的', replyToMessageId: 'om_1', idempotencyKey: 'k2', signal });
    expect(t.calls[0]?.slice(0, 6)).toEqual(['im', '+messages-send', '--as', 'user', '--chat-id', 'oc_test_dm']);
    expect(t.calls[1]?.slice(0, 6)).toEqual(['im', '+messages-reply', '--as', 'user', '--message-id', 'om_1']);
    expect(t.calls[0]?.join(' ')).toContain('Agent Reply');
    expect(t.calls[0]).toContain('k1');
    await t.instance.reply({ conversationId: 'oc_test_dm', text: '好的', mentions: ['ou_test_a'], idempotencyKey: 'k3', signal });
    expect(t.calls[2]?.join(' ')).toContain('<at id=ou_test_a></at>');
  });

  it('adds and removes a reaction as the owner', async () => {
    const t = channel(() => ok({ reaction_id: 'rx1' }));
    await expect(t.instance.addReaction({ messageId: 'om_1', emoji: 'Get', signal })).resolves.toEqual({ reactionId: 'rx1' });
    expect(t.calls[0]).toEqual(['api', 'POST', '/open-apis/im/v1/messages/om_1/reactions', '--as', 'user', '--data', JSON.stringify({ reaction_type: { emoji_type: 'Get' } }), '--format', 'json']);
    await t.instance.removeReaction({ messageId: 'om_1', reactionId: 'rx1', signal });
    expect(t.calls[1]).toEqual(['api', 'DELETE', '/open-apis/im/v1/messages/om_1/reactions/rx1', '--as', 'user', '--format', 'json']);
  });

  it('sends a file under a message as the owner, from a private temporary directory by a relative path', async () => {
    const seen: { cwd: string | undefined; file: string | null }[] = [];
    const t = channel((args, cwd) => {
      const name = args[args.indexOf('--file') + 1] ?? '';
      seen.push({ cwd, file: cwd === undefined ? null : readFileSync(join(cwd, name), 'utf8') });
      return ok({ message_id: 'om_f' });
    });
    await expect(t.instance.sendFile({ conversationId: 'oc_test_dm', afterMessageId: 'om_r', inThread: true, name: 'file_埋点.csv', data: Buffer.from('a,b'), idempotencyKey: 'k-f1', signal }))
      .resolves.toEqual({ messageId: 'om_f' });
    expect(t.calls[0]).toEqual(['im', '+messages-reply', '--as', 'user', '--message-id', 'om_r', '--reply-in-thread', '--file', './file_埋点.csv', '--idempotency-key', 'k-f1', '--format', 'json']);
    expect(seen[0]?.file).toBe('a,b');
    // The temporary directory is gone afterwards.
    expect(existsSync(seen[0]?.cwd ?? '/')).toBe(false);
    await t.instance.sendFile({ conversationId: 'oc_test_dm', afterMessageId: 'om_r', inThread: false, name: 'a.csv', data: Buffer.from('a'), idempotencyKey: 'k-f2', signal });
    expect(t.calls[1]).not.toContain('--reply-in-thread');
  });

  it('refuses a file over Lark\'s 30 MB limit without calling Lark, and a platform refusal is a definite no', async () => {
    const t = channel(() => ({ stdout: JSON.stringify({ ok: false, error: { type: 'api_error', code: 234006, message: 'file too large' } }), failed: true }));
    await expect(t.instance.sendFile({ conversationId: 'oc_test_dm', afterMessageId: 'om_r', inThread: false, name: 'big.zip', data: Buffer.alloc(30 * 1024 * 1024 + 1), idempotencyKey: 'k', signal }))
      .rejects.toBeInstanceOf(DeliveryRejectedError);
    expect(t.calls).toEqual([]);
    await expect(t.instance.sendFile({ conversationId: 'oc_test_dm', afterMessageId: 'om_r', inThread: false, name: 'a.csv', data: Buffer.from('a'), idempotencyKey: 'k', signal }))
      .rejects.toBeInstanceOf(DeliveryRejectedError);
  });

  it('sends the owner a file as the bot in their private chat', async () => {
    const t = channel(() => ok({ message_id: 'om_of' }));
    await t.instance.sendOwnerFile({ name: 'a.csv', data: Buffer.from('a'), idempotencyKey: 'k-o1', signal });
    expect(t.calls[0]).toEqual(['im', '+messages-send', '--as', 'bot', '--user-id', owner, '--file', './a.csv', '--idempotency-key', 'k-o1', '--format', 'json']);
  });

  it('adds --reply-in-thread for thread replies', async () => {
    const t = channel(() => ok({ message_id: 'om_r' }));
    await t.instance.reply({ conversationId: 'oc_test_dm', text: '好的', replyToMessageId: 'om_1', inThread: true, idempotencyKey: 'k', signal });
    expect(t.calls[0]).toContain('--reply-in-thread');
  });

  it('follows threads seen on the chat timeline and polls their replies', async () => {
    const thread = { message_id: 'om_root', chat_id: 'oc_test_dm', msg_type: 'text', create_time: '999000', thread_id: 'omt_test_1', sender: { id: 'ou_test_a' }, body: { content: '{"text":"root"}' } };
    const replyItem = { message_id: 'om_in_thread', chat_id: 'oc_test_dm', msg_type: 'text', create_time: '999500', thread_id: 'omt_test_1', sender: { id: 'ou_test_b' }, body: { content: '{"text":"in thread"}' } };
    const old = { ...replyItem, message_id: 'om_old', create_time: '1' };
    const t = channel((args) => {
      const params = args.includes('--params') ? JSON.parse(args[args.indexOf('--params') + 1] ?? '{}') as Record<string, string> : {};
      if (params.container_id_type === 'chat') return ok({ items: [thread], has_more: false });
      if (params.container_id_type === 'thread') return ok({ items: [replyItem, old], has_more: true, page_token: 'p2' });
      return ok({ user: { name: '同事' } });
    });
    const controller = new AbortController();
    const iterator = t.instance.events(controller.signal)[Symbol.asyncIterator]();
    const first = await iterator.next();
    const second = await iterator.next();
    controller.abort();
    expect([first.value, second.value].map((event) => (event as { message: { id: string } }).message.id)).toEqual(['om_root', 'om_in_thread']);
    const threadCall = t.calls.find((call) => call.join(' ').includes('"container_id_type":"thread"'));
    expect(threadCall?.join(' ')).not.toContain('start_time');
    expect(t.calls.filter((call) => call.join(' ').includes('"container_id_type":"thread"'))).toHaveLength(1);
  });

  it('finds @me replies in topics it does not follow by searching, at most once per interval', async () => {
    const now = 10_000_000;
    const inThread = { message_id: 'om_at_me', chat_id: 'oc_test_group', msg_type: 'text', create_time: '9500000', thread_id: 'omt_test_9', sender: { id: 'ou_test_a' }, body: { content: '{"text":"@_user_1 看下"}' }, mentions: [{ key: '@_user_1', id: owner, name: '主人' }] };
    const { cli, calls } = fakeCli((args) => {
      if (args.includes('+messages-search')) {
        return ok({ messages: [
          { message_id: 'om_at_me', chat_id: 'oc_test_group', thread_id: 'omt_test_9', create_time: '2026-01-01 10:00' },
          { message_id: 'om_elsewhere', chat_id: 'oc_test_other', thread_id: 'omt_test_other' },
          { message_id: 'om_top_level', chat_id: 'oc_test_group' },
        ], has_more: false });
      }
      const params = args.includes('--params') ? JSON.parse(args[args.indexOf('--params') + 1] ?? '{}') as Record<string, string> : {};
      if (params.container_id === 'omt_test_9') return ok({ items: [inThread], has_more: false });
      return ok({ items: [], has_more: false });
    });
    const cursors = new Map([['lark.cursor.at_me', '9000000']]);
    const controller = new AbortController();
    let cycles = 0;
    const instance = new LarkChannel({
      cli,
      ownerId: owner,
      conversations: ['oc_test_group'],
      replyMark: 'Agent Reply',
      cursors: { get: (k) => cursors.get(k) ?? null, set: (k, v) => { cursors.set(k, v); } },
      now: () => now,
      warn: () => {},
      initialLookbackMs: 60_000,
      atMeSearch: { conversationIds: ['oc_test_group'], intervalMs: 60_000 },
      sleep: async () => {
        cycles += 1;
        if (cycles >= 3) controller.abort();
      },
    });
    const first = await instance.events(controller.signal)[Symbol.asyncIterator]().next();
    expect((first.value as { message: { id: string } }).message.id).toBe('om_at_me');
    await new Promise((resolve) => setTimeout(resolve, 0));
    const searches = calls.filter((call) => call.includes('+messages-search'));
    expect(searches).toHaveLength(1);
    const search = searches[0] ?? [];
    expect(search.slice(0, 4)).toEqual(['im', '+messages-search', '--as', 'user']);
    expect(search).toContain('--is-at-me');
    expect(search[search.indexOf('--chat-id') + 1]).toBe('oc_test_group');
    const start = search[search.indexOf('--start') + 1] ?? '';
    expect(start).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/u);
    expect(Date.parse(start)).toBe(9_000_000 - 120_000);
    expect(calls.some((call) => call.join(' ').includes('omt_test_other'))).toBe(false);
    expect(cursors.get('lark.cursor.at_me')).toBe(String(now));
  });

  it('keeps the search cursor when the search fails, and warns once per distinct error', async () => {
    const { cli } = fakeCli((args) => (args.includes('+messages-search')
      ? { stdout: JSON.stringify({ ok: false, error: { type: 'api_error', code: 99991672, message: 'no permission' } }), failed: true }
      : ok({ items: [], has_more: false })));
    const cursors = new Map([['lark.cursor.at_me', '9000000']]);
    const warnings: string[] = [];
    const controller = new AbortController();
    let now = 10_000_000;
    let cycles = 0;
    const instance = new LarkChannel({
      cli,
      ownerId: owner,
      conversations: ['oc_test_group'],
      replyMark: 'Agent Reply',
      cursors: { get: (k) => cursors.get(k) ?? null, set: (k, v) => { cursors.set(k, v); } },
      now: () => now,
      warn: (event) => warnings.push(event),
      atMeSearch: { conversationIds: ['oc_test_group'], intervalMs: 60_000 },
      sleep: async () => {
        cycles += 1;
        now += 60_000;
        if (cycles >= 3) controller.abort();
      },
    });
    const iterator = instance.events(controller.signal)[Symbol.asyncIterator]();
    await iterator.next();
    expect(cursors.get('lark.cursor.at_me')).toBe('9000000');
    expect(warnings.filter((event) => event === 'lark.at_me_search_failed')).toHaveLength(1);
  });

  it('expands merged forwards from lark-cli rendering, which names senders in other chats', async () => {
    const merged = { message_id: 'om_merge', chat_id: 'oc_test_dm', msg_type: 'merge_forward', create_time: '1000', sender: { id: 'ou_test_a', sender_type: 'user' }, body: { content: 'Merged and Forwarded Message' } };
    const t = channel((args) => {
      if (args.includes('+messages-mget') && args.includes('om_merge')) {
        return ok({ messages: [{ message_id: 'om_merge', msg_type: 'merge_forward', content: '<forwarded_messages>\n[2026-01-01T09:00:00+08:00] 同事乙:\n    # 标题\n\n    正文\n[2026-01-01T09:01:00+08:00] 同事乙:\n    后面有事情需要你弄\n</forwarded_messages>' }] });
      }
      if (args.includes('/open-apis/im/v1/messages')) return ok({ items: [merged], has_more: false });
      return ok({ user: { name: '同事甲' } });
    });
    const [message] = await t.instance.history({ conversationId: 'oc_test_dm', sinceMs: 0, signal });
    expect(message?.text).toBe('[合并转发]\n[2026-01-01T09:00:00+08:00] 同事乙:\n# 标题\n\n正文\n[2026-01-01T09:01:00+08:00] 同事乙:\n后面有事情需要你弄');
  });

  it('falls back to the child messages when lark-cli cannot render a merged forward', async () => {
    const merged = { message_id: 'om_merge', chat_id: 'oc_test_dm', msg_type: 'merge_forward', create_time: '1000', sender: { id: 'ou_test_a', sender_type: 'user' }, body: { content: 'Merged and Forwarded Message' } };
    const t = channel((args) => {
      if (args.includes('/open-apis/im/v1/messages/om_merge')) {
        return ok({ items: [
          merged,
          { message_id: 'om_c1', upper_message_id: 'om_merge', chat_id: 'oc_test_x', msg_type: 'text', create_time: '900', sender: { id: 'ou_test_b', sender_type: 'user' }, body: { content: '{"text":"压缩那个你先交给主人"}' } },
          { message_id: 'om_c2', upper_message_id: 'om_merge', chat_id: 'oc_test_x', msg_type: 'post', create_time: '901', sender: { id: 'ou_test_b', sender_type: 'user' }, body: { content: '{"title":"","content":[[{"tag":"text","text":"后面有事情需要你弄"}]]}' } },
        ] });
      }
      if (args.includes('/open-apis/im/v1/messages')) return ok({ items: [merged], has_more: false });
      if (args.includes('/open-apis/contact/v3/users/ou_test_b')) return ok({ user: { name: '同事乙' } });
      return ok({ user: { name: '同事甲' } });
    });
    const [message] = await t.instance.history({ conversationId: 'oc_test_dm', sinceMs: 0, signal });
    expect(message?.text).toBe('[合并转发]\n同事乙：压缩那个你先交给主人\n同事乙：后面有事情需要你弄');
  });

  it('appends the quoted message to replies, once per parent, but not to plain thread replies', async () => {
    const items = [
      { message_id: 'om_reply', chat_id: 'oc_test_dm', msg_type: 'text', create_time: '1000', parent_id: 'om_parent', root_id: 'om_parent', sender: { id: 'ou_test_a', sender_type: 'user' }, body: { content: '{"text":"你看看这个"}' } },
      { message_id: 'om_thread', chat_id: 'oc_test_dm', msg_type: 'text', create_time: '1001', parent_id: 'om_root', root_id: 'om_root', thread_id: 'omt_test_1', sender: { id: 'ou_test_a', sender_type: 'user' }, body: { content: '{"text":"话题里的回复"}' } },
      { message_id: 'om_lost', chat_id: 'oc_test_dm', msg_type: 'text', create_time: '1002', parent_id: 'om_gone', sender: { id: 'ou_test_a', sender_type: 'user' }, body: { content: '{"text":"那条呢"}' } },
    ];
    const t = channel((args) => {
      if (args.includes('/open-apis/im/v1/messages/om_parent')) {
        return ok({ items: [{ message_id: 'om_parent', chat_id: 'oc_test_dm', msg_type: 'text', create_time: '500', sender: { id: owner, sender_type: 'user' }, body: { content: '{"text":"线上 500 的问题"}' } }] });
      }
      if (args.includes('/open-apis/im/v1/messages/om_gone')) return { stdout: JSON.stringify({ ok: false, error: { type: 'api_error', code: 230011, message: 'message recalled' } }), failed: true };
      if (args.includes('/open-apis/im/v1/messages')) return ok({ items, has_more: false });
      return ok({ user: { name: '同事甲' } });
    });
    const first = await t.instance.history({ conversationId: 'oc_test_dm', sinceMs: 0, signal });
    expect(first.map((m) => m.text)).toEqual(['你看看这个\n[引用 主人 的消息] 线上 500 的问题', '话题里的回复', '那条呢']);
    await t.instance.history({ conversationId: 'oc_test_dm', sinceMs: 0, signal });
    expect(t.calls.filter((call) => call.includes('/open-apis/im/v1/messages/om_parent'))).toHaveLength(1);
    expect(t.calls.filter((call) => call.includes('/open-apis/im/v1/messages/om_gone'))).toHaveLength(1);
    expect(t.calls.some((call) => call.includes('/open-apis/im/v1/messages/om_root'))).toBe(false);
  });

  it('names senders from mentions and a batched mget, and takes rendered text for unreadable cards', async () => {
    const t = channel((args) => {
      if (args.includes('/open-apis/im/v1/messages')) {
        return ok({ items: [
          { message_id: 'om_1', chat_id: 'oc_test_dm', msg_type: 'interactive', create_time: '1000', sender: { id: 'ou_test_sammy', sender_type: 'user' }, body: { content: '{}' } },
          { message_id: 'om_2', chat_id: 'oc_test_dm', msg_type: 'text', create_time: '1001', sender: { id: 'ou_test_sammy', sender_type: 'user' }, body: { content: '{"text":"@_user_1 好"}' }, mentions: [{ key: '@_user_1', id: 'ou_test_c', name: '同事丙' }] },
          { message_id: 'om_3', chat_id: 'oc_test_dm', msg_type: 'text', create_time: '1002', sender: { id: 'ou_test_c', sender_type: 'user' }, body: { content: '{"text":"收到"}' } },
        ], has_more: false });
      }
      if (args.includes('+messages-mget')) {
        return ok({ messages: [{ message_id: 'om_1', sender: { name: 'Sammy Shi' }, content: '@同事丙(ou_test_c0000001) PR #929 验收范围：只验收登录模块' }] });
      }
      return { stdout: '{"ok":false,"error":{"code":99991672,"message":"no permission"}}', failed: true };
    });
    const messages = await t.instance.history({ conversationId: 'oc_test_dm', sinceMs: 0, signal });
    expect(messages.map((m) => m.senderName)).toEqual(['Sammy Shi', 'Sammy Shi', '同事丙']);
    expect(messages[0]?.text).toBe('[卡片] @同事丙(ou_test_c0000001) PR #929 验收范围：只验收登录模块');
    // The richer rendering's @s count too.
    expect(messages[0]?.mentions).toEqual([{ id: 'ou_test_c0000001', name: '同事丙' }]);
    const mget = t.calls.find((call) => call.includes('+messages-mget'));
    expect(mget?.[mget.indexOf('--message-ids') + 1]).toBe('om_1');
    expect(t.calls.filter((call) => call.join(' ').includes('/open-apis/contact/'))).toEqual([]);
  });

  it('prefers the richer mget rendering for cards and logs the shape of cards it still cannot read', async () => {
    const warnings: [string, Record<string, unknown>][] = [];
    const { cli } = fakeCli((args) => {
      if (args.includes('/open-apis/im/v1/messages')) {
        return ok({ items: [
          { message_id: 'om_rich', chat_id: 'oc_test_dm', msg_type: 'interactive', create_time: '1000', sender: { id: 'ou_test_a', sender_type: 'user' }, body: { content: JSON.stringify({ elements: [[{ tag: 'img', image_key: 'img_x' }], [{ tag: 'text', text: '简述' }]] }) } },
          { message_id: 'om_dark', chat_id: 'oc_test_dm', msg_type: 'interactive', create_time: '1001', sender: { id: 'ou_test_a', sender_type: 'user' }, body: { content: JSON.stringify({ mystery: { payload: 'secret words' } }) } },
        ], has_more: false });
      }
      if (args.includes('+messages-mget')) {
        return ok({ messages: [
          { message_id: 'om_rich', sender: { name: '同事甲' }, content: '简述\n完整的卡片正文，包括使用规范' },
          { message_id: 'om_dark', sender: { name: '同事甲' }, content: '' },
        ] });
      }
      return { stdout: '', failed: true };
    });
    const instance = new LarkChannel({
      cli, ownerId: owner, conversations: ['oc_test_dm'], replyMark: 'Agent Reply',
      cursors: { get: () => null, set: () => {} }, now: () => 1_000_000,
      warn: (event, data) => warnings.push([event, data ?? {}]),
    });
    const messages = await instance.history({ conversationId: 'oc_test_dm', sinceMs: 0, signal });
    expect(messages[0]?.text).toBe('[卡片] 简述\n完整的卡片正文，包括使用规范');
    expect(messages[1]?.text).toBe('[卡片消息]');
    const unreadable = warnings.find(([event]) => event === 'lark.card_unreadable');
    expect(unreadable?.[1]).toEqual({ messageType: 'interactive', shape: '{mystery:{payload:<12>}}' });
    expect(JSON.stringify(warnings)).not.toContain('secret words');
  });

  it('discovers recently active private chats and polls them', async () => {
    const { calls, cli } = fakeCli((args) => {
      if (args.includes('+chat-list')) {
        return ok({ items: [
          { chat_id: 'oc_test_new', name: '', chat_mode: 'p2p', p2p_target_type: 'user', p2p_target_id: 'ou_test_b', chat_status: 'normal' },
          { chat_id: 'oc_test_bot', name: 'Some Bot', chat_mode: 'p2p', p2p_target_type: 'bot' },
          { chat_id: 'oc_test_gone', name: 'x', chat_mode: 'p2p', p2p_target_type: 'user', chat_status: 'dissolved' },
          { chat_id: 'oc_test_family', name: '家人', chat_mode: 'p2p', p2p_target_type: 'user', chat_status: 'normal' },
        ] });
      }
      const params = args.includes('--params') ? JSON.parse(args[args.indexOf('--params') + 1] ?? '{}') as Record<string, string> : {};
      if (params.container_id === 'oc_test_new') {
        return ok({ items: [{ message_id: 'om_p2p', chat_id: 'oc_test_new', msg_type: 'text', create_time: '1000000', sender: { id: 'ou_test_b' }, body: { content: '{"text":"在吗"}' } }], has_more: false });
      }
      if (args.some((arg) => arg.startsWith('/open-apis/contact/'))) return ok({ user: { name: '同事乙' } });
      return ok({ items: [], has_more: false });
    });
    const discovered: [string, string][] = [];
    const instance = new LarkChannel({
      cli,
      ownerId: owner,
      conversations: [],
      replyMark: 'Agent Reply',
      cursors: { get: () => null, set: () => {} },
      now: () => 1_000_000,
      warn: () => {},
      allP2p: { onDiscovered: (id, name) => { discovered.push([id, name]); return id !== 'oc_test_family'; } },
    });
    const controller = new AbortController();
    const first = await instance.events(controller.signal)[Symbol.asyncIterator]().next();
    controller.abort();
    expect(discovered).toEqual([['oc_test_new', '与同事乙的私聊'], ['oc_test_family', '与家人的私聊']]);
    expect((first.value as { message: { id: string } }).message.id).toBe('om_p2p');
    const listCall = calls.find((call) => call.includes('+chat-list'));
    expect(listCall).toEqual(['im', '+chat-list', '--as', 'user', '--types', 'p2p', '--sort', 'active_time', '--page-size', '8', '--format', 'json']);
    expect(calls.some((call) => call.join(' ').includes('oc_test_family') && call.includes('/open-apis/im/v1/messages'))).toBe(false);
  });

  it('looks up real chat names for unnamed conversations, retrying only network failures', async () => {
    const chats: Record<string, () => { stdout: string; failed?: boolean }> = {
      oc_test_group: () => ok({ name: '测试群', chat_mode: 'group' }),
      oc_test_denied: () => ({ stdout: JSON.stringify({ ok: false, error: { type: 'api_error', code: 232011, message: 'not in chat' } }), failed: true }),
      oc_test_flaky: () => ({ stdout: JSON.stringify({ ok: false, error: { type: 'network', message: 'EOF' } }), failed: true }),
    };
    const { cli, calls } = fakeCli((args) => {
      const path = args.find((arg) => arg.startsWith('/open-apis/im/v1/chats/'));
      if (path !== undefined) return chats[decodeURIComponent(path.split('/').pop() ?? '')]?.() ?? ok({});
      return ok({ items: [], has_more: false });
    });
    const named: [string, string][] = [];
    const warnings: string[] = [];
    const controller = new AbortController();
    let cycles = 0;
    const instance = new LarkChannel({
      cli,
      ownerId: owner,
      conversations: ['oc_test_group', 'oc_test_denied', 'oc_test_flaky'],
      replyMark: 'Agent Reply',
      cursors: { get: () => null, set: () => {} },
      now: () => 1_000_000,
      warn: (event) => warnings.push(event),
      unnamed: { conversationIds: ['oc_test_group', 'oc_test_denied', 'oc_test_flaky'], onNamed: (id, name) => named.push([id, name]) },
      sleep: async (_ms, sleepSignal) => {
        cycles += 1;
        if (cycles === 1) chats.oc_test_flaky = () => ok({ name: '恢复的群' });
        if (cycles >= 3) {
          controller.abort();
          return;
        }
        if (sleepSignal.aborted) return;
      },
    });
    const iterator = instance.events(controller.signal)[Symbol.asyncIterator]();
    await iterator.next();
    const lookups = (id: string) => calls.filter((call) => call.includes(`/open-apis/im/v1/chats/${id}`));
    expect(named).toEqual([['oc_test_group', '测试群'], ['oc_test_flaky', '恢复的群']]);
    expect(lookups('oc_test_group')).toHaveLength(1);
    expect(lookups('oc_test_denied')).toHaveLength(1);
    expect(lookups('oc_test_flaky')).toHaveLength(2);
    expect(lookups('oc_test_group')[0]).toEqual(['api', 'GET', '/open-apis/im/v1/chats/oc_test_group', '--as', 'user', '--format', 'json']);
    expect(warnings.filter((event) => event === 'lark.chat_name_failed')).toHaveLength(2);
  });

  it('polls conversations added by reconfigure from the next cycle and uses the new reply mark', async () => {
    const { cli, calls } = fakeCli(() => ok({ items: [], has_more: false, message_id: 'om_r' }));
    const controller = new AbortController();
    let cycles = 0;
    const instance = new LarkChannel({
      cli,
      ownerId: owner,
      conversations: ['oc_test_dm'],
      replyMark: 'Agent Reply',
      cursors: { get: () => null, set: () => {} },
      now: () => 1_000_000,
      warn: () => {},
      sleep: async () => {
        cycles += 1;
        if (cycles === 1) instance.reconfigure({ conversations: ['oc_test_group'], replyMark: '助理代回', atMeSearch: { conversationIds: ['oc_test_group'] } });
        if (cycles >= 2) controller.abort();
      },
    });
    await instance.events(controller.signal)[Symbol.asyncIterator]().next();
    const polled = calls
      .filter((call) => call.includes('/open-apis/im/v1/messages'))
      .map((call) => (JSON.parse(call[call.indexOf('--params') + 1] ?? '{}') as { container_id?: string }).container_id);
    expect(polled).toEqual(['oc_test_dm', 'oc_test_group']);
    expect(calls.some((call) => call.includes('+messages-search'))).toBe(true);
    await instance.reply({ conversationId: 'oc_test_group', text: '好的', idempotencyKey: 'k', signal });
    expect(calls.at(-1)?.join(' ')).toContain('助理代回');
  });

  it('reads the owner\'s private chat with the bot as the bot and emits it as owner messages', async () => {
    const controller = new AbortController();
    const calls: string[][] = [];
    const cursors = new Map<string, string>();
    const ownerLine = JSON.stringify({ chat_id: 'oc_test_owner_bot', chat_type: 'p2p', sender_id: owner, sender_type: 'user', message_id: 'om_o1', create_time: '1000000' });
    const strangerLine = JSON.stringify({ chat_id: 'oc_test_stranger', chat_type: 'p2p', sender_id: 'ou_test_stranger', sender_type: 'user', message_id: 'om_s1', create_time: '1000000' });
    const cli = new LarkCli({
      path: 'lark-cli',
      exec: async (_file, args) => {
        calls.push([...args]);
        const params = args.includes('--params') ? JSON.parse(args[args.indexOf('--params') + 1] ?? '{}') as Record<string, string> : {};
        if (params.container_id === 'oc_test_owner_bot') {
          return { stdout: JSON.stringify({ ok: true, data: { has_more: false, items: [
            { message_id: 'om_o1', chat_id: 'oc_test_owner_bot', msg_type: 'text', create_time: '999000', sender: { id: owner, sender_type: 'user' }, body: { content: '{"text":"测试群在聊什么？"}' } },
            { message_id: 'om_card', chat_id: 'oc_test_owner_bot', msg_type: 'interactive', create_time: '999500', sender: { id: 'cli_test_jarvis', sender_type: 'app' }, body: { content: '{}' } },
          ] } }), failed: false, reason: '' };
        }
        return { stdout: JSON.stringify({ ok: true, data: { items: [], has_more: false, messages: [] } }), failed: false, reason: '' };
      },
      spawn: async function* (_file, args) {
        if (args[2] === 'im.message.receive_v1') yield* [strangerLine, ownerLine];
        await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
      },
    });
    let cycles = 0;
    const instance = new LarkChannel({
      cli,
      ownerId: owner,
      conversations: [],
      replyMark: 'Agent Reply',
      cursors: { get: (k) => cursors.get(k) ?? null, set: (k, v) => { cursors.set(k, v); } },
      now: () => 1_000_000,
      warn: () => {},
      sleep: async (_ms, sleepSignal) => {
        cycles += 1;
        if (cycles >= 3) {
          controller.abort();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (sleepSignal.aborted) return;
      },
    });
    const events: { type: string; message?: { id: string } }[] = [];
    for await (const event of instance.events(controller.signal)) events.push(event as never);
    expect(cursors.get('lark.owner_chat')).toBe('oc_test_owner_bot');
    expect(events.filter((event) => event.type === 'owner_message').map((event) => event.message?.id)).toEqual(['om_o1', 'om_card']);
    const ownerPolls = calls.filter((call) => call.join(' ').includes('oc_test_owner_bot'));
    expect(ownerPolls.length).toBeGreaterThan(0);
    // As the owner (a member of that chat): the bot identity would need a new tenant token on every poll.
    expect(ownerPolls.every((call) => call[call.indexOf('--as') + 1] === 'user')).toBe(true);
    expect(calls.some((call) => call.join(' ').includes('oc_test_stranger'))).toBe(false);
  });

  it('polls the bot chat at most once per owner poll interval unless an event wakes it', async () => {
    const controller = new AbortController();
    const calls: string[][] = [];
    let now = 1_000_000;
    const cursors = new Map([['lark.owner_chat', 'oc_test_owner_bot']]);
    const cli = new LarkCli({
      path: 'lark-cli',
      exec: async (_file, args) => {
        calls.push([...args]);
        return { stdout: JSON.stringify({ ok: true, data: { items: [], has_more: false } }), failed: false, reason: '' };
      },
      spawn: async function* () {
        await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
      },
    });
    let cycles = 0;
    const instance = new LarkChannel({
      cli,
      ownerId: owner,
      conversations: [],
      replyMark: 'Agent Reply',
      cursors: { get: (k) => cursors.get(k) ?? null, set: (k, v) => { cursors.set(k, v); } },
      now: () => now,
      warn: () => {},
      ownerPollIntervalMs: 60_000,
      sleep: async () => {
        cycles += 1;
        now += 30_000;
        if (cycles >= 4) controller.abort();
      },
    });
    for await (const event of instance.events(controller.signal)) void event;
    const ownerPolls = calls.filter((call) => call.join(' ').includes('oc_test_owner_bot'));
    // Cycles at 0 s, 30 s, 60 s, 90 s: the bot chat is read at 0 s and 60 s only.
    expect(ownerPolls).toHaveLength(2);
  });

  it('learns the bot chat from the owner card it sends, and answers the owner there as the bot', async () => {
    const t = channel(() => ok({ message_id: 'om_x', chat_id: 'oc_test_owner_bot' }));
    await t.instance.sendOwnerCard({ card: { title: 't', tone: 'info', sections: [], buttons: [] }, idempotencyKey: 'k1', signal });
    expect(t.cursors.get('lark.owner_chat')).toBe('oc_test_owner_bot');
    await t.instance.replyToOwner({ text: '@/etc/hosts **飞书（8） **\n- 测试群', replyToMessageId: 'om_o1', idempotencyKey: 'owner-answer-1', signal });
    expect(t.calls.at(-1)).toEqual([
      'im', '+messages-reply', '--as', 'bot', '--message-id', 'om_o1', '--msg-type', 'interactive',
      '--content', JSON.stringify(renderOwnerReplyCard('@/etc/hosts **飞书（8） **\n- 测试群')), '--idempotency-key', 'owner-answer-1', '--format', 'json',
    ]);
    expect(JSON.stringify(renderOwnerReplyCard('**飞书（8） **\n- 测试群'))).toContain('**飞书（8）**\\n- 测试群');
  });

  it('streams reactions only when enabled and turns them into reaction events', async () => {
    const run = async (reactions: boolean) => {
      const controller = new AbortController();
      const streams: string[] = [];
      const line = JSON.stringify({ header: { event_id: 'e1' }, event: { message_id: 'om_card', reaction_type: { emoji_type: 'THUMBSUP' }, user_id: { open_id: owner }, operator_type: 'user' } });
      const cli = new LarkCli({
        path: 'lark-cli',
        exec: async () => ({ stdout: JSON.stringify({ ok: true, data: { items: [], has_more: false } }), failed: false, reason: '' }),
        spawn: async function* (_file, args) {
          streams.push(String(args[2]));
          if (args[2] === 'im.message.reaction.created_v1') yield line;
          await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
        },
      });
      const instance = new LarkChannel({
        cli, ownerId: owner, conversations: [], replyMark: 'Agent Reply', cursors: { get: () => null, set: () => {} },
        now: () => 0, warn: () => {}, reactions, pollIntervalMs: 1_000_000,
        sleep: async (_ms, sleepSignal) => { await new Promise((resolve) => { setTimeout(resolve, 20); sleepSignal.addEventListener('abort', resolve, { once: true }); }); },
      });
      const events: unknown[] = [];
      setTimeout(() => controller.abort(), 60);
      for await (const event of instance.events(controller.signal)) events.push(event);
      return { streams, events };
    };
    const off = await run(false);
    expect(off.streams).not.toContain('im.message.reaction.created_v1');
    const on = await run(true);
    expect(on.events).toEqual([{ type: 'reaction', reaction: { eventId: 'e1', messageId: 'om_card', operatorId: owner, emoji: 'THUMBSUP' } }]);
  });

  it('backs off reconnecting a failing event stream and logs the reason with the next delay', async () => {
    const delays: number[] = [];
    const warnings: Record<string, unknown>[] = [];
    const controller = new AbortController();
    let streams = 0;
    const cli = new LarkCli({
      path: 'lark-cli',
      exec: async () => ({ stdout: JSON.stringify({ ok: true, data: { items: [], has_more: false } }), failed: false, reason: '' }),
      spawn: async function* (_file, args) {
        if (args[2] !== 'im.message.receive_v1') {
          await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
          return;
        }
        streams += 1;
        yield* [];
        throw new Error('stream exited unexpectedly (code 1): missing scope');
      },
    });
    const instance = new LarkChannel({
      cli,
      ownerId: owner,
      conversations: [],
      replyMark: 'Agent Reply',
      cursors: { get: () => null, set: () => {} },
      now: () => 0,
      warn: (event, data) => { if (event === 'lark.stream_failed') warnings.push(data ?? {}); },
      reconnectMs: 5_000,
      maxReconnectMs: 20_000,
      pollIntervalMs: 1_000_000,
      sleep: async (ms, signal) => {
        if (ms !== 1_000_000) delays.push(ms);
        if (delays.length >= 5) controller.abort();
        await Promise.resolve();
        if (ms === 1_000_000) await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      },
    });
    const iterator = instance.events(controller.signal)[Symbol.asyncIterator]();
    void iterator.next();
    await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
    expect(delays.slice(0, 5)).toEqual([5_000, 10_000, 20_000, 20_000, 20_000]);
    expect(warnings[0]).toMatchObject({ stream: 'im.message.receive_v1', retryInSeconds: 5, error: expect.stringContaining('missing scope') });
    expect(streams).toBeGreaterThanOrEqual(5);
  });

  it('treats a network failure during a reply as uncertain, not as a refusal', async () => {
    const t = channel(() => ({ stdout: JSON.stringify({ ok: false, error: { type: 'network', message: 'EOF' } }), failed: true }));
    const attempt = t.instance.reply({ conversationId: 'oc_test_dm', text: 'x', idempotencyKey: 'k', signal });
    await expect(attempt).rejects.toBeInstanceOf(LarkTransportError);
    await expect(attempt).rejects.not.toBeInstanceOf(DeliveryRejectedError);
  });

  it('reads the bot chat as the bot while the user login is lost, and records when the login was lost until it works again', async () => {
    let loginLost = true;
    const lost = { stdout: JSON.stringify({ ok: false, error: { type: 'authentication', message: 'need_user_authorization (user: ou_test_owner)' } }), failed: true };
    const { cli, calls } = fakeCli((args) => (loginLost && args.includes('user') ? lost : ok({ items: [], has_more: false })));
    let now = 1_000_000;
    const cursors = new Map([['lark.owner_chat', 'oc_test_owner_bot']]);
    const controller = new AbortController();
    let cycles = 0;
    const instance = new LarkChannel({
      cli, ownerId: owner, conversations: ['oc_test_a'], replyMark: 'Agent Reply',
      cursors: { get: (k) => cursors.get(k) ?? null, set: (k, v) => { cursors.set(k, v); } }, now: () => now,
      warn: () => {},
      ownerPollIntervalMs: 1,
      sleep: async () => {
        cycles += 1;
        if (cycles === 1) {
          expect(cursors.get('lark.auth_failed_at')).toBe('1000000');
          const ownerCalls = calls.filter((call) => call.join(' ').includes('oc_test_owner_bot'));
          expect(ownerCalls.map((call) => call[call.indexOf('--as') + 1])).toEqual(['user', 'bot']);
          expect(cursors.has('lark.cursor.owner.oc_test_owner_bot')).toBe(true);
          loginLost = false;
        }
        now += 30_000;
        if (cycles >= 2) controller.abort();
      },
    });
    for await (const event of instance.events(controller.signal)) void event;
    expect(cursors.get('lark.auth_failed_at')).toBe('');
  });

  it('logs one poll warning per cycle and keeps the cursor of failed conversations', async () => {
    const warnings: Record<string, unknown>[] = [];
    const { cli } = fakeCli((args) => (args.join(' ').includes('oc_test_b')
      ? { stdout: JSON.stringify({ ok: false, error: { type: 'network', message: 'EOF' } }), failed: true }
      : ok({ items: [], has_more: false })));
    const cursors = new Map<string, string>();
    const controller = new AbortController();
    const instance = new LarkChannel({
      cli, ownerId: owner, conversations: ['oc_test_a', 'oc_test_b', 'oc_test_c'], replyMark: 'Agent Reply',
      cursors: { get: (k) => cursors.get(k) ?? null, set: (k, v) => { cursors.set(k, v); } }, now: () => 1_000_000,
      warn: (event, data) => { if (event === 'lark.poll_failed') { warnings.push(data ?? {}); controller.abort(); } },
      sleep: async (_ms, s2) => { await new Promise((resolve) => s2.addEventListener('abort', resolve, { once: true })); },
    });
    void instance.events(controller.signal)[Symbol.asyncIterator]().next();
    await new Promise((resolve) => controller.signal.addEventListener('abort', resolve, { once: true }));
    expect(warnings).toEqual([{ failed: 1, of: 3, error: 'lark network: EOF' }]);
    expect(cursors.has('lark.cursor.oc_test_b')).toBe(false);
    expect(cursors.has('lark.cursor.oc_test_a')).toBe(true);
  });

  it('reports API refusals as definite delivery failures', async () => {
    const t = channel(() => ({ stdout: '{"ok":false,"error":{"code":1}}', failed: true }));
    await expect(t.instance.reply({ conversationId: 'oc_test_dm', text: 'x', idempotencyKey: 'k', signal }))
      .rejects.toBeInstanceOf(DeliveryRejectedError);
  });

  it('says so distinctly when a card is too old for Lark to edit', async () => {
    const expired = { stdout: '{"ok":false,"error":{"type":"api","code":230031,"message":"lark api 230031: Message has expired when updating message"}}', failed: true };
    const t = channel(() => expired);
    await expect(t.instance.updateOwnerCard({ messageId: 'om_c', card: { title: 't', tone: 'info', sections: [], buttons: [] }, signal })).rejects.toBeInstanceOf(OwnerCardExpiredError);
  });

  it('retries bot calls the platform rate-limits (it did nothing), with backoff, and gives up after three tries', async () => {
    let attempts = 0;
    const waits: number[] = [];
    const limited = { stdout: '{"ok":false,"error":{"type":"api","code":429,"message":"TAT endpoint rate limited (HTTP 429)"}}', failed: true };
    const t = channel(() => (attempts += 1) < 3 ? limited : ok({ message_id: 'om_c' }), { sleep: async (ms: number) => { waits.push(ms); } });
    await expect(t.instance.sendOwnerCard({ card: { title: 't', tone: 'info', sections: [], buttons: [] }, idempotencyKey: 'k', signal })).resolves.toMatchObject({ messageId: 'om_c' });
    expect(attempts).toBe(3);
    expect(waits).toEqual([2_000, 6_000]);

    attempts = 0;
    const always = channel(() => { attempts += 1; return limited; }, { sleep: async () => {} });
    await expect(always.instance.updateOwnerCard({ messageId: 'om_c', card: { title: 't', tone: 'info', sections: [], buttons: [] }, signal })).rejects.toThrow(/429/u);
    expect(attempts).toBe(3);

    attempts = 0;
    const refused = channel(() => { attempts += 1; return { stdout: '{"ok":false,"error":{"type":"api","code":230002,"message":"no permission"}}', failed: true }; }, { sleep: async () => {} });
    await expect(refused.instance.sendOwnerCard({ card: { title: 't', tone: 'info', sections: [], buttons: [] }, idempotencyKey: 'k', signal })).rejects.toThrow();
    expect(attempts).toBe(1);
  });

  it('searches the owner\'s visible group chats by name, as the owner, keeping live ones', async () => {
    const t = channel(() => ok({ items: [
      { chat_id: 'oc_test_p1', name: '项目一群', chat_status: 'normal' },
      { chat_id: 'oc_test_old', name: '项目旧群', chat_status: 'dissolved' },
      { chat_id: '', name: '坏数据' },
      { chat_id: 'oc_test_p2', name: '项目二群' },
    ] }));
    expect(await t.instance.searchGroups({ query: '项目', signal })).toEqual([{ id: 'oc_test_p1', name: '项目一群' }, { id: 'oc_test_p2', name: '项目二群' }]);
    expect(t.calls[0]).toEqual(['im', '+chat-search', '--as', 'user', '--query', '项目', '--page-size', '10', '--format', 'json']);
  });

  it('downloads a message image as the owner into a scratch directory, returns it as base64 and leaves nothing behind', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    let scratch = '';
    const t = channel((args, cwd) => {
      scratch = cwd ?? '';
      writeFileSync(join(cwd ?? '', `${args[args.indexOf('--output') + 1] ?? 'x'}.png`), png);
      return ok({});
    });
    expect(await t.instance.downloadImage({ messageId: 'om_1', imageKey: 'img_v3_test_a', signal })).toEqual({ mimeType: 'image/png', data: png.toString('base64') });
    expect(t.calls[0]).toEqual(['im', '+messages-resources-download', '--as', 'user', '--message-id', 'om_1', '--file-key', 'img_v3_test_a', '--type', 'image', '--output', 'image', '--format', 'json']);
    expect(scratch).not.toBe('');
    expect(existsSync(scratch)).toBe(false);
  });

  it('refuses images that are too large, not images, or asked for with odd keys', async () => {
    const big = channel((args, cwd) => { writeFileSync(join(cwd ?? '', 'image.jpg'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(6 * 1024 * 1024)])); return ok({}); });
    await expect(big.instance.downloadImage({ messageId: 'om_1', imageKey: 'img_v3_test_a', signal })).rejects.toThrow(/too large/u);
    const html = channel((args, cwd) => { writeFileSync(join(cwd ?? '', 'image'), '<html>'); return ok({}); });
    await expect(html.instance.downloadImage({ messageId: 'om_1', imageKey: 'img_v3_test_a', signal })).rejects.toThrow(/not an image/u);
    const odd = channel(() => ok({}));
    await expect(odd.instance.downloadImage({ messageId: 'om_1', imageKey: '../../etc/passwd', signal })).rejects.toThrow(/invalid/u);
    expect(odd.calls).toEqual([]);
  });

  it('sends owner cards from the bot to the owner', async () => {
    const t = channel(() => ok({ message_id: 'om_c' }));
    await t.instance.sendOwnerCard({ card: { title: 't', tone: 'info', sections: [], buttons: [] }, idempotencyKey: 'k', signal });
    expect(t.calls[0]?.slice(0, 6)).toEqual(['im', '+messages-send', '--as', 'bot', '--user-id', owner]);
  });

  it('reads history as the owner and resolves sender names', async () => {
    const t = channel((args) => args.includes('/open-apis/im/v1/messages')
      ? ok({ items: [{ message_id: 'om_1', chat_id: 'oc_test_dm', msg_type: 'text', create_time: '1000', sender: { id: 'ou_test_colleague' }, body: { content: '{"text":"hi"}' } }], has_more: false })
      : ok({ user: { name: '同事甲' } }));
    const messages = await t.instance.history({ conversationId: 'oc_test_dm', sinceMs: 0, signal });
    expect(messages.map((m) => m.senderName)).toEqual(['同事甲']);
    const params = JSON.parse(t.calls[0]?.[t.calls[0].indexOf('--params') + 1] ?? '{}') as Record<string, string>;
    expect(params).toMatchObject({ container_id_type: 'chat', container_id: 'oc_test_dm', sort_type: 'ByCreateTimeAsc' });
    expect(t.calls[0]?.slice(3, 5)).toEqual(['--as', 'user']);
  });

  it('labels bot senders without a contact lookup', async () => {
    const t = channel((args) => args.includes('/open-apis/im/v1/messages')
      ? ok({ items: [{ message_id: 'om_1', chat_id: 'oc_test_dm', msg_type: 'text', create_time: '1000', sender: { id: 'cli_test_bot', sender_type: 'app' }, body: { content: '{"text":"hi"}' } }], has_more: false })
      : ok({ user: { name: 'x' } }));
    const messages = await t.instance.history({ conversationId: 'oc_test_dm', sinceMs: 0, signal });
    expect(messages[0]).toMatchObject({ senderId: 'cli_test_bot', senderIsBot: true, senderName: '机器人' });
    expect(t.calls).toHaveLength(1);
  });

  it('polls with an overlapping window and advances the cursor', async () => {
    const t = channel(() => ok({ items: [], has_more: false }));
    const controller = new AbortController();
    const iterator = t.instance.events(controller.signal)[Symbol.asyncIterator]();
    void iterator.next();
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const poll = t.calls.find((call) => call.includes('/open-apis/im/v1/messages'));
    const params = JSON.parse(poll?.[poll.indexOf('--params') + 1] ?? '{}') as Record<string, string>;
    expect(Number(params.start_time)).toBe(Math.floor((1_000_000 - 600_000 - 120_000) / 1000));
    expect(t.cursors.get('lark.cursor.oc_test_dm')).toBe('1000000');
  });
});

describe('nodeSpawn', () => {
  it('says why a stream died, from the tail of its stderr', async () => {
    const script = "console.error('checking preconditions'); console.error('missing scope: im:message.p2p_msg:readonly'); process.exit(1)";
    const lines = nodeSpawn(process.execPath, ['-e', script], { env: {}, signal: new AbortController().signal });
    await expect((async () => { for await (const line of lines) void line; })())
      .rejects.toThrow('stream exited unexpectedly (code 1): checking preconditions | missing scope: im:message.p2p_msg:readonly');
  });

  it('summarizes a multi-line JSON error on stderr by its type and message', () => {
    const tail = 'starting consumer\n{\n  "ok": false,\n  "error": {\n    "type": "permission",\n    "message": "missing scope im:message.p2p_msg:readonly",\n    "retryable": true\n  }\n}\n';
    expect(stderrSummary(tail)).toBe('permission: missing scope im:message.p2p_msg:readonly');
  });

  it('summarizes stderr to the last three lines, at most 300 characters', () => {
    expect(stderrSummary('a\n\nb\nc\nd\n')).toBe('b | c | d');
    expect(stderrSummary('x'.repeat(500)).length).toBe(300);
  });

  it('keeps stdin open so consumers that exit on EOF keep streaming', async () => {
    const controller = new AbortController();
    // Mimics `lark-cli event consume`: exits on stdin EOF, emits an event a moment later.
    const script = "process.stdin.on('end', () => process.exit(0)); process.stdin.resume(); setTimeout(() => console.log('event'), 100);";
    const received: string[] = [];
    for await (const line of nodeSpawn(process.execPath, ['-e', script], { env: {}, signal: controller.signal })) {
      received.push(line);
      controller.abort();
    }
    expect(received).toEqual(['event']);
  });

  it('reports a stream that ends on its own as an error', async () => {
    const lines = nodeSpawn(process.execPath, ['-e', "console.log('x')"], { env: {}, signal: new AbortController().signal });
    await expect((async () => { for await (const line of lines) void line; })()).rejects.toThrow(/exited unexpectedly/);
  });

  it('turns a missing executable into a stream error instead of crashing', async () => {
    const lines = nodeSpawn('jarvis-test-missing-binary', [], { env: { PATH: '' }, signal: new AbortController().signal });
    await expect((async () => { for await (const line of lines) void line; })()).rejects.toThrow(/ENOENT/);
  });
});

describe('LarkChannel user login', () => {
  const signal = new AbortController().signal;
  const status = (openId: string, extra: Record<string, unknown> = {}) => ({ stdout: JSON.stringify({
    identities: { user: { available: true, openId, scope: 'im:message:readonly contact:user.base:readonly docs:doc', refreshExpiresAt: '2026-11-20T00:00:00Z', ...extra } },
  }) });
  const pending = { stdout: JSON.stringify({ verification_uri_complete: 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=TEST-CODE', device_code: 'secret-device-code', expires_in: 600, interval: 5 }) };

  it('reads the login state and remembers the granted scopes', async () => {
    const t = channel((args) => (args.join(' ') === 'auth status --json' ? status(owner) : ok({})));
    expect(await t.instance.userLogin.status(signal)).toEqual({ available: true, refreshExpiresAt: Date.parse('2026-11-20T00:00:00Z') });
    expect(t.cursors.get('lark.user_scope')).toBe('im:message:readonly contact:user.base:readonly docs:doc');
  });

  it('asks for the same scopes again, hands out only the page, and finishes with the device code it keeps', async () => {
    let completed = false;
    const t = channel((args) => {
      const line = args.join(' ');
      if (line === 'auth status --json') return completed ? status(owner) : status(owner, { available: false });
      if (line.startsWith('auth login --no-wait')) return pending;
      if (line.startsWith('auth login --device-code')) { completed = true; return { stdout: '{"ok":true}' }; }
      return ok({});
    });
    const started = await t.instance.userLogin.start(signal);
    expect(started.url).toBe('https://accounts.feishu.cn/oauth/v1/device/verify?user_code=TEST-CODE');
    expect(JSON.stringify(started)).not.toContain('secret-device-code');
    expect(started.expiresAt).toBe(1_000_000 + 600_000);
    expect(await started.result).toBe('renewed');
    expect(t.calls.find((call) => call.includes('--no-wait'))).toEqual(['auth', 'login', '--no-wait', '--json', '--scope', 'im:message:readonly contact:user.base:readonly docs:doc']);
    expect(t.calls.find((call) => call.includes('--device-code'))).toEqual(['auth', 'login', '--device-code', 'secret-device-code', '--json']);
  });

  it('logs out an account that is not the owner\'s, and reports an expired or failed authorization', async () => {
    const other = channel((args) => {
      const line = args.join(' ');
      if (line === 'auth status --json') return status('ou_test_someone_else');
      if (line.startsWith('auth login --no-wait')) return pending;
      if (line.startsWith('auth login --device-code')) return { stdout: '{"ok":true}' };
      return { stdout: '{"ok":true}' };
    });
    other.cursors.set('lark.user_scope', 'im:message:readonly');
    expect(await (await other.instance.userLogin.start(signal)).result).toBe('wrong_user');
    expect(other.calls).toContainEqual(['auth', 'logout']);

    const expired = channel((args) => {
      const line = args.join(' ');
      if (line.startsWith('auth login --no-wait')) return pending;
      if (line.startsWith('auth login --device-code')) return { stdout: '{"ok":false,"error":{"type":"authentication","message":"expired_token: device code expired"}}', failed: true };
      return status(owner);
    });
    expect(await (await expired.instance.userLogin.start(signal)).result).toBe('expired');
  });

  it('refuses to start when lark-cli gives no page', async () => {
    const t = channel((args) => (args.join(' ').startsWith('auth login --no-wait') ? { stdout: '{}' } : status(owner)));
    await expect(t.instance.userLogin.start(signal)).rejects.toThrow();
  });
});

describe('LarkChannel resilience & hygiene', () => {
  it('still delivers chat timeline messages when one active thread fails to poll', async () => {
    const t = channel((args) => {
      const params = args.includes('--params') ? JSON.parse(args[args.indexOf('--params') + 1] ?? '{}') as Record<string, string> : {};
      if (params.container_id_type === 'thread' && params.container_id === 'omt_broken') {
        return { stdout: '{"ok":false,"error":{"type":"api","code":230002,"message":"thread deleted"}}', failed: true };
      }
      if (params.container_id_type === 'thread' && params.container_id === 'omt_ok') {
        return ok({ items: [{ message_id: 'om_r1', chat_id: 'oc_test_dm', thread_id: 'omt_ok', msg_type: 'text', create_time: '1000000', sender: { id: 'ou_test_b' }, body: { content: '{"text":"话题回复"}' } }], has_more: false });
      }
      if (args.includes('/open-apis/im/v1/messages')) {
        return ok({ items: [
          { message_id: 'om_main', chat_id: 'oc_test_dm', thread_id: 'omt_broken', msg_type: 'text', create_time: '1000000', sender: { id: 'ou_test_a' }, body: { content: '{"text":"主线新消息"}' } },
          { message_id: 'om_main2', chat_id: 'oc_test_dm', thread_id: 'omt_ok', msg_type: 'text', create_time: '1000001', sender: { id: 'ou_test_a' }, body: { content: '{"text":"另一话题"}' } },
        ], has_more: false });
      }
      return ok({ user: { name: '同事甲' } });
    }, { pollIntervalMs: 5, sleep: async () => { await new Promise((r) => setTimeout(r, 5)); } });
    const controller = new AbortController();
    const received: string[] = [];
    for await (const event of t.instance.events(controller.signal)) {
      if (event.type === 'message') received.push(event.message.id);
      if (received.length >= 3) {
        controller.abort();
        break;
      }
    }
    expect(received).toEqual(['om_main', 'om_main2', 'om_r1']);
    expect(t.warnings.some(([name]) => name === 'lark.thread_poll_failed')).toBe(true);
  });

  it('does not leak abort listeners across poll cycles', async () => {
    let cycles = 0;
    const controller = new AbortController();
    let activeListeners = 0;
    const origAdd = controller.signal.addEventListener.bind(controller.signal);
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
      if (args[0] === 'abort') activeListeners += 1;
      return origAdd(...args);
    }) as typeof origAdd;
    controller.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
      if (args[0] === 'abort') activeListeners -= 1;
      return origRemove(...args);
    }) as typeof origRemove;
    let atCycle2 = -1;
    let atCycle6 = -1;
    const t = channel(() => ok({ items: [], has_more: false }), {
      pollIntervalMs: 1,
      sleep: async () => {
        cycles += 1;
        if (cycles === 2) atCycle2 = activeListeners;
        if (cycles === 6) {
          atCycle6 = activeListeners;
          controller.abort();
        }
      },
    });
    const seen: unknown[] = [];
    for await (const event of t.instance.events(controller.signal)) seen.push(event);
    expect(seen).toEqual([]);
    expect(cycles).toBeGreaterThanOrEqual(6);
    expect(atCycle6).toBe(atCycle2);
  });

  it('uses --as bot for addReaction/removeReaction when asBot is true', async () => {
    const t = channel(() => ok({ reaction_id: 'r_bot_1' }));
    const signal = new AbortController().signal;
    expect(await t.instance.addReaction({ messageId: 'om_o1', emoji: 'Get', asBot: true, signal })).toEqual({ reactionId: 'r_bot_1' });
    await t.instance.removeReaction({ messageId: 'om_o1', reactionId: 'r_bot_1', asBot: true, signal });
    expect(t.calls[0]).toContain('--as');
    expect(t.calls[0]?.[t.calls[0].indexOf('--as') + 1]).toBe('bot');
    expect(t.calls[1]?.[t.calls[1].indexOf('--as') + 1]).toBe('bot');
  });
});
