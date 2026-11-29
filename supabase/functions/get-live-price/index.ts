// CCIP-2026-1129D: Netlify → Bolt edge-function migration (get-live-price).
// Port of netlify/functions/get-live-price.ts with one architectural change:
// the in-memory per-symbol priceHistory Map (lost on every serverless restart)
// is replaced by the realtime_prices table itself, which already persists every
// fetched tick. Staleness detection now reads the last 30s of stored rows for
// the symbol — identical logic, durable across cold starts. No duplicate
// history table: realtime_prices is the single source of truth.
// Response contract preserved: 200 live / 206 cached, same body fields.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

const STALENESS_THRESHOLD_MS = 30000;
const MAX_PRICE_HISTORY = 10;
const MAX_FALLBACK_AGE_SECONDS = 60;

interface PriceResult {
  bid: number;
  ask: number;
  timestamp: string;
  source: string;
  staleness?: number;
  priceVariance?: number;
  ageSeconds?: number;
  quality?: number;
  brokerTime?: string;
}

async function getMetaApiPrice(symbol: string): Promise<{
  bid: number;
  ask: number;
  timestamp: string;
  brokerTime: string;
  source: string;
}> {
  const token = Deno.env.get('METAAPI_TOKEN');
  const accountId = Deno.env.get('METAAPI_ACCOUNT_ID');
  const region = Deno.env.get('METAAPI_REGION') || 'london';

  if (!token) throw new Error('MetaAPI token not configured');
  if (!accountId) throw new Error('MetaAPI account ID not configured');

  const url = `https://mt-client-api-v1.${region}.agiliumtrade.ai/users/current/accounts/${accountId}/symbols/${encodeURIComponent(symbol)}/current-price`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { 'auth-token': token, 'Content-Type': 'application/json' },
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorText = await response.text();
      let errorDetail = errorText;
      if (response.status === 401) errorDetail = 'Invalid or expired MetaAPI token';
      else if (response.status === 403) errorDetail = 'Access forbidden - check account permissions';
      else if (response.status === 404)
        errorDetail = `MetaAPI account not deployed in region ${region}`; // AUTH-FIX: don't echo the account id to callers
      else if (response.status === 429) errorDetail = 'Rate limit exceeded - too many requests';
      else if (response.status >= 500) errorDetail = 'MetaAPI server error - service may be down';
      throw new Error(`MetaAPI HTTP ${response.status}: ${errorDetail}`);
    }

    const data = await response.json();
    if (!data.bid || !data.ask) {
      throw new Error(`Invalid price data from MetaAPI: bid=${data.bid}, ask=${data.ask}`);
    }
    if (isNaN(data.bid) || isNaN(data.ask)) {
      throw new Error(`Invalid numeric values: bid=${data.bid}, ask=${data.ask}`);
    }

    const brokerTime = data.time || data.brokerTime || new Date().toISOString();
    return {
      bid: parseFloat(String(data.bid)),
      ask: parseFloat(String(data.ask)),
      timestamp: brokerTime,
      brokerTime,
      source: 'metaapi-live',
    };
  } catch (error) {
    clearTimeout(timeoutId);
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`MetaAPI request timeout after 8 seconds for ${symbol}`);
    }
    throw error;
  }
}

// DB-backed staleness check: reads realtime_prices (persistent across restarts)
// instead of the old in-memory Map. All rows for the symbol within the
// staleness window that match the incoming price exactly, with the oldest of
// them older than the threshold, mean the feed is serving frozen data.
async function isPriceStale(
  supabase: any,
  symbol: string,
  currentPrice: { bid: number; ask: number }
): Promise<boolean> {
  const cutoff = new Date(Date.now() - STALENESS_THRESHOLD_MS).toISOString();

  const { data: recentRows, error } = await supabase
    .from('realtime_prices')
    .select('bid, ask, created_at')
    .eq('symbol', symbol.toUpperCase())
    .gte('created_at', cutoff)
    .order('created_at', { ascending: false })
    .limit(MAX_PRICE_HISTORY);

  if (error || !recentRows || recentRows.length === 0) {
    return false;
  }

  const allSame = recentRows.every(
    (p: { bid: string; ask: string }) =>
      parseFloat(p.bid) === currentPrice.bid && parseFloat(p.ask) === currentPrice.ask
  );

  if (!allSame) return false;

  const oldest = recentRows[recentRows.length - 1];
  const staleDuration = Date.now() - new Date(oldest.created_at).getTime();

  if (staleDuration > STALENESS_THRESHOLD_MS) {
    console.warn(
      `[get-live-price] STALE PRICE DETECTED for ${symbol}: unchanged for ${(staleDuration / 1000).toFixed(1)}s`
    );
    return true;
  }
  return false;
}

async function getCachedPrice(
  supabase: any,
  symbol: string,
  maxAgeSeconds: number
): Promise<PriceResult | null> {
  const cutoffTime = new Date(Date.now() - maxAgeSeconds * 1000).toISOString();

  const { data, error } = await supabase
    .from('realtime_prices')
    .select('bid, ask, broker_time, created_at')
    .eq('symbol', symbol.toUpperCase())
    .gte('created_at', cutoffTime)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error || !data) return null;

  const ageSeconds = Math.floor((Date.now() - new Date(data.created_at).getTime()) / 1000);
  if (ageSeconds > maxAgeSeconds) return null;

  const quality = Math.max(0, Math.min(100, 100 - (ageSeconds / maxAgeSeconds) * 100));

  return {
    bid: parseFloat(data.bid),
    ask: parseFloat(data.ask),
    timestamp: data.broker_time,
    source: 'supabase-cache',
    ageSeconds,
    quality: Math.round(quality),
  };
}

async function getFallbackPrice(supabase: any, symbol: string): Promise<PriceResult | null> {
  const { data: fallbackData, error: fallbackError } = await supabase
    .from('polling_fallback_cache')
    .select('*')
    .eq('symbol', symbol.toUpperCase())
    .gte('expires_at', new Date().toISOString())
    .maybeSingle();

  if (!fallbackError && fallbackData) {
    const ageSeconds = Math.floor((Date.now() - new Date(fallbackData.cached_at).getTime()) / 1000);
    console.warn(`[get-live-price] Using emergency fallback for ${symbol} (${ageSeconds}s old)`);
    return {
      bid: parseFloat(fallbackData.bid),
      ask: parseFloat(fallbackData.ask),
      timestamp: fallbackData.broker_time,
      source: 'emergency-fallback',
      ageSeconds,
      quality: fallbackData.quality_score,
    };
  }

  const { data: lastResortData, error: lastResortError } = await supabase
    .from('realtime_prices')
    .select('bid, ask, broker_time, created_at')
    .eq('symbol', symbol.toUpperCase())
    .gte('created_at', new Date(Date.now() - 300000).toISOString())
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!lastResortError && lastResortData) {
    const ageSeconds = Math.floor((Date.now() - new Date(lastResortData.created_at).getTime()) / 1000);
    console.warn(`[get-live-price] Using last resort price for ${symbol} (${ageSeconds}s old)`);
    return {
      bid: parseFloat(lastResortData.bid),
      ask: parseFloat(lastResortData.ask),
      timestamp: lastResortData.broker_time,
      source: 'last-resort',
      ageSeconds,
      quality: 10,
    };
  }

  return null;
}

async function savePriceToDatabase(
  supabase: any,
  symbol: string,
  bid: number,
  ask: number,
  source: string,
  brokerTime?: string
): Promise<void> {
  try {
    const mid = (bid + ask) / 2;
    const spread = ask - bid;

    const { error } = await supabase.from('realtime_prices').insert({
      symbol: symbol.toUpperCase(),
      bid: bid.toString(),
      ask: ask.toString(),
      mid: mid.toString(),
      spread: spread.toString(),
      broker_time: brokerTime || new Date().toISOString(),
      source,
    });

    if (error) {
      console.error('[get-live-price] Failed to save price to database:', error.message);
    }

    if (source === 'metaapi-live') {
      await supabase.from('polling_fallback_cache').upsert(
        {
          symbol: symbol.toUpperCase(),
          bid: bid.toString(),
          ask: ask.toString(),
          mid: mid.toString(),
          spread: spread.toString(),
          source,
          quality_score: 100,
          broker_time: new Date().toISOString(),
          expires_at: new Date(Date.now() + 3600000).toISOString(),
        },
        { onConflict: 'symbol' }
      );
    }
  } catch (error) {
    console.error('[get-live-price] Exception saving to database:', error);
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseKey) {
      return new Response(JSON.stringify({ ok: false, error: 'Server configuration missing' }), {
        status: 503,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { createClient } = await import('npm:@supabase/supabase-js@2');
    const supabase = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false } });

    const url = new URL(req.url);
    // AUTH-FIX 2026-11-29: public read, but only symbols in the app's symbol registry
    // (src/config/symbol-registry.ts; the six traded instruments plus the other registry pairs, so a
    // trade on any registry symbol keeps its live price). Before, any string was pasted into the
    // MetaAPI URL path (path tricks against our MetaAPI account) and every call inserted a row
    // into realtime_prices.
    const ALLOWED_SYMBOLS = ['XAUUSD', 'US30', 'NAS100', 'UK100', 'GER40', 'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'NZDUSD', 'USDCHF', 'EURGBP', 'EURJPY', 'GBPJPY', 'AUDJPY', 'EURAUD', 'USOIL', 'UKOIL'];
    const symbol = (url.searchParams.get('symbol') || 'EURUSD').toUpperCase();
    if (!ALLOWED_SYMBOLS.includes(symbol)) {
      return new Response(JSON.stringify({ ok: false, error: 'Unknown symbol' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    let priceData: PriceResult;
    let fetchMethod = 'unknown';
    let fallbackLevel = 0;

    try {
      priceData = await getMetaApiPrice(symbol);
      fetchMethod = 'metaapi-live';
      fallbackLevel = 1;

      const stale = await isPriceStale(supabase, symbol, priceData);
      if (stale) {
        priceData.staleness = STALENESS_THRESHOLD_MS / 1000;
      }

      await savePriceToDatabase(
        supabase,
        symbol,
        priceData.bid,
        priceData.ask,
        priceData.source,
        priceData.brokerTime
      );
    } catch (metaError) {
      console.error(
        `[get-live-price] Level 1 failed for ${symbol}:`,
        metaError instanceof Error ? metaError.message : metaError
      );

      const recentCache = await getCachedPrice(supabase, symbol, 10);
      if (recentCache && recentCache.ageSeconds! <= MAX_FALLBACK_AGE_SECONDS) {
        priceData = recentCache;
        fetchMethod = 'recent-cache';
        fallbackLevel = 2;
      } else {
        const staleCache = await getCachedPrice(supabase, symbol, MAX_FALLBACK_AGE_SECONDS);
        if (staleCache && staleCache.ageSeconds! <= MAX_FALLBACK_AGE_SECONDS) {
          priceData = staleCache;
          fetchMethod = 'stale-cache';
          fallbackLevel = 3;
        } else {
          const fallback = await getFallbackPrice(supabase, symbol);
          if (fallback && fallback.ageSeconds! <= MAX_FALLBACK_AGE_SECONDS) {
            priceData = fallback;
            fetchMethod = fallback.source!;
            fallbackLevel = fallback.source === 'emergency-fallback' ? 4 : 5;
          } else {
            throw new Error(
              `No fresh price data available for ${symbol}. All sources failed and cached data exceeded maximum age of ${MAX_FALLBACK_AGE_SECONDS}s. Original error: ${
                metaError instanceof Error ? metaError.message : String(metaError)
              }`
            );
          }
        }
      }
    }

    const isLive = fetchMethod === 'metaapi-live';
    const statusCode = isLive ? 200 : 206;

    let dataQualityLabel = 'LIVE';
    let warningMessage: string | undefined;

    switch (fallbackLevel) {
      case 1:
        dataQualityLabel = 'LIVE';
        break;
      case 2:
        dataQualityLabel = 'RECENT_CACHE';
        warningMessage = `Using recent cached data (${priceData.ageSeconds}s old, quality: ${priceData.quality}%)`;
        break;
      case 3:
        dataQualityLabel = 'STALE_CACHE';
        warningMessage = `Using stale cached data (${priceData.ageSeconds}s old, quality: ${priceData.quality}%) - Consider data unreliable`;
        break;
      case 4:
        dataQualityLabel = 'EMERGENCY_FALLBACK';
        warningMessage = `Using emergency fallback data (${priceData.ageSeconds}s old, quality: ${priceData.quality}%) - Data is old, use with caution`;
        break;
      case 5:
        dataQualityLabel = 'LAST_RESORT';
        warningMessage = `Using last resort data (${priceData.ageSeconds}s old, quality: ${priceData.quality}%) - Data is very old, highly unreliable`;
        break;
    }

    return new Response(
      JSON.stringify({
        ok: true,
        symbol: symbol.toUpperCase(),
        ...priceData,
        dataQuality: dataQualityLabel,
        fallbackLevel,
        warning: warningMessage,
        activeSource: priceData.source,
      }),
      { status: statusCode, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error('[get-live-price] REQUEST FAILED:', errorMessage);

    return new Response(
      JSON.stringify({
        ok: false,
        error: errorMessage,
        dataQuality: 'UNAVAILABLE',
        source: 'error',
        timestamp: new Date().toISOString(),
        message: 'Live price data unavailable - Cannot proceed with trading',
      }),
      { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});