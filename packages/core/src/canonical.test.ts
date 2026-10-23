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

  it('normalizes object keys and string values to NFC', () => {
    expect(canonical({ value: 'e\u0301', number: -0 })).toBe(
      '{"number":0,"value":"é"}',
    );
    expect(canonical({ 'e\u0301': 'value' })).toBe('{"é":"value"}');
  });

  it('omits object properties whose values are undefined', () => {
    expect(
      canonical({
        present: 1,
        omitted: undefined,
        nested: { omitted: undefined, present: true },
      }),
    ).toBe('{"nested":{"present":true},"present":1}');
  });

  it('normalizes JSON-equivalent numbers without changing their type', () => {
    expect(canonical(0)).toBe(canonical(-0));
    expect(canonical(1)).toBe(canonical(1.0));
    expect(canonical('1')).not.toBe(canonical(1));
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'rejects non-finite number %s',
    (value) => {
      expect(() => canonical(value)).toThrow(/finite/u);
    },
  );

  it.each([undefined, () => undefined, Symbol('unsupported'), 1n])(
    'rejects unsupported root value %s',
    (value) => {
      expect(() => canonical(value)).toThrow(/does not support/u);
    },
  );

  it('rejects undefined and functions in arrays', () => {
    expect(() => canonical([undefined])).toThrow(/does not support/u);
    expect(() => canonical([() => undefined])).toThrow(/does not support/u);
  });

  it('rejects circular values and non-plain objects', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => canonical(circular)).toThrow(/circular/u);
    expect(() => canonical(new Date(0))).toThrow(/plain objects/u);
  });

  it('rejects object keys that collide after NFC normalization', () => {
    expect(() => canonical({ é: 1, 'e\u0301': 2 })).toThrow(/collide/u);
  });
});
