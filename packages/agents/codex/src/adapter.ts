import { Ajv } from 'ajv';

import {
  runSeatbeltSelfTestGate,
} from '../../../sandbox/src/providers/seatbelt/provider.js';
import type {
  SandboxSelfTestPlan,
  SandboxSelfTestProvider,
  SelfTestRecorder,
} from '../../../sandbox/src/selftest/index.js';
import {
  AppServerProtocolClient,
  type AppServerConnection,
  type JsonObject,
  type SafeCodexEvent,
} from './protocol.js';

export interface CodexTurnResult {
  threadId: string;
  turnId: string;
  proposal: unknown;
  events: SafeCodexEvent[];
}

export class CodexAppServerAdapter {
  constructor(
    private readonly options: {
      connect(): AppServerConnection;
      enabledTools: readonly string[];
      gatewayServer: string;
      timeoutMs: number;
    },
  ) {}

  async runTurn(input: {
    cwd: string;
    prompt: string;
    outputSchema: JsonObject;
    resumeThreadId?: string;
    signal?: AbortSignal;
  }): Promise<CodexTurnResult> {
    const isAborted = (): boolean => input.signal?.aborted ?? false;
    let validate: ReturnType<Ajv['compile']>;
    try {
      validate = new Ajv({ allErrors: false, strict: true }).compile(
        input.outputSchema,
      );
    } catch {
      throw new Error('invalid Codex proposal Schema');
    }
    if (isAborted()) {
      throw new Error('Codex turn cancelled');
    }
    const client = new AppServerProtocolClient(this.options.connect(), {
      gatewayServer: this.options.gatewayServer,
      enabledTools: this.options.enabledTools,
    });
    let threadId: string | undefined;
    let turnId: string | undefined;
    const interrupt = (): void => {
      if (threadId !== undefined && turnId !== undefined) {
        void client
          .interruptTurn(threadId, turnId, this.options.timeoutMs)
          .catch(() => undefined);
      }
    };
    input.signal?.addEventListener('abort', interrupt, { once: true });
    try {
      await client.initialize(this.options.timeoutMs);
      if (isAborted()) throw new Error('Codex turn cancelled');
      threadId =
        input.resumeThreadId === undefined
          ? await client.startThread(input.cwd, this.options.timeoutMs)
          : await client.resumeThread(
              input.resumeThreadId,
              input.cwd,
              this.options.timeoutMs,
            );
      if (isAborted()) throw new Error('Codex turn cancelled');
      turnId = await client.startTurn(
        threadId,
        input.prompt,
        input.outputSchema,
        this.options.timeoutMs,
      );
      if (isAborted()) {
        interrupt();
        throw new Error('Codex turn cancelled');
      }
      const completion = await client.waitForTurn(
        threadId,
        turnId,
        this.options.timeoutMs,
      );
      if (isAborted()) {
        throw new Error('Codex turn cancelled');
      }
      if (completion.status !== 'completed' || completion.agentMessage === null) {
        throw new Error(
          `Codex turn did not complete successfully: ${completion.errorKind ?? completion.status}`,
        );
      }
      let proposal: unknown;
      try {
        proposal = JSON.parse(completion.agentMessage) as unknown;
      } catch {
        throw new Error('Codex proposal was not valid JSON');
      }
      if (!validate(proposal)) {
        throw new Error('Codex proposal Schema validation failed');
      }
      return {
        threadId,
        turnId,
        proposal,
        events: completion.events,
      };
    } finally {
      input.signal?.removeEventListener('abort', interrupt);
      await client.close();
    }
  }
}

export async function runCodexWithSeatbeltGate<AgentRun, Turn>(input: {
  selftest: {
    provider: SandboxSelfTestProvider;
    profile: string;
    plan: SandboxSelfTestPlan;
    recorder: SelfTestRecorder;
    now?: () => number;
    createRunId?: () => string;
  };
  createAgentRun(selftestId: number): AgentRun | Promise<AgentRun>;
  spawnTurn(): Turn | Promise<Turn>;
}): Promise<{ selftestId: number; agentRun: AgentRun; turn: Turn }> {
  const gated = await runSeatbeltSelfTestGate({
    ...input.selftest,
    createAgentRun: async (selftestId) => {
      const agentRun = await input.createAgentRun(selftestId);
      const turn = await input.spawnTurn();
      return { agentRun, turn };
    },
  });
  return {
    selftestId: gated.selftest.selftestId,
    agentRun: gated.agentRun.agentRun,
    turn: gated.agentRun.turn,
  };
}
