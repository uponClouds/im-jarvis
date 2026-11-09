import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { checkPlaybookEdits, looksLikeCredential } from '@im-jarvis/kernel';
import type { PlaybookEdit } from '@im-jarvis/kernel';
import { parseConfig } from './config.ts';
import { learnedPlaybookFile } from './playbook.ts';

/**
 * Edits the owner makes on the local panel (R2, fourth source): the owner's
 * playbook, learned-playbook notes, and config settings that apply while
 * Jarvis runs. Nothing else: no cards, no sending, no grants, no restart-only
 * settings. Each edit names the file version the owner saw and is refused if
 * the file changed since; the result must still be valid, credentials are
 * refused, files are replaced atomically, and every edit is audited (what
 * changed, never the text).
 */

export class PanelEditError extends Error {
  override readonly name = 'PanelEditError';
  readonly status: 400 | 409;
  constructor(status: 400 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

type SettingType =
  | { kind: 'enum'; options: readonly string[] }
  | { kind: 'boolean' }
  | { kind: 'number' }
  | { kind: 'string' }
  | { kind: 'list' };

export interface EditableSetting {
  path: string;
  label: string;
  type: SettingType;
  /** The value when the key is absent; null when there is none to show. */
  fallback: unknown;
  /** Removing the key (value null) is allowed and means the default. */
  optional: boolean;
}

/** Settings the panel may change: the live ones (`reload.ts`), except conversation lists. */
export const editableSettings: readonly EditableSetting[] = [
  { path: 'mode', label: '全局模式（auto 会在把握足够时以你的身份自动发送）', type: { kind: 'enum', options: ['ask', 'auto'] }, fallback: 'ask', optional: true },
  { path: 'report_all_decisions', label: '每个决策都私聊告诉你', type: { kind: 'boolean' }, fallback: false, optional: true },
  { path: 'owner.name', label: '你的名字', type: { kind: 'string' }, fallback: null, optional: false },
  { path: 'owner.aliases', label: '别名（群里提到即算找你，逗号分隔）', type: { kind: 'list' }, fallback: [], optional: true },
  { path: 'owner.time_zone', label: '时区（IANA，例如 Asia/Shanghai；空为本机）', type: { kind: 'string' }, fallback: null, optional: true },
  { path: 'reply.mark', label: '回复右下角的小字', type: { kind: 'string' }, fallback: 'Agent Reply', optional: true },
  { path: 'reply.approval_ttl_minutes', label: '审批卡片有效分钟（1–1440）', type: { kind: 'number' }, fallback: 60, optional: true },
  { path: 'reply.auto_confidence_threshold', label: 'auto 自动发送的把握下限（0.5–1）', type: { kind: 'number' }, fallback: 0.85, optional: true },
  { path: 'reply.owner_active_minutes', label: '你刚发言后多少分钟内不自动发送（0–1440）', type: { kind: 'number' }, fallback: 15, optional: true },
  { path: 'reply.ack_reaction', label: '接下同事请求时以你的身份加表情', type: { kind: 'boolean' }, fallback: false, optional: true },
  { path: 'reply.ack_emoji', label: '表情类型（飞书 emoji_type）', type: { kind: 'string' }, fallback: 'Get', optional: true },
  { path: 'retention_days', label: '消息与草稿保留天数（1–90）', type: { kind: 'number' }, fallback: 7, optional: true },
  { path: 'groups.follow_up_minutes', label: '群里有人找你后，跟进他补充的分钟数（1–120）', type: { kind: 'number' }, fallback: 15, optional: true },
  { path: 'groups.debounce_seconds', label: '群消息静默多少秒后再处理（0–600）', type: { kind: 'number' }, fallback: 30, optional: true },
  { path: 'digest.interval_minutes', label: '话题汇总间隔分钟（0 为关闭）', type: { kind: 'number' }, fallback: 120, optional: true },
];

const conversationMode = /^conversations\.(oc_[A-Za-z0-9_-]{1,64})\.mode$/u;
const playbookMaxChars = 8_000;

/** A file's version as the panel sees it: a hash of its content, or `missing`. */
export function versionOf(text: string | null): string {
  return text === null ? 'missing' : createHash('sha256').update(text).digest('hex');
}

const bad = (message: string) => new PanelEditError(400, message);

function checkValue(setting: EditableSetting, value: unknown): unknown {
  if (value === null) {
    if (!setting.optional) throw bad(`${setting.path} 不能清空`);
    return null;
  }
  const type = setting.type;
  if (type.kind === 'enum' && (typeof value !== 'string' || !type.options.includes(value))) throw bad(`${setting.path} 只能是 ${type.options.join(' / ')}`);
  if (type.kind === 'boolean' && typeof value !== 'boolean') throw bad(`${setting.path} 必须是开或关`);
  if (type.kind === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw bad(`${setting.path} 必须是数字`);
  if (type.kind === 'string') {
    if (typeof value !== 'string' || value.trim() === '' || /[\r\n]/u.test(value) || [...value].length > 200) throw bad(`${setting.path} 必须是一行非空文字（最多 200 字）`);
    if (looksLikeCredential(value)) throw bad(`${setting.path} 像是凭据，没有写入`);
    return value.trim();
  }
  if (type.kind === 'list') {
    if (!Array.isArray(value) || value.length > 20 || !value.every((item) => typeof item === 'string' && item.trim() !== '' && [...item].length <= 50)) throw bad(`${setting.path} 必须是文字列表`);
    if (value.some((item) => looksLikeCredential(item as string))) throw bad(`${setting.path} 像是凭据，没有写入`);
    return (value as string[]).map((item) => item.trim());
  }
  return value;
}

/** Applies setting edits to the YAML in place (comments kept); the result must be a valid config. */
export function applySettingEdits(text: string, edits: readonly { path: string; value: unknown }[]): string {
  const doc = parseDocument(text);
  for (const edit of edits) {
    const conversation = conversationMode.exec(edit.path);
    if (conversation !== null) {
      if (edit.value !== null && edit.value !== 'ask' && edit.value !== 'auto') throw bad('会话模式只能是 ask / auto / 跟随全局');
      const list = doc.get('conversations', true);
      const item = isSeq(list) ? list.items.find((entry) => isMap(entry) && entry.get('id') === conversation[1]) : undefined;
      if (!isMap(item)) throw bad('这个会话不在配置的监听列表里');
      if (edit.value === null) item.delete('mode');
      else item.set('mode', edit.value);
      continue;
    }
    const setting = editableSettings.find((candidate) => candidate.path === edit.path);
    if (setting === undefined) throw bad(`面板不能修改 ${edit.path}（需重启的设置请直接编辑文件）`);
    const value = checkValue(setting, edit.value);
    const keys = setting.path.split('.');
    if (value === null) {
      doc.deleteIn(keys);
    } else if (!Array.isArray(value) && isScalar(doc.getIn(keys, true))) {
      // In place, so a comment on the same line stays.
      (doc.getIn(keys, true) as { value: unknown }).value = value;
    } else {
      const node = doc.createNode(value);
      if (Array.isArray(value)) (node as { flow?: boolean }).flow = true;
      doc.setIn(keys, node);
    }
  }
  const next = doc.toString({ flowCollectionPadding: false });
  try {
    parseConfig(next);
  } catch (error) {
    throw bad(`修改后配置无效，没有写入：${error instanceof Error ? error.message : String(error)}`);
  }
  return next;
}

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

async function replaceFile(path: string, text: string, fallbackMode: number): Promise<void> {
  let mode = fallbackMode;
  try {
    mode = (await stat(path)).mode & 0o777;
  } catch { /* new file */ }
  const temporary = join(dirname(path), `.panel-${process.pid}-${Date.now()}.tmp`);
  await writeFile(temporary, text, { mode });
  await chmod(temporary, mode);
  await rename(temporary, path);
}

function record(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw bad('请求格式不对');
  const value = body as Record<string, unknown>;
  if (typeof value.version !== 'string') throw bad('缺少文件版本，请刷新后再改');
  return value;
}

function checkVersion(current: string | null, version: unknown): void {
  if (versionOf(current) !== version) throw new PanelEditError(409, '文件在你打开之后被改过（可能是 Jarvis 或你在别处改的），请刷新后再改');
}

export interface PanelEditor {
  config(body: unknown): Promise<void>;
  playbook(body: unknown): Promise<void>;
  learned(body: unknown): Promise<void>;
}

/** Where the owner's playbook lives: as the config says, else next to the config file. */
export function playbookPaths(configFile: string): { playbook: string; learned: string } {
  let playbook = join(dirname(configFile), 'playbook.md');
  let text: string | null = null;
  try {
    text = readFileSync(configFile, 'utf8');
  } catch { /* no config: the default place */ }
  try {
    if (text !== null) playbook = parseConfig(text).owner.playbookFile ?? playbook;
  } catch { /* invalid config: the default place */ }
  return { playbook, learned: join(dirname(playbook), 'playbook.learned.md') };
}

export function createPanelEditor(options: { configFile: string; audit: (type: string, data: Record<string, unknown>) => void }): PanelEditor {
  return {
    config: async (body) => {
      const request = record(body);
      const edits = request.edits;
      if (!Array.isArray(edits) || edits.length === 0 || edits.length > 30) throw bad('没有要改的设置');
      const parsed = edits.map((edit: unknown) => {
        if (typeof edit !== 'object' || edit === null || typeof (edit as { path?: unknown }).path !== 'string' || !('value' in edit)) throw bad('请求格式不对');
        return edit as { path: string; value: unknown };
      });
      const current = await readOrNull(options.configFile);
      checkVersion(current, request.version);
      if (current === null) throw bad('找不到配置文件');
      const next = applySettingEdits(current, parsed);
      await replaceFile(options.configFile, next, 0o600);
      options.audit('panel.config_edited', { paths: parsed.map((edit) => edit.path) });
    },
    playbook: async (body) => {
      const request = record(body);
      if (typeof request.text !== 'string') throw bad('请求格式不对');
      const text = request.text;
      if ([...text].length > playbookMaxChars) throw bad(`手册最多 ${playbookMaxChars} 字（超出的部分 Jarvis 也读不到）`);
      if (text.split('\n').some((line) => looksLikeCredential(line))) throw bad('手册里有像凭据的内容，没有写入：手册只写「去哪查」，不写密钥本身');
      const { playbook } = playbookPaths(options.configFile);
      checkVersion(await readOrNull(playbook), request.version);
      await replaceFile(playbook, text, 0o600);
      options.audit('panel.playbook_edited', { chars: [...text].length });
    },
    learned: async (body) => {
      const request = record(body);
      const edits = request.edits;
      if (!Array.isArray(edits) || edits.length === 0) throw bad('没有要改的条目');
      const parsed: PlaybookEdit[] = edits.map((edit: unknown) => {
        const value = edit as { id?: unknown; text?: unknown } | null;
        if (typeof value !== 'object' || value === null) throw bad('请求格式不对');
        const id = value.id ?? null;
        const text = value.text ?? null;
        if ((id !== null && typeof id !== 'string') || (text !== null && typeof text !== 'string')) throw bad('请求格式不对');
        return { id, text };
      });
      if (parsed.some((edit) => edit.text !== null && looksLikeCredential(edit.text))) throw bad('条目像是凭据，没有写入');
      const { learned } = playbookPaths(options.configFile);
      checkVersion(await readOrNull(learned), request.version);
      const file = learnedPlaybookFile(learned);
      const checked = checkPlaybookEdits(parsed, file.notes());
      if (checked.refused.length > 0) throw bad(`没有写入：${checked.refused.join('；')}`);
      await file.apply(checked.edits);
      options.audit('panel.learned_edited', { count: checked.edits.length });
    },
  };
}
