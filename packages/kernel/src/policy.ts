import type { ConversationKind, Mode, RiskLevel, WorkerApprovalRequest } from './types.ts';

/** Paths that hold credentials or keys; any mention means the owner decides. */
const credentialPath = /(?:^|[\s'"=/~])\.(?:ssh|aws|kube|gnupg|docker\/config|netrc|npmrc|pypirc|git-credentials|password-store|codex\/auth|config\/gcloud|config\/gh|azure)\b|\bid_(?:rsa|ed25519|ecdsa|dsa)\b|(?:^|[\s/'"])\.env(?:\.[\w-]+)?\b|\bkeychain\b|\b1password\b/iu;

/** Commands that read secrets, reach out, change remote state, destroy, or run downloaded code. */
const askCommands: readonly RegExp[] = [
  /\bsecurity\s+(?:find|dump|export)/u,
  /^\s*(?:printenv|env|set|export\s+-p)\s*$/u,
  /\bgit\s+(?:push|reset\s+--hard|clean\s+-\w*f\w*|branch\s+-D|tag\s+-d|checkout\s+--\s|filter-branch|update-ref)\b/u,
  /\brm\s+-\w*[rf]/u,
  /\bsudo\b|\bsu\s/u,
  /\bkubectl\s+(?:apply|delete|patch|scale|edit|exec|cp|rollout|replace|create|drain|cordon|uncordon|label|annotate|set|port-forward)\b/u,
  /\bhelm\s+(?:install|upgrade|uninstall|delete|rollback)\b/u,
  /\bterraform\s+(?:apply|destroy|import|state|taint)\b/u,
  /\bdocker\s+(?:push|rm|rmi|system\s+prune|login|volume\s+rm)\b/u,
  /\bgh\s+(?:pr\s+(?:merge|close|comment|create|review|edit)|release|secret|auth|repo\s+(?:delete|edit|create)|issue\s+(?:create|close|comment|edit))\b/u,
  /\bgh\s+api\b.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|--method\s+(?:POST|PUT|PATCH|DELETE)|\s-[fF]\s)/iu,
  /\bcurl\b.*(?:-X\s*(?:POST|PUT|PATCH|DELETE)|\s(?:-d|--data[\w-]*|-F|--form|-T|--upload-file)\b)/iu,
  /\bwget\b.*--post/u,
  /\b(?:ssh|scp|sftp|rsync|nc|ncat|netcat|telnet|socat)\b/u,
  /\b(?:npm|pnpm|yarn)\s+publish\b|\bcargo\s+publish\b|\btwine\s+upload\b/u,
  /\|\s*(?:sudo\s+)?(?:sh|bash|zsh|python3?|node|perl|ruby)\b/u,
  /\b(?:mkfs|diskutil|launchctl|crontab|osascript|systemctl)\b|\bdefaults\s+write\b|\bdd\s+if=/u,
  /\bchmod\s+-R|\bchown\b/u,
  />\s*\/(?:etc|usr|bin|sbin|System|Library|private)\b/u,
];

const systemRoot = /^\/(?:$|(?:etc|usr|bin|sbin|System|Library|private|var|opt|Applications)(?:\/|$))/u;
const homeRoot = /^\/(?:Users|home)\/[^/]+\/?$/u;

/**
 * Codex requests in the owner's full environment that the owner always decides,
 * whatever the brain thinks (R4 as amended): credentials, outbound and
 * destructive commands, writes to the home directory or system paths, full
 * disk access. Returns why, or null when the brain may judge it.
 */
export function alwaysAskLocal(request: WorkerApprovalRequest): string | null {
  const text = [request.command, request.detail].filter((part): part is string => part !== null).join('\n');
  if (credentialPath.test(text)) return '涉及凭据或密钥';
  if (request.kind === 'command') {
    if (request.command === null || request.command.trim() === '') return '命令为空';
    if (askCommands.some((pattern) => pattern.test(request.command ?? ''))) return '对外、改远端、破坏性或运行下载的代码';
    return null;
  }
  if (request.kind === 'file') {
    const root = (request.detail ?? '').trim();
    if (root === '' || systemRoot.test(root) || homeRoot.test(root)) return '写入家目录或系统目录';
    return null;
  }
  if (/fullDiskAccess|full_disk|"\/"/iu.test(request.detail ?? '')) return '申请整盘访问';
  return null;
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
}): ReplyDecision {
  if (input.level >= 3) return 'deny';
  if (input.mode === 'ask' || input.ownerClarified === true) return 'require_approval';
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
