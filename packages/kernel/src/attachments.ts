import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { looksLikeCredential } from './policy.ts';

/**
 * Files a worker delivers with a reply (design: DESIGN-FILES.md). Workers put
 * finished files in a per-run delivery directory; the kernel takes them from
 * there (first level only, allowed types and sizes), archives them by hash and
 * scans what it can read. Everything here is deterministic code, no model.
 */

/** What the kernel can read of a type: its text, the text inside an Office zip, or nothing. */
type Readable = 'text' | 'office' | 'opaque';

/** The allowed types (not configurable: no widening of defaults). Old xls / doc are refused (owner, 2026-12-14). */
export const attachmentTypes: Readonly<Record<string, Readable>> = {
  csv: 'text', tsv: 'text', txt: 'text', md: 'text', json: 'text',
  xlsx: 'office', docx: 'office', pptx: 'office',
  pdf: 'opaque', png: 'opaque', jpg: 'opaque', jpeg: 'opaque', gif: 'opaque', webp: 'opaque', zip: 'opaque',
};

/** At most this many files per run. */
export const maxAttachmentsPerRun = 10;

/** What a worker is told about its delivery directory (one paragraph of its prompt). */
export function deliverNote(dir: string): string {
  return [
    `需要交给对方文件（表格、文档、图片等）时，把成品直接放进目录 ${dir}（只放第一层，不建子目录）；这个目录在排查时也可以写，其他地方照旧。`,
    '只放最终要发出去的文件，不放中间文件；不要放密钥、令牌、密码或无关的个人数据。',
    `支持的类型：${Object.keys(attachmentTypes).join('、')}；不支持 xls、doc，表格存 xlsx，文档存 docx。`,
    `最多 ${maxAttachmentsPerRun} 个文件。报告里写明放了哪些文件、各是什么。不需要文件就不要往里放东西。`,
  ].join('');
}

/** `clean`: read, nothing found; `secret`: looks like it carries a credential; `unscanned`: could not be read. */
export type AttachmentVerdict = 'clean' | 'secret' | 'unscanned';

export type AttachmentRejection = 'type' | 'size' | 'count' | 'not_file' | 'name';

export interface CollectedAttachment {
  name: string;
  /** The extension, lower case. */
  kind: string;
  size: number;
  sha256: string;
  verdict: AttachmentVerdict;
  /** What the brain and the owner's card see of it; untrusted data. Empty when unread. */
  preview: string;
  /** A short description (e.g. "3 个表"), when there is one. */
  summary: string | null;
}

const maxNameChars = 120;
const textPreviewLines = 200;
const previewChars = 2_000;
const sheetPreviewRows = 10;
const documentPreviewChars = 1_000;
/** Unpacking an Office file stops past this much text (a zip bomb is not scanned, so it is not clean either). */
const maxUnpackedBytes = 32 * 1024 * 1024;

/** A file name safe to keep and show: no path separators or control characters, at most 120 characters. */
export function sanitizeFileName(name: string): string | null {
  const cleaned = name.normalize('NFC').replace(/[/\\\u0000-\u001f\u007f]/gu, '').trim();
  if (cleaned === '' || /^\.+$/u.test(cleaned)) return null;
  const chars = [...cleaned];
  if (chars.length <= maxNameChars) return cleaned;
  const extension = [...extname(cleaned)];
  if (extension.length >= maxNameChars) return null;
  return `${chars.slice(0, maxNameChars - extension.length).join('')}${extension.join('')}`;
}

function kindOf(name: string): string {
  return extname(name).slice(1).toLowerCase();
}

/**
 * Reads the entries of a zip whose names `want` accepts, as UTF-8 text.
 * Throws on anything that is not a well-formed zip, on encryption or unknown
 * compression, and once the unpacked text passes `limit` bytes.
 */
export function readZip(bytes: Buffer, want: (name: string) => boolean, limit = maxUnpackedBytes): Map<string, string> {
  let end = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 65_535); at -= 1) {
    if (bytes.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error('not a zip');
  const count = bytes.readUInt16LE(end + 10);
  let at = bytes.readUInt32LE(end + 16);
  const out = new Map<string, string>();
  let total = 0;
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > bytes.length || bytes.readUInt32LE(at) !== 0x02014b50) throw new Error('bad zip directory');
    const flags = bytes.readUInt16LE(at + 8);
    const method = bytes.readUInt16LE(at + 10);
    const compressed = bytes.readUInt32LE(at + 20);
    const size = bytes.readUInt32LE(at + 24);
    const nameLength = bytes.readUInt16LE(at + 28);
    const extraLength = bytes.readUInt16LE(at + 30);
    const commentLength = bytes.readUInt16LE(at + 32);
    const local = bytes.readUInt32LE(at + 42);
    const name = bytes.subarray(at + 46, at + 46 + nameLength).toString('utf8');
    at += 46 + nameLength + extraLength + commentLength;
    if (!want(name)) continue;
    if ((flags & 1) !== 0) throw new Error('encrypted zip entry');
    if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) throw new Error('bad zip entry');
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const data = bytes.subarray(start, start + compressed);
    if (data.length !== compressed) throw new Error('truncated zip entry');
    total += size;
    if (total > limit) throw new Error('zip unpacks too large');
    let raw: Buffer;
    if (method === 0) raw = data;
    else if (method === 8) raw = inflateRawSync(data, { maxOutputLength: Math.max(1, limit - total + size) });
    else throw new Error('unknown zip compression');
    out.set(name, raw.toString('utf8'));
  }
  return out;
}

function decodeXml(text: string): string {
  return text.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/giu, (whole, entity: string) => {
    const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
    const known = named[entity.toLowerCase()];
    if (known !== undefined) return known;
    const code = entity.toLowerCase().startsWith('#x') ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10);
    return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** The text runs (`<x:t>`) of an XML part, joined; paragraphs (`</x:p>`) become line breaks. */
function runsOf(xml: string, tag: string): string {
  const lines: string[] = [];
  for (const paragraph of xml.split(new RegExp(`</${tag}:p>`, 'u'))) {
    const runs = [...paragraph.matchAll(new RegExp(`<${tag}:t(?:\\s[^>]*)?>([^<]*)</${tag}:t>`, 'gu'))].map((match) => decodeXml(match[1] ?? ''));
    if (runs.length > 0) lines.push(runs.join(''));
  }
  return lines.join('\n');
}

function byNumber(a: string, b: string): number {
  const number = (name: string) => Number(/(\d+)\.xml$/u.exec(name)?.[1] ?? 0);
  return number(a) - number(b);
}

function clip(text: string, chars: number): string {
  const all = [...text];
  return all.length > chars ? `${all.slice(0, chars).join('')}…` : text;
}

function scanXlsx(bytes: Buffer): { all: string; preview: string; summary: string } {
  const parts = readZip(bytes, (name) => name === 'xl/workbook.xml' || name === 'xl/sharedStrings.xml' || /^xl\/worksheets\/sheet\d+\.xml$/u.test(name));
  const strings = [...(parts.get('xl/sharedStrings.xml') ?? '').matchAll(/<si>([\s\S]*?)<\/si>/gu)]
    .map((match) => [...(match[1] ?? '').matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/gu)].map((run) => decodeXml(run[1] ?? '')).join(''));
  const names = [...(parts.get('xl/workbook.xml') ?? '').matchAll(/<sheet\s[^>]*name="([^"]*)"/gu)].map((match) => decodeXml(match[1] ?? ''));
  const sheets = [...parts.keys()].filter((name) => name.startsWith('xl/worksheets/')).sort(byNumber);
  const preview: string[] = [];
  const all: string[] = [...strings];
  sheets.forEach((sheet, index) => {
    preview.push(`表「${names[index] ?? `Sheet${index + 1}`}」`);
    const rows = [...(parts.get(sheet) ?? '').matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gu)];
    rows.forEach((row, rowIndex) => {
      const cells = [...(row[1] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu)].map((cell) => {
        const attributes = cell[1] ?? '';
        const body = cell[2] ?? '';
        if (/\bt="s"/u.test(attributes)) return strings[Number(/<v>([^<]*)<\/v>/u.exec(body)?.[1] ?? -1)] ?? '';
        if (/\bt="inlineStr"/u.test(attributes)) return [...body.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/gu)].map((run) => decodeXml(run[1] ?? '')).join('');
        return decodeXml(/<v>([^<]*)<\/v>/u.exec(body)?.[1] ?? '');
      });
      all.push(cells.join(' '));
      if (rowIndex < sheetPreviewRows) preview.push(cells.join(' | '));
    });
  });
  return { all: all.join('\n'), preview: preview.join('\n'), summary: `${sheets.length} 个表` };
}

/** Reads what it can of a file: a preview for the brain and the card, and whether it seems to carry a credential. */
export function scanAttachment(name: string, bytes: Buffer): Pick<CollectedAttachment, 'verdict' | 'preview' | 'summary'> {
  const kind = kindOf(name);
  const readable = attachmentTypes[kind];
  const verdictOf = (text: string) => (text.split('\n').some((line) => looksLikeCredential(line)) ? 'secret' : 'clean');
  if (readable === 'text') {
    const text = bytes.toString('utf8');
    const preview = text.split('\n').slice(0, textPreviewLines).join('\n');
    return { verdict: verdictOf(text), preview: clip(preview, previewChars), summary: null };
  }
  if (readable === 'office') {
    try {
      if (kind === 'xlsx') {
        const { all, preview, summary } = scanXlsx(bytes);
        return { verdict: verdictOf(all), preview: clip(preview, previewChars), summary };
      }
      const docx = kind === 'docx';
      const parts = readZip(bytes, (entry) => (docx ? entry === 'word/document.xml' : /^ppt\/slides\/slide\d+\.xml$/u.test(entry)));
      const text = [...parts.keys()].sort(byNumber).map((part) => runsOf(parts.get(part) ?? '', docx ? 'w' : 'a')).join('\n');
      return { verdict: verdictOf(text), preview: clip(text, documentPreviewChars), summary: docx ? null : `${parts.size} 页` };
    } catch {
      return { verdict: 'unscanned', preview: '', summary: null };
    }
  }
  return { verdict: 'unscanned', preview: '', summary: null };
}

const safeId = /^[A-Za-z0-9_-]{1,100}$/u;
const sha256Pattern = /^[0-9a-f]{64}$/u;

/**
 * The kernel's own copy of delivered files, under `root`: `deliver/<runId>/`
 * is where a worker puts them, `files/<sha256>` is the archive (0600).
 */
export class AttachmentArchive {
  readonly #root: string;

  constructor(root: string) {
    this.#root = root;
  }

  #deliverDir(runId: string): string {
    if (!safeId.test(runId)) throw new Error('unsafe run ID');
    return join(this.#root, 'deliver', runId);
  }

  /** The archived file of a hash. */
  pathOf(sha256: string): string {
    if (!sha256Pattern.test(sha256)) throw new Error('not a sha256');
    return join(this.#root, 'files', sha256);
  }

  /** An empty delivery directory for a run (only the owner can enter it). */
  prepare(runId: string): string {
    const dir = this.#deliverDir(runId);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
  }

  /** Takes the run's delivered files into the archive, then removes its delivery directory. */
  collect(runId: string, maxBytes: number): { accepted: CollectedAttachment[]; rejected: { name: string; reason: AttachmentRejection }[] } {
    const dir = this.#deliverDir(runId);
    const accepted: CollectedAttachment[] = [];
    const rejected: { name: string; reason: AttachmentRejection }[] = [];
    if (!existsSync(dir)) return { accepted, rejected };
    try {
      for (const entry of readdirSync(dir).sort()) {
        const path = join(dir, entry);
        const shown = sanitizeFileName(entry) ?? entry.replace(/[^\p{L}\p{N}._ -]/gu, '?');
        const stat = lstatSync(path);
        if (!stat.isFile()) {
          rejected.push({ name: shown, reason: 'not_file' });
          continue;
        }
        const name = sanitizeFileName(entry);
        if (name === null) {
          rejected.push({ name: shown, reason: 'name' });
          continue;
        }
        if (attachmentTypes[kindOf(name)] === undefined) {
          rejected.push({ name, reason: 'type' });
          continue;
        }
        if (stat.size > maxBytes) {
          rejected.push({ name, reason: 'size' });
          continue;
        }
        if (accepted.length >= maxAttachmentsPerRun) {
          rejected.push({ name, reason: 'count' });
          continue;
        }
        const bytes = readFileSync(path);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const target = this.pathOf(sha256);
        mkdirSync(join(this.#root, 'files'), { recursive: true, mode: 0o700 });
        if (!existsSync(target)) writeFileSync(target, bytes, { mode: 0o600 });
        accepted.push({ name, kind: kindOf(name), size: bytes.length, sha256, ...scanAttachment(name, bytes) });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return { accepted, rejected };
  }

  /** An archived file, only while its content still matches its hash. */
  read(sha256: string): Buffer | null {
    const path = this.pathOf(sha256);
    if (!existsSync(path)) return null;
    const bytes = readFileSync(path);
    return createHash('sha256').update(bytes).digest('hex') === sha256 ? bytes : null;
  }

  remove(sha256: string): void {
    rmSync(this.pathOf(sha256), { force: true });
  }

  clear(runId: string): void {
    rmSync(this.#deliverDir(runId), { recursive: true, force: true });
  }
}
