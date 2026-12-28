import type { CardAction, OwnerCard } from '@im-jarvis/kernel';
import { escapeSlack, toSafeMrkdwn } from './mrkdwn.ts';

type Block = Record<string, unknown>;
type Raw = Record<string, unknown>;

/** Slack takes 3,000 characters per text object and 50 blocks per message. */
const maxTextLength = 2_900;
const maxBlocks = 50;
const inputBlockId = 'jv_input';

const toneMark: Readonly<Record<OwnerCard['tone'], string>> = { info: '🔵', warning: '🟠', danger: '🔴', success: '🟢', neutral: '⚪' };

const clip = (text: string, max: number) => {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
};
const plain = (text: string, max: number) => ({ type: 'plain_text', text: clip(text, max), emoji: true });
/** `verbatim`: Slack adds no links or mentions of its own. */
const mrkdwn = (text: string) => ({ type: 'mrkdwn', text, verbatim: true });

/** Markdown in pieces that each fit one text object once converted; a code block cut in two is closed and reopened. */
function pieces(markdown: string): string[] {
  const out: string[] = [];
  let current = '';
  let fenced = false;
  const closed = (text: string) => toSafeMrkdwn(fenced ? `${text}\n\`\`\`` : text);
  for (const [index, line] of markdown.split('\n').entries()) {
    const chars = [...line];
    for (let at = 0; at === 0 || at < chars.length; at += 400) {
      const part = chars.slice(at, at + 400).join('');
      const next = `${current}${index > 0 && at === 0 ? '\n' : ''}${part}`;
      if (closed(next).length <= maxTextLength) current = next;
      else {
        out.push(closed(current));
        current = fenced ? `\`\`\`\n${part}` : part;
      }
    }
    if (/^\s*```/u.test(line)) fenced = !fenced;
  }
  out.push(closed(current));
  return out.filter((piece) => piece.trim() !== '');
}

/** Text that may carry others' words, as section blocks (R2: shown literally, links with their address). */
export function markdownBlocks(markdown: string): Block[] {
  return pieces(markdown).map((text) => ({ type: 'section', text: mrkdwn(text) }));
}

/**
 * Block Kit for a channel-neutral owner card. A card that asks for a decision
 * and cannot be shown whole is refused (the kernel then tells the owner), so
 * nothing is ever approved unseen; a plain notice is cut, and says so.
 */
export function renderOwnerCard(card: OwnerCard): Block[] {
  const submitIndex = Math.max(0, card.buttons.findIndex((button) => button.submit === true));
  const actions = [
    ...card.buttons.map((button, index) => ({
      type: 'button',
      // The submit button takes the typed text along; the others leave it (as on Lark).
      action_id: `${card.input !== undefined && index === submitIndex ? 'jv_submit' : 'jv_button'}_${index}`,
      text: plain(button.label, 75),
      value: JSON.stringify(button.value),
      ...(button.style === 'default' ? {} : { style: button.style }),
    })),
    ...(card.links ?? []).map((link, index) => ({ type: 'button', action_id: `jv_link_${index}`, text: plain(link.label, 75), url: link.url, style: 'primary' })),
  ];
  const header = { type: 'header', text: plain(`${toneMark[card.tone]} ${card.title}`, 150) };
  const tail: Block[] = [
    ...(card.input === undefined ? [] : [{
      type: 'input',
      block_id: inputBlockId,
      optional: true,
      label: plain('你的意见', 100),
      element: { type: 'plain_text_input', action_id: card.input.name, multiline: true, max_length: 1_000, placeholder: plain(card.input.placeholder, 150) },
    }]),
    ...(actions.length === 0 ? [] : [{ type: 'actions', elements: actions }]),
    ...(card.footnote === undefined ? [] : [{ type: 'context', elements: [mrkdwn(escapeSlack(clip(card.footnote, 500)))] }]),
  ];
  const sections = card.sections.flatMap((section) => markdownBlocks(section.label === undefined ? section.text : `**${section.label}**\n${section.text}`));
  if (sections.length + tail.length + 1 <= maxBlocks) return [header, ...sections, ...tail];
  if (card.buttons.length > 0) throw new Error('the card is too long for Slack to show whole');
  return [header, ...sections.slice(0, maxBlocks - tail.length - 2), ...tail, { type: 'context', elements: [mrkdwn('内容太长，只显示了前面一部分。')] }];
}

/** A card in words: what notifications show and the chat's history keeps. */
export function cardText(card: OwnerCard): string {
  const lines = [card.title, ...card.sections.map((section) => (section.label === undefined ? section.text : `${section.label}：${section.text}`))];
  return escapeSlack(clip(lines.join('\n'), 3_000));
}

const isRecord = (value: unknown): value is Raw => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A click on one of our buttons (Socket Mode `block_actions`), or null for
 * anything else. Who clicked and on which message come from Slack; whether
 * that is the owner, on a card that still waits, is the kernel's to check (R2).
 */
export function parseBlockAction(payload: Raw): { channel: string; action: CardAction; missingInput: boolean } | null {
  const user = isRecord(payload.user) ? payload.user.id : undefined;
  const container = isRecord(payload.container) ? payload.container : {};
  const clicked: unknown = Array.isArray(payload.actions) ? payload.actions[0] : undefined;
  const { channel_id: channel, message_ts: ts } = container;
  if (payload.type !== 'block_actions' || typeof user !== 'string' || typeof channel !== 'string' || typeof ts !== 'string' || !isRecord(clicked)) return null;
  const kind = /^jv_(button|submit)_\d+$/u.exec(String(clicked.action_id))?.[1];
  if (kind === undefined || typeof clicked.value !== 'string' || typeof clicked.action_ts !== 'string') return null;
  let value: unknown;
  try {
    value = JSON.parse(clicked.value);
  } catch {
    return null;
  }
  if (!isRecord(value) || !Object.values(value).every((entry) => typeof entry === 'string')) return null;
  const formValue: Record<string, string> = {};
  if (kind === 'submit') {
    const values = isRecord(payload.state) && isRecord(payload.state.values) ? payload.state.values[inputBlockId] : undefined;
    for (const [name, field] of Object.entries(isRecord(values) ? values : {})) {
      if (isRecord(field) && typeof field.value === 'string' && field.value.trim() !== '') formValue[name] = field.value;
    }
  }
  return {
    channel,
    missingInput: kind === 'submit' && Object.keys(formValue).length === 0,
    action: {
      eventId: `slack:${channel}/${ts}:${clicked.action_ts}`,
      operatorId: user,
      cardMessageId: `${channel}/${ts}`,
      value: value as Record<string, string>,
      formValue,
    },
  };
}
