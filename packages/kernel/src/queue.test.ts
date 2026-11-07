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

  it('keeps one slot for people: background work never takes the last slot, and people go first', async () => {
    const started: string[] = [];
    const gates = new Map<string, () => void>();
    const runner = new KeyedRunner(2, async (key) => {
      started.push(key);
      await new Promise<void>((resolve) => gates.set(key, resolve));
    }, () => {});
    const settle = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };
    runner.request('bg1', 'background');
    runner.request('bg2', 'background');
    await settle();
    expect(started).toEqual(['bg1']);
    runner.request('h1', 'human');
    await settle();
    expect(started).toEqual(['bg1', 'h1']);
    runner.request('bg3', 'background');
    runner.request('h2', 'human');
    gates.get('h1')?.();
    await settle();
    expect(started).toEqual(['bg1', 'h1', 'h2']);
    gates.get('bg1')?.();
    await settle();
    expect(started).toEqual(['bg1', 'h1', 'h2', 'bg2']);
    for (const key of ['h2', 'bg2']) gates.get(key)?.();
    await settle();
    gates.get('bg3')?.();
    await runner.idle();
    expect(started).toEqual(['bg1', 'h1', 'h2', 'bg2', 'bg3']);
  });

  it('a key asked for by a person while waiting as background moves up, and a limit of one reserves nothing', async () => {
    const started: string[] = [];
    let release: () => void = () => {};
    const runner = new KeyedRunner(1, async (key) => {
      started.push(key);
      if (key === 'bg1') await new Promise<void>((resolve) => { release = resolve; });
    }, () => {});
    runner.request('bg1', 'background');
    runner.request('bg2', 'background');
    runner.request('x', 'background');
    runner.request('x', 'human');
    release();
    await runner.idle();
    expect(started).toEqual(['bg1', 'x', 'bg2']);
  });

  it('says whether it is busy', async () => {
    let release: () => void = () => {};
    const runner = new KeyedRunner(1, async () => { await new Promise<void>((resolve) => { release = resolve; }); }, () => {});
    expect(runner.busy).toBe(false);
    runner.request('a');
    expect(runner.busy).toBe(true);
    release();
    await runner.idle();
    expect(runner.busy).toBe(false);
  });
});
