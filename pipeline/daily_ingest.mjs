#!/usr/bin/env node
/**
 * daily_ingest.mjs — Simulated vendor feed.
 *
 * Each run advances the portfolio one month: reads the latest month of
 * metric_observation per deal, generates a plausible next month (construction
 * progresses, lease-up fills, NOI ramps, PIK accrues), and upserts the new
 * rows with source='daily_sim'.
 *
 * In production, this file is where a real vendor API call replaces the
 * simulator — the read/upsert plumbing stays identical.
 *
 * Zero dependencies — uses fetch against Supabase's REST API (PostgREST).
 * Requires the `core` schema in Supabase's Exposed Schemas list.
 *
 * Env (from .env or shell):
 *   SUPABASE_URL              https://xxxx.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY service-role key (writes; keep secret!)
 *
 * Usage:
 *   node pipeline/daily_ingest.mjs           # advance one month, write rows
 *   node pipeline/daily_ingest.mjs --dry-run # show what would be written
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DRY = process.argv.includes('--dry-run');

// ── env (.env loader, no deps) ───────────────────────────────────────────────
const envPath = join(ROOT, '.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.+?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const URL_ = process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!URL_ || !KEY) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY (set in .env).');
  process.exit(1);
}

// ── tiny PostgREST client for the `core` schema ─────────────────────────────
async function rest(method, path, body) {
  const res = await fetch(`${URL_}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: KEY, Authorization: `Bearer ${KEY}`,
      'Accept-Profile': 'core', 'Content-Profile': 'core',
      'Content-Type': 'application/json',
      ...(method === 'POST'
        ? { Prefer: 'resolution=merge-duplicates,return=minimal' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${await res.text()}`);
  return method === 'GET' ? res.json() : null;
}
const get = p => rest('GET', p);

// ── simulation helpers ───────────────────────────────────────────────────────
const rnd = (lo, hi) => lo + Math.random() * (hi - lo);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const nextMonth = iso => {
  const [y, m] = iso.split('-').map(Number);
  return `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
};

async function main() {
  // 1. current state: latest month, per-deal metric map, deal terms, unit counts
  const [latestRow] = await get(
    'metric_observation?select=as_of_date&order=as_of_date.desc&limit=1');
  if (!latestRow) throw new Error('metric_observation is empty — run the seed first.');
  const latest = latestRow.as_of_date;
  const asOf = nextMonth(latest);

  const obs = await get(
    `metric_observation?as_of_date=eq.${latest}&select=deal_id,metric_code,value_numeric`);
  const deals = await get(
    'deal?select=deal_id,slug,stage,pik_rate,property:property_id(units)');

  const state = new Map();
  for (const o of obs) {
    if (!state.has(o.deal_id)) state.set(o.deal_id, {});
    state.get(o.deal_id)[o.metric_code] = Number(o.value_numeric);
  }

  // 2. generate next month per deal
  const rows = [];
  const push = (deal_id, metric_code, v) => rows.push({
    deal_id, metric_code, as_of_date: asOf,
    value_numeric: Math.round(v * 100) / 100, source: 'daily_sim',
  });

  for (const d of deals) {
    const s = state.get(d.deal_id) || {};
    const units = d.property?.units ?? 200;

    // construction: 3–8 pts/month until 100
    const con = clamp((s.construction_pct ?? 0) + (s.construction_pct >= 100 ? 0 : rnd(3, 8)), 0, 100);
    // delivered units follow construction once past 50%
    const avail = con >= 100 ? units
      : con > 50 ? clamp(Math.round(units * (con - 40) / 60), s.available_units ?? 0, units)
      : (s.available_units ?? 0);
    // lease-up: fill 6–12% of vacant delivered units per month
    const prevOcc = s.occupied_units ?? 0;
    const occU = avail > 0
      ? clamp(Math.round(prevOcc + (avail - prevOcc) * rnd(0.06, 0.12) + rnd(0, 4)), prevOcc, avail)
      : 0;
    const occPct = avail > 0 ? (occU / avail) * 100 : 0;
    // NOI: per-occupied-unit contribution drifts around its current level
    const perUnit = prevOcc > 0 ? (s.noi ?? 0) / prevOcc : rnd(500, 900);
    const noi = occU * perUnit * rnd(0.98, 1.04);
    // balance: PIK accrues monthly on our position
    const bal = (s.investment_balance ?? 0) * (1 + (Number(d.pik_rate) || 8.5) / 100 / 12);

    push(d.deal_id, 'construction_pct', con);
    push(d.deal_id, 'available_units', avail);
    push(d.deal_id, 'occupied_units', occU);
    push(d.deal_id, 'occupancy_pct', occPct);
    push(d.deal_id, 'noi', noi);
    push(d.deal_id, 'investment_balance', bal);
  }

  // 3. upsert (idempotent on the unique key deal/metric/date/source)
  console.log(`Advancing portfolio: ${latest} -> ${asOf} (${rows.length} rows, ${deals.length} deals)`);
  if (DRY) {
    console.log(JSON.stringify(rows.slice(0, 12), null, 1));
    console.log(`--dry-run: nothing written (${rows.length} rows total).`);
    return;
  }
  await rest('POST',
    'metric_observation?on_conflict=deal_id,metric_code,as_of_date,source', rows);
  console.log('Done. Check mart.v_deal_monthly for the new month.');
}

main().catch(e => { console.error(e.message); process.exit(1); });
