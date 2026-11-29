// CCIP-2026-1129E: Netlify → Bolt migration (autonomous-midtrade-executor).
// Port of netlify/functions/autonomous-midtrade-executor.ts to Deno Edge Function.
// Scheduled by pg_cron every minute (net.http_post with anon key).

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Client-Info, Apikey",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const supabaseHeaders = {
  'Authorization': `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
  'apikey': SUPABASE_SERVICE_ROLE_KEY,
  'Content-Type': 'application/json'
};

const MAX_EXECUTION_TIME_MS = 9000;

interface ExpiredAlert {
  id: string;
  user_id: string;
  title: string;
  message: string;
  type: string;
  metadata: any;
  created_at: string;
  auto_execute_at: string;
}

interface Position {
  id: string;
  status: string;
  symbol: string;
  direction: 'buy' | 'sell';
  entry_price: number;
  current_pnl: number;
  goal_session_id: string;
}

async function getCurrentPrice(symbol: string): Promise<{ bid: number; ask: number } | null> {
  try {
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/realtime_prices?select=bid,ask&symbol=eq.${encodeURIComponent(symbol)}&order=created_at.desc&limit=1`,
      { headers: supabaseHeaders }
    );
    const rows: Array<{ bid: string; ask: string }> = res.ok ? await res.json() : [];
    if (rows.length === 0) {
      console.error(`[AutonomousMidTrade] No price for ${symbol}`);
      return null;
    }
    return { bid: parseFloat(rows[0].bid), ask: parseFloat(rows[0].ask) };
  } catch (error) {
    console.error(`[AutonomousMidTrade] Error fetching price:`, error);
    return null;
  }
}

async function sendExecutionNotification(
  userId: string,
  position: Position,
  closePrice: number,
  closeReason: string
): Promise<void> {
  try {
    const actionText = closeReason === 'alpha_emergency_exit'
      ? 'emergency exit'
      : closeReason === 'alpha_early_tp'
      ? 'early profit taking'
      : 'mid-trade recommendation';

    await fetch(`${SUPABASE_URL}/rest/v1/goal_notifications`, {
      method: 'POST',
      headers: supabaseHeaders,
      body: JSON.stringify({
        user_id: userId,
        type: 'trade_auto_closed',
        title: `${position.symbol} Auto-Closed`,
        message: `Your ${position.symbol} position was automatically closed due to ${actionText}. Close price: ${closePrice.toFixed(5)}`,
        metadata: {
          symbol: position.symbol,
          close_price: closePrice,
          close_reason: closeReason,
          auto_executed: true,
          executed_at: new Date().toISOString()
        },
        requires_user_alert: true,
        send_push: true,
        created_at: new Date().toISOString()
      })
    });

    console.log(`[AutonomousMidTrade] Push notification queued for user ${userId}`);
  } catch (error) {
    console.error(`[AutonomousMidTrade] Failed to send notification:`, error);
  }
}

async function executeAlertAction(
  alert: ExpiredAlert,
  executionId: string
): Promise<{ success: boolean; reason?: string }> {
  try {
    const positionId = alert.metadata?.position_id || alert.metadata?.tradeId;
    if (!positionId) {
      return { success: false, reason: 'No position ID in alert metadata' };
    }

    const posRes = await fetch(
      `${SUPABASE_URL}/rest/v1/goal_session_trades?select=id,status,symbol,direction,entry_price,current_pnl,goal_session_id&id=eq.${positionId}`,
      { headers: supabaseHeaders }
    );
    const positions: Position[] = posRes.ok ? await posRes.json() : [];

    if (positions.length === 0) {
      return { success: false, reason: 'Position not found' };
    }

    const position = positions[0];

    if (position.status !== 'open') {
      return { success: false, reason: `Position already ${position.status}` };
    }

    const price = await getCurrentPrice(position.symbol);
    if (!price) {
      return { success: false, reason: 'No current price available' };
    }

    const closePrice = position.direction === 'buy' ? price.bid : price.ask;

    const closeReason = alert.type === 'midtrade_exit_immediately'
      ? 'alpha_override'
      : alert.type === 'midtrade_take_profit_early'
      ? 'alpha_override'
      : 'ai_decision';

    console.log(`[AutonomousMidTrade:${executionId}] Executing closure for ${position.symbol}: ${closeReason}`);

    const closeRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/close_goal_session_trade`, {
      method: 'POST',
      headers: supabaseHeaders,
      body: JSON.stringify({
        p_trade_id: positionId,
        p_close_price: closePrice,
        p_close_reason: closeReason,
        p_goal_session_id: position.goal_session_id,
        p_force_close: false
      })
    });

    if (!closeRes.ok) {
      const errText = await closeRes.text();
      console.error(`[AutonomousMidTrade:${executionId}] Failed to close position:`, errText);
      return { success: false, reason: errText.substring(0, 300) };
    }

    console.log(`[AutonomousMidTrade:${executionId}] ✅ Position closed at ${closePrice}`);

    await sendExecutionNotification(alert.user_id, position, closePrice, closeReason);

    return { success: true };
  } catch (error) {
    console.error(`[AutonomousMidTrade] Exception executing alert:`, error);
    return {
      success: false,
      reason: error instanceof Error ? error.message : 'Unknown error'
    };
  }
}

async function markAlertExecuted(
  alertId: string,
  success: boolean,
  reason?: string
): Promise<void> {
  try {
    await fetch(
      `${SUPABASE_URL}/rest/v1/goal_notifications?id=eq.${alertId}`,
      {
        method: 'PATCH',
        headers: supabaseHeaders,
        body: JSON.stringify({
          executed: true,
          metadata: {
            execution_success: success,
            execution_reason: reason,
            executed_at: new Date().toISOString()
          }
        })
      }
    );
  } catch (error) {
    console.error(`[AutonomousMidTrade] Failed to mark alert as executed:`, error);
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

async function handle(): Promise<Response> {
  const executionId = `midtrade_exec_${Date.now()}`;
  const startTime = Date.now();

  console.log(`[AutonomousMidTrade:${executionId}] Starting mid-trade alert execution...`);

  try {
    const nowIso = new Date().toISOString();
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/goal_notifications?select=*&requires_user_alert=eq.true&executed=eq.false&auto_execute_at=lte.${nowIso}&type=in.(midtrade_exit_immediately,midtrade_take_profit_early)&order=auto_execute_at.asc&limit=20`,
      { headers: supabaseHeaders }
    );

    if (!res.ok) {
      console.error(`[AutonomousMidTrade:${executionId}] Failed to fetch alerts:`, await res.text());
      return json(500, { success: false, error: 'Failed to fetch expired alerts', executionId });
    }

    const expiredAlerts: ExpiredAlert[] = await res.json();

    if (expiredAlerts.length === 0) {
      console.log(`[AutonomousMidTrade:${executionId}] No expired alerts to execute`);
      return json(200, { success: true, message: 'No expired alerts', executionId, alertsProcessed: 0, alertsExecuted: 0, alertsFailed: 0 });
    }

    console.log(`[AutonomousMidTrade:${executionId}] Processing ${expiredAlerts.length} expired alerts`);

    let alertsExecuted = 0;
    let alertsFailed = 0;

    for (const alert of expiredAlerts) {
      if (Date.now() - startTime > MAX_EXECUTION_TIME_MS) {
        console.warn(`[AutonomousMidTrade:${executionId}] ⏱️ Approaching timeout, stopping early`);
        break;
      }

      console.log(`[AutonomousMidTrade:${executionId}] Processing alert ${alert.id} (${alert.type})`);

      const result = await executeAlertAction(alert, executionId);

      if (result.success) {
        alertsExecuted++;
        console.log(`[AutonomousMidTrade:${executionId}] ✅ Alert executed successfully`);
      } else {
        alertsFailed++;
        console.warn(`[AutonomousMidTrade:${executionId}] ❌ Alert execution failed: ${result.reason}`);
      }

      await markAlertExecuted(alert.id, result.success, result.reason);
    }

    const duration = Date.now() - startTime;

    console.log(`[AutonomousMidTrade:${executionId}] ✅ Completed in ${duration}ms`);
    console.log(`[AutonomousMidTrade:${executionId}] Alerts: ${expiredAlerts.length}, Executed: ${alertsExecuted}, Failed: ${alertsFailed}`);

    return json(200, {
      success: true,
      executionId,
      alertsProcessed: expiredAlerts.length,
      alertsExecuted,
      alertsFailed,
      durationMs: duration,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error(`[AutonomousMidTrade:${executionId}] ❌ Critical error:`, error);
    return json(500, {
      success: false,
      executionId,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString()
    });
  }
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
  return handle();
});