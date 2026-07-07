# Greenfield Portfolio Data Platform

Data pipeline + database behind the Greenfield operational dashboard.
26 preferred-equity / mezzanine positions in multifamily development deals.

## Structure

- `docs/data-model.md` — entity model, ERD, source→table mapping
- `sql/01_core.sql` — schemas (raw/core/mart) + 19 core tables + metric registry
- `sql/02_marts.sql` — reporting views the frontend reads
- `sql/03_seed.sql` — generated seed data (~4,900 rows) — do not edit
- `pipeline/extract_seed.mjs` — parses the source dashboard HTML → seed.json + 03_seed.sql
- `pipeline/verify_seed.mjs` — static integrity check (columns, enums, FKs, unique keys)
- `data/seed.json` — extracted rows, grouped by table

## Setup (Supabase)

1. Create a Supabase project
2. Run `sql/01_core.sql`, then `03_seed.sql`, then `02_marts.sql` in the SQL editor
3. Settings → API → add `mart` to "Exposed schemas"

## Regenerate seed

```
node pipeline/extract_seed.mjs <path-to-Greenfield_FinanceData.html>
node pipeline/verify_seed.mjs
```

Known dummy-data quirks: the source HTML's portfolio grid (PORT_DATA) disagrees
with its own detail objects on 14 values (occupancy/NOI for a few assets).
Detail objects win; the extractor prints the diff on every run.
