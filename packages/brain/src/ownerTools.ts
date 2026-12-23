import { Type } from 'typebox';

/** Meta-tool offered on core-only owner turns so the Brain can unlock Jarvis self-ops tools on demand. */
export const ENABLE_JARVIS_ADMIN_TOOL = 'enable_jarvis_admin';

/** Core owner-mode decision tools: replying, drafting to colleagues, delegating work, workflows, and personal reminders. */
export const CORE_OWNER_TOOL_NAMES: ReadonlySet<string> = new Set([
  'respond_to_owner',
  'propose_message',
  'delegate',
  'start_workflow',
  'add_follow_up',
  'cancel_follow_up',
  'ignore',
]);

/**
 * Jarvis self-ops / admin management tools: separated from the core toolset to reduce prompt noise and mis-invocation.
 * The model decides when to load them (`enable_jarvis_admin`); no word list guesses it from the owner's message.
 * Rule firings never get them (`ruleTools`).
 */
export const JARVIS_ADMIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'watch_group',
  'unwatch_conversation',
  'handoff_conversation',
  'resume_conversation',
  'add_rule',
  'set_rule_mode',
  'delete_rule',
  'close_ticket',
  'attach_thread',
  'rename_topic',
  'edit_playbook',
  'renew_lark_login',
  'add_mcp_server',
]);

/** Hub read-only capabilities tied to Jarvis self-ops diagnostics. */
export const JARVIS_ADMIN_CAPABILITY_NAMES: ReadonlySet<string> = new Set([
  'jarvis.status',
]);

export const enableJarvisAdminParameters = Type.Object({
  reason: Type.String({ minLength: 1, maxLength: 200, description: '一句话写明要对 Jarvis 自身做什么操作' }),
}, { additionalProperties: false });

/** The only thing the model sees of the admin tools before loading them, so it names each one and how the owner asks for it. */
export const enableJarvisAdminDescription = [
  '加载管理 Jarvis 自身的工具，加载后在本轮接着办。包括：',
  'watch_group / unwatch_conversation（开始或不再读取某个会话）；',
  'handoff_conversation / resume_conversation（某个会话「先别管」、交给别人盯，以及接回）；',
  'add_rule / set_rule_mode / delete_rule（「以后……就……」这类长期规则）；',
  'close_ticket / attach_thread / rename_topic（某件事「不用跟了」、把会话挂到某件事、主题改名）；',
  'edit_playbook（「记住……」「以后 XX 去 YY 查」，增删改学习手册）；',
  'renew_lark_login（重新登录飞书）；add_mcp_server（接入外部 MCP）；jarvis_status（看 Jarvis 自己是否暂停、待审批、出错的任务）。',
  '按主人的意思判断，不看有没有某个词。',
].join('');
