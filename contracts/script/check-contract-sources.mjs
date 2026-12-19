#!/usr/bin/env node
// Offline check that three lists agree:
//   1. the deployment records, contracts/deployments/4663/*.json (format omega-deployments/1)
//   2. the source list, contracts/script/verify/sources.4663.json (used by verify-sourcify.mjs)
//   3. the public docs page, apps/docs/content/developers/smart-contracts.md
// Every deployed address must be in the source list (as an OMEGA contract, a contract Sourcify cannot verify, or a
// third-party contract), every source file must exist, and the docs page must list every address with the status
// recorded in the source list, and no address that is not in it.
//
//   node contracts/script/check-contract-sources.mjs
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONTRACTS = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(CONTRACTS, '..');
export const DOCS_PAGE = join(REPO, 'apps/docs/content/developers/smart-contracts.md');

const STATUS_TEXT = { exact_match: 'Verified (exact match)', match: 'Verified (partial match)' };
export const statusText = (sourcify) => STATUS_TEXT[sourcify] ?? 'Not verified';

export function checkContractSources() {
  const errors = [];
  const manifest = JSON.parse(readFileSync(join(CONTRACTS, 'script/verify/sources.4663.json'), 'utf8'));
  const lc = (a) => a.toLowerCase();

  const byKey = new Map();
  for (const e of [...manifest.contracts, ...manifest.notVerifiable]) {
    for (const k of [e.key, ...(e.aliases ?? [])]) byKey.set(k, e);
  }
  for (const e of manifest.external) for (const k of e.keys ?? []) byKey.set(k, e);

  // 1 -> 2: every non-zero address in the deployment records is listed, at the same address.
  const deployed = new Map();
  const dir = join(CONTRACTS, 'deployments', String(manifest.chainId));
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const d = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    if (d.format !== 'omega-deployments/1') continue;
    for (const [k, a] of Object.entries(d.contracts)) {
      if (/^0x0{40}$/i.test(a)) continue;
      deployed.set(k, a);
      const e = byKey.get(k);
      if (!e) errors.push(`${f}: ${k} (${a}) is not in sources.4663.json`);
      else if (lc(e.address) !== lc(a)) errors.push(`${f}: ${k} is ${a} but sources.4663.json says ${e.address}`);
    }
  }
  // 2 -> 1: every listed OMEGA contract is in a deployment record.
  for (const e of [...manifest.contracts, ...manifest.notVerifiable]) {
    if (![e.key, ...(e.aliases ?? [])].some((k) => deployed.has(k))) errors.push(`sources.4663.json: ${e.key} is not in any deployment record`);
  }
  // Source files exist.
  for (const e of manifest.contracts) {
    const file = e.contract.split(':')[0];
    if (!existsSync(join(CONTRACTS, file))) errors.push(`sources.4663.json: ${e.key}: ${file} does not exist`);
  }
  for (const e of manifest.notVerifiable) {
    const [file, constant] = e.bytecode.split(':');
    if (!readFileSync(join(CONTRACTS, file), 'utf8').includes(`${constant} = hex"`)) errors.push(`sources.4663.json: ${e.key}: ${e.bytecode} not found`);
  }

  // 2 -> 3: the docs page has one table row per address, with the right status.
  if (!existsSync(DOCS_PAGE)) return [...errors, `${DOCS_PAGE} is missing`];
  const md = readFileSync(DOCS_PAGE, 'utf8');
  const rows = md.split('\n').filter((l) => l.startsWith('|'));
  const rowFor = (addr) => rows.filter((r) => r.includes(`\`${addr}\``));
  for (const e of manifest.contracts) {
    const found = rowFor(e.address);
    if (found.length !== 1) { errors.push(`docs: ${e.key} ${e.address} must appear in exactly one table row (found ${found.length})`); continue; }
    const row = found[0];
    const name = e.contract.split(':')[1];
    if (!row.includes(`\`${name}\``)) errors.push(`docs: row for ${e.address} does not name ${name}`);
    if (!row.includes(statusText(e.sourcify))) errors.push(`docs: row for ${e.address} must say "${statusText(e.sourcify)}"`);
    if (!row.includes(`https://repo.sourcify.dev/${manifest.chainId}/${e.address}`)) errors.push(`docs: row for ${e.address} has no Sourcify link`);
    if (!row.includes(`https://robinhoodchain.blockscout.com/address/${e.address}?tab=contract`)) errors.push(`docs: row for ${e.address} has no Blockscout link`);
    if (!row.includes(`contracts/${e.contract.split(':')[0]}`)) errors.push(`docs: row for ${e.address} does not link its source file`);
  }
  for (const e of manifest.notVerifiable) {
    const found = rowFor(e.address);
    if (found.length !== 1) errors.push(`docs: ${e.key} ${e.address} must appear in exactly one table row (found ${found.length})`);
    else if (!found[0].includes('Not verifiable')) errors.push(`docs: row for ${e.address} must say "Not verifiable"`);
  }
  for (const e of manifest.external) {
    if (rowFor(e.address).length !== 1) errors.push(`docs: third-party ${e.label} ${e.address} must appear in exactly one table row`);
  }
  // 3 -> 2: no address in a docs table that is not in the source list.
  const known = new Set([...manifest.contracts, ...manifest.notVerifiable, ...manifest.external].map((e) => e.address));
  for (const r of rows) {
    for (const m of r.matchAll(/`(0x[0-9a-fA-F]{40})`/g)) if (!known.has(m[1])) errors.push(`docs: ${m[1]} is not in sources.4663.json (or its checksum case differs)`);
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = checkContractSources();
  if (errors.length) {
    for (const e of errors) console.error(`FAIL ${e}`);
    process.exit(1);
  }
  console.log('contract sources: deployment records, sources.4663.json and the docs page agree');
}
