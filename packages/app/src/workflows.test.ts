import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadWorkflowsFromDir } from './workflows.ts';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-wf-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('loadWorkflowsFromDir', () => {
  it('returns empty list when directory does not exist', () => {
    const res = loadWorkflowsFromDir(join(tempDir(), 'missing'));
    expect(res).toEqual({ workflows: [], warnings: [], errors: [] });
  });

  it('loads valid YAML files, surfaces R4 warnings, and reports invalid files without crashing others', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'bugfix.yaml'), `
id: bugfix
name: Bugfix
description: Fix and merge
stages:
  - { id: investigate, name: 排查, kind: delegate, mode: investigate, approval: auto }
  - { id: merge, name: 合并, kind: forge_action, action: merge, approval: auto }
`);
    writeFileSync(join(dir, 'broken.yaml'), `id: broken\nstages: []\n`);
    writeFileSync(join(dir, 'README.md'), 'ignored');

    const res = loadWorkflowsFromDir(dir);
    expect(res.workflows.map((w) => w.id)).toEqual(['bugfix']);
    expect(res.workflows[0]?.stages[1]?.approval).toBe('ask');
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(res.errors.some((e) => e.includes('broken.yaml'))).toBe(true);
  });

  it('validates all shipped example workflow templates under docs/workflows/', () => {
    const res = loadWorkflowsFromDir(join(process.cwd(), 'docs', 'workflows'));
    expect(res.errors).toEqual([]);
    expect(res.workflows.map((w) => w.id).sort()).toEqual([
      'bugfix-pr',
      'custom-skill-release',
      'gitlab-ci-merge',
    ]);
  });
});
