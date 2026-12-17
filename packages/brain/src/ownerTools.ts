import type { OwnerTaskInput } from '@im-jarvis/kernel';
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

/** Jarvis self-ops / admin management tools: separated from the core toolset to reduce prompt noise and mis-invocation. */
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
  reason: Type.String({ minLength: 1, maxLength: 200, description: '简述要执行哪项 Jarvis 运维管理操作（如监听群、托管、规则、工单、主题、手册、飞书授权、查运行状态）' }),
}, { additionalProperties: false });

export const enableJarvisAdminDescription = '加载 Jarvis 自身运维管理工具（增减监听群、托管/接回会话、管理主动规则、结束/挂载工单、主题改名、维护学习手册、重新登录飞书、查 Jarvis 状态）。遇到这类运维管理请求时调用，系统会立即切换并加载对应工具。';

/**
 * Deterministic fast-path keywords indicating the owner is directly managing Jarvis itself.
 * False negatives are safe because the model can always call `enable_jarvis_admin` to unlock on demand.
 */
const adminIntentPattern = new RegExp([
  // Conversation watch / unwatch
  '监听|监控|取消监听|别看了|不再看|加进来|拉进来|\\bunwatch\\b|\\bwatch\\b',
  // Conversation handoff / resume
  '托管|先别管|盯着|接回|\\bhandoff\\b|\\bresume\\b',
  // Proactive rules
  '规则|影子|\\bshadow\\b|以后.{0,20}就|\\brule\\b',
  // Tickets & topics
  '工单|不用跟|结束.{0,12}事|停止.{0,12}事|挂到|归到|主题.{0,8}改名|改.{0,6}主题名|\\bticket\\b|\\btopic\\b',
  // Playbook
  '手册|记住|熟悉环境|\\bplaybook\\b',
  // Lark auth renewal
  '重新登录|重新授权|登录过期|授权过期|飞书登录|飞书授权|\\breauth\\b|\\brelogin\\b',
  // External MCP server management (including official preset onboarding)
  '\\bmcp\\b|(?:接入|添加|安装|连接|绑定).{0,12}(?:linear|notion|vercel|sentry|figma|atlassian|jira|confluence|posthog|supabase|context7)',
  // Jarvis self-status
  '(?:jarvis|助手).{0,12}(?:状态|健康|情况)|运行状态|暂停|待审批|\\bjarvis\\s+status\\b',
].join('|'), 'iu');

const playbookContextPattern = /手册|熟悉环境|\bplaybook\b/iu;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function mentionsExplicitId(text: string, ids: readonly string[]): boolean {
  for (const id of ids) {
    const trimmed = id.trim();
    if (trimmed.length < 2) continue;
    const pattern = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegex(trimmed)}(?:$|[^A-Za-z0-9_-])`, 'iu');
    if (pattern.test(text)) return true;
  }
  return false;
}

/**
 * Decides whether an owner turn should attach Jarvis self-ops / admin tools upfront.
 * Rule firings never receive admin tools (they are restricted to `ruleTools`).
 */
export function needsJarvisAdmin(input: OwnerTaskInput): boolean {
  if (input.rule !== undefined) return false;
  const requestText = input.requests.map((m) => m.text).join('\n');
  if (adminIntentPattern.test(requestText)) return true;

  // Explicit reference to a known ticket, topic, or rule ID (e.g. "把 tk-101 关掉").
  const knownIds = [
    ...input.tickets.map((t) => t.id),
    ...input.topics.map((t) => t.id),
    ...input.rules.map((r) => r.id),
  ];
  if (mentionsExplicitId(requestText, knownIds)) return true;

  // Follow-up round after a worker finished a "熟悉环境、整理手册" delegation needs `edit_playbook`.
  if (input.workerReports.length > 0) {
    const recentHistory = input.history.slice(-6).map((m) => m.text).join('\n');
    const reportBriefs = input.workerReports.map((r) => r.brief).join('\n');
    if (playbookContextPattern.test(`${recentHistory}\n${reportBriefs}`)) return true;
  }

  return false;
}
