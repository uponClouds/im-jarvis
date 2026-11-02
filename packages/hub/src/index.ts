import { decideCapability } from '@im-jarvis/kernel';
import type {
  Capability,
  CapabilityContext,
  CapabilityDescriptor,
  CapabilityHub,
  CapabilityResult,
  CapabilitySession,
  Mode,
} from '@im-jarvis/kernel';
import { Check } from 'typebox/value';

export { HubMcpServer } from './mcp.ts';

/** Absolute path of the in-sandbox MCP bridge script, for staging. */
export const mcpBridgePath = new URL('./mcp-bridge.ts', import.meta.url).pathname;

export type AuditSink = (type: string, taskId: string | null, data: Record<string, unknown>) => void;

export interface HubOptions {
  capabilities: readonly Capability[];
  mode: (ctx: CapabilityContext) => Mode;
  audit: AuditSink;
  /** Upper bound on the serialized size of a result handed back to an agent. */
  maxResultChars?: number;
}

/**
 * The single entry point to external systems (R3). Every call goes through the
 * same pipeline: grant → schema → risk → decision → execute → sanitize → audit.
 */
export class Hub implements CapabilityHub {
  readonly #capabilities = new Map<string, Capability>();
  readonly #options: HubOptions;

  constructor(options: HubOptions) {
    for (const capability of options.capabilities) {
      if (this.#capabilities.has(capability.name)) throw new Error(`duplicate capability ${capability.name}`);
      this.#capabilities.set(capability.name, capability);
    }
    this.#options = options;
  }

  session(ctx: CapabilityContext, grant: readonly string[]): CapabilitySession {
    // Unknown names in a grant are dropped: unregistered capabilities are never exposed.
    const granted = new Map(
      grant.flatMap((name) => {
        const capability = this.#capabilities.get(name);
        return capability === undefined ? [] : [[name, capability] as const];
      }),
    );
    const capabilities: CapabilityDescriptor[] = [...granted.values()].map((capability) => ({
      name: capability.name,
      description: capability.description,
      parameters: capability.parameters,
    }));
    return {
      capabilities,
      invoke: async (name, args) => await this.#invoke(ctx, granted, name, args),
    };
  }

  /**
   * Runs a call the owner approved. Everything is checked again: the capability
   * must exist, the arguments must validate, and the risk must still be at most
   * L2 (R4: L3 is never approvable).
   */
  async executeApproved(ctx: CapabilityContext, name: string, args: unknown): Promise<CapabilityResult> {
    const capability = this.#capabilities.get(name);
    const base = { capability: name, caller: ctx.caller, approved: true };
    if (capability === undefined || !Check(capability.parameters, args)) {
      this.#options.audit('capability.denied', ctx.taskId, { ...base, reason: 'invalid_approved_call' });
      return { status: 'denied', reason: 'invalid_approved_call' };
    }
    let level;
    let targets: string[];
    try {
      level = capability.risk(args, ctx);
      targets = capability.targets(args, ctx);
    } catch {
      this.#options.audit('capability.denied', ctx.taskId, { ...base, reason: 'unclassifiable' });
      return { status: 'denied', reason: 'unclassifiable' };
    }
    if (level >= 3) {
      this.#options.audit('capability.denied', ctx.taskId, { ...base, level, targets, reason: 'forbidden' });
      return { status: 'denied', reason: 'forbidden' };
    }
    try {
      const data = sanitize(await capability.execute(args, ctx), this.#options.maxResultChars ?? 20_000);
      this.#options.audit('capability.executed', ctx.taskId, { ...base, level, targets });
      return { status: 'ok', data };
    } catch (error) {
      this.#options.audit('capability.failed', ctx.taskId, { ...base, level, targets, error: String(error) });
      return { status: 'error', reason: 'execution_failed' };
    }
  }

  async #invoke(
    ctx: CapabilityContext,
    granted: ReadonlyMap<string, Capability>,
    name: string,
    args: unknown,
  ): Promise<CapabilityResult> {
    const capability = granted.get(name);
    const base = { capability: name, caller: ctx.caller };
    if (capability === undefined) {
      this.#options.audit('capability.denied', ctx.taskId, { ...base, reason: 'not_granted' });
      return { status: 'denied', reason: 'not_granted' };
    }
    if (!Check(capability.parameters, args)) {
      this.#options.audit('capability.denied', ctx.taskId, { ...base, reason: 'invalid_arguments' });
      return { status: 'denied', reason: 'invalid_arguments' };
    }
    let level;
    let targets: string[];
    try {
      level = capability.risk(args, ctx);
      targets = capability.targets(args, ctx);
    } catch {
      // Cannot classify → treat as forbidden (R4: unknown is higher).
      this.#options.audit('capability.denied', ctx.taskId, { ...base, reason: 'unclassifiable' });
      return { status: 'denied', reason: 'unclassifiable' };
    }
    const decision = decideCapability({ mode: this.#options.mode(ctx), level });
    const record = { ...base, level, targets, decision };
    if (decision === 'deny') {
      this.#options.audit('capability.denied', ctx.taskId, { ...record, reason: 'forbidden' });
      return { status: 'denied', reason: 'forbidden' };
    }
    if (decision === 'require_approval') {
      if (ctx.requestApproval === undefined) {
        this.#options.audit('capability.denied', ctx.taskId, { ...record, reason: 'approval_unavailable' });
        return { status: 'denied', reason: 'owner_approval_required' };
      }
      const description = capability.describe?.(args) ?? `${capability.name}：${targets.join('、')}`;
      try {
        const approvalId = await ctx.requestApproval({ capability: capability.name, args, targets, level, description });
        this.#options.audit('capability.pending', ctx.taskId, record);
        return { status: 'pending_approval', reason: 'owner_approval_required', approvalId };
      } catch {
        this.#options.audit('capability.denied', ctx.taskId, { ...record, reason: 'approval_failed' });
        return { status: 'denied', reason: 'approval_failed' };
      }
    }
    try {
      const data = sanitize(await capability.execute(args, ctx), this.#options.maxResultChars ?? 20_000);
      this.#options.audit('capability.executed', ctx.taskId, record);
      return { status: 'ok', data };
    } catch (error) {
      this.#options.audit('capability.failed', ctx.taskId, { ...record, error: String(error) });
      return { status: 'error', reason: 'execution_failed' };
    }
  }
}

/** Forces results into bounded plain JSON so nothing live leaks to an agent. */
function sanitize(value: unknown, maxChars: number): unknown {
  const json = JSON.stringify(value ?? null);
  if (json.length <= maxChars) return JSON.parse(json) as unknown;
  return { truncated: true, preview: json.slice(0, maxChars) };
}
