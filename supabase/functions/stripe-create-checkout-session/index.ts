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

// AUTH-FIX 2026-11-29 (Pipnosis audit): require a signed-in user.
// The anon key is public (it ships in the website), so it is NOT accepted as a user:
// auth.getUser() only succeeds for a real user access token.
async function requireUser(req: Request): Promise<{ id: string; email?: string } | Response> {
  const header = req.headers.get('Authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const deny = () =>
    new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  if (!token) return deny();
  const { createClient } = await import('npm:@supabase/supabase-js@2');
  const authClient = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    { auth: { persistSession: false } },
  );
  const { data, error } = await authClient.auth.getUser(token);
  if (error || !data?.user?.id) return deny();
  return { id: data.user.id, email: data.user.email ?? undefined };
}

// AUTH-FIX: success/cancel/return URLs only ever point at our own site (no open redirect).
const ALLOWED_ORIGINS = ['https://pipnosis.com', 'https://www.pipnosis.com'];
function safeOrigin(req: Request): string {
  const o = req.headers.get('origin') ?? '';
  return ALLOWED_ORIGINS.includes(o) ? o : 'https://pipnosis.com';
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

  const caller = await requireUser(req);
  if (caller instanceof Response) return caller;

  try {
    const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY');
    if (!stripeSecretKey) {
      console.error('[stripe-checkout] STRIPE_SECRET_KEY not configured');
      return new Response(JSON.stringify({ error: 'Stripe not configured' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { packageId, userId: bodyUserId, mode, purchaseType = 'credits' }: CheckoutSessionRequest =
      await req.json().catch(() => ({}));

    // AUTH-FIX: the buyer is always the signed-in user; a different userId in the body is refused.
    if (bodyUserId && bodyUserId !== caller.id) {
      return new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const userId = caller.id;

    if (!packageId || !mode || !['payment', 'subscription'].includes(mode)
        || !['credits', 'membership', 'membership_upgrade'].includes(purchaseType)) {
      return new Response(
        JSON.stringify({ error: 'Missing required fields: packageId, userId, mode' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    // AUTH-FIX: the Stripe price ALWAYS comes from our database, never from the request body
    // (before, a membership checkout used the client-supplied priceId, so a cheap price could be
    // paired with a top-tier packageId and the webhook would grant that tier).
    let stripePriceId: string | undefined;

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

    if (purchaseType !== 'credits') {
      const { data: mpkg, error: mpkgError } = await supabase
        .from('club_membership_packages')
        .select('stripe_price_id')
        .eq('id', packageId)
        .eq('is_active', true)
        .maybeSingle();
      if (mpkgError || !mpkg?.stripe_price_id) {
        return new Response(
          JSON.stringify({ error: 'Invalid membership package or Stripe Price ID not configured' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        );
      }
      stripePriceId = mpkg.stripe_price_id;
    }

    if (purchaseType === 'credits') {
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

    const origin = safeOrigin(req);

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