/**
 * 运行者：OWNER
 * 凭据：由 OWNER 的 lark-cli profile 管理；Agent 不运行本脚本。
 */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type SendKind = 'plain_text' | 'rich_text' | 'interactive_card';

export interface SendCase {
  kind: SendKind;
  args: string[];
}

export interface SendObservation {
  kind: SendKind;
  sent: boolean;
  elapsedMs: number;
}

export interface P03Evaluation {
  automatedPassed: boolean;
  ownerDisplayConfirmationRequired: true;
  failures: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function buildCard() {
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
      style: {
        text_size: {
          body: { default: 'normal', pc: 'normal', mobile: 'normal' },
          caption: { default: 'notation', pc: 'notation', mobile: 'notation' },
        },
      },
    },
    header: {
      title: { tag: 'plain_text', content: 'P03 Rendering Test' },
      subtitle: { tag: 'plain_text', content: 'Synthetic display-only message' },
      template: 'blue',
      icon: { tag: 'standard_icon', token: 'lark-logo_colorful' },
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
          background_style: 'blue-50',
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
                  content: '**Display smoke test**',
                  text_size: 'body',
                },
                {
                  tag: 'markdown',
                  content: 'Synthetic data only. No action is required.',
                  text_size: 'body',
                },
              ],
            },
          ],
        },
        {
          tag: 'column_set',
          flex_mode: 'none',
          horizontal_align: 'right',
          columns: [
            {
              tag: 'column',
              width: 'auto',
              elements: [
                {
                  tag: 'markdown',
                  content: "<font color='grey'>Agent Reply</font>",
                  text_size: 'caption',
                  text_align: 'right',
                },
              ],
            },
          ],
        },
      ],
    },
  } as const;
}

function commonArgs(
  chatId: string,
  idempotencyKey: string,
  profile: string | undefined,
): string[] {
  const args = [
    'im',
    '+messages-send',
    '--as',
    'user',
    '--chat-id',
    chatId,
    '--idempotency-key',
    idempotencyKey,
    '--format',
    'json',
  ];
  if (profile !== undefined) args.push('--profile', profile);
  return args;
}

export function buildSendCases(
  chatId: string,
  runId: string,
  profile?: string,
): SendCase[] {
  const plain = commonArgs(chatId, `p03-${runId}-plain`, profile);
  plain.splice(plain.length - (profile === undefined ? 0 : 2), 0, '--text', 'P03 synthetic plain-text rendering test.');

  const rich = commonArgs(chatId, `p03-${runId}-rich`, profile);
  rich.splice(
    rich.length - (profile === undefined ? 0 : 2),
    0,
    '--markdown',
    "**P03 synthetic rich-text test**\n\nRendering-only content.\n\n<font color='grey'>Agent Reply</font>",
  );

  const card = commonArgs(chatId, `p03-${runId}-card`, profile);
  card.splice(
    card.length - (profile === undefined ? 0 : 2),
    0,
    '--msg-type',
    'interactive',
    '--content',
    JSON.stringify(buildCard()),
  );
  return [
    { kind: 'plain_text', args: plain },
    { kind: 'rich_text', args: rich },
    { kind: 'interactive_card', args: card },
  ];
}

export function parseSendResult(stdout: string): { sent: true } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error('lark-cli returned invalid send JSON');
  }
  if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.data)) {
    throw new Error('lark-cli send request failed');
  }
  return { sent: true };
}

export function evaluateP03(observations: SendObservation[]): P03Evaluation {
  const failures: string[] = [];
  const expected = new Set<SendKind>([
    'plain_text',
    'rich_text',
    'interactive_card',
  ]);
  for (const observation of observations) {
    expected.delete(observation.kind);
    if (!observation.sent) failures.push(`${observation.kind} send failed`);
  }
  if (expected.size > 0) failures.push('not all message formats were attempted');
  return {
    automatedPassed: failures.length === 0,
    ownerDisplayConfirmationRequired: true,
    failures,
  };
}

function requiredChatId(): string {
  const value = process.env.P03_TEST_CHAT_ID;
  if (value === undefined || !/^oc_[A-Za-z0-9_-]+$/u.test(value)) {
    throw new Error('P03_TEST_CHAT_ID must contain a test chat ID');
  }
  return value;
}

async function main(): Promise<void> {
  if (process.env.IM_STEWARD_OWNER_CONFIRMED !== 'P03') {
    throw new Error('OWNER confirmation missing');
  }
  const chatId = requiredChatId();
  const runId = randomUUID();
  const cases = buildSendCases(chatId, runId, process.env.LARK_PROFILE);
  const observations: SendObservation[] = [];
  for (const sendCase of cases) {
    const startedAt = Date.now();
    let sent = false;
    try {
      const { stdout } = await execFileAsync('lark-cli', sendCase.args, {
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
      });
      sent = parseSendResult(stdout).sent;
    } catch {
      sent = false;
    }
    observations.push({
      kind: sendCase.kind,
      sent,
      elapsedMs: Date.now() - startedAt,
    });
  }
  const evaluation = evaluateP03(observations);
  process.stdout.write(`${JSON.stringify({ observations, ...evaluation }, null, 2)}\n`);
  if (!evaluation.automatedPassed) process.exitCode = 1;
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  void main().catch(() => {
    process.stderr.write('{"error":"p03_probe_failed"}\n');
    process.exitCode = 1;
  });
}
