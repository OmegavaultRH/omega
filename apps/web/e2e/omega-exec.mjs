// Local fork of Robinhood Chain (4663) for the E2E tests that check every money flow runs through OMEGA's contracts
// with the fee. Two modes:
//  * LIVE (default since the 2026-12-15 mainnet deploy): a fresh fork of 4663 that already holds the REAL deployed
//    Omega contracts (contracts/deployments/4663/omega.json). Nothing is deployed; the web build is the production one
//    (packages/chain/src/deployments.4663.ts). The only fork changes: the universal adapter venues still waiting out
//    their 2-day timelock on mainnet get their ETA set to 1 (standing in for "the time has passed"), then a SYNTHETIC
//    account calls the public enableVenue, as anyone may on mainnet after the ETA; and a 32-byte stub at the ArbSys
//    precompile address (anvil has no ArbOS precompiles) so the official-bridge wrapper can run.
//  * DEPLOY (OMEGA_EXEC_DEPLOY=1): the original mode below, deploying a fresh copy with the real deploy scripts (also the
//    cross-chain add-on, which is not on mainnet yet).
// LOCAL ONLY:
//  * starts its own anvil on 127.0.0.1 (port OMEGA_EXEC_FORK_PORT, default 8761), forked from the public 4663 RPC
//    (read only), with --auto-impersonate so a SYNTHETIC deployer and a SYNTHETIC user can send (no key exists);
//  * gives the synthetic role addresses placeholder code (they stand in for Safes);
//  * runs contracts/script/deploy/DeployOmegaMainnet.s.sol against that anvil (forge --unlocked --broadcast to the LOCAL
//    anvil only; forge's broadcast/ and cache/ records go to a temporary directory, never contracts/broadcast);
//  * skips the 2-day venue timelock of the universal swap adapter by setting each proposed venue's ETA to 1 on the
//    fork, then calls the public enableVenue (the contract's own logic enables it);
//  * writes a deployments.4663.ts-shaped file that the `--mode forkdeployed` web build uses instead of the empty one.
// Nothing is sent to a real network. Stop it by PID (procs).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbi, parseAbiItem, decodeEventLog, pad, toHex } from 'viem';
import { DEPLOYMENTS_FORMAT, deploymentsTsSource } from '../../../packages/chain/src/deployPlan.ts';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const CONTRACTS = fileURLToPath(new URL('../../../contracts/', import.meta.url));
const DEPLOY_PLAN_TS = fileURLToPath(new URL('../../../packages/chain/src/deployPlan.ts', import.meta.url));
// The fork's source. The public RPC keeps recent state only: a fork pinned at its start block starts failing with
// "historical state is not available" once that block ages out (the swap, vault and bridge tests run long after the
// fork starts). OMEGA_FORK_UPSTREAM (a Robinhood Chain RPC with archive state, never logged) avoids that when set.
const LIVE_RPC = process.env.OMEGA_FORK_UPSTREAM || 'https://rpc.mainnet.chain.robinhood.com';
const FOUNDRY = path.join(os.homedir(), '.foundry/bin');
export const EXEC_DEPLOYER = '0xde91000000000000000000000000000000e2e0a1'; // synthetic, no key
export const EXEC_USER = '0x000000000000000000000000000000000000e2e7'; // synthetic, no key
export const EXEC_XCHAIN_DEPLOYER = '0xde91000000000000000000000000000000e2e0a2'; // synthetic, no key, holds no role
/** Synthetic stand-in for the Ethereum-side Omega bridge contract (the peer). Nothing is deployed there. */
export const EXEC_XCHAIN_PEER = '0x00000000000000000000000000000000000e1e01';
export const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
export const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';

export async function rpc(url, method, params = []) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('refusing a non-local RPC');
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

/** eth_call helper with an ABI. */
export async function call(url, to, abi, functionName, args = []) {
  const { decodeFunctionResult } = await import('viem');
  const data = encodeFunctionData({ abi, functionName, args });
  const res = await rpc(url, 'eth_call', [{ to, data }, 'latest']);
  return decodeFunctionResult({ abi, functionName, data: res });
}

/** Send from an impersonated (auto-impersonate) address and wait for the receipt. Throws on revert. */
export async function send(url, from, to, data, value = 0n) {
  const hash = await rpc(url, 'eth_sendTransaction', [{ from, to, data, value: toHex(value), gas: toHex(3_000_000) }]);
  for (let i = 0; i < 100; i++) {
    const r = await rpc(url, 'eth_getTransactionReceipt', [hash]);
    if (r) {
      if (r.status !== '0x1') throw new Error(`tx to ${to} reverted`);
      return r;
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('no receipt');
}

// EIP-2935 block-hash history (Prague; Arbitrum serves 393168 blocks): mining block b writes the hash of b-1 into slot
// (b-1) % 393168 of this system contract. An anvil fork loads that slot's old value from the public RPC AT THE FORK
// BLOCK, and the public 4663 RPC keeps state only ~6-7k blocks (~12 min). Past that, every new block fails to mine and
// sent transactions are dropped (seen as "timeout waiting for vault deposit" or a vault step that never lands, after
// which the next step's gas estimate reverts with BadNonce). Seeding the upcoming slots locally avoids those reads;
// the system call overwrites each one with the real parent hash when its block is mined.
const HISTORY_STORAGE = '0x0000f90827f1c53a10cb7a02335b175320002935';
const HISTORY_WINDOW = 393168n;
async function seedBlockHashHistory(url, fromBlock, count) {
  const zero = pad('0x0', { size: 32 });
  for (let i = 0; i < count; i += 500) {
    const body = [];
    for (let j = i; j < Math.min(count, i + 500); j++) body.push({ jsonrpc: '2.0', id: j, method: 'anvil_setStorageAt', params: [HISTORY_STORAGE, pad(toHex((fromBlock + BigInt(j)) % HISTORY_WINDOW), { size: 32 }), zero] });
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json());
    const bad = (Array.isArray(r) ? r : [r]).find((x) => x.error);
    if (bad) throw new Error(`seed block-hash history: ${bad.error.message}`);
  }
}

function run(cmd, args, opts) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });
}

const FEE_CONFIG = parseAbi(['function setFee(bytes32,uint16) returns (uint64)', 'function applyFee(bytes32)', 'function pendingFee(bytes32) view returns (uint16 bps, uint64 eta)', 'function feeBps(bytes32) view returns (uint16)']);

async function deployXChain({ url, work, port, ftmp, coreCfg, log, tmp }) {
  const xcfg = JSON.parse(readFileSync(path.join(CONTRACTS, 'deploy/xchain.config.json'), 'utf8'));
  xcfg._comment = 'GENERATED by apps/web/e2e/omega-exec.mjs: synthetic deployer, roles and peer, LOCAL anvil fork only.';
  xcfg.deployer = EXEC_XCHAIN_DEPLOYER;
  xcfg.roles = { xchainOwner: '0x5afe00000000000000000000000000000000dc01', xchainGuardian: '0x5afe00000000000000000000000000000000dc02', feeOwner: coreCfg.roles.feeOwner };
  xcfg.coreDeployment = `deployments/e2e-exec-${port}/omega.json`;
  xcfg.output = `deployments/e2e-exec-${port}/xchain.json`;
  xcfg.endpoint.initialPeer = EXEC_XCHAIN_PEER;
  xcfg.endpoint.requireArbSys = false; // anvil has no ArbOS precompiles (same as the core fork config)
  const rel = `deployments/e2e-exec-${port}/xchain.config.json`;
  writeFileSync(path.join(CONTRACTS, rel), JSON.stringify(xcfg, null, 2));
  await rpc(url, 'anvil_setBalance', [EXEC_XCHAIN_DEPLOYER, toHex(10n ** 18n)]);
  const env = { ...process.env, PATH: `${FOUNDRY}:${process.env.PATH}`, FOUNDRY_BROADCAST: path.join(ftmp, 'broadcast'), FOUNDRY_CACHE_PATH: path.join(ftmp, 'cache'), OMEGA_DEPLOY_CONFIG: rel };
  const r = await run(path.join(FOUNDRY, 'forge'), ['script', 'script/deploy/DeployOmegaXChain.s.sol', '--rpc-url', url, '--sender', EXEC_XCHAIN_DEPLOYER, '--unlocked', '--broadcast', '--slow'], { cwd: CONTRACTS, env });
  writeFileSync(path.join(tmp, `deploy-xchain-${port}.log`), r.out);
  if (r.code !== 0) throw new Error(`DeployOmegaXChain failed (log ${path.join(tmp, `deploy-xchain-${port}.log`)}): ${r.out.slice(-1200)}`);
  const x = JSON.parse(readFileSync(path.join(work, 'xchain.json'), 'utf8'));
  // Fee owner adds BRIDGE_XCHAIN (a new product: queued behind the fee timelock). On the fork the queued ETA is set to
  // 1 (found by value, like the venue ETAs), then anyone applies it through the contract's own applyFee.
  const fc = x.xchainFeeConfig;
  const pid = keccak256(new TextEncoder().encode('BRIDGE_XCHAIN'));
  await rpc(url, 'anvil_setBalance', [coreCfg.roles.feeOwner, toHex(10n ** 17n)]);
  await send(url, coreCfg.roles.feeOwner, fc, encodeFunctionData({ abi: FEE_CONFIG, functionName: 'setFee', args: [pid, 10] }));
  const [bps, eta] = await call(url, fc, FEE_CONFIG, 'pendingFee', [pid]);
  const packed = BigInt(bps) | (BigInt(eta) << 16n);
  let slot = null;
  for (let base = 0; base <= 40 && !slot; base++) {
    const s = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [pid, BigInt(base)]));
    if (BigInt(await rpc(url, 'eth_getStorageAt', [fc, s, 'latest'])) === packed) slot = s;
  }
  if (!slot) throw new Error('pending fee slot not found');
  await rpc(url, 'anvil_setStorageAt', [fc, slot, pad(toHex(BigInt(bps) | (1n << 16n)), { size: 32 })]);
  await send(url, EXEC_XCHAIN_DEPLOYER, fc, encodeFunctionData({ abi: FEE_CONFIG, functionName: 'applyFee', args: [pid] }));
  const live = await call(url, fc, FEE_CONFIG, 'feeBps', [pid]);
  if (Number(live) !== 10) throw new Error(`BRIDGE_XCHAIN fee is ${live}, expected 10`);
  log(`Omega bridge endpoint ${x.xchainEndpoint} (peer ${EXEC_XCHAIN_PEER}, BRIDGE_XCHAIN 0.10%)`);
  return x.xchainEndpoint;
}

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function transfer(address,uint256) returns (bool)']);
const ADAPTER = parseAbi([
  'event VenueProposed(address indexed venue, uint8 indexed kind, uint64 eta)',
  'function venueEta(address) view returns (uint64)',
  'function enableVenue(address)',
  'function isVenue(address,uint8) view returns (bool)',
]);

/** Storage slot of `venueEta[venue]` found by value (robust to layout changes): mapping base slot 0..40. */
async function etaSlot(url, adapter, venue, eta) {
  for (let base = 0; base <= 40; base++) {
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [getAddress(venue), BigInt(base)]));
    const v = BigInt(await rpc(url, 'eth_getStorageAt', [adapter, slot, 'latest']));
    if (v === eta) return slot;
  }
  throw new Error(`venueEta slot not found for ${venue}`);
}

/**
 * Start the fork and deploy. `procs` receives the anvil process (the caller stops it by PID).
 * Returns { url, port, contracts, deploymentsTs, venues, log }.
 */
/**
 * `touch`: synthetic accounts the tests fund later; loaded now, while the fork block's state is still served.
 * `warm`: pre-read the swap routes (only the swap tests need it; it takes minutes, and the fork block ages meanwhile).
 */
export async function startExecFork({ procs, tmp, port = Number(process.env.OMEGA_EXEC_FORK_PORT ?? 8761), log = () => {}, touch = [], warm = true, preload = null, live = process.env.OMEGA_EXEC_DEPLOY !== '1' }) {
  const url = `http://127.0.0.1:${port}`;
  // OMEGA_FORK_CUPS (optional): throttle the fork's reads of the public RPC and retry its 429s with backoff, for when
  // several forks share the RPC's rate limit. Default: unthrottled, as before.
  const cups = Number(process.env.OMEGA_FORK_CUPS ?? 0);
  const limit = cups > 0 ? ['--compute-units-per-second', String(cups), '--retries', '40', '--fork-retry-backoff', '2000', '--timeout', '60000'] : ['--no-rate-limit'];
  const proc = spawn(path.join(FOUNDRY, 'anvil'), ['--fork-url', LIVE_RPC, ...forkBlockArgs(4663, LIVE_RPC), '--port', String(port), '--host', '127.0.0.1', '--auto-impersonate', ...limit, '--silent'], { stdio: 'ignore' });
  procs.push(proc);
  for (let i = 0; i < 120; i++) {
    try {
      await rpc(url, 'eth_chainId');
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
    if (proc.exitCode !== null) throw new Error(`fork anvil exited (port ${port} in use, or the public RPC unreachable)`);
  }
  if (Number(await rpc(url, 'eth_chainId')) !== 4663) throw new Error('local fork is not chain 4663');
  if (!/^anvil/i.test(await rpc(url, 'web3_clientVersion'))) throw new Error('not an anvil node');
  const forkBlock = await rpc(url, 'eth_blockNumber');
  log(`fork anvil pid ${proc.pid} on ${url}, block ${Number(forkBlock)}`);
  await seedBlockHashHistory(url, BigInt(forkBlock), 6000);
  for (const a of [EXEC_DEPLOYER, EXEC_USER, ...touch]) await rpc(url, 'eth_getBalance', [a, 'latest']);
  if (live) return startLive({ url, port, proc, forkBlock, log, warm, preload });

  // Config: the fork dry-run config with a synthetic deployer; no privacy pools (not needed for these flows).
  const work = path.join(CONTRACTS, 'deployments', `e2e-exec-${port}`);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const cfg = JSON.parse(readFileSync(path.join(CONTRACTS, 'deploy/fork-dryrun.config.json'), 'utf8'));
  cfg._comment = 'GENERATED by apps/web/e2e/omega-exec.mjs: synthetic deployer and roles, LOCAL anvil fork only.';
  cfg.deployer = EXEC_DEPLOYER;
  cfg.deploy.privacy = false;
  cfg.privacy.shieldedActions.deploy = false;
  cfg.output = `deployments/e2e-exec-${port}/omega.json`;
  const cfgRel = `deployments/e2e-exec-${port}/config.json`;
  writeFileSync(path.join(CONTRACTS, cfgRel), JSON.stringify(cfg, null, 2));
  for (const [k, a] of Object.entries(cfg.roles)) if (!k.startsWith('_')) await rpc(url, 'anvil_setCode', [a, '0x00']);
  await rpc(url, 'anvil_setBalance', [EXEC_DEPLOYER, toHex(50n * 10n ** 18n)]);

  const ftmp = path.join(tmp, `forge-${port}`);
  mkdirSync(path.join(ftmp, 'cache'), { recursive: true });
  if (existsSync(path.join(CONTRACTS, 'cache/solidity-files-cache.json'))) cpSync(path.join(CONTRACTS, 'cache/solidity-files-cache.json'), path.join(ftmp, 'cache/solidity-files-cache.json'));
  const env = { ...process.env, PATH: `${FOUNDRY}:${process.env.PATH}`, FOUNDRY_BROADCAST: path.join(ftmp, 'broadcast'), FOUNDRY_CACHE_PATH: path.join(ftmp, 'cache'), OMEGA_DEPLOY_CONFIG: cfgRel };
  const t0 = Date.now();
  const r = await run(path.join(FOUNDRY, 'forge'), ['script', 'script/deploy/DeployOmegaMainnet.s.sol', '--rpc-url', url, '--sender', EXEC_DEPLOYER, '--unlocked', '--broadcast', '--slow'], { cwd: CONTRACTS, env });
  writeFileSync(path.join(tmp, `deploy-${port}.log`), r.out);
  if (r.code !== 0) throw new Error(`DeployOmegaMainnet failed (log ${path.join(tmp, `deploy-${port}.log`)}): ${r.out.slice(-1200)}`);
  log(`deployed in ${Math.round((Date.now() - t0) / 1000)} s`);
  const dep = JSON.parse(readFileSync(path.join(work, 'omega.json'), 'utf8'));
  // Cross-chain ADD-ON (contracts/script/deploy/DeployOmegaXChain.s.sol) next to the core just deployed, with its own
  // synthetic deployer; then BRIDGE_XCHAIN is added to the fee table by the (impersonated, synthetic) fee owner.
  dep.xchainEndpoint = await deployXChain({ url, work, port, ftmp, coreCfg: cfg, log, tmp });
  rmSync(work, { recursive: true, force: true });

  // Universal adapter venues: skip the 2-day timelock on the fork, then enable through the contract itself.
  const adapter = dep.universalSwapAdapter;
  const logs = await rpc(url, 'eth_getLogs', [{ address: adapter, fromBlock: forkBlock, toBlock: 'latest', topics: [keccak256(new TextEncoder().encode('VenueProposed(address,uint8,uint64)'))] }]);
  const venues = [];
  for (const l of logs) {
    const e = decodeEventLog({ abi: ADAPTER, data: l.data, topics: l.topics });
    const slot = await etaSlot(url, adapter, e.args.venue, e.args.eta);
    await rpc(url, 'anvil_setStorageAt', [adapter, slot, pad(toHex(1n), { size: 32 })]);
    await send(url, EXEC_DEPLOYER, adapter, encodeFunctionData({ abi: ADAPTER, functionName: 'enableVenue', args: [e.args.venue] }));
    const ok = await call(url, adapter, ADAPTER, 'isVenue', [e.args.venue, e.args.kind]);
    if (!ok) throw new Error(`venue ${e.args.venue} not enabled`);
    venues.push({ venue: e.args.venue.toLowerCase(), kind: e.args.kind });
  }
  log(`enabled ${venues.length} adapter venues: ${venues.map((v) => `${v.venue.slice(0, 8)}(kind ${v.kind})`).join(', ')}`);

  // deployments.4663.ts-shaped file for the forkdeployed web build.
  const contracts = {};
  for (const [k, v] of Object.entries(dep)) if (k !== 'deployer' && typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v)) contracts[k] = getAddress(v);
  const file = {
    format: DEPLOYMENTS_FORMAT,
    chainId: 4663,
    deployer: getAddress(EXEC_DEPLOYER),
    planHash: keccak256(new TextEncoder().encode(JSON.stringify(contracts))),
    configSha256: `0x${createHash('sha256').update(JSON.stringify(cfg)).digest('hex')}`,
    deployedAt: new Date().toISOString(),
    contracts,
    transactions: [],
  };
  const src = deploymentsTsSource(file).replace("from './deployPlan.ts'", `from '${DEPLOY_PLAN_TS}'`).replace('// GENERATED', '// E2E ONLY (local anvil fork, apps/web/e2e/omega-exec.mjs). GENERATED');
  const deploymentsTs = path.join(tmp, `deployments.4663.fork-${port}.ts`);
  writeFileSync(deploymentsTs, src);
  const v4Token = await findV4PonsToken(url).catch(() => null);
  log(`v4 Pons token: ${v4Token ? `${v4Token.symbol} ${v4Token.address}` : 'none found'}`);
  // Warm the fork's state cache with the reads the swap page makes (route search), so the browser tests do not wait
  // on the remote RPC. Read-only.
  const t1 = Date.now();
  if (warm) await warmRoutes(url, [[WETH, USDG], [USDG, WETH], ...(v4Token ? [[WETH, v4Token.address]] : [])]).catch((e) => log(`warm-up failed: ${e.message}`));
  log(warm ? `warmed route reads in ${Math.round((Date.now() - t1) / 1000)} s` : 'route warm-up skipped (no swap test selected)');
  return { v4Token, url, port, proc, contracts: Object.fromEntries(Object.entries(contracts).map(([k, v]) => [k, v.toLowerCase()])), deploymentsTs, venues };
}

export const erc20 = ERC20;

const LIVE_DEPLOYMENTS = fileURLToPath(new URL('../../../contracts/deployments/4663/omega.json', import.meta.url));
const LIVE_DEPLOYMENTS_TS = fileURLToPath(new URL('../../../packages/chain/src/deployments.4663.ts', import.meta.url));
const ZERO = /^0x0{40}$/i;
const ARBSYS = '0x0000000000000000000000000000000000000064';

/** LIVE mode: the fork already holds Omega's mainnet contracts. Checks them, opens the queued venues, stubs ArbSys. */
async function startLive({ url, port, proc, forkBlock, log, warm, preload }) {
  const dep = JSON.parse(readFileSync(LIVE_DEPLOYMENTS, 'utf8'));
  if (dep.chainId !== 4663 || !dep.contracts) throw new Error('contracts/deployments/4663/omega.json is not a 4663 deployments file');
  const contracts = {};
  for (const [k, v] of Object.entries(dep.contracts)) if (typeof v === 'string' && !ZERO.test(v)) contracts[k] = v.toLowerCase();
  // Add-on vault factory (contracts/deployments/4663/vaultfactory.json): the factory the web app creates new vaults with.
  // Swap router add-on (swaprouter.json): the Omega swap contract the web app sends swaps to, and its fee sink.
  for (const f of ['vaultfactory.json', 'swaprouter.json']) {
    const addon = path.join(path.dirname(LIVE_DEPLOYMENTS), f);
    if (existsSync(addon)) for (const [k, v] of Object.entries(JSON.parse(readFileSync(addon, 'utf8')).contracts ?? {})) if (typeof v === 'string' && !ZERO.test(v)) contracts[k] = v.toLowerCase();
  }
  for (const [k, a] of Object.entries(contracts)) {
    const code = await rpc(url, 'eth_getCode', [a, 'latest']);
    if (!code || code === '0x') throw new Error(`live ${k} ${a} has no code on the fork`);
  }
  log(`LIVE mainnet contracts on the fork: ${Object.keys(contracts).length} (plan ${dep.planHash.slice(0, 10)}…)`);
  // Venues proposed by the deploy (VenueProposed logs in the deploy's block range, read through the fork).
  const blocks = dep.transactions.map((t) => t.block).filter(Number.isFinite);
  const adapter = contracts.universalSwapAdapter;
  const logs = await rpc(url, 'eth_getLogs', [{ address: adapter, fromBlock: toHex(Math.min(...blocks)), toBlock: toHex(Math.max(...blocks)), topics: [keccak256(new TextEncoder().encode('VenueProposed(address,uint8,uint64)'))] }]);
  const venues = [];
  const head = await rpc(url, 'eth_getBlockByNumber', ['latest', false]);
  for (const l of logs) {
    const e = decodeEventLog({ abi: ADAPTER, data: l.data, topics: l.topics });
    let ok = await call(url, adapter, ADAPTER, 'isVenue', [e.args.venue, e.args.kind]);
    const eta = await call(url, adapter, ADAPTER, 'venueEta', [e.args.venue]);
    const note = ok ? 'already enabled on mainnet' : `mainnet ETA ${new Date(Number(eta) * 1000).toISOString()} (${Number(eta) > Number(head.timestamp) ? 'not yet passed: ETA set to 1 on the fork' : 'passed'})`;
    if (!ok) {
      if (eta === 0n) throw new Error(`venue ${e.args.venue} is neither enabled nor queued on mainnet`);
      if (Number(eta) > Number(head.timestamp)) {
        const slot = await etaSlot(url, adapter, e.args.venue, eta);
        await rpc(url, 'anvil_setStorageAt', [adapter, slot, pad(toHex(1n), { size: 32 })]);
      }
      await rpc(url, 'anvil_setBalance', [EXEC_DEPLOYER, toHex(10n ** 18n)]);
      await send(url, EXEC_DEPLOYER, adapter, encodeFunctionData({ abi: ADAPTER, functionName: 'enableVenue', args: [e.args.venue] }));
      ok = await call(url, adapter, ADAPTER, 'isVenue', [e.args.venue, e.args.kind]);
      if (!ok) throw new Error(`venue ${e.args.venue} not enabled`);
    }
    venues.push({ venue: e.args.venue.toLowerCase(), kind: e.args.kind, note });
  }
  log(`adapter venues: ${venues.map((v) => `${v.venue.slice(0, 8)}(kind ${v.kind}; ${v.note})`).join(', ')}`);
  // ArbSys stand-in: returns 32 zero bytes for any call and keeps the ETH (anvil has no ArbOS precompiles).
  await rpc(url, 'anvil_setCode', [ARBSYS, '0x60206000f3']);
  const v4Token = await findV4PonsToken(url).catch(() => null);
  log(`v4 Pons token: ${v4Token ? `${v4Token.symbol} ${v4Token.address}` : 'none found'}`);
  const t1 = Date.now();
  // `preload` (optional, a test's own state loader, e.g. the price-push test) runs first, before the warm-up, while
  // the fork block is still fresh on the public RPC; it must leave the fork's state as it found it (snapshot + revert).
  let preloaded = false;
  if (preload) await preload(url).then(() => (preloaded = true), (e) => log(`preload failed: ${e.message}`));
  if (warm) await warmRoutes(url, [[WETH, USDG], [USDG, WETH], ...(v4Token ? [[WETH, v4Token.address]] : [])]).catch((e) => log(`warm-up failed: ${e.message}`));
  log(`${warm ? `warmed route reads` : 'route warm-up skipped (no swap test selected)'}${preload ? `; preload ${preloaded ? 'done' : 'failed'}` : ''} in ${Math.round((Date.now() - t1) / 1000)} s`);
  return { live: true, preloaded, v4Token, url, port, proc, contracts, deploymentsTs: LIVE_DEPLOYMENTS_TS, venues, forkBlock: Number(forkBlock) };
}

export async function warmRoutes(url, pairs) {
  const chain = await import('../../../packages/chain/src/index.ts');
  const rc = chain.createReadClient(4663, { rpcUrl: url, timeoutMs: 120_000, retryCount: 0 });
  for (const [a, b] of pairs) await chain.quoteAnyTokenRoute(rc, { tokenIn: a, tokenOut: b, amountIn: a === USDG ? 10n ** 6n : 10n ** 16n, slippageBps: 50, feeBps: 30 }).catch(() => undefined);
  // The swap review's 30-minute average-price check reads each WETH/USDG pool's price history (observe): load those
  // slots now, while the public RPC still holds the fork block's state (it keeps about 12 minutes).
  const hops = [];
  for (const fee of [100, 500, 3000, 10000]) hops.push(...(await chain.v3HopsFromPath(rc, { tokens: [WETH, USDG], fees: [fee] }).catch(() => [])));
  await chain.checkHopsTwap(rc, hops).catch(() => undefined);
}

const PM = '0x8366a39cc670b4001a1121b8f6a443a643e40951';
const STATE_VIEW = '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b';
const PONS_V3_HOOK = '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc';
const INIT = parseAbiItem('event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)');

/** A token with a native-ETH Uniswap v4 pool on the approved Pons v3 hook and liquidity (newest first), or null. */
export async function findV4PonsToken(url, lookback = 40_000) {
  if (process.env.OMEGA_EXEC_V4_TOKEN) return { address: process.env.OMEGA_EXEC_V4_TOKEN.toLowerCase(), symbol: 'TOKEN', route: 'Uniswap v4 (given)' };
  const head = Number(await rpc(url, 'eth_blockNumber'));
  const topic0 = keccak256(new TextEncoder().encode('Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)'));
  const logs = await rpc(url, 'eth_getLogs', [{ address: PM, fromBlock: toHex(head - lookback), toBlock: toHex(head), topics: [topic0, null, pad('0x00', { size: 32 })] }]);
  for (const l of logs.reverse()) {
    const e = decodeEventLog({ abi: [INIT], data: l.data, topics: l.topics });
    if (e.args.hooks.toLowerCase() !== PONS_V3_HOOK) continue;
    const liq = await call(url, STATE_VIEW, parseAbi(['function getLiquidity(bytes32) view returns (uint128)']), 'getLiquidity', [e.args.id]).catch(() => 0n);
    if (liq === 0n) continue;
    const symbol = await call(url, e.args.currency1, parseAbi(['function symbol() view returns (string)']), 'symbol').catch(() => 'TOKEN');
    return { address: e.args.currency1.toLowerCase(), symbol, route: 'Uniswap v4 (Pons v3 pool)' };
  }
  return null;
}

/** ETH balance helper. */
export const balance = async (url, a) => BigInt(await rpc(url, 'eth_getBalance', [a, 'latest']));
export const tokenBalance = async (url, token, a) => call(url, token, ERC20, 'balanceOf', [a]);

// Standalone: start + deploy, print, keep running until Ctrl+C (for development).
if (import.meta.url === `file://${process.argv[1]}`) {
  const procs = [];
  const tmp = fileURLToPath(new URL('./.tmp/', import.meta.url));
  mkdirSync(tmp, { recursive: true });
  const stop = () => procs.forEach((p) => p.kill('SIGTERM'));
  process.on('SIGINT', () => (stop(), process.exit(0)));
  process.on('SIGTERM', () => (stop(), process.exit(0)));
  try {
    const f = await startExecFork({ procs, tmp, log: console.log });
    console.log(JSON.stringify({ url: f.url, deploymentsTs: f.deploymentsTs, adapter: f.contracts.universalSwapAdapter, feeCollector: f.contracts.feeCollector, venues: f.venues }, null, 2));
    console.log('READY');
  } catch (e) {
    console.error(e);
    stop();
    process.exit(1);
  }
}
