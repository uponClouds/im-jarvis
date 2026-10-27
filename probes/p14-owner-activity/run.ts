/**
 * 运行者：OWNER
 * 凭据：由 OWNER 的 lark-cli profile 管理；脚本不读取或输出令牌。
 */
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const fifteenMinutesMs = 15 * 60 * 1_000;

export interface ActivityMessage {
  messageId: string;
  senderId: string;
  createTimeMs: number;
}

export interface P14Evidence {
  ownerMessageObserved: boolean;
  activeCase: boolean;
  inactiveCase: boolean;
  exactBoundaryCase: boolean;
  windowMs: number;
  queryElapsedMs: number;
}

export type P14Verdict =
  | { passed: true }
  | { passed: false; failures: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function historyTimestampMs(value: unknown): number | undefined {
  const parsed = timestamp(value);
  if (parsed === undefined) return undefined;
  return parsed < 100_000_000_000 ? parsed * 1_000 : parsed;
}

export function buildHistoryArgs(
  chatId: string,
  start: string,
  profile?: string,
): string[] {
  const startMs = new Date(start).getTime();
  if (!Number.isFinite(startMs)) throw new Error('invalid history start time');
  const args = [
    'api',
    'GET',
    '/open-apis/im/v1/messages',
    '--as',
    'user',
    '--params',
    JSON.stringify({
      container_id_type: 'chat',
      container_id: chatId,
      start_time: `${Math.floor(startMs / 1_000)}`,
      sort_type: 'ByCreateTimeAsc',
      page_size: 50,
    }),
    '--format',
    'json',
  ];
  if (profile !== undefined) args.push('--profile', profile);
  return args;
}

export function parseMessages(stdout: string): ActivityMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('lark-cli returned invalid history JSON');
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.data)) {
    throw new Error('lark-cli history request failed');
  }
  const rawMessages = Array.isArray(parsed.data.items)
    ? parsed.data.items
    : parsed.data.messages;
  if (!Array.isArray(rawMessages)) {
    throw new Error('lark-cli history response shape changed');
  }
  const messages: ActivityMessage[] = [];
  for (const raw of rawMessages) {
    if (
      !isRecord(raw) ||
      typeof raw.message_id !== 'string' ||
      !isRecord(raw.sender) ||
      typeof raw.sender.id !== 'string'
    ) {
      continue;
    }
    const createTimeMs = historyTimestampMs(raw.create_time);
    if (createTimeMs === undefined) continue;
    messages.push({
      messageId: raw.message_id,
      senderId: raw.sender.id,
      createTimeMs,
    });
  }
  return messages;
}

export function ownerActivity(
  messages: ActivityMessage[],
  ownerOpenId: string,
  sinceTs: number,
): boolean {
  return messages.some(
    (message) =>
      message.senderId === ownerOpenId && message.createTimeMs >= sinceTs,
  );
}

export function evaluateP14(evidence: P14Evidence): P14Verdict {
  const failures: string[] = [];
  if (!evidence.ownerMessageObserved) failures.push('owner test message not observed');
  if (!evidence.activeCase) failures.push('owner activity inside window was missed');
  if (evidence.inactiveCase) failures.push('owner activity outside window was reported');
  if (!evidence.exactBoundaryCase) {
    failures.push('exact fifteen-minute boundary was not inclusive');
  }
  if (evidence.windowMs !== fifteenMinutesMs) {
    failures.push('activity window was not fifteen minutes');
  }
  return failures.length === 0 ? { passed: true } : { passed: false, failures };
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function requiredIdentifier(name: string, prefix: 'oc_' | 'ou_'): string {
  const value = process.env[name];
  if (
    value === undefined ||
    !new RegExp(`^${prefix}[A-Za-z0-9_-]+$`, 'u').test(value)
  ) {
    throw new Error(`${name} must contain a test identifier`);
  }
  return value;
}

async function fetchMessages(
  chatId: string,
  start: string,
  profile: string | undefined,
): Promise<{ messages: ActivityMessage[]; elapsedMs: number }> {
  const startedAt = Date.now();
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'lark-cli',
      buildHistoryArgs(chatId, start, profile),
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
    ));
  } catch {
    throw new Error('lark-cli history command failed');
  }
  return {
    messages: parseMessages(stdout),
    elapsedMs: Date.now() - startedAt,
  };
}

async function main(): Promise<void> {
  const chatId = requiredIdentifier('P14_TEST_CHAT_ID', 'oc_');
  const ownerOpenId = requiredIdentifier('P14_OWNER_OPEN_ID', 'ou_');
  const profile = process.env.LARK_PROFILE;
  const start = new Date();
  process.stderr.write(
    '[p14] ready; OWNER must send one synthetic message in the test private chat now\n',
  );
  const deadline = Date.now() + 120_000;
  let ownerMessage: ActivityMessage | undefined;
  let queryElapsedMs = 0;
  let queryAttempts = 0;
  while (ownerMessage === undefined && Date.now() <= deadline) {
    const result = await fetchMessages(chatId, start.toISOString(), profile);
    queryElapsedMs = result.elapsedMs;
    queryAttempts += 1;
    ownerMessage = result.messages.find(
      (message) => message.senderId === ownerOpenId,
    );
    if (ownerMessage === undefined) await delay(1_000);
  }
  const messages = ownerMessage === undefined ? [] : [ownerMessage];
  const messageTime = ownerMessage?.createTimeMs ?? 0;
  const boundaryNow = messageTime + fifteenMinutesMs;
  const evidence: P14Evidence = {
    ownerMessageObserved: ownerMessage !== undefined,
    activeCase: ownerActivity(messages, ownerOpenId, messageTime - 1),
    inactiveCase: ownerActivity(messages, ownerOpenId, messageTime + 1),
    exactBoundaryCase: ownerActivity(
      messages,
      ownerOpenId,
      boundaryNow - fifteenMinutesMs,
    ),
    windowMs: fifteenMinutesMs,
    queryElapsedMs,
  };
  const verdict = evaluateP14(evidence);
  process.stdout.write(
    `${JSON.stringify({ evidence, queryAttempts, verdict }, null, 2)}\n`,
  );
  if (!verdict.passed) process.exitCode = 1;
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  void main().catch(() => {
    process.stderr.write('{"error":"p14_probe_failed"}\n');
    process.exitCode = 1;
  });
}
