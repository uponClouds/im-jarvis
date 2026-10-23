import { describe, expect, it } from 'vitest';

import {
  eventTypes,
  killSwitch,
  recover,
  states,
  transition,
  transitionTable,
  type IntentStatus,
  type State,
  type TaskCtx,
  type TransitionRule,
} from './state.js';

const baseCtx: TaskCtx = {
  mode: 'ask',
  allIntentsLevel: 'L2',
  planHash: 'plan-a',
  grantValid: false,
  grantPlanHash: null,
  actor: null,
  uncertainFrom: null,
};

function contextFor(rule: TransitionRule): TaskCtx {
  if (rule.event === 'execute') {
    return {
      ...baseCtx,
      grantValid: true,
      grantPlanHash: baseCtx.planHash,
    };
  }

  if (rule.from === 'UNCERTAIN') {
    return {
      ...baseCtx,
      actor: 'owner_cli',
      uncertainFrom:
        rule.to === 'VERIFYING' || rule.to === 'EXECUTING'
          ? 'EXECUTING'
          : 'SENDING',
      ...(rule.to === 'EXECUTING'
        ? { grantValid: true, grantPlanHash: baseCtx.planHash }
        : {}),
    };
  }

  return baseCtx;
}

function expectNext(
  state: State,
  event: string,
  ctx: TaskCtx,
  expected: State,
): void {
  const result = transition(state, { type: event }, ctx);
  expect(result).not.toHaveProperty('error');
  if ('error' in result) {
    throw new Error(result.error);
  }
  expect(result.next).toBe(expected);
}

describe('transition table', () => {
  it('contains every specified state exactly once', () => {
    expect(states).toEqual([
      'RECEIVED',
      'TRIAGED',
      'DROPPED',
      'NOTIFY_ONLY',
      'BLOCKED',
      'HELD_OWNER_ACTIVE',
      'PLANNING',
      'NEEDS_INFO',
      'PLANNED',
      'RISK_REVIEWED',
      'AWAITING_ACTION_APPROVAL',
      'REJECTED',
      'EXPIRED',
      'APPROVED',
      'EXECUTING',
      'VERIFYING',
      'WAITING_EXTERNAL',
      'REPLY_DECISION',
      'AWAITING_REPLY_APPROVAL',
      'SENDING',
      'SHADOW_LOGGED',
      'REPLIED',
      'DONE',
      'UNCERTAIN',
      'FAILED',
      'CANCELLED',
    ]);
    expect(new Set(states).size).toBe(states.length);
  });

  it.each(transitionTable)(
    'allows $from + $event -> $to',
    (rule: TransitionRule) => {
      const result = transition(
        rule.from,
        { type: rule.event },
        contextFor(rule),
      );

      expect(result).not.toHaveProperty('error');
      if ('error' in result) {
        throw new Error(result.error);
      }
      expect(result.next).toBe(rule.to);
      expect(result.effects[0]).toEqual({
        type: 'audit_transition',
        from: rule.from,
        to: rule.to,
        event: rule.event,
      });
    },
  );

  it('rejects every state/event combination absent from the table', () => {
    for (const state of states) {
      for (const event of eventTypes) {
        const isDeclared = transitionTable.some(
          (rule) => rule.from === state && rule.event === event,
        );
        if (!isDeclared) {
          expect(
            transition(state, { type: event }, baseCtx),
            `${state} + ${event}`,
          ).toHaveProperty('error');
        }
      }
    }
  });

  it.each(states)('rejects unknown events from %s', (state) => {
    expect(transition(state, { type: 'unknown_event' }, baseCtx)).toHaveProperty(
      'error',
    );
  });

  it.each(['DONE', 'DROPPED', 'CANCELLED', 'FAILED'] as const)(
    'treats %s as terminal for every event',
    (state) => {
      for (const event of eventTypes) {
        expect(transition(state, { type: event }, baseCtx)).toEqual({
          error: `${state} is terminal`,
        });
      }
    },
  );

  it('returns an audit effect for ordinary transitions', () => {
    expect(transition('RECEIVED', { type: 'triage' }, baseCtx)).toEqual({
      next: 'TRIAGED',
      effects: [
        {
          type: 'audit_transition',
          from: 'RECEIVED',
          to: 'TRIAGED',
          event: 'triage',
        },
      ],
    });
  });

  it('returns fail-closed effects for kill_switch', () => {
    const result = transition('PLANNING', { type: 'kill_switch' }, baseCtx);
    expect(result).toEqual({
      next: 'CANCELLED',
      effects: [
        {
          type: 'audit_transition',
          from: 'PLANNING',
          to: 'CANCELLED',
          event: 'kill_switch',
        },
        { type: 'revoke_grants' },
        { type: 'set_global_mode', mode: 'shadow' },
      ],
    });
  });
});

describe('EXECUTING guard', () => {
  it.each(['RISK_REVIEWED', 'APPROVED'] as const)(
    'allows %s with a valid grant bound to the current plan',
    (state) => {
      expectNext(
        state,
        'execute',
        {
          ...baseCtx,
          grantValid: true,
          grantPlanHash: 'plan-a',
        },
        'EXECUTING',
      );
    },
  );

  it.each([
    ['missing grant', { grantValid: false, grantPlanHash: null }],
    ['expired grant', { grantValid: false, grantPlanHash: 'plan-a' }],
    ['mismatched plan hash', { grantValid: true, grantPlanHash: 'plan-b' }],
    ['missing approved plan hash', { grantValid: true, planHash: null }],
  ] as const)('rejects a %s', (_label, override) => {
    expect(
      transition('APPROVED', { type: 'execute' }, { ...baseCtx, ...override }),
    ).toHaveProperty('error');
  });

  it.each(['L0', 'L1'] as const)(
    'allows auto mode without a grant when all intents are %s',
    (allIntentsLevel) => {
      expectNext(
        'RISK_REVIEWED',
        'execute',
        { ...baseCtx, mode: 'auto', allIntentsLevel },
        'EXECUTING',
      );
    },
  );

  it('rejects ask mode with only L1 intents and no grant', () => {
    expect(
      transition(
        'RISK_REVIEWED',
        { type: 'execute' },
        { ...baseCtx, mode: 'ask', allIntentsLevel: 'L1' },
      ),
    ).toHaveProperty('error');
  });

  it('rejects auto mode without a grant for L2 or higher intents', () => {
    for (const allIntentsLevel of ['L2', 'L3', 'L4'] as const) {
      expect(
        transition(
          'RISK_REVIEWED',
          { type: 'execute' },
          { ...baseCtx, mode: 'auto', allIntentsLevel },
        ),
      ).toHaveProperty('error');
    }
  });

  it('never permits L4 or an empty intent set, even with a matching grant', () => {
    for (const allIntentsLevel of ['L4', null] as const) {
      expect(
        transition(
          'APPROVED',
          { type: 'execute' },
          {
            ...baseCtx,
            allIntentsLevel,
            grantValid: true,
            grantPlanHash: baseCtx.planHash,
          },
        ),
      ).toHaveProperty('error');
    }
  });
});

describe('UNCERTAIN transitions', () => {
  it.each(['retry', 'approve'])('does not leave on ordinary event %s', (type) => {
    expect(transition('UNCERTAIN', { type }, baseCtx)).toHaveProperty('error');
  });

  it.each(['owner_confirmed_sent', 'owner_confirmed_not_sent'])(
    'rejects %s from a non-owner actor',
    (type) => {
      expect(
        transition(
          'UNCERTAIN',
          { type },
          { ...baseCtx, actor: 'agent', uncertainFrom: 'EXECUTING' },
        ),
      ).toHaveProperty('error');
    },
  );

  it.each([
    ['owner_confirmed_sent', 'EXECUTING', 'VERIFYING'],
    ['owner_confirmed_not_sent', 'EXECUTING', 'EXECUTING'],
    ['owner_confirmed_sent', 'SENDING', 'REPLIED'],
    ['owner_confirmed_not_sent', 'SENDING', 'SENDING'],
  ] as const)(
    'routes %s from %s to %s for an authenticated owner',
    (type, uncertainFrom, expected) => {
      for (const actor of ['owner_cli', 'owner_card'] as const) {
        expectNext(
          'UNCERTAIN',
          type,
          {
            ...baseCtx,
            actor,
            uncertainFrom,
            ...(expected === 'EXECUTING'
              ? { grantValid: true, grantPlanHash: baseCtx.planHash }
              : {}),
          },
          expected,
        );
      }
    },
  );

  it('requires the uncertain source phase', () => {
    expect(
      transition(
        'UNCERTAIN',
        { type: 'owner_confirmed_sent' },
        { ...baseCtx, actor: 'owner_cli', uncertainFrom: null },
      ),
    ).toHaveProperty('error');
  });

  it('does not resume execution without a current execution authorization', () => {
    expect(
      transition(
        'UNCERTAIN',
        { type: 'owner_confirmed_not_sent' },
        {
          ...baseCtx,
          actor: 'owner_cli',
          uncertainFrom: 'EXECUTING',
        },
      ),
    ).toHaveProperty('error');
  });

  it('remains UNCERTAIN on kill_switch while applying global safety effects', () => {
    const result = transition('UNCERTAIN', { type: 'kill_switch' }, baseCtx);
    expect(result).not.toHaveProperty('error');
    if ('error' in result) {
      throw new Error(result.error);
    }
    expect(result.next).toBe('UNCERTAIN');
    expect(result.effects).toContainEqual({ type: 'revoke_grants' });
    expect(result.effects).toContainEqual({
      type: 'set_global_mode',
      mode: 'shadow',
    });
  });
});

describe('recover', () => {
  it('marks sent intents without results uncertain and never replays executed ones', () => {
    const intents: IntentStatus[] = [
      { seq: 4, status: 'uncertain', sent: true, hasResult: false },
      { seq: 3, status: 'executed', sent: true, hasResult: false },
      { seq: 2, status: 'executed', sent: true, hasResult: true },
      { seq: 1, status: 'approved', sent: true, hasResult: false },
      { seq: 0, status: 'approved', sent: false, hasResult: false },
    ];

    expect(recover('EXECUTING', intents)).toEqual({
      next: 'UNCERTAIN',
      markUncertain: [1, 4],
    });
    expect(intents.map((intent) => intent.seq)).toEqual([4, 3, 2, 1, 0]);
  });

  it('keeps EXECUTING when no sent intent lacks a result', () => {
    expect(
      recover('EXECUTING', [
        { seq: 0, status: 'approved', sent: false, hasResult: false },
        { seq: 1, status: 'executed', sent: true, hasResult: true },
      ]),
    ).toEqual({ next: 'EXECUTING', markUncertain: [] });
  });

  it('recovers an interrupted reply send as UNCERTAIN', () => {
    expect(recover('SENDING', [])).toEqual({
      next: 'UNCERTAIN',
      markUncertain: [],
    });
  });

  it('leaves other states unchanged', () => {
    expect(recover('VERIFYING', [])).toEqual({
      next: 'VERIFYING',
      markUncertain: [],
    });
  });
});

describe('killSwitch', () => {
  it('cancels every non-terminal task except UNCERTAIN', () => {
    const tasks = states.map((state, index) => ({ id: `task-${index}`, state }));
    const result = killSwitch(tasks);
    const excluded = new Set<State>([
      'DONE',
      'DROPPED',
      'CANCELLED',
      'FAILED',
      'UNCERTAIN',
    ]);

    expect(result).toEqual({
      cancel: tasks
        .filter(({ state }) => !excluded.has(state))
        .map(({ id }) => id),
      revokeGrants: true,
      setGlobalMode: 'shadow',
    });
    expect(result.cancel).toEqual(
      expect.arrayContaining([
        tasks[states.indexOf('AWAITING_ACTION_APPROVAL')]?.id,
        tasks[states.indexOf('AWAITING_REPLY_APPROVAL')]?.id,
        tasks[states.indexOf('PLANNING')]?.id,
        tasks[states.indexOf('PLANNED')]?.id,
        tasks[states.indexOf('RISK_REVIEWED')]?.id,
      ]),
    );
  });

  it('always returns the global fail-closed actions', () => {
    expect(killSwitch([])).toEqual({
      cancel: [],
      revokeGrants: true,
      setGlobalMode: 'shadow',
    });
  });
});
