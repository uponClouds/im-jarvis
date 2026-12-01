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
 * The brain writes Markdown; Slack reads its own "mrkdwn". Bold, italics,
 * strikethrough, headings (as bold lines) and links are converted; code
 * spans and fenced blocks pass through untouched; `& < >` are escaped
 * everywhere else.
 */
export function toMrkdwn(markdown: string): string {
  return markdown
    .split(/(```[\s\S]*?```|`[^`\n]+`)/u)
    .map((part, index) => (index % 2 === 1 ? part : prose(part)))
    .join('');
}
