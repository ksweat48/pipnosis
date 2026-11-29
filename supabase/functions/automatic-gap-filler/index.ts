// CCIP-2026-1129F: Netlify → Bolt migration (automatic-gap-filler).
// Port of netlify/functions/automatic-gap-filler.ts to Deno Edge Function.
// Scheduled by pg_cron every 3 minutes (net.http_post with anon key).
// Dukascopy free candle API is public and fixed-host — allowlisted fetch.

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

const FOREX_SYMBOLS = ['XAUUSD', 'US30', 'EURUSD', 'GBPUSD', 'USDJPY', 'NAS100'];
const ACTIVE_SYMBOLS = [...FOREX_SYMBOLS];
const TIMEFRAMES = ['M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1'];

// All timeframes look back only 24 hours (fillable window)
const FILLABLE_HOURS = 24;

const TIMEFRAME_SECONDS: Record<string, number> = {
  'M1': 60,
  'M5': 300,
  'M15': 900,
  'M30': 1800,
  'H1': 3600,
  'H4': 14400,
  'D1': 86400
};

const DUKASCOPY_SYMBOL_MAP: Record<string, string> = {
  'EURUSD': 'eurusd',
  'GBPUSD': 'gbpusd',
  'USDJPY': 'usdjpy',
  'XAUUSD': 'xauusd',
};

const DUKASCOPY_TIMEFRAME_MAP: Record<string, string> = {
  'M1': '1',
  'M5': '5',
  'M15': '15',
  'M30': '30',
  'H1': '60',
  'H4': '240',
  'D1': 'D',
};

interface GapInfo {
  symbol: string;
  timeframe: string;
  gapStart: Date;
  gapEnd: Date;
  missingCandles: number;
}

interface GapFillStats {
  totalGapsDetected: number;
  gapsSkippedTooOld: number;
  gapsSkippedWeekend: number;
  gapsSkippedTooLarge: number;
  totalGapsFilled: number;
  filledByRealtimePrices: number;
  filledBySmallerTimeframe: number;
  gapsFailedNoData: number;
}

async function aggregateCandleFromPrices(symbol: string, startIso: string, endIso: string): Promise<Array<{ first_price: number; high_price: number; low_price: number; last_price: number; price_count: number }>> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/aggregate_candle_from_prices`, {
    method: 'POST',
    headers: supabaseHeaders,
    body: JSON.stringify({ p_symbol: symbol, p_start_time: startIso, p_end_time: endIso })
  });
  if (!res.ok) {
    throw new Error(`aggregate_candle_from_prices ${res.status}: ${(await res.text()).substring(0, 200)}`);
  }
  const text = await res.text();
  return text && text !== 'null' ? JSON.parse(text) : [];
}

function isMarketOpenAt(timestamp: Date): boolean {
  const estTime = new Date(timestamp.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const dayOfWeek = estTime.getDay();
  const hours = estTime.getHours();
  const minutes = estTime.getMinutes();
  const totalMinutes = hours * 60 + minutes;

  const fridayCloseTime = 17 * 60;
  const sundayOpenTime = 17 * 60;

  if (dayOfWeek === 6) return false;
  if (dayOfWeek === 5 && totalMinutes >= fridayCloseTime) return false;
  if (dayOfWeek === 0 && totalMinutes < sundayOpenTime) return false;

  return true;
}

function isWeekendPeriod(startTime: Date, endTime: Date): boolean {
  const start = startTime.getUTCDay();
  const end = endTime.getUTCDay();

  return (start === 5 && (end === 0 || end === 1)) ||
         (start === 6 && (end === 0 || end === 1));
}

function getSmallerTimeframe(timeframe: string): string | null {
  const hierarchy: Record<string, string> = {
    'M5': 'M1',
    'M15': 'M5',
    'M30': 'M15',
    'H1': 'M15',
    'H4': 'H1',
    'D1': 'H4'
  };
  return hierarchy[timeframe] || null;
}

function getGapAgeHours(gap: GapInfo): number {
  const now = Date.now();
  const gapEndTime = gap.gapEnd.getTime();
  return (now - gapEndTime) / (60 * 60 * 1000);
}

async function detectGapsForSymbol(symbol: string, timeframe: string): Promise<GapInfo[]> {
  const endTime = new Date();
  const startTime = new Date(endTime.getTime() - FILLABLE_HOURS * 60 * 60 * 1000);

  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/forex_candles?select=open_time&symbol=eq.${symbol}&timeframe=eq.${timeframe}&open_time=gte.${startTime.toISOString()}&open_time=lte.${endTime.toISOString()}&order=open_time.asc`,
    { headers: supabaseHeaders }
  );

  if (!res.ok) {
    console.error(`[AutoGapFiller] Error fetching candles: ${res.status}`);
    return [];
  }

  const candles: Array<{ open_time: string }> = await res.json();

  if (!candles || candles.length < 2) {
    console.log(`[AutoGapFiller] Not enough candles to detect gaps (${candles?.length || 0})`);
    return [];
  }

  const gaps: GapInfo[] = [];
  const intervalMs = TIMEFRAME_SECONDS[timeframe] * 1000;
  const gapThreshold = intervalMs * 1.5;

  for (let i = 1; i < candles.length; i++) {
    const prevTime = new Date(candles[i - 1].open_time);
    const currTime = new Date(candles[i].open_time);
    const timeDiff = currTime.getTime() - prevTime.getTime();

    if (timeDiff > gapThreshold) {
      const isWeekendGap = isWeekendPeriod(prevTime, currTime);

      if (!isWeekendGap) {
        const missingCandles = Math.floor(timeDiff / intervalMs) - 1;

        if (missingCandles > 0 && missingCandles <= 100) {
          gaps.push({
            symbol,
            timeframe,
            gapStart: new Date(prevTime.getTime() + intervalMs),
            gapEnd: new Date(currTime.getTime() - intervalMs),
            missingCandles
          });
        }
      }
    }
  }

  if (gaps.length > 0) {
    console.log(`[GapFiller] Found ${gaps.length} gaps in ${symbol} ${timeframe}`);
  }

  return gaps;
}

async function upsertCandles(records: any[]): Promise<string | null> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/forex_candles?on_conflict=symbol,timeframe,open_time`, {
    method: 'POST',
    headers: { ...supabaseHeaders, 'Prefer': 'resolution=merge-duplicates' },
    body: JSON.stringify(records)
  });
  return res.ok ? null : `${res.status}: ${(await res.text()).substring(0, 300)}`;
}

async function fillGapFromRealtimePrices(gap: GapInfo): Promise<number> {
  console.log(`[GapFiller] Strategy 1: Aggregating from realtime_prices (SQL)...`);

  const intervalSeconds = TIMEFRAME_SECONDS[gap.timeframe];
  const intervalMs = intervalSeconds * 1000;
  const candlesToInsert = [];
  let currentCandleStart = gap.gapStart.getTime();

  while (currentCandleStart <= gap.gapEnd.getTime()) {
    const currentCandleEnd = currentCandleStart + intervalMs;
    const startTime = new Date(currentCandleStart);
    const endTime = new Date(currentCandleEnd);

    if (!isMarketOpenAt(startTime)) {
      currentCandleStart = currentCandleEnd;
      continue;
    }

    try {
      const data = await aggregateCandleFromPrices(gap.symbol, startTime.toISOString(), endTime.toISOString());

      if (data && data.length > 0 && data[0].price_count > 0) {
        const row = data[0];
        candlesToInsert.push({
          symbol: gap.symbol,
          timeframe: gap.timeframe,
          open_time: startTime.toISOString(),
          close_time: endTime.toISOString(),
          open: row.first_price,
          high: row.high_price,
          low: row.low_price,
          close: row.last_price,
          volume: row.price_count,
          tick_count: row.price_count,
          data_source: 'gap_filler_prices',
          quality_score: 95
        });
      }
    } catch (error) {
      console.error(`[GapFiller] Error calling SQL function:`, error);
    }

    currentCandleStart = currentCandleEnd;
  }

  if (candlesToInsert.length === 0) {
    console.log(`[GapFiller] No realtime_prices data available for gap range`);
    return 0;
  }

  const insertError = await upsertCandles(candlesToInsert);

  if (insertError) {
    console.error(`[GapFiller] Error inserting candles from realtime: ${insertError}`);
    return 0;
  }

  console.log(`[GapFiller] ✅ Successfully filled ${candlesToInsert.length} candles from realtime_prices`);
  return candlesToInsert.length;
}

async function fillGapFromSmallerTimeframe(gap: GapInfo): Promise<number> {
  const smallerTf = getSmallerTimeframe(gap.timeframe);
  if (!smallerTf) {
    console.log(`[GapFiller] No smaller timeframe available (already at M1)`);
    return 0;
  }

  console.log(`[GapFiller] Strategy 2: Aggregating from ${smallerTf}...`);

  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/forex_candles?select=open_time,open,high,low,close,volume&symbol=eq.${gap.symbol}&timeframe=eq.${smallerTf}&open_time=gte.${gap.gapStart.toISOString()}&open_time=lt.${gap.gapEnd.toISOString()}&order=open_time.asc`,
    { headers: supabaseHeaders }
  );

  const smallerCandles: Array<{ open_time: string; open: number; high: number; low: number; close: number; volume: number }> =
    res.ok ? await res.json() : [];

  if (!smallerCandles || smallerCandles.length === 0) {
    console.log(`[GapFiller] Not enough ${smallerTf} candles (${smallerCandles?.length || 0})`);
    return 0;
  }

  const intervalSeconds = TIMEFRAME_SECONDS[gap.timeframe];
  const intervalMs = intervalSeconds * 1000;
  const candlesToInsert = [];
  let currentCandleStart = gap.gapStart.getTime();

  while (currentCandleStart <= gap.gapEnd.getTime()) {
    const currentCandleEnd = currentCandleStart + intervalMs;
    const startTime = new Date(currentCandleStart);

    if (!isMarketOpenAt(startTime)) {
      currentCandleStart = currentCandleEnd;
      continue;
    }

    const candlesInPeriod = smallerCandles.filter(c => {
      const candleTime = new Date(c.open_time).getTime();
      return candleTime >= currentCandleStart && candleTime < currentCandleEnd;
    });

    if (candlesInPeriod.length > 0) {
      const open = candlesInPeriod[0].open;
      const close = candlesInPeriod[candlesInPeriod.length - 1].close;
      const high = Math.max(...candlesInPeriod.map(c => c.high));
      const low = Math.min(...candlesInPeriod.map(c => c.low));
      const volume = candlesInPeriod.reduce((sum, c) => sum + (c.volume || 0), 0);

      candlesToInsert.push({
        symbol: gap.symbol,
        timeframe: gap.timeframe,
        open_time: startTime.toISOString(),
        close_time: new Date(currentCandleEnd).toISOString(),
        open,
        high,
        low,
        close,
        volume,
        tick_count: candlesInPeriod.length,
        data_source: `gap_filler_${smallerTf}`,
        quality_score: 90
      });
    }

    currentCandleStart = currentCandleEnd;
  }

  if (candlesToInsert.length === 0) {
    console.log(`[GapFiller] No aggregatable data from ${smallerTf}`);
    return 0;
  }

  const insertError = await upsertCandles(candlesToInsert);

  if (insertError) {
    console.error(`[GapFiller] Error inserting aggregated candles: ${insertError}`);
    return 0;
  }

  console.log(`[GapFiller] ✅ Successfully filled ${candlesToInsert.length} candles from ${smallerTf}`);
  return candlesToInsert.length;
}

async function fillTrailingEdgeGapFromDukascopy(symbol: string): Promise<number> {
  const dukascopySymbol = DUKASCOPY_SYMBOL_MAP[symbol];
  if (!dukascopySymbol) return 0;

  const lastRes = await fetch(
    `${SUPABASE_URL}/rest/v1/forex_candles?select=open_time&symbol=eq.${symbol}&timeframe=eq.M1&order=open_time.desc&limit=1`,
    { headers: supabaseHeaders }
  );
  const lastCandleRows: Array<{ open_time: string }> = lastRes.ok ? await lastRes.json() : [];

  const lastCandleTime = lastCandleRows && lastCandleRows.length > 0
    ? new Date(lastCandleRows[0].open_time)
    : new Date(Date.now() - FILLABLE_HOURS * 60 * 60 * 1000);

  const now = new Date();
  const gapMinutes = (now.getTime() - lastCandleTime.getTime()) / 60000;

  if (gapMinutes < 10) return 0;

  console.log(`[AutoGapFiller] [TrailingEdge] ${symbol}: ${Math.round(gapMinutes)}min trailing gap — backfilling from Dukascopy`);

  const sinceDate = new Date(lastCandleTime.getTime() - 60 * 1000);
  let totalSaved = 0;

  for (const timeframe of ['M1', 'M5', 'M15']) {
    const periodCode = DUKASCOPY_TIMEFRAME_MAP[timeframe];
    if (!periodCode) continue;

    try {
      const url = new URL('https://freeserv.dukascopy.com/2.0/');
      url.searchParams.set('path', 'chart/candles/get.json');
      url.searchParams.set('symbol', dukascopySymbol);
      url.searchParams.set('timeframe', periodCode);
      url.searchParams.set('start', String(sinceDate.getTime()));
      url.searchParams.set('end', String(now.getTime()));
      url.searchParams.set('format', 'json');

      const response = await fetch(url.toString(), {
        headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(15000)
      });

      if (!response.ok) continue;
      const responseData: unknown = await response.json();
      if (!Array.isArray(responseData) || responseData.length === 0) continue;

      const intervalMs = TIMEFRAME_SECONDS[timeframe] * 1000;

      const validCandles = (responseData as any[][])
        .map((item) => ({
          timestamp: item[0],
          open: item[1],
          high: item[2],
          low: item[3],
          close: item[4],
          volume: item[5] || 0
        }))
        .filter((c) => {
          if (!c.open || !c.high || !c.low || !c.close || c.open <= 0) return false;
          if (c.high < c.low) return false;
          const closeTime = new Date(c.timestamp + intervalMs);
          return closeTime <= now;
        });

      if (validCandles.length === 0) continue;

      const existingCheck = await fetch(
        `${SUPABASE_URL}/rest/v1/forex_candles?select=open_time&symbol=eq.${symbol}&timeframe=eq.${timeframe}&open_time=gte.${sinceDate.toISOString()}`,
        { headers: supabaseHeaders }
      );
      const existingRows: Array<{ open_time: string }> = existingCheck.ok ? await existingCheck.json() : [];

      const existingTimes = new Set(existingRows.map((r) => new Date(r.open_time).getTime()));

      const newCandles = validCandles.filter((c) => !existingTimes.has(c.timestamp));
      if (newCandles.length === 0) continue;

      const records = newCandles.map((c) => ({
        symbol,
        timeframe,
        open_time: new Date(c.timestamp).toISOString(),
        close_time: new Date(c.timestamp + intervalMs).toISOString(),
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        tick_count: c.volume,
        data_source: 'dukascopy_gap_filler',
        quality_score: 90,
      }));

      const error = await upsertCandles(records);

      if (!error) {
        console.log(`[AutoGapFiller] [TrailingEdge] ${symbol} ${timeframe}: Saved ${newCandles.length} candles from Dukascopy`);
        totalSaved += newCandles.length;
      } else {
        console.error(`[AutoGapFiller] [TrailingEdge] Upsert failed for ${symbol} ${timeframe}:`, error);
      }
    } catch (err) {
      console.error(`[AutoGapFiller] [TrailingEdge] Dukascopy error for ${symbol} ${timeframe}:`, err instanceof Error ? err.message : err);
    }

    await new Promise(resolve => setTimeout(resolve, 500));
  }

  return totalSaved;
}

async function fillGap(gap: GapInfo, stats: GapFillStats): Promise<number> {
  const gapAgeHours = getGapAgeHours(gap);

  console.log(`[GapFiller] Processing gap: ${gap.symbol} ${gap.timeframe} from ${gap.gapStart.toISOString()} to ${gap.gapEnd.toISOString()} (${gap.missingCandles} candles, age: ${gapAgeHours.toFixed(1)}h)`);

  if (gapAgeHours > FILLABLE_HOURS) {
    console.log(`[GapFiller] ⏭️  Skipping gap - too old (${gapAgeHours.toFixed(1)}h > ${FILLABLE_HOURS}h)`);
    stats.gapsSkippedTooOld++;
    return 0;
  }

  let candlesFilled = 0;

  candlesFilled = await fillGapFromRealtimePrices(gap);
  if (candlesFilled > 0) {
    stats.filledByRealtimePrices += candlesFilled;
    stats.totalGapsFilled++;
    return candlesFilled;
  }
  console.log(`[GapFiller] Strategy 1 failed: No realtime_prices data available`);

  candlesFilled = await fillGapFromSmallerTimeframe(gap);
  if (candlesFilled > 0) {
    stats.filledBySmallerTimeframe += candlesFilled;
    stats.totalGapsFilled++;
    return candlesFilled;
  }
  console.log(`[GapFiller] Strategy 2 failed: No smaller timeframe data available`);

  console.warn(`[GapFiller] ⚠️  Failed to fill recent gap for ${gap.symbol} ${gap.timeframe} - no data source available`);
  stats.gapsFailedNoData++;
  return 0;
}

async function processSymbolTimeframe(symbol: string, timeframe: string, stats: GapFillStats): Promise<number> {
  const gaps = await detectGapsForSymbol(symbol, timeframe);

  stats.totalGapsDetected += gaps.length;

  if (gaps.length === 0) {
    return 0;
  }

  let totalFilled = 0;
  const maxGapsToFill = 10;

  for (const gap of gaps.slice(0, maxGapsToFill)) {
    const filled = await fillGap(gap, stats);
    totalFilled += filled;

    await new Promise(resolve => setTimeout(resolve, 1000));
  }

  return totalFilled;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

async function handle(): Promise<Response> {
  console.log('[AutoGapFiller] Starting automatic gap detection and filling...');
  console.log(`[AutoGapFiller] Fillable window: ${FILLABLE_HOURS} hours`);
  console.log(`[AutoGapFiller] Data sources: realtime_prices (24h) + forex_candles`);
  const startTime = Date.now();

  const now = new Date();
  const isForexMarketOpen = isMarketOpenAt(now);

  const symbolsToProcess = ACTIVE_SYMBOLS;
  if (!isForexMarketOpen) {
    console.log('[AutoGapFiller] 🌙 Forex market closed - no symbols to process');
    return json(200, {
      success: true,
      totalCandlesFilled: 0,
      message: 'No symbols to process - market closed',
      timestamp: new Date().toISOString()
    });
  } else {
    console.log(`[AutoGapFiller] 🌅 Forex market open - processing all symbols`);
  }

  const stats: GapFillStats = {
    totalGapsDetected: 0,
    gapsSkippedTooOld: 0,
    gapsSkippedWeekend: 0,
    gapsSkippedTooLarge: 0,
    totalGapsFilled: 0,
    filledByRealtimePrices: 0,
    filledBySmallerTimeframe: 0,
    gapsFailedNoData: 0
  };

  try {
    const results: Record<string, number> = {};
    let totalCandlesFilled = 0;

    const prioritizedTimeframes = ['M1', 'M5', ...TIMEFRAMES.filter(t => t !== 'M1' && t !== 'M5')];

    const executionDeadline = startTime + 90000; // 90 seconds max execution

    for (const symbol of symbolsToProcess) {
      if (Date.now() > executionDeadline) {
        console.log(`[AutoGapFiller] ⚠️ Approaching execution deadline, stopping before ${symbol}`);
        break;
      }

      if (DUKASCOPY_SYMBOL_MAP[symbol] && isForexMarketOpen) {
        try {
          const trailingFilled = await fillTrailingEdgeGapFromDukascopy(symbol);
          if (trailingFilled > 0) {
            results[`${symbol}_trailing_edge`] = trailingFilled;
            totalCandlesFilled += trailingFilled;
          }
        } catch (error) {
          console.error(`[AutoGapFiller] Error in trailing edge check for ${symbol}:`, error);
        }
      }

      for (const timeframe of prioritizedTimeframes) {
        const key = `${symbol}_${timeframe}`;

        try {
          const filled = await processSymbolTimeframe(symbol, timeframe, stats);
          results[key] = filled;
          totalCandlesFilled += filled;

          if (filled > 0) {
            console.log(`[AutoGapFiller] ${key}: Filled ${filled} candles`);
          }
        } catch (error) {
          console.error(`[AutoGapFiller] Error processing ${key}:`, error);
          results[key] = 0;
        }

        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }

    const duration = Date.now() - startTime;

    console.log('[AutoGapFiller] ========== SUMMARY ==========');
    console.log(`Total gaps detected: ${stats.totalGapsDetected}`);
    console.log(`Gaps skipped (too old): ${stats.gapsSkippedTooOld}`);
    console.log(`Gaps filled successfully: ${stats.totalGapsFilled}`);
    console.log(`  - From realtime_prices: ${stats.filledByRealtimePrices}`);
    console.log(`  - From smaller timeframes: ${stats.filledBySmallerTimeframe}`);
    console.log(`Gaps failed (no data): ${stats.gapsFailedNoData}`);
    console.log(`Completed in ${duration}ms`);
    console.log('===================================');

    return json(200, {
      success: true,
      stats,
      totalCandlesFilled,
      symbolsProcessed: symbolsToProcess.length,
      isForexMarketOpen,
      durationMs: duration,
      results,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('[AutoGapFiller] Fatal error:', error);
    return json(500, {
      success: false,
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