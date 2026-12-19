import type { CardButton, OwnerCard } from '@im-jarvis/kernel';

const escapes: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&#60;',
  '>': '&#62;',
  '*': '&#42;',
  '~': '&#126;',
  '[': '&#91;',
  ']': '&#93;',
  '(': '&#40;',
  ')': '&#41;',
  '#': '&#35;',
  _: '&#95;',
  '`': '&#96;',
};

/** Escapes text so Lark markdown shows it literally (no links, no formatting). */
export function escapeMarkdown(value: string): string {
  return [...value]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code === 9 || code === 10 || (code >= 32 && code !== 127);
    })
    .map((character) => escapes[character] ?? character)
    .join('');
}

/** Code stays literal; angle brackets become full-width so no tag can form inside it. */
const codeSafe = (value: string) => escapeMarkdown(value.replace(/</gu, '＜').replace(/>/gu, '＞')).replace(/&#(?:42|126|91|93|40|41|35|95|96);/gu, (entity) => String.fromCodePoint(Number(entity.slice(2, -1))));

const inlinePattern = /(`[^`\n]+`)|(\*\*[^*\n]+?\*\*)|(~~(?=\S)[^~\n]*?\S~~)|(!?\[[^\]\n]+\]\([^)\s]+\))|(\*(?=[^\s*])[^*\n]*?[^\s*]\*)/gu;

/** One line of the safe subset: bold, italic, strikethrough, inline code; links shown as text with their address. */
function inline(line: string): string {
  let out = '';
  let last = 0;
  for (const match of line.matchAll(inlinePattern)) {
    const [token] = match;
    const index = match.index;
    out += escapeMarkdown(line.slice(last, index));
    last = index + token.length;
    if (match[1] !== undefined) out += `\`${codeSafe(token.slice(1, -1))}\``;
    else if (match[2] !== undefined) {
      const inner = token.slice(2, -2).trim();
      out += inner === '' ? escapeMarkdown(token) : `**${escapeMarkdown(inner)}**`;
    } else if (match[3] !== undefined) out += `~~${escapeMarkdown(token.slice(2, -2))}~~`;
    else if (match[4] !== undefined) {
      const link = /^!?\[([^\]]+)\]\(([^)]+)\)$/u.exec(token);
      out += `${escapeMarkdown(link?.[1] ?? '')}（${escapeMarkdown(link?.[2] ?? '')}）`;
    } else out += `*${escapeMarkdown(token.slice(1, -1))}*`;
  }
  return out + escapeMarkdown(line.slice(last));
}

/**
 * Lark markdown for text that may carry others' words (R2): bold, italic,
 * strikethrough, code, lists and headings render; links show as text with
 * their real address; mentions, colours, images and any other tag stay
 * literal, as does anything that does not pair up.
 */
export function safeMarkdown(value: string): string {
  const out: string[] = [];
  let fenced = false;
  for (const line of value.split('\n')) {
    if (/^\s*```/u.test(line)) {
      fenced = !fenced;
      out.push('```');
      continue;
    }
    if (fenced) {
      out.push(codeSafe(line));
      continue;
    }
    const heading = /^#{1,6}\s+(.+)$/u.exec(line);
    if (heading !== null) {
      out.push(`**${escapeMarkdown(heading[1] ?? '')}**`);
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/u.exec(line);
    if (bullet !== null) {
      out.push(`${bullet[1] ?? ''}- ${inline(bullet[2] ?? '')}`);
      continue;
    }
    const ordered = /^(\s*)(\d{1,3})[.)]\s+(.*)$/u.exec(line);
    if (ordered !== null) {
      out.push(`${ordered[1] ?? ''}${ordered[2] ?? ''}. ${inline(ordered[3] ?? '')}`);
      continue;
    }
    out.push(inline(line));
  }
  if (fenced) out.push('```');
  return out.join('\n');
}

function plain(content: string) {
  return { tag: 'plain_text', content: content.slice(0, 200) };
}

const templates: Record<OwnerCard['tone'], string> = {
  info: 'blue',
  warning: 'orange',
  danger: 'red',
  success: 'green',
  neutral: 'grey',
};

const buttonTypes: Record<CardButton['style'], string> = {
  primary: 'primary_filled',
  danger: 'danger',
  default: 'default',
};

/**
 * Form submissions report the button `name` rather than its callback value,
 * so the verb and nonce are encoded in both.
 */
export function buttonName(value: Record<string, string>): string {
  // Option buttons share the form submit's verb, so they carry their index to stay unique.
  const option = value.option === undefined ? '' : `_o${value.option}`;
  return `jv_${value.verb ?? 'none'}_${value.nonce ?? 'none'}${option}`;
}

const buttonNamePattern = /^jv_(approve|reject|answer|cancel|revise)_([A-Za-z0-9-]{1,64})$/u;

export function parseButtonName(name: string): Record<string, string> | null {
  const match = buttonNamePattern.exec(name);
  return match === null ? null : { verb: match[1] ?? '', nonce: match[2] ?? '' };
}

function button(spec: CardButton, submit: boolean) {
  return {
    tag: 'button',
    name: buttonName(spec.value),
    text: plain(spec.label),
    type: buttonTypes[spec.style],
    width: 'fill',
    // Lark rejects `behaviors` on a form's submit button; the callback then
    // identifies the button by `name`, which carries the verb and nonce.
    ...(submit ? { form_action_type: 'submit' } : { behaviors: [{ type: 'callback', value: spec.value }] }),
  };
}

/** Card JSON 2.0 for a channel-neutral owner card. */
export function renderOwnerCard(card: OwnerCard): Record<string, unknown> {
  const elements: unknown[] = card.sections.map((section) => ({
    tag: 'markdown',
    content: section.label === undefined
      ? safeMarkdown(section.text)
      : `**${escapeMarkdown(section.label)}**\n${safeMarkdown(section.text)}`,
  }));
  if (card.input !== undefined) {
    const explicitSubmit = card.buttons.findIndex((spec) => spec.submit === true);
    const submitIndex = explicitSubmit >= 0 ? explicitSubmit : 0;
    const submit = card.buttons[submitIndex];
    const rest = card.buttons.filter((_spec, index) => index !== submitIndex);
    const form = {
      tag: 'form',
      name: 'jarvis_form',
      elements: [
        {
          tag: 'input',
          name: card.input.name,
          required: true,
          input_type: 'multiline_text',
          rows: 3,
          max_length: 1_000,
          width: 'fill',
          placeholder: plain(card.input.placeholder),
        },
        ...(submit === undefined ? [] : [button(submit, true)]),
      ],
    };
    if (explicitSubmit > 0) {
      if (rest.length > 0) {
        elements.push({
          tag: 'column_set',
          flex_mode: rest.length === 3 ? 'trisect' : 'bisect',
          columns: rest.map((spec) => ({ tag: 'column', elements: [button(spec, false)] })),
        });
      }
      elements.push(form);
    } else {
      elements.push(form);
      elements.push(...rest.map((spec) => button(spec, false)));
    }
  } else if (card.buttons.length > 0) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'bisect',
      columns: card.buttons.map((spec) => ({ tag: 'column', elements: [button(spec, false)] })),
    });
  }
  if (card.links !== undefined && card.links.length > 0) {
    elements.push({
      tag: 'column_set',
      flex_mode: 'bisect',
      columns: card.links.map((link) => ({
        tag: 'column',
        elements: [{ tag: 'button', text: plain(link.label), type: 'primary_filled', width: 'fill', behaviors: [{ type: 'open_url', default_url: link.url }] }],
      })),
    });
  }
  if (card.footnote !== undefined) {
    elements.push({ tag: 'markdown', content: `<font color='grey'>${escapeMarkdown(card.footnote)}</font>`, text_size: 'notation' });
  }
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default', enable_forward: false },
    header: { title: plain(card.title), template: templates[card.tone] },
    body: { direction: 'vertical', vertical_spacing: '12px', elements },
  };
}

/** A reply longer than this (characters or lines) shows its opening and folds the rest. */
const foldChars = 300;
const foldLines = 8;
const leadLines = 6;

/**
 * Splits a long reply into what shows (the first paragraph, at most a few
 * lines, never inside a code block) and what folds; null keeps it whole.
 * Nothing is dropped or added: only blank lines at the cut go.
 */
export function splitLongReply(text: string): { lead: string; rest: string } | null {
  const lines = text.split('\n');
  if ([...text].length <= foldChars && lines.length <= foldLines) return null;
  let cut = 0;
  let fenced = false;
  let lastSafe = 0;
  for (let index = 0; index < lines.length && index < leadLines; index += 1) {
    const line = lines[index] ?? '';
    if (/^\s*```/u.test(line)) fenced = !fenced;
    if (!fenced && line.trim() === '' && index > 0) break;
    cut = index + 1;
    if (!fenced) lastSafe = cut;
  }
  cut = fenced ? lastSafe : cut;
  const lead = lines.slice(0, cut).join('\n').trimEnd();
  let start = cut;
  while (start < lines.length && (lines[start] ?? '').trim() === '') start += 1;
  const rest = lines.slice(start).join('\n');
  return lead === '' || rest.trim() === '' ? null : { lead, rest };
}

/** An answer to the owner in their private chat with the bot: Card 2.0 markdown, no header or reply mark. */
export function renderOwnerReplyCard(text: string): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    body: {
      direction: 'vertical',
      elements: [{ tag: 'markdown', content: safeMarkdown(text) }],
    },
  };
}

/** The reply as sent to colleagues: the text plus the grey reply mark. */
export function renderReplyCard(text: string, mark: string, mentions: readonly string[] = []): Record<string, unknown> {
  // The kernel names whom to @ (bound by the owner's approval); only well-formed open IDs become <at> tags.
  const ats = mentions.filter((id) => /^ou_[A-Za-z0-9_-]+$/u.test(id)).map((id) => `<at id=${id}></at>`);
  // A long reply shows its opening and folds the rest, so it does not fill the chat; the text sent is the same.
  const split = splitLongReply(text);
  const content = split === null
    ? [{ tag: 'markdown', content: safeMarkdown(text) }]
    : [
      { tag: 'markdown', content: safeMarkdown(split.lead) },
      {
        tag: 'collapsible_panel',
        expanded: false,
        header: {
          title: { tag: 'plain_text', content: '展开详情' },
          icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
          icon_position: 'right',
          icon_expanded_angle: -180,
        },
        border: { color: 'grey', corner_radius: '5px' },
        vertical_spacing: '8px',
        padding: '8px 8px 8px 8px',
        elements: [{ tag: 'markdown', content: safeMarkdown(split.rest) }],
      },
    ];
  return {
    schema: '2.0',
    // Cards do not shrink to their text: compact (~400px) keeps every reply close to a chat bubble;
    // a long one folds instead of widening (the owner found full width unsightly).
    config: { update_multi: true, width_mode: 'compact' },
    body: {
      direction: 'vertical',
      elements: [
        ...(ats.length === 0 ? [] : [{ tag: 'markdown', content: ats.join(' ') }]),
        ...content,
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_align: 'right',
          columns: [{
            tag: 'column',
            width: 'auto',
            elements: [{ tag: 'markdown', content: `<font color='grey'>${escapeMarkdown(mark)}</font>`, text_size: 'notation', text_align: 'right' }],
          }],
        },
      ],
    },
  };
}
