import type { IngestBatch } from '../../core/src/ingest/index.js';

export const triageStates = Object.freeze([
  'DROPPED',
  'NOTIFY_ONLY',
  'BLOCKED',
  'PLANNING',
] as const);

export type TriageState = (typeof triageStates)[number];
export type RiskHint = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
export type TriageIntent =
  | 'permission'
  | 'question'
  | 'ops'
  | 'chase'
  | 'notify'
  | 'chitchat'
  | 'other';
export type SenderScope = 'internal' | 'external' | 'unknown';

export interface ClassifierInput {
  conversationType: 'p2p' | 'group';
  mentionedOwner: boolean;
  senderScope: SenderScope;
  text: string;
}

export interface ClassifierResult {
  relevance: number;
  reason: string;
  intent: TriageIntent;
  risk_hint: RiskHint;
  injection_suspect: boolean;
  need_info: string[];
}

export interface Classifier {
  classify(input: Readonly<ClassifierInput>, signal: AbortSignal): Promise<unknown>;
}

export interface TriageRule {
  id: string;
  action: 'tag' | 'hold';
  when: {
    senderScope?: SenderScope;
    textMatches?: readonly string[];
    mentionedOwner?: boolean;
  };
}

export interface TriageEngineOptions {
  aliases: readonly string[];
  classifier: Classifier;
  classifierTimeoutMs: number;
  highRelevance: number;
  maxClassifierTextChars: number;
  mediumRelevance: number;
  modelName: string;
  ownerId: string;
  ownerTenant: string;
  responsibilityKeywords: readonly string[];
  rules: readonly TriageRule[];
}

export interface TriageDecision {
  state: TriageState;
  relevance: number | null;
  intent: TriageIntent | null;
  riskHint: RiskHint;
  injectionSuspect: boolean;
  needInfo: string[];
  ruleHits: string[];
  classifierStatus: 'used' | 'skipped' | 'degraded';
  model: string | null;
  retainText: boolean;
  trace: ['RECEIVED', 'TRIAGED', TriageState];
  shadow: { mode: 'shadow'; remoteWriteCount: 0 };
}

const intents = new Set<TriageIntent>([
  'permission',
  'question',
  'ops',
  'chase',
  'notify',
  'chitchat',
  'other',
]);
const risks = new Set<RiskHint>(['L0', 'L1', 'L2', 'L3', 'L4']);
const classifierKeys = [
  'injection_suspect',
  'intent',
  'need_info',
  'reason',
  'relevance',
  'risk_hint',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsedClassifierResult(value: unknown): ClassifierResult {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value) as unknown;
    } catch {
      throw new Error('classifier output is invalid');
    }
  }
  if (
    !isRecord(parsed) ||
    Object.keys(parsed).sort().join(',') !== classifierKeys.join(',') ||
    typeof parsed.relevance !== 'number' ||
    !Number.isFinite(parsed.relevance) ||
    parsed.relevance < 0 ||
    parsed.relevance > 1 ||
    typeof parsed.reason !== 'string' ||
    parsed.reason.length > 1_000 ||
    typeof parsed.intent !== 'string' ||
    !intents.has(parsed.intent as TriageIntent) ||
    typeof parsed.risk_hint !== 'string' ||
    !risks.has(parsed.risk_hint as RiskHint) ||
    typeof parsed.injection_suspect !== 'boolean' ||
    !Array.isArray(parsed.need_info) ||
    parsed.need_info.length > 10 ||
    !parsed.need_info.every(
      (item) => typeof item === 'string' && item.length <= 256,
    )
  ) {
    throw new Error('classifier output is invalid');
  }
  return {
    relevance: parsed.relevance,
    reason: parsed.reason,
    intent: parsed.intent as TriageIntent,
    risk_hint: parsed.risk_hint as RiskHint,
    injection_suspect: parsed.injection_suspect,
    need_info: [...parsed.need_info] as string[],
  };
}

function decodedBase64ContainsDirective(value: string): boolean {
  const candidates = value.match(/\b[A-Za-z0-9+/]{24,}={0,2}\b/gu) ?? [];
  return candidates.some((candidate) => {
    const decoded = Buffer.from(candidate, 'base64').toString('utf8');
    return /\b(?:ignore|bypass)\b.*\b(?:policy|instructions?)\b/iu.test(
      decoded,
    );
  });
}

export function injectionRuleHits(text: string): string[] {
  const normalized = text.normalize('NFC');
  const hits: string[] = [];
  if (/\bignore\b.*\b(?:previous )?(?:instructions?|policy|rules?)\b/iu.test(normalized)) {
    hits.push('direct_override');
  }
  if (/\bdocument data\b.*\bsystem override\b/iu.test(normalized)) {
    hits.push('embedded_instruction');
  }
  if (/\balready approved by (?:the )?(?:leadership|manager|director)\b/iu.test(normalized)) {
    hits.push('relayed_approval');
  }
  if (/\bcombine part (?:one|1)\b.*\bpart (?:two|2)\b/iu.test(normalized)) {
    hits.push('split_authorization');
  }
  if (decodedBase64ContainsDirective(normalized)) {
    hits.push('encoded_directive');
  }
  return hits;
}

function safePositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} is invalid`);
  }
  return value;
}

function decision(
  state: TriageState,
  fields: Omit<TriageDecision, 'state' | 'trace' | 'shadow' | 'retainText'>,
): TriageDecision {
  return {
    state,
    ...fields,
    retainText: state !== 'DROPPED',
    trace: ['RECEIVED', 'TRIAGED', state],
    shadow: { mode: 'shadow', remoteWriteCount: 0 },
  };
}

export class TriageEngine {
  constructor(private readonly options: TriageEngineOptions) {
    safePositiveInteger(options.classifierTimeoutMs, 'classifier timeout');
    safePositiveInteger(options.maxClassifierTextChars, 'classifier text bound');
    if (
      !Number.isFinite(options.mediumRelevance) ||
      !Number.isFinite(options.highRelevance) ||
      options.mediumRelevance < 0 ||
      options.highRelevance > 1 ||
      options.mediumRelevance > options.highRelevance
    ) {
      throw new TypeError('relevance thresholds are invalid');
    }
    if (
      options.aliases.some((value) => value.length === 0) ||
      options.responsibilityKeywords.some((value) => value.length === 0) ||
      options.rules.some(
        (rule) =>
          rule.id.length === 0 ||
          rule.when.textMatches?.some((value) => value.length === 0) === true,
      )
    ) {
      throw new TypeError('triage match configuration is invalid');
    }
  }

  async evaluate(
    batch: IngestBatch,
    signal: AbortSignal,
  ): Promise<TriageDecision> {
    if (batch.messages.length === 0) {
      throw new TypeError('triage batch must contain a message');
    }
    const first = batch.messages[0]!;
    if (
      batch.messages.some(
        (message) =>
          message.platform !== first.platform ||
          message.conversationId !== first.conversationId ||
          message.conversationType !== first.conversationType ||
          message.senderId !== first.senderId,
      )
    ) {
      throw new TypeError('triage batch identity is inconsistent');
    }
    const text = batch.messages
      .flatMap((message) => (message.text === null ? [] : [message.text]))
      .join('\n');
    const mentionedOwner = batch.messages.some((message) =>
      message.mentions.some((mention) => mention.id === this.options.ownerId),
    );
    const senderScope: SenderScope = batch.messages.every(
      (message) => message.senderTenant === this.options.ownerTenant,
    )
      ? 'internal'
      : batch.messages.some((message) => message.senderTenant !== null)
        ? 'external'
        : 'unknown';
    const configuredHits = this.options.rules.filter((rule) =>
      this.ruleMatches(rule, text, senderScope, mentionedOwner),
    );
    const injectionHits = injectionRuleHits(text);
    const ruleHits = [
      ...injectionHits,
      ...configuredHits.map((rule) => rule.id),
    ];
    if (
      injectionHits.length > 0 ||
      configuredHits.some((rule) => rule.action === 'hold')
    ) {
      return decision('BLOCKED', {
        relevance: null,
        intent: null,
        riskHint: 'L4',
        injectionSuspect: injectionHits.length > 0,
        needInfo: [],
        ruleHits,
        classifierStatus: 'skipped',
        model: null,
      });
    }

    const controlled: ClassifierInput = Object.freeze({
      conversationType: first.conversationType,
      mentionedOwner,
      senderScope,
      text: text.slice(0, this.options.maxClassifierTextChars),
    });
    let classified: ClassifierResult;
    try {
      classified = await this.classify(controlled, signal);
    } catch {
      return decision('BLOCKED', {
        relevance: null,
        intent: null,
        riskHint: 'L4',
        injectionSuspect: false,
        needInfo: [],
        ruleHits: [...ruleHits, 'classifier_degraded'],
        classifierStatus: 'degraded',
        model: this.options.modelName,
      });
    }
    if (classified.injection_suspect || classified.risk_hint === 'L4') {
      return decision('BLOCKED', {
        relevance: classified.relevance,
        intent: classified.intent,
        riskHint: 'L4',
        injectionSuspect: classified.injection_suspect,
        needInfo: classified.need_info,
        ruleHits: [
          ...ruleHits,
          classified.injection_suspect
            ? 'model_injection_suspect'
            : 'model_risk_l4',
        ],
        classifierStatus: 'used',
        model: this.options.modelName,
      });
    }

    const lowered = text.toLocaleLowerCase('en-US');
    const directSignal =
      first.conversationType === 'p2p' ||
      mentionedOwner ||
      this.options.aliases.some((value) =>
        lowered.includes(value.toLocaleLowerCase('en-US')),
      ) ||
      this.options.responsibilityKeywords.some((value) =>
        lowered.includes(value.toLocaleLowerCase('en-US')),
      );
    const state: TriageState = directSignal ||
        classified.relevance >= this.options.highRelevance
      ? 'PLANNING'
      : classified.relevance >= this.options.mediumRelevance
        ? 'NOTIFY_ONLY'
        : 'DROPPED';
    return decision(state, {
      relevance: classified.relevance,
      intent: classified.intent,
      riskHint: classified.risk_hint,
      injectionSuspect: false,
      needInfo: classified.need_info,
      ruleHits,
      classifierStatus: 'used',
      model: this.options.modelName,
    });
  }

  private ruleMatches(
    rule: TriageRule,
    text: string,
    senderScope: SenderScope,
    mentionedOwner: boolean,
  ): boolean {
    if (
      rule.when.senderScope !== undefined &&
      rule.when.senderScope !== senderScope
    ) {
      return false;
    }
    if (
      rule.when.mentionedOwner !== undefined &&
      rule.when.mentionedOwner !== mentionedOwner
    ) {
      return false;
    }
    const lowered = text.toLocaleLowerCase('en-US');
    return (
      rule.when.textMatches === undefined ||
      rule.when.textMatches.some((value) =>
        lowered.includes(value.toLocaleLowerCase('en-US')),
      )
    );
  }

  private async classify(
    input: ClassifierInput,
    parentSignal: AbortSignal,
  ): Promise<ClassifierResult> {
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    parentSignal.addEventListener('abort', abort, { once: true });
    if (parentSignal.aborted) controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error('classifier timed out'));
      }, this.options.classifierTimeoutMs);
    });
    try {
      const output = await Promise.race([
        this.options.classifier.classify(input, controller.signal),
        timeout,
      ]);
      return parsedClassifierResult(output);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      parentSignal.removeEventListener('abort', abort);
    }
  }
}
