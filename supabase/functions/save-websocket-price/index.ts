// CCIP-2026-1129A: Netlify → Bolt edge-function migration.
// Port of netlify/functions/save-websocket-price.ts preserving request/response
// contract. Batch validation (symbol allowlist, price ranges, spread ceiling)
// stays server-side. Detail logs stay server-side; clients get generic errors.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

const VALID_SYMBOLS = ['XAUUSD', 'US30', 'EURUSD', 'GBPUSD', 'USDJPY', 'NAS100'];

const PRICE_RANGES: Record<string, { min: number; max: number }> = {
  XAUUSD: { min: 1000, max: 5000 },
  US30: { min: 20000, max: 60000 },
  EURUSD: { min: 0.5, max: 2.0 },
  GBPUSD: { min: 0.5, max: 2.5 },
  USDJPY: { min: 50, max: 250 },
  NAS100: { min: 8000, max: 30000 },
};

interface WebSocketPrice {
  symbol: string;
  bid: number;
  ask: number;
  mid: number;
  spread: number;
  timestamp: string;
  source: string;
}

function validatePrice(price: WebSocketPrice): boolean {
  if (!VALID_SYMBOLS.includes(price.symbol)) return false;

  const range = PRICE_RANGES[price.symbol];
  if (!range) return false;
  if (price.bid < range.min || price.bid > range.max) return false;
  if (price.ask < range.min || price.ask > range.max) return false;
  if (price.ask < price.bid) return false;

  const maxSpread = price.bid * 0.01;
  if (price.spread > maxSpread) return false;

  return true;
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

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseKey) {
      return new Response(JSON.stringify({ error: 'Server configuration missing' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const body = await req.json().catch(() => ({}));
    const prices: WebSocketPrice[] = body.prices || [];

    if (!Array.isArray(prices) || prices.length === 0) {
      return new Response(JSON.stringify({ error: 'No prices provided' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (prices.length > 100) {
      return new Response(JSON.stringify({ error: 'Too many prices in batch (max 100)' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const validPrices = prices.filter(validatePrice);
    const invalidCount = prices.length - validPrices.length;

    if (validPrices.length === 0) {
      return new Response(JSON.stringify({ error: 'No valid prices', invalidCount }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const records = validPrices.map((price) => ({
      symbol: price.symbol,
      bid: price.bid,
      ask: price.ask,
      mid: price.mid,
      spread: price.spread,
      broker_time: price.timestamp,
      source: `browser_${price.source}`,
      created_at: new Date().toISOString(),
    }));

    const { createClient } = await import('npm:@supabase/supabase-js@2');
    const supabase = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false },
    });

    const { error } = await supabase.from('realtime_prices').insert(records);

    if (error) {
      // Detail stays server-side (secure-data-access: generic message to client).
      console.error('[save-websocket-price] Database error:', {
        code: error.code,
        details: error.details,
        hint: error.hint,
        count: records.length,
      });
      return new Response(JSON.stringify({ error: 'Database error' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    return new Response(
      JSON.stringify({
        success: true,
        savedCount: validPrices.length,
        invalidCount,
        timestamp: new Date().toISOString(),
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('[save-websocket-price] Unexpected error:', error);
    return new Response(JSON.stringify({ error: 'Internal error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});