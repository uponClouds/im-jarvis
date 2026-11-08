/**
 * The learned playbook: notes Jarvis picked up about where to find what, kept
 * apart from the owner's own playbook. The owner's own words in the bot chat
 * go in directly; anything that came from colleagues, worker reports or images
 * is only a proposal until the owner approves it on a card (R2).
 */

export interface PlaybookNote {
  /** `n` plus a number; never reused. */
  id: string;
  text: string;
}

/** `id` null: add `text`. `text` null: remove note `id`. Both set: replace note `id`. */
export interface PlaybookEdit {
  id: string | null;
  text: string | null;
}

/** Where learned notes live (a file next to the owner's playbook). */
export interface LearnedPlaybook {
  /** The current notes, in order. */
  notes(): PlaybookNote[];
  /** Applies the edits at once and returns the notes after; an unknown note fails the whole batch. */
  apply(edits: readonly PlaybookEdit[]): Promise<PlaybookNote[]>;
}

export const playbookLimits = {
  noteChars: 300,
  maxNotes: 80,
  maxEdits: 20,
  /** Proposals waiting on the owner's card at most. */
  maxPending: 12,
} as const;

const oneLine = (text: string) => text.replace(/\s+/gu, ' ').trim();

/** Normalizes the edits against the current notes; what cannot be applied is refused with a reason. */
export function checkPlaybookEdits(edits: readonly PlaybookEdit[], notes: readonly PlaybookNote[]): { edits: PlaybookEdit[]; refused: string[] } {
  const known = new Map(notes.map((note) => [note.id, note.text]));
  const texts = new Set(notes.map((note) => note.text));
  const touched = new Set<string>();
  let count = notes.length;
  const kept: PlaybookEdit[] = [];
  const refused: string[] = [];
  for (const edit of edits) {
    if (kept.length >= playbookLimits.maxEdits) {
      refused.push(`一次最多改 ${playbookLimits.maxEdits} 条`);
      continue;
    }
    const text = edit.text === null ? null : oneLine(edit.text);
    if (edit.id === null && text === null) {
      refused.push('空的修改');
      continue;
    }
    if (edit.id !== null) {
      if (!known.has(edit.id)) {
        refused.push(`没有 ${edit.id} 这一条`);
        continue;
      }
      if (touched.has(edit.id)) {
        refused.push(`${edit.id} 改了两次`);
        continue;
      }
    }
    if (text !== null) {
      if (text.length === 0) {
        refused.push('内容为空');
        continue;
      }
      if ([...text].length > playbookLimits.noteChars) {
        refused.push(`一条最多 ${playbookLimits.noteChars} 字`);
        continue;
      }
      if (texts.has(text)) {
        refused.push(`已经有这一条：${text}`);
        continue;
      }
    }
    if (edit.id === null) {
      if (count >= playbookLimits.maxNotes) {
        refused.push(`手册最多 ${playbookLimits.maxNotes} 条，先删掉过时的`);
        continue;
      }
      count += 1;
    } else {
      touched.add(edit.id);
      if (text === null) count -= 1;
    }
    if (text !== null) texts.add(text);
    kept.push({ id: edit.id, text });
  }
  return { edits: kept, refused };
}

/** One edit in words, for the owner. */
export function describePlaybookEdit(edit: PlaybookEdit, notes: readonly PlaybookNote[]): string {
  const old = edit.id === null ? undefined : notes.find((note) => note.id === edit.id)?.text;
  if (edit.id === null) return `新增：${edit.text ?? ''}`;
  if (edit.text === null) return `删除 [${edit.id}]：${old ?? ''}`;
  return `修改 [${edit.id}]：${edit.text}${old === undefined ? '' : `（原：${old}）`}`;
}
