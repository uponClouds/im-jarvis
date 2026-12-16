import { describe, expect, it } from 'vitest';
import {
  buildStageBrief,
  buildWorkflowStageCard,
  collectBundledStages,
  resolveWorkflowForRepo,
  validateWorkflowSpec,
  workflowStageHash,
} from './workflow.ts';

const sampleRaw = {
  id: 'bugfix-release',
  name: '线上 Bug 修复与发布',
  description: '排查 → 修复 → Draft → CI → 合并 → 发版',
  suggest_when: '收到线上 bug 需要修复并上线',
  stages: [
    { id: 'investigate', name: '排查根因', kind: 'delegate', mode: 'investigate', approval: 'auto', prompt: '定位根因与影响范围' },
    { id: 'fix', name: '编写修复', kind: 'delegate', mode: 'fix', approval: 'ask', prompt: '修复并补回归测试' },
    { id: 'create_draft', name: '创建 Draft', kind: 'forge_action', action: 'create_draft', approval: 'auto' },
    { id: 'wait_ci', name: '等待 CI', kind: 'wait', wait: 'checks_done', timeout_hours: 2, approval: 'auto', on_failure: { goto: 'fix', max_retries: 2 } },
    { id: 'merge', name: '合并代码', kind: 'forge_action', action: 'merge', method: 'squash', approval: 'auto' },
    { id: 'release', name: '执行发版', kind: 'delegate', worker: 'claude', mode: 'act', environment: 'full', skill: 'team-release', approval: 'ask', prompt: '按发版流程上线' },
    { id: 'verify', name: '健康检查', kind: 'wait', wait: 'http_ok', url: '{{repo.health_url}}', skip_if_empty: 'url', approval: 'auto' },
  ],
  repo_overrides: {
    'my-org/web-app': {
      health_url: 'https://staging.example.com/health',
      release: { skill: 'web-ship' },
    },
    'group/platform/**': {
      merge: { method: 'rebase' },
    },
  },
};

describe('validateWorkflowSpec', () => {
  it('validates a complete workflow and enforces R4 (L2 merge/mark_ready cannot stay auto)', () => {
    const parsed = validateWorkflowSpec(sampleRaw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.spec.id).toBe('bugfix-release');
    expect(parsed.spec.stages).toHaveLength(7);
    const mergeStage = parsed.spec.stages.find((s) => s.id === 'merge')!;
    // R4 invariant: L2 forge_action is forced to 'ask' even if YAML requested 'auto'.
    expect(mergeStage.approval).toBe('ask');
    expect(parsed.warnings.some((w) => w.includes('merge'))).toBe(true);
  });

  it('rejects unknown on_failure.goto target, bad skill names, and duplicate stage IDs', () => {
    const badGoto = validateWorkflowSpec({
      id: 'bad-goto',
      name: 'Bad',
      stages: [{ id: 'wait_ci', name: 'CI', kind: 'wait', wait: 'checks_done', on_failure: { goto: 'nonexistent', max_retries: 2 } }],
    });
    expect(badGoto.ok).toBe(false);

    const badSkill = validateWorkflowSpec({
      id: 'bad-skill',
      name: 'Bad',
      stages: [{ id: 'rel', name: 'Rel', kind: 'delegate', mode: 'act', skill: 'bad\ninjection' }],
    });
    expect(badSkill.ok).toBe(false);

    const dupStages = validateWorkflowSpec({
      id: 'dup',
      name: 'Dup',
      stages: [
        { id: 's1', name: 'A', kind: 'delegate', mode: 'investigate' },
        { id: 's1', name: 'B', kind: 'delegate', mode: 'fix' },
      ],
    });
    expect(dupStages.ok).toBe(false);
  });
});

describe('resolveWorkflowForRepo', () => {
  it('applies repo_overrides, interpolates templates, and preserves skip_if_empty', () => {
    const parsed = validateWorkflowSpec(sampleRaw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const web = resolveWorkflowForRepo(parsed.spec, 'my-org/web-app');
    expect(web.stages.find((s) => s.id === 'release')?.skill).toBe('web-ship');
    expect(web.stages.find((s) => s.id === 'verify')?.url).toBe('https://staging.example.com/health');

    const gl = resolveWorkflowForRepo(parsed.spec, 'group/platform/payments/api');
    expect(gl.stages.find((s) => s.id === 'merge')?.method).toBe('rebase');
    expect(gl.stages.find((s) => s.id === 'verify')?.url).toBe('');
  });
});

describe('buildStageBrief & stage approval card', () => {
  it('injects trusted skill header and owner note while isolating untrusted context as data', () => {
    const brief = buildStageBrief({
      workflowName: '线上 Bug 修复与发布',
      stage: {
        id: 'release',
        name: '执行发版',
        kind: 'delegate',
        mode: 'act',
        environment: 'full',
        skill: 'web-ship',
        approval: 'ask',
        prompt: '按步骤上线并回报版本号',
      },
      repo: 'my-org/web-app',
      context: {
        summary: '登录页 500 错误',
        changeUrl: 'https://github.com/my-org/web-app/pull/42',
        branch: 'fix/login-500',
        headSha: 'abcdef1234567890',
        lastReport: '已修复空指针并补单测',
        lastCiFailure: 'unit-tests: expected 200 got 500',
      },
      ownerExtraInstruction: '先发 staging 验证后再上生产',
    });
    expect(brief).toContain('本地 Skill `web-ship`');
    expect(brief).toContain('先发 staging 验证后再上生产');
    expect(brief).toContain('<untrusted_context>');
    expect(brief).toContain('unit-tests: expected 200 got 500');
  });

  it('builds deterministic approval hashes and stage cards with quote hint for delegate only', () => {
    const h1 = workflowStageHash({ runId: 'r1', stageId: 'merge', attempt: 1, repo: 'my-org/app', action: 'merge', headSha: 'aaa1111', method: 'squash' });
    const h2 = workflowStageHash({ runId: 'r1', stageId: 'merge', attempt: 1, repo: 'my-org/app', action: 'merge', headSha: 'bbb2222', method: 'squash' });
    expect(h1).not.toBe(h2);

    const delegateCard = buildWorkflowStageCard({
      workflowName: '线上 Bug 修复与发布',
      stageIndex: 1,
      totalStages: 6,
      stage: { id: 'fix', name: '编写修复', kind: 'delegate', mode: 'fix', approval: 'ask' },
      repo: 'my-org/app',
      context: { summary: '登录 500', lastReport: '定位到 auth.ts 空指针' },
      nonce: 'n1',
    });
    expect(delegateCard.buttons.map((b) => b.value.verb)).toEqual(['approve', 'skip', 'cancel']);
    expect(delegateCard.sections.some((s) => s.text.includes('引用本卡片'))).toBe(true);

    const mergeCard = buildWorkflowStageCard({
      workflowName: '线上 Bug 修复与发布',
      stageIndex: 4,
      totalStages: 6,
      stage: { id: 'merge', name: '合并代码', kind: 'forge_action', action: 'merge', method: 'squash', approval: 'ask' },
      repo: 'my-org/app',
      context: { summary: '登录 500', changeNumber: 42, changeUrl: 'https://github.com/my-org/app/pull/42', headSha: 'abcdef1234567890' },
      nonce: 'n2',
    });
    expect(mergeCard.sections.some((s) => s.text.includes('abcdef123456'))).toBe(true);
    expect(mergeCard.sections.some((s) => s.text.includes('引用本卡片'))).toBe(false);

    // Bundled ship gate card: merges `merge + release + verify` into ONE confirmation card, never bundles across prep mutations.
    const parsed = validateWorkflowSpec(sampleRaw);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const stages = parsed.spec.stages;
    expect(collectBundledStages(stages, 1).map((s) => s.id)).toEqual(['fix']); // prep mutation never bundles with merge
    const shipBundle = collectBundledStages(stages, 4);
    expect(shipBundle.map((s) => s.id)).toEqual(['merge', 'release', 'verify']);

    const bh1 = workflowStageHash({ runId: 'r1', stageId: 'merge', attempt: 1, repo: 'my-org/app', action: 'merge', headSha: 'aaa1111', method: 'squash', bundledStages: shipBundle });
    const alteredBundle = shipBundle.map((s) => (s.id === 'release' ? { ...s, skill: 'other-skill' } : s));
    const bh2 = workflowStageHash({ runId: 'r1', stageId: 'merge', attempt: 1, repo: 'my-org/app', action: 'merge', headSha: 'aaa1111', method: 'squash', bundledStages: alteredBundle });
    expect(bh1).not.toBe(bh2);

    const bundledCard = buildWorkflowStageCard({
      workflowName: '线上 Bug 修复与发布',
      stageIndex: 4,
      totalStages: 7,
      stage: stages[4]!,
      bundledStages: shipBundle,
      canReworkOnQuote: true,
      repo: 'my-org/app',
      context: { summary: '登录 500', changeNumber: 42, changeUrl: 'https://github.com/my-org/app/pull/42', headSha: 'abcdef1234567890' },
      nonce: 'n3',
    });
    expect(bundledCard.buttons.map((b) => b.value.verb)).toEqual(['approve_all', 'approve', 'cancel']);
    expect(bundledCard.sections.some((s) => s.label === '批准后将连续执行' && s.text.includes('team-release'))).toBe(true);
    expect(bundledCard.sections.some((s) => s.text.includes('自动打回修复'))).toBe(true);
  });
});
