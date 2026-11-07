import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { playbookReader } from './playbook.ts';

describe('playbookReader', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'jarvis-playbook-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('reads the file when there is one, follows edits, and caps its size', () => {
    const file = join(dir, 'playbook.md');
    const read = playbookReader(file);
    expect(read()).toBeNull();
    writeFileSync(file, '# 去哪查\n- 国内站指标：Grafana「CN 概览」\n');
    expect(read()).toBe('# 去哪查\n- 国内站指标：Grafana「CN 概览」');
    writeFileSync(file, `${'很长的一行'.repeat(3_000)}`);
    utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    const long = read() ?? '';
    expect([...long].length).toBeLessThanOrEqual(8_020);
    expect(long.endsWith('…[截断]')).toBe(true);
  });
});
