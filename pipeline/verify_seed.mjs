#!/usr/bin/env node
/**
 * verify_seed.mjs — Static integrity check: seed.json vs 01_core.sql DDL.
 * Catches column typos, invalid enum values, broken FKs, and unique-key
 * duplicates before anything touches the database. Run in CI.
 *
 * Usage: node pipeline/verify_seed.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ddl = readFileSync(join(ROOT, 'sql', '01_core.sql'), 'utf8');
const seed = JSON.parse(readFileSync(join(ROOT, 'data', 'seed.json'), 'utf8'));
const errors = [];

// ── Parse DDL: columns, check-enums, unique constraints per core.* table ────
const tables = {};
const tableRe = /create table if not exists core\.(\w+)\s*\(([\s\S]*?)\n\);/g;
for (const m of ddl.matchAll(tableRe)) {
  const [, name, body] = m;
  const cols = new Set(), enums = {}, uniques = [];
  for (let line of body.split('\n')) {
    line = line.trim().replace(/,$/, '');
    if (!line || line.startsWith('--')) continue;
    let um = line.match(/^unique\s*\(([^)]+)\)/i);
    if (um) { uniques.push(um[1].split(',').map(s => s.trim())); continue; }
    um = line.match(/^primary key\s*\(([^)]+)\)/i);
    if (um) { uniques.push(um[1].split(',').map(s => s.trim())); continue; }
    const cm = line.match(/^(\w+)\s+(bigint|text|numeric|int|date|timestamptz|boolean|jsonb)/);
    if (cm) cols.add(cm[1]);
  }
  // check (col in (...)) — may span the whole body
  for (const cm of body.matchAll(/check\s*\(\s*(\w+)\s+in\s*\(([\s\S]*?)\)\)/g)) {
    enums[cm[1]] = new Set([...cm[2].matchAll(/'([^']*)'/g)].map(x => x[1]));
  }
  tables[name] = { cols, enums, uniques };
}
// metric codes registered inside the DDL insert
const metricCodes = new Set(
  [...(ddl.match(/insert into core\.metric_definition[\s\S]*?;/) ?? [''])[0]
    .matchAll(/^\s*\('([\w]+)'/gm)].map(m => m[1])
);

// ── ID sets for FK checks ────────────────────────────────────────────────────
const ids = {
  fund: new Set(seed.fund.map(r => r.fund_id)),
  party: new Set(seed.party.map(r => r.party_id)),
  property: new Set(seed.property.map(r => r.property_id)),
  deal: new Set(seed.deal.map(r => r.deal_id)),
  comp: new Set(seed.comp_property.map(r => r.comp_id)),
  obligation: new Set(seed.obligation.map(r => r.obligation_id)),
};
const fkChecks = {
  deal: [['property_id', 'property']],
  deal_fund_allocation: [['deal_id', 'deal'], ['fund_id', 'fund']],
  deal_party_role: [['deal_id', 'deal'], ['party_id', 'party']],
  capital_stack: [['deal_id', 'deal'], ['holder_party_id', 'party']],
  metric_observation: [['deal_id', 'deal']],
  valuation: [['deal_id', 'deal'], ['provider_party_id', 'party']],
  underwriting_assumption: [['deal_id', 'deal']],
  flag: [['deal_id', 'deal']],
  rent_comp_observation: [['comp_id', 'comp'], ['subject_deal_id', 'deal']],
  sale_comp_observation: [['comp_id', 'comp'], ['subject_deal_id', 'deal']],
  construction_component: [['deal_id', 'deal']],
  milestone: [['deal_id', 'deal']],
  obligation: [['deal_id', 'deal']],
  obligation_check: [['obligation_id', 'obligation']],
};

// ── Run checks ───────────────────────────────────────────────────────────────
for (const [table, rowsArr] of Object.entries(seed)) {
  const def = tables[table];
  if (!def) { errors.push(`seed table '${table}' not found in DDL`); continue; }
  if (!rowsArr.length) { errors.push(`seed table '${table}' is empty`); continue; }

  // columns
  for (const col of Object.keys(rowsArr[0]))
    if (!def.cols.has(col)) errors.push(`${table}.${col}: column not in DDL`);

  // enums
  for (const [col, allowed] of Object.entries(def.enums)) {
    for (const r of rowsArr) {
      if (r[col] != null && !allowed.has(r[col]))
        errors.push(`${table}.${col}: invalid value '${r[col]}' (allowed: ${[...allowed].join('|')})`);
    }
  }

  // FKs
  for (const [col, target] of fkChecks[table] ?? []) {
    for (const r of rowsArr)
      if (r[col] != null && !ids[target].has(r[col]))
        errors.push(`${table}.${col}: dangling FK ${r[col]} -> ${target}`);
  }

  // metric_code FKs
  if (['metric_observation', 'underwriting_assumption'].includes(table)) {
    for (const r of rowsArr)
      if (!metricCodes.has(r.metric_code))
        errors.push(`${table}.metric_code: '${r.metric_code}' not in metric_definition registry`);
  }

  // unique constraints
  for (const uq of def.uniques) {
    if (!uq.every(c => c in rowsArr[0])) continue;
    const seen = new Set();
    for (const r of rowsArr) {
      const key = uq.map(c => r[c]).join('|');
      if (seen.has(key)) errors.push(`${table}: duplicate unique key (${uq.join(',')}) = ${key}`);
      seen.add(key);
    }
  }
}

// dedupe error list, cap output
const uniq = [...new Set(errors)];
console.log(`Checked ${Object.keys(seed).length} seed tables against DDL.`);
if (uniq.length === 0) {
  console.log('PASS — all columns, enums, FKs, and unique keys are consistent.');
} else {
  console.log(`FAIL — ${uniq.length} issue(s):`);
  uniq.slice(0, 40).forEach(e => console.log('  ' + e));
  process.exit(1);
}
