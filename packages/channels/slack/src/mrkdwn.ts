/** Escapes Slack's three special characters, so text never turns into a mention, a broadcast or a link. */
export const escapeSlack = (text: string) => text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');

const bold = '\u0001';

/** A bare web address in escaped text; it ends before an escaped bracket or any punctuation that closes it. */
const bareUrl = /https?:\/\/(?:(?!&gt;|&lt;)[^\s|()（）"'「」，。；、\u0001])+/gu;

/** Markdown outside code, in Slack's markup. `plainLinks`: a link shows its text and its real address, never one hiding the other. */
function prose(text: string, plainLinks: boolean): string {
  const out = escapeSlack(text)
    .replace(/^#{1,6}[ \t]+(.+)$/gmu, `${bold}$1${bold}`)
    .replace(/\*\*(.+?)\*\*|__(.+?)__/gu, (_whole, a: string | undefined, b: string | undefined) => `${bold}${a ?? b ?? ''}${bold}`)
    .replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/gu, '$1_$2_')
    .replace(/~~(.+?)~~/gu, '~$1~');
  return (plainLinks
    ? out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/gu, '$1（$2）').replace(bareUrl, '<$&>')
    : out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/gu, '<$2|$1>'))
    .replace(new RegExp(bold, 'gu'), '*');
}

/**
 * Markdown list items as Slack bullets: Slack shows a "- " from the API as a
 * plain dash. Nested items (indented) become an indented hollow bullet;
 * numbered lists already read fine and stay. `lineStart` says whether the
 * text begins a line (it does not right after a fenced block).
 */
function bullets(text: string, lineStart: boolean): string {
  return text.replace(/(^|\n)([ \t]*)[-*+][ \t]+(?=\S)/gu, (whole, before: string, indent: string, offset: number) => {
    if (offset === 0 && before === '' && !lineStart) return whole;
    return `${before}${indent.length === 0 ? '• ' : '    ◦ '}`;
  });
}

function convert(markdown: string, code: (part: string) => string, plainLinks: boolean): string {
  const inline = (text: string) => text
    .split(/(`[^`\n]+`)/u)
    .map((part, index) => (index % 2 === 1 ? code(part) : prose(part, plainLinks)))
    .join('');
  return markdown
    .split(/(```[\s\S]*?```)/u)
    .map((part, index) => (index % 2 === 1 ? code(part) : inline(bullets(part, index === 0))))
    .join('');
}

/**
 * The brain writes Markdown; Slack reads its own "mrkdwn". Bold, italics,
 * strikethrough, headings (as bold lines), list items (as bullets) and links
 * are converted; code spans and fenced blocks pass through untouched;
 * `& < >` are escaped everywhere else.
 */
export function toMrkdwn(markdown: string): string {
  return convert(markdown, (part) => part, false);
}

/**
 * The same for the owner's cards, which carry others' words (R2): code is
 * escaped too, since Slack reads `<…>` inside it, and links show where they
 * really go.
 */
export function toSafeMrkdwn(markdown: string): string {
  return convert(markdown, escapeSlack, true);
}
