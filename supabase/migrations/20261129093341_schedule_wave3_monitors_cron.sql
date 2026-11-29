/*
# Schedule wave-3 trading monitors via pg_cron

1. Purpose
Replaces the Netlify scheduled-function triggers for the three migrated
trading monitors with pg_cron jobs that POST to the Bolt edge functions.
Each invocation uses net.http_post with the anon key Bearer header.

2. New scheduled jobs (idempotent: existing jobs unscheduled first)
- bolt-autonomous-wellness-monitor: every 15 minutes (matches netlify.toml)
- bolt-autonomous-position-monitor: every minute (capital protection SL/TP)
- bolt-autonomous-midtrade-executor: every minute (time-sensitive alerts)

3. Notes
- Entry monitor and gap-filler schedules are NOT added here. The gap-filler
  edge function deploys in the next wave; the entry monitor stays on Netlify
  pending the server-side executor port.
- Market-hours gating for the position monitor happens inside the function
  via the is_forex_market_open RPC, so cron fires unconditionally.

4. Security
- No RLS changes; jobs call edge functions over HTTPS with the public anon key.
*/

SELECT cron.unschedule('bolt-autonomous-wellness-monitor') FROM cron.job WHERE jobname = 'bolt-autonomous-wellness-monitor';
SELECT cron.unschedule('bolt-autonomous-position-monitor') FROM cron.job WHERE jobname = 'bolt-autonomous-position-monitor';
SELECT cron.unschedule('bolt-autonomous-midtrade-executor') FROM cron.job WHERE jobname = 'bolt-autonomous-midtrade-executor';

SELECT cron.schedule(
  'bolt-autonomous-wellness-monitor',
  '*/15 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/autonomous-wellness-monitor',
    headers := '{"Content-Type": "application/json", "Authorization": "Bearer anon-key-placeholder"}',
    body := '{}'::jsonb
  ) AS request_id;
  $$
);

SELECT cron.schedule(
  'bolt-autonomous-position-monitor',
  '* * * * *',
  $$
  SELECT net.http_post(
    url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/autonomous-position-monitor',
    headers := '{"Content-Type": "application/json", "Authorization": "Bearer anon-key-placeholder"}',
    body := '{}'::jsonb
  ) AS request_id;
  $$
);

SELECT cron.schedule(
  'bolt-autonomous-midtrade-executor',
  '* * * * *',
  $$
  SELECT net.http_post(
    url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/autonomous-midtrade-executor',
    headers := '{"Content-Type": "application/json", "Authorization": "Bearer anon-key-placeholder"}',
    body := '{}'::jsonb
  ) AS request_id;
  $$
);
