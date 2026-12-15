import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AttachmentArchive, readZip, sanitizeFileName, scanAttachment } from './attachments.ts';
import { fakeSecrets } from './testing.ts';

/** A minimal zip (stored or deflated entries) for tests. */
function zip(entries: Record<string, string>, deflate = true): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const raw = Buffer.from(text, 'utf8');
    const data = deflate ? deflateRawSync(raw) : raw;
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const xlsx = (cells: string[][], strings: string[] = []) => zip({
  'xl/workbook.xml': '<workbook><sheets><sheet name="统计" sheetId="1" r:id="rId1"/></sheets></workbook>',
  'xl/sharedStrings.xml': `<sst>${strings.map((text) => `<si><t>${text}</t></si>`).join('')}</sst>`,
  'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${cells.map((row, index) => `<row r="${index + 1}">${row.join('')}</row>`).join('')}</sheetData></worksheet>`,
});

describe('sanitizeFileName', () => {
  it('keeps ordinary names, Chinese included', () => {
    expect(sanitizeFileName('埋点统计 2026.xlsx')).toBe('埋点统计 2026.xlsx');
  });

  it('drops path separators and control characters', () => {
    expect(sanitizeFileName('a/b\\c\u0000d.csv')).toBe('abcd.csv');
  });

  it('refuses names that are empty or only dots after cleaning', () => {
    expect(sanitizeFileName('/\\')).toBeNull();
    expect(sanitizeFileName('..')).toBeNull();
  });

  it('shortens long names and keeps the extension', () => {
    const name = sanitizeFileName(`${'长'.repeat(200)}.xlsx`);
    expect(name).not.toBeNull();
    expect([...name ?? ''].length).toBeLessThanOrEqual(120);
    expect(name?.endsWith('.xlsx')).toBe(true);
  });
});

describe('readZip', () => {
  it('reads stored and deflated entries, only the wanted ones', () => {
    const bytes = zip({ 'a.xml': '<a/>', 'b.xml': '<b/>' });
    expect([...readZip(bytes, (name) => name === 'b.xml').entries()]).toEqual([['b.xml', '<b/>']]);
    expect(readZip(zip({ 'a.xml': '<a/>' }, false), () => true).get('a.xml')).toBe('<a/>');
  });

  it('throws on something that is not a zip', () => {
    expect(() => readZip(Buffer.from('not a zip'), () => true)).toThrow();
  });

  it('refuses entries that unpack past the limit', () => {
    const bytes = zip({ 'big.xml': 'x'.repeat(5_000) });
    expect(() => readZip(bytes, () => true, 1_000)).toThrow();
  });
});

describe('scanAttachment', () => {
  it('previews a text file and finds it clean', () => {
    const result = scanAttachment('data.csv', Buffer.from('事件,次数\nopen,12\nclose,3\n'));
    expect(result.verdict).toBe('clean');
    expect(result.preview).toContain('open,12');
  });

  it('marks a text file with a credential as secret', () => {
    expect(scanAttachment('notes.txt', Buffer.from(`token: ${fakeSecrets.githubToken}\n`)).verdict).toBe('secret');
  });

  it('keeps a text preview to the first 200 lines', () => {
    const text = Array.from({ length: 300 }, (_, index) => `line ${index}`).join('\n');
    const { preview } = scanAttachment('long.txt', Buffer.from(text));
    expect(preview).toContain('line 199');
    expect(preview).not.toContain('line 200');
  });

  it('previews the first rows of each sheet of an xlsx, shared and inline strings alike', () => {
    const bytes = xlsx([
      ['<c r="A1" t="s"><v>0</v></c>', '<c r="B1" t="s"><v>1</v></c>'],
      ['<c r="A2" t="inlineStr"><is><t>打开会议</t></is></c>', '<c r="B2"><v>42</v></c>'],
    ], ['事件', '次数']);
    const result = scanAttachment('stats.xlsx', bytes);
    expect(result.verdict).toBe('clean');
    expect(result.preview).toContain('统计');
    expect(result.preview).toContain('事件 | 次数');
    expect(result.preview).toContain('打开会议 | 42');
    expect(result.summary).toBe('1 个表');
  });

  it('finds a credential anywhere in an xlsx, not only in the preview rows', () => {
    const rows = Array.from({ length: 30 }, (_, index) => [`<c r="A${index + 1}"><v>${index}</v></c>`]);
    rows.push(['<c r="A31" t="s"><v>0</v></c>']);
    expect(scanAttachment('stats.xlsx', xlsx(rows, [fakeSecrets.openAiKey])).verdict).toBe('secret');
  });

  it('reads the text of a docx and a pptx', () => {
    const docx = zip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>结论：有埋点</w:t></w:r></w:p></w:body></w:document>' });
    expect(scanAttachment('report.docx', docx).preview).toContain('结论：有埋点');
    const pptx = zip({ 'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>第一页 &amp; 标题</a:t></a:r></a:p></p:sld>' });
    expect(scanAttachment('deck.pptx', pptx).preview).toContain('第一页 & 标题');
  });

  it('calls an Office file it cannot unpack unscanned', () => {
    expect(scanAttachment('broken.xlsx', Buffer.from('nope')).verdict).toBe('unscanned');
  });

  it('calls pdf, images and zip unscanned with no preview', () => {
    for (const name of ['a.pdf', 'b.png', 'c.zip']) {
      expect(scanAttachment(name, Buffer.from('x'))).toEqual({ verdict: 'unscanned', preview: '', summary: null });
    }
  });
});

describe('AttachmentArchive', () => {
  let root: string;
  let archive: AttachmentArchive;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jarvis-attachments-'));
    archive = new AttachmentArchive(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('prepares an empty private delivery directory per run, emptying a leftover one', () => {
    const dir = archive.prepare('run-1');
    writeFileSync(join(dir, 'old.csv'), 'x');
    const again = archive.prepare('run-1');
    expect(again).toBe(dir);
    expect(readdirSync(dir)).toEqual([]);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('refuses a run ID that could leave the archive', () => {
    expect(() => archive.prepare('../x')).toThrow();
  });

  it('collects allowed files, archives them by hash, and empties the delivery directory', () => {
    const dir = archive.prepare('run-1');
    writeFileSync(join(dir, '统计.csv'), 'a,b\n1,2\n');
    const result = archive.collect('run-1', 1_000_000);
    expect(result.rejected).toEqual([]);
    expect(result.accepted).toHaveLength(1);
    const [file] = result.accepted;
    const sha256 = createHash('sha256').update('a,b\n1,2\n').digest('hex');
    expect(file).toMatchObject({ name: '统计.csv', kind: 'csv', size: 8, sha256, verdict: 'clean' });
    expect(archive.read(sha256)?.toString()).toBe('a,b\n1,2\n');
    expect(statSync(archive.pathOf(sha256)).mode & 0o777).toBe(0o600);
    expect(existsSync(dir)).toBe(false);
  });

  it('rejects other types, old Office formats, directories, links and files over the limit, with reasons', () => {
    const dir = archive.prepare('run-1');
    writeFileSync(join(dir, 'tool.exe'), 'x');
    writeFileSync(join(dir, 'old.xls'), 'x');
    writeFileSync(join(dir, 'big.csv'), 'x'.repeat(2_000));
    mkdirSync(join(dir, 'sub.csv'));
    writeFileSync(join(root, 'outside.csv'), 'secret');
    symlinkSync(join(root, 'outside.csv'), join(dir, 'link.csv'));
    const result = archive.collect('run-1', 1_000);
    expect(result.accepted).toEqual([]);
    expect(Object.fromEntries(result.rejected.map((entry) => [entry.name, entry.reason]))).toEqual({
      'tool.exe': 'type', 'old.xls': 'type', 'big.csv': 'size', 'sub.csv': 'not_file', 'link.csv': 'not_file',
    });
  });

  it('takes at most ten files and rejects the rest', () => {
    const dir = archive.prepare('run-1');
    for (let index = 0; index < 12; index += 1) writeFileSync(join(dir, `f${String(index).padStart(2, '0')}.txt`), String(index));
    const result = archive.collect('run-1', 1_000);
    expect(result.accepted).toHaveLength(10);
    expect(result.rejected.map((entry) => entry.reason)).toEqual(['count', 'count']);
  });

  it('collects nothing when the run left no directory', () => {
    expect(archive.collect('never', 1_000)).toEqual({ accepted: [], rejected: [] });
  });

  it('reads back only a file whose content still matches its hash', () => {
    const dir = archive.prepare('run-1');
    writeFileSync(join(dir, 'a.txt'), 'hello');
    const [file] = archive.collect('run-1', 1_000).accepted;
    if (file === undefined) throw new Error('not collected');
    writeFileSync(archive.pathOf(file.sha256), 'changed');
    expect(archive.read(file.sha256)).toBeNull();
    archive.remove(file.sha256);
    expect(archive.read(file.sha256)).toBeNull();
    expect(() => archive.pathOf('../../etc')).toThrow();
  });

  it('clears a run’s delivery directory', () => {
    const dir = archive.prepare('run-2');
    writeFileSync(join(dir, 'a.txt'), 'x');
    archive.clear('run-2');
    expect(existsSync(dir)).toBe(false);
  });
});
