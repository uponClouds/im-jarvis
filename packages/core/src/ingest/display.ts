// Display only: leave original message text and mention IDs intact for decisions.
export function formatMentionText(text: string | null, mentions: unknown): string {
  let entries = mentions;
  if (typeof entries === 'string') {
    try { entries = JSON.parse(entries) as unknown; } catch { entries = []; }
  }
  const names = new Map<string, string>();
  if (Array.isArray(entries)) {
    for (const entry of entries.slice(0, 100)) {
      if (entry === null || typeof entry !== 'object' ||
        !('key' in entry) || typeof entry.key !== 'string') continue;
      const name = 'name' in entry && typeof entry.name === 'string'
        ? [...entry.name].filter((character) => {
          const code = character.codePointAt(0) ?? 0;
          return code >= 32 && code !== 127;
        }).join('').trim().slice(0, 128) : '';
      names.set(entry.key, name || ('id' in entry && entry.id === 'all' ? '所有人' : '某位成员'));
    }
  }
  return (text ?? '').replace(/@_user_\d+\b/gu,
    (key) => `@${names.get(key) ?? '某位成员'}`);
}
