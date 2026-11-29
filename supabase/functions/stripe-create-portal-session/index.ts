// CCIP-2026-1129A: Netlify → Bolt edge-function migration.
// Port of netlify/functions/stripe-create-portal-session.ts preserving
// request/response contract. Requires STRIPE_SECRET_KEY edge secret.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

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
      return new Response(JSON.stringify({ error: 'Stripe not configured' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // AUTH-FIX: the portal is only ever opened for the signed-in user's own Stripe customer.
    // Before, ANY userId in the body opened that user's billing portal (cancel plan, change card,
    // see invoices and billing address) for whoever asked.
    const { userId: bodyUserId } = await req.json().catch(() => ({}));
    if (bodyUserId && bodyUserId !== caller.id) {
      return new Response(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }
    const userId = caller.id;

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

    const { data: subStatus } = await supabase
      .from('user_subscription_status')
      .select('stripe_customer_id')
      .eq('user_id', userId)
      .maybeSingle();

    let customerId = subStatus?.stripe_customer_id;

    if (!customerId) {
      const { data: legacyCustomer } = await supabase
        .from('stripe_customers')
        .select('customer_id')
        .eq('user_id', userId)
        .maybeSingle();
      customerId = legacyCustomer?.customer_id;
    }

    if (!customerId) {
      return new Response(
        JSON.stringify({
          error: 'No Stripe customer found for this user. Please make a purchase first.',
        }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      );
    }

    const { default: Stripe } = await import('npm:stripe@17');
    const stripe = new Stripe(stripeSecretKey);

    const origin = safeOrigin(req);

    const portalSession = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${origin}/credits`,
    });

    console.log(`[stripe-portal] Created portal session for user ${userId}`);

    return new Response(JSON.stringify({ url: portalSession.url }), {
      status: 200,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('[stripe-portal] Error:',
      error instanceof Error ? error.message : error);
    return new Response(JSON.stringify({ error: 'Failed to create billing portal session' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});