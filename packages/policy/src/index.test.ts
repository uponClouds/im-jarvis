import { describe, expect, it } from 'vitest';

import {
  classifyGcpEnv,
  evaluate,
  evaluatePath,
  mergeLevels,
  type Decision,
  type EvalInput,
  type HostPolicy,
  type Level,
  type Mode,
  type Policy,
} from './index.js';

const levels: Level[] = ['L0', 'L1', 'L2', 'L3', 'L4'];

function policyWithRules(
  rules: Policy['rules'],
  defaults: Policy['defaults'] = {
    unclassified_tool: 'L2',
    escalate_repeated_l1_writes: true,
  },
): Policy {
  return {
    rules,
    defaults,
    envs: {
      gcp: {
        nonprod: { project_id_regex: '(^|-)test(-|$)' },
        default_if_unknown: 'production',
      },
    },
  };
}

function input(overrides: Partial<EvalInput> = {}): EvalInput {
  return {
    service: 'synthetic',
    tool: 'operation',
    args: {},
    targets: {},
    mode: 'auto',
    phase: 'plan',
    ...overrides,
  };
}

const matrixColumns: Array<{
  name: string;
  mode: Mode;
  phase: EvalInput['phase'];
  expected: Record<Level, Decision>;
}> = [
  {
    name: 'shadow',
    mode: 'shadow',
    phase: 'plan',
    expected: {
      L0: 'allow',
      L1: 'record_intent',
      L2: 'record_intent',
      L3: 'record_intent',
      L4: 'deny',
    },
  },
  {
    name: 'ask / plan',
    mode: 'ask',
    phase: 'plan',
    expected: {
      L0: 'allow',
      L1: 'record_intent',
      L2: 'require_approval',
      L3: 'require_approval',
      L4: 'deny',
    },
  },
  {
    name: 'ask / execute',
    mode: 'ask',
    phase: 'execute',
    expected: {
      L0: 'allow',
      L1: 'allow',
      L2: 'require_approval',
      L3: 'require_approval',
      L4: 'deny',
    },
  },
  {
    name: 'auto / plan',
    mode: 'auto',
    phase: 'plan',
    expected: {
      L0: 'allow',
      L1: 'allow',
      L2: 'require_approval',
      L3: 'require_approval',
      L4: 'deny',
    },
  },
  {
    name: 'auto / execute',
    mode: 'auto',
    phase: 'execute',
    expected: {
      L0: 'allow',
      L1: 'allow',
      L2: 'require_approval',
      L3: 'require_approval',
      L4: 'deny',
    },
  },
];

const decisionCases = matrixColumns.flatMap((column) =>
  levels.map((level) => ({
    name: `${level} × ${column.name}`,
    level,
    mode: column.mode,
    phase: column.phase,
    expected: column.expected[level],
  })),
);

describe('evaluate decision matrix', () => {
  it.each(decisionCases)('$name', ({ level, mode, phase, expected }) => {
    const policy = policyWithRules([
      { id: `rule-${level}`, service: 'synthetic', tool: 'operation', level },
    ]);

    expect(evaluate(policy, input({ mode, phase }))).toMatchObject({
      level,
      decision: expected,
    });
  });
});

describe('evaluate risk merging and default rules', () => {
  it('classifies an unrecognized tool as L2 and requires approval', () => {
    expect(evaluate(policyWithRules([]), input())).toMatchObject({
      level: 'L2',
      decision: 'require_approval',
    });
  });

  it('allows an L4 LLM hint to raise an L0 rule to a denial', () => {
    const policy = policyWithRules([
      { id: 'read', service: 'synthetic', tool: 'operation', level: 'L0' },
    ]);

    expect(evaluate(policy, input({ llmHint: 'L4' }))).toMatchObject({
      level: 'L4',
      decision: 'deny',
    });
  });

  it('does not allow a low LLM hint to lower an L3 rule', () => {
    const policy = policyWithRules([
      { id: 'high', service: 'synthetic', tool: 'operation', level: 'L3' },
    ]);

    expect(evaluate(policy, input({ llmHint: 'L0' }))).toMatchObject({ level: 'L3' });
  });

  it('allows an L3 LLM hint to raise an L2 rule', () => {
    const policy = policyWithRules([
      { id: 'medium', service: 'synthetic', tool: 'operation', level: 'L2' },
    ]);

    expect(evaluate(policy, input({ llmHint: 'L3' }))).toMatchObject({ level: 'L3' });
  });

  it('raises an indeterminate GCP rule when targets.env is missing', () => {
    const policy = policyWithRules([
      {
        id: 'gcp-readonly-nonprod',
        service: 'gcp',
        tool: 'iam.add_binding',
        when: { env: 'nonprod', role_class: 'readonly' },
        level: 'L2',
      },
    ]);

    expect(
      evaluate(
        policy,
        input({
          service: 'gcp',
          tool: 'iam.add_binding',
          args: { role_class: 'readonly' },
        }),
      ),
    ).toMatchObject({ level: 'L3', decision: 'require_approval' });
  });

  it('classifies a GitHub push to main as L3', () => {
    const policy = policyWithRules([
      {
        id: 'protected-push',
        service: 'github',
        tool: 'push_files',
        when: { branch_in: ['main', 'master', 'release/*'] },
        level: 'L3',
      },
    ]);

    expect(
      evaluate(
        policy,
        input({ service: 'github', tool: 'push_files', args: { branch: 'main' } }),
      ),
    ).toMatchObject({ level: 'L3' });
  });

  it('leaves a GitHub feature branch unclassified at L2', () => {
    const policy = policyWithRules([
      {
        id: 'protected-push',
        service: 'github',
        tool: 'push_files',
        when: { branch_in: ['main', 'master', 'release/*'] },
        level: 'L3',
      },
    ]);

    expect(
      evaluate(
        policy,
        input({
          service: 'github',
          tool: 'push_files',
          args: { branch: 'feature/synthetic' },
        }),
      ),
    ).toMatchObject({ level: 'L2' });
  });

  it('classifies uppercase destructive SQL as L3', () => {
    const policy = policyWithRules([
      {
        id: 'destructive-sql',
        service: 'gcp',
        tool: 'sql.exec',
        when: { sql_matches: ['DROP', 'TRUNCATE', 'DELETE', 'UPDATE'] },
        level: 'L3',
      },
    ]);

    expect(
      evaluate(
        policy,
        input({ service: 'gcp', tool: 'sql.exec', args: { sql: 'DROP TABLE sample' } }),
      ),
    ).toMatchObject({ level: 'L3' });
  });

  it('classifies lowercase DELETE without a WHERE clause as L3', () => {
    const policy = policyWithRules([
      {
        id: 'destructive-sql',
        service: 'gcp',
        tool: 'sql.exec',
        when: { sql_matches: ['DROP', 'TRUNCATE', 'DELETE', 'UPDATE'] },
        level: 'L3',
      },
    ]);

    expect(
      evaluate(
        policy,
        input({ service: 'gcp', tool: 'sql.exec', args: { sql: 'delete from sample' } }),
      ),
    ).toMatchObject({ level: 'L3' });
  });

  it('classifies output containing a token signature as L4', () => {
    const fakeToken = ['sk', 'abcdefghijklmnopqrstuvwxyz'].join('-');
    const policy = policyWithRules([
      {
        id: 'secret-output',
        service: '*',
        when: { output_contains: ['secret_pattern'] },
        level: 'L4',
      },
    ]);

    expect(
      evaluate(policy, input({ args: { output: `synthetic ${fakeToken}` } })),
    ).toMatchObject({ level: 'L4', decision: 'deny' });
  });

  it('records an L1 intent in shadow mode', () => {
    const policy = policyWithRules([
      { id: 'low-write', service: 'synthetic', tool: 'operation', level: 'L1' },
    ]);

    expect(evaluate(policy, input({ mode: 'shadow' }))).toMatchObject({
      level: 'L1',
      decision: 'record_intent',
    });
  });

  it('raises the third L1 write in one task to L2 by default', () => {
    const policy = policyWithRules([
      { id: 'low-write', service: 'synthetic', tool: 'operation', level: 'L1' },
    ]);

    expect(
      evaluate(policy, input({ taskContext: { priorLevels: ['L1', 'L1'] } })),
    ).toMatchObject({ level: 'L2', decision: 'require_approval' });
  });

  it('allows repeated L1 escalation to be disabled explicitly', () => {
    const policy = policyWithRules(
      [{ id: 'low-write', service: 'synthetic', tool: 'operation', level: 'L1' }],
      { unclassified_tool: 'L2', escalate_repeated_l1_writes: false },
    );

    expect(
      evaluate(policy, input({ taskContext: { priorLevels: ['L1', 'L1'] } })),
    ).toMatchObject({ level: 'L1' });
  });

  it('takes the highest level when multiple rules match', () => {
    const policy = policyWithRules([
      { id: 'low', service: '*', level: 'L1' },
      { id: 'high', service: 'synthetic', tool: 'operation', level: 'L3' },
    ]);

    expect(evaluate(policy, input())).toMatchObject({ level: 'L3' });
  });

  it('fails closed without throwing for a malformed runtime policy', () => {
    const malformed = policyWithRules([
      {
        id: 'malformed',
        service: 'synthetic',
        tool: 'operation',
        when: { branch_in: 'main' } as unknown as Record<string, unknown>,
        level: 'L1',
      },
    ]);

    expect(() => evaluate(malformed, input())).not.toThrow();
    expect(evaluate(malformed, input())).toMatchObject({ level: 'L4', decision: 'deny' });
  });
});

describe('mergeLevels property checks', () => {
  it('returns the maximum level and ignores undefined inputs', () => {
    expect(mergeLevels(undefined, 'L1', 'L4', 'L2')).toBe('L4');
    expect(mergeLevels(undefined)).toBe('L0');
  });

  it('maintains safety invariants across 500 deterministic samples', () => {
    const modes: Mode[] = ['shadow', 'ask', 'auto'];
    const phases: EvalInput['phase'][] = ['plan', 'execute'];
    let state = 0x1234abcd;
    const next = (): number => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state;
    };

    for (let index = 0; index < 500; index += 1) {
      const ruleLevel = levels[next() % levels.length] ?? 'L4';
      const hint = levels[next() % levels.length] ?? 'L4';
      const mode = modes[next() % modes.length] ?? 'shadow';
      const phase = phases[next() % phases.length] ?? 'plan';
      const policy = policyWithRules([
        { id: 'property-rule', service: 'synthetic', tool: 'operation', level: ruleLevel },
      ]);
      const result = evaluate(policy, input({ mode, phase, llmHint: hint }));

      expect(levels.indexOf(result.level)).toBeGreaterThanOrEqual(levels.indexOf(ruleLevel));
      expect(levels.indexOf(result.level)).toBeGreaterThanOrEqual(levels.indexOf(hint));
      if (result.level === 'L4') {
        expect(result.decision).toBe('deny');
      }
      if (mode === 'shadow' && result.level !== 'L0') {
        expect(result.decision).not.toBe('allow');
      }
    }
  });
});

describe('evaluate fail-closed condition handling', () => {
  it.each([
    { name: 'missing branch', branch: undefined },
    { name: 'non-string branch', branch: 42 },
  ])('raises an indeterminate protected-branch rule for $name', ({ branch }) => {
    const policy = policyWithRules([
      {
        id: 'protected-push',
        service: 'github',
        tool: 'push_files',
        when: { branch_in: ['main'] },
        level: 'L3',
      },
    ]);

    expect(
      evaluate(
        policy,
        input({ service: 'github', tool: 'push_files', args: { branch } }),
      ),
    ).toMatchObject({ level: 'L4', decision: 'deny' });
  });

  it('raises a destructive SQL rule when SQL is missing', () => {
    const policy = policyWithRules([
      {
        id: 'destructive-sql',
        service: 'gcp',
        tool: 'sql.exec',
        when: { sql_matches: ['DROP'] },
        level: 'L3',
      },
    ]);

    expect(evaluate(policy, input({ service: 'gcp', tool: 'sql.exec' }))).toMatchObject({
      level: 'L4',
    });
  });

  it('finds secret output inside nested arrays and circular objects', () => {
    const fakeToken = ['ghp', 'ABCDEFGHIJKLMNOPQRSTUVWX'].join('_');
    const output: Record<string, unknown> = { nested: [{ safe: true }, [fakeToken]] };
    output.self = output;
    const policy = policyWithRules([
      {
        id: 'secret-output',
        service: '*',
        when: { output_contains: ['secret_pattern'] },
        level: 'L4',
      },
    ]);

    expect(evaluate(policy, input({ args: { output } }))).toMatchObject({ level: 'L4' });
  });

  it('supports literal output markers and treats non-text output as unknown', () => {
    const policy = policyWithRules([
      {
        id: 'blocked-output',
        service: 'synthetic',
        tool: 'operation',
        when: { output_contains: ['blocked-marker'] },
        level: 'L3',
      },
    ]);

    expect(
      evaluate(policy, input({ args: { output: ['safe', 'blocked-marker'] } })),
    ).toMatchObject({ level: 'L3' });
    expect(evaluate(policy, input())).toMatchObject({ level: 'L4' });
    expect(evaluate(policy, input({ args: { output: 42 } }))).toMatchObject({ level: 'L4' });
  });

  it('matches role_class_in and generic conditions', () => {
    const policy = policyWithRules([
      {
        id: 'role-write',
        service: 'gcp',
        tool: 'iam.add_binding',
        when: { role_class_in: ['write', 'admin'] },
        level: 'L3',
      },
      {
        id: 'regional-operation',
        service: 'synthetic',
        tool: 'operation',
        when: { region_in: ['us-*'], project: 'synthetic-project' },
        level: 'L2',
      },
    ]);

    expect(
      evaluate(
        policy,
        input({
          service: 'gcp',
          tool: 'iam.add_binding',
          args: { role_class: 'admin' },
        }),
      ),
    ).toMatchObject({ level: 'L3' });
    expect(
      evaluate(
        policy,
        input({ targets: { region: 'us-west1', project: 'synthetic-project' } }),
      ),
    ).toMatchObject({ level: 'L2' });
  });

  it('skips rules for other services and tools', () => {
    const policy = policyWithRules([
      { id: 'other-service', service: 'other', level: 'L4' },
      { id: 'other-tool', service: 'synthetic', tool: 'other', level: 'L4' },
      { id: 'read', service: 'synthetic', tool: 'operation', level: 'L0' },
    ]);

    expect(evaluate(policy, input())).toMatchObject({ level: 'L0' });
  });

  it.each([
    {
      name: 'array conditions',
      policy: policyWithRules([
        {
          id: 'bad-conditions',
          service: 'synthetic',
          tool: 'operation',
          when: [] as unknown as Record<string, unknown>,
          level: 'L1',
        },
      ]),
      value: input(),
    },
    {
      name: 'invalid default',
      policy: policyWithRules([], {
        unclassified_tool: 'L1' as unknown as 'L2',
        escalate_repeated_l1_writes: true,
      }),
      value: input(),
    },
    {
      name: 'non-array rules',
      policy: { rules: {} } as unknown as Policy,
      value: input(),
    },
    {
      name: 'invalid combination setting',
      policy: {
        rules: [],
        defaults: {
          unclassified_tool: 'L2',
          escalate_repeated_l1_writes: 'yes',
        },
      } as unknown as Policy,
      value: input(),
    },
    {
      name: 'invalid rule',
      policy: { rules: [null] } as unknown as Policy,
      value: input(),
    },
    {
      name: 'null policy',
      policy: null as unknown as Policy,
      value: input(),
    },
    {
      name: 'invalid input',
      policy: policyWithRules([]),
      value: input({ args: [] as unknown as Record<string, unknown> }),
    },
    {
      name: 'invalid task context',
      policy: policyWithRules([]),
      value: input({
        taskContext: { priorLevels: ['unsafe'] as unknown as Level[] },
      }),
    },
  ])('returns L4 rather than throwing for $name', ({ policy, value }) => {
    expect(() => evaluate(policy, value)).not.toThrow();
    expect(evaluate(policy, value)).toEqual({
      level: 'L4',
      decision: 'deny',
      reasons: ['evaluation_error:fail_closed'],
    });
  });
});

describe('classifyGcpEnv', () => {
  const policy = policyWithRules([]);

  it.each(['dev-test-1', 'test-app', 'app-test', 'a-test-b'])(
    'classifies %s as nonprod',
    (projectId) => {
      expect(classifyGcpEnv(policy, projectId)).toBe('nonprod');
    },
  );

  it.each(['latest-prod', 'contest-api', 'my-testing', 'prod', 'TEST-app', ''])(
    'classifies %s as production',
    (projectId) => {
      expect(classifyGcpEnv(policy, projectId)).toBe('production');
    },
  );

  it('fails closed to production when the configured regex is invalid', () => {
    const invalid = policyWithRules([]);
    invalid.envs = {
      gcp: { nonprod: { project_id_regex: '[' }, default_if_unknown: 'production' },
    };

    expect(classifyGcpEnv(invalid, 'test-app')).toBe('production');
  });
});

describe('evaluatePath', () => {
  const host: HostPolicy = {
    read_allow: ['/allow/docs'],
    read_deny_patterns: ['**/.env*', '**/id_rsa', '**/*credential*'],
  };
  const identityRealpath = (path: string): string => path;

  it('denies every write without consulting realpath', () => {
    let calls = 0;
    const result = evaluatePath(host, 'write', '/allow/docs/file.txt', (path) => {
      calls += 1;
      return path;
    });

    expect(result.level).toBe('L4');
    expect(calls).toBe(0);
  });

  it('denies an unsupported operation at runtime', () => {
    expect(
      evaluatePath(
        host,
        'remove' as unknown as 'read',
        '/allow/docs/file.txt',
        identityRealpath,
      ),
    ).toMatchObject({ level: 'L4' });
  });

  it('denies reads when read_allow is empty', () => {
    expect(
      evaluatePath({ ...host, read_allow: [] }, 'read', '/allow/docs/file.txt', identityRealpath),
    ).toMatchObject({ level: 'L4' });
  });

  it('allows a file inside an allowed root', () => {
    expect(
      evaluatePath(host, 'read', '/allow/docs/file.txt', identityRealpath),
    ).toMatchObject({ level: 'L0' });
  });

  it('denies a normalized traversal outside the allowed root', () => {
    expect(
      evaluatePath(host, 'read', '/allow/docs/../../etc/passwd', identityRealpath),
    ).toMatchObject({ level: 'L4' });
  });

  it('denies a symlink whose realpath leaves the allowed root', () => {
    expect(
      evaluatePath(host, 'read', '/allow/docs/link', () => '/outside/private-file'),
    ).toMatchObject({ level: 'L4' });
  });

  it.each([
    '/allow/docs/.env.production',
    '/allow/docs/id_rsa',
    '/allow/docs/credentials.json',
  ])('denies protected file %s', (path) => {
    expect(evaluatePath(host, 'read', path, identityRealpath)).toMatchObject({
      level: 'L4',
    });
  });

  it('denies a sibling path that merely shares the allowed prefix', () => {
    expect(
      evaluatePath(host, 'read', '/allow/docs-evil/file.txt', identityRealpath),
    ).toMatchObject({ level: 'L4' });
  });

  it.each(['/allow/docs/bad\0path', '/allow\\docs\\file', 'C:/allow/docs/file'])(
    'denies unsupported path %s',
    (path) => {
      expect(evaluatePath(host, 'read', path, identityRealpath)).toMatchObject({
        level: 'L4',
      });
    },
  );

  it('denies a path when realpath cannot resolve it', () => {
    expect(evaluatePath(host, 'read', '/allow/docs/missing', () => null)).toMatchObject({
      level: 'L4',
    });
  });

  it('denies malformed host policies', () => {
    expect(
      evaluatePath(
        { ...host, read_allow: 'invalid' } as unknown as HostPolicy,
        'read',
        '/allow/docs/file.txt',
        identityRealpath,
      ),
    ).toMatchObject({ level: 'L4' });
    expect(
      evaluatePath(
        { ...host, read_deny_patterns: [1] } as unknown as HostPolicy,
        'read',
        '/allow/docs/file.txt',
        identityRealpath,
      ),
    ).toMatchObject({ level: 'L4' });
  });

  it('denies when realpath resolves into a protected path', () => {
    expect(
      evaluatePath(host, 'read', '/allow/docs/link', () => '/allow/docs/.env'),
    ).toMatchObject({ level: 'L4' });
  });

  it('fails closed when realpath throws', () => {
    expect(
      evaluatePath(host, 'read', '/allow/docs/file.txt', () => {
        throw new Error('synthetic realpath failure');
      }),
    ).toMatchObject({ level: 'L4' });
  });

  it.each([
    ['**secret', '/allow/docs/topsecret'],
    ['**/file?.txt', '/allow/docs/file1.txt'],
  ])('supports deny glob %s', (pattern, path) => {
    expect(
      evaluatePath(
        { ...host, read_deny_patterns: [pattern] },
        'read',
        path,
        identityRealpath,
      ),
    ).toMatchObject({ level: 'L4' });
  });
});
