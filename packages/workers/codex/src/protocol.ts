export type JsonObject = Record<string, unknown>;
type RequestId = number | string;

export interface AppServerConnection {
  send(message: JsonObject): void;
  onMessage(listener: (message: unknown) => void): void;
  onClose(listener: (error: Error) => void): void;
  close(): Promise<void>;
}

export interface SafeCodexEvent {
  method: string;
  itemType?: string;
  status?: string;
  server?: string;
  tool?: string;
}

export interface CodexTurnCompletion {
  status: string;
  agentMessage: string | null;
  errorKind: string | null;
  /** The failure's own words, single-line, URLs removed, at most 300 characters; for the local log only. */
  errorDetail?: string;
  events: SafeCodexEvent[];
}

interface PendingRequest {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface TurnWaiter {
  resolve(value: CodexTurnCompletion): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

const PASSIVE_ITEM_TYPES = new Set([
  'userMessage',
  'agentMessage',
  'plan',
  'reasoning',
  'contextCompaction',
  'todoList',
  'error',
]);

/** Local execution inside the task sandbox; bounded by Seatbelt and Codex's own sandbox mode. */
const LOCAL_ITEM_TYPES = new Set(['commandExecution', 'fileChange']);

const SAFE_CODEX_ERROR_KINDS = new Set([
  'contextWindowExceeded',
  'sessionBudgetExceeded',
  'usageLimitExceeded',
  'rateLimitExceeded',
  'flexUnavailable',
  'serverOverloaded',
  'cyberPolicy',
  'misalignmentPolicyViolation',
  'tooManyDenials',
  'internalServerError',
  'unauthorized',
  'badRequest',
  'threadRollbackFailed',
  'sandboxError',
  'other',
]);
const SAFE_CODEX_ERROR_OBJECT_KINDS = new Set([
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts',
  'activeTurnNotSteerable',
]);

/** A server or tool name fit for an error message and the local log: short, plain characters only. */
function safeName(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '?';
  return value.replace(/[^A-Za-z0-9_.-]/gu, '_').slice(0, 64);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function turnKey(threadId: string, turnId: string): string {
  return `${threadId}\0${turnId}`;
}

function responseId(value: unknown): RequestId | undefined {
  return typeof value === 'string' || typeof value === 'number'
    ? value
    : undefined;
}

function classifyUnstructuredTurnError(error: JsonObject): string {
  const message = typeof error.message === 'string'
    ? error.message.toLocaleLowerCase('en-US').slice(0, 4_000)
    : '';
  if (/\bmcp\b|model context protocol/u.test(message)) return 'mcpFailure';
  if (/proxy|connect|network|\bdns\b|\btls\b|\bhttp/u.test(message)) {
    return 'networkFailure';
  }
  if (/auth|login|credential|unauthor/u.test(message)) {
    return 'authenticationFailure';
  }
  if (/sandbox|seatbelt|permission denied/u.test(message)) {
    return 'sandboxFailure';
  }
  if (/schema|structured output|invalid json/u.test(message)) {
    return 'outputSchemaFailure';
  }
  if (/model|provider/u.test(message)) return 'modelFailure';
  return 'other';
}

function safeTurnErrorKind(turn: JsonObject): string | null {
  if (!isObject(turn.error)) return null;
  const fallback = classifyUnstructuredTurnError(turn.error);
  const info = turn.error.codexErrorInfo;
  if (typeof info === 'string') {
    if (info === 'other') return fallback;
    return SAFE_CODEX_ERROR_KINDS.has(info) ? info : fallback;
  }
  if (isObject(info)) {
    const key = Object.keys(info).find((candidate) =>
      SAFE_CODEX_ERROR_OBJECT_KINDS.has(candidate),
    );
    return key ?? fallback;
  }
  return fallback;
}

function turnErrorDetail(turn: JsonObject): string | null {
  if (!isObject(turn.error)) return null;
  const parts = [turn.error.message, turn.error.additionalDetails]
    .filter((part): part is string => typeof part === 'string')
    .map((part) => part.replace(/"?https?:\/\/[^\s"]+"?/gu, '<url>').replace(/\s+/gu, ' ').trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return null;
  return [...parts.join(' · ')].slice(0, 300).join('');
}

/** What Codex asks to do beyond its sandbox; the command and reason are Codex's own words (untrusted). */
export interface CodexApprovalRequest {
  kind: 'command' | 'file' | 'permissions';
  command: string | null;
  cwd: string | null;
  reason: string | null;
  /** For file writes the extra root asked for; for permissions the requested profile as JSON. */
  detail: string | null;
}

export interface AppServerContract {
  gatewayServer: string;
  enabledTools: readonly string[];
  sandbox: 'read-only' | 'workspace-write';
  /**
   * False for a full-environment run: calls to the owner's own MCP servers and
   * item types this client does not know are recorded instead of failing the run.
   */
  strict?: boolean;
  /** Decides Codex's approval requests (the owner, through a card); without it every request is declined. */
  approve?: (request: CodexApprovalRequest) => Promise<boolean>;
  /** `on-request` lets Codex ask (full environment); `never` (default) keeps it inside its sandbox. */
  approvalPolicy?: 'never' | 'on-request';
}

const text = (value: unknown, max: number): string | null => (typeof value === 'string' && value.length > 0 ? [...value].slice(0, max).join('') : null);

export class AppServerProtocolClient {
  private nextRequestId = 1;
  private fatalError: Error | undefined;
  private readonly pending = new Map<RequestId, PendingRequest>();
  private readonly waiters = new Map<string, TurnWaiter>();
  private readonly completions = new Map<string, CodexTurnCompletion>();
  private readonly events = new Map<string, SafeCodexEvent[]>();
  private readonly agentMessages = new Map<string, string>();
  private readonly enabledTools: ReadonlySet<string>;
  private readonly connection: AppServerConnection;
  private readonly contract: AppServerContract;

  constructor(connection: AppServerConnection, contract: AppServerContract) {
    this.connection = connection;
    this.contract = contract;
    this.enabledTools = new Set(contract.enabledTools);
    connection.onMessage((message) => this.handleMessage(message));
    connection.onClose((error) => this.failAll(error));
  }

  async initialize(timeoutMs: number): Promise<void> {
    await this.request(
      'initialize',
      {
        clientInfo: {
          name: 'im_jarvis',
          title: 'IM Jarvis',
          version: '0.0.0',
        },
        capabilities: {
          experimentalApi: false,
          requestAttestation: false,
        },
      },
      timeoutMs,
    );
    this.connection.send({ method: 'initialized', params: {} });
  }

  async startThread(cwd: string, timeoutMs: number): Promise<string> {
    const result = await this.request(
      'thread/start',
      {
        approvalPolicy: this.contract.approvalPolicy ?? 'never',
        approvalsReviewer: 'user',
        cwd,
        ephemeral: true,
        sandbox: this.contract.sandbox,
      },
      timeoutMs,
    );
    if (
      !isObject(result) ||
      !isObject(result.thread) ||
      typeof result.thread.id !== 'string'
    ) {
      throw new Error('invalid app-server thread/start response');
    }
    return result.thread.id;
  }

  /** A new, ephemeral thread carrying another thread's history (the owner's own session stays untouched). */
  async forkThread(threadId: string, cwd: string, timeoutMs: number): Promise<string> {
    const result = await this.request(
      'thread/fork',
      {
        approvalPolicy: this.contract.approvalPolicy ?? 'never',
        approvalsReviewer: 'user',
        cwd,
        ephemeral: true,
        sandbox: this.contract.sandbox,
        threadId,
      },
      timeoutMs,
    );
    if (!isObject(result) || !isObject(result.thread) || typeof result.thread.id !== 'string') {
      throw new Error('invalid app-server thread/fork response');
    }
    return result.thread.id;
  }

  async resumeThread(
    threadId: string,
    cwd: string,
    timeoutMs: number,
  ): Promise<string> {
    const result = await this.request(
      'thread/resume',
      {
        approvalPolicy: this.contract.approvalPolicy ?? 'never',
        approvalsReviewer: 'user',
        cwd,
        sandbox: this.contract.sandbox,
        threadId,
      },
      timeoutMs,
    );
    if (
      !isObject(result) ||
      !isObject(result.thread) ||
      typeof result.thread.id !== 'string'
    ) {
      throw new Error('invalid app-server thread/resume response');
    }
    return result.thread.id;
  }

  async startTurn(
    threadId: string,
    prompt: string,
    outputSchema: JsonObject,
    timeoutMs: number,
  ): Promise<string> {
    const result = await this.request(
      'turn/start',
      {
        threadId,
        input: [{ type: 'text', text: prompt, text_elements: [] }],
        outputSchema,
      },
      timeoutMs,
    );
    if (
      !isObject(result) ||
      !isObject(result.turn) ||
      typeof result.turn.id !== 'string'
    ) {
      throw new Error('invalid app-server turn/start response');
    }
    return result.turn.id;
  }

  async interruptTurn(
    threadId: string,
    turnId: string,
    timeoutMs: number,
  ): Promise<void> {
    await this.request('turn/interrupt', { threadId, turnId }, timeoutMs);
  }

  waitForTurn(
    threadId: string,
    turnId: string,
    timeoutMs: number,
  ): Promise<CodexTurnCompletion> {
    if (this.fatalError !== undefined) return Promise.reject(this.fatalError);
    const key = turnKey(threadId, turnId);
    const existing = this.completions.get(key);
    if (existing !== undefined) return Promise.resolve(existing);
    if (this.waiters.has(key)) {
      return Promise.reject(new Error('turn waiter already exists'));
    }
    return new Promise((resolve, reject) => {
      const waiter: TurnWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.delete(key);
          reject(new Error('timed out waiting for turn/completed'));
        }, timeoutMs),
      };
      this.waiters.set(key, waiter);
    });
  }

  async close(): Promise<void> {
    await this.connection.close();
  }

  private request(
    method: string,
    params: JsonObject,
    timeoutMs: number,
  ): Promise<unknown> {
    if (this.fatalError !== undefined) return Promise.reject(this.fatalError);
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    return new Promise((resolve, reject) => {
      const pending: PendingRequest = {
        method,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`app-server request timed out: ${method}`));
        }, timeoutMs),
      };
      this.pending.set(id, pending);
      try {
        this.connection.send({ id, method, params });
      } catch {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        reject(new Error(`app-server request failed: ${method}`));
      }
    });
  }

  private handleMessage(value: unknown): void {
    if (!isObject(value)) {
      this.failAll(new Error('invalid app-server message'));
      return;
    }
    const id = responseId(value.id);
    const method = typeof value.method === 'string' ? value.method : undefined;
    if (id !== undefined && method !== undefined) {
      this.handleServerRequest(id, method, isObject(value.params) ? value.params : {});
      return;
    }
    if (id !== undefined) {
      const pending = this.pending.get(id);
      if (pending === undefined) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (value.error !== undefined) {
        const message = isObject(value.error) && typeof value.error.message === 'string'
          ? [...value.error.message.replace(/"?https?:\/\/[^\s"]+"?/gu, '<url>').replace(/\s+/gu, ' ').trim()].slice(0, 200).join('')
          : '';
        pending.reject(
          new Error(`app-server request returned an error: ${pending.method}${message === '' ? '' : ` (${message})`}`),
        );
      } else {
        pending.resolve(value.result);
      }
      return;
    }
    if (method === undefined || !isObject(value.params)) {
      this.failAll(new Error('invalid app-server message'));
      return;
    }
    if (method === 'item/started' || method === 'item/completed') {
      this.handleItem(method, value.params);
      return;
    }
    if (method === 'turn/completed') {
      this.handleTurnCompleted(value.params);
    }
  }

  private handleServerRequest(id: RequestId, method: string, params: JsonObject): void {
    const approve = this.contract.approve;
    if (approve !== undefined && (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval' || method === 'item/permissions/requestApproval')) {
      const request: CodexApprovalRequest = method === 'item/commandExecution/requestApproval'
        ? { kind: 'command', command: text(params.command, 2_000), cwd: text(params.cwd, 500), reason: text(params.reason, 500), detail: null }
        : method === 'item/fileChange/requestApproval'
          ? { kind: 'file', command: null, cwd: null, reason: text(params.reason, 500), detail: text(params.grantRoot, 500) }
          : { kind: 'permissions', command: null, cwd: text(params.cwd, 500), reason: text(params.reason, 500), detail: isObject(params.permissions) ? [...JSON.stringify(params.permissions)].slice(0, 500).join('') : null };
      void approve(request).catch(() => false).then((approved) => {
        if (method === 'item/permissions/requestApproval') {
          this.connection.send({ id, result: { permissions: approved && isObject(params.permissions) ? params.permissions : {}, scope: 'turn' } });
        } else {
          this.connection.send({ id, result: { decision: approved ? 'accept' : 'decline' } });
        }
      });
      return;
    }
    if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
    ) {
      this.connection.send({ id, result: { decision: 'decline' } });
      return;
    }
    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      this.connection.send({
        id,
        result: {
          decision: { denied: { rejection: 'policy_denied' } },
        },
      });
      return;
    }
    if (method === 'item/permissions/requestApproval') {
      this.connection.send({
        id,
        result: { permissions: {}, scope: 'turn' },
      });
      return;
    }
    this.connection.send({
      id,
      error: { code: -32_601, message: 'unsupported request' },
    });
    this.failAll(new Error('app-server requested an unsupported local tool'));
  }

  private handleItem(method: string, params: JsonObject): void {
    const threadId = params.threadId;
    const turnId = params.turnId;
    const item = params.item;
    if (
      typeof threadId !== 'string' ||
      typeof turnId !== 'string' ||
      !isObject(item) ||
      typeof item.type !== 'string'
    ) {
      this.failAll(new Error('invalid app-server item notification'));
      return;
    }
    const key = turnKey(threadId, turnId);
    let safe: SafeCodexEvent;
    if (item.type === 'mcpToolCall') {
      const server = safeName(item.server);
      const tool = safeName(item.tool);
      // Another MCP server means the config was bypassed: stop. Names only, for diagnosis.
      // A full-environment run uses the owner's own Codex setup, so its servers are fine there.
      const strict = this.contract.strict !== false;
      if (!strict && item.server !== this.contract.gatewayServer) {
        safe = { method, itemType: item.type, ...(typeof item.status === 'string' ? { status: item.status } : {}), server, tool };
      } else if (item.server !== this.contract.gatewayServer || typeof item.tool !== 'string' || typeof item.status !== 'string') {
        this.failAll(new Error(`gateway MCP contract violation (server: ${server}, tool: ${tool})`));
        return;
      } else {
        // A gateway tool that is not enabled cannot run (Codex is configured with the
        // enabled list): note the refused call and let the turn go on.
        safe = {
          method,
          itemType: item.type,
          status: this.enabledTools.has(item.tool) ? item.status : 'refused',
          server: item.server,
          tool: item.tool,
        };
      }
    } else if (LOCAL_ITEM_TYPES.has(item.type)) {
      safe = { method, itemType: item.type, ...(typeof item.status === 'string' ? { status: item.status } : {}) };
    } else if (PASSIVE_ITEM_TYPES.has(item.type)) {
      safe = { method, itemType: item.type };
      if (item.type === 'agentMessage' && typeof item.text === 'string') {
        this.agentMessages.set(key, item.text);
      }
    } else if (this.contract.strict === false) {
      safe = { method, itemType: safeName(item.type) };
    } else {
      this.failAll(new Error(`Codex local tool contract violation: ${safeName(item.type)}`));
      return;
    }
    const events = this.events.get(key) ?? [];
    events.push(safe);
    this.events.set(key, events);
  }

  private handleTurnCompleted(params: JsonObject): void {
    const threadId = params.threadId;
    const turn = params.turn;
    if (
      typeof threadId !== 'string' ||
      !isObject(turn) ||
      typeof turn.id !== 'string' ||
      typeof turn.status !== 'string'
    ) {
      this.failAll(new Error('invalid turn/completed notification'));
      return;
    }
    const key = turnKey(threadId, turn.id);
    if (Array.isArray(turn.items)) {
      for (const item of turn.items) {
        this.handleItem('item/completed', {
          threadId,
          turnId: turn.id,
          item,
        });
        if (this.fatalError !== undefined) return;
      }
    }
    const events = this.events.get(key) ?? [];
    events.push({ method: 'turn/completed', status: turn.status });
    const completion: CodexTurnCompletion = {
      status: turn.status,
      agentMessage: this.agentMessages.get(key) ?? null,
      errorKind: safeTurnErrorKind(turn),
      events,
    };
    const detail = turnErrorDetail(turn);
    if (detail !== null) completion.errorDetail = detail;
    this.completions.set(key, completion);
    const waiter = this.waiters.get(key);
    if (waiter !== undefined) {
      this.waiters.delete(key);
      clearTimeout(waiter.timer);
      waiter.resolve(completion);
    }
  }

  private failAll(error: Error): void {
    if (this.fatalError === undefined) this.fatalError = error;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.waiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.waiters.clear();
  }
}
