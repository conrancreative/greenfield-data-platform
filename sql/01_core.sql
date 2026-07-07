-- ============================================================================
-- Greenfield Portfolio Monitor — Core DDL
-- Target: Postgres 15+ / Supabase
-- Layers: raw (vendor landing) -> core (normalized) -> mart (reporting views)
-- Note (Supabase): expose the `mart` schema in Dashboard > Settings > API
--   ("Exposed schemas") so the frontend can read views via the JS client.
-- ============================================================================

create schema if not exists raw;
create schema if not exists core;
create schema if not exists mart;

-- ---------------------------------------------------------------------------
-- RAW: vendor payloads as-received (manual entry is just vendor='manual')
-- ---------------------------------------------------------------------------
create table if not exists raw.vendor_payload (
    payload_id   bigint generated always as identity primary key,
    vendor       text not null,                 -- 'greenfield_html', 'costar', 'manual', ...
    object_type  text not null,                 -- 'asset', 'rent_comp', 'valuation', ...
    external_id  text,                          -- vendor's key for the object
    payload      jsonb not null,
    ingested_at  timestamptz not null default now()
);
create index if not exists idx_vendor_payload_type on raw.vendor_payload (vendor, object_type);

-- ---------------------------------------------------------------------------
-- CORE: reference / dimensions
-- ---------------------------------------------------------------------------
create table if not exists core.fund (
    fund_id     bigint generated always as identity primary key,
    code        text not null unique,           -- 'FREIF', 'FSF'
    name        text,
    created_at  timestamptz not null default now()
);

create table if not exists core.party (
    party_id    bigint generated always as identity primary key,
    name        text not null,
    party_kind  text not null default 'company'
                check (party_kind in ('company','person')),
    created_at  timestamptz not null default now(),
    unique (name, party_kind)
);

create table if not exists core.metric_definition (
    metric_code text primary key,               -- 'occupancy_pct', 'noi', ...
    name        text not null,
    unit        text,                           -- 'pct','usd','units','ratio'
    description text
);

-- ---------------------------------------------------------------------------
-- CORE: deal hub
-- ---------------------------------------------------------------------------
create table if not exists core.property (
    property_id    bigint generated always as identity primary key,
    slug           text not null unique,        -- source key: 'rangeeast', ...
    name           text not null,
    address        text,
    city           text,
    state          text,
    region         text,
    property_type  text,                        -- 'Multifamily', 'Mixed-Use'
    sub_type       text,                        -- 'Garden Style', 'Mid-Rise', ...
    units          int,
    buildings      int,
    gross_sf       numeric,
    parking_spaces int,
    created_at     timestamptz not null default now(),
    updated_at     timestamptz not null default now()
);

create table if not exists core.deal (
    deal_id        bigint generated always as identity primary key,
    property_id    bigint not null references core.property(property_id),
    slug           text not null unique,        -- mirrors property slug (1:1 today)
    structure      text not null
                   check (structure in ('preferred_equity','mezzanine_debt')),
    stage          text
                   check (stage in ('early_con','mid_con','leasing','stabilized','exited')),
    strategy       text,                        -- 'Ground-Up Development'
    closing_date   date,
    maturity_date  date,
    commitment_amt numeric,                     -- our position, $
    cash_rate      numeric,                     -- %
    pik_rate       numeric,                     -- %
    allin_rate     numeric,                     -- %
    rate_type      text check (rate_type in ('fixed','float')),
    rate_index     text,                        -- 'SOFR' when float
    rate_spread    numeric,                     -- % over index when float
    uw_irr         numeric,
    uw_moic        numeric,
    sponsor_equity numeric,
    total_cost     numeric,
    created_at     timestamptz not null default now(),
    updated_at     timestamptz not null default now()
);
create index if not exists idx_deal_property on core.deal (property_id);

create table if not exists core.deal_fund_allocation (
    deal_id        bigint not null references core.deal(deal_id),
    fund_id        bigint not null references core.fund(fund_id),
    allocation_pct numeric not null default 100,
    primary key (deal_id, fund_id)
);

create table if not exists core.deal_party_role (
    deal_id     bigint not null references core.deal(deal_id),
    party_id    bigint not null references core.party(party_id),
    role        text not null
                check (role in ('sponsor','guarantor','general_contractor',
                                'construction_consultant','property_manager',
                                'appraiser','loan_admin','senior_lender',
                                'co_lender','deal_lead','portfolio_manager',
                                'broker')),
    amount      numeric,                        -- e.g. co-lender participation $
    pct         numeric,                        -- e.g. co-lender % interest
    primary key (deal_id, party_id, role)
);

create table if not exists core.capital_stack (
    stack_id        bigint generated always as identity primary key,
    deal_id         bigint not null references core.deal(deal_id),
    tranche         text not null
                    check (tranche in ('senior_loan','preferred_equity',
                                       'mezzanine_debt','sponsor_equity')),
    holder_party_id bigint references core.party(party_id),
    amount          numeric,
    rate_desc       text,                       -- 'S+3.75%', '15.00% (6/9 PIK)'
    unique (deal_id, tranche)
);

-- ---------------------------------------------------------------------------
-- CORE: facts (time-variant) — the flexible spine
-- ---------------------------------------------------------------------------
create table if not exists core.metric_observation (
    observation_id bigint generated always as identity primary key,
    deal_id        bigint not null references core.deal(deal_id),
    metric_code    text not null references core.metric_definition(metric_code),
    as_of_date     date not null,               -- month start for monthly series
    value_numeric  numeric,
    value_text     text,
    source         text not null default 'seed',
    loaded_at      timestamptz not null default now(),
    unique (deal_id, metric_code, as_of_date, source)
);
create index if not exists idx_metric_obs_deal_date on core.metric_observation (deal_id, as_of_date);
create index if not exists idx_metric_obs_code on core.metric_observation (metric_code);

create table if not exists core.valuation (
    valuation_id      bigint generated always as identity primary key,
    deal_id           bigint not null references core.deal(deal_id),
    as_of_date        date,
    value_amt         numeric not null,
    source_type       text not null
                      check (source_type in ('closing_appraisal','appraisal',
                                             'bov','internal')),
    provider_party_id bigint references core.party(party_id),
    basis             text,                     -- 'Stabilized','As-Is','New Debt'
    cap_rate          numeric,
    price_per_unit    numeric,
    required_flag     boolean default false,
    reason            text,
    created_at        timestamptz not null default now()
);
create index if not exists idx_valuation_deal on core.valuation (deal_id, as_of_date);

create table if not exists core.underwriting_assumption (
    deal_id      bigint not null references core.deal(deal_id),
    scenario     text not null
                 check (scenario in ('underwriting','current_market')),
    metric_code  text not null references core.metric_definition(metric_code),
    value_numeric numeric,
    as_of_date   date,
    primary key (deal_id, scenario, metric_code)
);

create table if not exists core.flag (
    flag_id     bigint generated always as identity primary key,
    deal_id     bigint not null references core.deal(deal_id),
    severity    text not null check (severity in ('ok','info','warn','crit')),
    title       text not null,
    body        text,
    status      text not null default 'open' check (status in ('open','resolved')),
    created_at  timestamptz not null default now(),
    resolved_at timestamptz
);
create index if not exists idx_flag_deal on core.flag (deal_id);

-- ---------------------------------------------------------------------------
-- CORE: market data (vendor objects)
-- ---------------------------------------------------------------------------
create table if not exists core.comp_property (
    comp_id       bigint generated always as identity primary key,
    name          text not null,
    city          text,
    state         text,
    units         int,
    vintage       int,
    asset_class   text,
    source_vendor text not null default 'seed',
    external_id   text,
    created_at    timestamptz not null default now(),
    unique (name, city, state)
);

create table if not exists core.rent_comp_observation (
    obs_id               bigint generated always as identity primary key,
    comp_id              bigint not null references core.comp_property(comp_id),
    subject_deal_id      bigint not null references core.deal(deal_id),
    snapshot             text not null check (snapshot in ('at_uw','current')),
    obs_date             date,
    rent                 numeric,
    occupancy_pct        numeric,
    status               text,                  -- 'stabilized','lease-up'
    distance_mi          numeric,
    delivered_during_loan boolean,
    unique (comp_id, subject_deal_id, snapshot)
);

create table if not exists core.sale_comp_observation (
    obs_id            bigint generated always as identity primary key,
    comp_id           bigint not null references core.comp_property(comp_id),
    subject_deal_id   bigint not null references core.deal(deal_id),
    sale_date         date,
    sale_price        numeric,
    price_per_unit    numeric,
    cap_rate          numeric,
    occupancy_at_sale numeric,
    comp_type         text check (comp_type in ('at_uw','during_loan')),
    unique (comp_id, subject_deal_id, sale_date)
);

-- ---------------------------------------------------------------------------
-- CORE: construction
-- ---------------------------------------------------------------------------
create table if not exists core.construction_component (
    component_id     bigint generated always as identity primary key,
    deal_id          bigint not null references core.deal(deal_id),
    name             text not null,
    kind             text not null default 'building'
                     check (kind in ('overall','building','garage','site')),
    units            int,
    phase            text,
    pct_complete     numeric,
    original_sc_date text,                     -- source dates are mixed-precision
    current_sc_date  text,                     --   ('Apr 16, 2027' vs 'Jun 2027')
    delay_days       int,
    status           text,
    unique (deal_id, name)
);

create table if not exists core.milestone (
    milestone_id bigint generated always as identity primary key,
    deal_id      bigint not null references core.deal(deal_id),
    name         text not null,
    target_date  date,
    status       text check (status in ('done','active','future')),
    unique (deal_id, name)
);

-- ---------------------------------------------------------------------------
-- CORE: compliance
-- ---------------------------------------------------------------------------
create table if not exists core.obligation (
    obligation_id     bigint generated always as identity primary key,
    deal_id           bigint not null references core.deal(deal_id),
    category          text not null
                      check (category in ('guarantor','dscr','reporting','tax',
                                          'insurance','budget','open_item')),
    name              text not null,
    requirement_text  text,
    threshold_numeric numeric,
    frequency         text,                     -- 'Monthly','Quarterly','Annual','One-time'
    next_due          text,                     -- mixed-precision source dates
    attrs             jsonb not null default '{}'::jsonb,
    created_at        timestamptz not null default now(),
    unique (deal_id, category, name)
);
create index if not exists idx_obligation_deal on core.obligation (deal_id, category);

create table if not exists core.obligation_check (
    check_id       bigint generated always as identity primary key,
    obligation_id  bigint not null references core.obligation(obligation_id),
    check_date     date,
    actual_text    text,
    actual_numeric numeric,
    status         text not null check (status in ('ok','warn','crit','na','info')),
    notes          text,
    created_at     timestamptz not null default now()
);
create index if not exists idx_obl_check on core.obligation_check (obligation_id, check_date);

-- ---------------------------------------------------------------------------
-- updated_at trigger (applies to manually-edited tables)
-- ---------------------------------------------------------------------------
create or replace function core.touch_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end; $$ language plpgsql;

drop trigger if exists trg_property_touch on core.property;
create trigger trg_property_touch before update on core.property
  for each row execute function core.touch_updated_at();

drop trigger if exists trg_deal_touch on core.deal;
create trigger trg_deal_touch before update on core.deal
  for each row execute function core.touch_updated_at();

-- ---------------------------------------------------------------------------
-- metric registry (seedable reference data lives with the schema)
-- ---------------------------------------------------------------------------
insert into core.metric_definition (metric_code, name, unit, description) values
  ('construction_pct',   'Construction % complete',      'pct',   'Cumulative construction completion'),
  ('occupancy_pct',      'Occupancy %',                  'pct',   'Occupied / available units'),
  ('occupied_units',     'Occupied units',               'units', null),
  ('available_units',    'Available (delivered) units',  'units', null),
  ('noi',                'Net operating income (monthly)','usd',  null),
  ('investment_balance', 'Investment balance',           'usd',   'Our position incl. accrued PIK'),
  ('accrued_interest',   'Accrued (PIK) balance',        'usd',   null),
  ('freif_balance',      'FREIF share of balance',       'usd',   null),
  ('total_revenue',      'Total revenue (monthly)',      'usd',   null),
  ('expenses',           'Operating expenses (monthly)', 'usd',   null),
  ('gpr',                'Gross potential rent',         'usd',   null),
  ('actual_rent',        'Actual rent collected',        'usd',   null),
  ('delinquency',        'Delinquent rent',              'usd',   null),
  ('draw_amount',        'Construction draw (month)',    'usd',   null),
  ('drawn_to_date',      'Senior loan drawn to date',    'usd',   null),
  ('hc_contingency',     'Hard-cost contingency remaining','usd', null),
  ('lien_amount',        'Outstanding lien exposure',    'usd',   null),
  ('buyout_pct',         'Subcontractor buyout %',       'pct',   null),
  ('dev_fee_total',      'Developer fee — total',        'usd',   null),
  ('dev_fee_earned',     'Developer fee — earned',       'usd',   null),
  ('dev_fee_paid',       'Developer fee — paid',         'usd',   null),
  ('gc_contract',        'GC contract value',            'usd',   null),
  -- underwriting assumption metrics (proforma)
  ('rent_per_unit',      'Monthly rent per unit',        'usd',   'Proforma assumption'),
  ('vacancy_pct',        'Economic vacancy %',           'pct',   'Proforma assumption'),
  ('controllable_opex_pct','Controllable opex % of EGI', 'pct',   'Proforma assumption'),
  ('insurance_per_unit', 'Insurance $/unit/yr',          'usd',   'Proforma assumption'),
  ('tax_per_unit',       'RE tax $/unit/yr',             'usd',   'Proforma assumption'),
  ('capex_per_unit',     'CapEx reserve $/unit/yr',      'usd',   'Proforma assumption'),
  ('exit_cap_rate',      'Exit cap rate %',              'pct',   'Proforma assumption'),
  ('senior_rate_pct',    'Senior loan all-in rate %',    'pct',   'Proforma assumption')
on conflict (metric_code) do nothing;
