import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileLogSink, createLogger } from './log.ts';

const day = 86_400_000;
const local = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).getTime();

describe('file log sink', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'jarvis-log-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('appends redacted JSON lines to a private file per local day', () => {
    let now = local(2026, 11, 3);
    const dir = join(root, 'logs');
    const sink = createFileLogSink({ dir, retentionDays: 7, now: () => now, warn: () => {} });
    const log = createLogger(sink.write);
    log.warn('codex.turn_failed', { kind: 'other', detail: 'synthetic upstream error', text: '消息正文' });
    now = local(2026, 11, 4);
    log.info('next.day');
    expect(readdirSync(dir).sort()).toEqual(['jarvis-2026-11-03.log', 'jarvis-2026-11-04.log']);
    const first = readFileSync(join(dir, 'jarvis-2026-11-03.log'), 'utf8').trim();
    expect(JSON.parse(first)).toMatchObject({ level: 'warn', event: 'codex.turn_failed', detail: 'synthetic upstream error', text: '[4 chars]' });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'jarvis-2026-11-03.log')).mode & 0o777).toBe(0o600);
  });

  it('deletes only its own day files older than the retention, at start and on rollover', () => {
    const dir = join(root, 'logs');
    let now = local(2026, 11, 10);
    createFileLogSink({ dir, retentionDays: 1, now: () => now, warn: () => {} }).write('{}');
    for (const name of ['jarvis-2026-11-01.log', 'jarvis-2026-11-08.log', 'jarvis-2026-11-09.log', 'notes.txt', 'jarvis-latest.log']) writeFileSync(join(dir, name), 'x');
    const sink = createFileLogSink({ dir, retentionDays: 2, now: () => now, warn: () => {} });
    expect(readdirSync(dir).sort()).toEqual(['jarvis-2026-11-08.log', 'jarvis-2026-11-09.log', 'jarvis-2026-11-10.log', 'jarvis-latest.log', 'notes.txt']);
    now += day;
    sink.write('{}');
    expect(readdirSync(dir).sort()).toEqual(['jarvis-2026-11-09.log', 'jarvis-2026-11-10.log', 'jarvis-2026-11-11.log', 'jarvis-latest.log', 'notes.txt']);
  });

  it('keeps running when the log cannot be written, warning once', () => {
    const blocked = join(root, 'not-a-dir');
    writeFileSync(blocked, 'x');
    const warnings: string[] = [];
    const sink = createFileLogSink({ dir: blocked, retentionDays: 7, now: () => local(2026, 11, 3), warn: (message) => warnings.push(message) });
    expect(() => { sink.write('{}'); sink.write('{}'); }).not.toThrow();
    expect(warnings).toHaveLength(1);
  });
});
