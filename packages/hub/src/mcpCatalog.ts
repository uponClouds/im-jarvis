/**
 * Curated official remote MCP server directory.
 *
 * Keeps URL resolution deterministic and owner-trusted (preventing LLM URL hallucination
 * or phishing redirects when the owner asks Brain "帮我接入 Linear / Notion MCP").
 */

export interface McpPreset {
  id: string;
  label: string;
  url: string;
  aliases: readonly string[];
  summary: string;
}

export const mcpPresets: readonly McpPreset[] = [
  { id: 'linear', label: 'Linear', url: 'https://mcp.linear.app/mcp', aliases: ['linear'], summary: 'Linear Issue / 项目管理' },
  { id: 'notion', label: 'Notion', url: 'https://mcp.notion.com/mcp', aliases: ['notion'], summary: 'Notion 文档与数据库' },
  { id: 'vercel', label: 'Vercel', url: 'https://mcp.vercel.com', aliases: ['vercel'], summary: 'Vercel 项目与部署' },
  { id: 'sentry', label: 'Sentry', url: 'https://mcp.sentry.dev/mcp', aliases: ['sentry'], summary: 'Sentry 错误监控' },
  { id: 'figma', label: 'Figma', url: 'https://mcp.figma.com/mcp', aliases: ['figma'], summary: 'Figma 设计稿' },
  { id: 'atlassian', label: 'Atlassian (Jira / Confluence)', url: 'https://mcp.atlassian.com/v1/mcp', aliases: ['atlassian', 'jira', 'confluence'], summary: 'Jira 与 Confluence' },
  { id: 'posthog', label: 'PostHog', url: 'https://mcp.posthog.com/mcp', aliases: ['posthog'], summary: 'PostHog 数据分析' },
  { id: 'supabase', label: 'Supabase', url: 'https://mcp.supabase.com/mcp', aliases: ['supabase'], summary: 'Supabase 数据库与项目' },
  { id: 'slack', label: 'Slack', url: 'https://mcp.slack.com/mcp', aliases: ['slack'], summary: 'Slack 全文搜索 / Canvas / Lists' },
  { id: 'context7', label: 'Context7', url: 'https://mcp.context7.com/mcp', aliases: ['context7'], summary: 'Context7 开源库文档' },
];

export function resolveMcpPreset(query: string): McpPreset | null {
  const normalized = query.trim().toLowerCase().replace(/\s+mcp$/u, '').trim();
  if (normalized === '') return null;
  for (const preset of mcpPresets) {
    if (preset.id === normalized || preset.aliases.includes(normalized)) return preset;
  }
  return null;
}

/** Deterministic Keychain env var name for an OAuth-backed external MCP server. */
export function oauthKeychainVar(serverId: string): string {
  const suffix = serverId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .slice(0, 50) || 'SERVER';
  return `MCP_OAUTH_${suffix}`.slice(0, 64);
}
