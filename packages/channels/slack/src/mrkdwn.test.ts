import { describe, expect, it } from 'vitest';
import { toMrkdwn } from './mrkdwn.ts';

describe('toMrkdwn', () => {
  it('turns Markdown emphasis, headings and links into Slack\'s own markup', () => {
    expect(toMrkdwn('**结论**：可以合，*注意* ~~旧方案~~')).toBe('*结论*：可以合，_注意_ ~旧方案~');
    expect(toMrkdwn('## 进展\n- 已合入 [PR 12](https://example.test/pr/12)')).toBe('*进展*\n- 已合入 <https://example.test/pr/12|PR 12>');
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
