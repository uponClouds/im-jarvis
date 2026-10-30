import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';

export interface ModelRuntime {
  model: Model<Api>;
  streamFn: StreamFn;
}

/**
 * Resolves `provider/model` (for example `deepseek/deepseek-flash`) against
 * pi-ai's built-in catalog. Keys come from the provider's usual environment
 * variable, e.g. `DEEPSEEK_API_KEY`.
 */
export function resolveModel(spec: string): ModelRuntime {
  const slash = spec.indexOf('/');
  if (slash <= 0 || slash === spec.length - 1) throw new Error(`model must look like provider/model, got "${spec}"`);
  const models = builtinModels();
  const model = models.getModel(spec.slice(0, slash), spec.slice(slash + 1));
  if (model === undefined) throw new Error(`unknown model "${spec}"`);
  return { model, streamFn: models.streamSimple.bind(models) };
}

/** Where the model's credentials would come from (e.g. `DEEPSEEK_API_KEY`), or null. Never the secret itself. */
export async function modelAuthSource(spec: string): Promise<string | null> {
  const { model } = resolveModel(spec);
  const auth = await builtinModels().getAuth(model.provider);
  return auth === undefined ? null : auth.source ?? 'configured';
}
