// CCIP-2026-1129B: Netlify → Bolt edge-function migration (wave 2, scheduled).
// Port of netlify/functions/realtime-prices-cleanup.ts (hourly cron).
// Invoked by pg_cron via HTTP POST; DB-only work through existing RPCs.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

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

  const executionId = `cleanup_${Date.now()}`;
  const startTime = Date.now();

  console.log(`[Cleanup:${executionId}] Starting hourly data cleanup...`);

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
    const supabase = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false },
    });

    const { data: priceResult, error: priceError } = await supabase.rpc(
      'cleanup_old_realtime_prices_batch',
      { batch_size: 10000 }
    );

    if (priceError) {
      console.error(`[Cleanup:${executionId}] Price cleanup error:`, priceError.message);
    } else {
      console.log(`[Cleanup:${executionId}] Price cleanup: ${priceResult || 0} rows deleted`);
    }

    const { data: logResult, error: logError } = await supabase.rpc('cleanup_old_log_data_batched', {
      max_rows_per_table: 50000,
    });

    if (logError) {
      console.error(`[Cleanup:${executionId}] Log cleanup error:`, logError.message);
    } else {
      console.log(`[Cleanup:${executionId}] Log cleanup results:`, JSON.stringify(logResult));
      if (logResult?.has_more) {
        console.log(`[Cleanup:${executionId}] More rows to clean - will continue next hour`);
      }
    }

    return new Response(
      JSON.stringify({
        success: true,
        executionId,
        priceRecordsDeleted: priceResult || 0,
        logCleanupResults: logResult || {},
        durationMs: Date.now() - startTime,
        timestamp: new Date().toISOString(),
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error(`[Cleanup:${executionId}] Unexpected error:`, error);
    return new Response(
      JSON.stringify({
        success: false,
        executionId,
        error: error instanceof Error ? error.message : 'Unknown error',
        timestamp: new Date().toISOString(),
      }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});