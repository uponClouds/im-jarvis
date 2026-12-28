import { randomUUID } from 'node:crypto';
import { buildNoticeCard } from '@im-jarvis/kernel';
import type { Channel } from '@im-jarvis/kernel';
import type { JarvisConfig } from './config.ts';

const missing = 'Slack 控制面起不来：需要钥匙串里的 SLACK_USER_TOKEN、SLACK_APP_TOKEN 和 SLACK_BOT_TOKEN';

/**
 * What to start with when the config puts the owner's controls on Slack but a
 * token is missing: Lark keeps them for this run and the owner is told there.
 * Without Lark there would be no way to reach the owner, so Jarvis refuses.
 */
export function controlOrFallback(config: JarvisConfig, slack: { hasOwnerChat: boolean } | null): { config: JarvisConfig; notice: string | null } {
  if (config.control.platform !== 'slack' || slack?.hasOwnerChat === true) return { config, notice: null };
  if (!config.lark.enabled) throw new Error(missing);
  return {
    config: { ...config, control: { platform: 'lark' } },
    notice: `${missing}。这次运行仍用飞书发卡片；补齐后重启 Jarvis 就会切过去。`,
  };
}

/** How `jarvis health` tells the owner: a card on whichever platform has the controls. */
export function ownerNotifier(
  config: JarvisConfig,
  channels: { lark(): Pick<Channel, 'sendOwnerCard'>; slack(): Promise<Pick<Channel, 'sendOwnerCard'>> },
): (title: string, lines: string[], tone: 'success' | 'warning' | 'danger') => Promise<void> {
  return async (title, lines, tone) => {
    const channel = config.control.platform === 'slack' ? await channels.slack() : channels.lark();
    await channel.sendOwnerCard({ card: buildNoticeCard(title, lines.map((text) => ({ text })), tone), idempotencyKey: randomUUID(), signal: AbortSignal.timeout(30_000) });
  };
}
