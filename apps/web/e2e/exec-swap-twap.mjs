// Average-price check E2E (red team round 4, §5) on the LIVE-mode fork of 4663 (omega-exec.mjs): synthetic accounts
// only, nothing sent to a real network.
//  * exec_swap_price_pushed: the swap review first shows the ETH → USDG price next to the 30-minute average with no
//    warning. Then a synthetic whale sells ETH/WETH into EVERY ETH/WETH–USDG pool (Uniswap v3 through SwapRouter02,
//    Uniswap v4 through a small test helper, fixtures/E2EV4Push.sol, compiled and deployed on the fork only), each push
//    stopped by a price limit about 4% below the deepest v3 pool's price, as someone setting up a sandwich would. The
//    same swap now shows "The price just moved against you", "Review swap" stays disabled until "Continue anyway" is
//    ticked, and the review repeats the warning. Nothing is sent by the app.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, toHex } from 'viem';
import { EXEC_USER, rpc, call, WETH, USDG } from './omega-exec.mjs';
import { openFork } from './exec-tests.mjs';

const WHALE = '0x000000000000000000000000000000000000e2a7'; // synthetic, no key
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2';
const V3_FACTORY = '0x1f7d7550b1b028f7571e69a784071f0205fd2efa';
const V2_FACTORY = '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f';
const V2 = parseAbi(['function getPair(address,address) view returns (address)', 'function getReserves() view returns (uint112, uint112, uint32)', 'function token0() view returns (address)', 'function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes data)', 'function transfer(address,uint256) returns (bool)']);
const POOL_MANAGER = '0x8366a39cc670b4001a1121b8f6a443a643e40951';
const STATE_VIEW = '0xf3334192d15450cdd385c8b70e03f9a6bd9e673b';
const ZERO = '0x0000000000000000000000000000000000000000';
const V4_TIERS = [[100, 1], [500, 10], [3000, 60], [10000, 200]];
export const TWAP_E2E_ACCOUNTS = [WHALE];

const V4 = parseAbi([
  'function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)',
  'function getLiquidity(bytes32 poolId) view returns (uint128)',
  'function push((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint160 limit, uint256 maxIn) payable',
]);
const KEY_PARAM = [{ type: 'tuple', components: [{ name: 'currency0', type: 'address' }, { name: 'currency1', type: 'address' }, { name: 'fee', type: 'uint24' }, { name: 'tickSpacing', type: 'int24' }, { name: 'hooks', type: 'address' }] }];
const poolId = (k) => keccak256(encodeAbiParameters(KEY_PARAM, [k]));

/** Compile the test-only v4 helper with the repo's Foundry (offline, solc 0.8.28) in a temp dir; returns creation code. */
function helperBytecode() {
  const dir = path.join(os.tmpdir(), `omega-e2e-v4push-${process.pid}`);
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  cpSync(fileURLToPath(new URL('./fixtures/E2EV4Push.sol', import.meta.url)), path.join(dir, 'src', 'E2EV4Push.sol'));
  writeFileSync(path.join(dir, 'foundry.toml'), "[profile.default]\nsrc='src'\nout='out'\nsolc_version='0.8.28'\noffline=true\n");
  execFileSync(path.join(os.homedir(), '.foundry', 'bin', 'forge'), ['build', '--root', dir], { stdio: 'ignore' });
  return JSON.parse(readFileSync(path.join(dir, 'out', 'E2EV4Push.sol', 'E2EV4Push.json'), 'utf8')).bytecode.object;
}

async function v4Pools(url) {
  const out = [];
  for (const c0 of [ZERO, WETH]) {
    for (const [fee, tickSpacing] of V4_TIERS) {
      const key = { currency0: c0, currency1: USDG, fee, tickSpacing, hooks: ZERO };
      const id = poolId(key);
      const liq = await call(url, STATE_VIEW, V4, 'getLiquidity', [id]).catch(() => 0n);
      if (liq === 0n) continue;
      const [sqrt, tick] = await call(url, STATE_VIEW, V4, 'getSlot0', [id]);
      out.push({ key, id, sqrt, tick: Number(tick) });
    }
  }
  return out;
}

const ABI = parseAbi([
  'function getPool(address,address,uint24) view returns (address)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16, uint8, bool)',
  'function liquidity() view returns (uint128)',
  'function observe(uint32[]) view returns (int56[] tickCumulatives, uint160[])',
  'function deposit() payable',
  'function approve(address,uint256) returns (bool)',
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
]);

/**
 * Send from an impersonated synthetic account and wait up to 4 minutes for the receipt: a push crosses many price
 * ticks whose storage the fork still has to fetch from the public RPC, which is slow (omega-exec's `send` waits 10 s).
 */
async function send(url, from, to, data, value = 0n) {
  const hash = await rpc(url, 'eth_sendTransaction', [{ from, to, data, value: toHex(value), gas: toHex(8_000_000) }]);
  const t = Date.now();
  while (Date.now() - t < 240_000) {
    const r = await rpc(url, 'eth_getTransactionReceipt', [hash]);
    if (r) {
      if (r.status !== '0x1') throw new Error(`tx to ${to} reverted`);
      return r;
    }
    await new Promise((res) => setTimeout(res, 250));
  }
  throw new Error(`no receipt after 240 s (tx to ${to})`);
}

const expect = (c, m) => {
  if (!c) throw new Error(m);
};
const log = (m) => console.log(`  · ${m}`);

async function pools(url) {
  const out = [];
  for (const fee of [100, 500, 3000, 10000]) {
    const pool = (await call(url, V3_FACTORY, ABI, 'getPool', [WETH, USDG, fee])).toLowerCase();
    if (/^0x0{40}$/.test(pool)) continue;
    if ((await call(url, pool, ABI, 'liquidity')) === 0n) continue;
    out.push({ fee, pool });
  }
  return out;
}

async function poolState(url, pool) {
  const s = await call(url, pool, ABI, 'slot0');
  let mean = null;
  try {
    const [c] = await call(url, pool, ABI, 'observe', [[1800, 0]]);
    const d = c[1] - c[0];
    mean = Number(d / 1800n) - (d < 0n && d % 1800n !== 0n ? 1 : 0);
  } catch {}
  return { tick: Number(s[1]), card: Number(s[3]), mean };
}

/** Quote ETH → USDG on /swap and return the price box text once the average-price row is filled in. */
async function quote(page, env, amount) {
  await page.goto(`${env.base}/swap`);
  // After the first visit the page reconnects the wallet by itself.
  if (!(await page.getByLabel('Connected wallet').waitFor({ timeout: 4_000 }).then(() => true, () => false))) await env.connect(page);
  await page.getByLabel(/You pay/).fill(amount);
  const box = page.getByLabel('Swap price');
  const t0 = Date.now();
  // The 30-minute average row sits under "More details" (rendered once opened): open it while waiting.
  await page.waitForFunction(() => {
    const d = document.querySelector('[aria-label="Swap price"] details.sw-more');
    if (d && !d.open) d.open = true;
    return /Average price \(30 min\)/.test(document.querySelector('[aria-label="Swap price"]')?.textContent ?? '');
  }, null, { timeout: 180_000 }).catch(async (e) => {
    const main = (await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ');
    const i = main.search(/Price/);
    throw new Error(`${e.message.split('\n')[0]} · screen: ${main.slice(Math.max(0, i), i + 900)}`);
  });
  log(`price shown after ${Math.round((Date.now() - t0) / 1000)} s`);
  return (await box.innerText()).replace(/\s+/g, ' ');
}

/** Sell ETH/WETH into every ETH/WETH–USDG pool down to the deepest v3 pool's price × 0.98² (≈ −4%). */
async function pushAll(url, ps) {
    let deepest = null;
    for (const p of ps) {
      const liq = await call(url, p.pool, ABI, 'liquidity');
      if (!deepest || liq > deepest.liq) deepest = { ...p, liq };
    }
    const [refSqrt] = await call(url, deepest.pool, ABI, 'slot0');
    const target = (refSqrt * 98n) / 100n; // price × 0.98² ≈ −4%: above the 2% WETH/USDG threshold, few ticks to cross
    await rpc(url, 'anvil_setBalance', [WHALE, toHex(1_000_000n * 10n ** 18n)]);
    await send(url, WHALE, WETH, encodeFunctionData({ abi: ABI, functionName: 'deposit' }), 100_000n * 10n ** 18n);
    await send(url, WHALE, WETH, encodeFunctionData({ abi: ABI, functionName: 'approve', args: [ROUTER, 2n ** 255n] }));
    for (const p of ps) {
      const [sqrt] = await call(url, p.pool, ABI, 'slot0');
      if (sqrt <= target) continue;
      await send(url, WHALE, ROUTER, encodeFunctionData({ abi: ABI, functionName: 'exactInputSingle', args: [{ tokenIn: WETH, tokenOut: USDG, fee: p.fee, recipient: WHALE, amountIn: 20_000n * 10n ** 18n, amountOutMinimum: 0n, sqrtPriceLimitX96: target }] }));
    }
    const v4s = await v4Pools(url);
    const hash = await rpc(url, 'eth_sendTransaction', [{ from: WHALE, data: helperBytecode() + encodeAbiParameters([{ type: 'address' }], [POOL_MANAGER]).slice(2), gas: toHex(3_000_000) }]);
    let dep = null;
    for (let i = 0; i < 600 && !dep; i++) (dep = await rpc(url, 'eth_getTransactionReceipt', [hash])) || (await new Promise((r) => setTimeout(r, 200)));
    expect(dep?.status === '0x1', 'v4 test helper deployed on the fork');
    const helper = dep.contractAddress;
    await send(url, WHALE, WETH, encodeFunctionData({ abi: ABI, functionName: 'approve', args: [helper, 2n ** 255n] }));
    for (const v of v4s) {
      if (v.sqrt <= target) continue;
      const native = v.key.currency0 === ZERO;
      await send(url, WHALE, helper, encodeFunctionData({ abi: V4, functionName: 'push', args: [v.key, target, 20_000n * 10n ** 18n] }), native ? 20_000n * 10n ** 18n : 0n);
    }
  // Uniswap v2 WETH/USDG pair: sell WETH into it until its price is ≈4% lower too (x grows by 1/√0.96 ≈ 2.06%).
  //  Otherwise the best route for a small swap is the untouched v2 pair, which has no price history to compare with.
  const pair = (await call(url, V2_FACTORY, V2, 'getPair', [WETH, USDG])).toLowerCase();
  if (!/^0x0{40}$/.test(pair) && (await call(url, pair, V2, 'token0')).toLowerCase() === WETH) {
    const [r0, r1] = await call(url, pair, V2, 'getReserves');
    const amountIn = (r0 * 21n) / 1000n;
    const out = (amountIn * 997n * r1) / (r0 * 1000n + amountIn * 997n);
    await send(url, WHALE, WETH, encodeFunctionData({ abi: V2, functionName: 'transfer', args: [pair, amountIn] }));
    await send(url, WHALE, pair, encodeFunctionData({ abi: V2, functionName: 'swap', args: [0n, out, WHALE, '0x'] }));
  }
  return { target, v4s };
}

/**
 * Run the whole push inside a snapshot and revert it: every price tick and balance slot it touches is then cached by the
 * fork while its block is fresh on the public RPC (it keeps ~12 min of state), so the real push later is fast.
 */
export async function preloadPricePush(url) {
  const snap = await rpc(url, 'evm_snapshot', []);
  const t0 = Date.now();
  await pushAll(url, await pools(url));
  if (!(await rpc(url, 'evm_revert', [snap]))) throw new Error('could not revert the preload push');
  log(`preloaded the price push in ${Math.round((Date.now() - t0) / 1000)} s, reverted`);
}

export const twapExecTests = {
  async exec_swap_price_pushed(browser, env) {
    const { fork } = env;
    const url = fork.url;
    await rpc(url, 'anvil_setBalance', [EXEC_USER, toHex(5n * 10n ** 18n)]);
    const ps = await pools(url);
    expect(ps.length > 0, 'WETH/USDG pools with liquidity on the fork');
    const before = {};
    for (const p of ps) before[p.fee] = await poolState(url, p.pool);
    log(`pools before: ${ps.map((p) => `${p.fee}: tick ${before[p.fee].tick}, 30-min mean ${before[p.fee].mean}, observations ${before[p.fee].card}`).join(' · ')}`);

    // 0. The storage the push touches was loaded at fork start (preloadPricePush, next to the route warm-up); if not, now.
    if (!fork.preloaded) await preloadPricePush(url);
    for (const p of ps) expect((await poolState(url, p.pool)).tick === before[p.fee].tick, `pool ${p.fee} at its own tick before the test`);

    // 1. Normal price: the row is shown, no warning, review allowed.
    const { c, page, errors } = await openFork(browser, env);
    const t1 = await quote(page, env, '0.01');
    const row1 = t1.match(/Average price \(30 min\)\s*([^·]*?average|Couldn’t check|Not checked[^·]*)/)?.[1] ?? '';
    expect(/average/.test(row1) && !/Moved/.test(row1), `before the push the row shows a normal price: "${row1}"`);
    const note1 = (await page.getByTestId('twap-note').count()) ? await page.getByTestId('twap-note').getAttribute('data-status') : null;
    expect(note1 === null || note1 !== 'warn', `no warning before the push (note ${note1})`);
    log(`before: "${row1}"`);

    // 2. Push: the whale sells ETH/WETH into every ETH/WETH–USDG pool (v3 and v4) down to one price limit: the deepest
    //    v3 pool's price × 0.98² (≈ −4%). Pools already below it are left alone. ETH/WETH sort before USDG, so every
    //    push is zeroForOne (price falls).
    expect(BigInt(WETH) < BigInt(USDG), 'WETH is token0');
    const { target, v4s } = await pushAll(url, ps);
    const after = {};
    for (const p of ps) after[p.fee] = await poolState(url, p.pool);
    const v4After = await v4Pools(url);
    log(`v3 pools after push: ${ps.map((p) => `${p.fee}: tick ${before[p.fee].tick} → ${after[p.fee].tick} (mean ${after[p.fee].mean})`).join(' · ')}`);
    log(`v4 pools: ${v4s.map((v, i) => `${v.key.currency0 === ZERO ? 'ETH' : 'WETH'} ${v.key.fee}: tick ${v.tick} → ${v4After.find((x) => x.id === v.id)?.tick ?? '?'}`).join(' · ')}`);

    // 3. Same swap: warning against the user, review gated until "Continue anyway", warning repeated in the review.
    const t2 = await quote(page, env, '0.01');
    const note = page.getByTestId('twap-note');
    await note.waitFor({ timeout: 30_000 });
    const status = await note.getAttribute('data-status');
    const noteText = (await note.innerText()).replace(/\s+/g, ' ');
    expect(status === 'warn' && /The price just moved against you/i.test(noteText) && /worse for you than its 30-minute average/.test(noteText), `warning shown: [${status}] ${noteText}`);
    const pct = Number(noteText.match(/is ([\d.]+)% worse/)?.[1]);
    expect(pct >= 2, `deviation shown ${pct}%`);
    const row2 = t2.match(/Average price \(30 min\)\s*(Moved: [^·]*?average)/)?.[1] ?? '';
    expect(/^Moved: [\d.]+% worse for you/.test(row2), `row: "${row2}"`);
    const btn = page.getByRole('button', { name: 'Review swap' });
    await btn.waitFor({ timeout: 30_000 });
    expect(await btn.isDisabled(), 'Review swap is disabled until the warning is confirmed');
    const why = await page.getByTestId('twap-gate-reason').innerText();
    expect(/Continue anyway/.test(why), `gate reason: ${why}`);
    await page.getByTestId('twap-ack').check();
    await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Review swap') && !b.disabled), null, { timeout: 30_000 });
    await btn.click();
    const reviewNote = page.getByTestId('twap-review-note');
    await reviewNote.waitFor({ timeout: 30_000 });
    const rv = (await reviewNote.innerText()).replace(/\s+/g, ' ');
    expect(/worse for you than its 30-minute average/.test(rv), `review repeats the warning: ${rv}`);
    const sent = await page.evaluate(() => window.__sentTx ?? []);
    expect(sent.length === 0, 'nothing was sent by the app');
    expect(errors.length === 0, `page errors: ${errors}`);
    env.results.push({
      name: 'exec_swap_price_pushed:detail',
      ok: true,
      note: `v3 WETH/USDG pools (fee: ticks before → after push, 30-min mean, observations): ${ps.map((p) => `${p.fee}: ${before[p.fee].tick} → ${after[p.fee].tick}, mean ${after[p.fee].mean}, card ${before[p.fee].card}`).join('; ')}; v4 ETH/WETH–USDG pools pushed: ${v4s.filter((v) => v.sqrt > target).length}/${v4s.length}. Before: "${row1}", no warning. After: "${row2}"; warning "${noteText.slice(0, 160)}…"; Review gated until Continue anyway; review repeats it; nothing sent`,
    });
    if (!env.noShots) await env.tallShot(page, `${env.shots}/state-swap-price-pushed-1440.png`);
    await c.close();
  },
};
