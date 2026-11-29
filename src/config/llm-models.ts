/**
 * LLM model SSOT â€” MODEL-SWITCH-2026-11-29 (Haggai approved 2026-11-29 06:23 ET).
 *
 * OpenAI shuts down gpt-4o and gpt-4o-mini on 2027-01-14. Offline test
 * (pipnosis-background/model-switch-test.md) picked:
 *   - Alpha:           gpt-6-luna, reasoning_effort 'low'
 *   - Alpha shadow:    gpt-6.1-terra, reasoning_effort 'low' (logged only, never trades/notifies)
 *   - Other brains:    gpt-6-luna, reasoning_effort 'none' (temperature still allowed)
 *
 * GPT-6 API rules: max_tokens is rejected (use max_completion_tokens, which also
 * counts reasoning tokens); temperature/top_p are rejected unless reasoning_effort
 * is 'none'.
 *
 * Routing: the Supabase edge function openai-chat forces `temperature` and drops
 * `reasoning_effort`, so GPT-6 requests are sent to the Netlify openai-chat
 * function (patched to forward reasoning_effort) until the edge copy is patched
 * and deployed. To move back to the edge function later, set GPT6_PROXY_ROUTE = 'edge'.
 */

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high';

export const ALPHA_MODEL = 'gpt-6-luna';
export const ALPHA_REASONING_EFFORT: ReasoningEffort = 'low';
export const ALPHA_MAX_COMPLETION_TOKENS = 12000;

export const ALPHA_SHADOW_MODEL = 'gpt-6.1-terra';
export const ALPHA_SHADOW_REASONING_EFFORT: ReasoningEffort = 'low';
export const ALPHA_SHADOW_ENABLED = true;
export const ALPHA_SHADOW_TIMEOUT_MS = 60000;

export const LIGHT_MODEL = 'gpt-6-luna';
export const LIGHT_REASONING_EFFORT: ReasoningEffort = 'none';

export const GPT6_PROXY_ROUTE: 'netlify' | 'edge' = 'netlify';
export const NETLIFY_OPENAI_CHAT_URL = '/.netlify/functions/openai-chat';

export function isGpt6Model(model?: string): boolean {
  return typeof model === 'string' && model.startsWith('gpt-6');
}

/**
 * Sampling/reasoning params for one request. GPT-6 models get reasoning_effort
 * (default 'none') and temperature only when effort is 'none'. Older models keep
 * their temperature exactly as before.
 */
export function modelSamplingParams(
  model: string | undefined,
  temperature: number | undefined,
  reasoningEffort: ReasoningEffort | undefined,
  defaultTemperature = 0.7
): { temperature?: number; reasoning_effort?: ReasoningEffort } {
  if (!isGpt6Model(model)) {
    return { temperature: temperature ?? defaultTemperature };
  }
  const effort = reasoningEffort ?? LIGHT_REASONING_EFFORT;
  return effort === 'none'
    ? { reasoning_effort: effort, temperature: temperature ?? defaultTemperature }
    : { reasoning_effort: effort };
}
