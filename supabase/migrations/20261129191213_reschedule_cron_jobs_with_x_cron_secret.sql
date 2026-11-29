/*
# Reschedule seven pg_cron jobs to send x-cron-secret header

1. Purpose
- Re-creates seven scheduled pg_cron jobs so each fires its edge function with
  an x-cron-secret header read from the Supabase Vault, replacing the previous
  anon-key Authorization bearer header.
- Each unschedule/schedule pair is gated on the vault secret
  'pipnosis_cron_secret' existing, so nothing changes if the secret is absent.
- Jobs affected: realtime-prices-cleanup, cleanup-stuck-continuation-sessions,
  scan-vwap-kisses, compute-daily-pip-index, bolt-autonomous-wellness-monitor,
  bolt-autonomous-position-monitor, bolt-autonomous-midtrade-executor.

2. Modified objects
- cron.job rows only. No tables, columns, policies, grants, or functions change.

3. Security
- Secret values are read from vault.decrypted_secrets inside the scheduled
  command; they are never stored in the cron.job command text in plaintext.
- The final statement is a read-only verification SELECT.

4. Important notes
- Idempotent: cron.unschedule before cron.schedule, re-runnable safely.
- realtime-prices-cleanup and scan-vwap-kisses remain gated on
  public.is_forex_market_open().
*/

SELECT cron.unschedule('realtime-prices-cleanup') FROM cron.job WHERE jobname = 'realtime-prices-cleanup' AND EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');
SELECT cron.schedule(
  'realtime-prices-cleanup',
  '0 * * * *',
  $job$DO $$ BEGIN
    IF public.is_forex_market_open() THEN
      PERFORM net.http_post(
        url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/realtime-prices-cleanup',
        body := '{}'::jsonb,
        headers := jsonb_build_object('Content-Type', 'application/json',
          'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'pipnosis_cron_secret'))
      );
    END IF;
  END $$;$job$
)
WHERE EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');

SELECT cron.unschedule('cleanup-stuck-continuation-sessions') FROM cron.job WHERE jobname = 'cleanup-stuck-continuation-sessions' AND EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');
SELECT cron.schedule(
  'cleanup-stuck-continuation-sessions',
  '*/1 * * * *',
  $job$DO $$ BEGIN
    PERFORM net.http_post(
      url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/cleanup-stuck-continuation-sessions',
      body := '{}'::jsonb,
      headers := jsonb_build_object('Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'pipnosis_cron_secret'))
    );
  END $$;$job$
)
WHERE EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');

SELECT cron.unschedule('scan-vwap-kisses') FROM cron.job WHERE jobname = 'scan-vwap-kisses' AND EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');
SELECT cron.schedule(
  'scan-vwap-kisses',
  '*/2 * * * *',
  $job$DO $$ BEGIN
    IF public.is_forex_market_open() THEN
      PERFORM net.http_post(
        url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/scan-vwap-kisses',
        body := '{}'::jsonb,
        headers := jsonb_build_object('Content-Type', 'application/json',
          'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'pipnosis_cron_secret'))
      );
    END IF;
  END $$;$job$
)
WHERE EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');

SELECT cron.unschedule('compute-daily-pip-index') FROM cron.job WHERE jobname = 'compute-daily-pip-index' AND EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');
SELECT cron.schedule(
  'compute-daily-pip-index',
  '0 0 * * *',
  $job$DO $$ BEGIN
    PERFORM net.http_post(
      url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/compute-daily-pip-index',
      body := '{}'::jsonb,
      headers := jsonb_build_object('Content-Type', 'application/json',
        'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'pipnosis_cron_secret'))
    );
  END $$;$job$
)
WHERE EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');

SELECT cron.unschedule('bolt-autonomous-wellness-monitor') FROM cron.job WHERE jobname = 'bolt-autonomous-wellness-monitor' AND EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');
SELECT cron.schedule(
  'bolt-autonomous-wellness-monitor',
  '*/15 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/autonomous-wellness-monitor',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'pipnosis_cron_secret')),
    body := '{}'::jsonb
  ) AS request_id;
  $$
)
WHERE EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');

SELECT cron.unschedule('bolt-autonomous-position-monitor') FROM cron.job WHERE jobname = 'bolt-autonomous-position-monitor' AND EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');
SELECT cron.schedule(
  'bolt-autonomous-position-monitor',
  '* * * * *',
  $$
  SELECT net.http_post(
    url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/autonomous-position-monitor',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'pipnosis_cron_secret')),
    body := '{}'::jsonb
  ) AS request_id;
  $$
)
WHERE EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');

SELECT cron.unschedule('bolt-autonomous-midtrade-executor') FROM cron.job WHERE jobname = 'bolt-autonomous-midtrade-executor' AND EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');
SELECT cron.schedule(
  'bolt-autonomous-midtrade-executor',
  '* * * * *',
  $$
  SELECT net.http_post(
    url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/autonomous-midtrade-executor',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'pipnosis_cron_secret')),
    body := '{}'::jsonb
  ) AS request_id;
  $$
)
WHERE EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'pipnosis_cron_secret');

SELECT jobname, schedule, (command LIKE '%x-cron-secret%') AS sends_secret, (command LIKE '%Authorization%') AS has_old_auth
FROM cron.job
WHERE jobname IN ('realtime-prices-cleanup','cleanup-stuck-continuation-sessions','scan-vwap-kisses','compute-daily-pip-index',
                  'bolt-autonomous-wellness-monitor','bolt-autonomous-position-monitor','bolt-autonomous-midtrade-executor')
ORDER BY jobname;
