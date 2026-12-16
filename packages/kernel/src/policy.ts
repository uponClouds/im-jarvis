import type { ConversationKind, Mode, RiskLevel, TaintTracker } from './types.ts';

/** Creates a deterministic per-turn taint tracker for Hub capability calls and owner actions. */
export function createTaintTracker(initialSources: readonly string[] = []): TaintTracker {
  const seen = new Set<string>(initialSources);
  return {
    isTainted: () => seen.size > 0,
    markTainted: (source: string) => { seen.add(source); },
    sources: () => [...seen],
  };
}

export const secretPatterns: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/u,
  /\bghp_[A-Za-z0-9]{16,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/u,
  /\bAKIA[A-Z0-9]{16}\b/u,
  /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/u,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/u,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/u,
];

/** A credential named and given: `token: …`, `密码是 …`. */
const labelledSecret = /(?:token|password|passwd|secret|api[_ -]?key|令牌|密码|口令|密钥)\s*(?:[:：=]|是|为)\s*\S{8,}/iu;
/** A long run of token characters with upper case, lower case and digits (hex hashes and UUIDs are single-case). */
const tokenRun = /[A-Za-z0-9_+/=-]{32,}/gu;

/**
 * Whether text seems to carry a credential: a known secret format, a labelled
 * value, or a long mixed-case token. Errs on the side of refusing.
 */
export function looksLikeCredential(text: string): boolean {
  if (secretPatterns.some((pattern) => pattern.test(text)) || labelledSecret.test(text)) return true;
  for (const run of text.match(tokenRun) ?? []) {
    if (/[A-Z]/u.test(run) && /[a-z]/u.test(run) && /[0-9]/u.test(run)) return true;
  }
  return false;
}

const commitmentPattern =
  /(付款|转账|打款|汇款|报销|合同|签约|报价|offer|薪资|薪水|工资|调薪|裁员|辞退|录用|晋升|payment|contract|salary)/iu;

export function maxRisk(...levels: RiskLevel[]): RiskLevel {
  return levels.reduce<RiskLevel>((highest, level) => (level > highest ? level : highest), 0);
}

export interface ReplyAssessment {
  level: RiskLevel;
  reasons: string[];
}

export function assessReply(input: {
  text: string;
  conversationKind: ConversationKind;
  mentionsOwner: boolean;
  riskHint: RiskLevel;
}): ReplyAssessment {
  const reasons: string[] = [];
  let level: RiskLevel = 1;
  const raise = (to: RiskLevel, reason: string) => {
    reasons.push(reason);
    level = maxRisk(level, to);
  };
  if (secretPatterns.some((pattern) => pattern.test(input.text))) raise(3, 'secret');
  if (commitmentPattern.test(input.text)) raise(2, 'commitment');
  if (input.conversationKind === 'group' && !input.mentionsOwner) raise(2, 'public_unmentioned');
  if (input.riskHint > level) raise(input.riskHint, 'brain_hint');
  return { level, reasons };
}

export type ReplyDecision = 'send' | 'require_approval' | 'deny';

export function decideReply(input: {
  mode: Mode;
  level: RiskLevel;
  confidence: number;
  threshold: number;
  ownerActive: boolean;
  /** The draft was rewritten after the owner answered a private question. */
  ownerClarified?: boolean;
  /** The reply answers asks the owner already spoke after (待核对): the owner judges whether it is still needed. */
  ownerSpokeAfter?: boolean;
}): ReplyDecision {
  if (input.level >= 3) return 'deny';
  if (input.mode === 'ask' || input.ownerClarified === true || input.ownerSpokeAfter === true) return 'require_approval';
  const confident = Number.isFinite(input.confidence) && input.confidence >= input.threshold;
  return input.level <= 1 && confident && !input.ownerActive ? 'send' : 'require_approval';
}

export type CapabilityDecision = 'allow' | 'require_approval' | 'deny';

export function decideCapability(input: { mode: Mode; level: RiskLevel }): CapabilityDecision {
  if (input.level >= 3) return 'deny';
  if (input.level === 2) return 'require_approval';
  return 'allow';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** Removes the reply mark (the channel re-adds it) and control characters. */
export function sanitizeDraft(text: string, mark: string): string | null {
  const withoutMark = mark.length === 0 ? text : text.replace(new RegExp(escapeRegExp(mark), 'giu'), '');
  const cleaned = withoutMark.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, '').trim();
  return cleaned.length === 0 ? null : cleaned;
}
