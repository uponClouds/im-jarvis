/**
 * 运行者：OWNER
 * 凭据：由 OWNER 的 lark-cli profile 管理；脚本不读取或输出令牌。
 */
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const maxPages = 20;

type TargetLabel = 'p2p' | 'group';
type ValueType = 'absent' | 'array' | 'object' | 'string' | 'other';

export interface SafeMessageMetadata {
  messageId?: string;
  messageType?: string;
  createTimeType: ValueType;
  senderType: ValueType;
  mentionsType: ValueType;
  parentType: ValueType;
  rootType: ValueType;
  threadType: ValueType;
}

interface HistoryPage {
  messages: SafeMessageMetadata[];
  hasMore: boolean;
  nextPageToken?: string;
}

export interface PullObservation {
  label: TargetLabel;
  run: 1 | 2;
  elapsedMs: number;
  pageCount: number;
  messages: SafeMessageMetadata[];
}

interface HistoryArgs {
  chatId: string;
  start: string;
  end: string;
  pageToken?: string;
  profile?: string;
}

export interface P01Summary {
  totals: {
    messageCount: number;
    uniqueMessageCount: number;
    duplicateCount: number;
    missingRequiredFieldCount: number;
    p2pCount: number;
    groupCount: number;
    textCount: number;
    imageCount: number;
    mentionCount: number;
    parentReferenceCount: number;
    threadReferenceCount: number;
    maxSinglePullMs: number;
  };
  fieldTypes: {
    createTime: ValueType[];
    sender: ValueType[];
    mentions: ValueType[];
    parent: ValueType[];
    root: ValueType[];
    thread: ValueType[];
  };
  pulls: Array<{
    target: TargetLabel;
    run: 1 | 2;
    pages: number;
    messages: number;
    elapsedMs: number;
  }>;
  verdict: { passed: true } | { passed: false; failures: string[] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function valueType(value: unknown): ValueType {
  if (value === undefined) return 'absent';
  if (typeof value === 'string') return 'string';
  if (Array.isArray(value)) return 'array';
  if (isRecord(value)) return 'object';
  return 'other';
}

function sortedTypes(values: ValueType[]): ValueType[] {
  return [...new Set(values)].sort();
}

export function buildHistoryArgs(input: HistoryArgs): string[] {
  const args = [
    'im',
    '+chat-messages-list',
    '--as',
    'user',
    '--chat-id',
    input.chatId,
    '--start',
    input.start,
    '--end',
    input.end,
    '--order',
    'asc',
    '--page-size',
    '50',
    '--no-reactions',
    '--format',
    'json',
  ];
  if (input.pageToken !== undefined) {
    args.push('--page-token', input.pageToken);
  }
  if (input.profile !== undefined) args.push('--profile', input.profile);
  return args;
}

export function parseHistoryPage(stdout: string): HistoryPage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('lark-cli returned invalid JSON');
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.data)) {
    throw new Error('lark-cli history request failed');
  }
  const rawMessages = parsed.data.messages;
  if (!Array.isArray(rawMessages)) {
    throw new Error('lark-cli history response shape changed');
  }
  const messages = rawMessages.map((raw): SafeMessageMetadata => {
    if (!isRecord(raw)) {
      return {
        createTimeType: 'other',
        senderType: 'other',
        mentionsType: 'other',
        parentType: 'other',
        rootType: 'other',
        threadType: 'other',
      };
    }
    const metadata: SafeMessageMetadata = {
      createTimeType: valueType(raw.create_time),
      senderType: valueType(raw.sender),
      mentionsType: valueType(raw.mentions),
      parentType: valueType(raw.reply_to),
      rootType: valueType(raw.root_id),
      threadType: valueType(raw.thread_id),
    };
    if (typeof raw.message_id === 'string') metadata.messageId = raw.message_id;
    if (typeof raw.msg_type === 'string') metadata.messageType = raw.msg_type;
    return metadata;
  });
  const nextPageToken =
    typeof parsed.data.page_token === 'string'
      ? parsed.data.page_token
      : undefined;
  const hasMore = parsed.data.has_more === true;
  if (hasMore && nextPageToken === undefined) {
    throw new Error('lark-cli pagination token missing');
  }
  return { messages, hasMore, nextPageToken };
}

export function summarizeP01(observations: PullObservation[]): P01Summary {
  const allMessages = observations.flatMap((observation) => observation.messages);
  const knownIds = allMessages.flatMap((message) =>
    message.messageId === undefined ? [] : [message.messageId],
  );
  const uniqueMessageCount = new Set(knownIds).size;
  const missingRequiredFieldCount = allMessages.filter(
    (message) =>
      message.messageId === undefined ||
      message.messageType === undefined ||
      message.createTimeType !== 'string' ||
      message.senderType !== 'object',
  ).length;
  const totals = {
    messageCount: allMessages.length,
    uniqueMessageCount,
    duplicateCount: knownIds.length - uniqueMessageCount,
    missingRequiredFieldCount,
    p2pCount: observations
      .filter((observation) => observation.label === 'p2p')
      .reduce((sum, observation) => sum + observation.messages.length, 0),
    groupCount: observations
      .filter((observation) => observation.label === 'group')
      .reduce((sum, observation) => sum + observation.messages.length, 0),
    textCount: allMessages.filter((message) => message.messageType === 'text')
      .length,
    imageCount: allMessages.filter((message) => message.messageType === 'image')
      .length,
    mentionCount: allMessages.filter(
      (message) => message.mentionsType === 'array',
    ).length,
    parentReferenceCount: allMessages.filter(
      (message) => message.parentType === 'string',
    ).length,
    threadReferenceCount: allMessages.filter(
      (message) => message.threadType === 'string',
    ).length,
    maxSinglePullMs: Math.max(
      0,
      ...observations.map((observation) => observation.elapsedMs),
    ),
  };
  const failures: string[] = [];
  const expectedPulls = new Set(['p2p:1', 'p2p:2', 'group:1', 'group:2']);
  for (const observation of observations) {
    expectedPulls.delete(`${observation.label}:${observation.run}`);
  }
  if (expectedPulls.size > 0) failures.push('not all four pulls completed');
  if (totals.p2pCount === 0) failures.push('no direct-message history observed');
  if (totals.groupCount === 0) failures.push('no group history observed');
  if (totals.duplicateCount !== 0) failures.push('duplicate messages observed');
  if (totals.missingRequiredFieldCount !== 0) {
    failures.push('required message fields missing');
  }
  if (totals.mentionCount === 0) failures.push('mention field not observed');
  if (totals.parentReferenceCount === 0) {
    failures.push('reply parent field not observed');
  }
  if (totals.threadReferenceCount === 0) {
    failures.push('thread field not observed');
  }
  if (totals.imageCount === 0) failures.push('image message not observed');

  return {
    totals,
    fieldTypes: {
      createTime: sortedTypes(allMessages.map((message) => message.createTimeType)),
      sender: sortedTypes(allMessages.map((message) => message.senderType)),
      mentions: sortedTypes(allMessages.map((message) => message.mentionsType)),
      parent: sortedTypes(allMessages.map((message) => message.parentType)),
      root: sortedTypes(allMessages.map((message) => message.rootType)),
      thread: sortedTypes(allMessages.map((message) => message.threadType)),
    },
    pulls: observations.map((observation) => ({
      target: observation.label,
      run: observation.run,
      pages: observation.pageCount,
      messages: observation.messages.length,
      elapsedMs: observation.elapsedMs,
    })),
    verdict:
      failures.length === 0 ? { passed: true } : { passed: false, failures },
  };
}

async function pullHistory(
  label: TargetLabel,
  run: 1 | 2,
  chatId: string,
  start: string,
  end: string,
  profile: string | undefined,
): Promise<PullObservation> {
  const startedAt = Date.now();
  const messages: SafeMessageMetadata[] = [];
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  let pageCount = 0;
  do {
    const args = buildHistoryArgs({ chatId, start, end, pageToken, profile });
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync('lark-cli', args, {
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
      }));
    } catch {
      throw new Error('lark-cli history command failed');
    }
    const page = parseHistoryPage(stdout);
    messages.push(...page.messages);
    pageCount += 1;
    if (!page.hasMore) break;
    if (
      page.nextPageToken === undefined ||
      seenTokens.has(page.nextPageToken) ||
      pageCount >= maxPages
    ) {
      throw new Error('lark-cli pagination did not complete safely');
    }
    seenTokens.add(page.nextPageToken);
    pageToken = page.nextPageToken;
  } while (pageToken !== undefined);
  return {
    label,
    run,
    elapsedMs: Date.now() - startedAt,
    pageCount,
    messages,
  };
}

function requiredChatId(name: string): string {
  const value = process.env[name];
  if (value === undefined || !/^oc_[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error(`${name} must contain a test chat ID`);
  }
  return value;
}

function boundedDelay(): number {
  const raw = process.env.P01_BETWEEN_RUNS_MS ?? '60000';
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1_000 || parsed > 600_000) {
    throw new Error('P01_BETWEEN_RUNS_MS must be between 1000 and 600000');
  }
  return parsed;
}

async function main(): Promise<void> {
  const p2pChatId = requiredChatId('P01_P2P_CHAT_ID');
  const groupChatId = requiredChatId('P01_GROUP_CHAT_ID');
  const profile = process.env.LARK_PROFILE;
  const startRaw = process.env.P01_WINDOW_START;
  const start = new Date(startRaw ?? Date.now() - 5 * 60_000);
  if (Number.isNaN(start.getTime())) {
    throw new Error('P01_WINDOW_START must be ISO 8601');
  }
  const boundary = new Date();
  const observations = await Promise.all([
    pullHistory('p2p', 1, p2pChatId, start.toISOString(), boundary.toISOString(), profile),
    pullHistory(
      'group',
      1,
      groupChatId,
      start.toISOString(),
      boundary.toISOString(),
      profile,
    ),
  ]);
  process.stderr.write(
    '[p01] first pull complete; send the second synthetic test batch now\n',
  );
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, boundedDelay()));
  const end = new Date();
  observations.push(
    ...(await Promise.all([
      pullHistory(
        'p2p',
        2,
        p2pChatId,
        boundary.toISOString(),
        end.toISOString(),
        profile,
      ),
      pullHistory(
        'group',
        2,
        groupChatId,
        boundary.toISOString(),
        end.toISOString(),
        profile,
      ),
    ])),
  );
  const result = summarizeP01(observations);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.verdict.passed) process.exitCode = 1;
}

const entrypoint = process.argv[1];
if (
  entrypoint !== undefined &&
  import.meta.url === pathToFileURL(entrypoint).href
) {
  void main().catch(() => {
    process.stderr.write('{"error":"p01_probe_failed"}\n');
    process.exitCode = 1;
  });
}
