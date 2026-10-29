import { describe, expect, it } from 'vitest';

import { formatMentionText } from './display.js';

describe('message display mentions', () => {
  it('uses full mention keys and replaces once without rewriting replacement names', () => {
    expect(formatMentionText('@_user_1 + @_user_10 + @_user_1', [
      { key: '@_user_1', id: 'ou_synthetic_first', name: 'Synthetic @_user_10' },
      { key: '@_user_10', id: 'ou_synthetic_second', name: 'Synthetic Second' },
    ])).toBe('@Synthetic @_user_10 + @Synthetic Second + @Synthetic @_user_10');
  });

  it('handles stored metadata and treats names as literal text', () => {
    expect(formatMentionText('hello @_user_1', JSON.stringify([
      { key: '@_user_1', id: 'ou_synthetic_first', name: '  合成成员 $& <at id="all">  ' },
    ]))).toBe('hello @合成成员 $& <at id="all">');
  });

  it.each([undefined, null, {}, 'invalid JSON', 'null', '[null,{},true]',
    [{ key: '@_user_1', id: 'ou_synthetic_first', name: ' \u0000 ' }]])(
    'does not expose internal tokens or IDs when names are unavailable: %j', (mentions) => {
      expect(formatMentionText('hello @_user_1', mentions)).toBe('hello @某位成员');
    },
  );

  it('keeps plain text unchanged and represents @all without a name', () => {
    expect(formatMentionText(null, [])).toBe('');
    expect(formatMentionText('plain @name and @_user_1suffix', [])).toBe('plain @name and @_user_1suffix');
    expect(formatMentionText('@_user_2', [{ key: '@_user_2', id: 'all' }])).toBe('@所有人');
  });
});
