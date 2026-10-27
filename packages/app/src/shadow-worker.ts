import type { RuntimeWorker } from './node-actions.js';
import type { RuntimeContext } from './runtime.js';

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

export function createPollingShadowRuntimeWorker(
  createCycle: (context: RuntimeContext) => ShadowCycle,
  signal: AbortSignal,
  pollInterval: number | ((context: RuntimeContext) => number),
  onFailure: (context: RuntimeContext) => void = () => {},
): RuntimeWorker {
  let stopped = true;
  let loop: Promise<void> | undefined;
  let wake: (() => void) | undefined;

  const execute = async (cycle: ShadowCycle): Promise<void> => {
    const result = await cycle.runOnce(signal);
    if (result.remoteWriteCount !== 0) {
      throw new Error('shadow cycle attempted a remote write');
    }
  };
  const wait = async (pollIntervalMs: number): Promise<void> => {
    if (stopped || signal.aborted) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(finish, pollIntervalMs);
      function finish(): void {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        wake = undefined;
        resolve();
      }
      wake = finish;
      signal.addEventListener('abort', finish, { once: true });
    });
  };
  const component = {
    name: 'shadow-poll-loop',
    async start(context: RuntimeContext) {
      if (loop !== undefined) throw new Error('shadow poll loop already started');
      stopped = false;
      const cycle = createCycle(context);
      const pollIntervalMs = typeof pollInterval === 'function'
        ? pollInterval(context)
        : pollInterval;
      if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs <= 0) {
        throw new TypeError('shadow poll interval is invalid');
      }
      loop = (async () => {
        while (!stopped && !signal.aborted) {
          try {
            await execute(cycle);
          } catch {
            onFailure(context);
          }
          await wait(pollIntervalMs);
        }
      })();
    },
    async stop() {
      stopped = true;
      wake?.();
      await loop;
      loop = undefined;
    },
  };
  return {
    components: [component],
    async runOnce(context) {
      await execute(createCycle(context));
    },
  };
}
