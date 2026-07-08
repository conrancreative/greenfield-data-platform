#!/usr/bin/env node
/**
 * extract_seed.mjs — Parse the Greenfield dashboard HTML's embedded JS data
 * constants and emit:
 *   data/seed.json    (all rows, grouped by table)
 *   sql/03_seed.sql   (INSERT statements for Postgres/Supabase)
 * plus a validation report comparing derived values against PORT_DATA.
 *
 * Usage: node pipeline/extract_seed.mjs <path-to-Greenfield_FinanceData.html>
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const htmlPath = process.argv[2];
if (!htmlPath) { console.error('Usage: node extract_seed.mjs <html file>'); process.exit(1); }
const html = readFileSync(htmlPath, 'utf8');

// ── 1. Extract JS constants (first occurrence; file duplicates them) ────────
function extractConst(name) {
  const start = html.indexOf(`const ${name} =`);
  if (start === -1) throw new Error(`const ${name} not found`);
  const term = /\n(\}|\]);/g;
  term.lastIndex = start;
  const m = term.exec(html);
  if (!m) throw new Error(`terminator for ${name} not found`);
  const src = html.slice(start, m.index + m[0].length);
  return new Function(`${src} return ${name};`)();
}
const MONTHS = extractConst('MONTHS');
const COMPS_DATA = extractConst('COMPS_DATA');
const ADDITIONAL_COMPS = extractConst('ADDITIONAL_COMPS');
const VALUATION_DATA = extractConst('VALUATION_DATA');
const PROFORMA_DATA = extractConst('PROFORMA_DATA');
const ASSETS = extractConst('ASSETS');
const PORT_DATA = extractConst('PORT_DATA');
const ALL_COMPS = { ...COMPS_DATA, ...ADDITIONAL_COMPS };

// ── 2. Parse helpers ─────────────────────────────────────────────────────────
const money = s => {
  if (s == null || s === '—' || s === '') return null;
  if (typeof s === 'number') return s;
  const n = Number(String(s).replace(/[$,]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const pct = s => {
  if (s == null) return null;
  if (typeof s === 'number') return s;
  const n = Number(String(s).replace(/[%x]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const MO = {Jan:1,Feb:2,Mar:3,Apr:4,May:5,Jun:6,Jul:7,Aug:8,Sep:9,Oct:10,Nov:11,Dec:12};
const pad = n => String(n).padStart(2, '0');
/** 'Jun-25' | 'Jun 2025' | 'May 15, 2026' -> ISO date (month-precision -> day 1) */
const toDate = s => {
  if (!s) return null;
  let m = String(s).match(/^([A-Z][a-z]{2})-(\d{2})$/);
  if (m) return `20${m[2]}-${pad(MO[m[1]])}-01`;
  m = String(s).match(/^([A-Z][a-z]{2})\w* (\d{1,2}), (\d{4})$/);
  if (m) return `${m[3]}-${pad(MO[m[1].slice(0,3)])}-${pad(m[2])}`;
  m = String(s).match(/^([A-Z][a-z]{2})\w* (\d{4})$/);
  if (m) return `${m[2]}-${pad(MO[m[1].slice(0,3)])}-01`;
  return null;
};
const monthDates = MONTHS.map(toDate);
const LATEST = monthDates[monthDates.length - 1]; // 2026-05-01

// ── 3. Build rows ────────────────────────────────────────────────────────────
const rows = {
  fund: [], property: [], deal: [], deal_fund_allocation: [], party: [],
  deal_party_role: [], capital_stack: [], metric_observation: [], valuation: [],
  underwriting_assumption: [], flag: [], comp_property: [],
  rent_comp_observation: [], sale_comp_observation: [],
  construction_component: [], milestone: [], obligation: [], obligation_check: [],
};

// funds
const fundIds = { FREIF: 1, FSF: 2 };
rows.fund.push({ fund_id: 1, code: 'FREIF', name: 'Forum Real Estate Income Fund' });
rows.fund.push({ fund_id: 2, code: 'FSF', name: 'Forum Select Fund' });

// parties (dedupe by name|kind)
const partyIds = new Map();
function party(name, kind = 'company') {
  if (!name) return null;
  const key = `${name}|${kind}`;
  if (!partyIds.has(key)) {
    partyIds.set(key, partyIds.size + 1);
    rows.party.push({ party_id: partyIds.get(key), name, party_kind: kind });
  }
  return partyIds.get(key);
}

const dealIds = new Map();   // slug -> id
const portBySlug = new Map(PORT_DATA.map(p => [p.key, p]));
const problems = [];

let dealSeq = 0, valSeq = 0, oblSeq = 0;
for (const [slug, a] of Object.entries(ASSETS)) {
  const port = portBySlug.get(slug) || {};
  const pf = PROFORMA_DATA[slug] || {};
  const dealId = ++dealSeq;
  dealIds.set(slug, dealId);

  // property (property_id == deal_id; 1:1 in seed)
  const [ptypeA, subA] = String(a.asset_class || '').split(/\s+—\s+/);
  rows.property.push({
    property_id: dealId, slug, name: a.name, address: a.addr,
    city: port.city ?? null, state: port.state ?? null, region: a.region,
    property_type: port.type ?? ptypeA ?? null, sub_type: port.sub ?? subA ?? null,
    units: a.units, buildings: a.buildings, gross_sf: money(a.gross_sf),
    parking_spaces: a.parking,
  });

  // deal
  const structure = /mezz/i.test(a.structure) ? 'mezzanine_debt' : 'preferred_equity';
  const rateType = (port.rateType || 'Fixed').toLowerCase();
  let rateIndex = null, rateSpread = null;
  if (rateType === 'float') {
    const m = String(port.rateStr || '').match(/S\+([\d.]+)%/);
    rateIndex = 'SOFR'; rateSpread = m ? Number(m[1]) : null;
  }
  rows.deal.push({
    deal_id: dealId, property_id: dealId, slug, structure,
    stage: port.stage ?? null, strategy: a.strategy ?? null,
    closing_date: toDate(a.closing), maturity_date: toDate(a.maturity),
    commitment_amt: money(a.pref_commit), cash_rate: pct(a.cash_rate),
    pik_rate: pct(a.pik), allin_rate: pct(a.allin),
    rate_type: rateType, rate_index: rateIndex, rate_spread: rateSpread,
    uw_irr: pct(a.irr), uw_moic: pct(a.moic),
    sponsor_equity: money(a.sponsor_eq), total_cost: money(a.total_cost),
  });

  // fund allocation ('FREIF/FSF' -> 50/50 assumption)
  const codes = String(a.fund || '').split('/').filter(Boolean);
  for (const c of codes) {
    rows.deal_fund_allocation.push({
      deal_id: dealId, fund_id: fundIds[c],
      allocation_pct: Math.round(1000 / codes.length) / 10,
    });
  }

  // parties & roles
  const roleMap = [
    [a.sponsor, 'sponsor', 'company'], [a.gc, 'general_contractor', 'company'],
    [a.cc, 'construction_consultant', 'company'],
    [a.prop_mgr, 'property_manager', 'company'], [a.appraiser, 'appraiser', 'company'],
    [a.loan_admin, 'loan_admin', 'company'], [a.senior_lender, 'senior_lender', 'company'],
    [a.deal_lead, 'deal_lead', 'person'], [a.pm, 'portfolio_manager', 'person'],
    [a.covenant?.guarantor?.guarantor_name, 'guarantor', 'company'],
  ];
  const seenRoles = new Set();
  for (const [name, role, kind] of roleMap) {
    const pid = party(name, kind);
    if (pid && !seenRoles.has(`${pid}|${role}`)) {
      seenRoles.add(`${pid}|${role}`);
      rows.deal_party_role.push({ deal_id: dealId, party_id: pid, role, amount: null, pct: null });
    }
  }
  if (a.co_lender) {
    rows.deal_party_role.push({
      deal_id: dealId, party_id: party(a.co_lender.name), role: 'co_lender',
      amount: a.co_lender.amount ?? null, pct: a.co_lender.pct_interest ?? null,
    });
  }

  // capital stack
  rows.capital_stack.push(
    { deal_id: dealId, tranche: 'senior_loan', holder_party_id: party(a.senior_lender),
      amount: money(a.senior_loan), rate_desc: a.senior_rate ?? null },
    { deal_id: dealId, tranche: structure, holder_party_id: null,
      amount: money(a.pref_commit), rate_desc: port.rateStr ?? null },
    { deal_id: dealId, tranche: 'sponsor_equity', holder_party_id: party(a.sponsor),
      amount: money(a.sponsor_eq), rate_desc: null },
  );

  // monthly metric series
  const series = {
    construction_pct: a.con_pct, occupancy_pct: a.occ_pct, noi: a.noi,
    investment_balance: a.balance, available_units: a.avail_units,
    occupied_units: a.occ_units,
  };
  for (const [code, arr] of Object.entries(series)) {
    if (!Array.isArray(arr)) continue;
    arr.forEach((v, i) => rows.metric_observation.push({
      deal_id: dealId, metric_code: code, as_of_date: monthDates[i],
      value_numeric: v, source: 'seed',
    }));
  }
  // latest-month detail snapshot (`may`)
  const mayMap = {
    total_revenue: money(a.may?.total_rev), expenses: money(a.may?.expenses),
    accrued_interest: money(a.may?.accrued), freif_balance: money(a.may?.freif_bal),
    gpr: money(a.may?.gpr), actual_rent: money(a.may?.actual_rent),
    delinquency: money(a.may?.delinq), draw_amount: money(a.may?.draw),
    drawn_to_date: money(a.may?.drawn_td), hc_contingency: money(a.may?.hc_cont),
    lien_amount: money(a.may?.lien), buyout_pct: a.may?.buyout_pct ?? null,
    dev_fee_total: a.may?.dev_fee_total ?? null, dev_fee_earned: a.may?.dev_fee_earned ?? null,
    dev_fee_paid: a.may?.dev_fee_paid ?? null, gc_contract: a.may?.gc_contract ?? null,
  };
  for (const [code, v] of Object.entries(mayMap)) {
    if (v == null) continue;
    rows.metric_observation.push({
      deal_id: dealId, metric_code: code, as_of_date: LATEST,
      value_numeric: v, source: 'seed',
    });
  }

  // valuations: closing appraisal + current (if distinct) + broker BOVs
  const vd = VALUATION_DATA[slug];
  if (vd) {
    rows.valuation.push({
      valuation_id: ++valSeq, deal_id: dealId, as_of_date: toDate(vd.closing_date),
      value_amt: vd.closing_val, source_type: 'closing_appraisal',
      provider_party_id: party(a.appraiser), basis: null, cap_rate: null,
      price_per_unit: null, required_flag: false, reason: null,
    });
    if (vd.cur_val !== vd.closing_val || vd.cur_val_date !== vd.closing_date) {
      rows.valuation.push({
        valuation_id: ++valSeq, deal_id: dealId, as_of_date: toDate(vd.cur_val_date),
        value_amt: vd.cur_val,
        source_type: /bov/i.test(vd.cur_val_source || '') ? 'internal' : 'appraisal',
        provider_party_id: null, basis: vd.cur_val_source, cap_rate: null,
        price_per_unit: null, required_flag: !!vd.cur_val_required, reason: vd.reason,
      });
    }
  }
  for (const [broker, b] of Object.entries(a.bov || {})) {
    rows.valuation.push({
      valuation_id: ++valSeq, deal_id: dealId, as_of_date: LATEST,
      value_amt: money(b.mid), source_type: 'bov', provider_party_id: party(broker),
      basis: b.basis ?? null, cap_rate: pct(b.cap), price_per_unit: money(b.ppu),
      required_flag: false, reason: null,
    });
  }

  // underwriting assumptions (uw vs current_market)
  const pfMap = [
    ['rent', 'rent_per_unit'], ['vac', 'vacancy_pct'], ['ctrl', 'controllable_opex_pct'],
    ['ins', 'insurance_per_unit'], ['tax', 'tax_per_unit'], ['capex', 'capex_per_unit'],
    ['exit_cap', 'exit_cap_rate'],
  ];
  for (const [k, code] of pfMap) {
    if (pf[`${k}_uw`] != null) rows.underwriting_assumption.push(
      { deal_id: dealId, scenario: 'underwriting', metric_code: code, value_numeric: pf[`${k}_uw`], as_of_date: toDate(a.closing) });
    if (pf[`${k}_cur`] != null) rows.underwriting_assumption.push(
      { deal_id: dealId, scenario: 'current_market', metric_code: code, value_numeric: pf[`${k}_cur`], as_of_date: LATEST });
  }
  if (pf.senior_rate != null) rows.underwriting_assumption.push(
    { deal_id: dealId, scenario: 'underwriting', metric_code: 'senior_rate_pct', value_numeric: pf.senior_rate, as_of_date: toDate(a.closing) });

  // flags
  for (const f of a.flags || []) rows.flag.push({
    deal_id: dealId, severity: f.type, title: f.title, body: f.body ?? null, status: 'open',
  });

  // construction schedule
  const sch = a.schedule || {};
  if (sch.overall) rows.construction_component.push({
    deal_id: dealId, name: 'Overall', kind: 'overall', units: null, phase: null,
    pct_complete: null, original_sc_date: sch.overall.original_sc ?? null,
    current_sc_date: sch.overall.current_sc ?? null,
    delay_days: sch.overall.delay_days ?? null, status: sch.overall.status ?? null,
  });
  for (const b of sch.buildings || []) {
    const um = String(b.name).match(/\((\d+)\s+units\)/);
    rows.construction_component.push({
      deal_id: dealId, name: b.name,
      kind: /garage/i.test(b.name) ? 'garage' : 'building',
      units: um ? Number(um[1]) : null, phase: b.phase ?? null,
      pct_complete: b.pct ?? null, original_sc_date: b.original_sc ?? null,
      current_sc_date: b.current_sc ?? null, delay_days: b.delay_days ?? null,
      status: b.status ?? null,
    });
  }
  for (const m of sch.milestones || []) rows.milestone.push({
    deal_id: dealId, name: m.name, target_date: toDate(m.date), status: m.status ?? null,
  });

  // compliance -> obligation + obligation_check
  const cv = a.covenant || {};
  const addObl = (category, name, obl, check) => {
    const id = ++oblSeq;
    rows.obligation.push({ obligation_id: id, deal_id: dealId, category, name, ...obl });
    if (check) rows.obligation_check.push({ obligation_id: id, ...check });
  };
  if (cv.guarantor) {
    const g = cv.guarantor;
    const attrs = { guarantor_name: g.guarantor_name, notes: g.notes };
    addObl('guarantor', 'Guarantor Net Worth',
      { requirement_text: g.net_worth_req, threshold_numeric: money(g.net_worth_req),
        frequency: 'Annual', next_due: null, attrs },
      { check_date: toDate(g.last_verified), actual_text: g.net_worth_actual,
        actual_numeric: money(g.net_worth_actual), status: g.net_worth_status ?? 'na', notes: null });
    addObl('guarantor', 'Guarantor Liquidity',
      { requirement_text: g.liquidity_req, threshold_numeric: money(g.liquidity_req),
        frequency: 'Annual', next_due: null, attrs },
      { check_date: toDate(g.last_verified), actual_text: g.liquidity_actual,
        actual_numeric: money(g.liquidity_actual), status: g.liquidity_status ?? 'na', notes: null });
  }
  if (cv.dscr) {
    const t = cv.dscr;
    addObl('dscr', 'Minimum DSCR',
      { requirement_text: t.required ?? null, threshold_numeric: pct(t.required),
        frequency: t.test_date ?? null, next_due: t.next_test ?? null,
        attrs: { applicable: !!t.applicable } },
      { check_date: toDate(t.last_tested) ?? LATEST, actual_text: t.actual ?? null,
        actual_numeric: pct(t.actual), status: t.applicable ? (t.status ?? 'ok') : 'na',
        notes: t.note ?? null });
  }
  for (const r of cv.reporting || []) addObl('reporting', r.item,
    { requirement_text: r.due ?? null, threshold_numeric: null, frequency: r.frequency ?? null,
      next_due: null, attrs: {} },
    { check_date: toDate(r.last), actual_text: r.last ?? null, actual_numeric: null,
      status: r.status ?? 'na', notes: null });
  for (const t of cv.taxes || []) addObl('tax', t.item,
    { requirement_text: null, threshold_numeric: money(t.amount), frequency: 'Annual',
      next_due: t.due ?? null, attrs: { amount: t.amount } },
    { check_date: toDate(t.last_paid), actual_text: t.last_paid ?? null, actual_numeric: null,
      status: t.status ?? 'na', notes: null });
  for (const i of cv.insurance || []) addObl('insurance', i.type,
    { requirement_text: i.coverage ?? null, threshold_numeric: money(i.coverage),
      frequency: 'Annual', next_due: i.expiry ?? null,
      attrs: { carrier: i.carrier, coverage: i.coverage, expiry: i.expiry } },
    { check_date: LATEST, actual_text: i.coverage ?? null, actual_numeric: null,
      status: i.status ?? 'na', notes: null });
  for (const b of cv.budget || []) addObl('budget', b.stip,
    { requirement_text: b.required ?? null, threshold_numeric: null, frequency: 'Monthly',
      next_due: null, attrs: {} },
    { check_date: LATEST, actual_text: b.actual ?? null, actual_numeric: null,
      status: b.status ?? 'na', notes: null });
  for (const o of cv.open_items || []) addObl('open_item', o.item,
    { requirement_text: o.action ?? null, threshold_numeric: null, frequency: null,
      next_due: o.due ?? null, attrs: { priority: o.priority } },
    { check_date: LATEST, actual_text: null, actual_numeric: null,
      status: o.priority === 'high' ? 'crit' : 'warn', notes: o.action ?? null });
}

// comps
const compIds = new Map();
function comp(c, vendor = 'seed') {
  const key = `${c.name}|${c.city}|${c.state}`;
  if (!compIds.has(key)) {
    compIds.set(key, compIds.size + 1);
    rows.comp_property.push({
      comp_id: compIds.get(key), name: c.name, city: c.city, state: c.state,
      units: c.units ?? null, vintage: c.vintage ?? null,
      asset_class: c.asset_class ?? null, source_vendor: vendor, external_id: null,
    });
  }
  return compIds.get(key);
}
for (const [slug, cd] of Object.entries(ALL_COMPS)) {
  const dealId = dealIds.get(slug);
  if (!dealId) { problems.push(`comps for unknown asset '${slug}'`); continue; }
  for (const rc of cd.rent_comps || []) {
    const cid = comp(rc);
    if (rc.uw_rent > 0) rows.rent_comp_observation.push({
      comp_id: cid, subject_deal_id: dealId, snapshot: 'at_uw', obs_date: toDate(rc.uw_date),
      rent: rc.uw_rent, occupancy_pct: rc.uw_occ, status: rc.status ?? null,
      distance_mi: rc.distance_mi ?? null, delivered_during_loan: !!rc.delivered_during_loan,
    });
    rows.rent_comp_observation.push({
      comp_id: cid, subject_deal_id: dealId, snapshot: 'current', obs_date: toDate(rc.cur_date),
      rent: rc.cur_rent, occupancy_pct: rc.cur_occ, status: rc.status ?? null,
      distance_mi: rc.distance_mi ?? null, delivered_during_loan: !!rc.delivered_during_loan,
    });
  }
  for (const sc of cd.sales_comps || []) rows.sale_comp_observation.push({
    comp_id: comp(sc), subject_deal_id: dealId, sale_date: toDate(sc.sale_date),
    sale_price: sc.sale_price, price_per_unit: sc.price_per_unit, cap_rate: sc.cap_rate,
    occupancy_at_sale: sc.occupancy_at_sale,
    comp_type: sc.comp_type === 'during-loan' ? 'during_loan' : 'at_uw',
  });
}

// ── 4. Validation vs PORT_DATA ───────────────────────────────────────────────
const report = [];
const near = (a, b, tolPct = 1) =>
  a != null && b != null && Math.abs(a - b) <= Math.abs(b) * (tolPct / 100) + 1e-9;
for (const p of PORT_DATA) {
  const a = ASSETS[p.key];
  const dealId = dealIds.get(p.key);
  if (!a) { report.push(`MISSING asset for PORT_DATA '${p.key}'`); continue; }
  const last = k => a[k]?.[a[k].length - 1];
  const checks = [
    ['units', a.units, p.units],
    ['commit_$M', money(a.pref_commit) / 1e6, p.commit],
    ['balance_$M', last('balance') / 1e6, p.bal],
    ['occ_pct', last('occ_pct'), p.occPct],
    ['con_pct', last('con_pct'), p.conPct],
    ['noi_$K', last('noi') / 1e3, p.noiK],
    ['app_val_$M', money(a.app_value) / 1e6, p.appVal],
  ];
  for (const [name, ours, theirs] of checks) {
    if (!near(ours, theirs, 2)) report.push(
      `MISMATCH ${p.key}.${name}: detail=${ours?.toFixed?.(1)} vs PORT_DATA=${theirs}`);
  }
}

// ── 5. Emit seed.json + 03_seed.sql ─────────────────────────────────────────
mkdirSync(join(ROOT, 'data'), { recursive: true });
mkdirSync(join(ROOT, 'sql'), { recursive: true });
writeFileSync(join(ROOT, 'data', 'seed.json'), JSON.stringify(rows, null, 1));

const lit = v => {
  if (v == null) return 'null';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'object') return `'${JSON.stringify(v).replace(/'/g, "''")}'::jsonb`;
  return `'${String(v).replace(/'/g, "''")}'`;
};
// identity columns are seeded explicitly -> use OVERRIDING SYSTEM VALUE
const identityCols = new Set(['fund_id','party_id','property_id','deal_id','valuation_id','obligation_id','comp_id']);
const tablesWithSeededIds = new Set(['fund','party','property','deal','valuation','obligation','comp_property']);
let sql = `-- Generated by pipeline/extract_seed.mjs — do not edit by hand
begin;
`;
const emitOrder = ['fund','party','property','deal','deal_fund_allocation','deal_party_role',
  'capital_stack','metric_observation','valuation','underwriting_assumption','flag',
  'comp_property','rent_comp_observation','sale_comp_observation',
  'construction_component','milestone','obligation','obligation_check'];
for (const t of emitOrder) {
  const rs = rows[t];
  if (!rs?.length) continue;
  const cols = Object.keys(rs[0]);
  const overriding = tablesWithSeededIds.has(t) ? ' overriding system value' : '';
  sql += `\n-- ${t}: ${rs.length} rows\n`;
  for (let i = 0; i < rs.length; i += 500) {
    const chunk = rs.slice(i, i + 500);
    sql += `insert into core.${t} (${cols.join(', ')})${overriding} values\n` +
      chunk.map(r => `  (${cols.map(c => lit(r[c])).join(', ')})`).join(',\n') + ';\n';
  }
}
// resync identity sequences after explicit ids
for (const t of tablesWithSeededIds) {
  const col = [...identityCols].find(c => rows[t][0] && c in rows[t][0]);
  if (col) sql += `select setval(pg_get_serial_sequence('core.${t}', '${col}'), (select max(${col}) from core.${t}));\n`;
}
sql += 'commit;\n';
writeFileSync(join(ROOT, 'sql', '03_seed.sql'), sql);

// ── 6. Summary ───────────────────────────────────────────────────────────────
console.log('Row counts:');
for (const t of emitOrder) console.log(`  ${t.padEnd(26)} ${rows[t].length}`);
console.log(`\nValidation vs PORT_DATA (tolerance 2%): ${report.length} issue(s)`);
for (const r of report) console.log('  ' + r);
console.log('\nWrote data/seed.json and sql/03_seed.sql');
