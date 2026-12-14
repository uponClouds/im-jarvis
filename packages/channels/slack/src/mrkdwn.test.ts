import { describe, expect, it } from 'vitest';
import { toMrkdwn } from './mrkdwn.ts';

describe('toMrkdwn', () => {
  it('turns Markdown emphasis, headings and links into Slack\'s own markup', () => {
    expect(toMrkdwn('**结论**：可以合，*注意* ~~旧方案~~')).toBe('*结论*：可以合，_注意_ ~旧方案~');
    expect(toMrkdwn('## 进展\n- 已合入 [PR 12](https://example.test/pr/12)')).toBe('*进展*\n• 已合入 <https://example.test/pr/12|PR 12>');
  });

  it('turns Markdown list items into Slack bullets, nested ones indented, and leaves numbered lists and code alone', () => {
    expect(toMrkdwn('说明：\n- 第一条 `a-b`\n* 第二条 *重点*\n  - 子项\n+ 第三条\n1. 编号')).toBe('说明：\n• 第一条 `a-b`\n• 第二条 _重点_\n    ◦ 子项\n• 第三条\n1. 编号');
    expect(toMrkdwn('a - b，c * d')).toBe('a - b，c * d');
    expect(toMrkdwn('```\n- 原样\n```\n- 外面')).toBe('```\n- 原样\n```\n• 外面');
    expect(toMrkdwn('---\n-1 度')).toBe('---\n-1 度');
  });

  it('escapes Slack\'s three special characters outside code, and leaves code as written', () => {
    expect(toMrkdwn('a < b & c > d')).toBe('a &lt; b &amp; c &gt; d');
    expect(toMrkdwn('用 `a<b && **c**` 看')).toBe('用 `a<b && **c**` 看');
    expect(toMrkdwn('```\nif (a < b) { **x** }\n```')).toBe('```\nif (a < b) { **x** }\n```');
  });

  it('never lets text become a mention or a broadcast', () => {
    expect(toMrkdwn('<@U0TESTA> <!channel>')).toBe('&lt;@U0TESTA&gt; &lt;!channel&gt;');
  });
});
