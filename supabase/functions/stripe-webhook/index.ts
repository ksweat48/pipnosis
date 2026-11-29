// CCIP-2026-1129C: Netlify → Bolt edge-function migration (Stripe webhook).
// Port of netlify/functions/stripe-webhook.ts preserving the full event
// contract: signature verification, idempotency guard via stripe_webhook_events,
// and the same RPCs (grant_club_membership, add_credits_transaction).
// Raw-body handling uses Deno's native text body — no base64 branch needed.
// Generic client errors; detail stays server-side.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Client-Info, Apikey, Stripe-Signature',
};

function json(body: unknown, status = 200): Response {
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
    const stripeSecretKey = Deno.env.get('STRIPE_SECRET_KEY');
    const webhookSecret = Deno.env.get('STRIPE_WEBHOOK_SECRET');

    if (!stripeSecretKey || !webhookSecret) {
      console.error('[Stripe Webhook] Missing Stripe configuration');
      return json({ error: 'Stripe not configured' }, 500);
    }

    const signature = req.headers.get('stripe-signature');
    if (!signature) {
      console.error('[Stripe Webhook] Missing signature');
      return json({ error: 'Missing signature' }, 400);
    }

    const rawBody = await req.text();

    const { default: Stripe } = await import('npm:stripe@17');
    const stripe = new Stripe(stripeSecretKey);

    let stripeEvent: any;
    try {
      stripeEvent = await stripe.webhooks.constructEventAsync(
        rawBody,
        signature,
        webhookSecret,
        undefined,
        (Stripe as any).createSubtleCryptoProvider()
      );
    } catch (err) {
      console.error('[Stripe Webhook] Signature verification failed:',
        err instanceof Error ? err.message : err);
      return json({ error: 'Invalid signature' }, 400);
    }

    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const supabaseKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !supabaseKey) {
      return json({ error: 'Server configuration missing' }, 500);
    }
    const { createClient } = await import('npm:@supabase/supabase-js@2');
    const supabase = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false } });

    const isAlreadyProcessed = async (eventId: string): Promise<boolean> => {
      const { data } = await supabase
        .from('stripe_webhook_events')
        .select('id')
        .eq('stripe_event_id', eventId)
        .maybeSingle();
      return !!data;
    };

    const markProcessed = async (
      eventId: string,
      eventType: string,
      userId: string | null,
      metadata: Record<string, unknown> = {}
    ): Promise<void> => {
      await supabase.from('stripe_webhook_events').insert({
        stripe_event_id: eventId,
        event_type: eventType,
        user_id: userId,
        metadata,
      });
    };

    const upsertSubscriptionStatus = async (
      userId: string,
      subscription: any,
      pkg: { name: string; token_amount: number } | null
    ): Promise<void> => {
      const periodEnd = subscription.current_period_end
        ? new Date(subscription.current_period_end * 1000).toISOString()
        : null;
      await supabase.from('user_subscription_status').upsert(
        {
          user_id: userId,
          stripe_customer_id:
            typeof subscription.customer === 'string' ? subscription.customer : subscription.customer?.id ?? null,
          stripe_subscription_id: subscription.id,
          status: subscription.status,
          plan_name: pkg?.name ?? null,
          credit_amount: pkg?.token_amount ?? 0,
          current_period_end: periodEnd,
          cancel_at_period_end: subscription.cancel_at_period_end,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' }
      );
    };

    // Idempotency guard — skip already-processed events silently
    if (await isAlreadyProcessed(stripeEvent.id)) {
      console.log(`[Stripe Webhook] Duplicate event skipped: ${stripeEvent.id} (${stripeEvent.type})`);
      return json({ received: true, duplicate: true });
    }

    console.log('[Stripe Webhook] Processing event:', stripeEvent.type, stripeEvent.id);

    switch (stripeEvent.type) {
      case 'checkout.session.completed': {
        const session = stripeEvent.data.object;
        const userId = session.metadata?.userId || session.client_reference_id;
        const packageId = session.metadata?.packageId;
        const purchaseType = session.metadata?.purchaseType || 'credits';

        if (!userId || !packageId) {
          console.error('[Stripe Webhook] Missing userId or packageId in metadata');
          return json({ error: 'Missing metadata' }, 400);
        }

        if (purchaseType === 'membership' || purchaseType === 'membership_upgrade') {
          const amountPaid = (session.amount_total || 0) / 100;
          const isUpgrade = purchaseType === 'membership_upgrade';

          console.log(
            `[Stripe Webhook] Processing Club ${isUpgrade ? 'upgrade' : 'membership'}: user=${userId}, package=${packageId}, amount=$${amountPaid}`
          );

          const { data: grantResult, error: grantError } = await supabase.rpc('grant_club_membership', {
            p_user_id: userId,
            p_package_id: packageId,
            p_amount_paid: amountPaid,
            p_stripe_session_id: session.id,
          });

          if (grantError) {
            console.error('[Stripe Webhook] Failed to grant/upgrade membership:', grantError.message);
            return json({ error: 'Failed to process membership purchase' }, 500);
          }

          const result = grantResult as any;
          if (!result?.success) {
            console.error('[Stripe Webhook] Membership processing returned failure:', JSON.stringify(result));
            return json({ error: result?.error || 'Membership processing failed' }, 500);
          }

          const action = result.is_upgrade ? 'Upgraded to' : 'Granted';
          console.log(`[Stripe Webhook] ${action} ${result.tier_name} (Tier ${result.tier_level}) for user ${userId}`);

          await markProcessed(stripeEvent.id, stripeEvent.type, userId, {
            packageId,
            amountPaid,
            tierName: result.tier_name,
          });
          break;
        }

        const { data: pkg, error: pkgError } = await supabase
          .from('token_packages')
          .select('token_amount, name, price_usd')
          .eq('id', packageId)
          .single();

        if (pkgError || !pkg) {
          console.error('[Stripe Webhook] Package not found:', pkgError?.message);
          return json({ error: 'Package not found' }, 404);
        }

        const creditAmount = pkg.token_amount;

        const { error: creditError } = await supabase.rpc('add_credits_transaction', {
          p_user_id: userId,
          p_amount: creditAmount,
          p_transaction_type: session.mode === 'subscription' ? 'subscription_purchase' : 'package_purchase',
          p_description: `Purchased ${pkg.name} - $${pkg.price_usd}`,
        });

        if (creditError) {
          console.error('[Stripe Webhook] Failed to add credits:', creditError.message);
          return json({ error: 'Failed to add credits' }, 500);
        }

        console.log(`[Stripe Webhook] Added ${creditAmount} credits to user ${userId}`);

        await supabase.from('goal_notifications').insert({
          user_id: userId,
          type: 'system_alert',
          priority: 'medium',
          title: 'Credits Purchased',
          message: `Successfully added ${creditAmount} credits to your account. Thank you for your purchase!`,
          metadata: { credits: creditAmount, packageName: pkg.name, amount: pkg.price_usd, sessionId: session.id },
        });

        if (session.mode === 'subscription' && session.subscription) {
          try {
            const sub = await stripe.subscriptions.retrieve(session.subscription as string);
            await upsertSubscriptionStatus(userId, sub, { name: pkg.name, token_amount: creditAmount });
          } catch (e) {
            console.warn('[Stripe Webhook] Could not upsert subscription status:',
              e instanceof Error ? e.message : e);
          }
        }

        await markProcessed(stripeEvent.id, stripeEvent.type, userId, { packageId, creditAmount });
        break;
      }

      case 'invoice.payment_succeeded': {
        const invoice = stripeEvent.data.object;
        const subscription = await stripe.subscriptions.retrieve(invoice.subscription as string);
        const userId = subscription.metadata?.userId;
        const packageId = subscription.metadata?.packageId;

        if (!userId || !packageId) {
          console.log('[Stripe Webhook] Skipping invoice - no metadata (likely initial payment)');
          await markProcessed(stripeEvent.id, stripeEvent.type, null, {});
          break;
        }

        if (invoice.billing_reason === 'subscription_create') {
          console.log('[Stripe Webhook] Skipping first invoice (subscription_create)');
          await markProcessed(stripeEvent.id, stripeEvent.type, userId, { skipped: 'initial_invoice' });
          break;
        }

        const { data: pkg, error: pkgError } = await supabase
          .from('token_packages')
          .select('token_amount, name')
          .eq('id', packageId)
          .single();

        if (pkgError || !pkg) {
          console.error('[Stripe Webhook] Package not found for recurring payment:', pkgError?.message);
          await markProcessed(stripeEvent.id, stripeEvent.type, userId, { error: 'package_not_found' });
          break;
        }

        const creditAmount = pkg.token_amount;

        const { error: creditError } = await supabase.rpc('add_credits_transaction', {
          p_user_id: userId,
          p_amount: creditAmount,
          p_transaction_type: 'subscription_renewal',
          p_description: `Subscription renewal: ${pkg.name}`,
        });

        if (creditError) {
          console.error('[Stripe Webhook] Failed to add subscription credits:', creditError.message);
          // Do NOT mark processed so Stripe will retry
          return json({ error: 'Failed to add renewal credits' }, 500);
        }

        console.log(`[Stripe Webhook] Renewal: Added ${creditAmount} credits to user ${userId}`);

        await upsertSubscriptionStatus(userId, subscription, { name: pkg.name, token_amount: creditAmount });

        await supabase.from('goal_notifications').insert({
          user_id: userId,
          type: 'system_alert',
          priority: 'medium',
          title: 'Subscription Renewed',
          message: `Your subscription has been renewed. ${creditAmount} credits have been added to your account.`,
          metadata: { credits: creditAmount, packageName: pkg.name, invoiceId: invoice.id },
        });

        await markProcessed(stripeEvent.id, stripeEvent.type, userId, { creditAmount, invoiceId: invoice.id });
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = stripeEvent.data.object;
        const subscriptionId = invoice.subscription as string | null;
        if (!subscriptionId) {
          await markProcessed(stripeEvent.id, stripeEvent.type, null, {});
          break;
        }

        const subscription = await stripe.subscriptions.retrieve(subscriptionId);
        const userId = subscription.metadata?.userId;

        if (userId) {
          await supabase.from('user_subscription_status').upsert(
            { user_id: userId, status: 'past_due', updated_at: new Date().toISOString() },
            { onConflict: 'user_id' }
          );

          await supabase.from('goal_notifications').insert({
            user_id: userId,
            type: 'system_alert',
            priority: 'high',
            title: 'Subscription Payment Failed',
            message: 'Your subscription renewal payment failed. Please update your payment method to keep your credits active.',
            metadata: { invoiceId: invoice.id, subscriptionId },
          });

          console.log(`[Stripe Webhook] Payment failed for user ${userId}, subscription ${subscriptionId}`);
        }

        await markProcessed(stripeEvent.id, stripeEvent.type, userId ?? null, { subscriptionId });
        break;
      }

      case 'charge.refunded': {
        const charge = stripeEvent.data.object;
        const amountRefunded = (charge.amount_refunded || 0) / 100;
        console.warn(`[Stripe Webhook] Refund issued: charge=${charge.id}, amount=$${amountRefunded}`);
        await markProcessed(stripeEvent.id, stripeEvent.type, null, {
          chargeId: charge.id,
          amountRefunded,
          customerId: typeof charge.customer === 'string' ? charge.customer : null,
        });
        break;
      }

      case 'charge.dispute.created': {
        const dispute = stripeEvent.data.object;
        console.error(
          `[Stripe Webhook] DISPUTE CREATED: dispute=${dispute.id}, charge=${dispute.charge}, amount=$${(dispute.amount || 0) / 100}`
        );
        await markProcessed(stripeEvent.id, stripeEvent.type, null, {
          disputeId: dispute.id,
          chargeId: typeof dispute.charge === 'string' ? dispute.charge : null,
          amount: (dispute.amount || 0) / 100,
          reason: dispute.reason,
        });
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = stripeEvent.data.object;
        const userId = subscription.metadata?.userId;

        if (userId) {
          await supabase.from('user_subscription_status').upsert(
            {
              user_id: userId,
              stripe_subscription_id: subscription.id,
              status: 'canceled',
              cancel_at_period_end: false,
              updated_at: new Date().toISOString(),
            },
            { onConflict: 'user_id' }
          );

          await supabase.from('goal_notifications').insert({
            user_id: userId,
            type: 'system_alert',
            priority: 'medium',
            title: 'Subscription Canceled',
            message: 'Your subscription has been canceled. You can still use your remaining credits.',
            metadata: { subscriptionId: subscription.id },
          });
        }

        await markProcessed(stripeEvent.id, stripeEvent.type, userId ?? null, { subscriptionId: subscription.id });
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = stripeEvent.data.object;
        const userId = subscription.metadata?.userId;
        const packageId = subscription.metadata?.packageId;

        if (userId) {
          let pkg: { name: string; token_amount: number } | null = null;
          if (packageId) {
            const { data } = await supabase
              .from('token_packages')
              .select('name, token_amount')
              .eq('id', packageId)
              .maybeSingle();
            pkg = data as { name: string; token_amount: number } | null;
          }
          await upsertSubscriptionStatus(userId, subscription, pkg);
          console.log(`[Stripe Webhook] Subscription updated for user ${userId}: status=${subscription.status}`);
        }

        await markProcessed(stripeEvent.id, stripeEvent.type, userId ?? null, { subscriptionId: subscription.id });
        break;
      }

      default:
        console.log(`[Stripe Webhook] Unhandled event type: ${stripeEvent.type}`);
        await markProcessed(stripeEvent.id, stripeEvent.type, null, {});
    }

    return json({ received: true });
  } catch (error) {
    console.error('[Stripe Webhook] Error processing webhook:', error);
    return json({ error: 'Webhook processing failed' }, 500);
  }
});
