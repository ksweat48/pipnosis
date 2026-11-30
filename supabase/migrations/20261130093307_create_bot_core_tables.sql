-- Pipnosis autonomous bot — core schema (DRAFT, NOT APPLIED).
-- Path A: pasted BY HAND into Bolt's Database panel → table → Query → Run (only after Haggai's OK).
-- Kept outside supabase/migrations on purpose, so nothing applies it automatically.
-- Additive only: no existing table is altered or dropped. Reversible with 099_bot_core_down.sql.
--
-- 30 Nov 2026: is_test + expectancy gate (approved to include in this draft; still not applied).
-- Test rows (is_test = true) have their own ledger hash chain, are hidden from every public
-- record view/RPC and from the push-alert path, and are readable only by registered test users.

create extension if not exists pgcrypto;

-- 0) Dedicated test users (auth uid only). Service role writes this after a site signup
--    (Pipnosis Dev's own test account, no real card) and Haggai's OK for that one-row insert.
create table if not exists public.bot_test_users (
  user_id uuid primary key references auth.users(id) on delete cascade,
  label text not null default 'pipnosis-dev-test',
  created_at timestamptz not null default now()
);

-- 1) Every deterministic setup the scanner produced (and what happened to it).
create table if not exists public.bot_setups (
  id text primary key,                       -- e.g. XAUUSD-2026-11-24T09:25:00.000Z-BUY
  symbol text not null,
  direction text not null check (direction in ('BUY','SELL')),
  trigger text not null,
  detected_at timestamptz not null,
  setup jsonb not null,                      -- full Setup object (levels + context)
  status text not null default 'pending_review'
    check (status in ('pending_review','reviewing','approved','rejected','error','skipped')),
  review jsonb,                              -- parsed Alpha answer
  gate jsonb,                                -- rule-gate decision (reasons, adjustments, plan)
  -- Expectancy gate fields (filled when the rule gate runs; null while pending).
  -- win_prob is the probability the gate used (calibrated when enough data), 0-100.
  -- planned_rr is R:R to TP2 after bounded refinement.
  -- expected_r is plan expectancy in R (see public.bot_expected_r).
  -- gate_passed is true only if win_prob > 70 AND expected_r > 0 AND the other hard rules pass.
  win_prob numeric(6,3) check (win_prob is null or (win_prob >= 0 and win_prob <= 100)),
  planned_rr numeric(8,4),
  expected_r numeric(8,4),
  gate_passed boolean,
  model text,
  prompt_version text,
  tokens_in int, tokens_out int, cost_usd numeric(10,5),
  reviewed_at timestamptz,
  is_test boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists bot_setups_status_idx
  on public.bot_setups(status, detected_at);
create index if not exists bot_setups_public_status_idx
  on public.bot_setups(status, detected_at) where is_test = false;
create index if not exists bot_setups_is_test_status_idx
  on public.bot_setups(is_test, status, detected_at);

-- 2) Bot paper trades (one bot account, results in R).
--    probability_used is the win_prob the gate used. planned_rr / expected_r are stored
--    so the public record can show the plan the gate accepted.
create table if not exists public.bot_trades (
  id uuid primary key default gen_random_uuid(),
  setup_id text not null references public.bot_setups(id),
  symbol text not null,
  direction text not null,
  entry_type text not null,
  planned_entry numeric not null,
  initial_sl numeric not null,
  sl numeric not null,
  tp1 numeric not null,
  tp2 numeric not null,
  planned_rr numeric(8,4) not null,
  expected_r numeric(8,4) not null,
  status text not null check (status in ('PENDING','OPEN','CLOSED','EXPIRED','CANCELLED')),
  fill_price numeric, filled_at timestamptz, tp1_hit_at timestamptz,
  remaining numeric not null default 1,
  realized_r numeric not null default 0,
  close_reason text, closed_at timestamptz,
  probability_raw numeric not null,
  probability_used numeric not null,
  probability_calibrated boolean not null default false,
  is_test boolean not null default false,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
-- Live and test each get their own one-active-per-symbol slot, so a test trade cannot block a live one.
create unique index if not exists bot_trades_one_active_per_symbol
  on public.bot_trades(symbol, is_test) where status in ('PENDING','OPEN');
create index if not exists bot_trades_public_closed_idx
  on public.bot_trades(closed_at) where is_test = false and status = 'CLOSED';
create index if not exists bot_trades_is_test_status_idx
  on public.bot_trades(is_test, status, created_at);

-- 3) Public append-only ledger with hash chain (signals + every lifecycle event).
--    Primary key is (is_test, seq): test events are a separate chain starting at seq 1
--    with the genesis prev_hash, so filtering is_test = false leaves a contiguous
--    verifiable public chain (no gaps, no mixed hashes).
create table if not exists public.bot_ledger (
  is_test boolean not null default false,
  seq bigint not null,
  prev_hash text not null,
  hash text not null unique,
  event_type text not null,                  -- SIGNAL | FILLED | TP1_PARTIAL_BE | CLOSED | EXPIRED | CANCELLED
  trade_id uuid references public.bot_trades(id),
  payload jsonb not null,
  created_at timestamptz not null default now(),
  primary key (is_test, seq)
);

create or replace function public.bot_ledger_guard() returns trigger language plpgsql as $$
declare last_row public.bot_ledger%rowtype;
begin
  if tg_op <> 'INSERT' then
    raise exception 'bot_ledger is append-only';
  end if;
  select * into last_row
    from public.bot_ledger
   where is_test = new.is_test
   order by seq desc
   limit 1;
  if found then
    if new.seq <> last_row.seq + 1 or new.prev_hash <> last_row.hash then
      raise exception 'bot_ledger chain broken (is_test %, seq %, prev %)', new.is_test, new.seq, new.prev_hash;
    end if;
  elsif new.seq <> 1 or new.prev_hash <> repeat('0', 64) then
    raise exception 'bot_ledger chain % must start at seq 1 with genesis prev_hash', new.is_test;
  end if;
  return new;
end $$;

drop trigger if exists bot_ledger_guard_ins on public.bot_ledger;
create trigger bot_ledger_guard_ins before insert on public.bot_ledger
  for each row execute function public.bot_ledger_guard();
drop trigger if exists bot_ledger_guard_mod on public.bot_ledger;
create trigger bot_ledger_guard_mod before update or delete on public.bot_ledger
  for each row execute function public.bot_ledger_guard();
drop trigger if exists bot_ledger_guard_trunc on public.bot_ledger;
create trigger bot_ledger_guard_trunc before truncate on public.bot_ledger
  for each statement execute function public.bot_ledger_guard();
-- Note: the hash itself is computed and re-verified in code (src/bot-core/hash-chain.ts);
-- the DB enforces order + no edits, per chain (is_test). Daily head hash is published
-- from the public chain only (is_test = false).

-- 3b) is_test is immutable, and a trade/ledger row must match its parent flag.
create or replace function public.bot_is_test_consistency() returns trigger language plpgsql as $$
declare parent_flag boolean;
begin
  if tg_op = 'UPDATE' and new.is_test is distinct from old.is_test then
    raise exception 'is_test is immutable';
  end if;
  if tg_op = 'INSERT' and tg_table_name = 'bot_trades' then
    select is_test into parent_flag from public.bot_setups where id = new.setup_id;
    if parent_flag is null then
      raise exception 'bot_trades.setup_id % not found', new.setup_id;
    end if;
    if new.is_test is distinct from parent_flag then
      raise exception 'bot_trades.is_test must match bot_setups.is_test';
    end if;
  elsif tg_op = 'INSERT' and tg_table_name = 'bot_ledger' and new.trade_id is not null then
    select is_test into parent_flag from public.bot_trades where id = new.trade_id;
    if parent_flag is null then
      raise exception 'bot_ledger.trade_id % not found', new.trade_id;
    end if;
    if new.is_test is distinct from parent_flag then
      raise exception 'bot_ledger.is_test must match bot_trades.is_test';
    end if;
  end if;
  return new;
end $$;

drop trigger if exists bot_setups_is_test_guard on public.bot_setups;
create trigger bot_setups_is_test_guard before update on public.bot_setups
  for each row execute function public.bot_is_test_consistency();
drop trigger if exists bot_trades_is_test_guard on public.bot_trades;
create trigger bot_trades_is_test_guard before insert or update on public.bot_trades
  for each row execute function public.bot_is_test_consistency();
drop trigger if exists bot_ledger_is_test_guard on public.bot_ledger;
create trigger bot_ledger_is_test_guard before insert or update on public.bot_ledger
  for each row execute function public.bot_is_test_consistency();

-- 4) Plan expectancy in R.
--    p = win_prob/100. A win realizes partial_at_tp1 * tp1_r plus the runner at planned_rr.
--    A loss realizes -1R. Defaults match BOT_RULES (tp1R = 1.0, partialAtTp1 = 0.5).
--    The gate requires win_prob > 70 (existing bar, unchanged) AND expected_r > 0.
create or replace function public.bot_expected_r(
  win_prob numeric,
  planned_rr numeric,
  tp1_r numeric default 1.0,
  partial_at_tp1 numeric default 0.5
) returns numeric
language sql
immutable
as $$
  select case
    when win_prob is null or planned_rr is null then null
    else round(
      (win_prob / 100.0) * (partial_at_tp1 * tp1_r + (1 - partial_at_tp1) * planned_rr)
      - (1 - win_prob / 100.0) * 1
    , 4)
  end
$$;

-- 5) Public record views (defense in depth: always is_test = false, even for service_role).
create or replace view public.bot_public_setups
  with (security_invoker = true) as
select * from public.bot_setups where is_test = false;

create or replace view public.bot_public_trades
  with (security_invoker = true) as
select * from public.bot_trades where is_test = false;

create or replace view public.bot_public_ledger
  with (security_invoker = true) as
select * from public.bot_ledger where is_test = false;

create or replace view public.bot_calibration
  with (security_invoker = true) as
select width_bucket(least(probability_raw, 99.999), 0, 100, 10) as bucket,
       count(*) as n,
       avg(probability_raw) as mean_predicted,
       avg((realized_r > 0)::int)::numeric(5,3) as realized_win_rate
from public.bot_trades
where status = 'CLOSED' and is_test = false
group by 1
order by 1;

-- Live daily realised R for the rule gate (UTC day). Test trades are excluded.
create or replace view public.bot_public_daily_r
  with (security_invoker = true) as
select coalesce(sum(realized_r), 0) as daily_realized_r
from public.bot_trades
where is_test = false
  and status = 'CLOSED'
  and closed_at >= date_trunc('day', timezone('utc', now())) at time zone 'utc';

-- 6) Public record stats RPC. Hard-filters is_test = false (security definer, so this
--    cannot be widened by a caller). Used by the /record page.
create or replace function public.bot_record_stats(p_is_test boolean)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with closed as (
    select id, realized_r, closed_at
    from public.bot_trades
    where is_test = p_is_test and status = 'CLOSED' and closed_at is not null
  ),
  numbered as (
    select id, realized_r, closed_at,
           sum(realized_r) over (order by closed_at, id) as cum_r
    from closed
  ),
  peaked as (
    select *, max(cum_r) over (order by closed_at, id) as peak
    from numbered
  ),
  agg as (
    select
      count(*)::bigint as trades,
      count(*) filter (where realized_r > 1e-6)::bigint as wins,
      count(*) filter (where realized_r < -1e-6)::bigint as losses,
      count(*) filter (where realized_r between -1e-6 and 1e-6)::bigint as breakevens,
      coalesce(sum(realized_r), 0) as total_r,
      coalesce(max(peak - cum_r), 0) as max_drawdown_r,
      coalesce(sum(realized_r) filter (where realized_r > 1e-6), 0) as gross_win,
      coalesce(sum(-realized_r) filter (where realized_r < -1e-6), 0) as gross_loss
    from peaked
  )
  select jsonb_build_object(
    'is_test', p_is_test,
    'trades', trades,
    'wins', wins,
    'losses', losses,
    'breakevens', breakevens,
    'win_rate', case when trades > 0 then round(wins::numeric / trades, 4) else 0 end,
    'avg_r', case when trades > 0 then round(total_r / trades, 4) else 0 end,
    'total_r', round(total_r, 4),
    'profit_factor', case when gross_loss > 0 then round(gross_win / gross_loss, 4) else null end,
    'max_drawdown_r', round(max_drawdown_r, 4)
  )
  from agg;
$$;

create or replace function public.bot_public_record()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select public.bot_record_stats(false);
$$;

-- Test-user-only stats (is_test = true). Refuses anyone not in bot_test_users.
create or replace function public.bot_test_record()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if auth.uid() is null or not exists (
    select 1 from public.bot_test_users where user_id = auth.uid()
  ) then
    raise exception 'not a bot test user' using errcode = '42501';
  end if;
  return public.bot_record_stats(true);
end;
$$;

-- 7) Push-alert path. Returns only the public chain. The notifier MUST use this
--    (or bot_public_ledger) so test events cannot be fanned out to signed-in users.
create or replace function public.bot_alertable_ledger_events(since_seq bigint default 0)
returns table (
  seq bigint,
  hash text,
  event_type text,
  trade_id uuid,
  payload jsonb,
  created_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select l.seq, l.hash, l.event_type, l.trade_id, l.payload, l.created_at
  from public.bot_ledger l
  where l.is_test = false
    and l.seq > coalesce(since_seq, 0)
  order by l.seq;
$$;

-- 8) Small key/value state (calendar cache, cooldowns, kill switch, test_mode).
create table if not exists public.bot_state (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
insert into public.bot_state(key, value) values
  ('enabled', 'false'::jsonb),
  ('test_mode', 'false'::jsonb)
on conflict do nothing;

-- RLS: public can READ only non-test setups/trades/ledger; only the service role writes.
-- Registered test users can also read is_test = true rows (and their bot_test_users row).
alter table public.bot_setups enable row level security;
alter table public.bot_trades enable row level security;
alter table public.bot_ledger enable row level security;
alter table public.bot_state enable row level security;
alter table public.bot_test_users enable row level security;

drop policy if exists bot_trades_public_read on public.bot_trades;
create policy bot_trades_public_read on public.bot_trades
  for select to anon, authenticated using (is_test = false);
drop policy if exists bot_trades_test_read on public.bot_trades;
create policy bot_trades_test_read on public.bot_trades
  for select to authenticated
  using (
    is_test = true
    and exists (select 1 from public.bot_test_users u where u.user_id = auth.uid())
  );

drop policy if exists bot_ledger_public_read on public.bot_ledger;
create policy bot_ledger_public_read on public.bot_ledger
  for select to anon, authenticated using (is_test = false);
drop policy if exists bot_ledger_test_read on public.bot_ledger;
create policy bot_ledger_test_read on public.bot_ledger
  for select to authenticated
  using (
    is_test = true
    and exists (select 1 from public.bot_test_users u where u.user_id = auth.uid())
  );

drop policy if exists bot_setups_public_read on public.bot_setups;
create policy bot_setups_public_read on public.bot_setups
  for select to anon, authenticated using (is_test = false);
drop policy if exists bot_setups_test_read on public.bot_setups;
create policy bot_setups_test_read on public.bot_setups
  for select to authenticated
  using (
    is_test = true
    and exists (select 1 from public.bot_test_users u where u.user_id = auth.uid())
  );

drop policy if exists bot_test_users_self_read on public.bot_test_users;
create policy bot_test_users_self_read on public.bot_test_users
  for select to authenticated using (user_id = auth.uid());

-- bot_state: no policies → service role only.

grant select on public.bot_public_setups, public.bot_public_trades, public.bot_public_ledger,
              public.bot_calibration, public.bot_public_daily_r
  to anon, authenticated;

revoke all on function public.bot_record_stats(boolean) from public;
revoke all on function public.bot_alertable_ledger_events(bigint) from public;
revoke all on function public.bot_public_record() from public;
revoke all on function public.bot_test_record() from public;
revoke all on function public.bot_expected_r(numeric, numeric, numeric, numeric) from public;

grant execute on function public.bot_public_record() to anon, authenticated;
grant execute on function public.bot_test_record() to authenticated;
grant execute on function public.bot_expected_r(numeric, numeric, numeric, numeric) to anon, authenticated;
grant execute on function public.bot_alertable_ledger_events(bigint) to service_role;
