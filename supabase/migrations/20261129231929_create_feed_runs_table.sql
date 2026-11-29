/*
# Create feed_runs table and add it to realtime publication

1. New Tables
- `public.feed_runs` — per-user feed build/run tracking.
  - `id` (uuid, primary key, default gen_random_uuid())
  - `user_id` (uuid, not null, references auth.users, on delete cascade)
  - `cache_key` (text, not null) — identifies the feed build
  - `status` (text, not null, default 'queued') — one of queued/running/done/failed/cancelled
  - `phase` (text, nullable) — current build phase
  - `cursor` (jsonb, not null, default '{}') — resume cursor
  - `counters` (jsonb, not null, default '{}') — progress counters
  - `lease_until` (timestamptz, nullable) — active worker lease
  - `attempts` (int, not null, default 0)
  - `error` (text, nullable)
  - `created_at` / `updated_at` (timestamptz, default now())
  - `expires_at` (timestamptz, not null, default now() + 12 hours)

2. Indexes
- Unique partial index `feed_runs_user_cache_active_idx` on (user_id, cache_key)
  WHERE status IN ('queued','running') — one active run per user per cache key.

3. Security
- RLS enabled on `feed_runs`.
- One policy: authenticated users may SELECT rows where user_id = auth.uid().
- No INSERT/UPDATE/DELETE policies (writes happen server-side, bypassing RLS).
- GRANT SELECT to authenticated to match the policy (reads via Data API).

4. Realtime
- `feed_runs` added to the `supabase_realtime` publication.
- `personalized_feed_cache` was NOT added: the table does not exist in this
  database yet. Adding a non-existent table to a publication fails, and
  creating it was out of scope for this request.

5. Important notes
- No UI, code, function, billing, Stripe, or domain changes.
- Table creation is idempotent via IF NOT EXISTS.
*/

CREATE TABLE IF NOT EXISTS public.feed_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users ON DELETE CASCADE,
  cache_key text NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed','cancelled')),
  phase text,
  cursor jsonb NOT NULL DEFAULT '{}',
  counters jsonb NOT NULL DEFAULT '{}',
  lease_until timestamptz,
  attempts int NOT NULL DEFAULT 0,
  error text,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '12 hours'
);

CREATE UNIQUE INDEX IF NOT EXISTS feed_runs_user_cache_active_idx
  ON public.feed_runs (user_id, cache_key)
  WHERE status IN ('queued','running');

ALTER TABLE public.feed_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Authenticated users can view own feed runs" ON public.feed_runs;
CREATE POLICY "Authenticated users can view own feed runs"
ON public.feed_runs FOR SELECT
TO authenticated
USING (user_id = auth.uid());

GRANT SELECT ON public.feed_runs TO authenticated;

ALTER PUBLICATION supabase_realtime ADD TABLE public.feed_runs;
