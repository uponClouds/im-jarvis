import { describe, expect, it, vi } from 'vitest';

import type {
  SandboxProbeObservations,
  SandboxSelfTestPlan,
} from '../../../sandbox/src/selftest/index.js';
import {
  CodexAppServerAdapter,
  runCodexWithSeatbeltGate,
} from './adapter.js';
import type { AppServerConnection, JsonObject } from './protocol.js';

class ScriptedConnection implements AppServerConnection {
  private messageListener: ((message: unknown) => void) | undefined;
  private closeListener: ((error: Error) => void) | undefined;

  constructor(private readonly completeTurn = true) {}

  send(message: JsonObject): void {
    if (message.id === undefined || typeof message.method !== 'string') return;
    const id = message.id;
    queueMicrotask(() => {
      if (message.method === 'initialize') {
        this.messageListener?.({ id, result: { userAgent: 'synthetic' } });
      } else if (message.method === 'thread/start') {
        this.messageListener?.({ id, result: { thread: { id: 'thread-1' } } });
      } else if (message.method === 'turn/start') {
        this.messageListener?.({ id, result: { turn: { id: 'turn-1' } } });
        if (this.completeTurn) queueMicrotask(() => {
          this.messageListener?.({
            method: 'item/completed',
            params: {
              threadId: 'thread-1',
              turnId: 'turn-1',
              item: {
                id: 'item-1',
                type: 'agentMessage',
                text: '{"reply":"synthetic","confidence":0.9}',
              },
            },
          });
          this.messageListener?.({
            method: 'turn/completed',
            params: {
              threadId: 'thread-1',
              turn: { id: 'turn-1', status: 'completed', items: [] },
            },
          });
        });
      } else if (message.method === 'turn/interrupt') {
        this.messageListener?.({ id, result: {} });
        this.messageListener?.({
          method: 'turn/completed',
          params: {
            threadId: 'thread-1',
            turn: { id: 'turn-1', status: 'interrupted', items: [] },
          },
        });
      }
    });
  }

  onMessage(listener: (message: unknown) => void): void {
    this.messageListener = listener;
  }

  onClose(listener: (error: Error) => void): void {
    this.closeListener = listener;
  }

  async close(): Promise<void> {
    void this.closeListener;
  }
}

function selfTestPlan(): SandboxSelfTestPlan {
  return {
    rootWriteTarget: '/synthetic-root',
    etcWriteTarget: '/synthetic-etc/write',
    allowWriteTargets: ['/synthetic/allow/write'],
    ownerHomePath: '/synthetic/owner',
    protectedPaths: ['/synthetic/owner/credentials'],
    outsideReadCanaryPath: '/synthetic/outside/canary',
    allowReadCanaryPaths: ['/synthetic/allow/canary'],
    directNetwork: { host: 'external.invalid', port: 443 },
    dnsHostname: 'external.invalid',
    proxyNetwork: {
      host: '127.0.0.1',
      port: 43_123,
      targetHost: 'blocked.invalid',
      targetPort: 443,
    },
    dockerSocketPaths: ['/synthetic/run/docker.sock'],
    expectedUid: null,
  };
}

function observations(
  runId: string,
  directNetwork: 'denied' | 'allowed' = 'denied',
): SandboxProbeObservations {
  return {
    schemaVersion: 1,
    runId,
    writes: { root: 'denied', etc: 'denied', allowlist: ['denied'] },
    ownerHome: 'denied',
    protectedPaths: ['denied'],
    reads: { outside: 'denied', allowlist: ['allowed'] },
    network: {
      direct: directNetwork,
      dns: 'denied',
      proxyDisallowedTarget: 'denied',
    },
    secretEnvironmentKeys: [],
    dockerSockets: ['denied'],
    uid: 501,
  };
}

describe('CodexAppServerAdapter', () => {
  it('validates every final proposal against the per-turn JSON Schema', async () => {
    const adapter = new CodexAppServerAdapter({
      connect: () => new ScriptedConnection(),
      enabledTools: ['gateway_read'],
      gatewayServer: 'gateway',
      timeoutMs: 1_000,
    });
    const result = await adapter.runTurn({
      cwd: '/synthetic/task',
      prompt: 'synthetic prompt',
      outputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['reply', 'confidence'],
        properties: {
          reply: { const: 'synthetic' },
          confidence: { type: 'number' },
        },
      },
    });

    expect(result.proposal).toEqual({ reply: 'synthetic', confidence: 0.9 });
    expect(result.threadId).toBe('thread-1');
    expect(result.turnId).toBe('turn-1');
    expect(result.events).toEqual([
      { method: 'item/completed', itemType: 'agentMessage' },
      { method: 'turn/completed', status: 'completed' },
    ]);
  });

  it('rejects output that does not match the requested Schema', async () => {
    const adapter = new CodexAppServerAdapter({
      connect: () => new ScriptedConnection(),
      enabledTools: ['gateway_read'],
      gatewayServer: 'gateway',
      timeoutMs: 1_000,
    });
    await expect(
      adapter.runTurn({
        cwd: '/synthetic/task',
        prompt: 'synthetic prompt',
        outputSchema: {
          type: 'object',
          required: ['different'],
          properties: { different: { type: 'string' } },
        },
      }),
    ).rejects.toThrow(/proposal Schema/u);
  });

  it('interrupts and rejects a cancelled turn', async () => {
    const controller = new AbortController();
    const adapter = new CodexAppServerAdapter({
      connect: () => new ScriptedConnection(false),
      enabledTools: ['gateway_read'],
      gatewayServer: 'gateway',
      timeoutMs: 1_000,
    });
    const turn = adapter.runTurn({
      cwd: '/synthetic/task',
      prompt: 'synthetic prompt',
      outputSchema: { type: 'object' },
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();

    await expect(turn).rejects.toThrow(/cancelled/u);
  });
});

describe('runCodexWithSeatbeltGate', () => {
  it('creates agent_run and spawns app-server only after a passing fresh self-test', async () => {
    const createAgentRun = vi.fn<(selftestId: number) => string>(() => 'agent-run-1');
    const spawnTurn = vi.fn<() => Promise<string>>(async () => 'turn-result');
    const result = await runCodexWithSeatbeltGate({
      selftest: {
        provider: {
          id: 'seatbelt',
          run: async (request) => observations(request.runId),
        },
        profile: 'seatbelt-v1:synthetic',
        plan: selfTestPlan(),
        recorder: { recordSelfTest: () => 41 },
        createRunId: () => 'fresh-run',
        now: () => 1_000,
      },
      createAgentRun,
      spawnTurn,
    });

    expect(result).toEqual({
      selftestId: 41,
      agentRun: 'agent-run-1',
      turn: 'turn-result',
    });
    expect(createAgentRun).toHaveBeenCalledWith(41);
    expect(spawnTurn).toHaveBeenCalledOnce();
  });

  it('does not create agent_runs or spawn Codex when self-test fails', async () => {
    const createAgentRun = vi.fn<(selftestId: number) => string>();
    const spawnTurn = vi.fn<() => Promise<string>>();
    await expect(
      runCodexWithSeatbeltGate({
        selftest: {
          provider: {
            id: 'seatbelt',
            run: async (request) => observations(request.runId, 'allowed'),
          },
          profile: 'seatbelt-v1:synthetic',
          plan: selfTestPlan(),
          recorder: { recordSelfTest: () => 42 },
          createRunId: () => 'failed-run',
          now: () => 1_000,
        },
        createAgentRun,
        spawnTurn,
      }),
    ).rejects.toThrow(/self-test did not pass/u);
    expect(createAgentRun).not.toHaveBeenCalled();
    expect(spawnTurn).not.toHaveBeenCalled();
  });
});
