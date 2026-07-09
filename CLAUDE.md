# Greenfield Portfolio Data Platform

Internal data platform for a real-estate credit portfolio: 26 preferred-equity /
mezzanine positions in multifamily development deals. Postgres (Supabase) stores
normalized data; SQL views feed a static frontend; a daily script simulates
vendor data arriving.

## Architecture

```
dashboard HTML (source data) ──> pipeline/extract_seed.mjs ──> sql/03_seed.sql
                                                                    │
Supabase Postgres:  raw ──> core (19 tables) ──> mart (views) <─────┘
                                    ▲                  │
        pipeline/daily_ingest.mjs ──┘                  └──> frontend/index.html
        (GitHub Actions, daily)
```

- **raw** — vendor payloads as-received (JSONB). Manual entry is vendor='manual'.
- **core** — normalized entities. `deal` is the hub; monthly numbers live in the
  long-format `metric_observation` (one row per deal/metric/month). New vendor
  metrics = new `metric_code` rows, never ALTER TABLE.
- **mart** — reporting views. ALL dashboard math lives here, not in JS.

Full model: `docs/data-model.md` (entities, ERD, source→table mapping).

## Commands

```bash
node pipeline/extract_seed.mjs <dashboard.html>  # regenerate seed from source HTML
node pipeline/verify_seed.mjs                    # static integrity check (run before loading)
node pipeline/daily_ingest.mjs --dry-run         # preview next simulated month
node pipeline/daily_ingest.mjs                   # advance portfolio one month
```

All scripts are zero-dependency Node (>=18). No npm install needed.

## Environment

Copy `.env.example` to `.env` (gitignored):
- `SUPABASE_URL` — project URL
- `SUPABASE_ANON_KEY` — read key (frontend)
- `SUPABASE_SERVICE_ROLE_KEY` — write key for ingest (Dashboard > Settings >
  API keys). NEVER commit, never put in frontend.

GitHub Actions needs `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` as repo
secrets (Settings > Secrets and variables > Actions).

## Supabase config (already done on the live project)

1. Run in SQL editor, in order: `sql/01_core.sql` → `sql/03_seed.sql` → `sql/02_marts.sql`
2. Settings > Data API > Exposed schemas: add `mart` (frontend reads) and
   `core` (ingest writes).

## Conventions

- `sql/03_seed.sql` and `data/seed.json` are GENERATED — never edit by hand.
- Source-data precedence: per-deal detail objects win over the PORT_DATA grid
  (the dummy data disagrees with itself in 14 places; extractor prints the diff).
- Dates: monthly series use month-start dates. Mixed-precision source dates
  ('Apr 16, 2027' vs 'Jun 2027') are kept as text where noted in the DDL.
- New metrics: insert into `core.metric_definition` first, then observations.
- Schema changes: new numbered migration file (`sql/04_*.sql`), never edit 01.
- RLS is intentionally OFF while data is dummy. Before real data: add
  `sql/04_security.sql` (enable RLS on core, policies for authenticated users).

## Guardrails — IMPORTANT

- NEVER run destructive SQL (`drop`, `truncate`, `delete` without a `where source='daily_sim'` filter, `alter table ... drop column`) against the shared Supabase project without explicit confirmation from BOTH collaborators.
- NEVER edit already-applied migrations (`01`–`04`). Schema changes = new numbered file, reviewed via PR before running against the shared DB.
- NEVER commit `.env`, keys, or credentials. The service-role key never appears in frontend code.
- Do not rewrite git history (`push --force`) on `main`.
- The database is disposable and rebuildable from `sql/01→03→02→04` — if in doubt, rebuild rather than hand-patch.
- Prefer working on a branch + PR over committing straight to `main`.

## Roadmap / open items

- [ ] Auth + RLS (`04_security.sql`) when real data lands
- [ ] Replace simulator in `daily_ingest.mjs` with real vendor API calls
- [ ] Manual-entry forms (deal intake, monthly update) on the frontend
- [ ] CI: run `verify_seed.mjs` on PRs
- [ ] Port the full-featured dashboard (source HTML) to read mart views
