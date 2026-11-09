function tomlString(value: string): string {
  if (/[\0\r\n]/u.test(value)) throw new Error('invalid Codex config value');
  return JSON.stringify(value);
}

function inlineArray(values: readonly string[]): string {
  return `[${values.map(tomlString).join(',')}]`;
}

function inlineEnv(env: Readonly<Record<string, string>>): string {
  const entries = Object.entries(env).sort(([a], [b]) => a.localeCompare(b));
  for (const [key] of entries) if (!/^[A-Z][A-Z0-9_]{0,63}$/u.test(key)) throw new Error('invalid MCP env key');
  return `{${entries.map(([key, value]) => `${key}=${tomlString(value)}`).join(',')}}`;
}

export const hubServerName = 'hub';

/** A model name: letters, digits and `._:/-`. */
export const codexModelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/u;
/** A reasoning effort as Codex names them (minimal, low, medium, high, …). */
export const codexEffortPattern = /^[a-z][a-z_-]{0,19}$/u;

/**
 * `codex app-server` arguments. The shell stays available (bounded by the
 * outer Seatbelt profile and Codex's own sandbox mode); every other optional
 * tool surface is off, and the only MCP server is the hub bridge.
 */
export function buildAppServerArgs(input: {
  bridgeCommand: string;
  bridgeArgs: readonly string[];
  bridgeEnv: Readonly<Record<string, string>>;
  enabledTools: readonly string[];
  /** Unset: Codex's own default. */
  model?: string;
  reasoningEffort?: string;
}): string[] {
  if (!input.enabledTools.every((tool) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(tool))) {
    throw new Error('invalid hub tool name');
  }
  if (input.model !== undefined && !codexModelPattern.test(input.model)) throw new Error('invalid Codex model');
  if (input.reasoningEffort !== undefined && !codexEffortPattern.test(input.reasoningEffort)) throw new Error('invalid Codex reasoning effort');
  const config = [
    'approval_policy="never"',
    ...(input.model === undefined ? [] : [`model=${tomlString(input.model)}`]),
    ...(input.reasoningEffort === undefined ? [] : [`model_reasoning_effort=${tomlString(input.reasoningEffort)}`]),
    'history.persistence="none"',
    'web_search="disabled"',
    'tools.web_search=false',
    'suppress_unstable_features_warning=true',
    'features.browser_use=false',
    'features.computer_use=false',
    'features.image_generation=false',
    'features.view_image=false',
    'features.multi_agent=false',
    'features.multi_agent_v2=false',
    'features.apps=false',
    'features.plugins=false',
    'features.remote_plugin=false',
    'features.skill_search=false',
    `mcp_servers.${hubServerName}.command=${tomlString(input.bridgeCommand)}`,
    `mcp_servers.${hubServerName}.args=${inlineArray(input.bridgeArgs)}`,
    `mcp_servers.${hubServerName}.env=${inlineEnv(input.bridgeEnv)}`,
    `mcp_servers.${hubServerName}.required=${input.enabledTools.length > 0 ? 'true' : 'false'}`,
    `mcp_servers.${hubServerName}.enabled_tools=${inlineArray([...new Set(input.enabledTools)].sort())}`,
    `mcp_servers.${hubServerName}.default_tools_approval_mode="approve"`,
  ];
  return ['app-server', '--listen', 'stdio://', '--strict-config', ...config.flatMap((value) => ['-c', value])];
}

/**
 * `codex app-server` arguments for a full-environment run: the owner's own
 * Codex config and login, asking (through the approver) whenever it needs to go
 * beyond its sandbox, plus the hub for Jarvis's tools. No `--strict-config`:
 * the owner's config may use keys this version does not know.
 */
export function buildFullEnvironmentArgs(input: {
  bridgeCommand: string;
  bridgeArgs: readonly string[];
  bridgeEnv: Readonly<Record<string, string>>;
  enabledTools: readonly string[];
  writableRoots: readonly string[];
}): string[] {
  if (!input.enabledTools.every((tool) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(tool))) {
    throw new Error('invalid hub tool name');
  }
  const config = [
    'approval_policy="on-request"',
    ...(input.writableRoots.length === 0 ? [] : [`sandbox_workspace_write.writable_roots=${inlineArray(input.writableRoots)}`]),
    `mcp_servers.${hubServerName}.command=${tomlString(input.bridgeCommand)}`,
    `mcp_servers.${hubServerName}.args=${inlineArray(input.bridgeArgs)}`,
    `mcp_servers.${hubServerName}.env=${inlineEnv(input.bridgeEnv)}`,
    `mcp_servers.${hubServerName}.required=false`,
    `mcp_servers.${hubServerName}.enabled_tools=${inlineArray([...new Set(input.enabledTools)].sort())}`,
    `mcp_servers.${hubServerName}.default_tools_approval_mode="approve"`,
  ];
  return ['app-server', '--listen', 'stdio://', ...config.flatMap((value) => ['-c', value])];
}
