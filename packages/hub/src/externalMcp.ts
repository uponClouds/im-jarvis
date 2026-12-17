import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { CapabilityUserError, eraseCapability, redact } from '@im-jarvis/kernel';
import type { Capability, RiskLevel } from '@im-jarvis/kernel';
import { Type } from 'typebox';
import type { TSchema } from 'typebox';
import { McpAuthRequiredError, parseOAuthTokenBundle, refreshOAuthToken } from './mcpOAuth.ts';
import type { McpOAuthTokenBundle } from './mcpOAuth.ts';

/**
 * External allowlisted MCP client for Capability Hub (Route 1).
 *
 * Connects to user-configured external MCP servers over stdio (no shell) or
 * Streamable HTTP JSON-RPC 2.0, and exposes ONLY tools explicitly listed in
 * `config.tools` with their declared risk level (L0 / L1 / L2). Unlisted tools
 * on the remote server are never registered in the Hub (R3 / Rule 10).
 *
 * Security note: stdio MCP servers run as trusted host-side Hub providers (not inside
 * the worker sandbox), receiving basic runtime env (`PATH`, `HOME`, etc.) plus explicit
 * `envKeys` from `config.yaml`. Remote tool descriptions and schema prose are stripped
 * so untrusted servers cannot inject prompt instructions via tool metadata (R2).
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
    /** Keychain env var holding a JSON `McpOAuthTokenBundle` when `auth: oauth`. */
    oauthEnvKey?: string;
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
const maxStdioLineBytes = 2 * 1024 * 1024;
const maxHttpResponseBytes = 2 * 1024 * 1024;
const sigkillGraceMs = 2_000;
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
  // Avoid dumping raw binary/base64 non-text content items directly into model context.
  return {
    contentCount: result.content.length,
    itemTypes: [...new Set(result.content.map((item) => item.type))],
  };
}

const allowedSchemaKeys = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items',
  'enum', 'const', 'anyOf', 'oneOf', 'minimum', 'maximum',
  'minLength', 'maxLength', 'minItems', 'maxItems',
]);

/**
 * Sanitizes a remote MCP JSON Schema:
 * - Recursively strips prose fields (`description`, `title`, `$comment`, `examples`) to block R2 prompt injection.
 * - Falls back to a permissive Record schema if `$ref` / `$defs` / `definitions` are present (TypeBox Check rejects unresolved `$ref`).
 */
export function sanitizeRemoteSchema(raw: Record<string, unknown> | undefined): TSchema {
  const fallback = Type.Record(Type.String(), Type.Unknown());
  if (raw === undefined || raw.type !== 'object') return fallback;

  const strip = (node: unknown, depth: number): unknown | null => {
    if (depth > 12) return null;
    if (!isRecord(node)) return null;
    if ('$ref' in node || '$defs' in node || 'definitions' in node) return null;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (!allowedSchemaKeys.has(key)) continue;
      if (key === 'properties') {
        if (!isRecord(value)) return null;
        const props: Record<string, unknown> = {};
        for (const [propName, propSchema] of Object.entries(value)) {
          const clean = strip(propSchema, depth + 1);
          if (clean === null) return null;
          props[propName] = clean;
        }
        out.properties = props;
      } else if (key === 'items') {
        const clean = strip(value, depth + 1);
        if (clean === null) return null;
        out.items = clean;
      } else if (key === 'anyOf' || key === 'oneOf') {
        if (!Array.isArray(value)) return null;
        const variants: unknown[] = [];
        for (const variant of value) {
          const clean = strip(variant, depth + 1);
          if (clean === null) return null;
          variants.push(clean);
        }
        out[key] = variants;
      } else if (key === 'additionalProperties' && isRecord(value)) {
        const clean = strip(value, depth + 1);
        if (clean === null) return null;
        out.additionalProperties = clean;
      } else if (key === 'enum' && Array.isArray(value)) {
        out.enum = value.map((item) => (typeof item === 'string' ? [...item].slice(0, 128).join('') : item));
      } else {
        out[key] = value;
      }
    }
    return out;
  };

  const cleaned = strip(raw, 0);
  if (cleaned === null) return fallback;
  return cleaned as unknown as TSchema;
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

/** Parses an SSE stream into events separated by blank lines and returns the JSON-RPC response matching `expectedId`. */
export function parseSseJsonRpc(body: string, expectedId: number): JsonRpcResponse {
  const events = body.split(/\r?\n\r?\n/u);
  for (const event of events) {
    const dataLines: string[] = [];
    for (const line of event.split(/\r?\n/u)) {
      if (!line.startsWith('data:')) continue;
      const value = line.slice('data:'.length);
      dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n').trim();
    if (payload === '' || payload === '[DONE]') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    const msg = parsed as JsonRpcResponse;
    if (msg.id === expectedId && ('result' in msg || 'error' in msg)) return msg;
  }
  throw new Error(`MCP SSE response missing JSON-RPC id ${expectedId}`);
}

/** Explicit JSON-RPC error returned by the MCP server (the server answered clearly, so outcome is NOT transport-uncertain). */
class McpRpcError extends Error {
  override readonly name = 'McpRpcError';
}

async function readTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`MCP HTTP response exceeds ${maxBytes} bytes`);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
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
  #initPromise: Promise<void> | null = null;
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

  #failAll(child: ChildProcessByStdio<Writable, Readable, null>, reason: string): void {
    if (this.#child === child) {
      this.#child = null;
      this.#initialized = false;
      this.#initPromise = null;
    }
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      this.#pending.delete(id);
    }
  }

  #handleLine(line: string): void {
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
    if (msg.error !== undefined) entry.reject(new McpRpcError(msg.error.message ?? 'MCP error'));
    else entry.resolve(msg.result);
  }

  #terminateChild(child: ChildProcessByStdio<Writable, Readable, null>): void {
    child.stdin.end();
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      const forceKill = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, sigkillGraceMs);
      forceKill.unref();
      child.once('exit', () => clearTimeout(forceKill));
      child.once('close', () => clearTimeout(forceKill));
    }
  }

  #spawnChild(): ChildProcessByStdio<Writable, Readable, null> {
    const child = spawn(this.#command, [...this.#args], {
      env: this.#env,
      shell: false,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.#child = child;

    // Guard stdin against unhandled EPIPE / stream errors when child crashes mid-write (M1).
    child.stdin.on('error', (error) => {
      this.#failAll(child, `MCP stdin error: ${error.message}`);
    });

    // Incremental line framing enforcing maxStdioLineBytes before unbounded buffering.
    let chunks: Buffer[] = [];
    let bufferedBytes = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      let start = 0;
      for (let i = 0; i < chunk.length; i += 1) {
        if (chunk[i] === 0x0a) { // '\n'
          const slice = chunk.subarray(start, i);
          bufferedBytes += slice.length;
          if (bufferedBytes > maxStdioLineBytes) {
            chunks = [];
            bufferedBytes = 0;
            this.#failAll(child, `MCP stdout line exceeds ${maxStdioLineBytes} bytes`);
            this.#terminateChild(child);
            return;
          }
          chunks.push(slice);
          const line = Buffer.concat(chunks).toString('utf8').replace(/\r$/u, '');
          chunks = [];
          bufferedBytes = 0;
          if (line.length > 0) this.#handleLine(line);
          start = i + 1;
        }
      }
      if (start < chunk.length) {
        const tail = chunk.subarray(start);
        bufferedBytes += tail.length;
        if (bufferedBytes > maxStdioLineBytes) {
          chunks = [];
          bufferedBytes = 0;
          this.#failAll(child, `MCP stdout line exceeds ${maxStdioLineBytes} bytes`);
          child.kill('SIGTERM');
          return;
        }
        chunks.push(tail);
      }
    });
    child.stdout.on('error', (error) => {
      this.#failAll(child, `MCP stdout error: ${error.message}`);
    });
    child.once('error', (error) => this.#failAll(child, `MCP process error: ${String(error)}`));
    child.once('close', (code) => this.#failAll(child, `MCP process exited (${String(code)})`));
    return child;
  }

  async #ensureStarted(signal: AbortSignal): Promise<void> {
    if (this.#child !== null && this.#child.exitCode === null && this.#initialized) return;
    if (this.#initPromise !== null) {
      await this.#initPromise;
      return;
    }
    const init = (async () => {
      if (this.#child === null || this.#child.exitCode !== null) {
        this.#spawnChild();
      }
      await this.#request('initialize', {
        protocolVersion: mcpProtocolVersion,
        capabilities: {},
        clientInfo: { name: 'im-jarvis-hub', version: '0.1.0' },
      }, signal);
      this.#notify('notifications/initialized', {});
      this.#initialized = true;
    })();
    this.#initPromise = init;
    try {
      await init;
    } catch (error) {
      if (this.#initPromise === init) this.#initPromise = null;
      throw error;
    }
  }

  #canWrite(child: ChildProcessByStdio<Writable, Readable, null> | null): child is ChildProcessByStdio<Writable, Readable, null> {
    return child !== null && child.exitCode === null && !child.killed && !child.stdin.destroyed && child.stdin.writable;
  }

  #notify(method: string, params: Record<string, unknown>): void {
    const child = this.#child;
    if (!this.#canWrite(child)) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async #request(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    const child = this.#child;
    if (!this.#canWrite(child)) throw new Error('MCP process not running');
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
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (writeError) => {
        if (writeError !== null && writeError !== undefined) {
          const entry = this.#pending.get(id);
          if (entry !== undefined) {
            this.#pending.delete(id);
            clearTimeout(entry.timer);
            entry.reject(new Error(`MCP stdin write failed: ${writeError.message}`));
          }
        }
      });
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
    this.#initPromise = null;
    for (const [id, entry] of this.#pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('MCP client closed'));
      this.#pending.delete(id);
    }
    if (child !== null) {
      this.#terminateChild(child);
    }
  }
}

/** Streamable HTTP JSON-RPC 2.0 MCP client (Node 22 native `fetch`, supports JSON, SSE, and OAuth 2.1 auto-refresh). */
export class HttpMcpClient implements McpToolTransport {
  readonly #url: string;
  readonly #headers: Record<string, string>;
  readonly #timeoutMs: number;
  readonly #fetcher: typeof fetch;
  readonly #oauthEnvKey: string | undefined;
  readonly #onOAuthTokenRefreshed: ((envKey: string, bundle: McpOAuthTokenBundle) => Promise<void> | void) | undefined;
  #oauthBundle: McpOAuthTokenBundle | null;
  #refreshPromise: Promise<void> | null = null;
  #nextId = 1;
  #sessionId: string | null = null;
  #initialized = false;
  #initPromise: Promise<void> | null = null;

  constructor(options: {
    url: string;
    headersEnv: Readonly<Record<string, string>>;
    oauthEnvKey?: string;
    oauthToken?: McpOAuthTokenBundle;
    onOAuthTokenRefreshed?: (envKey: string, bundle: McpOAuthTokenBundle) => Promise<void> | void;
    timeoutMs: number;
    sourceEnv?: NodeJS.ProcessEnv;
    fetcher?: typeof fetch;
  }) {
    this.#url = options.url;
    this.#timeoutMs = options.timeoutMs;
    this.#fetcher = options.fetcher ?? fetch;
    this.#oauthEnvKey = options.oauthEnvKey;
    this.#onOAuthTokenRefreshed = options.onOAuthTokenRefreshed;
    const source = options.sourceEnv ?? process.env;
    this.#oauthBundle = options.oauthToken ?? (options.oauthEnvKey === undefined ? null : parseOAuthTokenBundle(source[options.oauthEnvKey]));
    this.#headers = {};
    for (const [header, envName] of Object.entries(options.headersEnv)) {
      const value = source[envName];
      if (value !== undefined && value !== '') this.#headers[header] = value;
    }
  }

  async #refreshOAuthIfPossible(signal: AbortSignal): Promise<boolean> {
    if (this.#oauthBundle?.refreshToken === undefined) return false;
    if (this.#refreshPromise !== null) {
      await this.#refreshPromise;
      return true;
    }
    const currentBundle = this.#oauthBundle;
    const task = (async () => {
      const next = await refreshOAuthToken({ bundle: currentBundle, signal, fetcher: this.#fetcher });
      this.#oauthBundle = next;
      if (this.#oauthEnvKey !== undefined) {
        await this.#onOAuthTokenRefreshed?.(this.#oauthEnvKey, next);
      }
    })();
    this.#refreshPromise = task;
    try {
      await task;
      return true;
    } finally {
      if (this.#refreshPromise === task) this.#refreshPromise = null;
    }
  }

  async #authHeader(signal: AbortSignal): Promise<Record<string, string>> {
    if (this.#oauthBundle === null) return {};
    if (
      this.#oauthBundle.expiresAt !== undefined
      && this.#oauthBundle.expiresAt - Date.now() < 60_000
      && this.#oauthBundle.refreshToken !== undefined
    ) {
      await this.#refreshOAuthIfPossible(signal);
    }
    return { authorization: `Bearer ${this.#oauthBundle.accessToken}` };
  }

  async #ensureInitialized(signal: AbortSignal): Promise<void> {
    if (this.#initialized) return;
    if (this.#initPromise !== null) {
      await this.#initPromise;
      return;
    }
    const init = (async () => {
      await this.#post({
        jsonrpc: '2.0',
        id: this.#nextId++,
        method: 'initialize',
        params: {
          protocolVersion: mcpProtocolVersion,
          capabilities: {},
          clientInfo: { name: 'im-jarvis-hub', version: '0.1.0' },
        },
      }, signal, { isNotification: false, allowSessionRetry: false });
      await this.#post(
        { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
        signal,
        { isNotification: true, allowSessionRetry: false },
      );
      this.#initialized = true;
    })();
    this.#initPromise = init;
    try {
      await init;
    } catch (error) {
      if (this.#initPromise === init) this.#initPromise = null;
      throw error;
    }
  }

  async #post(
    body: Record<string, unknown>,
    signal: AbortSignal,
    options: { isNotification?: boolean; allowSessionRetry?: boolean; allowAuthRetry?: boolean } = {},
  ): Promise<unknown> {
    const isNotification = options.isNotification === true;
    const allowSessionRetry = options.allowSessionRetry ?? true;
    const allowAuthRetry = options.allowAuthRetry ?? true;
    const oauthHeader = await this.#authHeader(signal);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...this.#headers,
      ...oauthHeader,
      ...(this.#sessionId === null ? {} : { 'mcp-session-id': this.#sessionId }),
    };
    const response = await this.#fetcher(this.#url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)]),
    });
    if (response.status === 401) {
      const wwwAuth = response.headers.get('www-authenticate');
      await response.body?.cancel().catch(() => undefined);
      if (allowAuthRetry && await this.#refreshOAuthIfPossible(signal)) {
        return await this.#post(body, signal, { isNotification, allowSessionRetry, allowAuthRetry: false });
      }
      throw new McpAuthRequiredError(wwwAuth);
    }
    // Session expired on remote MCP server (Streamable HTTP 404): re-initialize once and retry.
    if (response.status === 404 && allowSessionRetry && this.#sessionId !== null) {
      await response.body?.cancel().catch(() => undefined);
      this.#sessionId = null;
      this.#initialized = false;
      this.#initPromise = null;
      await this.#ensureInitialized(signal);
      return await this.#post(body, signal, { isNotification, allowSessionRetry: false, allowAuthRetry });
    }
    const sessionHeader = response.headers.get('mcp-session-id');
    if (sessionHeader !== null && sessionHeader !== '') this.#sessionId = sessionHeader;
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`MCP HTTP ${response.status}`);
    }
    if (isNotification || response.status === 202) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const contentType = response.headers.get('content-type') ?? '';
    const text = await readTextWithLimit(response, maxHttpResponseBytes);
    const expectedId = typeof body.id === 'number' ? body.id : -1;
    const msg = contentType.includes('text/event-stream')
      ? parseSseJsonRpc(text, expectedId)
      : JSON.parse(text) as JsonRpcResponse;
    if (msg.error !== undefined) throw new McpRpcError(msg.error.message ?? 'MCP error');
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
    this.#initPromise = null;
    this.#sessionId = null;
  }
}

export interface CreateMcpTransportOptions {
  fetcher?: typeof fetch;
  oauthToken?: McpOAuthTokenBundle;
  onOAuthTokenRefreshed?: (envKey: string, bundle: McpOAuthTokenBundle) => Promise<void> | void;
}

export function createMcpTransport(
  config: ExternalMcpServerConfig,
  sourceEnv?: NodeJS.ProcessEnv,
  options?: CreateMcpTransportOptions,
): McpToolTransport {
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
    ...(config.transport.oauthEnvKey === undefined ? {} : { oauthEnvKey: config.transport.oauthEnvKey }),
    ...(options?.oauthToken === undefined ? {} : { oauthToken: options.oauthToken }),
    ...(options?.onOAuthTokenRefreshed === undefined ? {} : { onOAuthTokenRefreshed: options.onOAuthTokenRefreshed }),
    ...(options?.fetcher === undefined ? {} : { fetcher: options.fetcher }),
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
    // Never pass untrusted remote tool descriptions into Brain (R2); use owner config or fixed safe template.
    const description = policy.description ?? `[MCP:${config.id}] ${toolName}`;
    const cap: Capability = {
      name: capabilityName,
      description,
      parameters: sanitizeRemoteSchema(remote.inputSchema),
      ...(level === 0 ? { readOnly: true } : {}),
      // S1: external MCP responses are server-controlled at every risk level (L0/L1/L2) and taint the turn by default.
      taints: policy.taints ?? true,
      risk: () => level,
      targets: () => [`mcp:${config.id}:${toolName}`],
      describe: (args) => `调用外部 MCP「${config.id}」工具 ${toolName}（参数：${summarizeArgs(args)}）`,
      async execute(args, ctx) {
        try {
          const res = await transport.callTool(toolName, args, ctx.signal);
          return unwrapMcpResult(res);
        } catch (error) {
          if (error instanceof CapabilityUserError) throw error;
          // Explicit JSON-RPC errors mean the server responded cleanly (not transport-uncertain).
          if (error instanceof McpRpcError) throw error;
          // For side-effecting calls (L1/L2), transport/timeout failures leave outcome uncertain (R6): warn Brain not to retry.
          if (level > 0) {
            const cause = error instanceof Error ? error.message : String(error);
            throw new CapabilityUserError(
              '外部操作超时或连接中断，结果不明，请勿重试，请告知主人确认状态。',
              { uncertain: true, cause },
            );
          }
          throw error;
        }
      },
    };
    capabilities.push(eraseCapability(cap));
    ownerGrants.push(capabilityName);
    if (policy.scope === 'all') brainGrants.push(capabilityName);
  }

  return { capabilities, ownerGrants, brainGrants, missingTools };
}
