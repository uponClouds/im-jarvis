import { describe, expect, it } from 'vitest';

import {
  AppServerProtocolClient,
  type AppServerConnection,
  type JsonObject,
} from './protocol.ts';

class FakeConnection implements AppServerConnection {
  readonly sent: JsonObject[] = [];
  closeCalls = 0;
  private messageListener: ((message: unknown) => void) | undefined = undefined;
  private closeListener: ((error: Error) => void) | undefined = undefined;

  send(message: JsonObject): void {
    this.sent.push(message);
  }

  onMessage(listener: (message: unknown) => void): void {
    this.messageListener = listener;
  }

  onClose(listener: (error: Error) => void): void {
    this.closeListener = listener;
  }

  emit(message: unknown): void {
    this.messageListener?.(message);
  }

  fail(message = 'synthetic EOF'): void {
    this.closeListener?.(new Error(message));
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
  }
}

function response(connection: FakeConnection, result: unknown): void {
  const request = connection.sent.at(-1);
  connection.emit({ id: request?.id, result });
}

function client(connection = new FakeConnection()): {
  connection: FakeConnection;
  client: AppServerProtocolClient;
} {
  return {
    connection,
    client: new AppServerProtocolClient(connection, {
      gatewayServer: 'gateway',
      enabledTools: ['gateway_read', 'im_propose_reply'],
      sandbox: 'read-only',
    }),
  };
}

describe('AppServerProtocolClient lifecycle', () => {
  it('performs initialize, thread start/resume, turn start and interrupt', async () => {
    const state = client();
    const initialize = state.client.initialize(1_000);
    expect(state.connection.sent[0]).toMatchObject({
      id: 1,
      method: 'initialize',
    });
    response(state.connection, { userAgent: 'synthetic' });
    await initialize;
    expect(state.connection.sent[1]).toEqual({ method: 'initialized', params: {} });

    const start = state.client.startThread('/synthetic/task', 1_000);
    expect(state.connection.sent[2]).toEqual({
      id: 2,
      method: 'thread/start',
      params: {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        cwd: '/synthetic/task',
        ephemeral: true,
        sandbox: 'read-only',
      },
    });
    response(state.connection, { thread: { id: 'thread-1' } });
    await expect(start).resolves.toBe('thread-1');

    const resume = state.client.resumeThread(
      'thread-1',
      '/synthetic/task',
      1_000,
    );
    expect(state.connection.sent[3]).toEqual({
      id: 3,
      method: 'thread/resume',
      params: {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        cwd: '/synthetic/task',
        sandbox: 'read-only',
        threadId: 'thread-1',
      },
    });
    response(state.connection, { thread: { id: 'thread-1' } });
    await expect(resume).resolves.toBe('thread-1');

    const turn = state.client.startTurn(
      'thread-1',
      'synthetic prompt',
      { type: 'object' },
      1_000,
    );
    expect(state.connection.sent[4]).toMatchObject({
      id: 4,
      method: 'turn/start',
      params: {
        threadId: 'thread-1',
        input: [{ type: 'text', text: 'synthetic prompt', text_elements: [] }],
        outputSchema: { type: 'object' },
      },
    });
    response(state.connection, { turn: { id: 'turn-1' } });
    await expect(turn).resolves.toBe('turn-1');

    const interrupt = state.client.interruptTurn('thread-1', 'turn-1', 1_000);
    expect(state.connection.sent[5]).toMatchObject({
      id: 5,
      method: 'turn/interrupt',
      params: { threadId: 'thread-1', turnId: 'turn-1' },
    });
    response(state.connection, {});
    await interrupt;
  });

  it('says why a request failed, without URLs, for the local log', async () => {
    const state = client();
    const resumed = state.client.resumeThread('thread-1', '/work', 1_000);
    const request = state.connection.sent.at(-1);
    state.connection.emit({ id: request?.id, error: { code: -32600, message: 'no rollout found for thread id thread-1 at https://example.com/x' } });
    await expect(resumed).rejects.toThrow('app-server request returned an error: thread/resume (no rollout found for thread id thread-1 at <url>)');
  });

  it('rejects malformed response shapes', async () => {
    const state = client();
    const start = state.client.startThread('/synthetic/task', 1_000);
    response(state.connection, { thread: {} });
    await expect(start).rejects.toThrow(/thread\/start response/u);
  });

  it('uses deterministic request timeouts and fails pending work on EOF', async () => {
    const timeoutState = client();
    await expect(timeoutState.client.initialize(10)).rejects.toThrow(/timed out/u);

    const crashState = client();
    const pending = crashState.client.initialize(1_000);
    crashState.connection.fail('synthetic process crash');
    await expect(pending).rejects.toThrow(/process crash/u);
  });
});

describe('AppServerProtocolClient event contract', () => {
  it('returns only a structured final message and redacted event metadata', async () => {
    const state = client();
    const completed = state.client.waitForTurn('thread-1', 'turn-1', 1_000);
    state.connection.emit({
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          id: 'item-1',
          type: 'mcpToolCall',
          server: 'gateway',
          tool: 'gateway_read',
          status: 'completed',
          arguments: { private: 'must not be retained' },
          result: { private: 'must not be retained' },
        },
      },
    });
    state.connection.emit({
      method: 'item/completed',
      params: {
        threadId: 'thread-1',
        turnId: 'turn-1',
        item: {
          id: 'item-2',
          type: 'agentMessage',
          text: '{"reply":"synthetic"}',
        },
      },
    });
    state.connection.emit({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: { id: 'turn-1', status: 'completed', items: [] },
      },
    });

    await expect(completed).resolves.toEqual({
      agentMessage: '{"reply":"synthetic"}',
      errorKind: null,
      events: [
        {
          method: 'item/completed',
          itemType: 'mcpToolCall',
          status: 'completed',
          server: 'gateway',
          tool: 'gateway_read',
        },
        { method: 'item/completed', itemType: 'agentMessage' },
        { method: 'turn/completed', status: 'completed' },
      ],
      status: 'completed',
    });
    expect(JSON.stringify(await completed)).not.toContain('must not be retained');
  });

  it('keeps the error category and a bounded, URL-free detail for failed turns', async () => {
    const state = client();
    const completed = state.client.waitForTurn('thread-1', 'turn-1', 1_000);
    state.connection.emit({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: {
          id: 'turn-1',
          status: 'failed',
          items: [],
          error: {
            message: 'synthetic upstream failure at https://api.example.com/v1/responses?id=1',
            codexErrorInfo: {
              httpConnectionFailed: { httpStatusCode: 599 },
            },
            additionalDetails: `synthetic\n  extra ${'x'.repeat(400)}`,
          },
        },
      },
    });

    await expect(completed).resolves.toEqual({
      agentMessage: null,
      errorKind: 'httpConnectionFailed',
      errorDetail: expect.stringMatching(/^synthetic upstream failure at <url> · synthetic extra x+$/u) as unknown,
      events: [{ method: 'turn/completed', status: 'failed' }],
      status: 'failed',
    });
    const { errorDetail } = await completed;
    expect([...(errorDetail ?? '')].length).toBeLessThanOrEqual(300);
    expect(errorDetail).not.toContain('example.com');
  });

  it('classifies an unstructured failure and keeps its text as detail', async () => {
    const state = client();
    const completed = state.client.waitForTurn('thread-1', 'turn-1', 1_000);
    state.connection.emit({
      method: 'turn/completed',
      params: {
        threadId: 'thread-1',
        turn: {
          id: 'turn-1',
          status: 'failed',
          items: [],
          error: {
            message: 'MCP server synthetic private failure detail',
            codexErrorInfo: 'other',
          },
        },
      },
    });

    await expect(completed).resolves.toMatchObject({
      errorKind: 'mcpFailure',
      errorDetail: 'MCP server synthetic private failure detail',
      status: 'failed',
    });
  });

  it('records sandboxed shell and patch items without their payloads', async () => {
    const state = client();
    const completed = state.client.waitForTurn('thread-1', 'turn-1', 1_000);
    for (const type of ['commandExecution', 'fileChange']) {
      state.connection.emit({
        method: 'item/completed',
        params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: type, type, status: 'completed', command: 'cat secret' } },
      });
    }
    state.connection.emit({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed' } } });
    const result = await completed;
    expect(result.events.slice(0, 2)).toEqual([
      { method: 'item/completed', itemType: 'commandExecution', status: 'completed' },
      { method: 'item/completed', itemType: 'fileChange', status: 'completed' },
    ]);
    expect(JSON.stringify(result)).not.toContain('cat secret');
  });

  it.each(['webSearch', 'imageView', 'dynamicToolCall', 'newLocalTool'])(
    'fails the contract when unknown item %s appears',
    async (itemType) => {
      const state = client();
      const completed = state.client.waitForTurn('thread-1', 'turn-1', 1_000);
      state.connection.emit({
        method: 'item/started',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: { id: 'item-1', type: itemType },
        },
      });

      await expect(completed).rejects.toThrow(/tool contract/u);
    },
  );

  it('fails on MCP calls to any server but the gateway, naming the server and tool', async () => {
    const state = client();
    const completed = state.client.waitForTurn('thread-1', 'turn-1', 1_000);
    state.connection.emit({
      method: 'item/completed',
      params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'item-1', type: 'mcpToolCall', server: 'other', tool: 'gateway_read', status: 'completed' } },
    });
    await expect(completed).rejects.toThrow('gateway MCP contract violation (server: other, tool: gateway_read)');
  });

  it('records a gateway call to a tool that is not enabled and lets the turn go on', async () => {
    const state = client();
    const completed = state.client.waitForTurn('thread-1', 'turn-1', 1_000);
    state.connection.emit({
      method: 'item/completed',
      params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'item-1', type: 'mcpToolCall', server: 'gateway', tool: 'unknown_tool', status: 'failed' } },
    });
    state.connection.emit({
      method: 'item/completed',
      params: { threadId: 'thread-1', turnId: 'turn-1', item: { id: 'item-2', type: 'agentMessage', text: '{"summary":"ok"}' } },
    });
    state.connection.emit({
      method: 'turn/completed',
      params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [] } },
    });
    const result = await completed;
    expect(result.status).toBe('completed');
    expect(result.events).toContainEqual({ method: 'item/completed', itemType: 'mcpToolCall', status: 'refused', server: 'gateway', tool: 'unknown_tool' });
  });

  it('declines every approval request without executing a local tool', () => {
    const state = client();
    for (const [index, method] of [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
      'execCommandApproval',
      'applyPatchApproval',
      'item/permissions/requestApproval',
    ].entries()) {
      state.connection.emit({ id: `approval-${index}`, method, params: {} });
    }

    expect(state.connection.sent).toEqual([
      { id: 'approval-0', result: { decision: 'decline' } },
      { id: 'approval-1', result: { decision: 'decline' } },
      {
        id: 'approval-2',
        result: { decision: { denied: { rejection: 'policy_denied' } } },
      },
      {
        id: 'approval-3',
        result: { decision: { denied: { rejection: 'policy_denied' } } },
      },
      { id: 'approval-4', result: { permissions: {}, scope: 'turn' } },
    ]);
  });

  it('with an approver, asks it about commands, file writes and permissions and answers as told', async () => {
    const asked: unknown[] = [];
    const connection = new FakeConnection();
    const answers = [true, false, true];
    new AppServerProtocolClient(connection, {
      gatewayServer: 'gateway',
      enabledTools: [],
      sandbox: 'workspace-write',
      approve: async (request) => {
        asked.push(request);
        return answers.shift() ?? false;
      },
    });
    connection.emit({ id: 'a1', method: 'item/commandExecution/requestApproval', params: { threadId: 't', turnId: 'u', itemId: 'i', command: 'git push origin fix/login', cwd: '/work', reason: '需要推送分支' } });
    connection.emit({ id: 'a2', method: 'item/fileChange/requestApproval', params: { threadId: 't', turnId: 'u', itemId: 'i', reason: '写入工作区外', grantRoot: '/etc' } });
    connection.emit({ id: 'a3', method: 'item/permissions/requestApproval', params: { threadId: 't', turnId: 'u', itemId: 'i', cwd: '/work', reason: '联网', permissions: { network: { enabled: true } } } });
    connection.emit({ id: 'a4', method: 'execCommandApproval', params: {} });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(asked).toEqual([
      { kind: 'command', command: 'git push origin fix/login', cwd: '/work', reason: '需要推送分支', detail: null },
      { kind: 'file', command: null, cwd: null, reason: '写入工作区外', detail: '/etc' },
      { kind: 'permissions', command: null, cwd: '/work', reason: '联网', detail: '{"network":{"enabled":true}}' },
    ]);
    expect(connection.sent).toEqual([
      { id: 'a4', result: { decision: { denied: { rejection: 'policy_denied' } } } },
      { id: 'a1', result: { decision: 'accept' } },
      { id: 'a2', result: { decision: 'decline' } },
      { id: 'a3', result: { permissions: { network: { enabled: true } }, scope: 'turn' } },
    ]);
  });

  it('declines when the approver fails', async () => {
    const connection = new FakeConnection();
    new AppServerProtocolClient(connection, { gatewayServer: 'gateway', enabledTools: [], sandbox: 'workspace-write', approve: async () => { throw new Error('card failed'); } });
    connection.emit({ id: 'a1', method: 'item/commandExecution/requestApproval', params: { threadId: 't', turnId: 'u', itemId: 'i', command: 'rm -rf build' } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(connection.sent).toEqual([{ id: 'a1', result: { decision: 'decline' } }]);
  });

  it('in the open (full environment) contract, records calls to other MCP servers and unknown items instead of failing', async () => {
    const connection = new FakeConnection();
    const open = new AppServerProtocolClient(connection, { gatewayServer: 'gateway', enabledTools: [], sandbox: 'workspace-write', strict: false });
    const completed = open.waitForTurn('thread-1', 'turn-1', 1_000);
    for (const item of [
      { id: 'i1', type: 'mcpToolCall', server: 'figma', tool: 'get_file', status: 'completed' },
      { id: 'i2', type: 'webSearch', query: 'x' },
      { id: 'i3', type: 'agentMessage', text: '完成' },
    ]) connection.emit({ method: 'item/completed', params: { threadId: 'thread-1', turnId: 'turn-1', item } });
    connection.emit({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'turn-1', status: 'completed', items: [] } } });
    const result = await completed;
    expect(result.agentMessage).toBe('完成');
    expect(result.events.flatMap((event) => event.itemType ?? [])).toEqual(['mcpToolCall', 'webSearch', 'agentMessage']);
  });

  it('fails closed on malformed JSON-RPC messages', async () => {
    const state = client();
    const wait = state.client.waitForTurn('thread-1', 'turn-1', 1_000);
    state.connection.emit('not-an-object');
    await expect(wait).rejects.toThrow(/invalid app-server message/u);
  });

  it('closes the underlying stdin transport', async () => {
    const state = client();
    await state.client.close();
    expect(state.connection.closeCalls).toBe(1);
  });
});
