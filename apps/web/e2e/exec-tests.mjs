// E2E on a LOCAL anvil fork of Robinhood Chain (4663) with OMEGA's contracts deployed by the real deploy scripts
// (omega-exec.mjs), against a build of the app that reads that deployment (`--mode forkdeployed`). These tests check
// that money flows run THROUGH OMEGA's contracts and that the fee reaches OMEGA's FeeCollector.
// Wallet: the mock wallet in 'rpc' mode forwards reads and sends ONLY to the local fork (synthetic account, anvil
// auto-impersonation; no key exists). Nothing is sent to a real network.
import { decodeEventLog, encodeFunctionData, parseAbi, getAddress, toHex } from 'viem';
import { EXEC_USER, EXEC_XCHAIN_PEER, rpc, call, send, balance, tokenBalance, WETH, USDG } from './omega-exec.mjs';
import { vaultExecTests } from './exec-vault.mjs';
import { bridgeExecTests } from './exec-bridge.mjs';
import { lifecycleExecTests } from './exec-vault-lifecycle.mjs';
import { twapExecTests } from './exec-swap-twap.mjs';
import { builtinWalletExecTests } from './exec-builtin-wallet.mjs';

const expect = (c, m) => {
  if (!c) throw new Error(m);
};

const ADAPTER_EVENTS = parseAbi(['event UniversalSwapExecuted(bytes32 indexed quoteHash, bytes32 indexed receiptId, address indexed user, address tokenIn, address tokenOut, uint256 amountIn, address feeToken, uint256 feeAmount, uint256 amountOut, address recipient)']);
const TRANSFER = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)']);

async function bridge(c, url) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('refusing a non-local RPC');
  await c.exposeFunction('__e2eRpc', async (method, params) => {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(120_000) });
      return await r.json();
    } catch (e) {
      return { error: { code: -32603, message: `local fork: ${e.message}` } };
    }
  });
}

/** Browser context on the fork build, wallet = synthetic account forwarding only to the local fork. */
export async function openFork(browser, env, account = EXEC_USER, extra = {}) {
  const { c, page, errors, rpcMethods } = await env.ctx(browser, { wallet: { mode: 'rpc', rpcChainId: '0x1237', chainId: '0x1237', account, ...extra }, forkRpc: env.fork.url });
  await bridge(c, env.fork.url);
  return { c, page, errors, rpcMethods };
}

/** The receipt of the latest transaction the synthetic account sent to `to` (scans the last blocks of the fork). */
export async function lastReceiptTo(url, from, to, blocks = 8) {
  const head = Number(await rpc(url, 'eth_blockNumber'));
  for (let b = head; b > head - blocks; b--) {
    const blk = await rpc(url, 'eth_getBlockByNumber', [toHex(b), true]);
    for (const tx of [...(blk?.transactions ?? [])].reverse()) {
      if (tx.from.toLowerCase() === from.toLowerCase() && tx.to?.toLowerCase() === to.toLowerCase()) return rpc(url, 'eth_getTransactionReceipt', [tx.hash]);
    }
  }
  return null;
}

export async function waitFor(fn, ms = 30_000, what = 'condition') {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timeout waiting for ${what}`);
}

/** Decode the adapter's swap event and the fee transfer to the FeeCollector from a receipt. */
/**
 * The Omega swap contract the app sends swaps to on the fork, and where its fee lands: the swap router add-on and its
 * fee sink once deployed (contracts/deployments/4663/swaprouter.json), the core adapter and the FeeCollector before.
 */
export function swapContract(fork) {
  const c = fork.contracts;
  return c.swapRouter ? { adapter: c.swapRouter, collector: c.swapRouterFeeSink } : { adapter: c.universalSwapAdapter, collector: c.feeCollector };
}

export function swapFacts(receipt, adapter, collector) {
  let ev = null;
  const toCollector = [];
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() === adapter) {
      try {
        const e = decodeEventLog({ abi: ADAPTER_EVENTS, data: l.data, topics: l.topics });
        if (e.eventName === 'UniversalSwapExecuted') ev = e.args;
      } catch {}
    }
    try {
      const t = decodeEventLog({ abi: TRANSFER, data: l.data, topics: l.topics });
      if (t.args.to.toLowerCase() === collector) toCollector.push({ token: l.address.toLowerCase(), value: t.args.value });
    } catch {}
  }
  return { ev, toCollector };
}

/** Review + authorize the current step in the page; waits until the wallet request was sent and mined. */
/** One-click flows (no review screen): the wallet is asked right away; wait for the transaction on the fork. */
async function autoStep(page, url, to, label, before) {
  const r = await waitFor(async () => {
    const x = await lastReceiptTo(url, EXEC_USER, to);
    return x && Number(x.blockNumber) > before ? x : null;
  }, 30_000, `${label} mined`);
  expect(r.status === '0x1', `${label}: transaction succeeded on the fork`);
  return { receipt: r, checks: 'one click' };
}

async function authorizeStep(page, url, to, label) {
  await page.getByTestId('tx-flow').waitFor();
  const checks = await page.locator('.w-checks summary, [data-testid="security-summary"] summary').first().innerText().catch(() => '');
  const m = checks.match(/(\d+)\/(\d+) (?:checks )?match/i);
  expect(m && m[1] === m[2], `${label}: every safety check matches (${checks})`);
  await page.getByTestId('live-ack').check();
  const before = Number(await rpc(url, 'eth_blockNumber'));
  await page.getByRole('button', { name: 'Authorize' }).click();
  await page.getByTestId('tx-status').waitFor({ timeout: 30_000 });
  let r;
  try {
    r = await waitFor(async () => {
      const x = await lastReceiptTo(url, EXEC_USER, to);
      return x && Number(x.blockNumber) > before ? x : null;
    }, 30_000, `${label} mined`);
  } catch (e) {
    const status = (await page.getByTestId('tx-flow').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(-500);
    const sent = await page.evaluate(() => (window.__sentTx ?? []).map((t) => `${t.to}:${String(t.data).slice(0, 10)}`)).catch(() => []);
    throw new Error(`${e.message} | sent ${JSON.stringify(sent)} | screen: ${status}`);
  }
  expect(r.status === '0x1', `${label}: transaction succeeded on the fork`);
  return { receipt: r, checks };
}

export async function fillAmount(page, v) {
  await page.getByLabel(/You pay/).fill(v);
}

async function pickToken(page, field, query) {
  await page.getByTestId(field).click();
  const box = page.getByRole('combobox', { name: 'Search by symbol, name or address' });
  await box.waitFor();
  await box.fill(query);
  // Search results come in after a short pause; the checked token is ranked first.
  const row = page.locator('.br-tpd__row').first();
  await page.waitForFunction((q) => { const r = document.querySelector('.br-tpd__row'); return !!r && r.textContent.toUpperCase().includes(q.toUpperCase()); }, query, { timeout: 30_000 });
  await row.click();
  await box.waitFor({ state: 'detached' });
}

/** Waits for a price through the Omega swap contract and returns the price box text (route details opened). */
async function omegaPrice(page, label, details = false) {
  const receipt = page.getByLabel('Swap price');
  await page.locator('[data-route-mode="omega"]').waitFor({ timeout: 180_000 }).catch(async () => {
    throw new Error(`${label}: no price through the Omega swap contract: ${(await page.locator('main').innerText()).replace(/\s+/g, ' ').slice(-500)}`);
  });
  await receipt.getByText('Omega fee').first().waitFor({ timeout: 60_000 });
  if (details) {
    await page.evaluate(() => { const d = document.querySelector('[aria-label="Swap price"] details.sw-more'); if (d && !d.open) d.open = true; });
    await page.waitForTimeout(300);
  }
  return (await receipt.textContent()).replace(/\s+/g, ' ');
}

/** One-click swap: the Swap button asks the wallet straight away (approval first when needed); waits for the swap on the fork. */
async function swapNow(page, url, to, label) {
  const before = Number(await rpc(url, 'eth_blockNumber'));
  await page.getByTestId('swap-review-btn').click();
  const r = await waitFor(async () => {
    const x = await lastReceiptTo(url, EXEC_USER, to);
    return x && Number(x.blockNumber) > before ? x : null;
  }, 120_000, `${label} mined`).catch(async (e) => {
    const sent = await page.evaluate(() => (window.__sentTx ?? []).map((t) => `${t.to}:${String(t.data).slice(0, 10)}`)).catch(() => []);
    throw new Error(`${e.message} | sent ${JSON.stringify(sent)} | screen: ${(await page.locator('main').innerText()).replace(/\s+/g, ' ').slice(-400)}`);
  });
  expect(r.status === '0x1', `${label}: transaction succeeded on the fork`);
  return { receipt: r };
}


/** Click "Review swap"; if the 30 s price ran out meanwhile (button hidden), ask for a new price first. */
export async function reviewSwap(page) {
  const btn = page.getByRole('button', { name: 'Review swap' });
  // After an approval the review moves on to the swap step by itself; if that step's price ran out meanwhile, it
  // offers "Get a new price" instead of a Review button.
  if (!(await btn.isVisible().catch(() => false)) && (await page.getByTestId('tx-flow').count())) {
    for (let i = 0; i < 4; i++) {
      const fresh = page.getByTestId('tx-flow').last().getByRole('button', { name: 'Get a new price' });
      if (!(await fresh.isVisible().catch(() => false))) return;
      await fresh.click();
      await fresh.waitFor({ state: 'hidden', timeout: 90_000 }).catch(() => undefined);
    }
    return;
  }
  for (let i = 0; i < 3; i++) {
    if (await btn.isVisible().catch(() => false)) {
      if (await btn.isEnabled().catch(() => false)) return btn.click();
      const why = await page.getByTestId('risk-gate-reason').innerText().catch(() => '');
      await page.waitForFunction(() => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Review swap') && !b.disabled), null, { timeout: 60_000 }).catch(() => {
        throw new Error(`Review swap stays disabled: ${why || 'no risk-gate reason shown'}`);
      });
      return btn.click();
    }
    const again = page.getByLabel('Swap price').getByRole('button').first();
    if (await again.isVisible().catch(() => false)) await again.click().catch(() => undefined);
    await btn.waitFor({ timeout: 60_000 }).catch(() => undefined);
  }
  if (!(await btn.isVisible().catch(() => false))) {
    const main = (await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ');
    const i = main.search(/Price/i);
    throw new Error(`no Review swap button; screen: ${main.slice(Math.max(0, i), i + 1200)}`);
  }
  return btn.click({ timeout: 5_000 });
}

export const execTests = {
  /** ETH → USDG and USDG → WETH (exact approval) through the Omega swap contract; the fee to its fee destination. */
  async exec_swap_omega(browser, env) {
    const { fork } = env;
    const { adapter, collector } = swapContract(fork);
    await rpc(fork.url, 'anvil_setBalance', [EXEC_USER, toHex(5n * 10n ** 18n)]);
    const { c, page, errors } = await openFork(browser, env);
    await page.goto(`${env.base}/swap`);
    await env.connect(page);
    // Default pair ETH → USDG: through the Omega swap contract, with the fee from the live fee table.
    await fillAmount(page, '0.01');
    const text = await omegaPrice(page, 'ETH → USDG');
    expect(/Omega fee\s*0\.30% \(0\.00003 ETH\)/i.test(text), `fee line from the live table: ${text.slice(0, 600)}`);
    expect(/Minimum you get/i.test(text), 'shows Minimum you get');
    const usdg0 = await tokenBalance(fork.url, USDG, EXEC_USER);
    const s1 = await swapNow(page, fork.url, adapter, 'ETH → USDG');
    const sent = await page.evaluate(() => window.__sentTx);
    expect(sent.length === 1 && sent[0].to.toLowerCase() === adapter, `one request to the Omega swap contract: ${JSON.stringify(sent.map((x) => x.to))}`);
    expect(BigInt(sent[0].value) === 10n ** 16n, `value ${sent[0].value}`);
    const f1 = swapFacts(s1.receipt, adapter, collector);
    expect(f1.ev, 'UniversalSwapExecuted emitted');
    expect(f1.ev.feeToken.toLowerCase() === WETH && f1.ev.feeAmount === 3n * 10n ** 13n, `fee 0.30% of 0.01 ETH in WETH: ${f1.ev.feeAmount}`);
    expect(f1.toCollector.some((t) => t.token === WETH && t.value === f1.ev.feeAmount), `WETH fee transferred to ${collector}`);
    const usdg1 = await tokenBalance(fork.url, USDG, EXEC_USER);
    expect(usdg1 - usdg0 === f1.ev.amountOut && usdg1 > usdg0, `USDG received ${usdg1 - usdg0}`);
    if (!env.noShots) await env.tallShot(page, `${env.shots}/state-swap-omega-done-1440.png`);

    // USDG → WETH: an exact approval, then the swap; the fee taken from the input (USDG).
    await page.goto(`${env.base}/swap`);
    await pickToken(page, 'swap-in', 'USDG');
    await pickToken(page, 'swap-out', 'WETH');
    const half = (usdg1 - usdg0) / 2n;
    await fillAmount(page, (Number(half) / 1e6).toFixed(6));
    await omegaPrice(page, 'USDG → WETH');
    const amountIn = BigInt(Math.round(Number((Number(half) / 1e6).toFixed(6)) * 1e6));
    const n0 = (await page.evaluate(() => window.__sentTx)).length;
    const s2 = await swapNow(page, fork.url, adapter, 'USDG → WETH');
    const sent2 = (await page.evaluate(() => window.__sentTx)).slice(n0).map((t) => ({ to: t.to.toLowerCase(), data: String(t.data).slice(0, 10) }));
    expect(sent2.length === 2 && sent2[0].to === USDG && sent2[0].data === '0x095ea7b3' && sent2[1].to === adapter, `exact USDG approval, then the swap: ${JSON.stringify(sent2)}`);
    const f2 = swapFacts(s2.receipt, adapter, collector);
    expect(f2.ev && f2.ev.feeToken.toLowerCase() === USDG && f2.ev.amountIn === amountIn && f2.ev.feeAmount === (amountIn * 30n) / 10_000n, `USDG fee ${f2.ev?.feeAmount} on ${f2.ev?.amountIn}`);
    expect(f2.toCollector.some((t) => t.token === USDG && t.value === f2.ev.feeAmount), `USDG fee transferred to ${collector}`);
    const left = await call(fork.url, USDG, parseAbi(['function allowance(address,address) view returns (uint256)']), 'allowance', [EXEC_USER, adapter]);
    expect(left === 0n, `allowance used up exactly: ${left}`);
    expect(errors.length === 0, `page errors: ${errors}`);
    env.results.push({ name: 'exec_swap_omega:detail', ok: true, note: `fork ${fork.url}: ETH→USDG 0.01 ETH via ${adapter} (fee ${f1.ev.feeAmount} WETH → ${collector}, got ${f1.ev.amountOut} USDG); USDG→WETH ${amountIn} with exact approval (fee ${f2.ev.feeAmount} USDG, allowance back to 0)` });
    await c.close();
  },

  /** A route through a Uniswap v4 pool with an approved Pons hook (or the Pons curve venue), through the Omega swap contract. */
  async exec_swap_v4_pons(browser, env) {
    const { fork } = env;
    const { adapter, collector } = swapContract(fork);
    const token = env.fork.v4Token;
    expect(token, 'a token with an approved-hook v4 pool was found on the fork');
    await rpc(fork.url, 'anvil_setBalance', [EXEC_USER, toHex(5n * 10n ** 18n)]);
    const { c, page, errors } = await openFork(browser, env);
    await page.goto(`${env.base}/swap?in=ETH&out=${token.address}&amount=0.001`);
    await env.connect(page);
    const text = await omegaPrice(page, `ETH → ${token.symbol}`, true);
    expect(/Uniswap v4/i.test(text) || /Pons/i.test(text), `route names the v4/Pons venue: ${text.match(/Route[^·]*/i)?.[0]}`);
    expect(/Omega fee\s*0\.30% \(0\.000003 ETH\)/i.test(text), `fee line: ${text.slice(0, 500)}`);
    const risk = page.getByTestId(`risk-${token.address}`);
    await risk.waitFor({ timeout: 60_000 });
    await page.waitForFunction((a) => { const l = document.querySelector(`[data-testid="risk-${a}"]`)?.getAttribute('data-level'); return !!l && l !== 'loading'; }, token.address, { timeout: 180_000 });
    const level = await risk.getAttribute('data-level');
    expect(level !== 'blocked', `risk level ${level}`);
    if (await page.getByTestId('risk-ack').count()) await page.getByTestId('risk-ack').check();
    const bal0 = await tokenBalance(fork.url, token.address, EXEC_USER);
    const s = await swapNow(page, fork.url, adapter, `ETH → ${token.symbol}`);
    const f = swapFacts(s.receipt, adapter, collector);
    expect(f.ev && f.ev.feeToken.toLowerCase() === WETH && f.ev.feeAmount === 3n * 10n ** 12n, `fee ${f.ev?.feeAmount}`);
    expect(f.toCollector.some((t) => t.token === WETH && t.value === f.ev.feeAmount), `fee transferred to ${collector}`);
    const bal1 = await tokenBalance(fork.url, token.address, EXEC_USER);
    expect(bal1 - bal0 === f.ev.amountOut && bal1 > bal0, `received ${bal1 - bal0}`);
    expect(errors.length === 0, `page errors: ${errors}`);
    env.results.push({ name: 'exec_swap_v4_pons:detail', ok: true, note: `ETH→${token.symbol} ${token.address} on ${token.route}; fee ${f.ev.feeAmount} WETH → ${collector}; got ${f.ev.amountOut}` });
    if (!env.noShots) await env.tallShot(page, `${env.shots}/state-swap-omega-v4-1440.png`);
    await c.close();
  },
  /** HoodLock lock with the Omega fee as ONE EIP-5792 confirmation (approve → fee → lock) on the real locker (fork). */
  async exec_hoodlock_batch(browser, env) {
    const { fork } = env;
    const LOCKER = '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f';
    const sink = fork.contracts.paymentsFeeSink;
    await rpc(fork.url, 'anvil_setBalance', [EXEC_USER, toHex(5n * 10n ** 18n)]);
    await send(fork.url, EXEC_USER, WETH, encodeFunctionData({ abi: parseAbi(['function deposit() payable']), functionName: 'deposit' }), 10n ** 17n);
    const { c, page, errors } = await openFork(browser, env, EXEC_USER, { batch: true });
    await page.goto(`${env.base}/rewards`);
    await env.connect(page);
    const form = page.getByTestId('hoodlock-lock-form');
    await form.waitFor();
    await form.locator('#hl-token').fill(WETH);
    await form.getByLabel('Amount', { exact: true }).fill('0.01');
    await form.getByText(/0\.005 ETH/).first().waitFor({ timeout: 60_000 });
    const sinkW0 = await tokenBalance(fork.url, WETH, sink);
    const user0 = await tokenBalance(fork.url, WETH, EXEC_USER);
    // One click: the wallet supports atomic batches, so Lock sends approve → fee → lock as one confirmation.
    await page.getByTestId('hl-lock').click();
    await form.getByText(/Locked 0\.01 WETH/).waitFor({ timeout: 90_000 });
    const batches = await page.evaluate(() => window.__walletBatches);
    const sent = await page.evaluate(() => window.__sentTx);
    expect(batches.length === 1 && sent.length === 0, `one wallet_sendCalls, no single sends (${batches.length}/${sent.length})`);
    const calls = batches[0].calls;
    expect(batches[0].atomicRequired === true && calls.length === 3, `3 atomic calls: ${calls.map((x) => x.to).join(',')}`);
    expect(calls[0].to.toLowerCase() === WETH && calls[1].to.toLowerCase() === WETH && calls[2].to.toLowerCase() === LOCKER, 'approve → fee → lock');
    const fee = (10n ** 16n * 10n) / 10_000n;
    const sinkW1 = await tokenBalance(fork.url, WETH, sink);
    const user1 = await tokenBalance(fork.url, WETH, EXEC_USER);
    expect(sinkW1 - sinkW0 === fee, `Omega fee ${sinkW1 - sinkW0} reached the payments fee sink (want ${fee})`);
    expect(user0 - user1 === 10n ** 16n + fee, `user paid lock + fee: ${user0 - user1}`);
    expect(errors.length === 0, `page errors: ${errors}`);
    env.results.push({ name: 'exec_hoodlock_batch:detail', ok: true, note: `one wallet_sendCalls (atomicRequired) approve→fee→lock on the real HoodLock locker (fork); Omega fee ${fee} WETH to payments sink ${sink}; one-click Lock` });
    if (!env.noShots) await env.tallShot(page, `${env.shots}/state-hoodlock-batch-done-1440.png`);
    await c.close();
  },
  /** ETH 4663 → Ethereum with Omega's own bridge: open on the deployed OmegaXChainEndpointL2 (fork), fee escrowed. */
  async exec_xchain_open(browser, env) {
    const { fork } = env;
    const ep = fork.contracts.xchainEndpoint;
    expect(ep, 'xchainEndpoint deployed on the fork');
    await rpc(fork.url, 'anvil_setBalance', [EXEC_USER, toHex(5n * 10n ** 18n)]);
    const { c, page, errors } = await openFork(browser, env);
    // Ethereum side (labeled synthetic): the peer is a synthetic address with nothing deployed, so destination reads
    // answer "not filled" (all-zero fills()). Sends to Ethereum are refused.
    const l1Calls = [];
    await c.route('https://ethereum-rpc.publicnode.com/**', async (route) => {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
      let body;
      try {
        body = JSON.parse(route.request().postData() ?? 'null');
      } catch {}
      const one = (x) => {
        l1Calls.push(x.method);
        if (x.method === 'eth_sendRawTransaction' || x.method === 'eth_sendTransaction') return { jsonrpc: '2.0', id: x.id, error: { code: -32601, message: 'refused' } };
        const result = { eth_chainId: '0x1', eth_blockNumber: '0x1965a00', eth_call: `0x${'0'.repeat(256)}` }[x.method];
        return result === undefined ? { jsonrpc: '2.0', id: x.id, error: { code: -32601, message: 'not mocked' } } : { jsonrpc: '2.0', id: x.id, result };
      };
      return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)) });
    });
    await page.goto(`${env.base}/bridge`);
    await env.connect(page);
    const box = page.getByTestId('route-compare');
    await box.waitFor();
    await box.getByLabel('Amount (ETH)').fill('0.01');
    await box.getByRole('button', { name: 'Get prices' }).click();
    const row = page.getByTestId('route-omega');
    await row.waitFor({ timeout: 120_000 });
    await row.getByRole('button', { name: 'Bridge with Omega bridge' }).waitFor({ timeout: 30_000 }).catch(async () => {
      throw new Error(`Omega bridge row not offered: ${(await row.innerText()).replace(/\s+/g, ' ')}`);
    });
    const rowText = (await row.innerText()).replace(/\s+/g, ' ');
    expect(/includes Omega fee 0\.00001 ETH/.test(rowText), `Omega fee from the live table in the row: ${rowText}`);
    const bal0 = await balance(fork.url, ep);
    const before = Number(await rpc(fork.url, 'eth_blockNumber'));
    await row.getByRole('button', { name: 'Bridge with Omega bridge' }).click();
    const s = await autoStep(page, fork.url, ep, 'Omega bridge open', before);
    const sent = await page.evaluate(() => window.__sentTx);
    expect(sent.length === 1 && sent[0].to.toLowerCase() === ep && BigInt(sent[0].value) === 10n ** 16n, `one request to the endpoint with 0.01 ETH: ${JSON.stringify(sent.map((x) => [x.to, x.value]))}`);
    const OPENED = parseAbi(['event IntentOpened(bytes32 indexed intentId, address indexed depositor, uint256 indexed dstChainId, (uint256 srcChainId, address srcEndpoint, uint256 dstChainId, address dstEndpoint, uint256 nonce, address depositor, address inputAsset, uint256 inputAmount, uint256 feeAmount, address outputAsset, uint256 outputAmount, address recipient, uint64 fillDeadline) intent)']);
    let ev = null;
    for (const l of s.receipt.logs) {
      if (l.address.toLowerCase() !== ep) continue;
      try {
        const e = decodeEventLog({ abi: OPENED, data: l.data, topics: l.topics });
        if (e.eventName === 'IntentOpened') ev = e.args;
      } catch {}
    }
    expect(ev, 'IntentOpened emitted by the endpoint');
    const it = ev.intent;
    expect(it.depositor.toLowerCase() === EXEC_USER && it.recipient.toLowerCase() === EXEC_USER, 'depositor and recipient = the user');
    expect(it.dstChainId === 1n && it.dstEndpoint.toLowerCase() === EXEC_XCHAIN_PEER, `destination = Ethereum peer ${it.dstEndpoint}`);
    expect(it.feeAmount === 10n ** 13n && it.inputAmount === 10n ** 16n - 10n ** 13n, `fee 0.10% escrowed: ${it.feeAmount} / ${it.inputAmount}`);
    const ESC = parseAbi(['function escrows(bytes32) view returns (uint8 status, address depositor, address asset, uint64 refundableAt, uint128 amount, uint128 fee)']);
    const esc = await call(fork.url, ep, ESC, 'escrows', [ev.intentId]);
    expect(esc[0] === 1 && esc[4] === it.inputAmount && esc[5] === it.feeAmount, `escrow open with amount + fee: ${esc}`);
    const bal1 = await balance(fork.url, ep);
    expect(bal1 - bal0 === 10n ** 16n, `endpoint holds the 0.01 ETH: ${bal1 - bal0}`);
    // Tracker: close the review, the transfer is listed and read from both chains.
    await page.goto(`${env.base}/bridge#official`);
    const state = page.getByTestId('xchain-state').first();
    await page.waitForFunction(() => /Waiting for a relayer/.test(document.querySelector('[data-testid="xchain-state"]')?.textContent ?? ''), null, { timeout: 60_000 }).catch(async () => {
      throw new Error(`tracker: ${(await state.innerText().catch(() => 'not shown')).slice(0, 300)}`);
    });
    expect(l1Calls.includes('eth_call'), 'destination fill status read on Ethereum (synthetic)');
    expect(errors.length === 0, `page errors: ${errors}`);
    env.results.push({ name: 'exec_xchain_open:detail', ok: true, note: `0.01 ETH → OmegaXChainEndpointL2 ${ep} (fork; peer ${EXEC_XCHAIN_PEER} synthetic); intent ${ev.intentId}; fee ${it.feeAmount} wei escrowed (BRIDGE_XCHAIN 0.10%); escrow open; tracker "Waiting for a relayer"; checks ${s.checks}` });
    if (!env.noShots) await env.tallShot(page, `${env.shots}/state-xchain-open-1440.png`);
    await c.close();
  },
  ...vaultExecTests,
  ...bridgeExecTests,
  ...lifecycleExecTests,
  ...twapExecTests,
  ...builtinWalletExecTests,
};
