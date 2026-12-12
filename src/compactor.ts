import { clampThinkingLevel, isRetryableAssistantError, type Api, type Model, type Models } from '@earendil-works/pi-ai';
import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { createCompressor as compressor, type CompressorOptions } from './core/compactor.ts';
import { record } from './core/cache.ts';
import { noteLimits, noteRefusal } from './limits.ts';
import type { ModelChoice } from './profiles.ts';

/** A level the model can't take would be sent as no level, which Sonnet 5.5 runs at high effort; Pi's own sessions clamp the same way. */
export const reasoningFor = (model: Model<Api>, level: ThinkingLevel) => {
  const thinking = clampThinkingLevel(model, level);
  return thinking === 'off' ? undefined : thinking;
};

/** The profile's compactor: `choice` is read for each call, through Pi's registry and its keys. `accepted` is the profile's
 * summary size tolerance. `limits` is the profile's folder where its answers keep the subscription's limits (limits.ts): the
 * headers of each, and the refusal one ends in. */
export const createCompressor = (registry: ModelRegistry, choice: () => ModelChoice,
  { limits, fast, ...options }: Omit<CompressorOptions, 'model' | 'retryable' | 'onHeaders'> & { limits?: string; fast?: () => boolean } = {}) => compressor({ ...options, retryable: isRetryableAssistantError,
  ...limits && { onHeaders: headers => noteLimits(limits, headers), onUsage: reply => { options.onUsage?.(reply); noteRefusal(limits, reply.errorMessage); } },
  model: () => {
    const selected = choice(), model = registry.find(selected.provider, selected.model);
    if (!model) throw new Error(`Compactor model unavailable: ${selected.provider}/${selected.model}. Use /optchat model.`);
    return { model, reasoning: reasoningFor(model, selected.thinking), stream: summaryStream(registry, fast) };
  } });

export function summaryStream(registry: ModelRegistry, fast?: () => boolean): Models['streamSimple'] {
  return (model, context, options) => {
    if (model.provider !== 'openai-codex' || model.api !== 'openai-codex-responses' || !fast?.())
      return registry.streamSimple(model, context, options);
    return registry.streamSimple(model, context, {
      ...options,
      onPayload: async (payload, model) => {
        const body = await options?.onPayload?.(payload, model) ?? payload;
        if (!record(body)) throw new Error('Invalid Codex request body.');
        return { ...body, service_tier: 'priority' };
      },
    });
  };
}
