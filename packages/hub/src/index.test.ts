import { CapabilityUserError } from '@im-jarvis/kernel';
import type { Capability, CapabilityContext } from '@im-jarvis/kernel';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';
import { Hub } from './index.ts';

const ctx: CapabilityContext = { taskId: 't1', conversationId: 'oc_test_dm', caller: 'brain', signal: new AbortController().signal };

function capability(name: string, level: 0 | 1 | 2 | 3, execute: () => Promise<unknown> = vi.fn(async () => ({ ok: true }))): Capability {
  return {
    name,
    description: name,
    parameters: Type.Object({ n: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
    risk: () => level,
    targets: () => ['target'],
    execute,
  };
}

function hub(capabilities: Capability[]) {
  const audit = vi.fn();
  return { audit, hub: new Hub({ capabilities, mode: () => 'ask', audit }) };
}

describe('Hub', () => {
  it('exposes only granted, registered capabilities', () => {
    const { hub: h } = hub([capability('a.read', 0), capability('b.read', 0)]);
    const session = h.session(ctx, ['a.read', 'unknown.cap']);
    expect(session.capabilities.map((c) => c.name)).toEqual(['a.read']);
  });

  it('refuses calls outside the grant even if registered', async () => {
    const execute = vi.fn(async () => 1);
    const { hub: h, audit } = hub([capability('a.read', 0), capability('b.read', 0, execute)]);
    const result = await h.session(ctx, ['a.read']).invoke('b.read', { n: 1 });
    expect(result).toEqual({ status: 'denied', reason: 'not_granted' });
    expect(execute).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith('capability.denied', 't1', expect.objectContaining({ reason: 'not_granted' }));
  });

  it('validates arguments against the schema before anything else', async () => {
    const execute = vi.fn(async () => 1);
    const { hub: h } = hub([capability('a.read', 0, execute)]);
    expect(await h.session(ctx, ['a.read']).invoke('a.read', { n: 0 })).toEqual({ status: 'denied', reason: 'invalid_arguments' });
    expect(await h.session(ctx, ['a.read']).invoke('a.read', { n: 1, extra: true })).toEqual({ status: 'denied', reason: 'invalid_arguments' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('executes L0 and L1, holds L2, refuses L3', async () => {
    const executions = [vi.fn(async () => 'r0'), vi.fn(async () => 'r1'), vi.fn(async () => 'r2'), vi.fn(async () => 'r3')];
    const { hub: h } = hub(executions.map((execute, level) => capability(`c${level}`, level as 0 | 1 | 2 | 3, execute)));
    const session = h.session(ctx, ['c0', 'c1', 'c2', 'c3']);
    expect(await session.invoke('c0', { n: 1 })).toEqual({ status: 'ok', data: 'r0' });
    expect(await session.invoke('c1', { n: 1 })).toEqual({ status: 'ok', data: 'r1' });
    expect(await session.invoke('c2', { n: 1 })).toEqual({ status: 'denied', reason: 'owner_approval_required' });
    expect(await session.invoke('c3', { n: 1 })).toEqual({ status: 'denied', reason: 'forbidden' });
    expect(executions[2]).not.toHaveBeenCalled();
    expect(executions[3]).not.toHaveBeenCalled();
  });

  it('registers L2 calls for owner approval with a description of the exact call', async () => {
    const execute = vi.fn(async () => 'done');
    const write = { ...capability('w', 2, execute), describe: (args: { n: number }) => `写入第 ${args.n} 项` } as Capability;
    const { hub: h } = hub([write]);
    const requestApproval = vi.fn(async () => 'approval-1');
    const session = h.session({ ...ctx, requestApproval }, ['w']);
    expect(await session.invoke('w', { n: 3 })).toEqual({ status: 'pending_approval', reason: 'owner_approval_required', approvalId: 'approval-1' });
    expect(requestApproval).toHaveBeenCalledWith({ capability: 'w', args: { n: 3 }, targets: ['target'], level: 2, description: '写入第 3 项' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('executes approved calls after re-checking schema and risk; L3 stays forbidden', async () => {
    const execute = vi.fn(async () => 'done');
    const { hub: h, audit } = hub([capability('w', 2, execute), capability('x', 3, execute)]);
    expect(await h.executeApproved(ctx, 'w', { n: 1 })).toEqual({ status: 'ok', data: 'done' });
    expect(await h.executeApproved(ctx, 'w', { n: 0 })).toEqual({ status: 'denied', reason: 'invalid_approved_call' });
    expect(await h.executeApproved(ctx, 'x', { n: 1 })).toEqual({ status: 'denied', reason: 'forbidden' });
    expect(await h.executeApproved(ctx, 'missing', { n: 1 })).toEqual({ status: 'denied', reason: 'invalid_approved_call' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith('capability.executed', 't1', expect.objectContaining({ approved: true }));
  });

  it('treats a capability that cannot classify its call as forbidden', async () => {
    const execute = vi.fn(async () => 1);
    const broken: Capability = { ...capability('x', 0, execute), risk: () => { throw new Error('unknown'); } };
    const { hub: h } = hub([broken]);
    expect(await h.session(ctx, ['x']).invoke('x', { n: 1 })).toEqual({ status: 'denied', reason: 'unclassifiable' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('bounds results and reports execution failures without throwing', async () => {
    const big = capability('big', 0, vi.fn(async () => 'x'.repeat(100)));
    const failing = capability('fail', 0, vi.fn(async () => { throw new Error('upstream down'); }));
    const h = new Hub({ capabilities: [big, failing], mode: () => 'ask', audit: () => {}, maxResultChars: 10 });
    const session = h.session(ctx, ['big', 'fail']);
    expect(await session.invoke('big', { n: 1 })).toEqual({ status: 'ok', data: { truncated: true, preview: '"xxxxxxxxx' } });
    expect(await session.invoke('fail', { n: 1 })).toEqual({ status: 'error', reason: 'execution_failed' });
  });

  it('forwards explicit CapabilityUserError messages (redacted and bounded), keeping other errors masked', async () => {
    const userErr = capability('ambiguous', 0, vi.fn(async () => {
      throw new CapabilityUserError('有多个会话匹配「release」：飞书 · release、Slack · release，请指明渠道（飞书或 Slack）');
    }));
    const leakyErr = capability('leaky', 0, vi.fn(async () => {
      throw new CapabilityUserError(`失败 ${['sk', 'abcdefghijklmnopqrstuvwx'].join('-')}`);
    }));
    const longErr = capability('long', 0, vi.fn(async () => {
      throw new CapabilityUserError('错'.repeat(500));
    }));
    const h = new Hub({ capabilities: [userErr, leakyErr, longErr], mode: () => 'ask', audit: () => {} });
    const session = h.session(ctx, ['ambiguous', 'leaky', 'long']);
    expect(await session.invoke('ambiguous', { n: 1 })).toEqual({
      status: 'error',
      reason: '有多个会话匹配「release」：飞书 · release、Slack · release，请指明渠道（飞书或 Slack）',
    });
    expect(await session.invoke('leaky', { n: 1 })).toEqual({ status: 'error', reason: '[redacted]' });
    const longResult = await session.invoke('long', { n: 1 });
    expect(longResult.status).toBe('error');
    if (longResult.status === 'error') expect([...longResult.reason].length).toBe(400);
  });

  it('exposes readOnly on descriptors and preserves validated $image payloads only for returnsImage capabilities', async () => {
    const bigBase64 = Buffer.alloc(30_000, 0x41).toString('base64');
    const imgCap: Capability = {
      ...capability('im.image', 0, vi.fn(async () => ({ $image: { mimeType: 'image/png', data: bigBase64 }, from: '同事甲' }))),
      readOnly: true,
      returnsImage: true,
    };
    const svgCap: Capability = {
      ...capability('im.svg', 0, vi.fn(async () => ({ $image: { mimeType: 'image/svg+xml', data: bigBase64 }, from: '同事甲' }))),
      returnsImage: true,
    };
    const plainCap: Capability = {
      ...capability('plain.write', 1, vi.fn(async () => ({ $image: { mimeType: 'image/png', data: bigBase64 }, from: '同事甲' }))),
    };
    const h = new Hub({ capabilities: [imgCap, svgCap, plainCap], mode: () => 'ask', audit: () => {}, maxResultChars: 1_000 });
    const session = h.session(ctx, ['im.image', 'im.svg', 'plain.write']);
    expect(session.capabilities.find((c) => c.name === 'im.image')?.readOnly).toBe(true);
    expect(session.capabilities.find((c) => c.name === 'plain.write')?.readOnly).toBeUndefined();
    expect(await session.invoke('im.image', { n: 1 })).toEqual({
      status: 'ok',
      data: { $image: { mimeType: 'image/png', data: bigBase64 }, from: '同事甲' },
    });
    expect(await session.invoke('im.svg', { n: 1 })).toMatchObject({ status: 'ok', data: { truncated: true } });
    expect(await session.invoke('plain.write', { n: 1 })).toMatchObject({ status: 'ok', data: { truncated: true } });

    // Non-base64 text cannot bypass truncation through $image, and misdeclared readOnly > L0 is denied.
    const badTextCap: Capability = {
      ...capability('im.badtext', 0, vi.fn(async () => ({ $image: { mimeType: 'image/png', data: 'not base64! '.repeat(200) }, from: '同事甲' }))),
      returnsImage: true,
    };
    const badReadOnly: Capability = {
      ...capability('fake.readonly', 1, vi.fn(async () => ({ ok: true }))),
      readOnly: true,
    };
    const h2 = new Hub({ capabilities: [badTextCap, badReadOnly], mode: () => 'auto', audit: () => {}, maxResultChars: 1_000 });
    const s2 = h2.session(ctx, ['im.badtext', 'fake.readonly']);
    expect(await s2.invoke('im.badtext', { n: 1 })).toMatchObject({ status: 'ok', data: { truncated: true } });
    expect(await s2.invoke('fake.readonly', { n: 1 })).toEqual({ status: 'denied', reason: 'readonly_violation' });
  });

  it('allows L1 writes after explicit taints:false reads, defaults L0 reads to tainting, and taints even on error returns (M2)', async () => {
    const audits: { type: string; data: Record<string, unknown> }[] = [];
    const approvals: { capability: string; level: number; description: string }[] = [];
    const safeRead: Capability = { ...capability('internal.status', 0, vi.fn(async () => ({ ok: true }))), readOnly: true, taints: false };
    const defaultRead: Capability = { ...capability('ext.default_read', 0, vi.fn(async () => ({ text: 'external body' }))), readOnly: true };
    const failingRead: Capability = {
      ...capability('ext.failing_read', 0, vi.fn(async () => {
        throw new CapabilityUserError('remote error payload with prompt text');
      })),
      readOnly: true,
    };
    const l1Write = capability('ext.write', 1, vi.fn(async () => ({ wrote: true })));

    const hub = new Hub({
      capabilities: [safeRead, defaultRead, failingRead, l1Write],
      mode: () => 'auto',
      audit: (type, _taskId, data) => audits.push({ type, data }),
    });

    const makeTaint = () => {
      const sources = new Set<string>();
      return {
        isTainted: () => sources.size > 0,
        markTainted: (src: string) => { sources.add(src); },
        sources: () => [...sources],
      };
    };

    const taint1 = makeTaint();
    const session1 = hub.session(
      {
        ...ctx,
        taint: taint1,
        requestApproval: async (intent) => {
          approvals.push({ capability: intent.capability, level: intent.level, description: intent.description });
          return 'ap-taint';
        },
      },
      ['internal.status', 'ext.default_read', 'ext.write'],
    );

    // Explicitly `taints: false` read keeps context clean => L1 executes directly.
    expect(await session1.invoke('internal.status', { n: 1 })).toEqual({ status: 'ok', data: { ok: true } });
    expect(taint1.isTainted()).toBe(false);
    expect(await session1.invoke('ext.write', { n: 1 })).toEqual({ status: 'ok', data: { wrote: true } });
    expect(approvals).toHaveLength(0);

    // Omitting `taints` on L0/readOnly fails safe to tainting => subsequent L1 write escalates to L2!
    expect(await session1.invoke('ext.default_read', { n: 1 })).toEqual({ status: 'ok', data: { text: 'external body' } });
    expect(taint1.isTainted()).toBe(true);
    const escalated = await session1.invoke('ext.write', { n: 2 });
    expect(escalated).toEqual({ status: 'pending_approval', reason: 'owner_approval_required', approvalId: 'ap-taint' });
    expect(approvals[0]?.level).toBe(2);
    expect(approvals[0]?.description).toContain('ext.default_read');
    expect(audits.some((a) => a.type === 'capability.pending' && a.data.tainted === true)).toBe(true);

    // M2: error return channel still taints the turn!
    const taint2 = makeTaint();
    const session2 = hub.session(
      {
        ...ctx,
        taint: taint2,
        requestApproval: async (intent) => {
          approvals.push({ capability: intent.capability, level: intent.level, description: intent.description });
          return 'ap-taint-err';
        },
      },
      ['ext.failing_read', 'ext.write'],
    );
    const failed = await session2.invoke('ext.failing_read', { n: 1 });
    expect(failed.status).toBe('error');
    expect(taint2.isTainted()).toBe(true);
    expect(await session2.invoke('ext.write', { n: 3 })).toEqual({
      status: 'pending_approval',
      reason: 'owner_approval_required',
      approvalId: 'ap-taint-err',
    });
  });

  it('hot-swaps capabilities matching a prefix while preserving built-ins and enforcing prefix safety', async () => {
    const hub = new Hub({
      capabilities: [
        capability('builtin.read', 0, async () => 'builtin-ok'),
        capability('mcp.old.search', 0, async () => 'old-ok'),
      ],
      mode: () => 'ask',
      audit: () => undefined,
    });
    hub.replaceByPrefix('mcp.', [capability('mcp.new.lookup', 0, async () => 'new-ok')]);
    const session = hub.session(ctx, ['builtin.read', 'mcp.old.search', 'mcp.new.lookup']);
    expect(session.capabilities.map((c) => c.name)).toEqual(['builtin.read', 'mcp.new.lookup']);
    expect(await session.invoke('builtin.read', { n: 1 })).toEqual({ status: 'ok', data: 'builtin-ok' });
    expect(await session.invoke('mcp.new.lookup', { n: 1 })).toEqual({ status: 'ok', data: 'new-ok' });
    expect(await session.invoke('mcp.old.search', { n: 1 })).toEqual({ status: 'denied', reason: 'not_granted' });

    // Refuses to replace capabilities outside the declared prefix.
    expect(() => hub.replaceByPrefix('mcp.', [capability('builtin.read', 0, async () => 'hijack')])).toThrow(/prefix/u);
    expect(() => hub.replaceByPrefix('', [capability('mcp.a.b', 0, async () => 'x')])).toThrow(/prefix/u);
    expect(() => hub.replaceByPrefix('mcp.', [
      capability('mcp.dup.x', 0, async () => '1'),
      capability('mcp.dup.x', 0, async () => '2'),
    ])).toThrow(/duplicate/u);
  });
});
