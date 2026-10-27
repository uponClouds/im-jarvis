import type { RuntimeWorker } from './node-actions.js';

export interface ShadowCycle {
  runOnce(signal: AbortSignal): Promise<{ remoteWriteCount: number }>;
}

export function createShadowRuntimeWorker(
  orchestrator: ShadowCycle,
  signal: AbortSignal,
): RuntimeWorker {
  return {
    components: [],
    async runOnce() {
      const result = await orchestrator.runOnce(signal);
      if (result.remoteWriteCount !== 0) {
        throw new Error('shadow cycle attempted a remote write');
      }
    },
  };
}
