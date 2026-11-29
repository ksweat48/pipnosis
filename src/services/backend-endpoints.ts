// CCIP-2026-1129A: Netlify → Bolt migration. Single authority for backend
// endpoint URLs. Each migrated function is addressed by name; the platform
// prefix is resolved from VITE_BACKEND_PLATFORM so rollback from Bolt edge
// functions to Netlify is a one-line env change, not a code hunt.

import { supabase } from '../lib/supabase';

const PLATFORM = import.meta.env.VITE_BACKEND_PLATFORM || 'bolt';

const SUPABASE_FUNCTIONS_BASE = `${import.meta.env.VITE_SUPABASE_URL}/functions/v1`;
const NETLIFY_FUNCTIONS_BASE = '/.netlify/functions';

export type BackendFunction =
  | 'get-latest-prices'
  | 'get-live-price'
  | 'save-websocket-price'
  | 'stripe-create-checkout-session'
  | 'stripe-create-portal-session'
  | 'verify-membership-purchase'
  | 'openai-chat'
  | 'autonomous-entry-monitor';

export function backendFunctionUrl(name: BackendFunction): string {
  if (PLATFORM === 'netlify') {
    return `${NETLIFY_FUNCTIONS_BASE}/${name}`;
  }
  return `${SUPABASE_FUNCTIONS_BASE}/${name}`;
}

export const isBoltBackend = PLATFORM !== 'netlify';

// AUTH-FIX 2026-11-29: user-facing backend functions (Stripe checkout/portal, membership verify)
// now require the signed-in user's access token. The anon key is public and is not accepted.
export async function userAuthHeaders(): Promise<Record<string, string>> {
  const { data: { session } } = await supabase.auth.getSession();
  return session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {};
}
