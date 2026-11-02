import { describe, expect, it } from 'vitest';
import { redact } from './redact.ts';
import { fakeSecrets } from './testing.ts';

describe('redact', () => {
  it('drops message bodies and secrets but keeps their size', () => {
    expect(redact({ text: '你好', draft: 'abc', count: 2, nested: { token: 'x', ok: true } })).toEqual({
      text: '[2 chars]',
      draft: '[3 chars]',
      count: 2,
      nested: { token: '[redacted]', ok: true },
    });
  });

  it('masks secret-looking strings in any field', () => {
    expect(redact({ reason: `bad ${fakeSecrets.openAiKey}` })).toEqual({ reason: '[redacted]' });
  });
});
