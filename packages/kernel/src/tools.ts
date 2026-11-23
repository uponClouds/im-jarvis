import { Type } from 'typebox';
import type { Capability, RiskLevel } from './types.ts';

/** A command-line tool the assistants run, which Jarvis may offer to update. */
export interface UpdatableTool {
  /** Worker name: `codex`, `claude`. */
  name: string;
  /** Shown to the owner. */
  title: string;
  /** The command (name or absolute path) from the configuration. */
  binary: string;
  /** Where its latest release is published (npm package name). */
  npmPackage: string;
}

export interface ToolDeps {
  /** Runs `binary args` (argument array, never a shell); its stdout, or throws. */
  run(binary: string, args: readonly string[], signal: AbortSignal, timeoutMs: number): Promise<string>;
  /** The latest published version of a package, or throws. */
  latest(npmPackage: string, signal: AbortSignal): Promise<string>;
}

const noParameters = Type.Object({}, { additionalProperties: false });
const updateParameters = Type.Object(
  {
    tool: Type.String({ description: '工具名（codex、claude）' }),
    from: Type.String({ description: '现在的版本' }),
    to: Type.String({ description: '要更新到的版本' }),
  },
  { additionalProperties: false },
);

const versionOf = (text: string): string | null => /(\d+\.\d+\.\d+)/u.exec(text)?.[1] ?? null;

/**
 * `jarvis.tools.check` (L0): each tool's installed and latest version.
 * `jarvis.tools.update` (L2, so only ever on the owner's yes): runs the tool's
 * own updater (`<binary> update`). Only the tools configured here; anything
 * else is L3. Granted to the kernel's weekly check only, never to an agent.
 */
export function toolCapabilities(tools: readonly UpdatableTool[], deps: ToolDeps): [Capability<typeof noParameters>, Capability<typeof updateParameters>] {
  const known = (name: string) => tools.find((tool) => tool.name === name);
  const installed = async (tool: UpdatableTool, signal: AbortSignal) => {
    const version = versionOf(await deps.run(tool.binary, ['--version'], signal, 30_000));
    if (version === null) throw new Error(`读不出 ${tool.title} 的版本`);
    return version;
  };
  return [
    {
      name: 'jarvis.tools.check',
      description: '助手用的命令行工具（Codex、Claude Code）现在的版本与最新版本。',
      parameters: noParameters,
      risk: () => 0,
      targets: () => tools.map((tool) => `tool:${tool.name}`),
      async execute(_args, ctx) {
        const found = await Promise.all(tools.map(async (tool) => {
          try {
            const [current, latest] = await Promise.all([installed(tool, ctx.signal), deps.latest(tool.npmPackage, ctx.signal)]);
            return [{ name: tool.name, title: tool.title, current, latest }];
          } catch {
            // Not installed, or the registry is out of reach: nothing to offer this week.
            return [];
          }
        }));
        return { tools: found.flat() };
      },
    },
    {
      name: 'jarvis.tools.update',
      description: '在本机用工具自带的更新命令更新 Codex 或 Claude Code。',
      parameters: updateParameters,
      risk: (args): RiskLevel => (known(args.tool) === undefined ? 3 : 2),
      targets: (args) => [`tool:${args.tool}`],
      describe: (args) => {
        const tool = known(args.tool);
        return tool === undefined
          ? `更新 ${args.tool}`
          : `在本机运行 ${tool.binary} update，把 ${tool.title} 从 ${args.from} 更新到最新版（现在是 ${args.to}）`;
      },
      async execute(args, ctx) {
        const tool = known(args.tool);
        if (tool === undefined) throw new Error('unknown tool');
        const before = await installed(tool, ctx.signal);
        await deps.run(tool.binary, ['update'], ctx.signal, 10 * 60_000);
        const after = await installed(tool, ctx.signal);
        if (after === before) throw new Error(`更新命令跑完了，但版本没有变化（仍是 ${before}）`);
        return { tool: tool.name, before, after };
      },
    },
  ];
}
