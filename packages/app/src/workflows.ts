import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { validateWorkflowSpec } from '@im-jarvis/kernel';
import type { WorkflowSpec } from '@im-jarvis/kernel';

export interface LoadedWorkflows {
  workflows: WorkflowSpec[];
  warnings: string[];
  errors: string[];
}

/**
 * Reads all `*.yaml` / `*.yml` files from `dir` (non-recursive, sorted by name)
 * and validates each with `validateWorkflowSpec`. Missing directories return an
 * empty list so workflows stay opt-in (Rule 10).
 */
export function loadWorkflowsFromDir(dir: string): LoadedWorkflows {
  if (!existsSync(dir)) return { workflows: [], warnings: [], errors: [] };
  const entries = readdirSync(dir)
    .filter((name) => name.endsWith('.yaml') || name.endsWith('.yml'))
    .sort();
  const workflows: WorkflowSpec[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];
  const seenIds = new Set<string>();

  for (const name of entries) {
    const file = join(dir, name);
    let parsed: unknown;
    try {
      parsed = parse(readFileSync(file, 'utf8'));
    } catch (error) {
      errors.push(`${name}: YAML 解析失败（${error instanceof Error ? error.message : String(error)}）`);
      continue;
    }
    const result = validateWorkflowSpec(parsed);
    if (!result.ok) {
      errors.push(`${name}: ${result.errors.join('；')}`);
      continue;
    }
    if (seenIds.has(result.spec.id)) {
      errors.push(`${name}: 工作流 id 重复（${result.spec.id}）`);
      continue;
    }
    seenIds.add(result.spec.id);
    for (const warning of result.warnings) warnings.push(`${name}: ${warning}`);
    workflows.push(result.spec);
  }
  return { workflows, warnings, errors };
}
