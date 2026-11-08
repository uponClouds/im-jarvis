import { describe, expect, it } from 'vitest';
import { checkPlaybookEdits, describePlaybookEdit, playbookLimits } from './playbook.ts';

const notes = [
  { id: 'n1', text: '国内站指标看监控面板「国内站总览」' },
  { id: 'n2', text: '压测报告在 example/perf 仓库的 reports 目录' },
];

describe('checkPlaybookEdits', () => {
  it('keeps adds, replacements and removals of known notes, as single trimmed lines', () => {
    const checked = checkPlaybookEdits([
      { id: null, text: '  日志用 kubectl logs 查，\n集群 test-cluster  ' },
      { id: 'n1', text: '国内站指标看「国内站总览 v2」' },
      { id: 'n2', text: null },
    ], notes);
    expect(checked.edits).toEqual([
      { id: null, text: '日志用 kubectl logs 查， 集群 test-cluster' },
      { id: 'n1', text: '国内站指标看「国内站总览 v2」' },
      { id: 'n2', text: null },
    ]);
    expect(checked.refused).toEqual([]);
  });

  it('refuses unknown notes, empty or overlong text, duplicates and a second edit of one note', () => {
    const checked = checkPlaybookEdits([
      { id: 'n9', text: null },
      { id: null, text: '   ' },
      { id: null, text: 'x'.repeat(playbookLimits.noteChars + 1) },
      { id: null, text: notes[0]?.text ?? '' },
      { id: null, text: '新的一条' },
      { id: null, text: '新的一条' },
      { id: 'n1', text: '改一' },
      { id: 'n1', text: null },
      { id: null, text: null },
    ], notes);
    expect(checked.edits).toEqual([{ id: null, text: '新的一条' }, { id: 'n1', text: '改一' }]);
    expect(checked.refused).toHaveLength(7);
  });

  it('refuses adds beyond the note limit and edits beyond the batch limit', () => {
    const full = Array.from({ length: playbookLimits.maxNotes }, (_, index) => ({ id: `n${index + 1}`, text: `条目 ${index}` }));
    expect(checkPlaybookEdits([{ id: null, text: '再加一条' }, { id: 'n1', text: null }], full).edits).toEqual([{ id: 'n1', text: null }]);
    const many = Array.from({ length: playbookLimits.maxEdits + 3 }, (_, index) => ({ id: null, text: `新条目 ${index}` }));
    const checked = checkPlaybookEdits(many, []);
    expect(checked.edits).toHaveLength(playbookLimits.maxEdits);
    expect(checked.refused).toHaveLength(3);
  });
});

describe('describePlaybookEdit', () => {
  it('says what an edit does in words', () => {
    expect(describePlaybookEdit({ id: null, text: '新的' }, notes)).toBe('新增：新的');
    expect(describePlaybookEdit({ id: 'n1', text: '改后' }, notes)).toBe('修改 [n1]：改后（原：国内站指标看监控面板「国内站总览」）');
    expect(describePlaybookEdit({ id: 'n2', text: null }, notes)).toBe('删除 [n2]：压测报告在 example/perf 仓库的 reports 目录');
  });
});
