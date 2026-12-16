import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { createInterface } from 'node:readline';
import { CapabilityUserError, eraseCapability, redact } from '@im-jarvis/kernel';
import type { Capability, RiskLevel } from '@im-jarvis/kernel';
import { Type } from 'typebox';
import type { TSchema } from 'typebox';

/**
 * External allowlisted MCP client for Capability Hub (Route 1).
 *
 * Connects to user-configured external MCP servers over stdio (no shell) or
 * Streamable HTTP JSON-RPC 2.0, and exposes ONLY tools explicitly listed in
 * `config.tools` with their declared risk level (L0 / L1 / L2). Unlisted tools
 * on the remote server are never registered in the Hub (R3 / Rule 10).
 */

export interface ExternalMcpToolPolicy {
  /** Explicit risk level: 0 (read-only), 1 (low-risk write), 2 (owner approval). */
  risk: 0 | 1 | 2;
  /** 'owner' (default) = owner DM only; 'all' = both colleague and owner tasks. */
  scope: 'owner' | 'all';
  /** Whether an L0 read brings untrusted external data into the turn (default true). */
  taints?: boolean;
  description?: string;
}

export type ExternalMcpTransportConfig =
  | {
    transport: 'stdio';
    command: string;
    args: string[];
    /** Allowlisted env var names forwarded from process.env (never leaks unrelated Jarvis keys). */
    envKeys: string[];
  }
  | {
    transport: 'http';
    url: string;
    /** HTTP header name -> env var name holding the secret/value (never logged). */
    headersEnv: Record<string, string>;
  };

export interface ExternalMcpServerConfig {
  id: string;
  transport: ExternalMcpTransportConfig;
  tools: Record<string, ExternalMcpToolPolicy>;
  timeoutMs: number;
}

export interface McpToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolCallResult {
  content: { type: string; text?: string; [key: string]: unknown }[];
  isError?: boolean;
}

export interface McpToolTransport {
  listTools(signal: AbortSignal): Promise<McpToolDefinition[]>;
  callTool(name: string, args: unknown, signal: AbortSignal): Promise<McpToolCallResult>;
  close(): Promise<void>;
}

interface JsonRpcResponse {
  id?: number | string;
  result?: unknown;
  error?: { code?: number; message?: string };
}

const basePassthroughEnv = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR'] as const;
const maxStdioLineChars = 2 * 1024 * 1024;
const mcpProtocolVersion = '2025-06-18';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unwrapMcpResult(result: McpToolCallResult): unknown {
  const texts = result.content
    .filter((item) => item.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text as string);
  const combined = texts.join('\n').trim();
  if (result.isError === true) {
    throw new CapabilityUserError(combined.length > 0 ? combined : 'MCP 工具返回错误');
  }
  if (texts.length === 1 && texts[0] !== undefined) {
    try {
      return JSON.parse(texts[0]) as unknown;
    } catch {
      return texts[0];
    }
  }
  if (texts.length > 1) return combined;
  return result.content;
}

function safeSchema(raw: Record<string, unknown> | undefined): TSchema {
  if (raw !== undefined && raw.type === 'object') {
    return raw as unknown as TSchema;
  }
  return Type.Record(Type.String(), Type.Unknown());
}

function summarizeArgs(args: unknown): string {
  try {
    const safe = String(redact(JSON.stringify(args ?? {})));
    const chars = [...safe];
    return chars.length > 300 ? `${chars.slice(0, 300).join('')}…` : safe;
  } catch {
    return '{}';
  }
}

/** Stdio JSON-RPC 2.0 MCP client (spawns child with `shell: false` and minimal allowlisted env). */
export class StdioMcpClient implements McpToolTransport {
  readonly #command: string;
  readonly #args: readonly string[];
  readonly #env: NodeJS.ProcessEnv;
  readonly #timeoutMs: number;
  #child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  #nextId = 1;
  #initialized = false;
  readonly #pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(options: {
    command: string;
    args: readonly string[];
    envKeys: readonly string[];
    timeoutMs: number;
    sourceEnv?: NodeJS.ProcessEnv;
  }) {
    this.#command = options.command;
    this.#args = [...options.args];
    this.#timeoutMs = options.timeoutMs;
    const source = options.sourceEnv ?? process.env;
    const env: NodeJS.ProcessEnv = {};
    for (const key of basePassthroughEnv) {
      if (source[key] !== undefined) env[key] = source[key];
    }
    for (const key of options.envKeys) {
      if (source[key] !== undefined) env[key] = source[key];
    }
    this.#env = env;
  }

  async #ensureStarted(signal: AbortSignal): Promise<void> {
    if (this.#child !== null && this.#initialized) return;
    if (this.#child === null) {
      const child = spawn(this.#command, [...this.#args], {
        env: this.#env,
        shell: false,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      this.#child = child;
      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('error', () => { /* handled via child exit */ });
      rl.on('line', (line) => {
        if (line.length > maxStdioLineChars) return;
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(line) as JsonRpcResponse;
        } catch {
          return;
        }
        if (typeof msg.id !== 'number') return;
        const entry = this.#pending.get(msg.id);
        if (entry === undefined) return;
        this.#pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error !== undefined) entry.reject(new Error(msg.error.message ?? 'MCP error'));
        else entry.resolve(msg.result);
      });
      const failAll = (reason: string) => {
        if (this.#child === child) {
          this.#child = null;
          this.#initialized = false;
        }
        for (const [id, entry] of this.#pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error(reason));
          this.#pending.delete(id);
        }
      };
      child.once('error', (error) => failAll(`MCP process error: ${String(error)}`));
      child.once('close', (code) => failAll(`MCP process exited (${String(code)})`));
    }
    if (!this.#initialized) {
      await this.#request('initialize', {
        protocolVersion: mcpProtocolVersion,
        capabilities: {},
        clientInfo: { name: 'im-jarvis-hub', version: '0.1.0' },
      }, signal);
      this.#notify('notifications/initialized', {});
      this.#initialized = true;
    }
  }

  #notify(method: string, params: Record<string, unknown>): void {
    if (this.#child === null || this.#child.stdin.destroyed) return;
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async #request(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const child = this.#child;
    if (child === null || child.stdin.destroyed) throw new Error('MCP process not running');
    const id = this.#nextId++;
    return await new Promise<unknown>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('aborted'));
        return;
      }
      const onAbort = () => {
        const entry = this.#pending.get(id);
        if (entry !== undefined) {
          this.#pending.delete(id);
          clearTimeout(entry.timer);
          reject(new Error('aborted'));
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        this.#pending.delete(id);
        reject(new Error(`MCP ${method} timed out`));
      }, this.#timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
        reject: (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
        timer,
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async listTools(signal: AbortSignal): Promise<McpToolDefinition[]> {
    await this.#ensureStarted(signal);
    const res = await this.#request('tools/list', {}, signal);
    const tools = isRecord(res) && Array.isArray(res.tools) ? res.tools : [];
    return tools.filter(isRecord).flatMap((item) => (
      typeof item.name === 'string'
        ? [{
          name: item.name,
          ...(typeof item.description === 'string' ? { description: item.description } : {}),
          ...(isRecord(item.inputSchema) ? { inputSchema: item.inputSchema } : {}),
        }]
        : []
    ));
  }

  async callTool(name: string, args: unknown, signal: AbortSignal): Promise<McpToolCallResult> {
    await this.#ensureStarted(signal);
    const res = await this.#request('tools/call', { name, arguments: isRecord(args) ? args : {} }, signal);
    if (!isRecord(res) || !Array.isArray(res.content)) throw new Error('unexpected MCP tools/call response');
    return {
      content: res.content.filter(isRecord) as McpToolCallResult['content'],
      ...(res.isError === true ? { isError: true } : {}),
    };
  }

  async close(): Promise<void> {
    const child = this.#child;
    this.#child = null;
    this.#initialized = false;
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('MCP client closed'));
      this.#pending.delete(id);
    }
    if (child !== null) {
      child.stdin.end();
      child.kill('SIGTERM');
    }
  }
}

/** Streamable HTTP JSON-RPC 2.0 MCP client (Node 22 native `fetch`, supports JSON and SSE responses). */
export class HttpMcpClient implements McpToolTransport {
  readonly #url: string;
  readonly #headers: Record<string, string>;
  readonly #timeoutMs: number;
  readonly #fetcher: typeof fetch;
  #nextId = 1;
  #sessionId: string | null = null;
  #initialized = false;

  constructor(options: {
    url: string;
    headersEnv: Readonly<Record<string, string>>;
    timeoutMs: number;
    sourceEnv?: NodeJS.ProcessEnv;
    fetcher?: typeof fetch;
  }) {
    this.#url = options.url;
    this.#timeoutMs = options.timeoutMs;
    this.#fetcher = options.fetcher ?? fetch;
    const source = options.sourceEnv ?? process.env;
    this.#headers = {};
    for (const [header, envName] of Object.entries(options.headersEnv)) {
      const value = source[envName];
      if (value !== undefined && value !== '') this.#headers[header] = value;
    }
  }

  async #ensureInitialized(signal: AbortSignal): Promise<void> {
    if (this.#initialized) return;
    await this.#post({
      jsonrpc: '2.0',
      id: this.#nextId++,
      method: 'initialize',
      params: {
        protocolVersion: mcpProtocolVersion,
        capabilities: {},
        clientInfo: { name: 'im-jarvis-hub', version: '0.1.0' },
      },
    }, signal);
    await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, signal, true);
    this.#initialized = true;
  }

  async #post(body: Record<string, unknown>, signal: AbortSignal, isNotification = false): Promise<unknown> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.#headers,
      ...(this.#sessionId === null ? {} : { 'mcp-session-id': this.#sessionId }),
    };
    const response = await this.#fetcher(this.#url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)]),
    });
    const sessionHeader = response.headers.get('mcp-session-id');
    if (sessionHeader !== null && sessionHeader !== '') this.#sessionId = sessionHeader;
    if (!response.ok) throw new Error(`MCP HTTP ${response.status}`);
    if (isNotification || response.status === 202) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const contentType = response.headers.get('content-type') ?? '';
    const text = await response.text();
    let msg: JsonRpcResponse;
    if (contentType.includes('text/event-stream')) {
      const dataLine = text.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('data:')).pop();
      if (dataLine === undefined) throw new Error('empty MCP SSE response');
      msg = JSON.parse(dataLine.slice('data:'.length).trim()) as JsonRpcResponse;
    } else {
      msg = JSON.parse(text) as JsonRpcResponse;
    }
    if (msg.error !== undefined) throw new Error(msg.error.message ?? 'MCP error');
    return msg.result;
  }

  async listTools(signal: AbortSignal): Promise<McpToolDefinition[]> {
    await this.#ensureInitialized(signal);
    const res = await this.#post({ jsonrpc: '2.0', id: this.#nextId++, method: 'tools/list', params: {} }, signal);
    const tools = isRecord(res) && Array.isArray(res.tools) ? res.tools : [];
    return tools.filter(isRecord).flatMap((item) => (
      typeof item.name === 'string'
        ? [{
          name: item.name,
          ...(typeof item.description === 'string' ? { description: item.description } : {}),
          ...(isRecord(item.inputSchema) ? { inputSchema: item.inputSchema } : {}),
        }]
        : []
    ));
  }

  async callTool(name: string, args: unknown, signal: AbortSignal): Promise<McpToolCallResult> {
    await this.#ensureInitialized(signal);
    const res = await this.#post({
      jsonrpc: '2.0',
      id: this.#nextId++,
      method: 'tools/call',
      params: { name, arguments: isRecord(args) ? args : {} },
    }, signal);
    if (!isRecord(res) || !Array.isArray(res.content)) throw new Error('unexpected MCP tools/call response');
    return {
      content: res.content.filter(isRecord) as McpToolCallResult['content'],
      ...(res.isError === true ? { isError: true } : {}),
    };
  }

  async close(): Promise<void> {
    this.#initialized = false;
    this.#sessionId = null;
  }
}

export function createMcpTransport(config: ExternalMcpServerConfig, sourceEnv?: NodeJS.ProcessEnv): McpToolTransport {
  if (config.transport.transport === 'stdio') {
    return new StdioMcpClient({
      command: config.transport.command,
      args: config.transport.args,
      envKeys: config.transport.envKeys,
      timeoutMs: config.timeoutMs,
      ...(sourceEnv === undefined ? {} : { sourceEnv }),
    });
  }
  return new HttpMcpClient({
    url: config.transport.url,
    headersEnv: config.transport.headersEnv,
    timeoutMs: config.timeoutMs,
    ...(sourceEnv === undefined ? {} : { sourceEnv }),
  });
}

export interface LoadedExternalMcp {
  capabilities: Capability[];
  ownerGrants: string[];
  brainGrants: string[];
  missingTools: string[];
}

/**
 * Discovers tools from one external MCP server and wraps ONLY the tools
 * explicitly allowlisted in `config.tools` as Hub Capabilities.
 */
export async function externalMcpCapabilities(
  config: ExternalMcpServerConfig,
  transport: McpToolTransport,
  signal: AbortSignal,
): Promise<LoadedExternalMcp> {
  const remoteTools = await transport.listTools(signal);
  const byName = new Map(remoteTools.map((tool) => [tool.name, tool]));
  const capabilities: Capability[] = [];
  const ownerGrants: string[] = [];
  const brainGrants: string[] = [];
  const missingTools: string[] = [];

  for (const [toolName, policy] of Object.entries(config.tools)) {
    const remote = byName.get(toolName);
    if (remote === undefined) {
      missingTools.push(toolName);
      continue;
    }
    const capabilityName = `mcp.${config.id}.${toolName}`;
    const level: RiskLevel = policy.risk;
    const description = policy.description ?? (remote.description ? `[MCP:${config.id}] ${remote.description}` : `[MCP:${config.id}] ${toolName}`);
    const cap: Capability = {
      name: capabilityName,
      description,
      parameters: safeSchema(remote.inputSchema),
      ...(level === 0 ? { readOnly: true, taints: policy.taints ?? true } : {}),
      risk: () => level,
      targets: () => [`mcp:${config.id}:${toolName}`],
      describe: (args) => `调用外部 MCP「${config.id}」工具 ${toolName}（参数：${summarizeArgs(args)}）`,
      async execute(args, ctx) {
        const res = await transport.callTool(toolName, args, ctx.signal);
        return unwrapMcpResult(res);
      },
    };
    capabilities.push(eraseCapability(cap));
    ownerGrants.push(capabilityName);
    if (policy.scope === 'all') brainGrants.push(capabilityName);
  }

  return { capabilities, ownerGrants, brainGrants, missingTools };
}
