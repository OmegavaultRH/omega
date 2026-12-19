#!/usr/bin/env node
// Publishes the source code of every OMEGA contract on Robinhood Chain (4663) on Sourcify, so anyone can read and
// check it (the Robinhood Chain Blockscout explorer shows Sourcify-verified sources).
//
//   node contracts/script/verify-sourcify.mjs            verify every contract that is not verified yet
//   node contracts/script/verify-sourcify.mjs --status   only print the current Sourcify status, submit nothing
//   node contracts/script/verify-sourcify.mjs --only feeConfig,swapRouter [--force]
//   add --record to write each status into sources.4663.json ("sourcify"), which the docs page must then show
//   (node contracts/script/check-contract-sources.mjs checks that)
//
// The list of contracts is contracts/script/verify/sources.4663.json. For each one the script builds the source
// (the current tree, or the git commit named in sourceCommit), checks that the compiled runtime bytecode equals the
// code on chain (immutables masked), and only then submits it with `forge verify-contract --verifier sourcify`.
// It needs Foundry, git and network access. It uses no API key and no secret.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const CONTRACTS = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(CONTRACTS, '..');
const MANIFEST_PATH = join(CONTRACTS, 'script/verify/sources.4663.json');
const MANIFEST = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
const CHAIN_ID = MANIFEST.chainId;
const RPC = process.env.RPC_URL ?? 'https://rpc.mainnet.chain.robinhood.com';
const SOURCIFY = 'https://sourcify.dev/server';
const PAUSE_MS = 5000;

const args = process.argv.slice(2);
const statusOnly = args.includes('--status');
const force = args.includes('--force');
const record = args.includes('--record');
const onlyArg = args.indexOf('--only');
const only = onlyArg >= 0 ? new Set(args[onlyArg + 1].split(',')) : null;

const forgeBin = (() => {
  const local = join(homedir(), '.foundry/bin/forge');
  return existsSync(local) ? local : 'forge';
})();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function rpc(method, params) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
      const body = await res.json();
      if (body.error) throw new Error(body.error.message);
      return body.result;
    } catch (err) {
      if (attempt >= 4) throw err;
      await sleep(2000 * (attempt + 1));
    }
  }
}

async function sourcifyStatus(address) {
  const res = await fetch(`${SOURCIFY}/v2/contract/${CHAIN_ID}/${address}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Sourcify ${res.status} for ${address}`);
  return (await res.json()).match ?? null;
}

// Build roots: the working tree, or a clean copy of contracts/ at a past commit for contracts deployed from older source.
const roots = new Map();
function rootFor(entry) {
  const key = entry.sourceCommit ?? 'HEAD-worktree';
  if (roots.has(key)) return roots.get(key);
  let root = CONTRACTS;
  if (entry.sourceCommit) {
    const dir = mkdtempSync(join(tmpdir(), 'omega-src-'));
    execFileSync('sh', ['-c', `git -C "${REPO}" archive ${entry.sourceCommit} contracts | tar -x -C "${dir}"`]);
    root = join(dir, 'contracts');
  }
  console.log(`build ${key === 'HEAD-worktree' ? 'working tree' : `commit ${entry.sourceCommit}`} (${root})`);
  try {
    execFileSync(forgeBin, ['build', '--root', root, '--skip', 'test', '--skip', 'script'], { stdio: 'pipe', maxBuffer: 64 << 20 });
  } catch (err) {
    process.stderr.write(String(err.stderr ?? err.message));
    throw new Error(`forge build failed in ${root}`);
  }
  roots.set(key, root);
  return root;
}

function maskImmutables(hex, refs) {
  const bytes = Buffer.from(hex.replace(/^0x/, ''), 'hex');
  for (const list of Object.values(refs ?? {})) for (const { start, length } of list) bytes.fill(0, start, start + length);
  return bytes;
}

async function bytecodeMatches(entry, root) {
  const [file, name] = entry.contract.split(':');
  const artifact = JSON.parse(readFileSync(join(root, 'out', file.split('/').pop(), `${name}.json`), 'utf8'));
  const refs = artifact.deployedBytecode.immutableReferences;
  const local = maskImmutables(artifact.deployedBytecode.object, refs);
  const chain = maskImmutables(await rpc('eth_getCode', [entry.address, 'latest']), refs);
  return local.equals(chain);
}

async function poseidonMatches(entry) {
  const [file, constant] = entry.bytecode.split(':');
  const src = readFileSync(join(CONTRACTS, file), 'utf8');
  const creation = new RegExp(`${constant} = hex"([0-9a-f]+)"`).exec(src)?.[1];
  const chain = (await rpc('eth_getCode', [entry.address, 'latest'])).replace(/^0x/, '');
  return Boolean(creation) && creation.slice(24) === chain; // 12-byte constructor prefix, then the runtime code
}

const results = [];
for (const entry of MANIFEST.contracts) {
  if (only && !only.has(entry.key)) continue;
  let status = await sourcifyStatus(entry.address);
  let note = '';
  if (!statusOnly && (force || !status)) {
    const root = rootFor(entry);
    if (!(await bytecodeMatches(entry, root))) {
      note = 'local build differs from the code on chain; not submitted';
    } else {
      const cmd = ['verify-contract', entry.address, entry.contract, '--root', root, '--chain', String(CHAIN_ID), '--verifier', 'sourcify', '--verifier-url', `${SOURCIFY}/`, '--watch'];
      if (entry.creationTx) cmd.push('--creation-transaction-hash', entry.creationTx);
      try {
        execFileSync(forgeBin, cmd, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        note = `forge verify-contract failed: ${String(err.stderr || err.stdout || err.message).trim().split('\n').pop()}`;
      }
      // A large contract can still be compiling on Sourcify when forge stops waiting: poll for up to two minutes.
      for (let i = 0; i < 24; i++) {
        await sleep(PAUSE_MS);
        status = await sourcifyStatus(entry.address);
        if (status) { note = ''; break; }
      }
    }
  }
  results.push({ key: entry.key, address: entry.address, status: status ?? 'not verified', note });
  if (record) {
    if (status) entry.sourcify = status;
    else delete entry.sourcify;
  }
  console.log(`${entry.key.padEnd(28)} ${entry.address} ${status ?? 'not verified'}${note ? `  (${note})` : ''}`);
}

for (const entry of MANIFEST.notVerifiable) {
  if (only && !only.has(entry.key)) continue;
  const same = await poseidonMatches(entry);
  console.log(`${entry.key.padEnd(28)} ${entry.address} not verifiable on Sourcify; on-chain code ${same ? 'equals' : 'DIFFERS FROM'} ${entry.bytecode}`);
  if (!same) results.push({ key: entry.key, status: 'bytecode mismatch' });
}

if (record) writeFileSync(MANIFEST_PATH, `${JSON.stringify(MANIFEST, null, 2)}\n`);
for (const [key, root] of roots) if (key !== 'HEAD-worktree') rmSync(dirname(root), { recursive: true, force: true });
const failed = results.filter((r) => !['exact_match', 'match'].includes(r.status));
if (failed.length) {
  console.error(`\n${failed.length} contract(s) not verified: ${failed.map((r) => r.key).join(', ')}`);
  process.exit(1);
}
console.log('\nAll listed contracts are verified on Sourcify.');
