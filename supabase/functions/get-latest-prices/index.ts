// CCIP-2026-1129A: Netlify → Bolt edge-function migration.
// Port of netlify/functions/get-latest-prices.ts preserving the exact HTTP
// response contract: { prices: [{symbol, bid, ask, timestamp}], timestamp, count }.
// Netlify CDN s-maxage caching is not available on edge runtime; cache headers
// are emitted but treated as hints. Raw data only — no market verdicts.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseKey) {
      return new Response(
        JSON.stringify({ error: 'Server configuration missing' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { createClient } = await import('npm:@supabase/supabase-js@2');
    const supabase = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false },
    });

    const { data: prices, error } = await supabase
      .from('realtime_prices')
      .select('symbol, bid, ask, created_at')
      .gte('created_at', new Date(Date.now() - 120000).toISOString())
      .order('created_at', { ascending: false })
      .limit(20);

    if (error) {
      console.error('[get-latest-prices] Supabase error:', error.message);
      return new Response(
        JSON.stringify({ error: 'Failed to fetch prices', timestamp: new Date().toISOString() }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const latestPrices = new Map<string, { symbol: string; bid: unknown; ask: unknown; timestamp: string }>();
    if (prices) {
      for (const price of prices) {
        if (!latestPrices.has(price.symbol)) {
          latestPrices.set(price.symbol, {
            symbol: price.symbol,
            bid: price.bid,
            ask: price.ask,
            timestamp: price.created_at,
          });
        }
      }
    }

    const result = Array.from(latestPrices.values());

    return new Response(
      JSON.stringify({
        prices: result,
        timestamp: new Date().toISOString(),
        count: result.length,
      }),
      {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'application/json',
          'Cache-Control': 'public, max-age=5, stale-while-revalidate=10',
        },
      }
    );
  } catch (error) {
    console.error('[get-latest-prices] Unexpected error:', error);
    return new Response(
      JSON.stringify({ error: 'Internal server error', timestamp: new Date().toISOString() }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  }
});
