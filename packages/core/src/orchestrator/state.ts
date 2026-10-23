export const states = Object.freeze([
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
] as const);

export type State = (typeof states)[number];

export const eventTypes = Object.freeze([
  'triage',
  'drop',
  'notify',
  'block',
  'hold_owner_active',
  'start_planning',
  'complete',
  'reevaluate',
  'request_info',
  'plan_ready',
  'resume_planning',
  'review_risk',
  'prepare_reply',
  'request_action_approval',
  'execute',
  'reject',
  'expire',
  'approve',
  'execution_complete',
  'interrupt',
  'verification_complete',
  'wait_external',
  'external_ready',
  'request_reply_approval',
  'send_reply',
  'shadow_log',
  'reply_sent',
  'owner_confirmed_sent',
  'owner_confirmed_not_sent',
  'retry',
  'fail',
  'cancel',
  'kill_switch',
] as const);

export type EventType = (typeof eventTypes)[number];

export interface Event {
  type: string;
  [key: string]: unknown;
}

export type Mode = 'shadow' | 'ask' | 'auto';
export type RiskLevel = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
export type UncertainSource = 'EXECUTING' | 'SENDING';

export interface TaskCtx {
  mode: Mode;
  allIntentsLevel: RiskLevel | null;
  planHash: string | null;
  grantValid: boolean;
  grantPlanHash: string | null;
  actor: string | null;
  uncertainFrom: UncertainSource | null;
}

export type Effect =
  | {
      type: 'audit_transition';
      from: State;
      to: State;
      event: EventType;
    }
  | { type: 'revoke_grants' }
  | { type: 'set_global_mode'; mode: 'shadow' };

type ExtraEffect = Exclude<Effect, { type: 'audit_transition' }>;

export interface TransitionRule {
  readonly from: State;
  readonly event: EventType;
  readonly to: State;
  readonly guard?: (ctx: TaskCtx) => boolean;
  readonly guardError?: string;
  readonly effects?: readonly ExtraEffect[];
}

export type IntentState =
  | 'recorded'
  | 'approved'
  | 'executed'
  | 'failed'
  | 'skipped'
  | 'uncertain';

export interface IntentStatus {
  seq: number;
  status: IntentState;
  sent: boolean;
  hasResult: boolean;
}

const terminalStates = new Set<State>([
  'DONE',
  'DROPPED',
  'CANCELLED',
  'FAILED',
]);

function canExecute(ctx: TaskCtx): boolean {
  if (ctx.allIntentsLevel === null || ctx.allIntentsLevel === 'L4') {
    return false;
  }

  const hasMatchingGrant =
    ctx.grantValid &&
    ctx.planHash !== null &&
    ctx.planHash.length > 0 &&
    ctx.grantPlanHash === ctx.planHash;
  const canRunAutomatically =
    ctx.mode === 'auto' &&
    (ctx.allIntentsLevel === 'L0' || ctx.allIntentsLevel === 'L1');

  return hasMatchingGrant || canRunAutomatically;
}

function isOwner(ctx: TaskCtx): boolean {
  return ctx.actor === 'owner_cli' || ctx.actor === 'owner_card';
}

const executionGuardError =
  'execution requires a valid matching grant or auto mode with only L0/L1 intents';
const ownerGuardError =
  'uncertain recovery requires an authenticated owner and the source phase';
const killEffects: readonly ExtraEffect[] = [
  { type: 'revoke_grants' },
  { type: 'set_global_mode', mode: 'shadow' },
];

const workflowRules: readonly TransitionRule[] = [
  { from: 'RECEIVED', event: 'triage', to: 'TRIAGED' },
  { from: 'TRIAGED', event: 'drop', to: 'DROPPED' },
  { from: 'TRIAGED', event: 'notify', to: 'NOTIFY_ONLY' },
  { from: 'TRIAGED', event: 'block', to: 'BLOCKED' },
  {
    from: 'TRIAGED',
    event: 'hold_owner_active',
    to: 'HELD_OWNER_ACTIVE',
  },
  { from: 'TRIAGED', event: 'start_planning', to: 'PLANNING' },
  { from: 'NOTIFY_ONLY', event: 'complete', to: 'DONE' },
  { from: 'BLOCKED', event: 'complete', to: 'DONE' },
  { from: 'HELD_OWNER_ACTIVE', event: 'reevaluate', to: 'TRIAGED' },
  { from: 'PLANNING', event: 'request_info', to: 'NEEDS_INFO' },
  { from: 'PLANNING', event: 'plan_ready', to: 'PLANNED' },
  { from: 'NEEDS_INFO', event: 'resume_planning', to: 'PLANNING' },
  { from: 'PLANNED', event: 'review_risk', to: 'RISK_REVIEWED' },
  {
    from: 'RISK_REVIEWED',
    event: 'prepare_reply',
    to: 'REPLY_DECISION',
  },
  {
    from: 'RISK_REVIEWED',
    event: 'request_action_approval',
    to: 'AWAITING_ACTION_APPROVAL',
  },
  {
    from: 'RISK_REVIEWED',
    event: 'execute',
    to: 'EXECUTING',
    guard: canExecute,
    guardError: executionGuardError,
  },
  {
    from: 'AWAITING_ACTION_APPROVAL',
    event: 'reject',
    to: 'REJECTED',
  },
  {
    from: 'AWAITING_ACTION_APPROVAL',
    event: 'expire',
    to: 'EXPIRED',
  },
  {
    from: 'AWAITING_ACTION_APPROVAL',
    event: 'approve',
    to: 'APPROVED',
  },
  { from: 'REJECTED', event: 'prepare_reply', to: 'REPLY_DECISION' },
  { from: 'EXPIRED', event: 'prepare_reply', to: 'REPLY_DECISION' },
  {
    from: 'APPROVED',
    event: 'execute',
    to: 'EXECUTING',
    guard: canExecute,
    guardError: executionGuardError,
  },
  { from: 'EXECUTING', event: 'execution_complete', to: 'VERIFYING' },
  { from: 'EXECUTING', event: 'interrupt', to: 'UNCERTAIN' },
  {
    from: 'VERIFYING',
    event: 'verification_complete',
    to: 'REPLY_DECISION',
  },
  { from: 'VERIFYING', event: 'wait_external', to: 'WAITING_EXTERNAL' },
  { from: 'WAITING_EXTERNAL', event: 'external_ready', to: 'VERIFYING' },
  {
    from: 'REPLY_DECISION',
    event: 'request_reply_approval',
    to: 'AWAITING_REPLY_APPROVAL',
  },
  { from: 'REPLY_DECISION', event: 'send_reply', to: 'SENDING' },
  { from: 'REPLY_DECISION', event: 'shadow_log', to: 'SHADOW_LOGGED' },
  { from: 'AWAITING_REPLY_APPROVAL', event: 'approve', to: 'SENDING' },
  { from: 'AWAITING_REPLY_APPROVAL', event: 'reject', to: 'SHADOW_LOGGED' },
  { from: 'AWAITING_REPLY_APPROVAL', event: 'expire', to: 'SHADOW_LOGGED' },
  { from: 'SENDING', event: 'reply_sent', to: 'REPLIED' },
  { from: 'SENDING', event: 'interrupt', to: 'UNCERTAIN' },
  { from: 'SHADOW_LOGGED', event: 'complete', to: 'DONE' },
  { from: 'REPLIED', event: 'complete', to: 'DONE' },
  {
    from: 'UNCERTAIN',
    event: 'owner_confirmed_sent',
    to: 'VERIFYING',
    guard: (ctx) => isOwner(ctx) && ctx.uncertainFrom === 'EXECUTING',
    guardError: ownerGuardError,
  },
  {
    from: 'UNCERTAIN',
    event: 'owner_confirmed_not_sent',
    to: 'EXECUTING',
    guard: (ctx) =>
      isOwner(ctx) && ctx.uncertainFrom === 'EXECUTING' && canExecute(ctx),
    guardError: `${ownerGuardError}; resuming execution also requires current authorization`,
  },
  {
    from: 'UNCERTAIN',
    event: 'owner_confirmed_sent',
    to: 'REPLIED',
    guard: (ctx) => isOwner(ctx) && ctx.uncertainFrom === 'SENDING',
    guardError: ownerGuardError,
  },
  {
    from: 'UNCERTAIN',
    event: 'owner_confirmed_not_sent',
    to: 'SENDING',
    guard: (ctx) => isOwner(ctx) && ctx.uncertainFrom === 'SENDING',
    guardError: ownerGuardError,
  },
];

const globallyCancellableStates = states.filter(
  (state) => !terminalStates.has(state) && state !== 'UNCERTAIN',
);

const globalRules: readonly TransitionRule[] = globallyCancellableStates.flatMap(
  (from): TransitionRule[] => [
    { from, event: 'fail', to: 'FAILED' },
    { from, event: 'cancel', to: 'CANCELLED' },
    {
      from,
      event: 'kill_switch',
      to: 'CANCELLED',
      effects: killEffects,
    },
  ],
);

function freezeRule(rule: TransitionRule): TransitionRule {
  const effects = rule.effects?.map((effect) => Object.freeze({ ...effect }));
  return Object.freeze({
    ...rule,
    ...(effects === undefined ? {} : { effects: Object.freeze(effects) }),
  });
}

export const transitionTable: readonly TransitionRule[] = Object.freeze(
  [
    ...workflowRules,
    ...globalRules,
    {
      from: 'UNCERTAIN',
      event: 'kill_switch',
      to: 'UNCERTAIN',
      effects: killEffects,
    },
  ].map((rule) => freezeRule(rule as TransitionRule)),
);

function materializeEffects(rule: TransitionRule): Effect[] {
  return [
    {
      type: 'audit_transition',
      from: rule.from,
      to: rule.to,
      event: rule.event,
    },
    ...(rule.effects ?? []).map((effect) => ({ ...effect })),
  ];
}

export function transition(
  state: State,
  event: Event,
  ctx: TaskCtx,
): { next: State; effects: Effect[] } | { error: string } {
  if (terminalStates.has(state)) {
    return { error: `${state} is terminal` };
  }

  const candidates = transitionTable.filter(
    (rule) => rule.from === state && rule.event === event.type,
  );
  if (candidates.length === 0) {
    return { error: `invalid transition: ${state} + ${event.type}` };
  }

  const rule = candidates.find((candidate) => candidate.guard?.(ctx) ?? true);
  if (rule === undefined) {
    return { error: candidates[0]?.guardError ?? 'transition guard rejected' };
  }

  return { next: rule.to, effects: materializeEffects(rule) };
}

export function recover(
  state: State,
  intents: IntentStatus[],
): { next: State; markUncertain: number[] } {
  if (state === 'SENDING') {
    return { next: 'UNCERTAIN', markUncertain: [] };
  }

  if (state !== 'EXECUTING') {
    return { next: state, markUncertain: [] };
  }

  const markUncertain = intents
    .filter(
      (intent) =>
        intent.sent && !intent.hasResult && intent.status !== 'executed',
    )
    .map((intent) => intent.seq)
    .sort((left, right) => left - right);

  return {
    next: markUncertain.length > 0 ? 'UNCERTAIN' : 'EXECUTING',
    markUncertain,
  };
}

export function killSwitch(
  tasks: { id: string; state: State }[],
): { cancel: string[]; revokeGrants: true; setGlobalMode: 'shadow' } {
  return {
    cancel: tasks
      .filter(
        ({ state }) => !terminalStates.has(state) && state !== 'UNCERTAIN',
      )
      .map(({ id }) => id),
    revokeGrants: true,
    setGlobalMode: 'shadow',
  };
}
