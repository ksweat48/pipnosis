/**
 * Alpha model shadow comparison â€” MODEL-SWITCH-2026-11-29.
 *
 * After every primary Alpha response, the same prompt is sent to the shadow model
 * (gpt-6.1-terra, reasoning low). The shadow verdict is LOGGED ONLY:
 *   - never returned to the coordinator, never shown to users, never opens trades
 *   - fire-and-forget: Alpha's result is never awaited on, delayed, or changed by it
 *   - every failure is swallowed (own fetch, own timeout; does not use the shared
 *     openai-client queue or circuit breaker)
 *
 * Log destinations (no new tables):
 *   - alpha_audit_incidents row, incident_type='model_shadow', metadata = { alpha, shadow, agree_action }
 *     (also records Alpha's own win_probability for every response, including ones
 *      that never reach alpha_decisions)
 *   - browser console line prefixed [TERRA_SHADOW]
 *   - Netlify openai-chat function log line prefixed [TERRA_SHADOW] (request_type=alpha_shadow)
 */

import { supabase } from '../lib/supabase';
import {
  ALPHA_SHADOW_ENABLED,
  ALPHA_SHADOW_MODEL,
  ALPHA_SHADOW_REASONING_EFFORT,
  ALPHA_SHADOW_TIMEOUT_MS,
  ALPHA_MAX_COMPLETION_TOKENS,
  NETLIFY_OPENAI_CHAT_URL,
} from '../config/llm-models';

interface ShadowMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AlphaShadowInput {
  symbol: string;
  style: string;
  messages: ShadowMessage[];
  responseFormat: unknown;
  alpha: {
    model: string;
    content: string;
    latencyMs: number;
    promptTokens: number;
    completionTokens: number;
  };
}

function extractVerdict(content: string | null | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(content || '');
    return {
      action: parsed.action ?? null,
      win_probability: parsed.win_probability ?? null,
      confidence: parsed.confidence ?? null,
      entry: parsed.entry ?? null,
      stopLoss: parsed.stopLoss ?? null,
      takeProfit: parsed.takeProfit ?? null,
      entry_mode: parsed.entry_mode ?? null,
    };
  } catch {
    return { parse_error: true };
  }
}

async function runShadow(input: AlphaShadowInput): Promise<void> {
  const startedAt = Date.now();
  const alphaVerdict = extractVerdict(input.alpha.content);
  let shadowVerdict: Record<string, unknown> = {};
  let errorMessage: string | null = null;
  let usage: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } = {};
  let finishReason: string | null = null;

  try {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) {
      throw new Error('no user session');
    }
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), ALPHA_SHADOW_TIMEOUT_MS);
    try {
      const response = await fetch(NETLIFY_OPENAI_CHAT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          messages: input.messages,
          model: ALPHA_SHADOW_MODEL,
          reasoning_effort: ALPHA_SHADOW_REASONING_EFFORT,
          max_tokens: ALPHA_MAX_COMPLETION_TOKENS,
          requestType: 'alpha_shadow',
          endpoint: 'alpha-shadow',
          response_format: input.responseFormat,
        }),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${String(data?.error ?? '').slice(0, 200)}`);
      }
      usage = data?.usage ?? {};
      finishReason = data?.choices?.[0]?.finish_reason ?? null;
      shadowVerdict = extractVerdict(data?.choices?.[0]?.message?.content);
    } finally {
      clearTimeout(timeoutId);
    }
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  }

  const shadowLatencyMs = Date.now() - startedAt;
  const agreeAction = errorMessage ? null : shadowVerdict.action === alphaVerdict.action;

  console.log('[TERRA_SHADOW]', JSON.stringify({
    symbol: input.symbol,
    alpha_model: input.alpha.model,
    alpha_action: alphaVerdict.action ?? null,
    alpha_win_probability: alphaVerdict.win_probability ?? null,
    shadow_model: ALPHA_SHADOW_MODEL,
    shadow_action: shadowVerdict.action ?? null,
    shadow_win_probability: shadowVerdict.win_probability ?? null,
    agree_action: agreeAction,
    shadow_latency_ms: shadowLatencyMs,
    error: errorMessage,
  }));

  const { error: insertError } = await supabase.from('alpha_audit_incidents').insert({
    symbol: input.symbol,
    style: input.style,
    incident_type: 'model_shadow',
    prompt_tokens: usage.prompt_tokens ?? null,
    completion_tokens: usage.completion_tokens ?? null,
    cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? null,
    finish_reason: finishReason,
    model: ALPHA_SHADOW_MODEL,
    strict_mode: true,
    error_message: errorMessage,
    metadata: {
      alpha: {
        model: input.alpha.model,
        ...alphaVerdict,
        latency_ms: input.alpha.latencyMs,
        prompt_tokens: input.alpha.promptTokens,
        completion_tokens: input.alpha.completionTokens,
      },
      shadow: {
        model: ALPHA_SHADOW_MODEL,
        reasoning_effort: ALPHA_SHADOW_REASONING_EFFORT,
        ...shadowVerdict,
        latency_ms: shadowLatencyMs,
      },
      agree_action: agreeAction,
    },
  });
  if (insertError) {
    console.warn('[TERRA_SHADOW] alpha_audit_incidents insert failed (non-fatal):', insertError.message);
  }
}

/** Fire-and-forget. Never throws, never returns a value the caller could depend on. */
export function fireAlphaShadowComparison(input: AlphaShadowInput): void {
  if (!ALPHA_SHADOW_ENABLED) return;
  try {
    runShadow(input).catch((error) => {
      console.warn('[TERRA_SHADOW] shadow run failed (non-fatal):', error instanceof Error ? error.message : error);
    });
  } catch {
    // Never let the shadow affect Alpha.
  }
}
