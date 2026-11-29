// CCIP-2026-1129D: Netlify → Bolt migration (autonomous-position-monitor).
// Port of netlify/functions/autonomous-position-monitor.ts to Deno Edge Function.
// Scheduled by pg_cron every minute (net.http_post with anon key).
// Market-hours checks use the public.is_forex_market_open RPC (DB SSOT)
// instead of the Netlify _shared checker — same holiday/override data.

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

const MARKET_CLOSE_GRACE_PERIOD_MS = 5 * 60 * 1000;
const MAX_EXECUTION_TIME_MS = 9000; // Must complete within 9s (sub-60s response requirement)

interface OpenPosition {
  id: string;
  user_id: string;
  goal_session_id: string;
  symbol: string;
  direction: 'buy' | 'sell';
  entry_price: number;
  stop_loss: number;
  take_profit: number;
  tp1_price: number | null;
  tp2_price: number | null;
  tp1_hit: boolean;
  tp2_hit: boolean;
}

interface PriceData {
  symbol: string;
  bid: string | number;
  ask: string | number;
  mid: string | number;
  created_at: string;
}

interface MonitoringResult {
  positionId: string;
  symbol: string;
  checkType: 'sl' | 'tp' | 'tp1' | 'tp2';
  triggered: boolean;
  currentPrice: number;
  triggerPrice: number;
  action?: string;
}

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T | null> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: supabaseHeaders,
    body: JSON.stringify(args)
  });
  if (!res.ok) {
    throw new Error(`RPC ${name} failed ${res.status}: ${(await res.text()).substring(0, 300)}`);
  }
  const text = await res.text();
  return text && text !== 'null' ? JSON.parse(text) : null;
}

async function getCurrentPrice(symbol: string): Promise<PriceData | null> {
  try {
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/realtime_prices?select=symbol,bid,ask,mid,created_at&symbol=eq.${encodeURIComponent(symbol)}&created_at=gte.${twoMinutesAgo}&order=created_at.desc&limit=1`,
      { headers: supabaseHeaders }
    );
    const rows: PriceData[] = res.ok ? await res.json() : [];
    if (rows.length === 0) {
      console.error(`[AutonomousMonitor] No recent price for ${symbol}`);
      return null;
    }
    return rows[0];
  } catch (error) {
    console.error(`[AutonomousMonitor] Error fetching price for ${symbol}:`, error);
    return null;
  }
}

async function getLastKnownPrice(symbol: string): Promise<PriceData | null> {
  try {
    const thirtyMinutesAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const res = await fetch(
      `${SUPABASE_URL}/rest/v1/realtime_prices?select=symbol,bid,ask,mid,created_at&symbol=eq.${encodeURIComponent(symbol)}&created_at=gte.${thirtyMinutesAgo}&order=created_at.desc&limit=1`,
      { headers: supabaseHeaders }
    );
    const rows: PriceData[] = res.ok ? await res.json() : [];
    if (rows.length === 0) {
      console.warn(`[AutonomousMonitor] No recent price for ${symbol} within 30min window`);
      return null;
    }
    return rows[0];
  } catch (error) {
    console.error(`[AutonomousMonitor] Error fetching last known price for ${symbol}:`, error);
    return null;
  }
}

function checkPositionTriggers(position: OpenPosition, price: PriceData): MonitoringResult[] {
  const results: MonitoringResult[] = [];
  const bid = typeof price.bid === 'string' ? parseFloat(price.bid) : price.bid;
  const ask = typeof price.ask === 'string' ? parseFloat(price.ask) : price.ask;
  const executionPrice = position.direction === 'buy' ? bid : ask;

  // TP1: advisory milestone only — no partial close, position stays 100% open
  if (position.tp1_price && !position.tp1_hit) {
    const tp1Hit = position.direction === 'buy'
      ? executionPrice >= position.tp1_price
      : executionPrice <= position.tp1_price;
    if (tp1Hit) {
      results.push({ positionId: position.id, symbol: position.symbol, checkType: 'tp1', triggered: true, currentPrice: executionPrice, triggerPrice: position.tp1_price, action: 'mark_milestone_only' });
    }
  }

  if (position.tp2_price && position.tp1_hit && !position.tp2_hit) {
    const tp2Hit = position.direction === 'buy'
      ? executionPrice >= position.tp2_price
      : executionPrice <= position.tp2_price;
    if (tp2Hit) {
      results.push({ positionId: position.id, symbol: position.symbol, checkType: 'tp2', triggered: true, currentPrice: executionPrice, triggerPrice: position.tp2_price, action: 'close_full' });
    }
  }

  const tpHit = position.direction === 'buy'
    ? executionPrice >= position.take_profit
    : executionPrice <= position.take_profit;
  if (tpHit) {
    results.push({ positionId: position.id, symbol: position.symbol, checkType: 'tp', triggered: true, currentPrice: executionPrice, triggerPrice: position.take_profit, action: 'close_full' });
  }

  // SL — highest priority
  const slHit = position.direction === 'buy'
    ? executionPrice <= position.stop_loss
    : executionPrice >= position.stop_loss;
  if (slHit) {
    results.push({ positionId: position.id, symbol: position.symbol, checkType: 'sl', triggered: true, currentPrice: executionPrice, triggerPrice: position.stop_loss, action: 'close_full' });
  }

  return results;
}

async function stopSessionIfNoOpenTrades(executionId: string, goalSessionId: string): Promise<void> {
  const countRes = await fetch(
    `${SUPABASE_URL}/rest/v1/goal_session_trades?select=id&goal_session_id=eq.${goalSessionId}&status=eq.open`,
    { headers: { ...supabaseHeaders, 'Prefer': 'count=exact' } }
  );
  const countHeader = countRes.headers.get('content-range');
  const remaining = countHeader ? parseInt(countHeader.split('/')[1], 10) : 1;

  if (!remaining || remaining === 0) {
    console.log(`[AutonomousMonitor:${executionId}] GOVERNANCE: No remaining open trades - stopping session ${goalSessionId}`);
    await fetch(
      `${SUPABASE_URL}/rest/v1/goal_sessions?id=eq.${goalSessionId}&status=in.(scanning,active,initializing,in_trade,trade_pending,soft_closing)`,
      {
        method: 'PATCH',
        headers: supabaseHeaders,
        body: JSON.stringify({ status: 'user_stopped', completed_at: new Date().toISOString() })
      }
    );
  }
}

async function executePositionClosure(
  result: MonitoringResult,
  position: OpenPosition,
  price: PriceData
): Promise<boolean> {
  try {
    if (result.action === 'mark_milestone_only') {
      console.log(`[AutonomousMonitor] TP1 ADVISORY MILESTONE for ${position.symbol}: Logging for Alpha learning (position stays 100% open)`);

      const rpcResult = await rpc<{ success: boolean; error?: string }>('mark_tp1_milestone', { trade_id: position.id });

      if (!rpcResult?.success) {
        console.error(`[AutonomousMonitor] Failed to mark TP1 milestone for ${position.id}:`, rpcResult?.error);
        return false;
      }

      console.log(`[AutonomousMonitor] ✅ TP1 advisory milestone logged: Position ${position.id} continues 100% open to TP2`);
      return true;
    } else {
      const closeReason = result.checkType === 'sl' ? 'stop_loss'
        : result.checkType === 'tp2' ? 'take_profit_2'
        : 'take_profit';

      console.log(`[AutonomousMonitor] ${result.checkType.toUpperCase()} HIT for ${position.symbol}: Executing full close`);

      const data = await rpc<{ id?: string; profit_loss?: number }>('close_goal_session_trade', {
        p_trade_id: position.id,
        p_close_price: result.currentPrice,
        p_close_reason: closeReason,
        p_goal_session_id: position.goal_session_id,
        p_closed_at: price.created_at
      });

      if (!data || !data.id) {
        console.error(`[AutonomousMonitor] RPC returned invalid result for ${position.id}:`, JSON.stringify(data));
        return false;
      }

      console.log(`[AutonomousMonitor] Position closed: ${position.id} at ${result.currentPrice}, PnL: ${data.profit_loss}`);

      await stopSessionIfNoOpenTrades('inline', position.goal_session_id);
      return true;
    }
  } catch (error) {
    console.error(`[AutonomousMonitor] Exception executing closure for ${position.id}:`, error);
    return false;
  }
}

async function logMonitoringCheck(
  executionId: string,
  position: OpenPosition,
  price: PriceData | null,
  results: MonitoringResult[],
  closureExecuted: boolean
): Promise<void> {
  try {
    const mid = price ? (typeof price.mid === 'string' ? parseFloat(price.mid) : price.mid) : null;
    await fetch(`${SUPABASE_URL}/rest/v1/position_monitoring_logs`, {
      method: 'POST',
      headers: supabaseHeaders,
      body: JSON.stringify({
        execution_id: executionId,
        position_id: position.id,
        user_id: position.user_id,
        symbol: position.symbol,
        current_price: mid,
        price_age_seconds: price ? Math.floor((Date.now() - new Date(price.created_at).getTime()) / 1000) : null,
        sl_checked: true,
        sl_triggered: results.some(r => r.checkType === 'sl'),
        tp_triggered: results.some(r => r.checkType === 'tp'),
        tp1_triggered: results.some(r => r.checkType === 'tp1'),
        tp2_triggered: results.some(r => r.checkType === 'tp2'),
        action_taken: closureExecuted,
        created_at: new Date().toISOString()
      })
    });
  } catch (error) {
    console.error(`[AutonomousMonitor] Failed to log monitoring check:`, error);
  }
}

async function enforceMarketCloseClosure(
  executionId: string,
  positions: OpenPosition[]
): Promise<{ marketClosuresExecuted: number; nonCryptoOpen: number }> {
  if (positions.length === 0) {
    return { marketClosuresExecuted: 0, nonCryptoOpen: 0 };
  }

  console.log(`[AutonomousMonitor:${executionId}] MARKET CLOSED: Found ${positions.length} position(s) to auto-close`);

  let closed = 0;

  for (const position of positions) {
    try {
      const price = await getLastKnownPrice(position.symbol);
      if (!price) {
        console.error(`[AutonomousMonitor:${executionId}] No price for ${position.symbol} - cannot market-close position ${position.id}`);
        continue;
      }

      const bid = typeof price.bid === 'string' ? parseFloat(price.bid) : price.bid;
      const ask = typeof price.ask === 'string' ? parseFloat(price.ask) : price.ask;
      const executionPrice = position.direction === 'buy' ? bid : ask;

      console.log(`[AutonomousMonitor:${executionId}] Market-close: ${position.symbol} ${position.direction} @ ${executionPrice} (position ${position.id})`);

      const data = await rpc<{ id?: string; profit_loss?: number }>('close_goal_session_trade', {
        p_trade_id: position.id,
        p_close_price: executionPrice,
        p_close_reason: 'market_closed',
        p_goal_session_id: position.goal_session_id,
        p_force_close: true
      });

      if (!data || !data.id) {
        console.error(`[AutonomousMonitor:${executionId}] RPC invalid result for market-close ${position.id}:`, JSON.stringify(data));
        continue;
      }

      console.log(`[AutonomousMonitor:${executionId}] Market-closed: ${position.symbol} PnL: ${data.profit_loss}`);
      closed++;

      await stopSessionIfNoOpenTrades(executionId, position.goal_session_id);
      await logMonitoringCheck(executionId, position, price, [], true);
    } catch (err) {
      console.error(`[AutonomousMonitor:${executionId}] Exception market-closing ${position.id}:`, err);
    }
  }

  return { marketClosuresExecuted: closed, nonCryptoOpen: positions.length };
}

/**
 * Past the 5-minute grace period after Friday 5PM EST close.
 * (Sat closed all day; Sun before 5PM handled by the market-open RPC.)
 */
function isPastMarketCloseGracePeriod(): boolean {
  const now = new Date();
  const estString = now.toLocaleString('en-US', { timeZone: 'America/New_York' });
  const estTime = new Date(estString);
  const dayOfWeek = estTime.getDay();
  const totalMinutes = estTime.getHours() * 60 + estTime.getMinutes();

  const fridayCloseMinutes = 17 * 60;
  const gracePeriodMinutes = 5;

  if (dayOfWeek === 6) return true;
  if (dayOfWeek === 5 && totalMinutes >= fridayCloseMinutes + gracePeriodMinutes) return true;
  if (dayOfWeek === 0 && totalMinutes < 17 * 60) return true;

  return false;
}

async function fetchOpenPositions(): Promise<OpenPosition[]> {
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/goal_session_trades?select=*&status=eq.open&entry_price=not.is.null&order=created_at.asc`,
    { headers: supabaseHeaders }
  );
  if (!res.ok) {
    throw new Error(`Failed to fetch positions: ${res.status} ${await res.text()}`);
  }
  return res.json();
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

async function handle(): Promise<Response> {
  const executionId = `pos_monitor_${Date.now()}`;
  const startTime = Date.now();

  console.log(`[AutonomousMonitor:${executionId}] Starting position monitoring...`);

  try {
    let positions = await fetchOpenPositions();

    if (positions.length === 0) {
      console.log(`[AutonomousMonitor:${executionId}] No open positions to monitor`);
      return json(200, { success: true, message: 'No open positions', executionId, positionsMonitored: 0, triggersDetected: 0, closuresExecuted: 0, marketClosuresExecuted: 0 });
    }

    console.log(`[AutonomousMonitor:${executionId}] Monitoring ${positions.length} open positions`);

    const forexMarketOpen = await rpc<boolean>('is_forex_market_open', {});
    let marketClosuresExecuted = 0;

    if (!forexMarketOpen && isPastMarketCloseGracePeriod()) {
      console.log(`[AutonomousMonitor:${executionId}] Forex market CLOSED + grace period elapsed - enforcing market-close protocol`);

      const result = await enforceMarketCloseClosure(executionId, positions);
      marketClosuresExecuted = result.marketClosuresExecuted;

      if (result.marketClosuresExecuted > 0) {
        console.log(`[AutonomousMonitor:${executionId}] Market-close enforcement: ${result.marketClosuresExecuted}/${result.nonCryptoOpen} positions closed`);
      }

      positions = await fetchOpenPositions();

      if (positions.length === 0) {
        const duration = Date.now() - startTime;
        return json(200, {
          success: true,
          executionId,
          positionsMonitored: positions.length,
          marketClosuresExecuted,
          triggersDetected: 0,
          closuresExecuted: 0,
          durationMs: duration,
          timestamp: new Date().toISOString()
        });
      }
    }

    let triggersDetected = 0;
    let closuresExecuted = 0;
    const symbolsMonitored = new Set<string>();

    const positionsBySymbol = new Map<string, OpenPosition[]>();
    for (const position of positions) {
      if (!positionsBySymbol.has(position.symbol)) {
        positionsBySymbol.set(position.symbol, []);
      }
      positionsBySymbol.get(position.symbol)!.push(position);
    }

    for (const [symbol, symbolPositions] of positionsBySymbol) {
      if (Date.now() - startTime > MAX_EXECUTION_TIME_MS) {
        console.warn(`[AutonomousMonitor:${executionId}] Approaching timeout, stopping early`);
        break;
      }

      symbolsMonitored.add(symbol);

      const price = await getCurrentPrice(symbol);
      if (!price) {
        console.warn(`[AutonomousMonitor:${executionId}] Skipping ${symbol}: No price data`);
        continue;
      }

      for (const position of symbolPositions) {
        const results = checkPositionTriggers(position, price);

        if (results.length > 0) {
          triggersDetected += results.length;

          const slTrigger = results.find(r => r.checkType === 'sl');
          const triggerToExecute = slTrigger || results[0];

          const executed = await executePositionClosure(triggerToExecute, position, price);
          if (executed) {
            closuresExecuted++;
          }

          await logMonitoringCheck(executionId, position, price, results, executed);
        } else {
          await logMonitoringCheck(executionId, position, price, [], false);
        }
      }
    }

    const duration = Date.now() - startTime;

    console.log(`[AutonomousMonitor:${executionId}] Completed in ${duration}ms`);
    console.log(`[AutonomousMonitor:${executionId}] Positions: ${positions.length}, Triggers: ${triggersDetected}, Closures: ${closuresExecuted}, MarketClose: ${marketClosuresExecuted}`);
    console.log(`[AutonomousMonitor:${executionId}] Symbols monitored: ${Array.from(symbolsMonitored).join(', ')}`);

    return json(200, {
      success: true,
      executionId,
      positionsMonitored: positions.length,
      symbolsMonitored: symbolsMonitored.size,
      triggersDetected,
      closuresExecuted,
      marketClosuresExecuted,
      forexMarketOpen,
      durationMs: duration,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error(`[AutonomousMonitor:${executionId}] Critical error:`, error);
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