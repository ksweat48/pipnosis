/*
# Remove feed_runs from realtime publication and drop the table

1. Purpose
- Undo the earlier create_feed_runs_table migration: remove public.feed_runs
  from the supabase_realtime publication, then drop the table together with
  its unique partial index and its RLS policy.

2. Modified objects
- supabase_realtime publication: entry for public.feed_runs removed.
- public.feed_runs: dropped (table, index feed_runs_user_cache_active_idx,
  policy "Authenticated users can view own feed runs" all go with it).

3. Safety
- Verified immediately before applying: the table exists and contains 0 rows,
  so no data is lost.
- No other table, policy, function, extension, publication entry, cron job,
  or setting is touched.

4. Important notes
- DROP TABLE removes the index and policy automatically; no separate
  statements are needed or wanted.
- Guarded with IF EXISTS so re-running is safe.
*/

ALTER PUBLICATION supabase_realtime DROP TABLE public.feed_runs;

DROP TABLE IF EXISTS public.feed_runs;
