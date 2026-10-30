import { describe, expect, it } from 'vitest';
import { KeyedRunner } from './queue.ts';

describe('KeyedRunner', () => {
  it('serializes per key and re-runs a key requested while running', async () => {
    const log: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let runs = 0;
    const runner = new KeyedRunner(4, async (key) => {
      runs += 1;
      log.push(`start ${key}${runs}`);
      if (runs === 1) await gate;
      log.push(`end ${key}${runs}`);
    }, () => {});
    runner.request('a');
    runner.request('a');
    runner.request('a');
    release();
    await runner.idle();
    expect(log).toEqual(['start a1', 'end a1', 'start a2', 'end a2']);
  });

  it('respects the global concurrency limit and reports errors', async () => {
    let active = 0;
    let peak = 0;
    const errors: string[] = [];
    const runner = new KeyedRunner(2, async (key) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      if (key === 'c') throw new Error('boom');
    }, (key) => errors.push(key));
    for (const key of ['a', 'b', 'c', 'd']) runner.request(key);
    await runner.idle();
    expect(peak).toBe(2);
    expect(errors).toEqual(['c']);
  });
});
