import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { learnedPlaybookFile, playbookReader } from './playbook.ts';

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

describe('learnedPlaybookFile', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'jarvis-learned-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('starts empty, creates the file on the first edit, and numbers notes', async () => {
    const file = join(dir, 'playbook.learned.md');
    const learned = learnedPlaybookFile(file);
    expect(learned.notes()).toEqual([]);
    const after = await learned.apply([{ id: null, text: '国内站指标看监控面板「国内站总览」' }, { id: null, text: '压测报告在 example/perf 的 reports 目录' }]);
    expect(after).toEqual([{ id: 'n1', text: '国内站指标看监控面板「国内站总览」' }, { id: 'n2', text: '压测报告在 example/perf 的 reports 目录' }]);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('- [n1] 国内站指标看监控面板「国内站总览」');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(learned.notes()).toEqual(after);
  });

  it('replaces and removes by number, never reuses a number, and refuses unknown ones', async () => {
    const file = join(dir, 'playbook.learned.md');
    const learned = learnedPlaybookFile(file);
    await learned.apply([{ id: null, text: '一' }, { id: null, text: '二' }]);
    const after = await learned.apply([{ id: 'n1', text: '一（新）' }, { id: 'n2', text: null }, { id: null, text: '三' }]);
    expect(after).toEqual([{ id: 'n1', text: '一（新）' }, { id: 'n3', text: '三' }]);
    await expect(learned.apply([{ id: 'n2', text: null }])).rejects.toThrow('n2');
    expect(learned.notes()).toEqual(after);
  });

  it('keeps notes the owner added by hand, numbering them, and follows hand edits', async () => {
    const file = join(dir, 'playbook.learned.md');
    writeFileSync(file, '# 手写的标题\n\n- [n4] 已有的一条\n- 我自己加的一条\n随便一行说明\n');
    const learned = learnedPlaybookFile(file);
    expect(learned.notes()).toEqual([{ id: 'n4', text: '已有的一条' }, { id: 'n5', text: '我自己加的一条' }]);
    await learned.apply([{ id: 'n5', text: null }]);
    expect(learned.notes()).toEqual([{ id: 'n4', text: '已有的一条' }]);
    writeFileSync(file, '- [n4] 改过的一条\n');
    utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    expect(learned.notes()).toEqual([{ id: 'n4', text: '改过的一条' }]);
  });
});
