// Privacy ADD-ON on a LOCAL anvil fork of Robinhood Chain (4663), next to the LIVE core (omega-exec.mjs LIVE mode).
// LOCAL ONLY. Nothing is sent to a real network; every account is synthetic or an anvil PUBLIC dev account.
//  1. fresh fork of 4663 at the current block, holding Omega's real mainnet core (contracts/deployments/4663/omega.json);
//  2. the privacy add-on deployed by the real deploy script (contracts/script/deploy/DeployOmegaPrivacy.s.sol, forge
//     --unlocked --broadcast to the LOCAL anvil only), from a SYNTHETIC deployer, with the repo's PLONK verifiers
//     (universal setup: public Hermez ptau, no ceremony) and aspPostman = anvil public dev account #3. A stand-in at the
//     ArbSys precompile address (returns arbChainID 4663) lets the script's probe pass; anvil cannot run ArbSys itself;
//  3. the SwapRouter02 proposal on the core OmegaSwapFeeAdapter (mainnet ETA not reached yet) gets its ETA set to 1 on
//     the fork ("the time has passed"), then a synthetic account calls the public enableRouter, as anyone may later;
//  4. a deployments.4663.ts-shaped file = live core + the add-on keys, for the `--mode forkdeployed` web build;
//  5. the PLONK proving keys (contracts/circuits/build) copied with apps/web/scripts/privacy-keys.mjs (sha256 manifest);
//  6. the relayer service (services/relayer) in live mode on this fork: signer = anvil public dev key #1, public jobs
//     (no bearer token), ASP postman = anvil public dev key #3. These are anvil's published test keys, valid only on
//     local chains: they never hold real value.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodeFunctionData, getAddress, keccak256, pad, parseAbi, toHex } from 'viem';
import { startExecFork, rpc, call, send } from './omega-exec.mjs';
import { DEPLOYMENTS_FORMAT, deploymentsTsSource } from '../../../packages/chain/src/deployPlan.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const CONTRACTS = path.join(REPO, 'contracts');
const WEB = path.join(REPO, 'apps/web');
const FOUNDRY = path.join(os.homedir(), '.foundry/bin');
const DEPLOY_PLAN_TS = path.join(REPO, 'packages/chain/src/deployPlan.ts');
const LIVE_DEPLOYMENTS = path.join(CONTRACTS, 'deployments/4663/omega.json');

export const PRIVACY_DEPLOYER = '0xde91000000000000000000000000000000e2e0a4'; // synthetic, no key, holds no role
export const ROUTER_ENABLER = '0x000000000000000000000000000000000000e2a5'; // synthetic: calls the public enableRouter
// Anvil PUBLIC dev accounts (published test keys; valid on local chains only).
export const DEV1 = { address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', key: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' }; // relayer signer
export const DEV2 = { address: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC' }; // relay fee recipient
export const DEV3 = { address: '0x90F79bf6EB2c4f870365E785982E1f101E93b906', key: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6' }; // ASP postman
export const SWAP_ROUTER02 = '0xcaf681a66d020601342297493863e78c959e5cb2';
const ARBSYS = '0x0000000000000000000000000000000000000064';
/** ArbSys stand-in: any call returns the 32-byte word 4663 (arbChainID for the deploy probe; withdrawEth's uint256). */
export const ARBSYS_STANDIN = '0x61123760005260206000f3';

export const DEFAULT_KEYS_BUILD = path.join(CONTRACTS, 'circuits/build');

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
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

const SWAP_FEE_ADAPTER = parseAbi(['function routerEta(address) view returns (uint64)', 'function routerEnabled(address) view returns (bool)', 'function enableRouter(address)']);

/** Storage slot of `mapping(address => uint64) m[key]` found by value (mapping base slot 0..60). */
async function mappingSlot(url, contract, key, value) {
  for (let base = 0; base <= 60; base++) {
    const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [getAddress(key), BigInt(base)]));
    if (BigInt(await rpc(url, 'eth_getStorageAt', [contract, slot, 'latest'])) === value) return slot;
  }
  throw new Error(`mapping slot not found for ${key} on ${contract}`);
}

/** SwapRouter02 on the core OmegaSwapFeeAdapter: enabled on mainnet, or proposed with an ETA (then opened on the fork). */
async function openRouter(url, adapter, log) {
  if (await call(url, adapter, SWAP_FEE_ADAPTER, 'routerEnabled', [SWAP_ROUTER02])) return 'already enabled on mainnet';
  const eta = await call(url, adapter, SWAP_FEE_ADAPTER, 'routerEta', [SWAP_ROUTER02]);
  if (eta === 0n) throw new Error('SwapRouter02 is neither enabled nor proposed on the OmegaSwapFeeAdapter');
  const head = await rpc(url, 'eth_getBlockByNumber', ['latest', false]);
  if (eta > BigInt(head.timestamp)) {
    const slot = await mappingSlot(url, adapter, SWAP_ROUTER02, eta);
    await rpc(url, 'anvil_setStorageAt', [adapter, slot, pad(toHex(1n), { size: 32 })]);
  }
  await rpc(url, 'anvil_setBalance', [ROUTER_ENABLER, toHex(10n ** 17n)]);
  await send(url, ROUTER_ENABLER, adapter, encodeFunctionData({ abi: SWAP_FEE_ADAPTER, functionName: 'enableRouter', args: [SWAP_ROUTER02] }));
  if (!(await call(url, adapter, SWAP_FEE_ADAPTER, 'routerEnabled', [SWAP_ROUTER02]))) throw new Error('enableRouter did not enable SwapRouter02');
  const note = `mainnet ETA ${new Date(Number(eta) * 1000).toISOString()} not reached: ETA set to 1 on the fork, then enableRouter from synthetic ${ROUTER_ENABLER}`;
  log(`SwapRouter02: ${note}`);
  return note;
}

/** Deploy the privacy add-on with the real script. Returns the flat privacy.json object (keys → addresses). */
async function deployAddon({ url, port, tmp, log }) {
  const rel = `deployments/e2e-privacy-${port}`;
  const work = path.join(CONTRACTS, rel);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const cfg = JSON.parse(readFileSync(path.join(CONTRACTS, 'deploy/privacy.config.json'), 'utf8'));
  cfg._comment = 'GENERATED by apps/web/e2e/privacy-fork.mjs: synthetic deployer, anvil dev account #3 as ASP postman, repo PLONK verifiers. LOCAL anvil fork only.';
  cfg.deployer = PRIVACY_DEPLOYER;
  cfg.privacy.aspPostman = DEV3.address;
  cfg.output = `${rel}/privacy.json`;
  writeFileSync(path.join(work, 'config.json'), JSON.stringify(cfg, null, 2));
  await rpc(url, 'anvil_setBalance', [PRIVACY_DEPLOYER, toHex(20n * 10n ** 18n)]);
  // forge simulates in its own EVM from the fork's state, so the stand-in must be on the fork before the script runs.
  await rpc(url, 'anvil_setCode', [ARBSYS, ARBSYS_STANDIN]);
  const ftmp = path.join(tmp, `forge-privacy-${port}`);
  mkdirSync(path.join(ftmp, 'cache'), { recursive: true });
  if (existsSync(path.join(CONTRACTS, 'cache/solidity-files-cache.json'))) cpSync(path.join(CONTRACTS, 'cache/solidity-files-cache.json'), path.join(ftmp, 'cache/solidity-files-cache.json'));
  const env = {
    ...process.env,
    PATH: `${FOUNDRY}:${process.env.PATH}`,
    FOUNDRY_BROADCAST: path.join(ftmp, 'broadcast'),
    FOUNDRY_CACHE_PATH: path.join(ftmp, 'cache'),
    OMEGA_DEPLOY_CONFIG: `${rel}/config.json`,
    OMEGA_CORE_DEPLOYMENT: 'deployments/4663/omega.json',
  };
  const t0 = Date.now();
  const r = await run(path.join(FOUNDRY, 'forge'), ['script', 'script/deploy/DeployOmegaPrivacy.s.sol', '--rpc-url', url, '--sender', PRIVACY_DEPLOYER, '--unlocked', '--broadcast', '--slow'], { cwd: CONTRACTS, env });
  writeFileSync(path.join(tmp, `deploy-privacy-${port}.log`), r.out);
  if (r.code !== 0) throw new Error(`DeployOmegaPrivacy failed (log ${path.join(tmp, `deploy-privacy-${port}.log`)}): ${r.out.slice(-1500)}`);
  const dep = JSON.parse(readFileSync(path.join(work, 'privacy.json'), 'utf8'));
  rmSync(work, { recursive: true, force: true });
  log(`privacy add-on deployed in ${Math.round((Date.now() - t0) / 1000)} s: registry ${dep.privacyPoolRegistry}, pools ${['privacyPoolEth', 'privacyPoolUsdg', 'quantumPoolEth', 'quantumPoolUsdg'].map((k) => `${k} ${dep[k]}`).join(', ')}`);
  return { dep, log: r.out };
}

/** deployments.4663.ts-shaped file: the LIVE core + the add-on keys (what gen-deployments.mjs writes after the deploy). */
function deploymentsFile({ tmp, port, addon, deployBlock }) {
  const core = JSON.parse(readFileSync(LIVE_DEPLOYMENTS, 'utf8'));
  const contracts = { ...core.contracts };
  for (const [k, v] of Object.entries(addon)) {
    if (k === 'deployer' || k === 'chainId' || typeof v !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(v)) continue;
    if (k in contracts && !/^0x0{40}$/i.test(contracts[k])) throw new Error(`add-on key ${k} collides with the core`);
    contracts[k] = getAddress(v);
  }
  const file = {
    format: DEPLOYMENTS_FORMAT,
    chainId: 4663,
    deployer: core.deployer,
    planHash: core.planHash,
    configSha256: core.configSha256,
    deployedAt: core.deployedAt,
    contracts,
    // The core's transactions (privacy pools are read from the earliest core block on, like the generated file).
    transactions: core.transactions,
  };
  const src = deploymentsTsSource(file).replace("from './deployPlan.ts'", `from '${DEPLOY_PLAN_TS}'`).replace('// GENERATED', '// E2E ONLY (local anvil fork, apps/web/e2e/privacy-fork.mjs: live core + privacy add-on). GENERATED');
  const out = path.join(tmp, `deployments.4663.privacy-fork-${port}.ts`);
  writeFileSync(out, src);
  void deployBlock;
  return { file: out, contracts };
}

/** Copies the circuit wasm, PLONK zkeys and vkeys with the app's own script (sha256 manifest). */
export function publishKeys(buildDir, outDir) {
  const r = spawnSync(process.execPath, [path.join(WEB, 'scripts/privacy-keys.mjs'), buildDir, '--out', outDir, '--chain', '4663', '--json'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`privacy-keys.mjs failed: ${r.stderr || r.stdout}`);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

/** The relayer service in live mode on the fork (public jobs, ASP on). Returns { url, proc, health }. */
export async function startRelayer({ url, privacyJson, port, feeConfig, startBlock, procs, tmp, log }) {
  await rpc(url, 'anvil_setBalance', [DEV1.address, toHex(10n * 10n ** 18n)]);
  await rpc(url, 'anvil_setBalance', [DEV3.address, toHex(10n * 10n ** 18n)]);
  const depFile = path.join(tmp, `privacy-${port}.json`);
  writeFileSync(depFile, JSON.stringify(privacyJson, null, 2));
  const logFile = path.join(tmp, `relayer-${port}.log`);
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    RELAYER_MODE: 'live',
    RELAYER_CHAIN_ID: '4663',
    RELAYER_RPC_URL: url,
    RELAYER_PORT: String(port),
    RELAYER_HOST: '127.0.0.1',
    RELAYER_SIGNER_KEY: DEV1.key,
    RELAYER_PROCESSOR: DEV1.address,
    RELAYER_FEE_RECIPIENT: DEV2.address,
    RELAYER_MIN_FEE: '20000000000000', // 0.00002 ETH-unit network cost per job (in the pool asset's smallest unit)
    // RT3-REL-01: public live mode needs a fee > 0 per relayed pool, in that pool asset's base units.
    RELAYER_MIN_FEES: JSON.stringify({ [privacyJson.privacyPoolEth]: '20000000000000', [privacyJson.privacyPoolUsdg]: '20000' }),
    RELAYER_PUBLIC_JOBS: 'true',
    RELAYER_CLIENT_IP_HEADER: 'x-real-ip', // required with public jobs in live mode
    RELAYER_ETH_USD_PRICE: '5000', // USDG pool's gas-indexed fee floor
    RELAYER_ALLOW_DEV_KEYS: 'true', // anvil dev keys: loopback fork only
    RELAYER_DEPLOYMENT_FILE: depFile,
    RELAYER_FEE_CONFIG: feeConfig,
    RELAYER_ASP: 'true',
    RELAYER_ASP_KEY: DEV3.key,
    RELAYER_ASP_START_BLOCK: String(startBlock),
    RELAYER_ASP_DELAY_S: '0',
    RELAYER_ASP_CONFIRMATIONS: '0',
    RELAYER_ASP_PUBLISH_INTERVAL_S: '0',
    RELAYER_ASP_POLL_S: '1',
    RELAYER_RATE_LIMIT_PER_MIN: '600',
    RELAYER_ACTION_RATE_LIMIT_PER_MIN: '600',
    RELAYER_PUBLIC_JOB_RATE_LIMIT_PER_MIN: '600',
    RELAYER_CORS_ORIGINS: 'https://app.omegavault.tech',
    RELAYER_MAX_SPEND_PER_HOUR_WEI: '1000000000000000000', // the suite sends several jobs within minutes
  };
  const out = [];
  const proc = spawn(process.execPath, [path.join(REPO, 'services/relayer/src/main.ts')], { cwd: path.join(REPO, 'services/relayer'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  proc.stdout.on('data', (d) => out.push(String(d)));
  proc.stderr.on('data', (d) => out.push(String(d)));
  proc.on('close', () => writeFileSync(logFile, out.join('')));
  procs.push(proc);
  const base = `http://127.0.0.1:${port}`;
  let health = null;
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(`${base}/v1/health`);
      if (r.ok) {
        health = await r.json();
        break;
      }
    } catch {}
    if (proc.exitCode !== null) throw new Error(`relayer exited: ${out.join('').slice(-1200)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!health) throw new Error(`relayer did not start: ${out.join('').slice(-1200)}`);
  writeFileSync(logFile, out.join(''));
  log(`relayer (live mode, public jobs, ASP) pid ${proc.pid} on ${base}: ${JSON.stringify({ status: health.status, mode: health.mode, chainId: health.chainId, publicJobs: health.publicJobs })}`);
  return { url: base, proc, health, logs: out };
}

/**
 * Everything above. `procs` receives every process started here (stopped by PID by the caller).
 * Returns { fork, url, addon, contracts, deploymentsTs, keys: { dir, manifestSha256, manifest }, relayer, routerNote }.
 */
export async function startPrivacyFork({ procs, tmp, log = () => {}, port = Number(process.env.OMEGA_PRIVACY_FORK_PORT ?? 8771), keysBuild = DEFAULT_KEYS_BUILD, relayerPort, touch = [] }) {
  if (!existsSync(path.join(keysBuild, 'withdraw_main.zkey'))) throw new Error(`no PLONK keys in ${keysBuild} (contracts/circuits/scripts/build.sh)`);
  const prev = process.env.OMEGA_EXEC_FORK_PORT;
  const fork = await startExecFork({ procs, tmp, port, log, touch: [PRIVACY_DEPLOYER, ROUTER_ENABLER, DEV1.address, DEV2.address, DEV3.address, ...touch], warm: false, live: true });
  if (prev !== undefined) process.env.OMEGA_EXEC_FORK_PORT = prev;
  const url = fork.url;
  const startBlock = Number(await rpc(url, 'eth_blockNumber'));
  const { dep: addon } = await deployAddon({ url, port, tmp, log });
  const routerNote = await openRouter(url, fork.contracts.swapFeeAdapter, log);
  const { file: deploymentsTs, contracts } = deploymentsFile({ tmp, port, addon, deployBlock: startBlock });
  const keysDir = path.join(tmp, `privacy-keys-${port}`);
  rmSync(keysDir, { recursive: true, force: true });
  const keys = publishKeys(keysBuild, keysDir);
  log(`PLONK proving keys from ${keysBuild}: manifest sha256 ${keys.manifestSha256}`);
  const relayer = await startRelayer({ url, privacyJson: { chainId: 4663, ...addon }, port: relayerPort ?? (await freePort()), feeConfig: fork.contracts.feeConfig, startBlock, procs, tmp, log });
  return { fork, url, addon, contracts: Object.fromEntries(Object.entries(contracts).map(([k, v]) => [k, v.toLowerCase()])), deploymentsTs, keys: { dir: keysDir, ...keys }, relayer, routerNote, startBlock };
}

// Standalone: node apps/web/e2e/privacy-fork.mjs → starts everything, prints, keeps running until Ctrl+C.
if (import.meta.url === `file://${process.argv[1]}`) {
  const procs = [];
  const tmp = fileURLToPath(new URL('./.tmp/', import.meta.url));
  mkdirSync(tmp, { recursive: true });
  const stop = () => procs.forEach((p) => p.kill('SIGTERM'));
  process.on('SIGINT', () => (stop(), process.exit(0)));
  process.on('SIGTERM', () => (stop(), process.exit(0)));
  try {
    const f = await startPrivacyFork({ procs, tmp, log: console.log });
    console.log(JSON.stringify({ url: f.url, deploymentsTs: f.deploymentsTs, keys: f.keys.dir, relayer: f.relayer.url, addon: f.addon }, null, 2));
    console.log('READY');
  } catch (e) {
    console.error(e);
    stop();
    process.exit(1);
  }
}

// ================================================================================================ browser tests
// Run by run.mjs against the `--mode forkdeployed` build of the app (deployments = live core + this add-on; proving
// keys pinned with VITE_PRIVACY_KEYS_SHA256). One browser context (one notes file) runs every step in order; each
// test records its own result. The synthetic wallet forwards only to the local fork (mock wallet 'rpc' mode).
export const PF_USER = '0x000000000000000000000000000000000000e2b1'; // synthetic wallet (no key)
const PF_R1 = '0x000000000000000000000000000000000000e2b2'; // synthetic withdrawal recipients
const PF_R2 = '0x000000000000000000000000000000000000e2b3';
const PF_R3 = '0x000000000000000000000000000000000000e2b4';
const PF_L1 = '0x000000000000000000000000000000000000e2b5'; // synthetic Ethereum recipient
export const PRIVACY_FORK_ACCOUNTS = [PF_USER, PF_R1, PF_R2, PF_R3, PF_L1];
const RELAY_ORIGIN = 'https://relay.omegavault.tech';
const NATIVE_ADDR = '0x0000000000000000000000000000000000000000';
const USDG_ADDR = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const WETH_ADDR = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const BPS = { deposit: 25n, relayMargin: 10n, swapTotal: 50n, swapAdapter: 30n };

const PF_POOL = parseAbi([
  'function accruedFees() view returns (uint256)',
  'function aspRoot() view returns (uint256)',
  'function flushFees()',
  'function spentNullifiers(uint256) view returns (bool)',
  'function withdraw((address processor, address recipient, address feeRecipient, uint256 relayFee, bytes data) w, uint256[24] proof, uint256[6] pub)',
  'event Deposited(address indexed depositor, uint256 commitment, uint256 label, uint256 value, uint256 precommitment, uint32 leafIndex, uint256 root)',
  'event Withdrawn(address indexed processor, address indexed recipient, uint256 withdrawnValue, uint256 relayFee, uint256 nullifierHash, uint256 newCommitment, uint32 leafIndex, uint256 root)',
  'event Ragequit(address indexed depositor, uint256 label, uint256 commitment, uint256 value, uint256 nullifierHash)',
]);
const PF_SINK = parseAbi(['function flush(address asset) returns (bytes32)']);
const PF_EVENTS = parseAbi([
  'event ShieldedSwap(address indexed outputPool, address tokenIn, address tokenOut, uint256 amountIn, uint256 feeAmount, uint256 amountOut, bytes32 receiptId)',
  'event OmegaFeeTaken(bytes32 indexed product, address asset, uint256 amount, uint16 bps)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const PF_ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const ROUTER02 = parseAbi(['function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256)']);

const pfExpect = (c, m) => {
  if (!c) throw new Error(m);
};
const feeOf = (v, bps) => (v * bps) / 10_000n;
const ethBal = async (url, a) => BigInt(await rpc(url, 'eth_getBalance', [a, 'latest']));
const tokBal = (url, t, a) => call(url, t, PF_ERC20, 'balanceOf', [a]);

async function pfWait(fn, ms, what) {
  const t = Date.now();
  let last;
  while (Date.now() - t < ms) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = e.message;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`timeout waiting for ${what}${typeof last === 'string' ? ` (${last})` : ''}`);
}

async function decodedLogs(url, address, fromBlock) {
  const { decodeEventLog } = await import('viem');
  const logs = await rpc(url, 'eth_getLogs', [{ address, fromBlock: toHex(fromBlock), toBlock: 'latest' }]);
  return logs.flatMap((l) => {
    for (const abi of [PF_POOL, PF_EVENTS]) {
      try {
        return [{ ...decodeEventLog({ abi, data: l.data, topics: l.topics }), tx: l.transactionHash, block: Number(l.blockNumber) }];
      } catch {}
    }
    return [];
  });
}

/** Wait until the relayer's ASP has published (on chain too) at least `n` labels for `pool`. */
async function waitAsp(S, pool, n) {
  return pfWait(async () => {
    const j = await fetch(`${S.pf.relayer.url}/v1/asp?pool=${pool}`).then((r) => r.json());
    const onchain = await call(S.url, pool, PF_POOL, 'aspRoot');
    return j.labels?.length >= n && onchain !== 0n && BigInt(j.root) === onchain ? j : null;
  }, 60_000, `ASP root with ${n} labels for ${pool}`);
}

async function selectOptionContaining(page, testid, ...parts) {
  const sel = page.getByTestId(testid);
  await pfWait(async () => (await sel.locator('option').allInnerTexts()).some((t) => parts.every((p) => t.includes(p))), 30_000, `option ${parts.join(' + ')} in ${testid}`);
  const opts = await sel.locator('option').evaluateAll((os) => os.map((o) => ({ v: o.value, t: o.textContent ?? '' })));
  const hit = opts.find((o) => parts.every((p) => o.t.includes(p)));
  await sel.selectOption(hit.v);
}

async function authorize(page) {
  await page.getByTestId('tx-flow').last().waitFor({ timeout: 60_000 });
  const ack = page.getByTestId('live-ack');
  if (await ack.count()) await ack.last().check();
  await page.getByRole('button', { name: 'Authorize' }).last().click();
}

async function proveAndWait(page, testid) {
  await page.getByTestId('action-ack').check();
  const self = page.getByTestId('selfrelay-ack');
  if (await self.count()) await self.check();
  await page.getByTestId('action-prove').click();
  await page.getByTestId(testid).or(page.getByTestId('action-error')).first().waitFor({ timeout: 300_000 });
  if (await page.getByTestId('action-error').count()) throw new Error(`action error: ${await page.getByTestId('action-error').innerText()}`);
}

async function tab(page, name) {
  await page.getByRole('tab', { name, exact: true }).click();
}

const S = { ready: false };

async function ensureSession(browser, env) {
  if (S.ready) return S;
  const pf = env.privacyFork;
  S.pf = pf;
  S.url = pf.url;
  S.c = pf.contracts;
  S.fees = { notes: [] };
  await rpc(S.url, 'anvil_setBalance', [PF_USER, toHex(5n * 10n ** 18n)]);
  const { c, page, errors } = await env.ctx(browser, { wallet: { mode: 'rpc', rpcChainId: '0x1237', chainId: '0x1237', account: PF_USER }, forkRpc: S.url });
  await c.exposeFunction('__e2eRpc', async (method, params) => {
    try {
      const r = await fetch(S.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(180_000) });
      return await r.json();
    } catch (e) {
      return { error: { code: -32603, message: `local fork: ${e.message}` } };
    }
  });
  // The app calls the default relayer origin; on this machine it is answered by the LOCAL relayer service.
  S.relayCalls = [];
  await c.route(`${RELAY_ORIGIN}/**`, async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const cors = { 'access-control-allow-origin': env.base, 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'authorization, content-type, idempotency-key', vary: 'Origin' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    S.relayCalls.push(`${req.method()} ${u.pathname}${req.headers().authorization ? ' (auth!)' : ''}`);
    if (S.blockRelayer) return route.abort('connectionrefused');
    try {
      const r = await fetch(`${pf.relayer.url}${u.pathname}${u.search}`, { method: req.method(), headers: { 'content-type': 'application/json', ...(req.headers()['idempotency-key'] ? { 'idempotency-key': req.headers()['idempotency-key'] } : {}) }, ...(req.method() === 'POST' ? { body: req.postData() ?? '' } : {}), signal: AbortSignal.timeout(180_000) });
      return route.fulfill({ status: r.status, contentType: 'application/json', headers: cors, body: await r.text() });
    } catch {
      return route.abort().catch(() => undefined);
    }
  });
  S.ctx = c;
  S.page = page;
  S.errors = errors;
  await page.goto(`${env.base}/privacy`);
  await env.connect(page);
  S.startBlock = Number(await rpc(S.url, 'eth_blockNumber'));
  S.sinkStart = { eth: await ethBal(S.url, S.c.privacyFeeSink), usdg: await tokBal(S.url, USDG_ADDR, S.c.privacyFeeSink) };
  S.ready = true;
  return S;
}

async function depositUi(page, poolLabel, amount) {
  await selectOptionContaining(page, 'deposit-pool', poolLabel);
  await page.getByLabel(/^Deposit \(/).fill(amount);
  await page.getByTestId('deposit-review').click();
  await authorize(page);
  if (await page.getByTestId('deposit-approve').count()) {
    await page.getByTestId('deposit-deposit').waitFor({ timeout: 60_000 });
    await authorize(page);
  }
  await page.getByTestId('deposit-msg').getByText(/Deposited/).waitFor({ timeout: 90_000 });
}

async function withdrawnBy(S, pool, recipient) {
  const evs = await decodedLogs(S.url, pool, S.startBlock);
  return evs.filter((e) => e.eventName === 'Withdrawn' && e.args.recipient.toLowerCase() === recipient.toLowerCase());
}

/** `cast call` of a pool call in Foundry's EVM on the fork state, with a trace (anvil cannot execute ArbSys). */
function castTrace(url, from, to, data) {
  const r = spawnSync(path.join(FOUNDRY, 'cast'), ['call', to, data, '--from', from, '--rpc-url', url, '--trace'], { encoding: 'utf8', timeout: 180_000 });
  return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` };
}

/**
 * The write gate on Robinhood Chain (apps/web/src/flows/writeGate.ts privacyPolicy) is OPEN in this build: the add-on is
 * in its deployments file. The review must offer the live acknowledgement and then Authorize; this suite sends the
 * transaction itself from Node (mock wallet), so the page's request is rejected here. The built-in wallet path is
 * covered end to end by e2e/privacy-golive.mjs.
 */
async function expectGateOpen(page, where) {
  const flow = page.getByTestId('tx-flow').last();
  await flow.waitFor({ timeout: 120_000 });
  const ack = page.getByTestId('live-ack');
  pfExpect((await ack.count()) > 0, `${where}: the live-transaction acknowledgement is offered`);
  await ack.last().check();
  const auth = page.getByRole('button', { name: 'Authorize' }).last();
  pfExpect(!(await auth.isDisabled()), `${where}: Authorize is available after the acknowledgement`);
  pfExpect((await page.evaluate(() => (window.__sentTx ?? []).length)) === 0, `${where}: nothing sent by the wallet`);
  const reject = page.getByRole('button', { name: 'Reject' });
  if (await reject.count()) await reject.last().click();
  return 'write gate open: live transaction, your wallet (Authorize available after the acknowledgement)';
}

const POOL_INFO = (address, asset, symbol, decimals) => ({ address: getAddress(address), asset: getAddress(asset), symbol, decimals, minDeposit: 1n, vettingFeeBps: 25, label: symbol });

export const privacyForkTests = {
  // Notes: deposited from the synthetic wallet with the app's own note maths (privacy-fork-node.mjs; the app's write
  // gate keeps wallet deposits closed on 4663 today), restored in the app from the encrypted backup. The app's own
  // deposit form is checked up to the gate. Deposit fee = POOL_DEPOSIT 25 bps, accrued in each pool.
  async privacy_fork_deposits(browser, env) {
    const s = await ensureSession(browser, env);
    const page = s.page;
    const { depositNote, sealedBackup } = await import('./privacy-fork-node.mjs');
    await send(s.url, PF_USER, SWAP_ROUTER02, encodeFunctionData({ abi: ROUTER02, functionName: 'exactInputSingle', args: [{ tokenIn: WETH_ADDR, tokenOut: USDG_ADDR, fee: 500, recipient: PF_USER, amountIn: 5n * 10n ** 16n, amountOutMinimum: 1n, sqrtPriceLimitX96: 0n }] }), 5n * 10n ** 16n);
    const usdg = await tokBal(s.url, USDG_ADDR, PF_USER);
    pfExpect(usdg >= 5_000_000n, `bought USDG on the fork: ${usdg}`);
    const a = s.c;
    const d = (pool, asset, amount, quantum = false) => depositNote(s.url, { from: PF_USER, pool, asset, amount, quantum });
    const A1 = await d(a.privacyPoolEth, NATIVE_ADDR, 10n ** 17n);
    const B1 = await d(a.privacyPoolEth, NATIVE_ADDR, 2n * 10n ** 16n);
    const C1 = await d(a.privacyPoolEth, NATIVE_ADDR, 10n ** 16n);
    const U1 = await d(a.privacyPoolUsdg, USDG_ADDR, 5_000_000n);
    const Q1 = await d(a.quantumPoolEth, NATIVE_ADDR, 10n ** 16n, true);
    s.notes = { A: A1.note, B: B1.note, C: C1.note, U: U1.note, Q: Q1.note };
    for (const x of [A1, B1, C1, U1, Q1]) pfExpect(x.fee === feeOf(x.gross, BPS.deposit), `deposit fee ${x.fee} of ${x.gross} is 25 bps`);
    const file = path.join(env.tmp, `privacy-fork-notes-${Date.now()}.omgs`);
    writeFileSync(file, sealedBackup(Object.values(s.notes), 'notes passphrase 123'));
    await page.getByTestId('notes-unlock').waitFor({ timeout: 60_000 });
    await page.locator('input[type="file"][accept=".omgs"]').setInputFiles(file);
    await page.getByRole('button', { name: 'Unlock notes' }).waitFor({ timeout: 30_000 });
    await page.getByTestId('notes-pass').fill('notes passphrase 123');
    await page.getByRole('button', { name: 'Unlock notes' }).click();
    await page.getByTestId('notes-open').waitFor({ timeout: 90_000 });
    pfExpect((await page.locator('[data-testid="note-unspent"]').count()) === 5, 'five restored notes in the table');
    // The app's own deposit form on 4663: builds and reviews the deposit; the write gate keeps it from being sent.
    await selectOptionContaining(page, 'deposit-pool', 'ETH privacy pool');
    await page.getByLabel(/^Deposit \(/).fill('0.01');
    await page.getByText(/Pool deposit fee.*0\.25%/).first().waitFor();
    await page.getByTestId('deposit-review').click();
    const gate = await expectGateOpen(page, 'deposit');
    const accE = await call(s.url, a.privacyPoolEth, PF_POOL, 'accruedFees');
    const accU = await call(s.url, a.privacyPoolUsdg, PF_POOL, 'accruedFees');
    const accQ = await call(s.url, a.quantumPoolEth, PF_POOL, 'accruedFees');
    const wantE = A1.fee + B1.fee + C1.fee;
    pfExpect(accE === wantE && accU === U1.fee && accQ === Q1.fee, `accrued ETH ${accE}/${wantE}, USDG ${accU}/${U1.fee}, quantum ${accQ}/${Q1.fee}`);
    s.fees.depositEth = wantE;
    s.fees.depositUsdg = accU;
    s.fees.depositQuantum = accQ;
    env.results.push({ name: 'privacy_fork_deposits:detail', ok: true, note: `deposits 0.1 / 0.02 / 0.01 ETH (ETH privacy pool), 5 USDG (USDG pool; USDG from a real WETH/USDG 0.05 % swap on the fork), 0.01 ETH (Quantum pool, one-time ML-DSA key) sent by the synthetic wallet with the app's note maths, restored into the app from the encrypted backup; POOL_DEPOSIT 25 bps accrued exactly: ETH ${wantE} wei, USDG ${accU}, quantum ETH ${accQ} wei. App deposit form: built + reviewed with the 0.25 % fee, then "${gate}" (write gate)` });
  },

  // Plain private withdrawal through the relayer (live mode, public jobs, no bearer token): proof made in the browser.
  async privacy_fork_withdraw_relayer(browser, env) {
    const s = await ensureSession(browser, env);
    const page = s.page;
    await waitAsp(s, s.c.privacyPoolEth, 3);
    await tab(page, 'Withdraw');
    await selectOptionContaining(page, 'note-pick', '0.09975 ETH', 'ETH privacy pool');
    await page.getByTestId('withdraw-to').fill(PF_R1);
    await page.getByLabel('Amount (ETH)').fill('0.02');
    await page.getByTestId('withdraw-build').click();
    await page.getByTestId('action-review').waitFor({ timeout: 60_000 });
    pfExpect(await page.getByTestId('relay-mode-relayer').isChecked(), 'relayer chosen by default');
    const before = await ethBal(s.url, PF_R1);
    const t0 = Date.now();
    await proveAndWait(page, 'relayer-request');
    const proveMs = Date.now() - t0;
    const req = await page.getByTestId('relayer-request-text').innerText();
    pfExpect(!/Authorization/i.test(req), 'public relayer: no bearer token in the request');
    await page.getByTestId('action-submit').click();
    await page.getByTestId('action-done').or(page.getByTestId('action-error')).first().waitFor({ timeout: 120_000 });
    if (await page.getByTestId('action-error').count()) throw new Error(await page.getByTestId('action-error').innerText());
    const [w] = await withdrawnBy(s, s.c.privacyPoolEth, PF_R1);
    pfExpect(w && w.args.processor.toLowerCase() === DEV1.address.toLowerCase(), 'the relayer (dev account #1) sent the withdrawal');
    const got = (await ethBal(s.url, PF_R1)) - before;
    pfExpect(got === 2n * 10n ** 16n - w.args.relayFee, `recipient got ${got} (= 0.02 ETH − relay fee ${w.args.relayFee})`);
    pfExpect(s.relayCalls.some((x) => x === 'POST /v1/jobs') && !s.relayCalls.some((x) => x.includes('(auth!)')), `relayer calls ${s.relayCalls.join(', ')}`);
    env.results.push({ name: 'privacy_fork_withdraw_relayer:detail', ok: true, note: `0.02 ETH from the 0.09975 note → ${PF_R1} by the local relayer (live mode on the fork, public jobs, no token, ASP published by the relayer; processor ${DEV1.address}); relay fee ${w.args.relayFee} wei, recipient +${got} wei; proof made in the browser worker (withdraw_main, pinned PLONK keys) in ${Math.round(proveMs / 1000)} s; change note at leaf ${w.args.leafIndex}` });
  },

  // Private send to a receive code (send adapter, RELAY_MARGIN 10 bps to the privacy fee sink) through the relayer;
  // the recipient's note shows up after "Check for money sent to me".
  async privacy_fork_send(browser, env) {
    const s = await ensureSession(browser, env);
    const page = s.page;
    await tab(page, 'Receive');
    await selectOptionContaining(page, 'receive-pool', 'ETH privacy pool');
    await page.getByTestId('receive-new').click();
    const code = (await page.getByTestId('receive-code-text').innerText()).trim();
    pfExpect(code.startsWith('omega-rc2:'), `receive code ${code.slice(0, 20)}`);
    await waitAsp(s, s.c.privacyPoolEth, 3);
    await tab(page, 'Send');
    await selectOptionContaining(page, 'note-pick', '0.07975 ETH');
    await page.getByTestId('send-to').fill(code);
    await page.getByLabel('Amount (ETH)').fill('0.03');
    await page.getByTestId('send-build').click();
    await page.getByTestId('action-review').waitFor({ timeout: 60_000 });
    const sink0 = await ethBal(s.url, s.c.privacyFeeSink);
    await proveAndWait(page, 'relayer-request');
    await page.getByTestId('action-submit').click();
    await page.getByTestId('action-done').or(page.getByTestId('action-error')).first().waitFor({ timeout: 120_000 });
    if (await page.getByTestId('action-error').count()) throw new Error(await page.getByTestId('action-error').innerText());
    const [w] = await withdrawnBy(s, s.c.privacyPoolEth, s.c.shieldedSendAdapter);
    const spent = w.args.withdrawnValue - w.args.relayFee;
    const margin = feeOf(spent, BPS.relayMargin);
    const sinkGot = (await ethBal(s.url, s.c.privacyFeeSink)) - sink0;
    pfExpect(sinkGot === margin, `RELAY_MARGIN at the privacy fee sink ${sinkGot} (want ${margin})`);
    const gross = spent - margin;
    const depFee = feeOf(gross, BPS.deposit);
    s.fees.sendMargin = margin;
    s.fees.depositEth += depFee;
    await page.getByTestId('notes-refresh').click();
    await page.getByTestId('notes-incoming').getByText(/updated/).waitFor({ timeout: 60_000 });
    const val = (Number(gross - depFee) / 1e18).toString();
    await page.locator('[data-testid="note-unspent"]', { hasText: 'received' }).first().waitFor();
    env.results.push({ name: 'privacy_fork_send:detail', ok: true, note: `private send 0.03 ETH to a receive code (ETH privacy pool) via the relayer: relay fee ${w.args.relayFee} wei, RELAY_MARGIN 10 bps = ${margin} wei → privacy fee sink (exact), ${gross} wei deposited into the pool for the recipient (pool fee ${depFee} wei, note ${val} ETH found by "Check for money sent to me")` });
  },

  // Shielded swap ETH → USDG pool through the live Uniswap pool (WETH/USDG 0.05 %): 20 bps surcharge (SWAP_SHIELDED 50 −
  // the fee adapter's 30) to the privacy fee sink, 30 bps by OmegaSwapFeeAdapter in WETH to the FeeCollector.
  async privacy_fork_swap(browser, env) {
    const s = await ensureSession(browser, env);
    const page = s.page;
    await waitAsp(s, s.c.privacyPoolEth, 4);
    await tab(page, 'Swap');
    await selectOptionContaining(page, 'note-pick', '0.04975 ETH');
    await selectOptionContaining(page, 'swap-out', 'USDG privacy pool');
    await page.getByLabel('Amount from the note (ETH)').fill('0.01');
    await page.getByTestId('swap-price').click();
    await pfWait(async () => (await page.getByTestId('swap-min').inputValue()) !== '', 30_000, 'price quote');
    const minText = await page.getByTestId('swap-min').inputValue();
    await page.getByTestId('swap-build').click();
    await page.getByTestId('action-review').waitFor({ timeout: 60_000 });
    const sink0 = await ethBal(s.url, s.c.privacyFeeSink);
    const coll0 = await tokBal(s.url, WETH_ADDR, s.c.feeCollector);
    await proveAndWait(page, 'relayer-request');
    await page.getByTestId('action-submit').click();
    await page.getByTestId('action-done').or(page.getByTestId('action-error')).first().waitFor({ timeout: 120_000 });
    if (await page.getByTestId('action-error').count()) throw new Error(await page.getByTestId('action-error').innerText());
    const [w] = await withdrawnBy(s, s.c.privacyPoolEth, s.c.shieldedSwapAdapter);
    const evs = await decodedLogs(s.url, s.c.shieldedSwapAdapter, S.startBlock);
    const sw = evs.find((e) => e.eventName === 'ShieldedSwap');
    const spent = w.args.withdrawnValue - w.args.relayFee;
    const surcharge = feeOf(spent, BPS.swapTotal - BPS.swapAdapter);
    const adapterFee = feeOf(spent - surcharge, BPS.swapAdapter);
    const sinkGot = (await ethBal(s.url, s.c.privacyFeeSink)) - sink0;
    const collGot = (await tokBal(s.url, WETH_ADDR, s.c.feeCollector)) - coll0;
    pfExpect(sinkGot === surcharge, `20 bps surcharge at the privacy sink ${sinkGot} (want ${surcharge})`);
    pfExpect(sw && sw.args.feeAmount === adapterFee && collGot === adapterFee, `30 bps WETH to the FeeCollector ${collGot} (event ${sw?.args.feeAmount}, want ${adapterFee})`);
    s.fees.swapSurcharge = surcharge;
    s.fees.swapAdapterWeth = adapterFee;
    s.fees.depositUsdg += feeOf(sw.args.amountOut, BPS.deposit);
    await page.getByTestId('notes-refresh').click();
    await page.getByTestId('notes-incoming').getByText(/updated/).waitFor({ timeout: 60_000 });
    env.results.push({ name: 'privacy_fork_swap:detail', ok: true, note: `shielded swap 0.01 ETH → USDG pool via the relayer and the live Uniswap v3 WETH/USDG 0.05 % pool (min ${minText} USDG from the in-app quote): surcharge 20 bps = ${surcharge} wei ETH → privacy sink (exact), OmegaSwapFeeAdapter 30 bps = ${adapterFee} wei WETH → FeeCollector (exact), ${sw.args.amountOut} USDG units out into the USDG pool (pool fee ${feeOf(sw.args.amountOut, BPS.deposit)})` });
  },

  // Private bridge-out: request built and proved in the app; anvil cannot run ArbSys, so the exact relayer request is
  // executed in Foundry's EVM on the fork state (cast call --trace from the relayer's processor).
  async privacy_fork_bridge(browser, env) {
    const s = await ensureSession(browser, env);
    const page = s.page;
    await tab(page, 'Bridge out');
    await selectOptionContaining(page, 'note-pick', '0.03975 ETH');
    await page.getByLabel('Ethereum recipient').fill(PF_L1);
    await page.getByLabel('Amount (ETH)').fill('0.01');
    await page.getByTestId('tab-bridge').getByRole('button', { name: 'Build and review' }).click();
    await page.getByTestId('action-review').waitFor({ timeout: 60_000 });
    await proveAndWait(page, 'relayer-request');
    const text = await page.getByTestId('relayer-request-text').innerText();
    const body = JSON.parse(text.slice(text.indexOf('{')));
    const data = encodeFunctionData({ abi: PF_POOL, functionName: 'withdraw', args: [{ ...body.withdrawal, relayFee: BigInt(body.withdrawal.relayFee) }, body.proof.map(BigInt), body.publicSignals.map(BigInt)] });
    const tr = castTrace(s.url, body.withdrawal.processor, body.pool, data);
    pfExpect(tr.ok && /Transaction successfully executed|\[Return\]|Success/.test(tr.out), `bridge-out request runs in Foundry's EVM: ${tr.out.slice(-800)}`);
    const spent = 10n ** 16n - BigInt(body.withdrawal.relayFee);
    const margin = feeOf(spent, BPS.relayMargin);
    pfExpect(new RegExp(`${s.c.privacyFeeSink.slice(2)}::(fallback|receive)\\{value: ${margin}\\}`, 'i').test(tr.out), `RELAY_MARGIN ${margin} wei to the privacy fee sink in the trace`);
    pfExpect(new RegExp(`0x0{38}64::withdrawEth\\{value: ${spent - margin}\\}`, 'i').test(tr.out), `ArbSys.withdrawEth with ${spent - margin} wei`);
    pfExpect(new RegExp(PF_L1.slice(2), 'i').test(tr.out), 'the Ethereum recipient is in the ArbSys call');
    env.results.push({ name: 'privacy_fork_bridge:detail', ok: true, note: `bridge-out 0.01 ETH → ${PF_L1}: request built + proved in the app (relayer request, not submitted), executed in Foundry's EVM on the fork state from the relayer processor: RELAY_MARGIN 10 bps = ${margin} wei → privacy fee sink, ArbSys.withdrawEth{value: ${spent - margin}} (relay fee ${body.withdrawal.relayFee} wei)` });
  },

  // Self-relay: the relayer is unreachable (blocked), the app falls back to the user's own wallet with the warning and
  // makes the proof in the browser (processor = the wallet, relay fee 0). The write gate keeps it from being sent from
  // the app today; the same request, built with the app's builders, is then sent by the synthetic wallet.
  async privacy_fork_withdraw_self(browser, env) {
    const s = await ensureSession(browser, env);
    const page = s.page;
    const { selfRelayWithdraw } = await import('./privacy-fork-node.mjs');
    s.blockRelayer = true;
    let warning;
    let gate;
    try {
      await tab(page, 'Withdraw');
      await selectOptionContaining(page, 'note-pick', '0.01995 ETH');
      await page.getByTestId('withdraw-to').fill(PF_R2);
      await page.getByLabel('Amount (ETH)').fill('0.01995');
      await page.getByTestId('withdraw-build').click();
      await page.getByTestId('action-review').waitFor({ timeout: 90_000 });
      pfExpect(await page.getByTestId('relay-mode-self').isChecked(), 'self-relay chosen when the relayer is unreachable');
      await page.getByText(/The relayer is not available right now/).waitFor();
      warning = await page.getByTestId('selfrelay-warning').innerText();
      pfExpect(/public sender/.test(warning) && /fresh address/.test(warning), `self-relay warning shown: ${warning}`);
      pfExpect(/Sent by/.test(await page.getByTestId('action-review').innerText()), 'review names the wallet as sender');
      await proveAndWait(page, 'selfrelay-request');
      gate = await expectGateOpen(page, 'self-relay');
    } finally {
      s.blockRelayer = false;
    }
    const before = await ethBal(s.url, PF_R2);
    const r = await selfRelayWithdraw(s.url, { from: PF_USER, note: s.notes.B, recipient: PF_R2, amount: 19_950_000_000_000_000n, relayerUrl: s.pf.relayer.url, keysDir: s.pf.keys.dir, manifest: JSON.parse(readFileSync(path.join(s.pf.keys.dir, 'manifest.json'), 'utf8')), fromBlock: S.startBlock, poolInfo: POOL_INFO(s.c.privacyPoolEth, NATIVE_ADDR, 'ETH', 18) });
    const [w] = await withdrawnBy(s, s.c.privacyPoolEth, PF_R2);
    pfExpect(w.args.processor.toLowerCase() === PF_USER && w.args.relayFee === 0n && w.args.newCommitment === 0n, `processor = the wallet, relay fee 0, no change (${w.args.processor}, ${w.args.relayFee})`);
    const got = (await ethBal(s.url, PF_R2)) - before;
    pfExpect(got === 19_950_000_000_000_000n, `recipient got ${got}`);
    env.results.push({ name: 'privacy_fork_withdraw_self:detail', ok: true, note: `relayer unreachable → app switched to self-relay, showed the warning ("${warning.slice(0, 80)}…") and made the proof in the browser; app send stopped by the write gate ("${gate}"); the same self-relay request (app builders: processor = wallet ${PF_USER}, relay fee 0) sent by the wallet: full 0.01995 ETH to ${PF_R2}, no change leaf, gas ${BigInt(r.gasUsed)}` });
  },

  // Emergency exit: the app makes the ragequit proof in the browser and reviews pool.ragequit (write gate closed on
  // 4663 today); the same ragequit built with the app's builders is sent by the depositor.
  async privacy_fork_ragequit(browser, env) {
    const s = await ensureSession(browser, env);
    const page = s.page;
    const { ragequitNote } = await import('./privacy-fork-node.mjs');
    await tab(page, 'Emergency exit');
    const row = page.locator('.om-row', { hasText: '0.009975 ETH' }).filter({ hasText: 'ragequit' }).first();
    await row.getByRole('button', { name: 'Exit to my address' }).click();
    const gate = await expectGateOpen(page, 'ragequit');
    const before = await ethBal(s.url, PF_USER);
    const r = await ragequitNote(s.url, { from: PF_USER, note: s.notes.C, keysDir: s.pf.keys.dir, manifest: JSON.parse(readFileSync(path.join(s.pf.keys.dir, 'manifest.json'), 'utf8')) });
    const evs = await decodedLogs(s.url, s.c.privacyPoolEth, S.startBlock);
    const rq = evs.find((e) => e.eventName === 'Ragequit');
    pfExpect(rq && rq.args.value === 9_975_000_000_000_000n && rq.args.depositor.toLowerCase() === PF_USER, `Ragequit event ${rq?.args.value}`);
    const delta = (await ethBal(s.url, PF_USER)) - before;
    env.results.push({ name: 'privacy_fork_ragequit:detail', ok: true, note: `emergency exit of the 0.01 ETH deposit: the app made the ragequit proof in the browser (ragequit_main) and reviewed pool.ragequit, then "${gate}"; the same ragequit (app builders, proof bound to the depositor) sent by the depositor: ${rq.args.value} wei back (wallet +${delta} wei after gas, gas ${BigInt(r.gasUsed)})` });
  },

  // Quantum Privacy Pool: the app proves withdraw_pq_main in the browser and signs with the note's one-time ML-DSA-65
  // key (self-relay only: the relayer does not send quantum withdrawals); write gate closed in the app on 4663 today, so
  // the same request built with the app's builders is sent by the wallet and verified on chain (PLONK + ML-DSA).
  async privacy_fork_quantum(browser, env) {
    const s = await ensureSession(browser, env);
    const page = s.page;
    const { selfRelayWithdraw, ragequitNote } = await import('./privacy-fork-node.mjs');
    await waitAsp(s, s.c.quantumPoolEth, 1);
    await tab(page, 'Withdraw');
    await selectOptionContaining(page, 'note-pick', '0.009975 ETH', 'Quantum');
    await page.getByTestId('withdraw-to').fill(PF_R3);
    await page.getByLabel('Amount (ETH)').fill('0.004');
    await page.getByTestId('withdraw-build').click();
    await page.getByTestId('action-review').waitFor({ timeout: 90_000 });
    pfExpect(await page.getByTestId('relay-mode-self').isChecked(), 'quantum: self-relay');
    pfExpect(await page.getByTestId('relay-mode-relayer').isDisabled(), 'quantum: relayer not offered');
    const t0 = Date.now();
    await proveAndWait(page, 'selfrelay-request');
    const proveMs = Date.now() - t0;
    const gate = await expectGateOpen(page, 'quantum');
    const manifest = JSON.parse(readFileSync(path.join(s.pf.keys.dir, 'manifest.json'), 'utf8'));
    const before = await ethBal(s.url, PF_R3);
    const r = await selfRelayWithdraw(s.url, { from: PF_USER, note: s.notes.Q, recipient: PF_R3, amount: 4n * 10n ** 15n, relayerUrl: s.pf.relayer.url, keysDir: s.pf.keys.dir, manifest, fromBlock: S.startBlock, poolInfo: POOL_INFO(s.c.quantumPoolEth, NATIVE_ADDR, 'ETH', 18) });
    const [w] = await withdrawnBy(s, s.c.quantumPoolEth, PF_R3);
    const got = (await ethBal(s.url, PF_R3)) - before;
    pfExpect(w && got === 4n * 10n ** 15n && w.args.newCommitment !== 0n, `quantum withdrawal paid ${got}, change ${w?.args.newCommitment}`);
    // Quantum ragequit of the USDG-free path: a second quantum deposit exits with its ML-DSA signature (no ASP).
    const { depositNote } = await import('./privacy-fork-node.mjs');
    const q2 = await depositNote(s.url, { from: PF_USER, pool: s.c.quantumPoolEth, asset: NATIVE_ADDR, amount: 2n * 10n ** 15n, quantum: true });
    s.fees.depositQuantum += q2.fee;
    const rr = await ragequitNote(s.url, { from: PF_USER, note: q2.note, keysDir: s.pf.keys.dir, manifest });
    env.results.push({ name: 'privacy_fork_quantum:detail', ok: true, note: `Quantum Privacy Pool: in the app, withdraw_pq_main proof (browser, ${Math.round(proveMs / 1000)} s incl. key download) + one-time ML-DSA-65 signature, self-relay only (relayer not offered), then "${gate}"; same request (app builders) sent by the wallet: 0.004 ETH to ${PF_R3}, PLONK + ML-DSA verified on chain (gas ${BigInt(r.gasUsed)}), change note with a fresh one-time key at leaf ${w.args.leafIndex}; quantum ragequit (ML-DSA signed, no ASP) of a second 0.002 ETH note: gas ${BigInt(rr.gasUsed)}` });
  },

  // Fees reach the FeeCollector: pool.flushFees() → privacy OmegaFeeSink, then sink.flush(asset) → FeeCollector (anyone).
  async privacy_fork_fees(browser, env) {
    const s = await ensureSession(browser, env);
    const a = s.c;
    const sinkE0 = await ethBal(s.url, a.privacyFeeSink);
    for (const p of [a.privacyPoolEth, a.quantumPoolEth, a.privacyPoolUsdg]) await send(s.url, PF_USER, p, encodeFunctionData({ abi: PF_POOL, functionName: 'flushFees' }));
    const wantEth = s.fees.depositEth + s.fees.depositQuantum;
    const sinkE = await ethBal(s.url, a.privacyFeeSink);
    pfExpect(sinkE - sinkE0 === wantEth, `pool deposit fees (ETH) at the sink ${sinkE - sinkE0} (want ${wantEth})`);
    const collE0 = await ethBal(s.url, a.feeCollector);
    const collU0 = await tokBal(s.url, USDG_ADDR, a.feeCollector);
    await send(s.url, PF_USER, a.privacyFeeSink, encodeFunctionData({ abi: PF_SINK, functionName: 'flush', args: [NATIVE_ADDR] }));
    await send(s.url, PF_USER, a.privacyFeeSink, encodeFunctionData({ abi: PF_SINK, functionName: 'flush', args: [USDG_ADDR] }));
    const collE = (await ethBal(s.url, a.feeCollector)) - collE0;
    const collU = (await tokBal(s.url, USDG_ADDR, a.feeCollector)) - collU0;
    const wantCollE = wantEth + s.fees.sendMargin + s.fees.swapSurcharge + s.sinkStart.eth;
    pfExpect(collE === wantCollE, `FeeCollector ETH +${collE} (want deposit ${wantEth} + send margin ${s.fees.sendMargin} + swap surcharge ${s.fees.swapSurcharge} = ${wantCollE})`);
    pfExpect(collU === s.fees.depositUsdg + s.sinkStart.usdg, `FeeCollector USDG +${collU} (want ${s.fees.depositUsdg})`);
    pfExpect(s.errors.length === 0, `page errors: ${s.errors}`);
    if (!env.noShots) await env.tallShot(s.page, `${env.shots}/state-privacy-fork-4663-1440.png`);
    env.results.push({ name: 'privacy_fork_fees:detail', ok: true, note: `flushFees ×3 → privacy sink → flush(ETH, USDG) → FeeCollector: ETH +${collE} wei = pool deposit fees ${wantEth} (ETH pool ${s.fees.depositEth} incl. the received note's deposit, quantum ${s.fees.depositQuantum}) + RELAY_MARGIN ${s.fees.sendMargin} + swap surcharge ${s.fees.swapSurcharge}; USDG +${collU} (deposit fees incl. the swap output); WETH ${s.fees.swapAdapterWeth} wei directly from OmegaSwapFeeAdapter (swap test). Bridge margin checked in the Foundry trace (not executed on anvil). All exact (privacy sink held ${s.sinkStart.eth} wei / ${s.sinkStart.usdg} USDG before the tests).` });
    await s.ctx.close();
  },
};

// On a failure: a screenshot and the page's visible notes next to the other E2E temp files (debugging aid).
for (const [name, fn] of Object.entries(privacyForkTests)) {
  privacyForkTests[name] = async (browser, env) => {
    try {
      return await fn(browser, env);
    } catch (e) {
      if (S.page) {
        await S.page.screenshot({ path: path.join(env.tmp, `privacy-fork-fail-${name}.png`), fullPage: true }).catch(() => undefined);
        const notes = await S.page.locator('.om-note, [role="status"]').allInnerTexts().catch(() => []);
        writeFileSync(path.join(env.tmp, `privacy-fork-fail-${name}.txt`), `${e.stack}\n\n${notes.join('\n---\n')}`);
      }
      throw e;
    }
  };
}
