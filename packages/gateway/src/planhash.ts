import { createHash } from 'node:crypto';

import { canonical } from '../../core/src/canonical.js';

export interface PlanIntent {
  service: string;
  tool: string;
  args: unknown;
  targets: unknown;
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function argsHash(args: unknown): string {
  return sha256(canonical(args));
}

export function planHash(intents: PlanIntent[]): string {
  const canonicalIntents = intents.map((intent) => {
    if (typeof intent.service !== 'string' || typeof intent.tool !== 'string') {
      throw new TypeError('plan intent service and tool must be strings');
    }

    canonical(intent.targets);

    return {
      service: intent.service,
      tool: intent.tool,
      args_hash: argsHash(intent.args),
      targets: intent.targets,
    };
  });

  return sha256(canonical(canonicalIntents));
}
