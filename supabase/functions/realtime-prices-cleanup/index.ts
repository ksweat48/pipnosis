// CCIP-2026-1129B: Netlify → Bolt edge-function migration (wave 2, scheduled).
// Port of netlify/functions/realtime-prices-cleanup.ts (hourly cron).
// Invoked by pg_cron via HTTP POST; DB-only work through existing RPCs.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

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
