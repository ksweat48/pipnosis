# Project memory

## Product intent & audience

- **Pipnosis** — financial data/trading application using Finnhub API for market data/backfills.
- Migrating backend functions from Netlify to Bolt Cloud; staged waves.
- Audience: traders/analysts; system places real trades via MetaAPI and uses OpenAI for chat/wellness AI.

## Brand personality & voice

- Technical, direct, production-minded communication.
- Values transparency: explain *why*, identify responsibility owners, call out side effects.
- No silent behavior changes or undocumented fallbacks.

## Visual design & UX direction

- Stack: Vite + React (JSX), Tailwind CSS, React hooks, lucide-react for icons.
- No additional UI libraries or icon packs unless explicitly requested.
- Beautiful, non-cookie-cutter, production-grade interfaces expected by default.
- Several frontend screens still call Netlify for live prices; will switch when redesigned price fetcher lands on Bolt.

## Decisions, constraints & rationale

- **Database**: Supabase backend; ~524 tables, ~654–813 functions in large `public` schema. Bolt table browser times out scanning; use Supabase dashboard instead.
- **Secrets**: `FINNHUB_API_KEY` via DB secrets; hardcoded fallback token in a server function must be rotated before production. OpenAI key not yet in Bolt vault — blocks chat/wellness AI port.
- **Change protocol (CCIP)**: System Map → Logic Contract → Dry-Run Simulation → Compatibility Check → Staged Deployment → Post-Deploy Verification. No code until complete.
- **Architecture (SSOT)**: One authoritative owner per responsibility; no duplicated logic; fix root causes; fail loudly on misuse.
- **Migration validator**: Rejects outer DO blocks in migrations; use plain statements instead.
- **Wave 1 (prior)**: Backend functions deployed to Bolt (checkout, portal, etc.).
- **Wave 2 (current)** — 4 scheduled scanners moved to Bolt, triggered by pg_cron (same DB scheduler as candle aggregator), replacing Netlify timers; market-closed gates preserved:
  - Price/log cleanup (hourly) — verified: deleted 558 stale rows first run.
  - Stuck session cleaner (every minute) — frees hanging sessions; safety rule preserved (never closes session with open trades).
  - VWAP kiss scanner (every 2 min) — scans 6-pair watchlist.
  - Daily PIP index (midnight UTC) — computes/stores index with audit metadata.

## Open questions & assumptions

- **Remaining Bolt cutover** (in suggested safe order):
  1. Stripe webhook cutover — small; one Stripe dashboard change; checkout/portal already live on Bolt. Done last.
  2. Trading execution monitors (entry, position, mid-trade, wellness, gap-filler) — large/complex; need live-price redesign; place real trades; MetaAPI/OpenAI dependencies; require careful staging.
  3. OpenAI chat + wellness AI — blocked on OpenAI key in Bolt vault.
  4. Frontend get-live-price callers — switch when redesigned price fetcher lands.
- Hardcoded token rotation status unknown — assumed still pending.
- Schema size (500+ tables/functions) may need archiving/namespacing long-term.
- Not confirmed whether Finnhub is sole external data provider or others planned.
- Primary UI flows (dashboards, tables, charts) not yet detailed.