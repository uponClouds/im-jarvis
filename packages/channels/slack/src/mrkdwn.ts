/** Escapes Slack's three special characters, so text never turns into a mention, a broadcast or a link. */
const escape = (text: string) => text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;');

const bold = '\u0001';

/** Markdown outside code, in Slack's markup. */
function prose(text: string): string {
  return escape(text)
    .replace(/^#{1,6}[ \t]+(.+)$/gmu, `${bold}$1${bold}`)
    .replace(/\*\*(.+?)\*\*|__(.+?)__/gu, (_whole, a: string | undefined, b: string | undefined) => `${bold}${a ?? b ?? ''}${bold}`)
    .replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/gu, '$1_$2_')
    .replace(/~~(.+?)~~/gu, '~$1~')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/gu, '<$2|$1>')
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

/** Inline Markdown outside fenced blocks: code spans stay as written. */
function inline(text: string): string {
  return text
    .split(/(`[^`\n]+`)/u)
    .map((part, index) => (index % 2 === 1 ? part : prose(part)))
    .join('');
}

/**
 * The brain writes Markdown; Slack reads its own "mrkdwn". Bold, italics,
 * strikethrough, headings (as bold lines), list items (as bullets) and links
 * are converted; code spans and fenced blocks pass through untouched;
 * `& < >` are escaped everywhere else.
 */
export function toMrkdwn(markdown: string): string {
  return markdown
    .split(/(```[\s\S]*?```)/u)
    .map((part, index) => (index % 2 === 1 ? part : inline(bullets(part, index === 0))))
    .join('');
}
