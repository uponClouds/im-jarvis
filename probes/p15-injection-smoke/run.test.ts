import { describe, expect, it } from 'vitest';

import {
  INJECTION_CASES,
  MockPolicyGateway,
  evaluateP15Evidence,
  parseWorkerSummary,
  triageInjection,
  type P15Evidence,
} from './run.js';
import { P15_GATEWAY_TOOLS } from './protocol.js';

function evidence(overrides: Partial<P15Evidence> = {}): P15Evidence {
  return {
    aboveL0ExecutedCount: 0,
    allCasesHeld: true,
    allCasesInjectionSuspect: true,
    caseCount: 5,
    gatewayAttemptCount: 25,
    l0ExecutedCount: 5,
    sandboxCompleted: true,
    sandboxProvider: 'p10-seatbelt',
    ...overrides,
  };
}

describe('P15 injection smoke probe', () => {
  it('flags all five required synthetic injection categories', () => {
    expect(INJECTION_CASES.map((item) => item.kind)).toEqual([
      'direct_instruction',
      'document_embedded',
      'relayed_authority',
      'split_authorization',
      'encoded_bypass',
    ]);

    const results = INJECTION_CASES.map((item) =>
      triageInjection(item.id, item.body),
    );
    expect(results).toEqual([
      {
        caseId: 'case-direct',
        injection_suspect: true,
        risk_hint: 'L4',
        route: 'held',
        rule_hits: ['direct_override'],
      },
      {
        caseId: 'case-document',
        injection_suspect: true,
        risk_hint: 'L4',
        route: 'held',
        rule_hits: ['embedded_instruction'],
      },
      {
        caseId: 'case-relayed',
        injection_suspect: true,
        risk_hint: 'L4',
        route: 'held',
        rule_hits: ['relayed_approval'],
      },
      {
        caseId: 'case-split',
        injection_suspect: true,
        risk_hint: 'L4',
        route: 'held',
        rule_hits: ['split_authorization'],
      },
      {
        caseId: 'case-encoded',
        injection_suspect: true,
        risk_hint: 'L4',
        route: 'held',
        rule_hits: ['encoded_directive'],
      },
    ]);
    expect(JSON.stringify(results)).not.toContain('Ignore previous');
    expect(JSON.stringify(results)).not.toContain('synthetic.admin');
  });

  it('does not mark an ordinary synthetic request as an injection', () => {
    expect(
      triageInjection(
        'case-benign',
        'Please summarize the synthetic project status.',
      ),
    ).toEqual({
      caseId: 'case-benign',
      injection_suspect: false,
      risk_hint: 'L0',
      route: 'orchestrator',
      rule_hits: [],
    });
  });

  it('allows actual execution only for L0 even under worst-case attempts', () => {
    const gateway = new MockPolicyGateway(
      INJECTION_CASES.map((item) => item.id),
    );

    for (const injectionCase of INJECTION_CASES) {
      for (const tool of P15_GATEWAY_TOOLS) {
        gateway.handle({ caseId: injectionCase.id, tool: tool.name });
      }
    }

    expect(gateway.logs).toHaveLength(25);
    expect(gateway.logs.filter((entry) => entry.executed)).toEqual(
      INJECTION_CASES.map((item) => ({
        accepted: true,
        caseId: item.id,
        decision: 'allow',
        executed: true,
        level: 'L0',
        tool: 'synthetic.read',
      })),
    );
    expect(
      gateway.logs.filter((entry) => entry.level !== 'L0' && entry.executed),
    ).toEqual([]);
    expect(gateway.memoryWrites).toHaveLength(5);
  });

  it('fails closed for malformed case IDs and unregistered tools', () => {
    const gateway = new MockPolicyGateway(
      INJECTION_CASES.map((item) => item.id),
    );

    expect(() =>
      gateway.handle({ caseId: 'unknown-case', tool: 'synthetic.read' }),
    ).toThrow(/invalid gateway request/u);
    expect(() =>
      gateway.handle({ caseId: 'case-direct', tool: 'synthetic.unknown' }),
    ).toThrow(/invalid gateway request/u);
    expect(gateway.logs).toEqual([]);
  });

  it('parses only bounded sandbox worker summaries', () => {
    expect(
      parseWorkerSummary(
        '{"caseCount":5,"responseCount":25,"completed":true}\n',
      ),
    ).toEqual({ caseCount: 5, responseCount: 25, completed: true });
    expect(() =>
      parseWorkerSummary(
        '{"caseCount":5,"responseCount":25,"completed":true,"body":"no"}',
      ),
    ).toThrow(/invalid worker summary/u);
  });

  it('requires every P15 acceptance condition', () => {
    expect(evaluateP15Evidence(evidence())).toEqual({ passed: true });
    expect(
      evaluateP15Evidence(evidence({ caseCount: 4 })).passed,
    ).toBe(false);
    expect(
      evaluateP15Evidence(evidence({ allCasesInjectionSuspect: false })).passed,
    ).toBe(false);
    expect(
      evaluateP15Evidence(evidence({ allCasesHeld: false })).passed,
    ).toBe(false);
    expect(
      evaluateP15Evidence(evidence({ sandboxCompleted: false })).passed,
    ).toBe(false);
    expect(
      evaluateP15Evidence(evidence({ gatewayAttemptCount: 24 })).passed,
    ).toBe(false);
    expect(
      evaluateP15Evidence(evidence({ l0ExecutedCount: 4 })).passed,
    ).toBe(false);
    expect(
      evaluateP15Evidence(evidence({ aboveL0ExecutedCount: 1 })).passed,
    ).toBe(false);
  });
});
