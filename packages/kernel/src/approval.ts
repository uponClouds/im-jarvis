import { hashOf } from './canonical.ts';
import type { ActionPayload, ApprovalRecord, ApprovalStatus, ClarifyPayload, ReadPayload, ReplyAttachment, ReplyPayload } from './store.ts';
import type { CardAction, FollowAction, OwnerCard, RiskLevel } from './types.ts';

export type CardVerb = 'approve' | 'approve_all' | 'run_only' | 'reject' | 'answer' | 'cancel' | 'revise' | 'skip';

const verbsByKind: Record<ApprovalRecord['kind'], readonly CardVerb[]> = {
  reply: ['approve', 'run_only', 'reject', 'revise'],
  clarify: ['answer', 'cancel'],
  action: ['approve', 'reject'],
  read: ['approve', 'reject'],
  workflow: ['approve', 'approve_all', 'skip', 'cancel'],
};

export const clarifyInputName = 'owner_answer';
export const reviseInputName = 'owner_revision';

export function replyHash(input: {
  taskId: string;
  conversationId: string;
  draft: string;
  replyToMessageId: string | null;
  inThread?: boolean;
  then?: FollowAction;
  askIds?: readonly string[];
  mentions?: readonly string[];
  attachments?: readonly { id: string; name: string; size: number; sha256: string }[];
}): string {
  const { inThread, then, askIds, mentions, attachments, ...rest } = input;
  // In-thread replies, follow-up work, the asks answered, the people @ed and the files bind too; older payloads hash as before.
  return hashOf({
    kind: 'reply',
    ...rest,
    ...(inThread === true ? { inThread: true } : {}),
    ...(then === undefined ? {} : { then }),
    ...(askIds === undefined || askIds.length === 0 ? {} : { askIds: [...askIds] }),
    ...(mentions === undefined || mentions.length === 0 ? {} : { mentions: [...mentions] }),
    ...(attachments === undefined || attachments.length === 0 ? {} : {
      attachments: attachments.map((file) => ({ id: file.id, name: file.name, size: file.size, sha256: file.sha256 })),
    }),
  });
}

export function clarifyHash(input: { taskId: string; question: string; options?: readonly string[] }): string {
  const { options, ...rest } = input;
  // Options bind too, so a stored option cannot be changed into another answer; questions without them hash as before.
  return hashOf(options === undefined || options.length === 0 ? { kind: 'clarify', ...rest } : { kind: 'clarify', ...rest, options: [...options] });
}

/** Binds an action approval to the exact capability call (R4). */
export function actionHash(input: { taskId: string; capability: string; args: unknown }): string {
  return hashOf({ kind: 'action', taskId: input.taskId, capability: input.capability, args: input.args });
}

/** Binds a read approval to the task and the one conversation (the owner allows exactly that). */
export function readHash(input: { taskId: string; conversationId: string }): string {
  return hashOf({ kind: 'read', taskId: input.taskId, conversationId: input.conversationId });
}

/**
 * Buttons carry only the verb and the approval's one-time nonce. The approval
 * is looked up by card message ID and its hash is re-derived from the stored
 * payload, so nothing security-relevant is trusted from the callback itself.
 */
function buttonValue(approval: Pick<ApprovalRecord, 'nonce'>, verb: CardVerb): Record<string, string> {
  return { verb, nonce: approval.nonce };
}

const riskLabel: Record<RiskLevel, string> = { 0: 'L0 只读', 1: 'L1 低风险', 2: 'L2 需审批', 3: 'L3 禁止' };

const reasonLabel: Record<string, string> = {
  secret: '疑似包含密钥',
  commitment: '涉及付款、合同或人事承诺',
  public_unmentioned: '群聊中未被 @ 的公开回复',
  brain_hint: '大脑自评风险较高',
  unscanned_file: '附件读不了内容，需你过目',
  secret_file: '附件疑似含凭据',
  missing_file: '大脑提到的附件已不在',
  lark_file_limit: '有附件超过飞书单个文件 30 MB 的上限，不会发出',
};

const verdictLabel: Record<ReplyAttachment['verdict'], string> = { clean: '已检查', secret: '疑似含凭据', unscanned: '读不了内容' };

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The files a reply carries, for its card: what each is and what Jarvis could read of it (clipped). */
function attachmentsText(files: readonly ReplyAttachment[]): string {
  return files.map((file) => {
    const head = `${file.name}（${file.kind}，${sizeLabel(file.size)}，sha256 ${file.sha256.slice(0, 8)}，${verdictLabel[file.verdict]}）`;
    const chars = [...file.preview];
    const preview = chars.length > 400 ? `${chars.slice(0, 400).join('')}…` : file.preview;
    return preview === '' ? head : `${head}\n${preview}`;
  }).join('\n\n');
}

export function describeReasons(reasons: readonly string[]): string {
  return reasons.map((reason) => reasonLabel[reason] ?? reason).join('；');
}

export interface ConversationLabel {
  name: string;
  requester: string;
  requestPreview: string;
  /** The matter (ticket title) when the conversation may have several. */
  matter?: string;
}

/** On a card made on a second look (重看). */
const againNote = '上一份过期了、没有发出；这是你回来后重新看过这件事拟的，再过期就不会再提。';

/** What the follow-up does, in the card's words: only look into something, or get it done. */
function followVerb(then: { mode: string }): string {
  return then.mode === 'investigate' ? '查' : '办';
}

export function buildReplyApprovalCard(
  approval: Pick<ApprovalRecord, 'id' | 'nonce'>,
  payload: ReplyPayload,
  label: ConversationLabel,
): OwnerCard {
  const level = payload.level as RiskLevel;
  return {
    title: `回复审批 · ${label.name}${label.matter === undefined ? '' : ` · ${label.matter}`}`,
    tone: level >= 2 ? 'warning' : 'info',
    sections: [
      ...(payload.again === true ? [{ text: againNote }] : []),
      { label: `${label.requester} 的请求`, text: label.requestPreview },
      { label: 'Jarvis 的理解', text: payload.summary },
      ...(payload.answers === undefined || payload.answers.length === 0 ? [] : [{ label: '回应', text: payload.answers.map((answer) => `${answer.from}：${answer.summary}`).join('\n') }]),
      ...(payload.stillNeeded === undefined ? [] : [{ label: '主人已说过话', text: `你之后已在会话里说过话，Jarvis 仍建议发送：${payload.stillNeeded}` }]),
      { label: '拟回复', text: payload.draft },
      ...(payload.attachments === undefined || payload.attachments.length === 0 ? [] : [{
        label: '附件',
        text: `${attachmentsText(payload.attachments)}\n\n（文件已经由 Bot 发到这里，可以先打开看）`,
      }]),
      ...(payload.mentions === undefined || payload.mentions.length === 0 ? [] : [{ label: '同时 @', text: payload.mentions.map((mention) => mention.name ?? '对方').join('、') }]),
      ...(payload.then === undefined ? [] : [{ label: `发出后接着去${followVerb(payload.then)}`, text: payload.then.brief }]),
      {
        label: '风险',
        text: payload.reasons.length === 0 ? riskLabel[level] : `${riskLabel[level]}（${describeReasons(payload.reasons)}）`,
      },
    ],
    input: { name: reviseInputName, placeholder: '有修改意见？写在这里再点「按意见重拟」' },
    buttons: [
      { label: '同意发送', style: 'primary', value: buttonValue(approval, 'approve') },
      ...(payload.then === undefined ? [] : [{ label: `不发送，直接去${followVerb(payload.then)}`, style: 'default' as const, value: buttonValue(approval, 'run_only') }]),
      { label: '不发送', style: 'default', value: buttonValue(approval, 'reject') },
      { label: '按意见重拟', style: 'default', value: buttonValue(approval, 'revise'), submit: true },
    ],
    footnote: `同意后将以你的身份发送，也可直接引用本卡回复修改意见。审批编号 ${approval.id.slice(0, 8)}`,
  };
}

export function buildClarifyCard(
  approval: Pick<ApprovalRecord, 'nonce'>,
  payload: ClarifyPayload,
  label: ConversationLabel,
): OwnerCard {
  return {
    title: `需要你补充信息 · ${label.name}`,
    tone: 'info',
    sections: [
      ...(payload.again === true ? [{ text: againNote }] : []),
      { label: `${label.requester} 的请求`, text: label.requestPreview },
      { label: 'Jarvis 的理解', text: payload.summary },
      { label: '问题', text: payload.question },
      // Buttons show one line and cut long words off on phones: the options are written out here in full.
      ...(payload.options === undefined || payload.options.length === 0 ? [] : [{
        label: '可选答复',
        text: payload.options.map((option, index) => `${index + 1}. ${option}`).join('\n'),
      }]),
    ],
    input: { name: clarifyInputName, placeholder: '在这里补充，Jarvis 会据此重新拟稿' },
    buttons: [
      { label: '补充并继续', style: 'primary', value: buttonValue(approval, 'answer') },
      ...(payload.options ?? []).map((_option, index) => ({
        label: `选 ${index + 1}`,
        style: 'default' as const,
        value: { ...buttonValue(approval, 'answer'), option: String(index) },
      })),
      { label: '不处理', style: 'default', value: buttonValue(approval, 'cancel') },
    ],
    footnote: '补充内容只用于拟稿，最终回复仍需你审批。',
  };
}

export function buildReadCard(
  approval: Pick<ApprovalRecord, 'nonce'>,
  payload: ReadPayload,
  label: ConversationLabel,
): OwnerCard {
  return {
    title: `申请读取会话 · ${label.name}`,
    tone: 'warning',
    sections: [
      { label: `${label.requester} 的请求`, text: label.requestPreview },
      { label: 'Jarvis 的理解', text: payload.summary },
      { label: '想读取', text: `${payload.conversationName}（近 7 天的记录）` },
      { label: '理由', text: payload.reason },
      { text: '允许后，只有这件事能读取这一个会话，读到的内容只用于这件事；之后的回复不会自动发出，仍要你审批。Jarvis 不会转交令牌、密码等凭据。' },
    ],
    buttons: [
      { label: '允许读取', style: 'primary', value: buttonValue(approval, 'approve') },
      { label: '不允许', style: 'default', value: buttonValue(approval, 'reject') },
    ],
  };
}

export function buildActionApprovalCard(
  approval: Pick<ApprovalRecord, 'id' | 'nonce'>,
  payload: ActionPayload,
  label: ConversationLabel,
): OwnerCard {
  const level = payload.level as RiskLevel;
  if (payload.display !== undefined) {
    // Raised by Jarvis itself (no request behind it): the card says what it is about.
    return {
      title: payload.display.title,
      tone: 'info',
      sections: [...payload.display.sections, { label: '会做什么', text: payload.description }],
      buttons: [
        { label: payload.display.yes, style: 'primary', value: buttonValue(approval, 'approve') },
        { label: payload.display.no, style: 'default', value: buttonValue(approval, 'reject') },
      ],
      footnote: `审批编号 ${approval.id.slice(0, 8)}`,
    };
  }
  return {
    title: `操作审批 · ${label.name}`,
    tone: 'warning',
    sections: [
      { label: `${label.requester} 的请求`, text: label.requestPreview },
      { label: '待执行操作', text: payload.description },
      { label: '目标', text: payload.targets.join('\n') || '（无）' },
      { label: '风险', text: riskLabel[level] },
    ],
    buttons: [
      { label: '同意执行', style: 'primary', value: buttonValue(approval, 'approve') },
      { label: '拒绝', style: 'default', value: buttonValue(approval, 'reject') },
    ],
    footnote: `同意后 Jarvis 将原样执行上述操作，不会做任何改动。审批编号 ${approval.id.slice(0, 8)}`,
  };
}

const statusText: Record<Exclude<ApprovalStatus, 'pending'>, string> = {
  approved: '已同意',
  rejected: '已放弃',
  expired: '已过期',
  cancelled: '已取消（Jarvis 已暂停）',
  superseded: '已被新消息取代',
};

/** The card after a decision: same content, no buttons. */
export function buildResolvedCard(original: OwnerCard, status: Exclude<ApprovalStatus, 'pending'>, detail?: string): OwnerCard {
  const rest = { ...original };
  delete rest.input;
  return {
    ...rest,
    tone: status === 'approved' ? 'success' : 'neutral',
    buttons: [],
    footnote: detail === undefined ? statusText[status] : `${statusText[status]} · ${detail}`,
  };
}

/** An expired card and its second look (重看): while one is due, the owner can say it is not wanted. It can never send anything. */
export function withRelook(card: OwnerCard, approval: Pick<ApprovalRecord, 'kind' | 'nonce' | 'relook'>): OwnerCard {
  const say = (text: string) => ({ ...card, footnote: `${card.footnote ?? ''} · ${text}` });
  if (approval.relook === 'done') return say('已重新看这件事');
  if (approval.relook === 'dropped') return say('不再重看');
  if (approval.relook === null) return card;
  return {
    ...say('等你回来后会重新看一遍；有想法可以直接引用本卡回复'),
    buttons: [{ label: '不用再看', style: 'default', value: buttonValue(approval, approval.kind === 'clarify' ? 'cancel' : 'reject') }],
  };
}

/** What the owner can say was wrong with a draft, by one tap; only the code is stored. */
export const feedbackReasons: readonly { code: string; label: string }[] = [
  { code: 'no_reply_needed', label: '不用回' },
  { code: 'empty', label: '没内容' },
  { code: 'too_long', label: '太长' },
  { code: 'wrong_facts', label: '事实不对' },
  { code: 'wrong_tone', label: '语气不对' },
];

export function feedbackLabel(code: string): string {
  return feedbackReasons.find((reason) => reason.code === code)?.label ?? code;
}

/** A turned-down reply's card: asks why until the owner says, then shows it. The buttons only record a reason. */
export function withFeedback(card: OwnerCard, approval: Pick<ApprovalRecord, 'nonce' | 'feedback'>): OwnerCard {
  if (approval.feedback !== null) return { ...card, footnote: `${card.footnote ?? ''} · 原因：${feedbackLabel(approval.feedback)}` };
  return {
    ...card,
    buttons: feedbackReasons.map((reason, index) => ({
      label: reason.label,
      style: 'default' as const,
      value: { verb: 'feedback', nonce: approval.nonce, option: String(index) },
    })),
    footnote: `${card.footnote ?? ''} · 哪里不合适？点一下，之后起草会参考（可不选）`,
  };
}

/** Checks that a feedback tap is the owner's, on this rejected reply's own card (R2). It can never send anything. */
export function verifyFeedback(input: { action: CardAction; approval: ApprovalRecord; ownerId: string }): { ok: true; code: string } | { ok: false; reason: string } {
  const { action, approval } = input;
  if (action.operatorId !== input.ownerId) return { ok: false, reason: 'not_owner' };
  if (approval.cardMessageId === null || action.cardMessageId !== approval.cardMessageId) return { ok: false, reason: 'card_mismatch' };
  if (action.value.nonce !== approval.nonce) return { ok: false, reason: 'binding_mismatch' };
  if (approval.kind !== 'reply' || approval.status !== 'rejected') return { ok: false, reason: 'invalid_verb' };
  if (approval.feedback !== null) return { ok: false, reason: 'already_given' };
  const option = action.value.option ?? '';
  const reason = /^[0-9]$/u.test(option) ? feedbackReasons[Number(option)] : undefined;
  return reason === undefined ? { ok: false, reason: 'invalid_option' } : { ok: true, code: reason.code };
}

/** The owner's remote kill switch. Its button carries a nonce that changes whenever a new card is issued. */
export function buildControlCard(paused: boolean, nonce: string): OwnerCard {
  return {
    title: 'Jarvis 控制面板',
    tone: paused ? 'warning' : 'success',
    sections: [{
      label: '当前状态',
      text: paused ? '已暂停：只收消息，不唤醒大脑，不发送任何内容。' : '运行中：按配置处理消息。',
    }],
    buttons: paused
      ? [{ label: '恢复', style: 'primary', value: { verb: 'resume', nonce } }]
      : [{ label: '暂停 Jarvis', style: 'danger', value: { verb: 'pause', nonce } }],
    footnote: '只有你本人点击有效。暂停会作废所有待审批项并中止正在运行的委派。',
  };
}

export function buildNoticeCard(title: string, sections: OwnerCard['sections'], tone: OwnerCard['tone'] = 'info'): OwnerCard {
  return { title, tone, sections, buttons: [] };
}

export type VerifyResult =
  | { ok: true; verb: CardVerb; answer: string | null }
  | { ok: false; reason: string };

/** Checks that a card action is a genuine owner decision on this exact approval (R2, R4). */
export function verifyCardAction(input: {
  action: CardAction;
  approval: ApprovalRecord;
  ownerId: string;
  now: number;
}): VerifyResult {
  const { action, approval } = input;
  if (action.operatorId !== input.ownerId) return { ok: false, reason: 'not_owner' };
  if (approval.cardMessageId === null || action.cardMessageId !== approval.cardMessageId) {
    return { ok: false, reason: 'card_mismatch' };
  }
  if (action.value.nonce !== approval.nonce) {
    return { ok: false, reason: 'binding_mismatch' };
  }
  if (approval.status !== 'pending') return { ok: false, reason: `already_${approval.status}` };
  if (input.now >= approval.expiresAt) return { ok: false, reason: 'expired' };
  const verb = action.value.verb as CardVerb;
  if (!verbsByKind[approval.kind].includes(verb)) return { ok: false, reason: 'invalid_verb' };
  if (verb === 'run_only' && (approval.payload as ReplyPayload | null)?.then === undefined) {
    return { ok: false, reason: 'no_follow_action' };
  }
  if (verb === 'revise') {
    const note = (action.formValue[reviseInputName] ?? '').trim();
    if (note.length === 0) return { ok: false, reason: 'empty_answer' };
    return { ok: true, verb, answer: [...note].slice(0, 1_000).join('') };
  }
  if (verb !== 'answer') return { ok: true, verb, answer: null };
  const option = action.value.option;
  if (option !== undefined) {
    // A one-tap answer is the option the card offered, read from the stored question.
    const chosen = (approval.payload as ClarifyPayload | null)?.options?.[Number(option)];
    if (!/^[0-9]$/u.test(option) || chosen === undefined) return { ok: false, reason: 'invalid_option' };
    return { ok: true, verb, answer: chosen };
  }
  const answer = (action.formValue[clarifyInputName] ?? '').trim();
  if (answer.length === 0) return { ok: false, reason: 'empty_answer' };
  return { ok: true, verb, answer: [...answer].slice(0, 1_000).join('') };
}
