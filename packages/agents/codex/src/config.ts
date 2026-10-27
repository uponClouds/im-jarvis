function tomlString(value: string): string {
  if (/\0|\r|\n/u.test(value)) throw new Error('invalid Codex config value');
  return JSON.stringify(value);
}

function validToolName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(value);
}

function inlineStringArray(values: readonly string[]): string {
  return `[${values.map(tomlString).join(',')}]`;
}

function inlineEnvironment(environment: Readonly<Record<string, string>>): string {
  const entries = Object.entries(environment).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  for (const [key] of entries) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/u.test(key)) {
      throw new Error('invalid gateway environment key');
    }
  }
  return `{${entries
    .map(([key, value]) => `${key}=${tomlString(value)}`)
    .join(',')}}`;
}

export function buildCodexAppServerArgs(input: {
  gatewayCommand: string;
  gatewayArgs: readonly string[];
  gatewayEnvironment: Readonly<Record<string, string>>;
  enabledTools: readonly string[];
}): string[] {
  if (input.enabledTools.length === 0) {
    throw new Error('Codex gateway tool catalog must not be empty');
  }
  if (!input.enabledTools.every(validToolName)) {
    throw new Error('invalid Codex gateway tool name');
  }
  const enabledTools = [...new Set(input.enabledTools)].sort();
  const config = [
    'approval_policy="never"',
    'history.persistence="none"',
    'web_search="disabled"',
    'tools.web_search=false',
    'suppress_unstable_features_warning=true',
    'features.shell_tool=false',
    'features.browser_use=false',
    'features.computer_use=false',
    'features.image_generation=false',
    'features.view_image=false',
    'features.code_mode=false',
    'features.code_mode_host=false',
    'features.code_mode_only=false',
    'features.code_mode_tool_search=false',
    'features.multi_agent=false',
    'features.multi_agent_v2=false',
    'features.apps=false',
    'features.plugins=false',
    'features.remote_plugin=false',
    'features.skill_search=false',
    `mcp_servers.gateway.command=${tomlString(input.gatewayCommand)}`,
    `mcp_servers.gateway.args=${inlineStringArray(input.gatewayArgs)}`,
    `mcp_servers.gateway.env=${inlineEnvironment(input.gatewayEnvironment)}`,
    'mcp_servers.gateway.required=true',
    `mcp_servers.gateway.enabled_tools=${inlineStringArray(enabledTools)}`,
    'mcp_servers.gateway.default_tools_approval_mode="approve"',
  ];
  return [
    'app-server',
    '--listen',
    'stdio://',
    '--strict-config',
    ...config.flatMap((value) => ['-c', value]),
  ];
}

export function buildCodexEnvironment(
  source: NodeJS.ProcessEnv,
  input: {
    codexHome: string;
    gatewayPort: number;
    runtimeBin: string;
    userHome: string;
  },
): NodeJS.ProcessEnv {
  if (
    !Number.isInteger(input.gatewayPort) ||
    input.gatewayPort < 1 ||
    input.gatewayPort > 65_535
  ) {
    throw new Error('invalid gateway port');
  }
  const proxyUrl = `http://127.0.0.1:${input.gatewayPort}`;
  const environment: NodeJS.ProcessEnv = {
    ALL_PROXY: proxyUrl,
    CODEX_HOME: input.codexHome,
    HOME: input.userHome,
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    NO_PROXY: '',
    PATH: `${input.runtimeBin}:/usr/bin:/bin`,
    TEMP: input.userHome,
    TMP: input.userHome,
    TMPDIR: input.userHome,
  };
  for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE'] as const) {
    if (source[key] !== undefined) environment[key] = source[key];
  }
  return environment;
}

export function buildSeatbeltAppServerLaunch(input: {
  appServerArgs: readonly string[];
  codexBinary: string;
  profilePath: string;
}): { command: string; args: string[] } {
  return {
    command: '/usr/bin/sandbox-exec',
    args: [
      '-f',
      input.profilePath,
      input.codexBinary,
      ...input.appServerArgs,
    ],
  };
}
