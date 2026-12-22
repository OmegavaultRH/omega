// Swaps on Base through Omega's swap contract, end to end on a LOCAL fork of Base (docs/multichain/base-swaps-plan.md).
// LOCAL ONLY:
//  * starts its own anvil on a free 127.0.0.1 port, forked from Base's public RPC (read only), chain 8453, with
//    --auto-impersonate so a SYNTHETIC deployer and a SYNTHETIC user can send (no key exists);
//  * by default uses the REAL Base deployment (packages/chain/src/deployments.8453.ts, from contracts/deployments/8453):
//    the live OmegaSwapRouter and payments fee sink, as they are on Base at the fork block; the app is built with that
//    same file (`vite build --mode forkdeployed`), so it is the production wiring;
//  * with OMEGA_E2E_BASE_FRESH_DEPLOY=1 instead (rehearsal): gives a synthetic Base Safe placeholder code on the fork and
//    deploys the Base contracts with the real script (contracts/script/deploy/DeployOmegaBase.s.sol; forge --unlocked
//    --broadcast to the LOCAL anvil only; broadcast/ and cache/ records go to a temporary directory), then writes a
//    deployments.8453.ts-shaped file and builds the app with it;
//  * in the browser: Swap → Base → ETH → USDC and USDC → ETH, signed by the mock wallet, which forwards only to the fork.
// Robinhood Chain is a synthetic fixture (multichain.mjs). Nothing is sent to a real network.
import { spawn, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, cpSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, getAddress, keccak256, toHex } from 'viem';
import { DEPLOYMENTS_FORMAT, deploymentsTsSource } from '../../../packages/chain/src/deployPlan.ts';
import { freePort } from './deploy-admin.mjs';
import { RH_RPC, serve } from './multichain.mjs';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const CONTRACTS = fileURLToPath(new URL('../../../contracts/', import.meta.url));
const WEB = fileURLToPath(new URL('../', import.meta.url));
const DEPLOY_PLAN_TS = fileURLToPath(new URL('../../../packages/chain/src/deployPlan.ts', import.meta.url));
const REAL_DEPLOYMENTS_TS = fileURLToPath(new URL('../../../packages/chain/src/deployments.8453.ts', import.meta.url));
const FOUNDRY = path.join(os.homedir(), '.foundry/bin');
const BASE_RPC = 'https://mainnet.base.org';
const DEPLOYER = '0xde91000000000000000000000000000000e2e8b1'; // synthetic, no key
const SAFE = '0xde91000000000000000000000000000000e2eb51'; // synthetic stand-in for the Base Safe
const USER = '0x000000000000000000000000000000000000e2b5'; // synthetic, no key
const WETH = '0x4200000000000000000000000000000000000006';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const ETH = 10n ** 18n;

async function rpc(url, method, params = []) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('refusing a non-local RPC');
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(120_000) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

const run = (cmd, args, opts) =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
  });

const balanceOf = async (url, token, who) => BigInt(await rpc(url, 'eth_call', [{ to: token, data: '0x70a08231' + who.slice(2).toLowerCase().padStart(64, '0') }, 'latest']));
const allowance = async (url, token, owner, spender) => BigInt(await rpc(url, 'eth_call', [{ to: token, data: '0xdd62ed3e' + owner.slice(2).toLowerCase().padStart(64, '0') + spender.slice(2).toLowerCase().padStart(64, '0') }, 'latest']));
const ethOf = async (url, who) => BigInt(await rpc(url, 'eth_getBalance', [who, 'latest']));

/** Fork of Base with the Omega Base contracts (the real deployment, or a fresh one), and a deployments.8453.ts-shaped file. */
async function startBaseSwapFork({ procs, tmp, log }) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(path.join(FOUNDRY, 'anvil'), ['--fork-url', BASE_RPC, ...forkBlockArgs(8453, BASE_RPC), '--chain-id', '8453', '--port', String(port), '--host', '127.0.0.1', '--auto-impersonate', '--silent'], { stdio: 'ignore' });
  procs.push(proc);
  for (let i = 0; i < 150; i++) {
    try {
      if ((await rpc(url, 'eth_chainId')) === '0x2105') break;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
    if (proc.exitCode !== null) throw new Error('Base fork anvil exited (is the public Base RPC reachable?)');
  }
  if (Number(await rpc(url, 'eth_chainId')) !== 8453) throw new Error('local fork is not chain 8453');
  if (!/^anvil/i.test(await rpc(url, 'web3_clientVersion'))) throw new Error('not an anvil node');
  log(`Base fork anvil pid ${proc.pid} on ${url}, block ${Number(await rpc(url, 'eth_blockNumber'))}`);

  let contracts;
  let deploymentsTs;
  if (process.env.OMEGA_E2E_BASE_FRESH_DEPLOY === '1') ({ contracts, deploymentsTs } = await deployFresh(url, port, tmp, log));
  else {
    // The real Base deployment: its contracts must be on the fork (they are on Base), or the fork block is too old.
    const { DEPLOYMENTS_8453 } = await import('../../../packages/chain/src/deployments.8453.ts');
    if (!DEPLOYMENTS_8453) throw new Error('no Base deployment in packages/chain/src/deployments.8453.ts (set OMEGA_E2E_BASE_FRESH_DEPLOY=1 to deploy on the fork)');
    contracts = DEPLOYMENTS_8453.contracts;
    for (const k of ['swapRouter', 'paymentsFeeSink', 'feeConfig']) if ((await rpc(url, 'eth_getCode', [contracts[k], 'latest'])).length <= 2) throw new Error(`real Base ${k} ${contracts[k]} has no code on the fork`);
    deploymentsTs = REAL_DEPLOYMENTS_TS;
    log(`real Base deployment: swapRouter ${contracts.swapRouter}, payments sink ${contracts.paymentsFeeSink}`);
  }
  // A Uniswap v4 pool that cannot fill these amounts on Base (its quote reverts at once on the public RPC, read only)
  // makes the same quote on the fork walk the pool's empty tick bitmap one remote storage read at a time, for many
  // minutes. Such pools are set to "not initialized" on the LOCAL fork only, so the route search skips them, as the
  // real quote would. Pools that can fill are left as they are.
  const skipped = await skipV4Pools(url, [[WETH, USDC], [USDC, WETH]]);
  log(`v4 pools switched off on the fork (v3 and v2 carry the swaps): ${skipped.join(', ')}`);
  // Warm the fork's state cache with the reads the swap page makes (route search, average-price check), so the browser
  // does not wait on the public RPC. Read-only.
  const t1 = Date.now();
  const chain = await import('../../../packages/chain/src/index.ts');
  const rc = chain.createReadClient(8453, { rpcUrl: url, timeoutMs: 180_000, retryCount: 0 });
  for (const [a, b, amt] of [[WETH, USDC, ETH / 100n], [USDC, WETH, 20_000_000n]]) await chain.quoteAnyTokenRoute(rc, { tokenIn: a, tokenOut: b, amountIn: amt, slippageBps: 50, feeBps: 30 }).catch((e) => log(`warm-up ${a.slice(0, 6)}→${b.slice(0, 6)} failed: ${e.message}`));
  const hops = [];
  for (const fee of [100, 500, 3000, 10000]) hops.push(...(await chain.v3HopsFromPath(rc, { tokens: [WETH, USDC], fees: [fee] }).catch(() => [])));
  await chain.checkHopsTwap(rc, hops).catch(() => undefined);
  log(`warmed route reads in ${Math.round((Date.now() - t1) / 1000)} s`);
  return { url, port, contracts: Object.fromEntries(Object.entries(contracts).map(([k, v]) => [k, v.toLowerCase()])), deploymentsTs };
}

/** Rehearsal: deploy the Base contracts on the LOCAL fork with DeployOmegaBase and a synthetic deployer and Safe. */
async function deployFresh(url, port, tmp, log) {
  // Config: the real Base config with a synthetic deployer and Base Safe (code on the fork only), output in a scratch dir.
  const rel = `deployments/e2e-base-swap-${port}`;
  const work = path.join(CONTRACTS, rel);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const cfg = JSON.parse(readFileSync(path.join(CONTRACTS, 'deploy/base.config.json'), 'utf8'));
  cfg._comment = 'GENERATED by apps/web/e2e/base-swap-fork.mjs: synthetic deployer and Base Safe, LOCAL fork only.';
  cfg.deployer = DEPLOYER;
  cfg.roles.admin = SAFE;
  cfg.output = `${rel}/omega.json`;
  writeFileSync(path.join(work, 'config.json'), JSON.stringify(cfg, null, 2));
  await rpc(url, 'anvil_setCode', [SAFE, '0x00']);
  await rpc(url, 'anvil_setBalance', [DEPLOYER, toHex(5n * ETH)]);

  const ftmp = path.join(tmp, `forge-base-${port}`);
  mkdirSync(path.join(ftmp, 'cache'), { recursive: true });
  if (existsSync(path.join(CONTRACTS, 'cache/solidity-files-cache.json'))) cpSync(path.join(CONTRACTS, 'cache/solidity-files-cache.json'), path.join(ftmp, 'cache/solidity-files-cache.json'));
  const env = { ...process.env, PATH: `${FOUNDRY}:${process.env.PATH}`, FOUNDRY_BROADCAST: path.join(ftmp, 'broadcast'), FOUNDRY_CACHE_PATH: path.join(ftmp, 'cache'), OMEGA_DEPLOY_CONFIG: `${rel}/config.json` };
  const t0 = Date.now();
  const r = await run(path.join(FOUNDRY, 'forge'), ['script', 'script/deploy/DeployOmegaBase.s.sol', '--rpc-url', url, '--sender', DEPLOYER, '--unlocked', '--broadcast', '--slow'], { cwd: CONTRACTS, env });
  writeFileSync(path.join(tmp, `deploy-base-${port}.log`), r.out);
  if (r.code !== 0) {
    rmSync(work, { recursive: true, force: true });
    throw new Error(`DeployOmegaBase failed (log ${path.join(tmp, `deploy-base-${port}.log`)}): ${r.out.slice(-1200)}`);
  }
  const dep = JSON.parse(readFileSync(path.join(work, 'omega.json'), 'utf8'));
  rmSync(work, { recursive: true, force: true });
  log(`deployed the Base contracts in ${Math.round((Date.now() - t0) / 1000)} s: swapRouter ${dep.swapRouter}, payments sink ${dep.paymentsFeeSink}`);

  const contracts = {};
  for (const [k, v] of Object.entries(dep)) if (k !== 'deployer' && typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v)) contracts[k] = getAddress(v);
  const file = {
    format: DEPLOYMENTS_FORMAT,
    chainId: 8453,
    deployer: getAddress(DEPLOYER),
    planHash: keccak256(new TextEncoder().encode(JSON.stringify(contracts))),
    configSha256: `0x${createHash('sha256').update(JSON.stringify(cfg)).digest('hex')}`,
    deployedAt: new Date().toISOString(),
    contracts,
    transactions: [],
  };
  const src = deploymentsTsSource(file).replace("from './deployPlan.ts'", `from '${DEPLOY_PLAN_TS}'`).replace('// GENERATED', '// E2E ONLY (local anvil fork of Base, apps/web/e2e/base-swap-fork.mjs). GENERATED');
  const deploymentsTs = path.join(tmp, `deployments.8453.fork-${port}.ts`);
  writeFileSync(deploymentsTs, src);
  return { contracts, deploymentsTs };
}

const V4_POOL_MANAGER = '0x498581ff718922c3f8e6a244956af099b2652b2b';
const V4_POOLS_SLOT = 6n; // PoolManager `_pools` mapping (v4-core StateLibrary.POOLS_SLOT)
const V4_PARAMS = [[100, 1], [500, 10], [3000, 60], [10000, 200]];

/**
 * Switch off the hookless v4 pools of the pairs (ETH or WETH side) on the LOCAL fork by zeroing their slot0, so the route
 * search skips them. A v4 quote on a fork walks the pool's tick bitmap one remote read at a time, and for the narrow
 * tick-spacing pools that takes minutes; which pools are slow changes from block to block, so all of them go. The v4
 * leg of the Omega router on Base is covered by the forge fork test (OmegaSwapRouterBaseFork.t.sol).
 */
async function skipV4Pools(url, pairs) {
  const ZERO = '0x0000000000000000000000000000000000000000';
  const name = (t) => (t === ZERO ? 'ETH' : t === WETH ? 'WETH' : 'USDC');
  const out = [];
  for (const [a, b] of pairs) {
    for (const x of a === WETH ? [ZERO, WETH] : [a]) {
      for (const y of b === WETH ? [ZERO, WETH] : [b]) {
        for (const [fee, tickSpacing] of V4_PARAMS) {
          const [c0, c1] = BigInt(x) < BigInt(y) ? [x, y] : [y, x];
          const key = { currency0: getAddress(c0), currency1: getAddress(c1), fee, tickSpacing, hooks: ZERO };
          const id = keccak256(encodeAbiParameters([{ type: 'tuple', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] }], [key]));
          const slot = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [id, V4_POOLS_SLOT]));
          await rpc(url, 'anvil_setStorageAt', [V4_POOL_MANAGER, slot, toHex(0n, { size: 32 })]);
          out.push(`${name(c0)}/${name(c1)} ${fee / 10_000}%`);
        }
      }
    }
  }
  return [...new Set(out)];
}

/** The latest receipt of a transaction from `from` to `to` after block `after` (scans the fork's last blocks). */
async function receiptTo(url, from, to, after, ms = 90_000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const head = Number(await rpc(url, 'eth_blockNumber'));
    for (let b = head; b > after; b--) {
      const blk = await rpc(url, 'eth_getBlockByNumber', [toHex(b), true]);
      for (const tx of [...(blk?.transactions ?? [])].reverse()) {
        if (tx.from.toLowerCase() === from.toLowerCase() && tx.to?.toLowerCase() === to.toLowerCase()) return rpc(url, 'eth_getTransactionReceipt', [tx.hash]);
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`no transaction from ${from} to ${to} after block ${after}`);
}

export function baseSwapForkTests({ ctx, expect, SHOTS, noShots, procs, tmp, port }) {
  return {
    async multichain_base_swap_fork(browser) {
      const log = (m) => console.log('base swap fork:', m);
      const fork = await startBaseSwapFork({ procs, tmp, log });
      const router = fork.contracts.swapRouter;
      const sink = fork.contracts.paymentsFeeSink;
      // The app with the Base deployments file it runs on (the real one, or the fork deployment's in a rehearsal).
      const dist = `${tmp}/base-swap-dist-${port}`;
      execSync(`npx vite build --mode forkdeployed --outDir ${dist} --emptyOutDir`, { cwd: WEB, stdio: 'ignore', env: { ...process.env, OMEGA_E2E_DEPLOYMENTS_8453: fork.deploymentsTs } });
      const preview = spawn('npx', ['vite', 'preview', '--port', String(port), '--strictPort', '--host', '127.0.0.1', '--outDir', dist, '--bypass-lock'], { cwd: WEB, stdio: 'ignore' });
      procs.push(preview);
      const web = `http://127.0.0.1:${port}`;
      for (let i = 0; i < 150; i++) {
        try {
          if ((await fetch(`${web}/`)).ok) break;
        } catch {}
        await new Promise((r) => setTimeout(r, 200));
      }

      // Disposable funds for the synthetic user on the fork: 1 ETH and 100 USDC (FiatToken v2.2 balances: mapping slot 9).
      await rpc(fork.url, 'anvil_setBalance', [USER, toHex(ETH)]);
      const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [USER, 9n]));
      await rpc(fork.url, 'anvil_setStorageAt', [USDC, slot, toHex(100_000_000n, { size: 32 })]);
      expect((await balanceOf(fork.url, USDC, USER)) === 100_000_000n, 'fork user holds 100 USDC');

      const state = { calls: [], sends: [], baseDown: false, balances: { 4663: {} } };
      const { c, page, errors } = await ctx(browser, { wallet: { mode: 'rpc', rpcChainId: '0x2105', chainId: '0x2105', account: USER }, reducedMotion: true });
      try {
        await c.exposeFunction('__e2eRpc', async (method, params) => {
          try {
            return { result: await rpc(fork.url, method, params) };
          } catch (e) {
            return { error: { code: -32603, message: e.message } };
          }
        });
        await serve(c, RH_RPC, 4663, state);
        // Base reads go to the local fork.
        await c.route(`${BASE_RPC}/**`, async (route) => {
          if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
          const body = route.request().postData() ?? '';
          if (/eth_sendRawTransaction|eth_sendTransaction/.test(body)) return route.abort();
          try {
            const r = await fetch(fork.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(120_000) });
            return await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await r.text() });
          } catch {
            return route.abort().catch(() => undefined);
          }
        });

        await page.goto(`${web}/swap`);
        await page.getByRole('button', { name: 'Connect wallet' }).first().click();
        await page.getByRole('button', { name: /Mock Wallet \(E2E\)/ }).click();
        await page.getByLabel('Connected wallet').waitFor();
        await page.getByRole('group', { name: 'Network to swap on' }).getByRole('button', { name: 'Base' }).click();
        await page.getByTestId('swap-in').waitFor();
        expect((await page.getByTestId('swap-in').innerText()).includes('ETH') && (await page.getByTestId('swap-out').innerText()).includes('USDC'), 'Base pair defaults to ETH → USDC');

        const swapOnce = async (amountText, label) => {
          await page.getByLabel(/You pay/).fill(amountText);
          await page.locator('[data-route-mode="omega"]').waitFor({ timeout: 180_000 }).catch(async () => {
            throw new Error(`${label}: no Omega price: ${(await page.locator('main').innerText()).replace(/\s+/g, ' ').slice(-500)}`);
          });
          const receiptText = (await page.locator('[data-route-mode="omega"]').innerText()).replace(/\s+/g, ' ');
          expect(/Omega fee 0\.30%/.test(receiptText), `${label}: Omega fee 0.30% shown (${receiptText.slice(0, 300)})`);
          const before = Number(await rpc(fork.url, 'eth_blockNumber'));
          await page.getByTestId('swap-review-btn').click();
          await page.getByTestId('tx-confirmed').waitFor({ timeout: 180_000 }).catch(async () => {
            const sent = await page.evaluate(() => window.__sentTx.map((t) => JSON.stringify({ ...t, data: String(t.data).slice(0, 10) }))).catch(() => []);
            const head = Number(await rpc(fork.url, 'eth_blockNumber'));
            const mined = [];
            for (let b = before + 1; b <= head; b++) for (const tx of (await rpc(fork.url, 'eth_getBlockByNumber', [toHex(b), true])).transactions) mined.push(`${b}:${tx.to}:${(await rpc(fork.url, 'eth_getTransactionReceipt', [tx.hash])).status}`);
            const jobs = await page.evaluate(() => {
              try {
                return JSON.parse(localStorage.getItem('omega.web.v1.jobs') || '[]').map((x) => {
                  const j = typeof x.job === 'string' ? JSON.parse(x.job) : x.job;
                  return `${j.id}:${j.state}:${j.material?.to}:${JSON.stringify((j.history ?? j.events ?? []).slice(-4))}:${x.meta?.endedReason ?? ''}`;
                });
              } catch (e) {
                return [String(e)];
              }
            }).catch(() => []);
            const wallet = await page.evaluate(() => ({ calls: window.__walletCalls, switches: window.__chainSwitches })).catch(() => ({}));
            console.log('base swap fork: wallet', JSON.stringify(wallet).slice(0, 1500));
            throw new Error(`${label}: not confirmed: ${(await page.locator('main').innerText()).replace(/\s+/g, ' ').slice(-300)} | sent ${JSON.stringify(sent)} | mined ${JSON.stringify(mined)} | jobs ${JSON.stringify(jobs).slice(0, 1500)}`);
          });
          return { before, receiptText };
        };

        // 1. ETH → USDC, 0.01 ETH: fee 0.30% in WETH to the Base payments sink, USDC to the user, nothing left in the router.
        const amount1 = ETH / 100n;
        const usdc0 = await balanceOf(fork.url, USDC, USER);
        const sinkWeth0 = await balanceOf(fork.url, WETH, sink);
        const s1 = await swapOnce('0.01', 'ETH → USDC');
        const r1 = await receiptTo(fork.url, USER, router, s1.before);
        expect(r1.status === '0x1', 'ETH → USDC: swap succeeded on the fork');
        const sent1 = await page.evaluate(() => window.__sentTx.map((t) => ({ to: t.to, value: t.value, data: String(t.data).slice(0, 10) })));
        expect(sent1.length === 1 && sent1[0].to.toLowerCase() === router && BigInt(sent1[0].value) === amount1, `one wallet request: swap() on the Omega swap router with 0.01 ETH (${JSON.stringify(sent1)})`);
        const usdcGot = (await balanceOf(fork.url, USDC, USER)) - usdc0;
        const fee1 = (await balanceOf(fork.url, WETH, sink)) - sinkWeth0;
        expect(usdcGot > 0n, `user's USDC rose (${usdcGot})`);
        expect(fee1 === (amount1 * 30n) / 10_000n, `Base payments sink got exactly 0.30% of 0.01 ETH in WETH (${fee1})`);
        const routerLeft1 = [await ethOf(fork.url, router), await balanceOf(fork.url, WETH, router), await balanceOf(fork.url, USDC, router)];
        expect(routerLeft1.every((x) => x === 0n), `router holds nothing (ETH, WETH, USDC: ${routerLeft1})`);
        if (!noShots) await page.screenshot({ path: `${SHOTS}/multichain-base-swap-done-desktop.png` });

        // 2. USDC → ETH, 20 USDC: exact approval, then swapToEth; fee 0.30% in USDC to the sink, plain ETH to the user.
        const amount2 = 20_000_000n;
        await page.getByTestId('swap-new').click();
        // Let the cleared amount settle first: flipping while the old 0.01 is still in the debounced amount would ask for
        // a price of 10^16 USDC units, which on a fork walks every tick of the pool one remote read at a time.
        await page.waitForFunction(() => (document.querySelector('input[aria-label^="You pay"], #amount') ?? { value: '' }).value === '');
        await page.waitForTimeout(1500);
        await page.getByRole('button', { name: 'Swap direction' }).click();
        expect((await page.getByTestId('swap-in').innerText()).includes('USDC'), 'paying with USDC now');
        const eth0 = await ethOf(fork.url, USER);
        const usdcBefore2 = await balanceOf(fork.url, USDC, USER);
        const sinkUsdc0 = await balanceOf(fork.url, USDC, sink);
        const s2 = await swapOnce('20', 'USDC → ETH');
        const r2 = await receiptTo(fork.url, USER, router, s2.before);
        expect(r2.status === '0x1', 'USDC → ETH: swap succeeded on the fork');
        const sent2 = await page.evaluate(() => window.__sentTx.slice(1).map((t) => ({ to: t.to.toLowerCase(), value: t.value ?? '0x0', data: String(t.data).slice(0, 10) })));
        expect(sent2.length === 2 && sent2[0].to === USDC && sent2[0].data === '0x095ea7b3' && sent2[1].to === router && BigInt(sent2[1].value) === 0n, `two wallet requests: exact USDC approval, then the Omega swap router (${JSON.stringify(sent2)})`);
        expect(usdcBefore2 - (await balanceOf(fork.url, USDC, USER)) === amount2, 'exactly 20 USDC left the user');
        const fee2 = (await balanceOf(fork.url, USDC, sink)) - sinkUsdc0;
        expect(fee2 === (amount2 * 30n) / 10_000n, `Base payments sink got exactly 0.30% of 20 USDC (${fee2})`);
        const ethGot = (await ethOf(fork.url, USER)) - eth0;
        expect(ethGot > 0n, `user's plain ETH rose after gas (${ethGot} wei)`);
        expect((await allowance(fork.url, USDC, USER, router)) === 0n, 'the exact approval is used up (allowance back to 0)');
        const routerLeft2 = [await ethOf(fork.url, router), await balanceOf(fork.url, WETH, router), await balanceOf(fork.url, USDC, router)];
        expect(routerLeft2.every((x) => x === 0n), `router holds nothing after USDC → ETH (${routerLeft2})`);

        expect(state.sends.length === 0, 'nothing sent to the Robinhood Chain fixture');
        expect(errors.length === 0, `page errors: ${errors}`);
        console.log(`base swap fork: ETH→USDC 0.01 ETH got ${usdcGot} USDC units, sink +${fee1} WETH wei; USDC→ETH 20 USDC net ETH +${ethGot} wei after gas, sink +${fee2} USDC units; router empty`);
      } finally {
        await c.close();
        preview.kill('SIGTERM');
      }
    },
  };
}
