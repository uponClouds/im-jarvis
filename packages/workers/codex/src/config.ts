function tomlString(value: string): string {
  if (/[\0\r\n]/u.test(value)) throw new Error('invalid Codex config value');
  return JSON.stringify(value);
}

function inlineArray(values: readonly string[]): string {
  return `[${values.map(tomlString).join(',')}]`;
}

/** A model name: letters, digits and `._:/-`. */
export const codexModelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/u;
/** A reasoning effort as Codex names them (minimal, low, medium, high, …). */
export const codexEffortPattern = /^[a-z][a-z_-]{0,19}$/u;

export interface CodexModelSettings {
  model?: string;
  reasoningEffort?: string;
}

/** A one-line TOML string value (`"…"` or `'…'`, optional trailing comment), or undefined. */
function tomlLineString(raw: string): string | undefined {
  const match = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/u.exec(raw.trim());
  if (match === null) return undefined;
  if (match[2] !== undefined) return match[2];
  try {
    return JSON.parse(`"${match[1] ?? ''}"`) as string;
  } catch {
    return undefined;
  }
}

/**
 * The model and reasoning effort the owner's own Codex client uses, read from
 * its `config.toml`: the top-level keys, overridden by the active profile's.
 * Only these two keys are read; anything else in the file never reaches the
 * sandbox. Values that are not plain names are ignored.
 */
export function codexModelSettings(text: string): CodexModelSettings {
  const top: Record<string, string> = {};
  const profiles = new Map<string, Record<string, string>>();
  let table: Record<string, string> | null = top;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const header = /^\[\s*([^\]]+?)\s*\]\s*(?:#.*)?$/u.exec(trimmed);
    if (header !== null) {
      const profile = /^profiles\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/u.exec(header[1] ?? '');
      if (profile === null) {
        table = null;
      } else {
        const name = profile[1] ?? profile[2] ?? profile[3] ?? '';
        table = profiles.get(name) ?? {};
        profiles.set(name, table);
      }
      continue;
    }
    const pair = /^([A-Za-z_]+)\s*=\s*(.+)$/u.exec(trimmed);
    if (pair === null || table === null) continue;
    const key = pair[1] ?? '';
    if (key !== 'model' && key !== 'model_reasoning_effort' && key !== 'profile') continue;
    const value = tomlLineString(pair[2] ?? '');
    if (value !== undefined) table[key] = value;
  }
  const active = top.profile === undefined ? undefined : profiles.get(top.profile);
  const model = active?.model ?? top.model;
  const effort = active?.model_reasoning_effort ?? top.model_reasoning_effort;
  return {
    ...(model !== undefined && codexModelPattern.test(model) ? { model } : {}),
    ...(effort !== undefined && codexEffortPattern.test(effort) ? { reasoningEffort: effort } : {}),
  };
}

/**
 * `codex app-server` arguments for the sandbox. The shell stays available
 * (bounded by the outer Seatbelt profile and Codex's own sandbox mode); every
 * other optional tool surface is off, and there is no MCP server: Jarvis's hub
 * is the brain's, not the workers'.
 */
export function buildAppServerArgs(input: {
  /** Unset: Codex's own default. */
  model?: string;
  reasoningEffort?: string;
}): string[] {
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
  ];
  return ['app-server', '--listen', 'stdio://', '--strict-config', ...config.flatMap((value) => ['-c', value])];
}

/**
 * `codex app-server` arguments for a full-environment run: the owner's own
 * Codex config, login, MCP servers and plugins as they are. Beyond its sandbox,
 * Codex's own automatic review decides (`approvals_reviewer = "auto_review"`,
 * as `--approve-for-me` does; owner's amendment, 2026-11-25). No
 * `--strict-config`: the owner's config may use keys this version does not know.
 */
export function buildFullEnvironmentArgs(input: { writableRoots: readonly string[] }): string[] {
  const config = [
    'approval_policy="on-request"',
    'approvals_reviewer="auto_review"',
    ...(input.writableRoots.length === 0 ? [] : [`sandbox_workspace_write.writable_roots=${inlineArray(input.writableRoots)}`]),
  ];
  return ['app-server', '--listen', 'stdio://', ...config.flatMap((value) => ['-c', value])];
}
