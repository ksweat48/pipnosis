// CCIP-2026-1129A: Netlify → Bolt edge-function migration.
// Port of netlify/functions/verify-membership-purchase.ts preserving the exact
// response contract consumed by the Club gate page. Privileged grants stay in
// SECURITY DEFINER RPCs; the edge function only orchestrates them. Requires
// STRIPE_SECRET_KEY edge secret.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey',
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 200, headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return json({ error: 'Method not allowed' }, 405);
  }

  try {
    const { sessionId } = await req.json().catch(() => ({}));
    if (!sessionId) return json({ error: 'Missing sessionId' }, 400);

    const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY');
    if (!stripeSecretKey) {
      console.error('[verify-purchase] STRIPE_SECRET_KEY not configured');
      return json({ error: 'Stripe not configured' }, 500);
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseKey) {
      return json({ error: 'Server configuration missing' }, 500);
    }

    const { createClient } = await import('npm:@supabase/supabase-js@2');
    const supabase = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false },
    });

    const { default: Stripe } = await import('npm:stripe@17');
    const stripe = new Stripe(stripeSecretKey);

    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (session.payment_status !== 'paid') {
      console.log(`[verify-purchase] Session ${sessionId} not paid: ${session.payment_status}`);
      return json({ error: 'Payment not completed', status: session.payment_status }, 400);
    }

    const userId = session.metadata?.userId || session.client_reference_id;
    const packageId = session.metadata?.packageId;
    const purchaseType = session.metadata?.purchaseType;

    if (!userId || !packageId) {
      console.error('[verify-purchase] Missing metadata in session');
      return json({ error: 'Missing purchase metadata' }, 400);
    }

    if (purchaseType === 'membership' || purchaseType === 'membership_upgrade') {
      const amountPaid = (session.amount_total || 0) / 100;

      let fromTierName: string | null = null;
      if (purchaseType === 'membership_upgrade') {
        const { data: existingMembership } = await supabase
          .from('club_memberships')
          .select('tier_level, club_membership_packages!inner(name)')
          .eq('user_id', userId)
          .eq('status', 'active')
          .order('tier_level', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (existingMembership) {
          fromTierName =
            (existingMembership as { club_membership_packages?: { name?: string } })
              .club_membership_packages?.name ?? null;
        }
      }

      const { data: grantResult, error: grantError } = await supabase.rpc(
        'grant_club_membership',
        {
          p_user_id: userId,
          p_package_id: packageId,
          p_stripe_session_id: session.id,
          p_amount_paid: amountPaid,
        }
      );

      if (grantError) {
        console.error('[verify-purchase] Failed to process membership:', grantError.message);
        return json({ error: 'Failed to process membership purchase' }, 500);
      }

      const result = grantResult as {
        success?: boolean;
        error?: string;
        is_upgrade?: boolean;
        tier_level?: number;
        tokens_awarded?: number;
        tier_breakdown?: unknown;
      } | null;

      if (!result?.success) {
        if (result?.error === 'Already at this tier or higher') {
          const { data: currentMembership } = await supabase
            .from('club_memberships')
            .select('tier_level, tokens_locked, club_membership_packages!inner(name)')
            .eq('user_id', userId)
            .eq('status', 'active')
            .order('tier_level', { ascending: false })
            .limit(1)
            .maybeSingle();

          if (currentMembership) {
            const cm = currentMembership as {
              tier_level: number;
              club_membership_packages: { name: string };
            };
            return json(
              {
                success: true,
                alreadyGranted: true,
                isUpgrade: purchaseType === 'membership_upgrade',
                tierName: cm.club_membership_packages?.name,
                tierLevel: cm.tier_level,
                tokensAwarded: 0,
                fromTierName: fromTierName ?? undefined,
              },
              200
            );
          }
        }
        console.error('[verify-purchase] Membership processing returned failure:', result?.error);
        return json({ error: result?.error || 'Membership processing failed' }, 500);
      }

      const isUpgrade = result.is_upgrade || false;
      const tierLevel = result.tier_level as number;
      const tokensAwarded = result.tokens_awarded as number;

      const { data: pkg } = await supabase
        .from('club_membership_packages')
        .select('name, required_token_balance')
        .eq('tier_level', tierLevel)
        .maybeSingle();

      const pkgData = pkg as { name?: string; required_token_balance?: number } | null;
      const tierName = pkgData?.name ?? `Tier ${tierLevel}`;
      const tokensLocked = pkgData?.required_token_balance ?? 0;

      console.log(
        `[verify-purchase] ${isUpgrade ? 'Upgraded to' : 'Granted'} ${tierName} (Tier ${tierLevel}) for user ${userId}. Tokens awarded: ${tokensAwarded}`
      );

      return json(
        {
          success: true,
          isUpgrade,
          tierName,
          tierLevel,
          tokensAwarded,
          tokensLocked,
          tierBreakdown: result.tier_breakdown,
          fromTierName: fromTierName ?? undefined,
        },
        200
      );
    }

    if (purchaseType === 'credits') {
      const { data: pkg, error: pkgError } = await supabase
        .from('token_packages')
        .select('token_amount, name, price_usd')
        .eq('id', packageId)
        .maybeSingle();

      if (pkgError || !pkg) {
        return json({ error: 'Credit package not found' }, 404);
      }

      const pkgData = pkg as { token_amount: number; name: string; price_usd: string };

      const { error: creditError } = await supabase.rpc('add_credits_transaction', {
        p_user_id: userId,
        p_amount: pkgData.token_amount,
        p_transaction_type: 'package_purchase',
        p_description: `Purchased ${pkgData.name} - $${pkgData.price_usd} (verified)`,
      });

      if (creditError) {
        if (
          creditError.message?.includes('duplicate') ||
          creditError.message?.includes('already')
        ) {
          return json({ success: true, alreadyGranted: true }, 200);
        }
        console.error('[verify-purchase] Failed to add credits:', creditError.message);
        return json({ error: 'Failed to add credits' }, 500);
      }

      console.log(`[verify-purchase] Added ${pkgData.token_amount} credits to user ${userId}`);
      return json({ success: true, creditsAdded: pkgData.token_amount }, 200);
    }

    return json({ error: `Unknown purchase type: ${purchaseType}` }, 400);
  } catch (error) {
    console.error('[verify-purchase] Error:', error instanceof Error ? error.message : error);
    return json({ error: 'Verification failed' }, 500);
  }
});
