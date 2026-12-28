import type { OwnerCard } from '@im-jarvis/kernel';
import { describe, expect, it } from 'vitest';
import { cardText, markdownBlocks, parseBlockAction, renderOwnerCard } from './blocks.ts';

const nonce = 'n-1';
const approval: OwnerCard = {
  title: '回复审批 · 测试群',
  tone: 'warning',
  sections: [
    { label: '同事甲 的请求', text: '什么时候发？' },
    { label: '拟回复', text: '**周五**发，见 [说明](https://example.test/doc)' },
  ],
  input: { name: 'revise_note', placeholder: '有修改意见？' },
  buttons: [
    { label: '同意发送', style: 'primary', value: { verb: 'approve', nonce } },
    { label: '不发送', style: 'default', value: { verb: 'reject', nonce } },
    { label: '按意见重拟', style: 'default', value: { verb: 'revise', nonce }, submit: true },
  ],
  footnote: '审批编号 1234',
};

type Block = { type: string; text?: { text: string; verbatim?: boolean }; elements?: { type: string; action_id?: string; value?: string; url?: string; style?: string; text?: { text: string } | string }[]; element?: Record<string, unknown> };
const blocksOf = (card: OwnerCard) => renderOwnerCard(card) as Block[];

describe('renderOwnerCard (Block Kit)', () => {
  it('shows title, sections, the input, every button in one row, and the footnote', () => {
    const blocks = blocksOf(approval);
    expect(blocks.map((block) => block.type)).toEqual(['header', 'section', 'section', 'input', 'actions', 'context']);
    expect(blocks[0]?.text?.text).toBe('🟠 回复审批 · 测试群');
    expect(blocks[1]?.text?.text).toBe('*同事甲 的请求*\n什么时候发？');
    expect(blocks[3]?.element).toMatchObject({ type: 'plain_text_input', action_id: 'revise_note', multiline: true });
    const buttons = blocks[4]?.elements ?? [];
    expect(buttons.map((button) => (button.text as { text: string }).text)).toEqual(['同意发送', '不发送', '按意见重拟']);
    expect(buttons[0]?.style).toBe('primary');
    expect(buttons[1]).not.toHaveProperty('style');
    expect(new Set(buttons.map((button) => button.action_id)).size).toBe(3);
  });

  it('shows others\' words as they are: no mentions, broadcasts or disguised links, in code either (R2)', () => {
    const shown = JSON.stringify(blocksOf({
      ...approval,
      sections: [{ text: '<!channel> <@U0TESTA> <https://evil.test|官网> [官网](https://evil.test/a) `<!here>`\n```\n<https://evil.test|x>\n```' }],
    }));
    expect(shown).not.toMatch(/<!|<@|<https:[^>]*\|/u);
    // The link's real address stays in sight.
    expect(shown).toContain('官网（<https://evil.test/a>）');
    for (const block of blocksOf(approval)) if (block.type === 'section') expect(block.text?.verbatim).toBe(true);
  });

  it('splits long text over blocks Slack accepts, dropping nothing the owner approves', () => {
    const line = '一'.repeat(700);
    const draft = Array.from({ length: 30 }, (_, index) => `${index}<${line}`).join('\n');
    const blocks = blocksOf({ ...approval, sections: [{ label: '拟回复', text: draft }] });
    const sections = blocks.filter((block) => block.type === 'section');
    expect(sections.length).toBeGreaterThan(1);
    for (const block of sections) expect(block.text?.text.length).toBeLessThanOrEqual(3_000);
    const joined = sections.map((block) => block.text?.text ?? '').join('');
    expect(joined.match(/一/gu)).toHaveLength(30 * 700);
  });

  it('keeps a code block closed on both sides of a split', () => {
    const code = `\`\`\`\n${Array.from({ length: 200 }, () => 'x'.repeat(40)).join('\n')}\n\`\`\``;
    for (const block of markdownBlocks(code) as Block[]) expect((block.text?.text.match(/```/gu) ?? []).length % 2).toBe(0);
  });

  it('refuses a card with a decision that cannot be shown whole, and cuts a plain notice', () => {
    const huge = Array.from({ length: 200 }, () => '长'.repeat(1_000)).join('\n');
    expect(() => renderOwnerCard({ ...approval, sections: [{ text: huge }] })).toThrow(/too long/u);
    const blocks = blocksOf({ title: '通知', tone: 'info', sections: [{ text: huge }], buttons: [] });
    expect(blocks.length).toBeLessThanOrEqual(50);
    expect(JSON.stringify(blocks.at(-1))).toContain('内容太长');
  });

  it('opens vetted pages from link buttons, which are no answer', () => {
    const blocks = blocksOf({ title: '授权', tone: 'warning', sections: [{ text: '点下面' }], buttons: [], links: [{ label: '去授权', url: 'https://example.test/auth' }] });
    const button = blocks.at(-1)?.elements?.[0];
    expect(button).toMatchObject({ url: 'https://example.test/auth' });
    expect(parseBlockAction(click(button?.action_id ?? '', ''))).toBeNull();
  });

  it('gives a plain-text version for notifications and history, free of Slack markup', () => {
    expect(cardText(approval)).toBe('回复审批 · 测试群\n同事甲 的请求：什么时候发？\n拟回复：**周五**发，见 [说明](https://example.test/doc)');
    expect(cardText({ ...approval, title: '<!channel>', sections: [] })).toBe('&lt;!channel&gt;');
  });
});

function click(actionId: string, value: string, typed?: string): Record<string, unknown> {
  return {
    type: 'block_actions',
    user: { id: 'U0TESTOWNER' },
    container: { type: 'message', message_ts: '1700000000.000100', channel_id: 'D0TESTBOT' },
    actions: [{ action_id: actionId, value, action_ts: '1700000001.000200' }],
    state: { values: { jv_input: { revise_note: { type: 'plain_text_input', value: typed ?? null } } } },
  };
}

describe('parseBlockAction', () => {
  const buttons = blocksOf(approval).find((block) => block.type === 'actions')?.elements ?? [];

  it('reads which card, who and what from a click', () => {
    expect(parseBlockAction(click(buttons[0]?.action_id ?? '', buttons[0]?.value ?? '', '写了一半'))).toEqual({
      channel: 'D0TESTBOT',
      missingInput: false,
      action: {
        eventId: 'slack:D0TESTBOT/1700000000.000100:1700000001.000200',
        operatorId: 'U0TESTOWNER',
        cardMessageId: 'D0TESTBOT/1700000000.000100',
        value: { verb: 'approve', nonce },
        // Text typed but not submitted with its own button is not an answer.
        formValue: {},
      },
    });
  });

  it('takes the typed text only with the button that submits it, and says when it is empty', () => {
    const submit = buttons[2];
    expect(parseBlockAction(click(submit?.action_id ?? '', submit?.value ?? '', '短一点'))).toMatchObject({ missingInput: false, action: { formValue: { revise_note: '短一点' } } });
    expect(parseBlockAction(click(submit?.action_id ?? '', submit?.value ?? '', '  '))).toMatchObject({ missingInput: true });
    expect(parseBlockAction(click(submit?.action_id ?? '', submit?.value ?? ''))).toMatchObject({ missingInput: true });
  });

  it('refuses anything not shaped like one of our clicks', () => {
    const good = click(buttons[0]?.action_id ?? '', buttons[0]?.value ?? '');
    expect(parseBlockAction({ ...good, type: 'view_submission' })).toBeNull();
    expect(parseBlockAction({ ...good, user: {} })).toBeNull();
    expect(parseBlockAction({ ...good, container: {} })).toBeNull();
    expect(parseBlockAction({ ...good, actions: [] })).toBeNull();
    expect(parseBlockAction(click('other_app', '{}'))).toBeNull();
    expect(parseBlockAction(click(buttons[0]?.action_id ?? '', 'not json'))).toBeNull();
    expect(parseBlockAction(click(buttons[0]?.action_id ?? '', '{"verb":1}'))).toBeNull();
  });
});
