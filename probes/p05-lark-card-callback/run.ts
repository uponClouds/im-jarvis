/**
 * 运行者：OWNER
 * 凭据：由 OWNER 的 lark-cli profile 管理；Agent 不运行本脚本。
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

interface CallbackValue {
  probe?: string;
  action?: string;
  nonce?: string;
}

export interface CallbackEvent {
  eventId: string;
  operatorId: string;
  messageId: string;
  actionTag: string;
  value: CallbackValue;
}

export interface P05Evidence {
  cardSent: boolean;
  callbackArrived: boolean;
  ownerVerified: boolean;
  messageBound: boolean;
  nonceVerified: boolean;
  duplicateRejected: boolean;
  relevantEventCount: number;
  rejectedEventCount: number;
  rejectionReasonCounts?: Partial<Record<RejectionReason, number>>;
  elapsedMs: number;
}

export type P05Verdict =
  | { passed: true }
  | { passed: false; failures: string[] };

export type RejectionReason =
  | 'event_id'
  | 'operator'
  | 'message'
  | 'action_tag'
  | 'probe'
  | 'action'
  | 'nonce';

export type CallbackDecision =
  | { result: 'accepted' | 'duplicate'; rejectedBy: [] }
  | { result: 'rejected'; rejectedBy: RejectionReason[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  return Object.keys(value).sort().join(',') === [...expected].sort().join(',');
}

export function buildApprovalCard(nonce: string) {
  const behavior = (action: 'approve' | 'reject') => [
    { type: 'callback', value: { probe: 'P05', action, nonce } },
  ];
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'default' },
    header: {
      title: { tag: 'plain_text', content: 'P05 Callback Test' },
      subtitle: { tag: 'plain_text', content: 'Synthetic test only' },
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'approval_colorful' },
      text_tag_list: [
        {
          tag: 'text_tag',
          text: { tag: 'plain_text', content: 'TEST' },
          color: 'blue',
        },
      ],
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 20px 12px',
      vertical_spacing: '12px',
      elements: [
        {
          tag: 'column_set',
          flex_mode: 'none',
          columns: [
            {
              tag: 'column',
              width: 'weighted',
              weight: 1,
              background_style: 'blue-50',
              padding: '12px 12px 12px 12px',
              vertical_spacing: '4px',
              elements: [
                {
                  tag: 'markdown',
                  content: '**Synthetic approval callback**',
                },
                {
                  tag: 'markdown',
                  content: 'Click the same button twice to verify one-time nonce handling.',
                },
              ],
            },
          ],
        },
        {
          tag: 'column_set',
          flex_mode: 'bisect',
          horizontal_spacing: '12px',
          columns: [
            {
              tag: 'column',
              elements: [
                {
                  tag: 'button',
                  text: { tag: 'plain_text', content: '同意' },
                  type: 'primary_filled',
                  width: 'fill',
                  behaviors: behavior('approve'),
                },
              ],
            },
            {
              tag: 'column',
              elements: [
                {
                  tag: 'button',
                  text: { tag: 'plain_text', content: '拒绝' },
                  type: 'danger',
                  width: 'fill',
                  behaviors: behavior('reject'),
                },
              ],
            },
          ],
        },
        {
          tag: 'markdown',
          content: "<font color='grey'>Agent Reply · synthetic probe</font>",
          text_size: 'notation',
          text_align: 'right',
        },
      ],
    },
  } as const;
}

export function buildListenerArgs(profile: string | undefined, timeout: string): string[] {
  const args = [
    'event',
    'consume',
    'card.action.trigger',
    '--as',
    'bot',
    '--timeout',
    timeout,
    '--jq',
    '{event_id,operator_id,message_id,action_tag,action_value}',
  ];
  if (profile !== undefined) args.push('--profile', profile);
  return args;
}

export function buildSendArgs(
  ownerChatId: string,
  runId: string,
  nonce: string,
  profile?: string,
): string[] {
  const args = [
    'im',
    '+messages-send',
    '--as',
    'bot',
    '--chat-id',
    ownerChatId,
    '--msg-type',
    'interactive',
    '--content',
    JSON.stringify(buildApprovalCard(nonce)),
    '--idempotency-key',
    `p05-${runId}`,
    '--format',
    'json',
  ];
  if (profile !== undefined) args.push('--profile', profile);
  return args;
}

export function parseCallbackLine(line: string): CallbackEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    throw new Error('invalid projected callback');
  }
  if (
    !isRecord(parsed) ||
    !exactKeys(parsed, [
      'event_id',
      'operator_id',
      'message_id',
      'action_tag',
      'action_value',
    ]) ||
    typeof parsed.event_id !== 'string' ||
    typeof parsed.operator_id !== 'string' ||
    typeof parsed.message_id !== 'string' ||
    typeof parsed.action_tag !== 'string' ||
    typeof parsed.action_value !== 'string'
  ) {
    throw new Error('invalid projected callback');
  }
  let value: CallbackValue = {};
  try {
    const candidate = JSON.parse(parsed.action_value) as unknown;
    if (isRecord(candidate)) {
      value = {
        probe: typeof candidate.probe === 'string' ? candidate.probe : undefined,
        action: typeof candidate.action === 'string' ? candidate.action : undefined,
        nonce: typeof candidate.nonce === 'string' ? candidate.nonce : undefined,
      };
    }
  } catch {
    value = {};
  }
  return {
    eventId: parsed.event_id,
    operatorId: parsed.operator_id,
    messageId: parsed.message_id,
    actionTag: parsed.action_tag,
    value,
  };
}

export class CallbackGate {
  private consumed = false;
  private readonly seenEventIds = new Set<string>();

  constructor(
    private readonly ownerOpenId: string,
    private readonly cardMessageId: string,
    private readonly nonce: string,
  ) {}

  consume(event: CallbackEvent): 'accepted' | 'duplicate' | 'rejected' {
    return this.consumeDetailed(event).result;
  }

  consumeDetailed(event: CallbackEvent): CallbackDecision {
    const rejectedBy: RejectionReason[] = [];
    if (this.seenEventIds.has(event.eventId)) rejectedBy.push('event_id');
    if (event.operatorId !== this.ownerOpenId) rejectedBy.push('operator');
    if (event.messageId !== this.cardMessageId) rejectedBy.push('message');
    if (event.actionTag !== 'button') rejectedBy.push('action_tag');
    if (event.value.probe !== 'P05') rejectedBy.push('probe');
    if (event.value.action !== 'approve' && event.value.action !== 'reject') {
      rejectedBy.push('action');
    }
    if (event.value.nonce !== this.nonce) rejectedBy.push('nonce');
    if (rejectedBy.length > 0) return { result: 'rejected', rejectedBy };

    this.seenEventIds.add(event.eventId);
    if (this.consumed) return { result: 'duplicate', rejectedBy: [] };
    this.consumed = true;
    return { result: 'accepted', rejectedBy: [] };
  }
}

export function evaluateP05(evidence: P05Evidence): P05Verdict {
  const failures: string[] = [];
  if (!evidence.cardSent) failures.push('card send failed');
  if (!evidence.callbackArrived) failures.push('callback did not arrive');
  if (!evidence.ownerVerified) failures.push('callback operator was not owner');
  if (!evidence.messageBound) failures.push('callback was not bound to card message');
  if (!evidence.nonceVerified) failures.push('callback nonce did not match');
  if (!evidence.duplicateRejected) failures.push('duplicate nonce was not rejected');
  if (evidence.relevantEventCount < 2) failures.push('two relevant clicks not observed');
  return failures.length === 0 ? { passed: true } : { passed: false, failures };
}

function parseSendMessageId(stdout: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('lark-cli returned invalid send JSON');
  }
  if (
    !isRecord(parsed) ||
    parsed.ok !== true ||
    !isRecord(parsed.data) ||
    typeof parsed.data.message_id !== 'string'
  ) {
    throw new Error('lark-cli card send failed');
  }
  return parsed.data.message_id;
}

class CallbackConsumer {
  readonly events: CallbackEvent[] = [];
  private readonly child: ChildProcessWithoutNullStreams;
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private ready = false;
  private closed = false;
  private failed = false;

  constructor(profile: string | undefined, timeoutSeconds: number) {
    this.child = spawn(
      'lark-cli',
      buildListenerArgs(profile, `${timeoutSeconds}s`),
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
      if (this.failed || this.closed) throw new Error('callback consumer failed');
      await delay(20);
    }
    if (!this.ready) throw new Error('callback consumer readiness timed out');
  }

  async stop(): Promise<void> {
    if (!this.closed) this.child.kill('SIGTERM');
    const deadline = Date.now() + 5_000;
    while (!this.closed && Date.now() <= deadline) await delay(20);
    if (!this.closed) this.child.kill('SIGKILL');
    if (this.failed) throw new Error('callback consumer exited unsuccessfully');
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
        this.events.push(parseCallbackLine(line));
      } catch {
        this.failed = true;
        this.child.kill('SIGTERM');
      }
    }
  }

  private consumeStderr(chunk: string): void {
    this.stderrBuffer = `${this.stderrBuffer}${chunk}`.slice(-8_192);
    if (this.stderrBuffer.includes('[event] ready event_key=card.action.trigger')) {
      this.ready = true;
    }
  }
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function requiredOwnerOpenId(): string {
  const value = process.env.P05_OWNER_OPEN_ID;
  if (value === undefined || !/^ou_[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error('P05_OWNER_OPEN_ID must contain the owner test open_id');
  }
  return value;
}

function requiredOwnerChatId(): string {
  const value = process.env.P05_OWNER_CHAT_ID;
  if (value === undefined || !/^oc_[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error('P05_OWNER_CHAT_ID must contain the existing owner p2p chat ID');
  }
  return value;
}

async function main(): Promise<void> {
  if (process.env.IM_STEWARD_OWNER_CONFIRMED !== 'P05') {
    throw new Error('OWNER confirmation missing');
  }
  const ownerOpenId = requiredOwnerOpenId();
  const ownerChatId = requiredOwnerChatId();
  const profile = process.env.LARK_PROFILE;
  const timeoutSeconds = 180;
  const startedAt = Date.now();
  const consumer = new CallbackConsumer(profile, timeoutSeconds);
  try {
    await consumer.waitUntilReady(10_000);
    const nonce = randomUUID();
    const runId = randomUUID().slice(0, 20);
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(
        'lark-cli',
        buildSendArgs(ownerChatId, runId, nonce, profile),
        { encoding: 'utf8', maxBuffer: 1024 * 1024 },
      ));
    } catch {
      throw new Error('lark-cli card send command failed');
    }
    const cardMessageId = parseSendMessageId(stdout);
    const gate = new CallbackGate(ownerOpenId, cardMessageId, nonce);
    process.stderr.write(
      '[p05] card sent; OWNER must click the same approval button twice\n',
    );
    let accepted = false;
    let duplicateRejected = false;
    let rejectedEventCount = 0;
    const rejectionReasonCounts: Record<RejectionReason, number> = {
      event_id: 0,
      operator: 0,
      message: 0,
      action_tag: 0,
      probe: 0,
      action: 0,
      nonce: 0,
    };
    let cursor = 0;
    const deadline = Date.now() + timeoutSeconds * 1_000;
    while ((!accepted || !duplicateRejected) && Date.now() <= deadline) {
      while (cursor < consumer.events.length) {
        const event = consumer.events[cursor];
        cursor += 1;
        if (event === undefined) continue;
        const decision = gate.consumeDetailed(event);
        if (decision.result === 'accepted') accepted = true;
        else if (decision.result === 'duplicate') duplicateRejected = true;
        else {
          rejectedEventCount += 1;
          for (const reason of decision.rejectedBy) {
            rejectionReasonCounts[reason] += 1;
          }
        }
      }
      if (!accepted || !duplicateRejected) await delay(50);
    }
    await consumer.stop();
    const relevantEventCount = Number(accepted) + Number(duplicateRejected);
    const evidence: P05Evidence = {
      cardSent: true,
      callbackArrived: accepted,
      ownerVerified: accepted,
      messageBound: accepted,
      nonceVerified: accepted,
      duplicateRejected,
      relevantEventCount,
      rejectedEventCount,
      rejectionReasonCounts,
      elapsedMs: Date.now() - startedAt,
    };
    const verdict = evaluateP05(evidence);
    process.stdout.write(`${JSON.stringify({ evidence, verdict }, null, 2)}\n`);
    if (!verdict.passed) process.exitCode = 1;
  } finally {
    consumer.forceStop();
  }
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  void main().catch(() => {
    process.stderr.write('{"error":"p05_probe_failed"}\n');
    process.exitCode = 1;
  });
}
