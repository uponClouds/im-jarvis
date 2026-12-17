import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { createMcpTransport } from '@im-jarvis/hub';
import type { ExternalMcpServerConfig, McpToolTransport } from '@im-jarvis/hub';
import { checkPlaybookEdits, looksLikeCredential, redact } from '@im-jarvis/kernel';
import type { PlaybookEdit } from '@im-jarvis/kernel';
import { parseConfig } from './config.ts';
import { importLocalMcps, migrateLocalMcpEnv, scanLocalAgentMcps, toPublicScannedMcp } from './mcpImport.ts';
import type { ImportLocalMcpsResult, PublicScannedMcp } from './mcpImport.ts';
import { learnedPlaybookFile } from './playbook.ts';
import { readKeychain, writeKeychain } from './service.ts';

/**
 * Edits the owner makes on the local panel (R2, fourth source): the owner's
 * playbook, learned-playbook notes, every config setting except the list of
 * watched conversations (one conversation's mode is allowed), and a restart of
 * the launchd service. Nothing else: no cards, no sending, no grants. Each
 * edit names the file version the owner saw and is refused if the file changed
 * since; the result must still be a valid config, credentials are refused,
 * files are replaced atomically, and every edit is audited (what changed,
 * never the text).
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
  /** The same range the config accepts, so the panel can refuse a value before saving. */
  | { kind: 'number'; min: number; max: number }
  | { kind: 'string' }
  /** Several lines of text. */
  | { kind: 'text' }
  | { kind: 'list' }
  /** `key: value` pairs, both strings. */
  | { kind: 'map' }
  /** Any YAML, given as text (topic seeds). */
  | { kind: 'yaml' }
  /** Structured external MCP server definitions (`mcp_servers`). */
  | { kind: 'mcp_servers' };

export interface EditableSetting {
  path: string;
  /** What it is, in a few words (no ranges or explanations; those go in `hint` and `type`). */
  label: string;
  /** What it does or how to fill it, shown under the label. */
  hint?: string;
  group: string;
  /** Rarely changed (program paths, login files, sandbox edges, folders): folded away in the panel. */
  advanced?: true;
  type: SettingType;
  /** The value when the key is absent; null when there is none to show. */
  fallback: unknown;
  /** Removing the key (value null) is allowed and means the default. */
  optional: boolean;
  /** Whether Jarvis picks it up while running (`reload.ts`) or only after a restart. */
  applies: 'live' | 'restart';
  /** Why changing it deserves care; shown before saving. */
  sensitive?: string;
  /** Where it used to be written: still shown from there, and removed from there when edited. */
  legacyPath?: string;
}

const live = 'live' as const;
const restart = 'restart' as const;
const str = { kind: 'string' } as const;
const num = (min: number, max: number) => ({ kind: 'number', min, max }) as const;
const bool = { kind: 'boolean' } as const;
const list = { kind: 'list' } as const;

const sandboxWarning = '会改变 Codex 沙箱能碰到的范围（R5）';
const programWarning = '决定 Jarvis 运行哪个程序；指向别的程序，它就会以你的身份运行';

/** Settings the panel may change: all of the config except the watched-conversation list. */
export const editableSettings: readonly EditableSetting[] = [
  { path: 'owner.name', group: '你', label: '你的名字', hint: '群里有人提到它，就算在找你', type: str, fallback: null, optional: false, applies: live },
  { path: 'owner.aliases', group: '你', label: '别名', hint: '同事对你的其他称呼，提到也算找你；多个用逗号分隔', type: list, fallback: [], optional: true, applies: live },
  { path: 'owner.time_zone', group: '你', label: '时区', hint: 'IANA 名称，例如 Asia/Shanghai；空为本机时区', type: str, fallback: null, optional: true, applies: live },
  { path: 'owner.profile', group: '你', label: '你的简介', hint: '交给大脑，帮它理解你的工作和职责', type: { kind: 'text' }, fallback: '', optional: true, applies: restart },
  { path: 'owner.playbook_file', group: '你', label: '手册文件', hint: '绝对路径；空为配置旁的 playbook.md', advanced: true, type: str, fallback: null, optional: true, applies: restart, sensitive: '决定大脑读哪个文件作为可信手册' },

  { path: 'mode', group: '回复', label: '全局模式', hint: 'ask：每条回复都要你批准；auto：把握足够时以你的身份自动发送', type: { kind: 'enum', options: ['ask', 'auto'] }, fallback: 'ask', optional: true, applies: live },
  { path: 'reply.auto_confidence_threshold', group: '回复', label: '自动发送的把握下限', hint: 'auto 模式下，低于它的回复仍要你批准', type: num(0.5, 1), fallback: 0.85, optional: true, applies: live },
  { path: 'reply.owner_active_minutes', group: '回复', label: '你刚发言后暂停自动发送', hint: '单位分钟：你在会话里说过话后，这段时间内的回复都要你批准', type: num(0, 1440), fallback: 15, optional: true, applies: live },
  { path: 'reply.approval_ttl_minutes', group: '回复', label: '审批卡片有效期', hint: '单位分钟：过期没批的草稿作废', type: num(1, 1440), fallback: 60, optional: true, applies: live },
  { path: 'report_all_decisions', group: '回复', label: '每个决策都告诉你', hint: '包括不处理的消息，都在 Bot 私聊里记一笔', type: bool, fallback: false, optional: true, applies: live },
  { path: 'reply.ack_reaction', group: '回复', label: '接下请求时加表情', hint: '以你的身份给同事的消息加个表情，表示已收到', type: bool, fallback: false, optional: true, applies: live },
  { path: 'reply.ack_emoji', group: '回复', label: '加的表情', hint: '飞书的表情名（emoji_type），Slack 会自动换成对应的', type: str, fallback: 'Get', optional: true, applies: live },

  { path: 'attachments.max_mb', group: '回复', label: '附件大小上限', hint: '单位 MB：助手交付的单个文件超过它就不收；飞书最多 30 MB，超出的文件不会发到飞书', type: num(1, 1024), fallback: 50, optional: true, applies: live },
  { path: 'handoff.default_hours', group: '回复', label: '托管默认时长', hint: '单位小时：你让别的 Agent 盯某个会话、没说多久时，Jarvis 这么久不处理它', type: num(1, 168), fallback: 6, optional: true, applies: live },
  { path: 'groups.follow_up_minutes', group: '群聊', label: '补充消息的时间窗', hint: '单位分钟：有人找你后，他这段时间内的补充也交给大脑判断', type: num(1, 120), fallback: 15, optional: true, applies: live },
  { path: 'groups.debounce_seconds', group: '群聊', label: '群消息的等待时间', hint: '单位秒：群里安静这么久再处理，连发的几条一起看', type: num(0, 600), fallback: 30, optional: true, applies: live },
  { path: 'groups.direct_debounce_seconds', group: '群聊', label: '直接 @ 你时的等待时间', hint: '单位秒：明确 @ 你、叫你名字或回复你时的更短等待时间', type: num(0, 600), fallback: 5, optional: true, applies: live },
  { path: 'digest.interval_minutes', group: '群聊', label: '话题汇总间隔', hint: '单位分钟：没找你但涉及你话题的群消息，攒起来定时汇总；0 为关闭', type: num(0, 1440), fallback: 120, optional: true, applies: live },

  { path: 'owner.open_id', group: '飞书', label: '你的飞书 open_id', hint: 'ou_ 开头；Jarvis 认这个 ID 为主人', type: str, fallback: null, optional: false, applies: restart, sensitive: '决定谁是主人：填错会把 Jarvis 的控制权交给别人，你自己也会被锁在外面' },
  { path: 'reply.mark', group: '飞书', label: '飞书代发标识', hint: '飞书回复卡片右下角的小字', type: str, fallback: 'Agent Reply', optional: true, applies: live },
  { path: 'lark.poll_interval_seconds', group: '飞书', label: '轮询间隔', hint: '单位秒', type: num(5, 600), fallback: 30, optional: true, applies: restart },
  { path: 'lark.reactions', group: '飞书', label: '用 👍 回答选项问题', hint: '对带选项的问题卡片，点 👍 表示选第一个', type: bool, fallback: false, optional: true, applies: restart },
  { path: 'lark.profile', group: '飞书', label: 'lark-cli 的 profile', hint: '空为默认 profile', advanced: true, type: str, fallback: null, optional: true, applies: restart, sensitive: '决定 Jarvis 用哪套飞书登录身份' },
  { path: 'lark.cli_path', group: '飞书', label: 'lark-cli 程序', advanced: true, type: str, fallback: 'lark-cli', optional: true, applies: restart, sensitive: programWarning },

  { path: 'slack.enabled', group: 'Slack', label: '开启 Slack', hint: '令牌 SLACK_USER_TOKEN、SLACK_APP_TOKEN 从钥匙串读取', type: bool, fallback: false, optional: true, applies: restart, sensitive: '开启后 Jarvis 会读取你所在的、已列入监听的 Slack 会话' },
  { path: 'owner.slack_user_id', group: 'Slack', label: '你的 Slack 成员 ID', hint: 'U 开头：Slack 个人资料 → 复制成员 ID', type: str, fallback: null, optional: true, applies: restart, sensitive: '决定谁是主人：Slack 里这个 ID 发的消息会被当作你本人' },
  { path: 'slack.reply_mark', group: 'Slack', label: 'Slack 代发标识', hint: '附在每条 Slack 回复末尾，不能为空', type: str, fallback: "_— Gentle's Agent 代发_", optional: true, applies: restart },

  { path: 'brain.model', group: '大脑', label: '模型', hint: 'provider/model，例如 deepseek/deepseek-flash', type: str, fallback: 'deepseek/deepseek-flash', optional: true, applies: restart },
  { path: 'brain.router', group: '大脑', label: '启用路由器', hint: '判断每批新消息属于哪件事、是不是找你；关闭后按会话归入', type: bool, fallback: true, optional: true, applies: restart },
  { path: 'brain.router_model', group: '大脑', label: '路由模型', hint: '空则用上面的大脑模型', type: str, fallback: null, optional: true, applies: restart },
  { path: 'brain.max_turns', group: '大脑', label: '每轮最多步数', hint: '大脑每轮最多调用工具的次数；最后一步只能答复', type: num(1, 20), fallback: 6, optional: true, applies: restart },
  { path: 'brain.timeout_seconds', group: '大脑', label: '每轮超时', hint: '单位秒', type: num(10, 900), fallback: 120, optional: true, applies: restart },

  { path: 'workers.default', group: '委派', label: '默认助手', hint: '你没指定、也没有相关会话时，新开的委派交给它', type: { kind: 'enum', options: ['codex', 'claude', 'antigravity'] }, fallback: 'codex', optional: true, applies: restart },
  { path: 'workers.max_delegations', group: '委派', label: '每个任务最多委派次数', hint: '同一件事最多连续委派助手的次数（默认 2）', type: num(1, 10), fallback: 2, optional: true, applies: live },
  { path: 'workers.local_repos', group: '委派', label: '本地仓库', hint: '每行 owner/repo = 绝对路径；各助手优先用它，不再克隆', type: { kind: 'map' }, fallback: {}, optional: true, applies: restart, sensitive: '助手会读写你本机的这些仓库（修复时在它的 worktree 里）', legacyPath: 'workers.codex.owner_trusted.local_repos' },
  { path: 'workers.update_check', group: '委派', label: '每周检查新版本', hint: '检查 Codex 与 Claude Code，有更新时发卡片，你点「更新」才更新', type: bool, fallback: true, optional: true, applies: restart },

  { path: 'workers.codex.enabled', group: 'Codex', label: '启用 Codex', hint: '排查、修复、执行；默认在隔离沙箱里运行', type: bool, fallback: false, optional: true, applies: restart, sensitive: '允许 Jarvis 委派 Codex 读代码、改代码和执行' },
  { path: 'workers.codex.full_environment', group: 'Codex', label: '允许完整环境', hint: 'Codex 可在你本机环境里运行，而不只是沙箱', type: bool, fallback: false, optional: true, applies: restart, sensitive: '这是 R5 的例外：打开后，你的委派和获准的同事委派会在你的完整环境里运行' },
  { path: 'workers.codex.auto_approve', group: 'Codex', label: '大脑判断能否用你的电脑', hint: '同事的委派要进完整环境时由大脑判断，不再逐次问你；运行中越界的命令由 Codex 自己的自动审查决定', type: bool, fallback: false, optional: true, applies: restart, sensitive: '修改 R4：同事的委派是否进你的完整环境改由大脑判断，不再逐次问你；这类任务的回复一律要你审批。被诱导时，大脑可能把有风险的委派判为无害' },
  { path: 'workers.codex.model', group: 'Codex', label: '模型', hint: '空则跟随你本机 Codex 客户端', type: str, fallback: null, optional: true, applies: restart },
  { path: 'workers.codex.reasoning_effort', group: 'Codex', label: '思考强度', hint: '空则跟随你本机 Codex 客户端', type: { kind: 'enum', options: ['minimal', 'low', 'medium', 'high', 'xhigh'] }, fallback: null, optional: true, applies: restart },
  { path: 'workers.codex.timeout_minutes', group: 'Codex', label: '每次运行超时', hint: '单位分钟；修复、执行加倍', type: num(1, 120), fallback: 15, optional: true, applies: restart },
  { path: 'workers.codex.daily_limit', group: 'Codex', label: '每天最多委派次数', hint: '空为不限', type: num(1, 1000), fallback: null, optional: true, applies: restart },
  { path: 'workers.codex.egress_hosts', group: 'Codex', label: '沙箱可访问的域名', hint: '空为默认', advanced: true, type: list, fallback: null, optional: true, applies: restart, sensitive: sandboxWarning },
  { path: 'workers.codex.package_registries', group: 'Codex', label: '沙箱可访问的包仓库', advanced: true, type: list, fallback: ['registry.npmjs.org'], optional: true, applies: restart, sensitive: sandboxWarning },
  { path: 'workers.codex.allow_fake_ip', group: 'Codex', label: '沙箱允许 Fake IP 代理', hint: '系统代理用 Fake IP（198.18.0.0/15）时打开', advanced: true, type: bool, fallback: false, optional: true, applies: restart, sensitive: sandboxWarning },
  { path: 'workers.codex.owner_trusted.tool_paths', group: 'Codex', label: '你的任务额外工具目录', hint: '你下达的任务里，沙箱额外可用的工具目录', advanced: true, type: list, fallback: [], optional: true, applies: restart, sensitive: sandboxWarning },
  { path: 'workers.codex.owner_trusted.egress_hosts', group: 'Codex', label: '你的任务额外域名', hint: '你下达的任务里，沙箱额外可访问的域名', advanced: true, type: list, fallback: [], optional: true, applies: restart, sensitive: sandboxWarning },
  { path: 'workers.codex.binary', group: 'Codex', label: 'codex 程序', advanced: true, type: str, fallback: 'codex', optional: true, applies: restart, sensitive: programWarning },
  { path: 'workers.codex.auth_file', group: 'Codex', label: 'Codex 登录文件', hint: '绝对路径', advanced: true, type: str, fallback: null, optional: true, applies: restart, sensitive: '决定交给 Codex 哪个登录凭据' },

  { path: 'workers.claude.enabled', group: 'Claude', label: '启用 Claude', hint: '在你本机用 Claude Code 干活：接着你的会话，或你指定时新开', type: bool, fallback: false, optional: true, applies: restart, sensitive: '修改 R5：Claude 没有沙箱，在你本机、用你的登录运行；同事的事默认要你批准，命令和越界操作走同一个审批闸口，回复一律要你审批；用量计入你的订阅' },
  { path: 'workers.claude.auto_approve', group: 'Claude', label: '大脑判断能否用你的电脑', hint: '同事的委派由大脑判断能否用你的电脑；运行中越界的操作由 Claude Code 自己的自动审查决定', type: bool, fallback: false, optional: true, applies: restart, sensitive: '修改 R4：同事交给 Claude 的委派是否进你的电脑改由大脑判断，不再逐次问你；这类任务的回复一律要你审批' },
  { path: 'workers.claude.model', group: 'Claude', label: '模型', hint: '空则跟随你 Claude Code 的设置', type: str, fallback: null, optional: true, applies: restart },
  { path: 'workers.claude.reasoning_effort', group: 'Claude', label: '思考强度', hint: '空则用默认', type: { kind: 'enum', options: ['low', 'medium', 'high', 'xhigh', 'max'] }, fallback: null, optional: true, applies: restart },
  { path: 'workers.claude.timeout_minutes', group: 'Claude', label: '每次运行超时', hint: '单位分钟；修复、执行加倍', type: num(1, 120), fallback: 20, optional: true, applies: restart },
  { path: 'workers.claude.daily_limit', group: 'Claude', label: '每天最多委派次数', type: num(1, 500), fallback: 30, optional: true, applies: restart },
  { path: 'workers.claude.binary', group: 'Claude', label: 'claude 程序', advanced: true, type: str, fallback: 'claude', optional: true, applies: restart, sensitive: programWarning },

  { path: 'workers.antigravity.enabled', group: 'Antigravity', label: '启用 Antigravity', hint: '在你本机用 agy 干活：在你相关会话的目录里带上下文新开，或你指定时新开；不写进你的会话', type: bool, fallback: false, optional: true, applies: restart, sensitive: '修改 R5：Antigravity 没有沙箱，在你本机、用你的登录运行；同事的事默认要你批准，回复一律要你审批；用量计入你的额度' },
  { path: 'workers.antigravity.auto_approve', group: 'Antigravity', label: '大脑判断能否用你的电脑', hint: '同事的委派由大脑判断能否用你的电脑；运行中的操作由 Antigravity 自己的审批决定', type: bool, fallback: false, optional: true, applies: restart, sensitive: '修改 R4：同事交给 Antigravity 的委派是否进你的电脑改由大脑判断，不再逐次问你；这类任务的回复一律要你审批' },
  { path: 'workers.antigravity.model', group: 'Antigravity', label: '模型', hint: '空则用 agy 自己的设置', type: str, fallback: null, optional: true, applies: restart },
  { path: 'workers.antigravity.reasoning_effort', group: 'Antigravity', label: '思考强度', hint: '空则用 agy 自己的设置', type: { kind: 'enum', options: ['low', 'medium', 'high', 'xhigh', 'max'] }, fallback: null, optional: true, applies: restart },
  { path: 'workers.antigravity.timeout_minutes', group: 'Antigravity', label: '每次运行超时', hint: '单位分钟；修复、执行加倍', type: num(1, 120), fallback: 20, optional: true, applies: restart },
  { path: 'workers.antigravity.daily_limit', group: 'Antigravity', label: '每天最多委派次数', type: num(1, 500), fallback: 30, optional: true, applies: restart },
  { path: 'workers.antigravity.binary', group: 'Antigravity', label: 'agy 程序', advanced: true, type: str, fallback: 'agy', optional: true, applies: restart, sensitive: programWarning },

  { path: 'work_context.enabled', group: '工作上下文', label: '让大脑查你的工作记录', hint: '你在 Codex、Claude Code 和 Antigravity 里的会话；接着你的会话干活也要它', type: bool, fallback: false, optional: true, applies: restart, sensitive: '大脑会读你 Codex、Claude Code 与 Antigravity 会话里你说的话和助手的答复（不含工具输出，像凭据的行会隐藏）；用到它的回复一律要你审批' },
  { path: 'work_context.days', group: '工作上下文', label: '只看最近几天', type: num(1, 30), fallback: 14, optional: true, applies: restart },
  { path: 'work_context.projects_dir', group: '工作上下文', label: 'Claude Code 记录目录', hint: '绝对路径；空为 ~/.claude/projects', advanced: true, type: str, fallback: null, optional: true, applies: restart },
  { path: 'work_context.codex_sessions_dir', group: '工作上下文', label: 'Codex 记录目录', hint: '绝对路径；空为 ~/.codex/sessions', advanced: true, type: str, fallback: null, optional: true, applies: restart },

  { path: 'github.repos', group: 'GitHub', label: '可读的仓库', hint: 'owner/repo，owner/* 表示整个组织；多个用逗号分隔', type: list, fallback: [], optional: true, applies: restart, sensitive: '决定 Jarvis 能读哪些仓库' },
  { path: 'github.auto_draft_repos', group: 'GitHub', label: '可自动开 Draft PR 的仓库', type: list, fallback: [], optional: true, applies: restart, sensitive: '决定 Jarvis 能在哪些仓库开 Draft PR' },
  { path: 'github.allow_merge_repos', group: 'GitHub', label: '允许审批后合并的仓库', hint: '默认空；仅列出的仓库允许在主人点卡批准后按 head_sha 合并 PR', type: list, fallback: [], optional: true, applies: restart, sensitive: '决定 Jarvis 经你批准后能合并哪些仓库的 PR' },
  { path: 'github.watch_minutes', group: 'GitHub', label: 'GitHub 通知轮询间隔', hint: '单位分钟：把 GitHub 通知当消息来源；0 为关闭', type: num(0, 1440), fallback: 0, optional: true, applies: restart },
  { path: 'github.gh_path', group: 'GitHub', label: 'gh 程序', advanced: true, type: str, fallback: 'gh', optional: true, applies: restart, sensitive: programWarning },

  { path: 'mcp_servers', group: '外部 MCP', label: '外部 MCP 服务器', hint: '按工具名白名单接入外部 MCP（stdio / HTTP），保存后热加载生效；未勾选的工具绝不暴露，密钥只填环境变量名并配合 service.keychain_env', type: { kind: 'mcp_servers' }, fallback: [], optional: true, applies: live, sensitive: '决定大脑可经 Hub 调用哪些外部 MCP 服务器与工具（stdio 会以你的身份运行对应命令，请确认命令可信）' },

  { path: 'probes.http_urls', group: '条件等待', label: '可检查的地址', hint: '完整地址，或以 / 结尾的前缀', type: list, fallback: [], optional: true, applies: restart, sensitive: '决定条件等待能访问哪些地址' },
  { path: 'probes.interval_minutes', group: '条件等待', label: '检查间隔', hint: '单位分钟', type: num(1, 60), fallback: 2, optional: true, applies: restart },

  { path: 'topics', group: '话题', label: '话题种子', hint: 'YAML：每项 name、conversations、repos、keywords', type: { kind: 'yaml' }, fallback: [], optional: true, applies: restart },

  { path: 'retention_days', group: '运行与日志', label: '消息与草稿保留天数', type: num(1, 90), fallback: 7, optional: true, applies: live },
  { path: 'log.retention_days', group: '运行与日志', label: '日志保留天数', type: num(1, 90), fallback: 7, optional: true, applies: restart },
  { path: 'log.dir', group: '运行与日志', label: '日志目录', hint: '绝对路径；空为状态目录下的 logs', advanced: true, type: str, fallback: null, optional: true, applies: restart, sensitive: '决定日志写到哪里' },
  { path: 'service.keychain_env', group: '运行与日志', label: '从钥匙串读取的变量', hint: 'Jarvis 启动与热重载时从钥匙串补齐的环境变量名', advanced: true, type: list, fallback: ['DEEPSEEK_API_KEY'], optional: true, applies: live, sensitive: '决定 Jarvis 从钥匙串取出哪些密钥' },
];

const conversationMode = /^conversations\.((?:oc_[A-Za-z0-9_-]{1,64}|[CGD][A-Z0-9]{2,20}))\.mode$/u;
const playbookMaxChars = 8_000;

/** A file's version as the panel sees it: a hash of its content, or `missing`. */
export function versionOf(text: string | null): string {
  return text === null ? 'missing' : createHash('sha256').update(text).digest('hex');
}

const bad = (message: string) => new PanelEditError(400, message);
const credential = (path: string) => bad(`${path} 像是凭据，没有写入`);

function hasCredentialValue(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === 'string') return value.split('\n').some((line) => looksLikeCredential(line));
  if (Array.isArray(value)) return value.some((item) => hasCredentialValue(item, depth + 1));
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value as Record<string, unknown>).some(([k, v]) => looksLikeCredential(k) || hasCredentialValue(v, depth + 1));
  }
  return false;
}

const probeEnvNameRule = /^[A-Z_][A-Z0-9_]{0,63}$/u;
const probeHeaderNameRule = /^[A-Za-z0-9-]{1,64}$/u;

function normalizeMcpServerEntry(raw: unknown, index: number): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw bad(`mcp_servers[${index}] 必须是对象`);
  if (hasCredentialValue(raw)) throw credential(`mcp_servers[${index}]`);
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  const transport = item.transport === 'http' ? 'http' : item.transport === 'stdio' ? 'stdio' : (item.url !== undefined ? 'http' : 'stdio');
  const out: Record<string, unknown> = { id, transport };
  if (transport === 'stdio') {
    out.command = typeof item.command === 'string' ? item.command.trim() : '';
    const args = Array.isArray(item.args) ? item.args.filter((a): a is string => typeof a === 'string' && a.trim() !== '').map((a) => a.trim()) : [];
    if (args.length > 0) out.args = args;
    const envKeys = Array.isArray(item.env_keys) ? item.env_keys.filter((k): k is string => typeof k === 'string' && k.trim() !== '').map((k) => k.trim()) : [];
    if (envKeys.length > 0) out.env_keys = envKeys;
  } else {
    out.url = typeof item.url === 'string' ? item.url.trim() : '';
    if (typeof item.headers_env === 'object' && item.headers_env !== null && !Array.isArray(item.headers_env)) {
      const headersEnv = Object.fromEntries(
        Object.entries(item.headers_env as Record<string, unknown>)
          .filter(([k, v]) => k.trim() !== '' && typeof v === 'string' && v.trim() !== '')
          .map(([k, v]) => [k.trim(), (v as string).trim()]),
      );
      if (Object.keys(headersEnv).length > 0) out.headers_env = headersEnv;
    }
  }
  if (typeof item.timeout_seconds === 'number' && Number.isFinite(item.timeout_seconds)) {
    out.timeout_seconds = item.timeout_seconds;
  }
  const toolsOut: Record<string, Record<string, unknown>> = {};
  if (typeof item.tools === 'object' && item.tools !== null && !Array.isArray(item.tools)) {
    for (const [name, policyRaw] of Object.entries(item.tools as Record<string, unknown>)) {
      const cleanName = name.trim();
      if (cleanName === '' || typeof policyRaw !== 'object' || policyRaw === null || Array.isArray(policyRaw)) continue;
      const p = policyRaw as Record<string, unknown>;
      const entry: Record<string, unknown> = { risk: p.risk };
      if (p.scope !== undefined && p.scope !== 'owner') entry.scope = p.scope;
      if (p.taints !== undefined) entry.taints = p.taints;
      if (typeof p.description === 'string' && p.description.trim() !== '') entry.description = p.description.trim();
      toolsOut[cleanName] = entry;
    }
  }
  out.tools = toolsOut;
  return out;
}

function checkValue(setting: EditableSetting, value: unknown): unknown {
  if (value === null) {
    if (!setting.optional) throw bad(`${setting.path} 不能清空`);
    return null;
  }
  const type = setting.type;
  if (type.kind === 'enum' && (typeof value !== 'string' || !type.options.includes(value))) throw bad(`${setting.path} 只能是 ${type.options.join(' / ')}`);
  if (type.kind === 'boolean' && typeof value !== 'boolean') throw bad(`${setting.path} 必须是开或关`);
  if (type.kind === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) throw bad(`${setting.path} 必须是数字`);
  if (type.kind === 'number' && typeof value === 'number' && (value < type.min || value > type.max)) throw bad(`${setting.label}要在 ${type.min}–${type.max} 之间`);
  if (type.kind === 'string') {
    if (typeof value !== 'string' || value.trim() === '' || /[\r\n]/u.test(value) || [...value].length > 300) throw bad(`${setting.path} 必须是一行非空文字（最多 300 字）`);
    if (looksLikeCredential(value)) throw credential(setting.path);
    return value.trim();
  }
  if (type.kind === 'text') {
    if (typeof value !== 'string' || [...value].length > 4_000) throw bad(`${setting.path} 最多 4000 字`);
    if (value.split('\n').some((line) => looksLikeCredential(line))) throw credential(setting.path);
    return value.trim();
  }
  if (type.kind === 'list') {
    if (!Array.isArray(value) || value.length > 100 || !value.every((item) => typeof item === 'string' && item.trim() !== '' && [...item].length <= 300)) throw bad(`${setting.path} 必须是文字列表`);
    if (value.some((item) => looksLikeCredential(item as string))) throw credential(setting.path);
    return (value as string[]).map((item) => item.trim());
  }
  if (type.kind === 'map') {
    if (typeof value !== 'object' || Array.isArray(value)) throw bad(`${setting.path} 必须是「键 = 值」的列表`);
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 100 || !entries.every(([key, item]) => key.trim() !== '' && typeof item === 'string' && item.trim() !== '')) throw bad(`${setting.path} 必须是「键 = 值」的列表`);
    if (entries.some(([key, item]) => looksLikeCredential(key) || looksLikeCredential(item as string))) throw credential(setting.path);
    return Object.fromEntries(entries.map(([key, item]) => [key.trim(), (item as string).trim()]));
  }
  if (type.kind === 'yaml') {
    if (typeof value !== 'string' || [...value].length > 20_000) throw bad(`${setting.path} 必须是 YAML 文字`);
    if (value.split('\n').some((line) => looksLikeCredential(line))) throw credential(setting.path);
    const doc = parseDocument(value);
    if (doc.errors.length > 0) throw bad(`${setting.path} 不是合法的 YAML：${doc.errors[0]?.message ?? ''}`);
    const parsed = doc.toJS() as unknown;
    if (parsed === null || parsed === undefined) return null;
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  if (type.kind === 'mcp_servers') {
    if (!Array.isArray(value) || value.length > 30) throw bad(`${setting.path} 必须是外部 MCP 服务器列表（最多 30 个）`);
    if (value.length === 0) return null;
    return value.map((entry, index) => normalizeMcpServerEntry(entry, index));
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
    if (setting === undefined) throw bad(`面板不能修改 ${edit.path}`);
    const value = checkValue(setting, edit.value);
    const keys = setting.path.split('.');
    // A moved setting leaves its old place when edited, so one value is in force.
    if (setting.legacyPath !== undefined && doc.hasIn(setting.legacyPath.split('.'))) doc.deleteIn(setting.legacyPath.split('.'));
    if (value === null) {
      doc.deleteIn(keys);
    } else if ((typeof value !== 'object' || value === null) && isScalar(doc.getIn(keys, true))) {
      // In place, so a comment on the same line stays.
      (doc.getIn(keys, true) as { value: unknown }).value = value;
    } else {
      const node = doc.createNode(value);
      // Short lists of words read best on one line; maps and topic objects as blocks.
      if (Array.isArray(value) && value.every((item) => typeof item === 'string')) (node as { flow?: boolean }).flow = true;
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
  restart(body: unknown): Promise<void>;
  config(body: unknown): Promise<void>;
  playbook(body: unknown): Promise<void>;
  learned(body: unknown): Promise<void>;
  probeMcp(body: unknown): Promise<{ tools: { name: string; description: string }[] }>;
  scanLocalMcps(body: unknown): Promise<{ items: PublicScannedMcp[] }>;
  importLocalMcps(body: unknown): Promise<ImportLocalMcpsResult>;
  migrateLocalMcpEnv(body: unknown): Promise<{ migratedKeys: string[]; warnings: string[] }>;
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

export function createPanelEditor(options: {
  configFile: string;
  audit: (type: string, data: Record<string, unknown>) => void;
  /** Restarts the running Jarvis; throws with a message for the owner when it cannot. */
  restart: () => Promise<void>;
  /** Injectable MCP transport factory for testing `/api/mcp-probe` and local import without spawning processes. */
  probeTransport?: (cfg: ExternalMcpServerConfig, sourceEnv?: NodeJS.ProcessEnv) => McpToolTransport;
  /** Injectable home directory for scanning local Claude/Codex configs in tests. */
  localMcpHome?: string;
  /** Injectable Keychain reader/writer for tests. */
  readKeychain?: (name: string) => Promise<string | null>;
  writeKeychain?: (name: string, value: string) => Promise<void>;
}): PanelEditor {
  return {
    restart: async () => {
      try {
        await options.restart();
      } catch (error) {
        throw bad(error instanceof Error ? error.message : String(error));
      }
      options.audit('panel.restarted', {});
    },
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
    probeMcp: async (body) => {
      if (typeof body !== 'object' || body === null || Array.isArray(body)) throw bad('请求格式不对');
      if (hasCredentialValue(body)) throw credential('mcp_probe');
      const item = body as Record<string, unknown>;
      const transportType = item.transport === 'http' ? 'http' : item.transport === 'stdio' ? 'stdio' : null;
      if (transportType === null) throw bad('transport 只能是 stdio 或 http');
      const timeoutSec = typeof item.timeout_seconds === 'number' && Number.isFinite(item.timeout_seconds)
        ? Math.min(30, Math.max(1, item.timeout_seconds))
        : 15;

      let transportCfg: ExternalMcpServerConfig['transport'];
      if (transportType === 'stdio') {
        const command = typeof item.command === 'string' ? item.command.trim() : '';
        if (command === '' || /[\r\n]/u.test(command)) throw bad('请填写 stdio 命令（command）');
        const args = Array.isArray(item.args)
          ? item.args.filter((a): a is string => typeof a === 'string' && a.trim() !== '').map((a) => a.trim())
          : [];
        const envKeys = Array.isArray(item.env_keys)
          ? item.env_keys.filter((k): k is string => typeof k === 'string' && k.trim() !== '').map((k) => k.trim())
          : [];
        if (envKeys.some((k) => !probeEnvNameRule.test(k))) throw bad('env_keys 只能填写合法环境变量名（大写字母/数字/下划线）');
        transportCfg = { transport: 'stdio', command, args, envKeys };
      } else {
        const url = typeof item.url === 'string' ? item.url.trim() : '';
        try {
          const parsed = new URL(url);
          if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') {
            throw new Error('invalid');
          }
        } catch {
          throw bad('url 必须是有效的 http(s) 地址且不含账号密码');
        }
        const headersEnv: Record<string, string> = {};
        if (typeof item.headers_env === 'object' && item.headers_env !== null && !Array.isArray(item.headers_env)) {
          for (const [header, envVar] of Object.entries(item.headers_env as Record<string, unknown>)) {
            const hName = header.trim();
            const eName = typeof envVar === 'string' ? envVar.trim() : '';
            if (hName === '' && eName === '') continue;
            if (!probeHeaderNameRule.test(hName) || !probeEnvNameRule.test(eName)) {
              throw bad(`headers_env 中的「${hName}」必须是合法 Header 与环境变量名`);
            }
            headersEnv[hName] = eName;
          }
        }
        transportCfg = { transport: 'http', url, headersEnv };
      }

      const cfg: ExternalMcpServerConfig = { id: 'probe', transport: transportCfg, tools: {}, timeoutMs: timeoutSec * 1_000 };
      const loadKeychain = options.readKeychain ?? readKeychain;
      const probeEnv: NodeJS.ProcessEnv = { ...process.env };
      const neededVars = transportCfg.transport === 'stdio' ? transportCfg.envKeys : Object.values(transportCfg.headersEnv);
      for (const envName of neededVars) {
        if (probeEnv[envName] === undefined || probeEnv[envName] === '') {
          const val = await loadKeychain(envName);
          if (val !== null) probeEnv[envName] = val;
        }
      }
      const transport = (options.probeTransport ?? createMcpTransport)(cfg, probeEnv);
      try {
        const discovered = await transport.listTools(AbortSignal.timeout(timeoutSec * 1_000));
        const clip = (s: string) => {
          const clean = String(redact(s)).replace(/\s+/gu, ' ').trim();
          const chars = [...clean];
          return chars.length > 120 ? `${chars.slice(0, 120).join('')}…` : clean;
        };
        const tools = discovered.slice(0, 100).map((tool) => ({
          name: clip(tool.name),
          description: tool.description ? clip(tool.description) : '',
        }));
        options.audit('panel.mcp_probed', { transport: transportType, toolCount: tools.length });
        return { tools };
      } catch (error) {
        const safeErr = [...String(redact(error instanceof Error ? error.message : String(error)))].slice(0, 200).join('');
        throw bad(`连接 MCP 失败：${safeErr}`);
      } finally {
        await transport.close().catch(() => undefined);
      }
    },
    scanLocalMcps: async () => {
      const current = await readOrNull(options.configFile);
      let configuredIds = new Set<string>();
      if (current !== null) {
        try {
          configuredIds = new Set(parseConfig(current).mcpServers.map((s) => s.id));
        } catch { /* ignore invalid config when only scanning */ }
      }
      const scanned = scanLocalAgentMcps(options.localMcpHome === undefined ? {} : { home: options.localMcpHome });
      const items = scanned.map((item) => toPublicScannedMcp(item, configuredIds));
      options.audit('panel.mcp_import_scanned', { count: items.length });
      return { items };
    },
    importLocalMcps: async (body) => {
      const request = record(body);
      const rawKeys = request.sourceKeys;
      if (!Array.isArray(rawKeys) || rawKeys.length === 0 || rawKeys.length > 50 || rawKeys.some((k) => typeof k !== 'string' || k.trim() === '')) {
        throw bad('请至少勾选 1 个要导入的本地 MCP');
      }
      const current = await readOrNull(options.configFile);
      checkVersion(current, request.version);
      if (current === null) throw bad('找不到配置文件');
      const scanned = scanLocalAgentMcps(options.localMcpHome === undefined ? {} : { home: options.localMcpHome });
      const result = await importLocalMcps({
        configFile: options.configFile,
        items: scanned,
        sourceKeys: rawKeys as string[],
        readKeychain: options.readKeychain ?? readKeychain,
        writeKeychain: options.writeKeychain ?? writeKeychain,
        ...(options.probeTransport === undefined ? {} : { probeTransport: options.probeTransport }),
      });
      options.audit('panel.mcp_imported', {
        imported: result.imported.map((i) => i.id),
        manualPick: result.manualPick.map((m) => m.id),
        needsOAuth: result.needsOAuth.map((o) => o.id),
        failed: result.failed.length,
      });
      return result;
    },
    migrateLocalMcpEnv: async (body) => {
      const request = record(body);
      const sourceKey = typeof request.sourceKey === 'string' ? request.sourceKey.trim() : '';
      const id = typeof request.id === 'string' ? request.id.trim() : '';
      if (sourceKey === '' || id === '') throw bad('缺少 sourceKey 或 id');
      const current = await readOrNull(options.configFile);
      checkVersion(current, request.version);
      if (current === null) throw bad('找不到配置文件');
      const scanned = scanLocalAgentMcps(options.localMcpHome === undefined ? {} : { home: options.localMcpHome });
      const item = scanned.find((candidate) => candidate.sourceKey === sourceKey);
      if (item === undefined) throw bad('未在本地配置中找到该 MCP');
      const result = await migrateLocalMcpEnv({
        configFile: options.configFile,
        item,
        id,
        readKeychain: options.readKeychain ?? readKeychain,
        writeKeychain: options.writeKeychain ?? writeKeychain,
      });
      options.audit('panel.mcp_env_migrated', { id, keys: result.migratedKeys });
      return result;
    },
  };
}
