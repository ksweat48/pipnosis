/*
# Schedule wave-2 migrated scanners via pg_cron (CCIP-2026-1129B)

1. Purpose
- Replaces Netlify scheduled-function triggers for four backends migrated to
  Bolt edge functions: realtime-prices-cleanup (hourly), cleanup-stuck-
  continuation-sessions (every minute), scan-vwap-kisses (every 2 minutes),
  compute-daily-pip-index (daily 00:00 UTC).
- Same net.http_post → edge function pattern as existing job update-open-trade-pnl.

2. Idempotency
- Each cron.unschedule is guarded with WHERE EXISTS so re-running never errors
  and re-scheduling never duplicates jobs.

3. Safety
- cleanup-stuck-continuation-sessions runs unconditionally (stuck-session
  cleanup must run even on weekends to close abandoned continuation states).
- scan-vwap-kisses and realtime-prices-cleanup gated on is_forex_market_open().
- compute-daily-pip-index runs daily regardless of market state.
*/

SELECT cron.unschedule('realtime-prices-cleanup') FROM cron.job WHERE jobname = 'realtime-prices-cleanup';

SELECT cron.schedule(
  'realtime-prices-cleanup',
  '0 * * * *',
  $job$DO $$ BEGIN
    IF public.is_forex_market_open() THEN
      PERFORM net.http_post(
        url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/realtime-prices-cleanup',
        body := '{}'::jsonb,
        headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im56aXNneGRseWRpaGx3c3ZvbmZ5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NTk1OTU1NDAsImV4cCI6MjA3NTE3MTU0MH0.ZK6iWNbmb0BR5ZhzWQrTaZR_09Z0ls5Og9dFpmcuh7M')
      );
    END IF;
  END $$;$job$
);

SELECT cron.unschedule('cleanup-stuck-continuation-sessions') FROM cron.job WHERE jobname = 'cleanup-stuck-continuation-sessions';

SELECT cron.schedule(
  'cleanup-stuck-continuation-sessions',
  '*/1 * * * *',
  $job$DO $$ BEGIN
    PERFORM net.http_post(
      url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/cleanup-stuck-continuation-sessions',
      body := '{}'::jsonb,
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im56aXNneGRseWRpaGx3c3ZvbmZ5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NTk1OTU1NDAsImV4cCI6MjA3NTE3MTU0MH0.ZK6iWNbmb0BR5ZhzWQrTaZR_09Z0ls5Og9dFpmcuh7M')
    );
  END $$;$job$
);

SELECT cron.unschedule('scan-vwap-kisses') FROM cron.job WHERE jobname = 'scan-vwap-kisses';

SELECT cron.schedule(
  'scan-vwap-kisses',
  '*/2 * * * *',
  $job$DO $$ BEGIN
    IF public.is_forex_market_open() THEN
      PERFORM net.http_post(
        url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/scan-vwap-kisses',
        body := '{}'::jsonb,
        headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im56aXNneGRseWRpaGx3c3ZvbmZ5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NTk1OTU1NDAsImV4cCI6MjA3NTE3MTU0MH0.ZK6iWNbmb0BR5ZhzWQrTaZR_09Z0ls5Og9dFpmcuh7M')
      );
    END IF;
  END $$;$job$
);

SELECT cron.unschedule('compute-daily-pip-index') FROM cron.job WHERE jobname = 'compute-daily-pip-index';

SELECT cron.schedule(
  'compute-daily-pip-index',
  '0 0 * * *',
  $job$DO $$ BEGIN
    PERFORM net.http_post(
      url := 'https://nzisgxdlydihlwsvonfy.supabase.co/functions/v1/compute-daily-pip-index',
      body := '{}'::jsonb,
      headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im56aXNneGRseWRpaGx3c3ZvbmZ5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NTk1OTU1NDAsImV4cCI6MjA3NTE3MTU0MH0.ZK6iWNbmb0BR5ZhzWQrTaZR_09Z0ls5Og9dFpmcuh7M')
    );
  END $$;$job$
);
