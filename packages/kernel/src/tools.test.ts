import { describe, expect, it } from 'vitest';
import { toolCapabilities } from './tools.ts';
import type { UpdatableTool } from './tools.ts';
import type { CapabilityContext } from './types.ts';

const ctx: CapabilityContext = { taskId: 't1', conversationId: 'c1', caller: 'kernel', signal: new AbortController().signal };
const tools: UpdatableTool[] = [
  { name: 'codex', title: 'Codex CLI', binary: 'codex', npmPackage: '@openai/codex' },
  { name: 'claude', title: 'Claude Code', binary: '/opt/claude', npmPackage: '@anthropic-ai/claude-code' },
];

function fakes(installed: Record<string, string>, latest: Record<string, string>) {
  const calls: { binary: string; args: string[] }[] = [];
  return {
    calls,
    deps: {
      run: async (binary: string, args: readonly string[]) => {
        calls.push({ binary, args: [...args] });
        if (args[0] === 'update') {
          installed[binary] = '9.9.9';
          return 'updated';
        }
        const version = installed[binary];
        if (version === undefined) throw new Error('not installed');
        return `${binary === 'codex' ? 'codex-cli' : ''} ${version} (tool)\n`;
      },
      latest: async (pkg: string) => {
        const version = latest[pkg];
        if (version === undefined) throw new Error('offline');
        return version;
      },
    },
  };
}

describe('jarvis.tools.check / jarvis.tools.update', () => {
  it('reports installed and latest versions, leaving out tools it cannot read', async () => {
    const f = fakes({ codex: '0.171.0' }, { '@openai/codex': '0.172.0', '@anthropic-ai/claude-code': '2.1.330' });
    const [check] = toolCapabilities(tools, f.deps);
    expect(check?.name).toBe('jarvis.tools.check');
    expect(check?.risk({}, ctx)).toBe(0);
    expect(await check?.execute({}, ctx)).toEqual({ tools: [{ name: 'codex', title: 'Codex CLI', current: '0.171.0', latest: '0.172.0' }] });
    expect(f.calls).toEqual([{ binary: 'codex', args: ['--version'] }, { binary: '/opt/claude', args: ['--version'] }]);
  });

  it('updates only a known tool, always at L2, with the tool\'s own updater, and reports the version after', async () => {
    const f = fakes({ codex: '0.171.0' }, {});
    const [, update] = toolCapabilities(tools, f.deps);
    expect(update?.name).toBe('jarvis.tools.update');
    const args = { tool: 'codex', from: '0.171.0', to: '0.172.0' };
    expect(update?.risk(args, ctx)).toBe(2);
    expect(update?.risk({ tool: 'rm', from: '1', to: '2' }, ctx)).toBe(3);
    expect(update?.describe?.(args)).toContain('codex update');
    expect(await update?.execute(args, ctx)).toEqual({ tool: 'codex', before: '0.171.0', after: '9.9.9' });
    expect(f.calls.map((call) => call.args)).toEqual([['--version'], ['update'], ['--version']]);
    await expect(update?.execute({ tool: 'rm', from: '1', to: '2' }, ctx)).rejects.toThrow();
  });

  it('fails plainly when the version did not change', async () => {
    const f = fakes({ codex: '0.171.0' }, {});
    f.deps.run = async (binary, args) => (args[0] === 'update' ? 'nothing to do' : `codex-cli 0.171.0 ${binary}`);
    const [, update] = toolCapabilities(tools, f.deps);
    await expect(update?.execute({ tool: 'codex', from: '0.171.0', to: '0.172.0' }, ctx)).rejects.toThrow(/版本没有变化/u);
  });
});
