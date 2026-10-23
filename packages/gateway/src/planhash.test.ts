import { describe, expect, it } from 'vitest';

import { argsHash, planHash, type PlanIntent } from './planhash.js';

const baseIntent: PlanIntent = {
  service: 'synthetic-service',
  tool: 'records.read',
  args: { limit: 10, query: 'sample' },
  targets: { environment: 'nonprod', resource: 'record-1' },
};

describe('argsHash', () => {
  it('returns the same hash for objects with different key order', () => {
    expect(argsHash({ second: 2, first: 1 })).toBe(
      argsHash({ first: 1, second: 2 }),
    );
  });

  it('returns different hashes when array order changes', () => {
    expect(argsHash(['first', 'second'])).not.toBe(
      argsHash(['second', 'first']),
    );
  });

  it('treats NFC and NFD strings as equivalent', () => {
    expect(argsHash('é')).toBe(argsHash('e\u0301'));
  });

  it('uses canonical JSON number and type semantics', () => {
    expect(argsHash(0)).toBe(argsHash(-0));
    expect(argsHash(1)).toBe(argsHash(1.0));
    expect(argsHash('1')).not.toBe(argsHash(1));
  });

  it.each([
    [null, '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b'],
    [{}, '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a'],
    [
      { a: 1 },
      '015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862',
    ],
    [
      { b: 'e\u0301', a: -0 },
      '2f6d5412ffeecf7035f3717682fe6913f19f54c54778ee25b80502c39155341e',
    ],
    [
      ['x', 1, true, null],
      '522f92929e860296ec11b92e66ff0e215ba074344a20b4d76a3b0b7c847b42f3',
    ],
  ])('matches fixed SHA-256 vector %#', (input, expected) => {
    expect(argsHash(input)).toBe(expected);
  });

  it('rejects values that canonical JSON cannot represent safely', () => {
    expect(() => argsHash(Number.NaN)).toThrow(/finite/u);
    expect(() => argsHash(undefined)).toThrow(/does not support/u);
    expect(() => argsHash(() => undefined)).toThrow(/does not support/u);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => argsHash(circular)).toThrow(/circular/u);
  });
});

describe('planHash', () => {
  it('changes when an argument, target, service, or tool changes', () => {
    const baseline = planHash([baseIntent]);

    expect(
      planHash([{ ...baseIntent, args: { limit: 11, query: 'sample' } }]),
    ).not.toBe(baseline);
    expect(
      planHash([
        {
          ...baseIntent,
          targets: { environment: 'production', resource: 'record-1' },
        },
      ]),
    ).not.toBe(baseline);
    expect(
      planHash([{ ...baseIntent, service: 'another-service' }]),
    ).not.toBe(baseline);
    expect(planHash([{ ...baseIntent, tool: 'records.write' }])).not.toBe(
      baseline,
    );
  });

  it('preserves intent order', () => {
    const secondIntent: PlanIntent = {
      ...baseIntent,
      tool: 'records.list',
    };

    expect(planHash([baseIntent, secondIntent])).not.toBe(
      planHash([secondIntent, baseIntent]),
    );
  });

  it('hashes each intent args before hashing the canonical plan', () => {
    expect(planHash([])).toBe(
      '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
    );
    expect(
      planHash([
        {
          service: 'svc',
          tool: 'read',
          args: { a: 1 },
          targets: { env: 'nonprod' },
        },
      ]),
    ).toBe(
      '2076ea3c0ab41655f0687ebec7846f05dcc8a66d64abcb8c7edf84e38fd05ca1',
    );
  });

  it('rejects invalid args and targets', () => {
    expect(() => planHash([{ ...baseIntent, args: Number.NaN }])).toThrow(
      /finite/u,
    );
    expect(() => planHash([{ ...baseIntent, targets: undefined }])).toThrow(
      /does not support/u,
    );
  });

  it.each([
    { ...baseIntent, service: undefined } as unknown as PlanIntent,
    { ...baseIntent, tool: 1 } as unknown as PlanIntent,
  ])('rejects runtime intents with invalid service or tool names', (intent) => {
    expect(() => planHash([intent])).toThrow(/must be strings/u);
  });
});
