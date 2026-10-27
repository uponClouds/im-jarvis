/**
 * 运行者：OWNER
 * 凭据：由 OWNER 的 lark-cli profile 管理；脚本不读取或输出令牌。
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type Scenario =
  | 'owner_p2p'
  | 'group_with_bot'
  | 'group_without_bot';

interface CorrelationEvent {
  chatId: string;
  messageId: string;
  createTimeMs: number;
}

interface ReceivedEvent extends CorrelationEvent {
  receivedAtMs: number;
}

interface PolledMessage {
  messageId: string;
  createTimeMs: number;
}

export interface ScenarioObservation {
  scenario: Scenario;
  pollObserved: boolean;
  pollDelayMs: number | null;
  eventObserved: boolean;
  eventDelayMs: number | null;
}

export interface P02Evaluation {
  verdict: { passed: true } | { passed: false; failures: string[] };
  recommendation: 'event' | 'poll' | 'mixed';
  ownerP2pRealtimeCovered: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(value).sort().join(',') === [...expected].sort().join(',');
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

export function buildEventArgs(profile: string | undefined, timeout: string): string[] {
  const args = [
    'event',
    'consume',
    'im.message.receive_v1',
    '--as',
    'bot',
    '--timeout',
    timeout,
    '--jq',
    '{chat_id,message_id,create_time}',
  ];
  if (profile !== undefined) args.push('--profile', profile);
  return args;
}

export function buildPollArgs(
  chatId: string,
  start: string,
  profile?: string,
): string[] {
  const startMs = new Date(start).getTime();
  if (!Number.isFinite(startMs)) throw new Error('invalid poll start time');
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

export function parseEventLine(line: string): CorrelationEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    throw new Error('invalid projected event');
  }
  if (
    !isRecord(parsed) ||
    !exactKeys(parsed, ['chat_id', 'message_id', 'create_time']) ||
    typeof parsed.chat_id !== 'string' ||
    typeof parsed.message_id !== 'string'
  ) {
    throw new Error('invalid projected event');
  }
  const createTimeMs = timestamp(parsed.create_time);
  if (createTimeMs === undefined) throw new Error('invalid projected event');
  return {
    chatId: parsed.chat_id,
    messageId: parsed.message_id,
    createTimeMs,
  };
}

export function parsePollMessages(stdout: string): PolledMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('lark-cli returned invalid poll JSON');
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.data)) {
    throw new Error('lark-cli poll request failed');
  }
  const rawMessages = Array.isArray(parsed.data.items)
    ? parsed.data.items
    : parsed.data.messages;
  if (!Array.isArray(rawMessages)) {
    throw new Error('lark-cli poll response shape changed');
  }
  const messages: PolledMessage[] = [];
  for (const item of rawMessages) {
    if (!isRecord(item) || typeof item.message_id !== 'string') continue;
    const createTimeMs = historyTimestampMs(item.create_time);
    if (createTimeMs === undefined) continue;
    messages.push({ messageId: item.message_id, createTimeMs });
  }
  return messages;
}

export function evaluateP02(
  observations: ScenarioObservation[],
): P02Evaluation {
  const failures: string[] = [];
  const expected = new Set<Scenario>([
    'owner_p2p',
    'group_with_bot',
    'group_without_bot',
  ]);
  for (const observation of observations) {
    expected.delete(observation.scenario);
    if (!observation.pollObserved) {
      failures.push(`poll did not discover ${observation.scenario}`);
    }
  }
  if (expected.size > 0) failures.push('scenario observations incomplete');
  const eventCount = observations.filter(
    (observation) => observation.eventObserved,
  ).length;
  const recommendation =
    eventCount === observations.length && observations.length === 3
      ? 'event'
      : eventCount === 0
        ? 'poll'
        : 'mixed';
  const ownerP2pRealtimeCovered =
    observations.find((item) => item.scenario === 'owner_p2p')
      ?.eventObserved === true;
  return {
    verdict:
      failures.length === 0 ? { passed: true } : { passed: false, failures },
    recommendation,
    ownerP2pRealtimeCovered,
  };
}

class EventConsumer {
  readonly events: ReceivedEvent[] = [];
  private readonly child: ChildProcessWithoutNullStreams;
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private ready = false;
  private closed = false;
  private failed = false;

  constructor(profile: string | undefined, timeoutSeconds: number) {
    this.child = spawn(
      'lark-cli',
      buildEventArgs(profile, `${timeoutSeconds}s`),
      { shell: false, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.consumeStdout(chunk));
    this.child.stderr.on('data', (chunk: string) => this.consumeStderr(chunk));
    this.child.once('error', () => {
      this.failed = true;
    });
    this.child.once('close', (code, signal) => {
      this.closed = true;
      if (code !== 0 && signal !== 'SIGTERM') this.failed = true;
    });
  }

  async waitUntilReady(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.ready && Date.now() <= deadline) {
      if (this.failed || this.closed) throw new Error('event consumer failed');
      await delay(20);
    }
    if (!this.ready) throw new Error('event consumer readiness timed out');
  }

  async stop(): Promise<void> {
    if (!this.closed) this.child.kill('SIGTERM');
    const deadline = Date.now() + 5_000;
    while (!this.closed && Date.now() <= deadline) await delay(20);
    if (!this.closed) this.child.kill('SIGKILL');
    if (this.failed) throw new Error('event consumer exited unsuccessfully');
  }

  forceStop(): void {
    if (!this.closed) this.child.kill('SIGTERM');
  }

  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > 64 * 1024) {
      this.failed = true;
      this.child.kill('SIGTERM');
      return;
    }
    let newline = this.stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      newline = this.stdoutBuffer.indexOf('\n');
      if (line.length === 0) continue;
      try {
        this.events.push({
          ...parseEventLine(line),
          receivedAtMs: Date.now(),
        });
      } catch {
        this.failed = true;
        this.child.kill('SIGTERM');
      }
    }
  }

  private consumeStderr(chunk: string): void {
    this.stderrBuffer = `${this.stderrBuffer}${chunk}`.slice(-8_192);
    if (this.stderrBuffer.includes('[event] ready event_key=im.message.receive_v1')) {
      this.ready = true;
    }
  }
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function requiredChatId(name: string): string {
  const value = process.env[name];
  if (value === undefined || !/^oc_[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error(`${name} must contain a test chat ID`);
  }
  return value;
}

function boundedSeconds(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} is outside its safe range`);
  }
  return parsed;
}

async function pollTarget(
  chatId: string,
  start: string,
  profile: string | undefined,
): Promise<PolledMessage[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      'lark-cli',
      buildPollArgs(chatId, start, profile),
      { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
    ));
  } catch {
    throw new Error('lark-cli poll command failed');
  }
  return parsePollMessages(stdout);
}

async function main(): Promise<void> {
  const targets = [
    {
      scenario: 'owner_p2p' as const,
      chatId: requiredChatId('P02_OWNER_P2P_CHAT_ID'),
    },
    {
      scenario: 'group_with_bot' as const,
      chatId: requiredChatId('P02_GROUP_WITH_BOT_CHAT_ID'),
    },
    {
      scenario: 'group_without_bot' as const,
      chatId: requiredChatId('P02_GROUP_WITHOUT_BOT_CHAT_ID'),
    },
  ];
  if (new Set(targets.map((target) => target.chatId)).size !== 3) {
    throw new Error('P02 requires three distinct test conversations');
  }
  const profile = process.env.LARK_PROFILE;
  const sendWindowSeconds = boundedSeconds('P02_SEND_WINDOW_SECONDS', 120, 30, 300);
  const graceSeconds = boundedSeconds('P02_EVENT_GRACE_SECONDS', 10, 3, 60);
  const consumer = new EventConsumer(
    profile,
    sendWindowSeconds + graceSeconds + 20,
  );
  try {
    await consumer.waitUntilReady(10_000);
    const startedAt = new Date();
    const startedIso = startedAt.toISOString();
    process.stderr.write(
      '[p02] listener ready; send one synthetic message in each of the three test scenarios now\n',
    );
    const discovered = new Map<Scenario, { message: PolledMessage; at: number }>();
    const deadline = Date.now() + sendWindowSeconds * 1_000;
    while (discovered.size < targets.length && Date.now() <= deadline) {
      for (const target of targets) {
        if (discovered.has(target.scenario)) continue;
        const messages = await pollTarget(target.chatId, startedIso, profile);
        const candidate = messages[0];
        if (candidate !== undefined) {
          discovered.set(target.scenario, { message: candidate, at: Date.now() });
        }
      }
      if (discovered.size < targets.length) await delay(1_000);
    }
    await delay(graceSeconds * 1_000);
    await consumer.stop();

    const observations = targets.map((target): ScenarioObservation => {
      const poll = discovered.get(target.scenario);
      const event =
        poll === undefined
          ? undefined
          : consumer.events.find(
              (item) =>
                item.chatId === target.chatId &&
                item.messageId === poll.message.messageId,
            );
      return {
        scenario: target.scenario,
        pollObserved: poll !== undefined,
        pollDelayMs:
          poll === undefined ? null : Math.max(0, poll.at - poll.message.createTimeMs),
        eventObserved: event !== undefined,
        eventDelayMs:
          event === undefined ? null : Math.max(0, event.receivedAtMs - event.createTimeMs),
      };
    });
    const evaluation = evaluateP02(observations);
    const result = { observations, ...evaluation };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!evaluation.verdict.passed) process.exitCode = 1;
  } finally {
    consumer.forceStop();
  }
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  void main().catch(() => {
    process.stderr.write('{"error":"p02_probe_failed"}\n');
    process.exitCode = 1;
  });
}
