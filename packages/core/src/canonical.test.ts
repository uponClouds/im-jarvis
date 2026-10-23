import { describe, expect, it } from 'vitest';

import { canonical } from './canonical.js';

describe('canonical', () => {
  it('sorts object keys recursively and emits no insignificant whitespace', () => {
    expect(
      canonical({
        z: [{ second: 2, first: 1 }],
        a: true,
      }),
    ).toBe('{"a":true,"z":[{"first":1,"second":2}]}');
  });

  it('normalizes strings to NFC and normalizes negative zero', () => {
    expect(canonical({ value: 'e\u0301', number: -0 })).toBe(
      '{"number":0,"value":"é"}',
    );
  });

  it('rejects non-finite numbers and circular values', () => {
    expect(() => canonical(Number.NaN)).toThrow(/finite/u);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => canonical(circular)).toThrow(/circular/u);
  });
});
