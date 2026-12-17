import { CapabilityUserError, decideCapability, redact } from '@im-jarvis/kernel';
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
export { createMcpTransport, externalMcpCapabilities, HttpMcpClient, StdioMcpClient } from './externalMcp.ts';
export type {
  CreateMcpTransportOptions,
  ExternalMcpServerConfig,
  ExternalMcpToolPolicy,
  ExternalMcpTransportConfig,
  LoadedExternalMcp,
  McpToolCallResult,
  McpToolDefinition,
  McpToolTransport,
} from './externalMcp.ts';
export { mcpPresets, oauthKeychainVar, resolveMcpPreset } from './mcpCatalog.ts';
export type { McpPreset } from './mcpCatalog.ts';
export {
  buildAuthorizationUrl,
  discoverOAuthMetadata,
  exchangeOAuthCode,
  generatePkce,
  McpAuthRequiredError,
  parseOAuthTokenBundle,
  refreshOAuthToken,
  registerOAuthClient,
  serializeOAuthTokenBundle,
  startLoopbackOAuthCallback,
} from './mcpOAuth.ts';
export type { McpOAuthMetadata, McpOAuthTokenBundle } from './mcpOAuth.ts';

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

  /**
   * Atomically replaces all capabilities whose names start with `prefix` (e.g. `mcp.`),
   * leaving built-in capabilities untouched. Used for live hot-reload of external MCPs.
   */
  replaceByPrefix(prefix: string, next: readonly Capability[]): void {
    if (prefix.length === 0) throw new Error('capability prefix must be non-empty');
    const seen = new Set<string>();
    for (const capability of next) {
      if (!capability.name.startsWith(prefix)) throw new Error(`capability ${capability.name} does not match prefix ${prefix}`);
      if (seen.has(capability.name)) throw new Error(`duplicate capability ${capability.name}`);
      seen.add(capability.name);
    }
    for (const name of [...this.#capabilities.keys()]) {
      if (name.startsWith(prefix)) this.#capabilities.delete(name);
    }
    for (const capability of next) {
      this.#capabilities.set(capability.name, capability);
    }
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
      ...(capability.readOnly === true ? { readOnly: true } : {}),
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
      const data = sanitize(await capability.execute(args, ctx), this.#options.maxResultChars ?? 20_000, capability.returnsImage === true);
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
    let baseLevel;
    let targets: string[];
    try {
      baseLevel = capability.risk(args, ctx);
      targets = capability.targets(args, ctx);
    } catch {
      // Cannot classify → treat as forbidden (R4: unknown is higher).
      this.#options.audit('capability.denied', ctx.taskId, { ...base, reason: 'unclassifiable' });
      return { status: 'denied', reason: 'unclassifiable' };
    }
    const tainted = baseLevel === 1 && ctx.taint?.isTainted() === true;
    const taintSources = tainted ? [...(ctx.taint?.sources() ?? [])] : [];
    const level = tainted ? 2 : baseLevel;
    const decision = decideCapability({ mode: this.#options.mode(ctx), level });
    const record = { ...base, level, targets, decision, ...(tainted ? { tainted: true, taintSources } : {}) };
    if (capability.readOnly === true && (level !== 0 || decision !== 'allow')) {
      // Defense in depth: a capability marked readOnly (eligible for parallel execution) must always be L0 and allowed.
      this.#options.audit('capability.denied', ctx.taskId, { ...record, reason: 'readonly_violation' });
      return { status: 'denied', reason: 'readonly_violation' };
    }
    if (decision === 'deny') {
      this.#options.audit('capability.denied', ctx.taskId, { ...record, reason: 'forbidden' });
      return { status: 'denied', reason: 'forbidden' };
    }
    if (decision === 'require_approval') {
      if (ctx.requestApproval === undefined) {
        this.#options.audit('capability.denied', ctx.taskId, { ...record, reason: 'approval_unavailable' });
        return { status: 'denied', reason: 'owner_approval_required' };
      }
      const rawDescription = capability.describe?.(args) ?? `${capability.name}：${targets.join('、')}`;
      const description = tainted
        ? `⚠ 本轮已读取外部不可信内容（${taintSources.join('、')}），已自动升级为 L2 审批：\n${rawDescription}`
        : rawDescription;
      try {
        const approvalId = await ctx.requestApproval({ capability: capability.name, args, targets, level, description });
        this.#options.audit('capability.pending', ctx.taskId, record);
        return { status: 'pending_approval', reason: 'owner_approval_required', approvalId };
      } catch {
        this.#options.audit('capability.denied', ctx.taskId, { ...record, reason: 'approval_failed' });
        return { status: 'denied', reason: 'approval_failed' };
      }
    }
    // Fail-safe default (Rule 10): L0 / readOnly capabilities taint the turn unless explicitly declared `taints: false`.
    const shouldTaint = capability.taints ?? (capability.readOnly === true || baseLevel === 0);
    try {
      const data = sanitize(await capability.execute(args, ctx), this.#options.maxResultChars ?? 20_000, capability.returnsImage === true);
      this.#options.audit('capability.executed', ctx.taskId, record);
      return { status: 'ok', data };
    } catch (error) {
      const errorKind = error instanceof Error ? error.name : typeof error;
      const rawError = error instanceof CapabilityUserError && error.detail !== undefined
        ? `${error.message} (${error.detail})`
        : error instanceof Error ? error.message : String(error);
      const safeError = [...String(redact(rawError))].slice(0, 160).join('');
      const uncertain = error instanceof CapabilityUserError && error.uncertain === true;
      this.#options.audit('capability.failed', ctx.taskId, {
        ...record,
        errorKind,
        error: safeError,
        ...(uncertain ? { uncertain: true } : {}),
      });
      if (error instanceof CapabilityUserError) {
        const safe = String(redact(error.message));
        const clipped = [...safe].slice(0, 400).join('');
        return { status: 'error', reason: clipped.length > 0 ? clipped : 'execution_failed' };
      }
      return { status: 'error', reason: 'execution_failed' };
    } finally {
      // Always taint even on error returns (M2): remote error text can still reach Brain via CapabilityUserError.
      if (shouldTaint) ctx.taint?.markTainted(capability.name);
    }
  }
}

const allowedImageMimeTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const maxImageDataChars = 7_000_000;
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/u;

/** Forces results into bounded plain JSON so nothing live leaks to an agent. */
function sanitize(value: unknown, maxChars: number, allowImage = false): unknown {
  if (allowImage && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const image = record.$image;
    if (
      typeof image === 'object' && image !== null && !Array.isArray(image)
      && typeof (image as Record<string, unknown>).mimeType === 'string'
      && typeof (image as Record<string, unknown>).data === 'string'
      && allowedImageMimeTypes.has((image as Record<string, unknown>).mimeType as string)
      && ((image as Record<string, unknown>).data as string).length <= maxImageDataChars
      && base64Pattern.test((image as Record<string, unknown>).data as string)
    ) {
      const rest = Object.fromEntries(Object.entries(record).filter(([key]) => key !== '$image'));
      const restJson = JSON.stringify(rest);
      const safeRest = restJson.length <= maxChars
        ? JSON.parse(restJson) as Record<string, unknown>
        : { truncated: true, preview: restJson.slice(0, maxChars) };
      return {
        ...safeRest,
        $image: {
          mimeType: (image as Record<string, unknown>).mimeType as string,
          data: (image as Record<string, unknown>).data as string,
        },
      };
    }
  }
  const json = JSON.stringify(value ?? null);
  if (json.length <= maxChars) return JSON.parse(json) as unknown;
  return { truncated: true, preview: json.slice(0, maxChars) };
}
