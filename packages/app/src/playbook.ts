import { readFileSync, statSync } from 'node:fs';
import { chmod, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LearnedPlaybook, PlaybookEdit, PlaybookNote } from '@im-jarvis/kernel';

const maxChars = 8_000;

/**
 * The owner's playbook (where to find what, working conventions), read when the
 * brain runs so edits apply at once; re-read only when the file changed. Null
 * when there is no such file.
 */
export function playbookReader(path: string): () => string | null {
  let cached: { mtimeMs: number; size: number; text: string } | null = null;
  return () => {
    let info;
    try {
      info = statSync(path);
    } catch {
      cached = null;
      return null;
    }
    if (cached === null || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
      const chars = [...readFileSync(path, 'utf8').trim()];
      cached = { mtimeMs: info.mtimeMs, size: info.size, text: chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…[截断]` : chars.join('') };
    }
    return cached.text === '' ? null : cached.text;
  };
}

const notePattern = /^\s*[-*]\s+(?:\[(n\d{1,6})\]\s*)?(.+?)\s*$/u;
const nextPattern = /<!--\s*jarvis-next:\s*(\d{1,6})\s*-->/u;

interface LearnedFile {
  notes: PlaybookNote[];
  /** The next number to hand out; above every number seen, so none is reused. */
  next: number;
}

function parseLearned(text: string): LearnedFile {
  const notes: PlaybookNote[] = [];
  const unnumbered: number[] = [];
  let next = Number(nextPattern.exec(text)?.[1] ?? '1');
  for (const line of text.split('\n')) {
    const match = notePattern.exec(line);
    if (match === null) continue;
    const id = match[1];
    const body = (match[2] ?? '').trim();
    if (body.length === 0) continue;
    if (id === undefined) unnumbered.push(notes.length);
    else next = Math.max(next, Number(id.slice(1)) + 1);
    notes.push({ id: id ?? '', text: body });
  }
  // Notes the owner wrote by hand get numbers after the highest one.
  for (const index of unnumbered) {
    const note = notes[index];
    if (note !== undefined) notes[index] = { id: `n${next++}`, text: note.text };
  }
  return { notes, next };
}

function renderLearned(file: LearnedFile): string {
  return [
    '# Jarvis 学到的手册',
    '',
    '由 Jarvis 维护：你在私聊里让它记下的，以及你在「手册提议」卡片上采纳的。可以直接编辑：每条一行，以「- 」开头，保留 [n…] 编号（新加的行不用写编号）。',
    '',
    `<!-- jarvis-next: ${file.next} -->`,
    '',
    ...file.notes.map((note) => `- [${note.id}] ${note.text}`),
    '',
  ].join('\n');
}

/**
 * The learned playbook as a Markdown file next to the owner's playbook: read
 * when the brain runs (re-read only when it changed), rewritten atomically
 * with owner-only permissions.
 */
export function learnedPlaybookFile(path: string): LearnedPlaybook {
  let cached: { mtimeMs: number; size: number; file: LearnedFile } | null = null;
  const load = (): LearnedFile => {
    let info;
    try {
      info = statSync(path);
    } catch {
      cached = null;
      return { notes: [], next: 1 };
    }
    if (cached === null || cached.mtimeMs !== info.mtimeMs || cached.size !== info.size) {
      cached = { mtimeMs: info.mtimeMs, size: info.size, file: parseLearned(readFileSync(path, 'utf8')) };
    }
    return cached.file;
  };
  return {
    notes: () => load().notes.map((note) => ({ ...note })),
    apply: async (edits: readonly PlaybookEdit[]) => {
      const current = load();
      const notes = current.notes.map((note) => ({ ...note }));
      let next = current.next;
      for (const edit of edits) {
        if (edit.id !== null && !notes.some((note) => note.id === edit.id)) throw new Error(`学习手册里没有 ${edit.id}`);
        if (edit.text !== null && /[\r\n]/u.test(edit.text)) throw new Error('一条只能写一行');
      }
      for (const edit of edits) {
        const index = notes.findIndex((note) => note.id === edit.id);
        if (edit.id === null) notes.push({ id: `n${next++}`, text: edit.text ?? '' });
        else if (edit.text === null) notes.splice(index, 1);
        else notes[index] = { id: edit.id, text: edit.text };
      }
      const temporary = join(dirname(path), `.playbook-learned-${process.pid}-${Date.now()}.tmp`);
      await writeFile(temporary, renderLearned({ notes, next }), { mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, path);
      cached = null;
      return notes.map((note) => ({ ...note }));
    },
  };
}
