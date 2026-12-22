// Deployed-contract E2E for the bridge fee wrappers (see exec-tests.mjs), on the LOCAL anvil fork of 4663:
//  1. official bridge (ETH → Ethereum) from the web app's /bridge page: one wallet request to the Omega official-bridge
//     contract (OmegaCanonicalWithdrawFeeWrapper); exactly floor(amount × BRIDGE_OFFICIAL / 10000) reaches the bridge
//     fee address, the rest goes to ArbSys (a stub on the fork: anvil has no ArbOS precompiles); then the fee address
//     is flushed into the FeeCollector (anyone may);
//  2. Across (ETH → Ethereum) through OmegaAcrossFeeWrapper into the REAL Across SpokePool on the fork, built with the
//     same @omega/chain builder the apps use: the fee reaches the bridge fee address, the net amount is deposited.
// Synthetic accounts only (anvil auto-impersonation; no key exists). Nothing is sent to a real network.
import { decodeEventLog, encodeFunctionData, keccak256, parseAbi, toHex } from 'viem';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { rpc, send, balance, call, WETH } from './omega-exec.mjs';

const USER = '0x000000000000000000000000000000000000e2ed'; // synthetic wallet
// Synthetic recipient on Ethereum. Not 0x…e2ef: that one looks like the wallet (0x…e2ed), and the bridge form now refuses
// look-alike recipients before it builds anything.
const L1_TO = '0x5e1d0c2b3a4f6e7d8c9b0a1f2e3d4c5b6a7f8e9d';
export const BRIDGE_E2E_ACCOUNTS = [USER, L1_TO];
const ARBSYS = '0x0000000000000000000000000000000000000064';
const FEE_CONFIG = parseAbi(['function feeBps(bytes32 product) view returns (uint16)']);
const SINK = parseAbi(['function flush(address asset) returns (bytes32)']);
const FEE_TAKEN = parseAbi(['event OmegaFeeTaken(bytes32 indexed product, address indexed payer, address indexed asset, uint256 grossAmount, uint256 fee, uint16 bps)']);
const ETH_WETH_L1 = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';

const expect = (c, m) => {
  if (!c) throw new Error(m);
};

async function bridge(c, url, simulateOnly = null) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('refusing a non-local RPC');
  await c.exposeFunction('__e2eRpc', async (method, params) => {
    // anvil emulates Arbitrum's ArbSys precompile at 0x…64 and rejects withdrawEth (in eth_estimateGas, eth_call and
    // transactions alike), so the official-bridge send is not executed on the fork; the test runs it in Foundry's EVM.
    if (simulateOnly && method === 'eth_sendTransaction' && String(params?.[0]?.to).toLowerCase() === simulateOnly) return { error: { code: -32603, message: 'E2E: simulated in Foundry (anvil cannot execute ArbSys)' } };
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(120_000) });
      return await r.json();
    } catch (e) {
      return { error: { code: -32603, message: `local fork: ${e.message}` } };
    }
  });
}

async function waitFor(fn, ms, what) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timeout waiting for ${what}`);
}

function feeTaken(receipt, wrapper) {
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== wrapper) continue;
    try {
      const e = decodeEventLog({ abi: FEE_TAKEN, data: l.data, topics: l.topics });
      if (e.eventName === 'OmegaFeeTaken') return e.args;
    } catch {}
  }
  return null;
}

const FLUSHED = parseAbi(['event Flushed(address indexed asset, uint256 amount, bytes32 indexed receiptId, bytes32 key)']);
const ROUTER = parseAbi(['function settle(address asset, bytes32[] keys) returns (uint256)', 'function SETTLEMENT_DELAY() view returns (uint256)', 'function splitOf(uint256 amount) pure returns (uint256 buyback, uint256 rewards, uint256 team, uint256 remainder)', 'error ExecutorNotBound()']);
const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';

async function flushInto(url, sink, collector) {
  const before = await balance(url, collector);
  const r = await send(url, USER, sink, encodeFunctionData({ abi: SINK, functionName: 'flush', args: ['0x0000000000000000000000000000000000000000'] }));
  let key = null;
  for (const l of r.logs) {
    try {
      const e = decodeEventLog({ abi: FLUSHED, data: l.data, topics: l.topics });
      if (e.eventName === 'Flushed') key = e.args.key;
    } catch {}
  }
  return { delta: (await balance(url, collector)) - before, key };
}

/**
 * The 40 / 50 / 10 split on the LIVE RevenueRouter, in an anvil snapshot (reverted afterwards, so later tests keep the
 * real clock): wait out the settlement delay and try to settle the receipt (permissionless). Before the BuybackReserve's
 * buyback executor is bound this REVERTS with ExecutorNotBound (fees stay in the FeeCollector); after, it goes through.
 * Returns the revert reason (null when it goes through) and splitOf.
 */
async function settleInSnapshot(url, c, key, amount) {
  const snap = await rpc(url, 'evm_snapshot');
  try {
    const delay = await call(url, c.revenueRouter, ROUTER, 'SETTLEMENT_DELAY');
    await rpc(url, 'evm_increaseTime', [toHex(delay + 5n)]);
    await rpc(url, 'evm_mine');
    const data = encodeFunctionData({ abi: ROUTER, functionName: 'settle', args: [NATIVE, [key]] });
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ from: USER, to: c.revenueRouter, data }, 'latest'] }) }).then((x) => x.json());
    const split = await call(url, c.revenueRouter, ROUTER, 'splitOf', [amount]);
    return { error: r.error ? String(r.error.data ?? r.error.message) : null, split };
  } finally {
    await rpc(url, 'evm_revert', [snap]);
  }
}

export const bridgeExecTests = {
  async exec_bridge_fee_wrappers(browser, { ctx, connect, fork, base, results, noShots, shots, tallShot }) {
    const url = fork.url;
    const wrapper = fork.contracts.canonicalWithdrawFeeWrapper;
    const across = fork.contracts.acrossFeeWrapper;
    const sink = fork.contracts.bridgeFeeSink;
    const collector = fork.contracts.feeCollector;
    expect(wrapper && across && sink && collector, 'fork has both bridge wrappers, the bridge fee address and the FeeCollector');
    await rpc(url, 'anvil_setBalance', [USER, toHex(5n * 10n ** 18n)]);
    const rate = Number(await call(url, fork.contracts.feeConfig, FEE_CONFIG, 'feeBps', [keccak256(new TextEncoder().encode('BRIDGE_OFFICIAL'))]));
    expect(rate > 0, `BRIDGE_OFFICIAL is charged on chain (${rate} bps)`);

    // 1. official bridge through the web app
    const { c, page, errors } = await ctx(browser, { wallet: { mode: 'rpc', rpcChainId: '0x1237', chainId: '0x1237', account: USER }, forkRpc: url });
    await bridge(c, url, wrapper);
    await page.goto(`${base}/bridge#official`);
    await connect(page);
    const sec = page.locator('section.w-sec', { hasText: 'Move ETH to Ethereum' });
    await sec.waitFor({ timeout: 30_000 });
    await sec.getByLabel(/Amount \(ETH\)/).fill('0.01');
    await sec.getByLabel(/Recipient on Ethereum/).fill(L1_TO);
    await sec.getByRole('button', { name: 'Build and review' }).click();
    await page.getByTestId('tx-flow').waitFor({ timeout: 60_000 }).catch(async (e) => {
      throw new Error(`${e.message.split('\n')[0]} · section: ${(await sec.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 600)}`);
    });
    const flowText = (await page.getByTestId('tx-flow').innerText()).replace(/\s+/g, ' ');
    expect(new RegExp(`${(rate / 100).toFixed(2)}%`).test(flowText), `review shows the live Omega fee: ${flowText.match(/Omega fee.{0,80}/i)?.[0] ?? flowText.slice(0, 300)}`);
    const checks = await page.locator('.w-checks summary, [data-testid="security-summary"] summary').first().innerText().catch(() => '');
    const m = checks.match(/(\d+)\/(\d+) (?:checks )?match/i);
    expect(m && m[1] === m[2], `every safety check matches (${checks})`);
    const amount = 10n ** 16n;
    const fee = (amount * BigInt(rate)) / 10_000n;
    await page.getByTestId('live-ack').check();
    await page.getByRole('button', { name: 'Authorize' }).click();
    await waitFor(async () => (await page.evaluate(() => window.__sentTx?.length ?? 0)) > 0, 30_000, 'wallet request');
    const sent = await page.evaluate(() => window.__sentTx);
    expect(sent.length === 1 && sent[0].to.toLowerCase() === wrapper && BigInt(sent[0].value) === amount, `one request to the official-bridge contract with 0.01 ETH: ${JSON.stringify(sent.map((x) => [x.to, x.value]))}`);
    // Run exactly that request against the fork's state in Foundry's EVM (ArbSys = the 32-byte stub set on the fork).
    const sim = spawnSync(path.join(os.homedir(), '.foundry/bin/cast'), ['call', sent[0].to, sent[0].data, '--from', USER, '--value', BigInt(sent[0].value).toString(), '--rpc-url', url, '--trace'], { encoding: 'utf8', timeout: 120_000 });
    const trace = `${sim.stdout}${sim.stderr}`;
    expect(sim.status === 0 && /Transaction successfully executed/.test(trace), `official-bridge request runs: ${trace.slice(-600)}`);
    expect(new RegExp(`${sink.slice(2)}::receivePoolFees\\{value: ${fee}\\}`, 'i').test(trace), `fee ${fee} wei to the bridge fee address in the trace`);
    expect(new RegExp(`OmegaFeeTaken\\(.*fee: ${fee} .*bps: ${rate}\\)`).test(trace), 'OmegaFeeTaken event with the live rate');
    expect(new RegExp(`0x0{38}64::withdrawEth\\{value: ${amount - fee}\\}`, 'i').test(trace), `the rest (${amount - fee} wei) to ArbSys.withdrawEth`);
    if (!noShots) await tallShot(page, `${shots}/state-bridge-official-omega-fork-1440.png`);
    expect(errors.length === 0, `page errors: ${errors}`);
    await c.close();

    // 2. Across through the Omega Across contract into the real SpokePool (fork), built by @omega/chain.
    const chain = await import('../../../packages/chain/src/index.ts');
    const acrossRate = Number(await call(url, fork.contracts.feeConfig, FEE_CONFIG, 'feeBps', [keccak256(new TextEncoder().encode('BRIDGE_ACROSS'))]));
    const blk = await rpc(url, 'eth_getBlockByNumber', ['latest', false]);
    const now = Number(blk.timestamp);
    const gross = 2n * 10n ** 16n;
    const aFee = (gross * BigInt(acrossRate)) / 10_000n;
    const dep = chain.buildAcrossDepositViaOmega(4663, across, { recipient: L1_TO, inputToken: WETH, outputToken: ETH_WETH_L1, inputAmount: gross, outputAmount: ((gross - aFee) * 99n) / 100n, destinationChainId: 1, exclusiveRelayer: '0x0000000000000000000000000000000000000000', quoteTimestamp: now, fillDeadline: now + 3600, exclusivityDeadline: 0 }, true, acrossRate, BigInt(now + 600));
    const sinkA0 = await balance(url, sink);
    const r = await send(url, USER, dep.to, dep.data, dep.value);
    const evA = feeTaken(r, across);
    expect(evA && evA.fee === aFee, `Across: OmegaFeeTaken ${evA?.fee} (want ${aFee})`);
    expect((await balance(url, sink)) - sinkA0 === aFee, 'Across fee at the bridge fee address');
    const spoke = (await call(url, across, chain.OMEGA_ACROSS_FEE_WRAPPER_ABI, 'SPOKE_POOL')).toLowerCase();
    expect(r.logs.some((l) => l.address.toLowerCase() === spoke), `the real Across SpokePool ${spoke} logged the deposit`);

    // 3. Everything at the bridge fee address goes into the FeeCollector.
    const { delta: flushed, key } = await flushInto(url, sink, collector);
    // The fork carries the live bridge fee address, which already holds real fees from mainnet: the flush moves those
    // plus the Across fee.
    expect(flushed === sinkA0 + aFee, `FeeCollector received ${flushed} wei (the Across fee ${aFee} + ${sinkA0} already at the bridge fee address)`);
    expect(key, 'Flushed event carries the FeeCollector receipt key');
    const st = await settleInSnapshot(url, fork.contracts, key, flushed);
    const notBound = '0x' + keccak256(new TextEncoder().encode('ExecutorNotBound()')).slice(2, 10);
    // Before the $LOCK buyback executor is bound, settle reverts with ExecutorNotBound; once it is bound (as on the
    // fork of 2026-12-22), settle goes through. Any other revert is a failure.
    expect(st.error === null || st.error.includes(notBound), `settle either goes through (executor bound) or reverts with ExecutorNotBound: ${st.error}`);
    const settleNote = st.error === null ? 'RevenueRouter.settle (snapshot, after the 1 h delay) goes through: the buyback executor is bound' : 'RevenueRouter.settle (snapshot, after the 1 h delay) reverts ExecutorNotBound (fees stay in the FeeCollector until the $LOCK buyback executor is bound)';
    const [toBuyback, toRewards, toTeam] = st.split;
    expect(toBuyback === (flushed * 4000n) / 10_000n && toRewards === (flushed * 5000n) / 10_000n && toTeam === (flushed * 1000n) / 10_000n, `splitOf 40/50/10: ${toBuyback}/${toRewards}/${toTeam} of ${flushed}`);
    results.push({ name: 'exec_bridge_fee_wrappers:detail', ok: true, note: `official bridge from /bridge: 0.01 ETH → wrapper ${wrapper} (request built by the app, executed in Foundry's EVM on the fork state: anvil cannot run ArbSys), Omega fee ${rate} bps = ${fee} wei → bridge fee sink ${sink}, ${amount - fee} wei to ArbSys.withdrawEth, checks ${checks}; Across: 0.02 ETH → wrapper ${across} → SpokePool ${spoke}, fee ${acrossRate} bps = ${aFee} wei; flush → FeeCollector +${flushed} wei; ${settleNote}; splitOf(${flushed}) = ${toBuyback}/${toRewards}/${toTeam}` });
  },
};
