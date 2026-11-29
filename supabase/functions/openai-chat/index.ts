// CCIP-2026-1129B: Netlify → Bolt migration (openai-chat).
// Port of netlify/functions/openai-chat.ts to Deno Edge Function.
// All doctrine comments preserved in the Netlify source; timeout budget
// invariants unchanged. Secrets from Deno.env (vault-managed).

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY");
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const supabaseHeaders = {
  'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
  'apikey': SUPABASE_SERVICE_ROLE_KEY,
  'Content-Type': 'application/json'
};

// Timeout configuration — invariants preserved from the Netlify source
// (CCIP-2026-0511T): self-kill at 58s, OpenAI abort at 52s, rate-limit RPC 2s.
const FUNCTION_TIMEOUT_MS = 58000;
const OPENAI_REQUEST_TIMEOUT_MS = 52000;
const RATE_LIMIT_CHECK_TIMEOUT_MS = 2000;

// AUTH-FIX 2026-11-29: signed-in users can no longer pick any model or any output size
// on our OpenAI key. Add a model here when the app switches (e.g. the GPT-6 migration).
const ALLOWED_MODELS = new Set(['gpt-4o', 'gpt-4o-2024-08-06', 'gpt-4o-mini', 'gpt-6-luna', 'gpt-6.1-terra']);
const MAX_COMPLETION_TOKENS_CAP = 6000;
const MAX_MESSAGES = 40;
const MAX_TOTAL_CHARS = 200_000;
// When the rate-limit RPC errors or times out, refuse instead of letting the call through.
const RATE_LIMIT_FAIL_CLOSED = true;

const MODEL_PRICING: Record<string, { input: number; output: number }> = {
  'gpt-4o': { input: 0.0025, output: 0.010 },
  'gpt-4o-mini': { input: 0.00015, output: 0.0006 },
  'gpt-4-turbo': { input: 0.01, output: 0.03 },
  'gpt-4': { input: 0.03, output: 0.06 }
};

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface ChatRequest {
  messages: ChatMessage[];
  model?: string;
  temperature?: number;
  max_tokens?: number;
  requestType?: string;
  endpoint?: string;
  response_format?: {
    type: 'json_schema';
    json_schema: {
      name: string;
      strict?: boolean;
      schema: Record<string, unknown>;
    };
  } | { type: 'json_object' };
}

function calculateCost(model: string, promptTokens: number, completionTokens: number): number {
  const pricing = MODEL_PRICING[model] || MODEL_PRICING['gpt-4o-mini'];
  const inputCost = (promptTokens / 1000) * pricing.input;
  const outputCost = (completionTokens / 1000) * pricing.output;
  return inputCost + outputCost;
}

function json(statusCode: number, body: unknown, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: statusCode,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', ...extraHeaders }
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const startTime = Date.now();

  try {
    if (req.method !== 'POST') {
      return json(405, { error: 'Method not allowed' });
    }

    if (!OPENAI_API_KEY) {
      console.error('[OpenAI Proxy] OPENAI_API_KEY not configured');
      return json(500, { error: 'OpenAI API key not configured' });
    }

    const authHeader = req.headers.get('authorization') || req.headers.get('Authorization');
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      console.error('[OpenAI Proxy] Missing or invalid authorization header');
      return json(401, { error: 'Unauthorized', message: 'Valid authorization token required' });
    }

    // The frontend sends the user's Supabase access token; verify it against
    // auth.users to identify the caller (identical to the Netlify flow).
    const token = authHeader.replace('Bearer ', '');
    let userId: string;
    try {
      const authRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'apikey': SUPABASE_SERVICE_ROLE_KEY
        }
      });
      if (!authRes.ok) {
        console.error('[OpenAI Proxy] Invalid token:', authRes.status);
        return json(401, { error: 'Unauthorized', message: 'Invalid or expired token' });
      }
      const user = await authRes.json();
      if (!user || !user.id) {
        return json(401, { error: 'Unauthorized', message: 'Invalid or expired token' });
      }
      userId = user.id;
      console.log(`[OpenAI Proxy] Authenticated user: ${userId}`);
    } catch (error) {
      console.error('[OpenAI Proxy] Authentication error:', error);
      return json(401, { error: 'Unauthorized', message: 'Authentication failed' });
    }

    // Fast-fail rate limit check with timeout
    try {
      const rateLimitCheckPromise = fetch(`${SUPABASE_URL}/rest/v1/rpc/check_rate_limit`, {
        method: 'POST',
        headers: supabaseHeaders,
        body: JSON.stringify({ p_user_id: userId })
      }).then(r => r.json());

      const rateLimitTimeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Rate limit check timeout')), RATE_LIMIT_CHECK_TIMEOUT_MS)
      );

      const rateLimitCheck = await Promise.race([rateLimitCheckPromise, rateLimitTimeout]);

      if (rateLimitCheck && !rateLimitCheck.allowed) {
        console.warn(`[OpenAI Proxy] Rate limit exceeded for user ${userId}: ${rateLimitCheck.reason}`);
        const resetAt = rateLimitCheck.reset_at ? new Date(rateLimitCheck.reset_at).getTime() : Date.now() + 3600000;
        const resetInSeconds = Math.max(0, Math.ceil((resetAt - Date.now()) / 1000));
        return json(429, {
          error: 'Rate limit exceeded',
          source: 'internal',
          message: rateLimitCheck.message,
          reason: rateLimitCheck.reason,
          resetIn: resetInSeconds,
          resetAt: new Date(resetAt).toISOString()
        }, {
          'X-RateLimit-Remaining-Hourly': String(rateLimitCheck.hourly_remaining || 0),
          'X-RateLimit-Remaining-Daily': String(rateLimitCheck.daily_remaining || 0),
          'X-RateLimit-Reset': String(Math.floor(resetAt / 1000))
        });
      }

      if (rateLimitCheck) {
        console.log(`[OpenAI Proxy] Rate limit OK: ${rateLimitCheck.hourly_remaining} hourly, ${rateLimitCheck.daily_remaining} daily remaining`);
      }
    } catch (error) {
      console.warn('[OpenAI Proxy] Rate limit check failed:', (error as Error).message);
      if (RATE_LIMIT_FAIL_CLOSED) {
        return json(503, { error: 'Rate limit check unavailable', source: 'internal', retryAfterMs: 3000 });
      }
    }

    const body: ChatRequest = await req.json();

    if (!body.messages || !Array.isArray(body.messages)) {
      return json(400, { error: 'Invalid request: messages array required' });
    }

    for (let i = 0; i < body.messages.length; i++) {
      const msg = body.messages[i];
      if (msg.content === null || msg.content === undefined) {
        console.error(`[OpenAI Proxy] ERROR - messages[${i}].content is ${msg.content}`);
        return json(400, {
          error: 'Invalid request: message content cannot be null or undefined',
          messageIndex: i,
          requestType: body.requestType
        });
      }
      if (typeof msg.content !== 'string') {
        console.error(`[OpenAI Proxy] ERROR - messages[${i}].content is type ${typeof msg.content}, not string`);
        return json(400, {
          error: 'Invalid request: message content must be a string',
          messageIndex: i,
          contentType: typeof msg.content
        });
      }
    }

    // AUTH-FIX: bound what a signed-in caller can spend per request.
    const model = body.model || 'gpt-4o-mini';
    if (!ALLOWED_MODELS.has(model)) {
      return json(400, { error: 'Model not allowed' });
    }
    if (body.messages.length > MAX_MESSAGES
        || body.messages.reduce((n, m) => n + m.content.length, 0) > MAX_TOTAL_CHARS) {
      return json(413, { error: 'Request too large' });
    }

    // CCIP-DEGENERATE-FIX-2026-04-14: max_completion_tokens ONLY (never max_tokens).
    const tokenBudget = Math.min(Math.max(1, Number(body.max_tokens) || 2000), MAX_COMPLETION_TOKENS_CAP);
    const requestPayload: Record<string, unknown> = {
      model,
      messages: body.messages,
      temperature: typeof body.temperature === 'number' ? body.temperature : 0.7,
      max_completion_tokens: tokenBudget,
      stream: false,
      store: false,
      ...(body.response_format ? { response_format: body.response_format } : {})
    };

    const rfAny = requestPayload.response_format as
      | { type?: string; json_schema?: { name?: string; strict?: boolean } }
      | undefined;
    console.log(
      `[OpenAI Proxy] Calling OpenAI API: model=${requestPayload.model}, messages=${body.messages.length}, max_completion_tokens=${tokenBudget}, ` +
      `response_format=${rfAny?.type ?? 'none'}, schema_name=${rfAny?.json_schema?.name ?? 'none'}, strict=${rfAny?.json_schema?.strict === true}, store=false`
    );

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), OPENAI_REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${OPENAI_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestPayload),
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      const latency = Date.now() - startTime;

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[OpenAI Proxy] OpenAI API error: ${response.status}`, errorText);

        let openAiErrorCode: string | null = null;
        let openAiErrorMessage: string | null = null;
        try {
          const parsed = JSON.parse(errorText);
          openAiErrorCode = parsed?.error?.code || null;
          openAiErrorMessage = parsed?.error?.message || null;
        } catch {
          // errorText is not JSON — leave codes null
        }

        const errorLogMessage = openAiErrorMessage
          ? `${openAiErrorCode || 'unknown'}: ${openAiErrorMessage}`.substring(0, 500)
          : errorText.substring(0, 500);

        // Fire-and-forget usage log (direct insert, then RPC fallback)
        fetch(`${SUPABASE_URL}/rest/v1/openai_usage_log`, {
          method: 'POST',
          headers: supabaseHeaders,
          body: JSON.stringify({
            user_id: userId,
            model: requestPayload.model,
            prompt_tokens: 0,
            completion_tokens: 0,
            total_tokens: 0,
            cost_usd: 0,
            endpoint: body.endpoint || 'unknown',
            request_type: body.requestType || 'unknown',
            success: false,
            error_message: errorLogMessage,
            error_code: openAiErrorCode,
            latency_ms: latency
          })
        }).then(r => {
          if (!r.ok) {
            return fetch(`${SUPABASE_URL}/rest/v1/rpc/log_openai_usage`, {
              method: 'POST',
              headers: supabaseHeaders,
              body: JSON.stringify({
                p_user_id: userId,
                p_model: requestPayload.model,
                p_prompt_tokens: 0,
                p_completion_tokens: 0,
                p_total_tokens: 0,
                p_cost_usd: 0,
                p_endpoint: body.endpoint || 'unknown',
                p_request_type: body.requestType || 'unknown',
                p_success: false,
                p_error_message: errorLogMessage,
                p_latency_ms: latency
              })
            });
          }
        }).catch(e => console.error('[OpenAI Proxy] Logging failed:', e));

        if (response.status === 429) {
          const retryAfter = response.headers.get('retry-after') || response.headers.get('Retry-After');
          const retryAfterMs = retryAfter ? parseInt(retryAfter, 10) * 1000 : 3000;

          const isPermanentQuotaFailure = openAiErrorCode === 'insufficient_quota';

          if (isPermanentQuotaFailure) {
            console.error('[OpenAI Proxy] BILLING QUOTA EXHAUSTED — retries will not help.');
            return json(429, {
              error: 'OpenAI quota exhausted',
              source: 'openai',
              errorCode: 'insufficient_quota',
              retryAfterMs: 0,
              message: 'OpenAI billing quota is exhausted. Add credits at platform.openai.com to restore service.'
            });
          }

          return json(429, {
            error: 'OpenAI service temporarily busy',
            source: 'openai',
            errorCode: openAiErrorCode || 'rate_limit_exceeded',
            retryAfterMs,
            message: 'OpenAI is temporarily rate limiting requests. The system will retry automatically.'
          });
        }

        return json(response.status, {
          error: 'OpenAI API error',
          source: 'openai',
          errorCode: openAiErrorCode,
          details: errorText,
          status: response.status
        });
      }

      const data = await response.json();
      const usage = data.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      const cost = calculateCost(requestPayload.model as string, usage.prompt_tokens, usage.completion_tokens);

      console.log(`[OpenAI Proxy] Success: ${usage.total_tokens} tokens, $${cost.toFixed(6)}, ${latency}ms`);

      // Fire and forget — rate-limit increment + usage logging
      fetch(`${SUPABASE_URL}/rest/v1/rpc/increment_rate_limit`, {
        method: 'POST',
        headers: supabaseHeaders,
        body: JSON.stringify({ p_user_id: userId })
      }).catch(e => console.error('[OpenAI Proxy] Rate limit increment failed:', e));

      fetch(`${SUPABASE_URL}/rest/v1/rpc/log_openai_usage`, {
        method: 'POST',
        headers: supabaseHeaders,
        body: JSON.stringify({
          p_user_id: userId,
          p_model: requestPayload.model,
          p_prompt_tokens: usage.prompt_tokens,
          p_completion_tokens: usage.completion_tokens,
          p_total_tokens: usage.total_tokens,
          p_cost_usd: cost,
          p_endpoint: body.endpoint || 'unknown',
          p_request_type: body.requestType || 'unknown',
          p_success: true,
          p_error_message: null,
          p_latency_ms: latency
        })
      }).catch(e => console.error('[OpenAI Proxy] Usage logging failed:', e));

      return json(200, data);

    } catch (fetchError) {
      clearTimeout(timeoutId);

      if (fetchError instanceof Error && fetchError.name === 'AbortError') {
        console.error('[OpenAI Proxy] ⏱️ OpenAI request timeout after', OPENAI_REQUEST_TIMEOUT_MS, 'ms');
        return json(504, {
          error: 'OpenAI request timeout',
          message: 'OpenAI API did not respond in time. Please try again.'
        });
      }

      throw fetchError;
    }
  } catch (error) {
    console.error('[OpenAI Proxy] ❌ Error:', error);
    const latency = Date.now() - startTime;
    const failedUserId = typeof userId === 'string' ? userId : null;

    try {
      fetch(`${SUPABASE_URL}/rest/v1/rpc/log_openai_usage`, {
        method: 'POST',
        headers: supabaseHeaders,
        body: JSON.stringify({
          p_user_id: failedUserId,
          p_model: 'unknown',
          p_prompt_tokens: 0,
          p_completion_tokens: 0,
          p_total_tokens: 0,
          p_cost_usd: 0,
          p_endpoint: 'unknown',
          p_request_type: 'unknown',
          p_success: false,
          p_error_message: error instanceof Error ? error.message.substring(0, 500) : 'Unknown error',
          p_latency_ms: latency
        })
      }).catch(e => console.error('[OpenAI Proxy] Failed to log error:', e));
    } catch {
      // Ignore logging failures
    }

    return json(500, {
      error: 'Internal server error',
      message: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});