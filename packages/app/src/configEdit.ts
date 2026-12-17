import { chmod, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isMap, isSeq, parseDocument } from 'yaml';
import type { ConfigEditor } from '@im-jarvis/kernel';
import { parseConfig } from './config.ts';

/**
 * Edits of the owner's config file that Jarvis makes on the owner's card
 * approval (watching a group, or no longer). The YAML document is edited in
 * place, so comments and the rest of the file stay; the result must still be a
 * valid config, or nothing is written. The running config follows through the
 * usual hot reload.
 */

const chatIdPattern = /^oc_[A-Za-z0-9_-]{1,64}$/u;
/** A Slack public or private channel. */
const slackChannelPattern = /^[CG][A-Z0-9]{2,20}$/u;

function conversationIds(text: string): string[] {
  return [...parseConfig(text).conversations.listed.keys()];
}

export function addConversation(text: string, entry: { id: string; kind: 'group'; name: string; platform?: 'lark' | 'slack' }): string {
  const slack = entry.platform === 'slack';
  if (!(slack ? slackChannelPattern : chatIdPattern).test(entry.id)) throw new Error('群聊 ID 格式不对');
  if (conversationIds(text).includes(entry.id)) throw new Error('这个群已在监听');
  const doc = parseDocument(text);
  const name = [...entry.name.replace(/[\r\n]+/gu, ' ').trim()].slice(0, 100).join('');
  const item = doc.createNode({ id: entry.id, kind: entry.kind, ...(name === '' ? {} : { name }), ...(slack ? { platform: 'slack' } : {}) });
  item.flow = true;
  const list = doc.get('conversations', true);
  if (isSeq(list)) list.add(item);
  else doc.set('conversations', doc.createNode([item]));
  const next = doc.toString();
  if (!conversationIds(next).includes(entry.id)) throw new Error('写入后没有找到这个群，配置未修改');
  return next;
}

export function removeConversation(text: string, id: string): string {
  if (!conversationIds(text).includes(id)) throw new Error('这个会话不在配置的监听列表里');
  const doc = parseDocument(text);
  const list = doc.get('conversations', true);
  if (!isSeq(list)) throw new Error('这个会话不在配置的监听列表里');
  const index = list.items.findIndex((item) => isMap(item) && item.get('id') === id);
  if (index < 0) throw new Error('这个会话不在配置的监听列表里');
  list.delete(index);
  const next = doc.toString();
  if (conversationIds(next).includes(id)) throw new Error('移除后仍在列表里，配置未修改');
  return next;
}

export function addMcpServer(text: string, entry: Record<string, unknown>): string {
  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  if (id === '') throw new Error('MCP 服务器 ID 不能为空');
  if (parseConfig(text).mcpServers.some((existing) => existing.id === id)) {
    throw new Error(`外部 MCP「${id}」已存在`);
  }
  const doc = parseDocument(text);
  const item = doc.createNode(entry);
  const list = doc.get('mcp_servers', true);
  if (isSeq(list)) list.add(item);
  else doc.set('mcp_servers', doc.createNode([item]));
  const next = doc.toString({ flowCollectionPadding: false });
  if (!parseConfig(next).mcpServers.some((added) => added.id === id)) {
    throw new Error('写入后没有找到该外部 MCP，配置未修改');
  }
  return next;
}

/** Appends env var names to `service.keychain_env` while preserving defaults and YAML comments. */
export function addKeychainEnvVars(text: string, names: readonly string[]): string {
  const uniqueNew = [...new Set(names.filter((n) => n.trim() !== ''))];
  if (uniqueNew.length === 0) return text;
  const current = parseConfig(text).service.keychainEnv;
  const merged = [...new Set([...current, ...uniqueNew])];
  if (merged.length === current.length) return text;
  const doc = parseDocument(text);
  doc.setIn(['service', 'keychain_env'], merged);
  const next = doc.toString({ flowCollectionPadding: false });
  parseConfig(next);
  return next;
}

/** Reads, edits and atomically replaces the file, keeping its permissions; a failed edit writes nothing. */
export async function editConfigFile(path: string, edit: (text: string) => string): Promise<void> {
  const text = await readFile(path, 'utf8');
  const next = edit(text);
  const mode = (await stat(path)).mode & 0o777;
  const temporary = join(dirname(path), `.config-${process.pid}-${Date.now()}.tmp`);
  await writeFile(temporary, next, { mode });
  await chmod(temporary, mode);
  await rename(temporary, path);
}

/** The kernel's config editor for this config file. */
export function fileConfigEditor(path: string): ConfigEditor {
  return {
    addConversation: async (entry) => { await editConfigFile(path, (text) => addConversation(text, entry)); },
    removeConversation: async (id) => { await editConfigFile(path, (text) => removeConversation(text, id)); },
    addMcpServer: async (entry) => { await editConfigFile(path, (text) => addMcpServer(text, entry)); },
  };
}
