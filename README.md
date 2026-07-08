# Greenfield Portfolio Data Platform

Data pipeline + database + frontend behind the Greenfield operational dashboard.
26 preferred-equity / mezzanine positions in multifamily development deals.

## Quick start (new collaborator)

```bash
git clone <this repo> && cd greenfield
./setup.sh          # checks node, creates .env, runs integrity check
```
Then fill in `.env` (ask Tom for the Supabase credentials) and read `CLAUDE.md`
— or just open Claude Code in this folder; it picks up CLAUDE.md automatically.

## Structure

| Path | What it is |
|---|---|
| `CLAUDE.md` | Working guide: architecture, commands, conventions, roadmap |
| `docs/data-model.md` | Data model design — entities, ERD, source→table mapping |
| `sql/01_core.sql` | Schemas (raw/core/mart), 19 tables, metric registry |
| `sql/02_marts.sql` | Reporting views the frontend reads |
| `sql/03_seed.sql` | **Generated** seed (~4,900 rows) — do not edit |
| `pipeline/extract_seed.mjs` | Source HTML → seed.json + 03_seed.sql |
| `pipeline/verify_seed.mjs` | Static integrity check (columns, enums, FKs, uniques) |
| `pipeline/daily_ingest.mjs` | Daily simulated vendor feed → `core.metric_observation` |
| `.github/workflows/daily_ingest.yml` | Runs the ingest daily (needs repo secrets) |
| `frontend/index.html` | Live portfolio grid + deal charts (reads `mart` views) |
| `data/seed.json` | Extracted rows grouped by table |

## Database setup (Supabase)

1. Create a project at supabase.com (free tier)
2. SQL editor — run in order: `01_core.sql` → `03_seed.sql` → `02_marts.sql`
3. Settings → Data API → Exposed schemas: add **`mart`** and **`core`**
4. Sanity check: `select count(*) from mart.v_portfolio_summary;` → 26

## Daily ingest

Simulates a new month of vendor data per run (construction progresses, lease-up
fills, PIK accrues). Idempotent upserts, `source='daily_sim'`.

```bash
node pipeline/daily_ingest.mjs --dry-run   # preview
node pipeline/daily_ingest.mjs             # write
```

Automated: `.github/workflows/daily_ingest.yml` runs daily at 12:00 UTC.
Add repo secrets `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`
(GitHub → Settings → Secrets and variables → Actions), or trigger manually
from the Actions tab.

## Frontend

Open `frontend/index.html` in any browser (double-click works — no build, no
server). First run asks for the Supabase URL + **anon** key, stored in the
browser only. Sortable portfolio grid; click a deal for 12-month occupancy /
construction / NOI / balance charts.

**Hosting:** repo → Settings → Pages → deploy from `main` branch → site serves
at `https://<user>.github.io/<repo>/frontend/`. (Vercel/Netlify work the same
way — static files, zero config.)

## Regenerate seed

```bash
node pipeline/extract_seed.mjs <path-to-Greenfield_FinanceData.html>
node pipeline/verify_seed.mjs
```

## Known quirks

The source HTML's portfolio grid (PORT_DATA) disagrees with its own detail
objects on 14 values (occupancy/NOI for a few assets). Detail objects win;
the extractor prints the diff on every run.
