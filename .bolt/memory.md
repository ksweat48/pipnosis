# Project memory

## Product intent & audience

- **Pipnosis** — financial data application using Finnhub API for market data/backfills.
- Production-oriented; user values scalable, intentional architecture over quick patches.
- Audience likely traders/analysts given Finnhub integration for financial data.

## Brand personality & voice

- Technical, direct, production-minded communication.
- Values transparency: explain *why* changes are needed, identify responsibility owners, call out side effects.
- No silent behavior changes or undocumented fallbacks.

## Visual design & UX direction

- Stack: Vite + React (JSX), Tailwind CSS, React hooks, lucide-react for icons.
- No additional UI libraries or icon packs unless explicitly requested.
- Beautiful, non-cookie-cutter, production-grade interfaces expected by default.

## Decisions, constraints & rationale

- **Database**: Supabase backend; live DB has ~524 tables and ~654–813 functions in a large `public` schema.
- **Tooling limitation**: Bolt's table browser times out scanning this unusually large schema; database itself is reachable and not paused. Workaround: use Supabase dashboard for table management.
- **Secrets**: `FINNHUB_API_KEY` managed via Database → Secrets; missing key only affects Finnhub backfills, not core app.
- **Security debt**: A hardcoded fallback Finnhub token exists in a server function — must be rotated before production.
- **Change protocol (CCIP)**: All upgrades must follow System Map → Logic Contract → Dry-Run Simulation → Compatibility Check → Staged Deployment → Post-Deploy Verification. No code written until complete.
- **Architecture (SSOT)**: Every responsibility has one authoritative owner; no duplicated logic; fix root causes not symptoms; fail loudly on misuse.

## Open questions & assumptions

- Schema size (500+ tables/functions) may need archiving or namespacing to reduce introspection timeouts long-term.
- Hardcoded token rotation status unknown — assumed still pending.
- No confirmation whether Finnhub is the only external data provider or if others are planned.
- App's primary UI flows (dashboards, tables, charts?) not yet detailed — only DB and API integration context inferred.