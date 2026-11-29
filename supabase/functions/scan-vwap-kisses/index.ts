// CCIP-2026-1129B: Netlify → Bolt edge-function migration (wave 2, scheduled).
// Port of netlify/functions/scan-vwap-kisses.ts (*/2 cron). VWAP math and
// signal-strength tiers unchanged; signals stay quantified (strength score,
// distance %) — stored as data, not advisory verdicts injected into Alpha.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

const WATCHLIST = ['XAUUSD', 'US30', 'NAS100', 'EURUSD', 'GBPUSD', 'USDJPY'];

interface Candle {
  symbol: string;
  open_time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

interface VWAPSignal {
  symbol: string;
  current_price: number;
  vwap_price: number;
  distance_percent: number;
  signal_strength: 'hot' | 'good' | 'watch';
  direction_bias: 'bullish' | 'bearish' | 'neutral';
  scalp_opportunity_score: number;
  entry_suggestion: number;
  exit_suggestion: number;
  reasoning: string;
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
      return new Response(JSON.stringify({ error: 'Server configuration missing' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { createClient } = await import('npm:@supabase/supabase-js@2');
    const supabase = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false } });

    const signals: VWAPSignal[] = [];

    for (const symbol of WATCHLIST) {
      const { data: candles, error: candleError } = await supabase
        .from('forex_candles_best')
        .select('symbol, open_time, open, high, low, close, volume')
        .eq('symbol', symbol)
        .eq('timeframe', 'M15')
        .order('open_time', { ascending: false })
        .limit(50);

      if (candleError || !candles || candles.length === 0) {
        console.log(`[VWAPKiss] No candles for ${symbol}, skipping`);
        continue;
      }

      let sumPriceVolume = 0;
      let sumVolume = 0;
      for (const candle of candles as Candle[]) {
        const typicalPrice = (candle.high + candle.low + candle.close) / 3;
        const volume = candle.volume || 1;
        sumPriceVolume += typicalPrice * volume;
        sumVolume += volume;
      }
      const vwapPrice = sumVolume > 0 ? sumPriceVolume / sumVolume : 0;
      if (vwapPrice === 0) continue;

      const { data: priceRow } = await supabase
        .from('realtime_prices')
        .select('bid, ask')
        .eq('symbol', symbol)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (!priceRow) continue;
      const currentPrice = (priceRow.bid + priceRow.ask) / 2;
      if (currentPrice === 0) continue;

      const distancePercent = Math.abs((currentPrice - vwapPrice) / vwapPrice) * 100;
      if (distancePercent > 0.5) continue;

      let signalStrength: VWAPSignal['signal_strength'];
      let scalpScore: number;
      if (distancePercent <= 0.1) {
        signalStrength = 'hot';
        scalpScore = 100 - distancePercent * 100;
      } else if (distancePercent <= 0.3) {
        signalStrength = 'good';
        scalpScore = 75 - distancePercent * 50;
      } else {
        signalStrength = 'watch';
        scalpScore = 50 - distancePercent * 25;
      }

      let directionBias: VWAPSignal['direction_bias'];
      let exitSuggestion: number;
      let reasoning: string;
      if (currentPrice < vwapPrice) {
        directionBias = 'bullish';
        exitSuggestion = vwapPrice + vwapPrice * 0.001;
        reasoning = `Price ${distancePercent.toFixed(2)}% below VWAP. Mean reversion scalp targeting VWAP + 10 pips.`;
      } else if (currentPrice > vwapPrice) {
        directionBias = 'bearish';
        exitSuggestion = vwapPrice - vwapPrice * 0.001;
        reasoning = `Price ${distancePercent.toFixed(2)}% above VWAP. Mean reversion scalp targeting VWAP - 10 pips.`;
      } else {
        directionBias = 'neutral';
        exitSuggestion = vwapPrice;
        reasoning = 'Price exactly at VWAP. Wait for price to move away before entering.';
      }

      signals.push({
        symbol,
        current_price: currentPrice,
        vwap_price: vwapPrice,
        distance_percent: distancePercent,
        signal_strength: signalStrength,
        direction_bias: directionBias,
        scalp_opportunity_score: Math.round(scalpScore),
        entry_suggestion: currentPrice,
        exit_suggestion: exitSuggestion,
        reasoning,
      });
    }

    console.log(`[VWAPKiss] Found ${signals.length} VWAP kiss signals`);

    const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
    await supabase.from('vwap_kiss_signals').delete().lt('created_at', fifteenMinutesAgo.toISOString());

    if (signals.length > 0) {
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const { error: insertError } = await supabase
        .from('vwap_kiss_signals')
        .insert(signals.map((s) => ({ ...s, expires_at: expiresAt })));

      if (insertError) {
        console.error('[VWAPKiss] Error inserting signals:', insertError.message);
        return new Response(JSON.stringify({ error: 'Failed to insert signals' }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    return new Response(
      JSON.stringify({
        success: true,
        signalsFound: signals.length,
        topSignals: signals.slice(0, 3).map((s) => ({
          symbol: s.symbol,
          strength: s.signal_strength,
          score: s.scalp_opportunity_score,
        })),
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('[VWAPKiss] Fatal error:', error);
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});