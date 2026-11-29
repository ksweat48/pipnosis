// CCIP-2026-1129B: Netlify → Bolt edge-function migration (wave 2, scheduled).
// Port of netlify/functions/compute-daily-pip-index.ts (daily 00:00 UTC cron).
// The PIP Utility Index engine is ported inline (edge functions cannot share
// code); calculation logic is unchanged. Manual-trigger path preserved via
// authenticated HTTP POST.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

const EPSILON = 0.01;

function normalizeMetric(value: number, bounds: { min: number; max: number }): number {
  const clipped = Math.max(bounds.min, Math.min(bounds.max, value));
  const range = bounds.max - bounds.min;
  if (range === 0) return 0;
  return (clipped - bounds.min) / range;
}

interface IndexState {
  normalization_bounds: Record<string, { min: number; max: number }>;
  weight_credits: number;
  weight_burn: number;
  weight_stake: number;
  weight_active: number;
  previous_smoothed_index: number;
  alpha: number;
  base_utility_value: number;
}

async function computeDailyIndex(supabase: any) {
  const dateStr = new Date().toISOString().split('T')[0];

  console.log(`Computing daily PIP Utility Index for ${dateStr}`);

  const { data: state, error: stateError } = await supabase
    .from('pip_utility_index_state')
    .select('*')
    .eq('id', 1)
    .single();
  if (stateError) throw new Error(`Failed to fetch index state: ${stateError.message}`);
  const idxState = state as IndexState;

  const { data: metrics } = await supabase.rpc('get_pip_index_metrics_30d');
  const m = (metrics || {
    credits_spent_30d: 0,
    pip_burned_30d: 0,
    staked_ratio: 0,
    active_users_30d: 0,
    liquid_supply_ratio: 0,
  }) as Record<string, number>;

  const normalizedMetrics = {
    credits_spent: normalizeMetric(Number(m.credits_spent_30d), idxState.normalization_bounds.credits_spent),
    pip_burned: normalizeMetric(Number(m.pip_burned_30d), idxState.normalization_bounds.pip_burned),
    staked_ratio: normalizeMetric(Number(m.staked_ratio), idxState.normalization_bounds.staked_ratio),
    active_users: normalizeMetric(Number(m.active_users_30d), idxState.normalization_bounds.active_users),
    liquid_supply_ratio: normalizeMetric(
      Number(m.liquid_supply_ratio),
      idxState.normalization_bounds.liquid_supply_ratio
    ),
  };

  const weights = {
    credits: idxState.weight_credits,
    burn: idxState.weight_burn,
    stake: idxState.weight_stake,
    active: idxState.weight_active,
  };

  const supplyPressure = normalizedMetrics.liquid_supply_ratio;
  const usageScore =
    weights.credits * normalizedMetrics.credits_spent +
    weights.burn * normalizedMetrics.pip_burned +
    weights.stake * normalizedMetrics.staked_ratio +
    weights.active * normalizedMetrics.active_users;
  const rawIndex = usageScore / Math.max(supplyPressure, EPSILON);
  const smoothedIndex = idxState.previous_smoothed_index * (1 - idxState.alpha) + rawIndex * idxState.alpha;
  const displayValueUsd = idxState.base_utility_value * smoothedIndex;

  const { error: insertError } = await supabase.from('pip_utility_index_history').insert({
    date: dateStr,
    credits_spent_30d: m.credits_spent_30d,
    pip_burned_30d: m.pip_burned_30d,
    staked_ratio: m.staked_ratio,
    active_users_30d: m.active_users_30d,
    liquid_supply_ratio: m.liquid_supply_ratio,
    raw_index: rawIndex,
    smoothed_index: smoothedIndex,
    display_value_usd: displayValueUsd,
    computation_metadata: {
      weights,
      normalized_metrics: normalizedMetrics,
      usage_score: usageScore,
      supply_pressure: supplyPressure,
      normalization_bounds: idxState.normalization_bounds,
    },
  });

  if (insertError && !insertError.message.includes('duplicate key')) {
    throw new Error(`Failed to store index history: ${insertError.message}`);
  }

  await supabase
    .from('pip_utility_index_state')
    .update({
      last_computed_date: dateStr,
      previous_smoothed_index: smoothedIndex,
      updated_at: new Date().toISOString(),
    })
    .eq('id', 1);

  console.log('PIP Utility Index computed successfully', { date: dateStr, raw_index: rawIndex });
  return { date: dateStr, raw_index: rawIndex, smoothed_index: smoothedIndex, display_value_usd: displayValueUsd };
}

// AUTH-FIX 2026-11-29 (Pipnosis audit): this function is meant to be called ONLY by pg_cron.
// The public anon key is shipped in the website, so "has the anon key" is not authentication.
// pg_cron now sends a shared secret in the x-cron-secret header (value stored in Supabase Vault
// as 'pipnosis_cron_secret'); the same value must be set as the CRON_SECRET edge-function secret.
// Fails closed: if CRON_SECRET is missing, every call is rejected.
function cronAuthFailure(req: Request): Response | null {
  const expected = Deno.env.get('CRON_SECRET') ?? '';
  const got = req.headers.get('x-cron-secret') ?? '';
  let diff = expected.length === got.length ? 0 : 1;
  for (let i = 0; i < Math.max(expected.length, got.length); i++) {
    diff |= (expected.charCodeAt(i) || 0) ^ (got.charCodeAt(i) || 0);
  }
  if (expected.length >= 32 && diff === 0) return null;
  return new Response(JSON.stringify({ error: 'Unauthorized' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  const cronDenied = cronAuthFailure(req);
  if (cronDenied) return cronDenied;

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseKey) {
      return new Response(JSON.stringify({ success: false, error: 'Server configuration missing' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { createClient } = await import('npm:@supabase/supabase-js@2');
    const supabase = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false } });

    const result = await computeDailyIndex(supabase);
    return new Response(
      JSON.stringify({ success: true, message: 'PIP Utility Index computed successfully', result }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error('Failed to compute daily PIP Utility Index:', message);

    try {
      const supabaseUrl = Deno.env.get('SUPABASE_URL');
      const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
      if (supabaseUrl && supabaseKey) {
        const { createClient } = await import('npm:@supabase/supabase-js@2');
        const supabase = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false } });
        await supabase.from('governance_alerts').insert({
          alert_type: 'pip_index_computation_error',
          severity: 'high',
          message: `Failed to compute daily PIP Utility Index: ${message}`,
          metadata: { error: message, timestamp: new Date().toISOString() },
        });
      }
    } catch (alertErr) {
      console.error('Failed to log error alert', alertErr);
    }

    return new Response(JSON.stringify({ success: false, error: message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});