/** A Slack Web API call that Slack answered with `ok: false` (or kept rate-limiting). Only Slack's error code is kept. */
export class SlackApiError extends Error {
  override readonly name = 'SlackApiError';
  readonly code: string;

  constructor(method: string, code: string) {
    super(`slack ${method}: ${code}`);
    this.code = code;
  }
}

export interface SlackApiOptions {
  /** The token for every call (user token for reads and posts, app token for Socket Mode). Never logged. */
  token: string;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
  /** How often to wait out a rate limit before giving up. */
  maxRateLimitRetries?: number;
}

type Params = Record<string, string | number | boolean | undefined>;

/**
 * The Slack Web API over `fetch` (no SDK, DESIGN-SLACK.md 2.4): form-encoded
 * POSTs with a bearer token, `Retry-After` honored on 429, cursor paging.
 */
export class SlackApi {
  readonly #o: SlackApiOptions;

  constructor(options: SlackApiOptions) {
    this.#o = options;
  }

  async call(method: string, params: Params, signal: AbortSignal): Promise<Record<string, unknown>> {
    const fetch = this.#o.fetch ?? globalThis.fetch;
    const sleep = this.#o.sleep ?? (async (ms: number) => await new Promise((resolve) => setTimeout(resolve, ms)));
    const body = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) body.set(key, String(value));
    const retries = this.#o.maxRateLimitRetries ?? 3;
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetch(`https://slack.com/api/${method}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.#o.token}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal,
      });
      if (response.status === 429) {
        if (attempt >= retries) throw new SlackApiError(method, 'ratelimited');
        const seconds = Number(response.headers.get('retry-after') ?? '1');
        await sleep((Number.isFinite(seconds) && seconds > 0 ? seconds : 1) * 1_000);
        continue;
      }
      if (!response.ok) throw new SlackApiError(method, `http_${response.status}`);
      const data = (await response.json()) as Record<string, unknown>;
      if (data.ok !== true) throw new SlackApiError(method, typeof data.error === 'string' ? data.error : 'unknown_error');
      return data;
    }
  }

  /** A file Slack serves only with the token, as base64; only from Slack's own file host. */
  async download(url: string, signal: AbortSignal): Promise<{ mimeType: string; data: string }> {
    const host = new URL(url).hostname;
    if (host !== 'files.slack.com') throw new SlackApiError('download', 'unexpected_host');
    const response = await (this.#o.fetch ?? globalThis.fetch)(url, { headers: { authorization: `Bearer ${this.#o.token}` }, signal });
    if (!response.ok) throw new SlackApiError('download', `http_${response.status}`);
    const mimeType = (response.headers.get('content-type') ?? 'application/octet-stream').split(';')[0] ?? 'application/octet-stream';
    if (!mimeType.startsWith('image/')) throw new SlackApiError('download', 'not_an_image');
    return { mimeType, data: Buffer.from(await response.arrayBuffer()).toString('base64') };
  }

  /**
   * The second step of a file upload: the bytes to the signed URL Slack gave
   * (no token needed), only on Slack's own file host.
   */
  async upload(url: string, data: Buffer, signal: AbortSignal): Promise<void> {
    if (new URL(url).hostname !== 'files.slack.com') throw new SlackApiError('upload', 'unexpected_host');
    const response = await (this.#o.fetch ?? globalThis.fetch)(url, { method: 'POST', body: data, signal });
    if (!response.ok) throw new SlackApiError('upload', `http_${response.status}`);
  }

  /** Every item of a cursor-paged list (`key` names the array in each page). */
  async *paginate(method: string, params: Params, key: string, signal: AbortSignal): AsyncIterable<unknown> {
    let cursor: string | undefined;
    for (let page = 0; page < 100; page += 1) {
      const data = await this.call(method, { ...params, ...(cursor === undefined ? {} : { cursor }) }, signal);
      const items = data[key];
      if (Array.isArray(items)) yield* items;
      const next = (data.response_metadata as { next_cursor?: unknown } | undefined)?.next_cursor;
      if (typeof next !== 'string' || next === '') return;
      cursor = next;
    }
  }
}
