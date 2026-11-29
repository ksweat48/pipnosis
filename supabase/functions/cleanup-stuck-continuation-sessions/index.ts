// CCIP-2026-1129B: Netlify → Bolt edge-function migration (wave 2, scheduled).
// Port of netlify/functions/cleanup-stuck-continuation-sessions.ts (*/1 cron).
// Safety contract preserved: never close a session with open trades; audit
// trail via goal_notifications; generic client errors, detail server-side.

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

  const startTime = Date.now();
  console.log('[Continuation Cleanup] Starting periodic cleanup...');

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseKey) {
      return new Response(JSON.stringify({ error: 'Server configuration missing' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { createClient } = await import('npm:@supabase/supabase-js@2');
    const supabase = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false },
    });

    const { data: stuckSessions, error: fetchError } = await supabase
      .from('goal_sessions')
      .select('id, user_id, awaiting_continuation_since, status')
      .eq('status', 'awaiting_continuation')
      .not('awaiting_continuation_since', 'is', null)
      .lt('awaiting_continuation_since', new Date(Date.now() - 60 * 1000).toISOString());

    if (fetchError) {
      console.error('[Continuation Cleanup] Error fetching stuck sessions:', fetchError.message);
      return new Response(
        JSON.stringify({ error: 'Failed to fetch stuck sessions' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    if (!stuckSessions || stuckSessions.length === 0) {
      return new Response(
        JSON.stringify({
          success: true,
          message: 'No stuck sessions',
          cleaned: 0,
          blocked: 0,
          duration_ms: Date.now() - startTime,
        }),
        { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    console.log(`[Continuation Cleanup] Found ${stuckSessions.length} stuck sessions`);

    let cleanedCount = 0;
    let blockedCount = 0;

    for (const session of stuckSessions) {
      const secondsElapsed = Math.floor(
        (Date.now() - new Date(session.awaiting_continuation_since!).getTime()) / 1000
      );

      console.log(`[Continuation Cleanup] Processing session ${session.id} (stuck for ${secondsElapsed}s)`);

      const { data: openTrades, error: tradesError } = await supabase
        .from('goal_session_trades')
        .select('id')
        .eq('goal_session_id', session.id)
        .eq('status', 'open')
        .limit(1);

      if (tradesError) {
        console.error(`[Continuation Cleanup] Error checking trades for session ${session.id}:`, tradesError.message);
        continue;
      }

      const hasOpenTrades = openTrades && openTrades.length > 0;

      if (hasOpenTrades) {
        console.warn(`[Continuation Cleanup] Session ${session.id} has OPEN TRADES - BLOCKING auto-close (safety)`);

        const { error: updateError } = await supabase
          .from('goal_sessions')
          .update({
            status: 'in_trade',
            awaiting_continuation_since: null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', session.id);

        if (updateError) {
          console.error(`[Continuation Cleanup] Error updating session ${session.id}:`, updateError.message);
        } else {
          blockedCount++;
        }
        continue;
      }

      const { error: closeError } = await supabase
        .from('goal_sessions')
        .update({
          status: 'system_stopped',
          completed_at: new Date().toISOString(),
          awaiting_continuation_since: null,
          updated_at: new Date().toISOString(),
        })
        .eq('id', session.id);

      if (closeError) {
        console.error(`[Continuation Cleanup] Error closing session ${session.id}:`, closeError.message);
        continue;
      }

      console.log(`[Continuation Cleanup] Closed session ${session.id} (${secondsElapsed}s elapsed, no open trades)`);
      cleanedCount++;

      try {
        await supabase.from('goal_notifications').insert({
          user_id: session.user_id,
          goal_session_id: session.id,
          type: 'session_ended',
          title: 'Session Auto-Closed',
          message: `Your session was automatically closed after ${secondsElapsed} seconds with no response.`,
          priority: 'medium',
          metadata: {
            session_id: session.id,
            reason: 'continuation_timeout',
            timeout_seconds: 60,
            actual_seconds: secondsElapsed,
            open_trades_check: false,
            auto_closed_by: 'cleanup_function',
          },
        });
      } catch (notifError) {
        console.error(`[Continuation Cleanup] Error creating notification for session ${session.id}:`, notifError);
      }
    }

    console.log(`[Continuation Cleanup] Cleanup complete: ${cleanedCount} closed, ${blockedCount} blocked`);

    return new Response(
      JSON.stringify({
        success: true,
        cleaned: cleanedCount,
        blocked: blockedCount,
        total_found: stuckSessions.length,
        duration_ms: Date.now() - startTime,
        timestamp: new Date().toISOString(),
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('[Continuation Cleanup] Fatal error:', error);
    return new Response(JSON.stringify({ error: 'Cleanup failed' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});