/** Normalizes a Slack shortcode (strips optional surrounding colons); keeps legacy Lark fallbacks. */
export function slackEmoji(emoji: string): string {
  const cleaned = emoji.trim().replace(/^:+|:+$/gu, '');
  const legacy: Record<string, string> = { Get: 'eyes', OK: 'ok_hand', DONE: 'white_check_mark', THUMBSUP: '+1', Typing: 'hourglass_flowing_sand' };
  return legacy[cleaned] ?? cleaned.toLowerCase().replace(/[^a-z0-9_+-]/gu, '');
}
