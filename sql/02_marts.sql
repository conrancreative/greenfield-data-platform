-- ============================================================================
-- Greenfield Portfolio Monitor — Reporting views (mart)
-- Reshape core for the dashboard. All logic lives here, not in the frontend.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- v_deal_monthly: pivot the long metric spine into one wide row per deal/month
-- ---------------------------------------------------------------------------
create or replace view mart.v_deal_monthly as
select
    d.deal_id,
    d.slug,
    p.name                                                        as property_name,
    mo.as_of_date,
    max(mo.value_numeric) filter (where mo.metric_code = 'construction_pct')   as construction_pct,
    max(mo.value_numeric) filter (where mo.metric_code = 'occupancy_pct')      as occupancy_pct,
    max(mo.value_numeric) filter (where mo.metric_code = 'occupied_units')     as occupied_units,
    max(mo.value_numeric) filter (where mo.metric_code = 'available_units')    as available_units,
    max(mo.value_numeric) filter (where mo.metric_code = 'noi')                as noi,
    max(mo.value_numeric) filter (where mo.metric_code = 'investment_balance') as investment_balance,
    max(mo.value_numeric) filter (where mo.metric_code = 'accrued_interest')   as accrued_interest,
    max(mo.value_numeric) filter (where mo.metric_code = 'total_revenue')      as total_revenue,
    max(mo.value_numeric) filter (where mo.metric_code = 'expenses')           as expenses,
    max(mo.value_numeric) filter (where mo.metric_code = 'gpr')                as gpr,
    max(mo.value_numeric) filter (where mo.metric_code = 'actual_rent')        as actual_rent,
    max(mo.value_numeric) filter (where mo.metric_code = 'delinquency')        as delinquency,
    max(mo.value_numeric) filter (where mo.metric_code = 'draw_amount')        as draw_amount,
    max(mo.value_numeric) filter (where mo.metric_code = 'drawn_to_date')      as drawn_to_date,
    max(mo.value_numeric) filter (where mo.metric_code = 'hc_contingency')     as hc_contingency,
    max(mo.value_numeric) filter (where mo.metric_code = 'buyout_pct')         as buyout_pct
from core.metric_observation mo
join core.deal d      on d.deal_id = mo.deal_id
join core.property p  on p.property_id = d.property_id
group by d.deal_id, d.slug, p.name, mo.as_of_date;

-- ---------------------------------------------------------------------------
-- v_latest_valuation: most recent valuation per deal (appraisal or BOV avg)
-- ---------------------------------------------------------------------------
create or replace view mart.v_latest_valuation as
select distinct on (v.deal_id)
    v.deal_id, v.as_of_date, v.value_amt, v.source_type, v.basis, v.cap_rate
from core.valuation v
where v.source_type in ('closing_appraisal','appraisal','internal')
order by v.deal_id, v.as_of_date desc nulls last;

-- ---------------------------------------------------------------------------
-- v_portfolio_summary: reproduces the PORT_DATA grid
-- ---------------------------------------------------------------------------
create or replace view mart.v_portfolio_summary as
with latest_month as (
    select deal_id, max(as_of_date) as as_of_date
    from core.metric_observation
    group by deal_id
),
funds as (
    select dfa.deal_id, string_agg(f.code, '/' order by f.code desc) as fund_codes
    from core.deal_fund_allocation dfa
    join core.fund f on f.fund_id = dfa.fund_id
    group by dfa.deal_id
)
select
    d.deal_id,
    d.slug,
    p.name              as property_name,
    p.city, p.state, p.region,
    p.property_type, p.sub_type,
    p.units,
    fu.fund_codes,
    d.structure,
    d.stage,
    d.rate_type,
    d.allin_rate,
    d.commitment_amt,
    d.closing_date,
    d.maturity_date,
    (extract(year from age(d.maturity_date, current_date)) * 12
     + extract(month from age(d.maturity_date, current_date)))::int as months_to_maturity,
    dm.construction_pct,
    dm.occupancy_pct,
    dm.available_units,
    dm.noi              as noi_latest,
    dm.investment_balance,
    dm.accrued_interest,
    lv.value_amt        as appraised_value,
    lv.as_of_date       as appraised_date,
    (select count(*) from core.flag fl
      where fl.deal_id = d.deal_id and fl.severity in ('warn','crit')
        and fl.status = 'open')                as open_warnings
from core.deal d
join core.property p   on p.property_id = d.property_id
left join funds fu     on fu.deal_id = d.deal_id
left join latest_month lm on lm.deal_id = d.deal_id
left join mart.v_deal_monthly dm on dm.deal_id = d.deal_id and dm.as_of_date = lm.as_of_date
left join mart.v_latest_valuation lv on lv.deal_id = d.deal_id;

-- ---------------------------------------------------------------------------
-- v_compliance_status: latest check per obligation + per-deal rollup fields
-- ---------------------------------------------------------------------------
create or replace view mart.v_compliance_status as
select
    o.deal_id,
    d.slug,
    o.obligation_id,
    o.category,
    o.name,
    o.requirement_text,
    o.frequency,
    o.next_due,
    o.attrs,
    c.check_date   as last_check_date,
    c.actual_text  as last_actual,
    c.status       as last_status,
    c.notes        as last_notes
from core.obligation o
join core.deal d on d.deal_id = o.deal_id
left join lateral (
    select * from core.obligation_check oc
    where oc.obligation_id = o.obligation_id
    order by oc.check_date desc nulls last, oc.check_id desc
    limit 1
) c on true;

create or replace view mart.v_compliance_rollup as
select
    deal_id, slug,
    count(*)                                            as obligations,
    count(*) filter (where last_status = 'ok')          as ok_count,
    count(*) filter (where last_status = 'warn')        as warn_count,
    count(*) filter (where last_status = 'crit')        as crit_count,
    case when count(*) filter (where last_status = 'crit') > 0 then 'crit'
         when count(*) filter (where last_status = 'warn') > 0 then 'warn'
         else 'ok' end                                  as overall_status
from mart.v_compliance_status
group by deal_id, slug;

-- ---------------------------------------------------------------------------
-- v_comps_analysis: subject deal vs its rent comps, UW snapshot vs current
-- ---------------------------------------------------------------------------
create or replace view mart.v_comps_analysis as
select
    rc.subject_deal_id            as deal_id,
    d.slug,
    count(distinct rc.comp_id)    as rent_comp_count,
    avg(rc.rent)  filter (where rc.snapshot = 'at_uw'   and rc.rent > 0) as avg_rent_at_uw,
    avg(rc.rent)  filter (where rc.snapshot = 'current' and rc.rent > 0) as avg_rent_current,
    avg(rc.occupancy_pct) filter (where rc.snapshot = 'at_uw'   and rc.occupancy_pct > 0) as avg_occ_at_uw,
    avg(rc.occupancy_pct) filter (where rc.snapshot = 'current' and rc.occupancy_pct > 0) as avg_occ_current,
    count(distinct rc.comp_id) filter (where rc.delivered_during_loan)   as new_supply_comps
from core.rent_comp_observation rc
join core.deal d on d.deal_id = rc.subject_deal_id
group by rc.subject_deal_id, d.slug;

create or replace view mart.v_sales_comps as
select
    sc.subject_deal_id as deal_id,
    d.slug,
    cp.name, cp.city, cp.state, cp.units, cp.vintage, cp.asset_class,
    sc.sale_date, sc.sale_price, sc.price_per_unit, sc.cap_rate,
    sc.occupancy_at_sale, sc.comp_type
from core.sale_comp_observation sc
join core.comp_property cp on cp.comp_id = sc.comp_id
join core.deal d on d.deal_id = sc.subject_deal_id;

-- ---------------------------------------------------------------------------
-- v_capital_stack: full stack per deal + fund-level commitment rollup
-- ---------------------------------------------------------------------------
create or replace view mart.v_capital_stack as
select
    cs.deal_id,
    d.slug,
    cs.tranche,
    pt.name  as holder,
    cs.amount,
    cs.rate_desc,
    round(100.0 * cs.amount / nullif(sum(cs.amount) over (partition by cs.deal_id), 0), 1)
        as pct_of_stack
from core.capital_stack cs
join core.deal d on d.deal_id = cs.deal_id
left join core.party pt on pt.party_id = cs.holder_party_id;

create or replace view mart.v_fund_rollup as
select
    f.code as fund,
    count(distinct dfa.deal_id)                                   as deals,
    sum(d.commitment_amt * dfa.allocation_pct / 100.0)            as committed,
    sum(coalesce(ps.investment_balance,0) * dfa.allocation_pct / 100.0) as balance
from core.fund f
join core.deal_fund_allocation dfa on dfa.fund_id = f.fund_id
join core.deal d on d.deal_id = dfa.deal_id
left join mart.v_portfolio_summary ps on ps.deal_id = d.deal_id
group by f.code;

-- ---------------------------------------------------------------------------
-- v_underwriting_vs_market: proforma assumptions side by side
-- ---------------------------------------------------------------------------
create or replace view mart.v_underwriting_vs_market as
select
    ua.deal_id,
    d.slug,
    ua.metric_code,
    md.name  as metric_name,
    md.unit,
    max(ua.value_numeric) filter (where ua.scenario = 'underwriting')   as underwriting,
    max(ua.value_numeric) filter (where ua.scenario = 'current_market') as current_market
from core.underwriting_assumption ua
join core.deal d on d.deal_id = ua.deal_id
join core.metric_definition md on md.metric_code = ua.metric_code
group by ua.deal_id, d.slug, ua.metric_code, md.name, md.unit;
