// CCIP-2026-1129A: Netlify → Bolt edge-function migration.
// Port of netlify/functions/stripe-create-checkout-session.ts preserving
// request/response contract. Requires STRIPE_SECRET_KEY edge secret.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

interface CheckoutSessionRequest {
  packageId: string;
  userId: string;
  mode: 'payment' | 'subscription';
  purchaseType?: 'credits' | 'membership' | 'membership_upgrade';
  priceId?: string;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY');
    if (!stripeSecretKey) {
      console.error('[stripe-checkout] STRIPE_SECRET_KEY not configured');
      return new Response(JSON.stringify({ error: 'Stripe not configured' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { packageId, userId, mode, purchaseType = 'credits', priceId }: CheckoutSessionRequest =
      await req.json().catch(() => ({}));

    if (!packageId || !userId || !mode) {
      return new Response(
        JSON.stringify({ error: 'Missing required fields: packageId, userId, mode' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    let stripePriceId = priceId;

    if (purchaseType === 'credits') {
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

      const { data: pkg, error: pkgError } = await supabase
        .from('token_packages')
        .select('stripe_price_id')
        .eq('id', packageId)
        .eq('is_active', true)
        .maybeSingle();

      if (pkgError || !pkg?.stripe_price_id) {
        return new Response(
          JSON.stringify({ error: 'Invalid package or Stripe Price ID not configured' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }

      stripePriceId = pkg.stripe_price_id;
    }

    if (!stripePriceId) {
      return new Response(
        JSON.stringify({ error: 'No Stripe Price ID available for this package' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { default: Stripe } = await import('npm:stripe@17');
    const stripe = new Stripe(stripeSecretKey);

    const origin =
      req.headers.get('origin') ||
      req.headers.get('referer')?.replace(/\/$/, '') ||
      'https://pipnosis.com';

    const isMembership = purchaseType === 'membership' || purchaseType === 'membership_upgrade';
    const successUrl = isMembership
      ? `${origin}/club?success=true&session_id={CHECKOUT_SESSION_ID}`
      : `${origin}/credits?success=true&session_id={CHECKOUT_SESSION_ID}`;
    const cancelUrl = isMembership
      ? `${origin}/club?canceled=true`
      : `${origin}/credits?canceled=true`;

    const sessionConfig: Record<string, unknown> = {
      mode,
      line_items: [{ price: stripePriceId, quantity: 1 }],
      success_url: successUrl,
      cancel_url: cancelUrl,
      metadata: { userId, packageId, purchaseType },
      client_reference_id: userId,
    };

    if (mode === 'subscription') {
      sessionConfig.subscription_data = {
        metadata: { userId, packageId, purchaseType },
      };
    }

    const session = await stripe.checkout.sessions.create(
      sessionConfig as never
    );

    console.log(
      `[stripe-checkout] Created ${purchaseType} session ${session.id} with price ${stripePriceId}`
    );

    return new Response(
      JSON.stringify({ sessionId: session.id, url: session.url }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('[stripe-checkout] Error creating checkout session:',
      error instanceof Error ? error.message : error);
    return new Response(JSON.stringify({ error: 'Failed to create checkout session' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
