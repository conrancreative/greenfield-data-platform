# Greenfield Portfolio Monitor — Data Model

Data model to support the Greenfield operational dashboard (26 assets, preferred equity / mezzanine debt positions in multifamily development deals).

## Design principles

1. **Deal-centric hub.** Everything hangs off `deal` (our investment position) and `property` (the physical asset). They're separate entities so one property can carry multiple positions and property data can come from a different vendor than deal data.
2. **Vendor-flexible ingestion.** Data lands as raw JSON objects per vendor, gets typed in staging, then upserted into normalized core tables. New vendors = new staging mapping, no schema change.
3. **Long (tall) metric spine.** Monthly performance data is stored as one row per deal/metric/month (`metric_observation`), not one column per metric. A new vendor metric is just a new `metric_code` — no ALTER TABLE. Reporting views pivot it wide for the dashboard.
4. **Parties are generic.** Sponsors, GCs, lenders, appraisers, brokers, and internal staff are all `party` rows attached to deals through roles — the same pattern any vendor's "contacts/companies" object maps into.
5. **Compliance is one framework.** Covenants, reporting requirements, taxes, and insurance are all "obligations" with recurring "checks" — one pattern, four categories.

## Layers (Supabase / Postgres schemas)

| Schema | Purpose |
|---|---|
| `raw` | Vendor payloads as-received: `vendor_payload(id, vendor, object_type, external_id, payload jsonb, ingested_at)` |
| `stg` | Typed, cleaned, deduped per-vendor views/tables |
| `core` | Normalized entities below (the contract the frontend & analysts rely on) |
| `mart` | SQL views that reshape core for reporting (wide monthly pivot, portfolio summary) |

## Core entities

### Reference / dimensions
| Table | Key fields | Notes |
|---|---|---|
| `fund` | fund_id, code, name | FREIF, FSF |
| `party` | party_id, name, party_kind (company/person) | All orgs & people |
| `metric_definition` | metric_code, name, unit, description | Registry: `occupancy_pct`, `noi`, `investment_balance`, `construction_pct`, `draw_amount`, `delinquency`, `gpr`, `dev_fee_earned`, … |

### Deal core
| Table | Key fields | Notes |
|---|---|---|
| `property` | property_id, name, address, city, state, region, property_type, sub_type, units, buildings, gross_sf, parking_spaces | Physical asset |
| `deal` | deal_id, property_id FK, structure (pref equity/mezz), stage (early_con/mid_con/leasing/stabilized), closing_date, maturity_date, commitment_amt, cash_rate, pik_rate, allin_rate, rate_type (fixed/float), rate_index, spread, uw_irr, uw_moic, sponsor_equity, total_cost | Our position |
| `deal_fund_allocation` | deal_id, fund_id, allocation_pct | Deals split FREIF/FSF |
| `deal_party_role` | deal_id, party_id, role, amount, pct | Roles: sponsor, guarantor, gc, construction_consultant, property_manager, appraiser, loan_admin, senior_lender, co_lender, deal_lead, portfolio_manager |
| `capital_stack` | stack_id, deal_id, tranche (senior/pref_equity/mezz/sponsor_equity), holder_party_id, amount, rate_desc | Full stack incl. senior loan |

### Facts (time-variant)
| Table | Key fields | Notes |
|---|---|---|
| `metric_observation` | deal_id, metric_code FK, as_of_date, value_numeric, value_text, source, loaded_at | **The spine.** All monthly series (con %, occ %, NOI, balance, draws, delinquency, revenue, expenses…) |
| `valuation` | valuation_id, deal_id, as_of_date, value_amt, source_type (closing_appraisal/appraisal/bov/internal), provider_party_id, basis (stabilized/as-is/new-debt), cap_rate, price_per_unit, required_flag, reason | Appraisals + broker BOVs |
| `underwriting_assumption` | deal_id, scenario (underwriting/current_market), metric_code, value, as_of_date | Proforma: rent, vacancy, opex %, ins/tax/capex per unit, exit cap |
| `flag` | flag_id, deal_id, severity (ok/info/warn/crit), title, body, status, created_at, resolved_at | Alerts feed |

### Market data (vendor objects, e.g. CoStar-style)
| Table | Key fields | Notes |
|---|---|---|
| `comp_property` | comp_id, name, city, state, units, vintage, asset_class, source_vendor, external_id | Comparable properties |
| `rent_comp_observation` | comp_id, subject_deal_id, snapshot (at_uw/current), obs_date, rent, occupancy_pct, status (stabilized/lease-up), distance_mi, delivered_during_loan | UW vs current rent comps |
| `sale_comp_observation` | comp_id, subject_deal_id, sale_date, sale_price, price_per_unit, cap_rate, occupancy_at_sale, comp_type (at_uw/during_loan) | Sales comps |

### Construction
| Table | Key fields | Notes |
|---|---|---|
| `construction_component` | component_id, deal_id, name, kind (building/garage/site), units, phase, pct_complete, original_sc_date, current_sc_date, delay_days, status | Per-building schedule |
| `milestone` | milestone_id, deal_id, name, target_date, status (done/active/future) | Schedule milestones |

### Compliance
| Table | Key fields | Notes |
|---|---|---|
| `obligation` | obligation_id, deal_id, category (guarantor/dscr/reporting/tax/insurance/budget), name, requirement_text, threshold_numeric, frequency, next_due_date, attrs jsonb | Requirement definitions (attrs holds category-specific fields: carrier, coverage, parcel…) |
| `obligation_check` | check_id, obligation_id, check_date, actual_text, actual_numeric, status (ok/warn/crit/na), notes | Test results over time |

## Source-object → table mapping

| Dashboard object | Lands in |
|---|---|
| `ASSETS` (identity, parties, terms) | `property`, `deal`, `deal_party_role`, `capital_stack` |
| `PORT_DATA` (portfolio grid) | `mart.v_portfolio_summary` (derived — no table) |
| `MONTHS` + `con_pct/occ_pct/noi/balance/avail_units/occ_units` + `may{}` | `metric_observation` |
| `VALUATION_DATA` + `bov{}` | `valuation` |
| `PROFORMA_DATA` | `underwriting_assumption` |
| `COMPS_DATA` / `ADDITIONAL_COMPS` | `comp_property`, `rent_comp_observation`, `sale_comp_observation` |
| `schedule{}` | `construction_component`, `milestone` |
| `covenant{}` (guarantor, dscr, reporting, taxes, insurance, budget) | `obligation`, `obligation_check` |
| `flags[]` | `flag` |

## Reporting views (mart)

- `v_deal_monthly` — pivots `metric_observation` wide: one row per deal per month with occ %, con %, NOI, balance, draws, delinquency (feeds charts).
- `v_portfolio_summary` — latest month per deal joined to deal/property/valuation (reproduces PORT_DATA grid).
- `v_compliance_status` — latest `obligation_check` per obligation, rollup status per deal.
- `v_comps_analysis` — UW vs current comp rent/occ deltas per subject deal.
- `v_capital_stack` — commitment/balance/accrued by tranche and fund.

## ERD

```mermaid
erDiagram
    FUND ||--o{ DEAL_FUND_ALLOCATION : "allocates"
    DEAL ||--o{ DEAL_FUND_ALLOCATION : "split across"
    PROPERTY ||--o{ DEAL : "secures"
    DEAL ||--o{ DEAL_PARTY_ROLE : "has"
    PARTY ||--o{ DEAL_PARTY_ROLE : "plays role"
    DEAL ||--o{ CAPITAL_STACK : "stacked by"
    PARTY ||--o{ CAPITAL_STACK : "held by"
    DEAL ||--o{ METRIC_OBSERVATION : "measured by"
    METRIC_DEFINITION ||--o{ METRIC_OBSERVATION : "defines"
    METRIC_DEFINITION ||--o{ UNDERWRITING_ASSUMPTION : "defines"
    DEAL ||--o{ VALUATION : "valued by"
    PARTY ||--o{ VALUATION : "provided by"
    DEAL ||--o{ UNDERWRITING_ASSUMPTION : "assumed"
    DEAL ||--o{ FLAG : "raises"
    DEAL ||--o{ RENT_COMP_OBSERVATION : "benchmarked by"
    DEAL ||--o{ SALE_COMP_OBSERVATION : "benchmarked by"
    COMP_PROPERTY ||--o{ RENT_COMP_OBSERVATION : "observed"
    COMP_PROPERTY ||--o{ SALE_COMP_OBSERVATION : "observed"
    DEAL ||--o{ CONSTRUCTION_COMPONENT : "builds"
    DEAL ||--o{ MILESTONE : "tracks"
    DEAL ||--o{ OBLIGATION : "bound by"
    OBLIGATION ||--o{ OBLIGATION_CHECK : "tested by"
```

## Why this scales to real vendors

- **New data feed** (e.g., a rent-roll provider): add a `raw.vendor_payload` mapping + new `metric_code` rows. Zero schema change.
- **New comp vendor**: `comp_property.source_vendor` + `external_id` keep vendor identity; dedupe in staging.
- **New obligation type** (e.g., environmental reporting): new `category` value + `attrs` JSONB.
- **Point-in-time correctness**: every fact row carries `as_of_date` + `loaded_at`, so you can reconstruct "what we knew when."

## Next steps

1. DDL migration files (`sql/01_core.sql`, `sql/02_marts.sql`)
2. Seed script to parse this HTML's JS objects into the tables (instant realistic test data)
3. Daily ingest script simulating a new month of `metric_observation` rows
