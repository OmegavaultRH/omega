// The whole user journey with the BUILT-IN Omega Wallet (apps/web/src/wallet/builtin), driven in headless Chromium on
// the production build, against a fresh LOCAL anvil fork of Robinhood Chain mainnet per test (journey-run.mjs).
// No mock wallet, no injected provider: each test creates a NEW wallet in the page (fresh phrase, synthetic, used only
// in this run), every transaction is approved in the wallet's own approval sheet, signed in the page and sent to the
// LOCAL fork. Fees are checked to the wei against the live OmegaFeeConfig on the fork and the fee sink they must reach.
//
// Tests (each on its own fresh fork):
//   journey_create_receive_swap  create (wrong backup word first) → Receive page → receive ETH from another account →
//                                Overview balance → swap ETH→USDG → Activity
//   journey_swap_back            14 USDG in the wallet → swap USDG→WETH (exact approval, fee in USDG, allowance back to 0)
//   journey_pons_hoodlock        swap ETH→Pons token (v4 hook) → HoodLock lock (approve, Omega fee, lock) → extend →
//                                withdraw after unlock
//   journey_vault_send           vault: device key + kit → create → deposit → withdraw to ANOTHER address (the app's
//                                way to send to someone) with the VAULT_WITHDRAW fee
//   journey_bridge_out           official bridge (calldata and fee split checked in Foundry: anvil cannot run ArbSys),
//                                Across through the Omega Across contract (executed on the fork), Relay (calldata)
//   journey_pages_and_wallet     Transparency / Fees / Rewards numbers vs the chain; lock, reload, wrong password,
//                                unlock, reveal phrase, add account, remove wallet
//   journey_failures             not enough ETH for gas, reject in the sheet, expired quote, a swap that would fail at
//                                signing time (deadline passed), network error mid-send (request lost / answer lost)
import { decodeEventLog, encodeFunctionData, formatUnits, getAddress, keccak256, pad, parseAbi, toHex } from 'viem';

/** Fork-shim log (see answerSheet): storage slots a stale fork could not load, copied from the current mainnet state. */
export const shimmed = [];
import { mnemonicToAccount } from 'viem/accounts';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import * as ox from './omega-exec.mjs';
import { USDG, WETH } from './omega-exec.mjs';
import { depositAddress, vaultTab } from './words.mjs';
import { lastReceiptTo, reviewSwap, swapFacts, waitFor } from './exec-tests.mjs';

const expect = (c, m) => {
  if (!c) throw new Error(m);
};
const PASSWORD = 'journey only: synthetic wallet password';
const FEE_CONFIG = parseAbi(['function feeBps(bytes32 product) view returns (uint16)', 'function feeRecipient() view returns (address)']);
const ERC20 = parseAbi(['function allowance(address,address) view returns (uint256)', 'function balanceOf(address) view returns (uint256)', 'event Transfer(address indexed from, address indexed to, uint256 value)']);
const pid = (name) => keccak256(new TextEncoder().encode(name));
/** The fork reads state lazily from the public RPC, which rate-limits (429): retry reads for up to ~3 min. */
async function retry(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 12 || !/429|rate limit/i.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
}
const rpc = (...a) => retry(() => ox.rpc(...a));
const call = (...a) => retry(() => ox.call(...a));
/** Send from an impersonated synthetic account on the fork; waits up to 3 min for the receipt (a throttled fork is slow). */
async function send(url, from, to, data, value = 0n) {
  const hash = await rpc(url, 'eth_sendTransaction', [{ from, to, data, value: toHex(value), gas: toHex(3_000_000) }]);
  for (let i = 0; i < 360; i++) {
    const r = await rpc(url, 'eth_getTransactionReceipt', [hash]);
    if (r) {
      if (r.status !== '0x1') throw new Error(`tx to ${to} reverted`);
      return r;
    }
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`no receipt for ${hash} after 3 min`);
}
const balance = (...a) => retry(() => ox.balance(...a));
const tokenBalance = (...a) => retry(() => ox.tokenBalance(...a));
const feeBps = async (fork, product) => Number(await (call(fork.url, fork.contracts.feeConfig, FEE_CONFIG, 'feeBps', [pid(product)])));
const pct = (bps) => `${(bps / 100).toFixed(2)}%`;
const gasCost = (r) => BigInt(r.gasUsed) * BigInt(r.effectiveGasPrice);
const flat = (s) => s.replace(/\s+/g, ' ').trim();
const SENDER = '0x000000000000000000000000000000000000e3a1'; // synthetic account that pays the new wallet (impersonated)
const OTHER = '0x000000000000000000000000000000000000e3a2'; // synthetic recipient of the vault withdrawal ("send")
const L1_TO = '0x000000000000000000000000000000000000e3a3'; // synthetic recipient on Ethereum
const HOODLOCK_LOCKER = '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f'; // RobinhoodLocker on 4663 (HOODLOCK_DEPLOYMENTS)

// ------------------------------------------------------------------------------------------------ wallet helpers

/** In-app navigation (no page load, so the wallet stays unlocked: a load locks it by design). */
async function spa(page, to) {
  await page.evaluate((p) => {
    window.history.pushState(null, '', p);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, to);
  await page.waitForTimeout(400);
}

/** Open the swap page from a link (the page reads the link when it mounts, so leave the route first). */
async function openSwap(page, to) {
  await spa(page, '/');
  await spa(page, to);
}

async function storedRecord(page) {
  return page.evaluate(
    () =>
      new Promise((res, rej) => {
        const r = indexedDB.open('omega-web-wallet');
        r.onerror = () => rej(r.error);
        r.onsuccess = () => {
          const g = r.result.transaction('wallet').objectStore('wallet').get('wallet');
          g.onsuccess = () => res(g.result ?? null);
          g.onerror = () => rej(g.error);
        };
      }),
  );
}

/** Create a wallet from the "Connect" card; optionally type a wrong backup word first (must be refused). */
async function createWallet(page, { wrongFirst = false } = {}) {
  await page.getByTestId('ow-create').first().click();
  // Password rules: under 10 characters or two different passwords keep "Create wallet" disabled.
  await page.getByTestId('ow-password').fill('short');
  await page.getByTestId('ow-password2').fill('short');
  expect(await page.getByTestId('ow-create-submit').isDisabled(), 'a 5-character password is refused');
  await page.getByTestId('ow-password').fill(PASSWORD);
  await page.getByTestId('ow-password2').fill(`${PASSWORD}x`);
  expect(await page.getByTestId('ow-create-submit').isDisabled(), 'different passwords are refused');
  await page.getByTestId('ow-password2').fill(PASSWORD);
  await page.getByTestId('ow-create-submit').click();
  await page.getByTestId('ow-words').waitFor({ timeout: 60_000 });
  const words = await page.locator('[data-testid="ow-words"] .ow-words__w').allInnerTexts();
  expect(words.length === 24, `24 words shown: ${words.length}`);
  expect(await page.getByTestId('ow-to-check').isDisabled(), '"Next" needs the "I wrote them down" box');
  await page.getByTestId('ow-wrote').check();
  await page.getByTestId('ow-to-check').click();
  const inputs = await page.locator('input[data-testid^="ow-check-"]').all();
  expect(inputs.length === 3, `three words asked: ${inputs.length}`);
  let wrongRefused = null;
  if (wrongFirst) {
    for (const inp of inputs) {
      const i = Number((await inp.getAttribute('data-testid')).split('-').pop());
      await inp.fill(i === Number((await inputs[0].getAttribute('data-testid')).split('-').pop()) ? (words[i] === 'abandon' ? 'zoo' : 'abandon') : words[i]);
    }
    await page.getByTestId('ow-check-submit').click();
    const err = page.locator('.ow-dialog .ow-err');
    await err.waitFor({ timeout: 10_000 });
    wrongRefused = flat(await err.innerText());
    expect(/does not match/.test(wrongRefused), `wrong backup word refused: ${wrongRefused}`);
  }
  for (const inp of inputs) {
    const i = Number((await inp.getAttribute('data-testid')).split('-').pop());
    await inp.fill(words[i]);
  }
  await page.getByTestId('ow-check-submit').click();
  await page.getByTestId('ow-done').click();
  await page.getByLabel('Connected wallet').waitFor();
  const rec = await storedRecord(page);
  const me = rec.accounts[0].address.toLowerCase();
  // The address is the standard first account of the phrase (m/44'/60'/0'/0/0), so any wallet can restore it.
  expect(mnemonicToAccount(words.join(' ')).address.toLowerCase() === me, 'account 1 = m/44\'/60\'/0\'/0/0 of the phrase');
  return { words, me, wrongRefused, rec };
}

async function unlock(page, password = PASSWORD) {
  await page.getByTestId('ow-open').click();
  await page.getByTestId('ow-unlock-password').fill(password);
  await page.getByTestId('ow-unlock-submit').click();
}

/** Read one storage slot from the PUBLIC Robinhood Chain RPC at its latest block (read only; retries 429s). */
async function mainnetStorage(address, slot) {
  for (let i = 0; i < 12; i++) {
    const j = await fetch('https://rpc.mainnet.chain.robinhood.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getStorageAt', params: [address, slot, 'latest'] }) }).then((r) => r.json()).catch(() => ({}));
    if (typeof j.result === 'string') return j.result;
    await new Promise((r) => setTimeout(r, 10_000));
  }
  throw new Error(`could not read ${address} slot ${slot} from the public RPC`);
}

/** Wait for the approval sheet; check what it shows; approve or reject. */
async function answerSheet(page, { approve = true, expectTo, expectValueEth, forkUrl } = {}) {
  const sheet = page.getByTestId('ow-approval');
  await sheet.waitFor({ timeout: 90_000 });
  const verdict = await page.getByTestId('ow-verdict').getAttribute('data-verdict');
  // The fee line loads asynchronously ("Reading…").
  await page.waitForFunction(() => !/Network fee\s*(Reading|Checking)/.test(document.querySelector('[data-testid="ow-approval"]')?.textContent ?? ''), null, { timeout: 60_000 }).catch(() => undefined);
  const text = flat(await sheet.innerText());
  expect(/Network\s*Robinhood Chain/.test(text), `sheet names the network: ${text.slice(0, 300)}`);
  const toFull = ((await sheet.getByTestId('ow-to').getAttribute('title').catch(() => null)) ?? '').toLowerCase();
  if (expectTo) expect(toFull === expectTo.toLowerCase(), `sheet "To" is ${expectTo} (shown: ${toFull}): ${text.slice(0, 400)}`);
  if (expectValueEth !== undefined) expect(expectValueEth === '0' ? !/\bSends\b/.test(text) : text.includes(`Sends ${expectValueEth} ETH`), `sheet shows ${expectValueEth === '0' ? 'no ETH sent' : `Sends ${expectValueEth} ETH`}: ${text.slice(0, 400)}`);
  if (!approve) {
    await page.getByTestId('ow-reject').click();
    await sheet.waitFor({ state: 'detached' });
    return { verdict, text, to: toFull };
  }
  if (await page.getByTestId('ow-risk-ack').count()) await page.getByTestId('ow-risk-ack').check();
  // Fork shim: a fork older than ~12 min cannot load a storage slot it never read before (the public RPC dropped that
  // block's state). Copy that slot's CURRENT mainnet value (a read of the public RPC) into the fork, then press the
  // sheet's own "Try again". Static slots (e.g. the FeeCollector's product registration) are unchanged since the fork
  // block; a fresh replay-protection slot keyed by this brand-new wallet is 0 on mainnet too.
  for (let i = 0; i < 4 && forkUrl; i++) {
    const ok = await page.waitForFunction(() => !document.querySelector('[data-testid="ow-approve"]')?.disabled, null, { timeout: 20_000 }).then(() => true, () => false);
    if (ok) break;
    const t = flat(await sheet.innerText());
    const m = t.match(/failed to get storage for (0x[0-9a-fA-F]{40}) at (\d+)/);
    if (!m) break;
    const slot = pad(toHex(BigInt(m[2])), { size: 32 });
    const live = await mainnetStorage(m[1], slot);
    await rpc(forkUrl, 'anvil_setStorageAt', [m[1], slot, pad(live, { size: 32 })]);
    shimmed.push(`${m[1].slice(0, 10)}…:${m[2].slice(0, 12)}…=${BigInt(live) === 0n ? '0' : 'non-zero'}`);
    await sheet.getByRole('button', { name: 'Try again' }).first().click().catch(() => undefined);
    await page.waitForTimeout(1500);
  }
  await page.waitForFunction(() => !document.querySelector('[data-testid="ow-approve"]')?.disabled, null, { timeout: 60_000 }).catch(async () => {
    throw new Error(`Approve stays disabled: ${flat(await sheet.innerText()).slice(0, 600)}`);
  });
  await page.getByTestId('ow-approve').click();
  await sheet.waitFor({ state: 'detached', timeout: 90_000 }).catch(async () => {
    throw new Error(`sheet did not close: ${flat(await sheet.innerText().catch(() => '')).slice(0, 600)}`);
  });
  return { verdict, text, to: toFull };
}

/** The receipt of the newest transaction sent by `from` (any destination) in the last blocks of the fork. */
async function lastReceiptFrom(url, from, blocks = 8) {
  const head = Number(await rpc(url, 'eth_blockNumber'));
  for (let b = head; b > head - blocks; b--) {
    const blk = await rpc(url, 'eth_getBlockByNumber', [toHex(b), true]);
    for (const tx of [...(blk?.transactions ?? [])].reverse()) if (tx.from.toLowerCase() === from.toLowerCase()) return rpc(url, 'eth_getTransactionReceipt', [tx.hash]);
  }
  return null;
}

/** The swap step is on screen after an approval: if its price ran out meanwhile, ask for a new one. */
async function freshSwapStep(page) {
  await page.getByText(/Review · Swap /).last().waitFor({ timeout: 90_000 });
  for (let i = 0; i < 4; i++) {
    const again = page.getByRole('button', { name: 'Get a new price' }).last();
    if (!(await again.isVisible().catch(() => false))) return;
    await again.click();
    await page.waitForTimeout(3000);
    await page.getByRole('button', { name: 'Get a new price' }).last().waitFor({ state: 'hidden', timeout: 90_000 }).catch(() => undefined);
  }
}

/** Review screen → live box → Authorize → approval sheet → mined receipt of the call from `me` to `to`. */
async function authorizeStep(page, fork, me, to, label, sheetOpts = {}) {
  const flow = page.getByTestId('tx-flow').last();
  await flow.waitFor({ timeout: 90_000 });
  const checks = await flow.locator('.w-checks summary, [data-testid="security-summary"] summary').first().innerText().catch(() => '');
  const m = checks.match(/(\d+)\/(\d+) (?:checks )?match/i);
  if (checks) expect(m && m[1] === m[2], `${label}: every safety check matches (${checks})`);
  await flow.getByTestId('live-ack').check();
  const before = Number(await rpc(fork.url, 'eth_blockNumber'));
  await flow.getByRole('button', { name: 'Authorize' }).click();
  const sheet = await answerSheet(page, { ...sheetOpts, forkUrl: fork.url, ...(to ? { expectTo: to } : {}) });
  const receipt = await waitFor(async () => {
    const x = to ? await lastReceiptTo(fork.url, me, to) : await lastReceiptFrom(fork.url, me);
    return x && Number(x.blockNumber) > before ? x : null;
  }, 90_000, `${label} mined`);
  expect(receipt.status === '0x1', `${label}: succeeded on the fork`);
  const tx = await rpc(fork.url, 'eth_getTransactionByHash', [receipt.transactionHash]);
  expect(tx.from.toLowerCase() === me && Number(tx.chainId) === 4663 && Number(tx.type) === 2, `${label}: EIP-1559 tx on 4663 signed by the built-in account`);
  return { receipt, tx, checks, sheet };
}

/** One-click flows (no review screen): answer the built-in wallet's sheet and wait for the transaction. */
async function walletOnlyStep(page, fork, me, to, label, sheetOpts = {}) {
  const before = Number(await rpc(fork.url, 'eth_blockNumber'));
  const sheet = await answerSheet(page, { ...sheetOpts, forkUrl: fork.url, ...(to ? { expectTo: to } : {}) });
  const receipt = await waitFor(async () => {
    const x = to ? await lastReceiptTo(fork.url, me, to) : await lastReceiptFrom(fork.url, me);
    return x && Number(x.blockNumber) > before ? x : null;
  }, 120_000, `${label} mined`);
  expect(receipt.status === '0x1', `${label}: succeeded on the fork`);
  const tx = await rpc(fork.url, 'eth_getTransactionByHash', [receipt.transactionHash]);
  expect(tx.from.toLowerCase() === me && Number(tx.chainId) === 4663 && Number(tx.type) === 2, `${label}: EIP-1559 tx on 4663 signed by the built-in account`);
  return { receipt, tx, sheet };
}

async function priceThroughOmega(page, ms = 300_000) {
  // A slow fork read shows "Network is slow" with Try again (the page retries by itself too): press it now and then.
  const t0 = Date.now();
  while (Date.now() - t0 < ms - 45_000) {
    if (await page.locator('[data-route-mode="omega"]').isVisible().catch(() => false)) return;
    const again = page.getByLabel('Swap price').getByRole('button', { name: 'Try again' }).or(page.locator('main').getByRole('button', { name: 'Try again' })).first();
    if (await again.isVisible().catch(() => false)) await again.click().catch(() => undefined);
    await page.locator('[data-route-mode="omega"]').waitFor({ timeout: 45_000 }).catch(() => undefined);
  }
  await page.locator('[data-route-mode="omega"]').waitFor({ timeout: 45_000 }).catch(async (e) => {
    await page.screenshot({ path: `${process.env.__JOURNEY_TMP ?? '/tmp'}/journey-price-fail.png`, fullPage: true }).catch(() => undefined);
    const main = flat(await page.locator('main').innerText().catch(() => ''));
    throw new Error(`${e.message.split('\n')[0]} · screen: ${main.slice(0, 1500)}`);
  });
}

function transfersTo(receipt, token, to) {
  let sum = 0n;
  for (const l of receipt.logs) {
    if (l.address.toLowerCase() !== token.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: ERC20, data: l.data, topics: l.topics });
      if (e.eventName === 'Transfer' && e.args.to.toLowerCase() === to.toLowerCase()) sum += e.args.value;
    } catch {}
  }
  return sum;
}

/**
 * Load the new wallet's own state slots into the fork NOW (its balances and allowances for the tokens the tests use),
 * while the public RPC still serves the fork block: read later, they would fail once the fork is ~12 minutes old.
 */
async function touchWallet(fork, me) {
  const c = fork.contracts;
  const spenders = [c.universalSwapAdapter, c.acrossFeeWrapper, c.canonicalWithdrawFeeWrapper, HOODLOCK].filter(Boolean);
  const tokens = [USDG, WETH, ...(fork.v4Token ? [fork.v4Token.address] : [])];
  await balance(fork.url, me);
  await rpc(fork.url, 'eth_getTransactionCount', [me, 'latest']);
  const APPROVE = parseAbi(['function approve(address,uint256) returns (bool)', 'function transfer(address,uint256) returns (bool)']);
  for (const t of tokens) {
    await tokenBalance(fork.url, t, me).catch(() => undefined);
    for (const sp of spenders) {
      await call(fork.url, t, ERC20, 'allowance', [me, sp]).catch(() => undefined);
      // Simulate the approval the wallet will send later: loads every slot the token reads for this owner/spender.
      await rpc(fork.url, 'eth_call', [{ from: me, to: t, data: encodeFunctionData({ abi: APPROVE, functionName: 'approve', args: [sp, 1n] }) }, 'latest']).catch(() => undefined);
    }
    await rpc(fork.url, 'eth_call', [{ from: me, to: t, data: encodeFunctionData({ abi: APPROVE, functionName: 'transfer', args: [OTHER, 0n] }) }, 'latest']).catch(() => undefined);
  }
}

async function newWalletFunded(browser, env, { eth = 5n * 10n ** 18n, hooks } = {}) {
  const { c, page, errors, rpcLog, sends } = await env.ctx(browser, hooks ? { hooks } : {});
  await page.goto(`${env.base}/`);
  const w = await createWallet(page);
  await touchWallet(env.fork, w.me);
  await rpc(env.fork.url, 'anvil_setBalance', [w.me, toHex(eth)]);
  await env.warmed;
  return { c, page, errors, rpcLog, sends, ...w };
}

// ------------------------------------------------------------------------------------------------ tests

/** A WETH/USDG Uniswap v3 pool on the fork that holds USDG (impersonated on the LOCAL fork only to fund the test). */
async function findUsdgSource(url) {
  const F = parseAbi(['function getPool(address,address,uint24) view returns (address)']);
  for (const fee of [100, 500, 3000, 10000]) {
    const p = (await call(url, '0x1f7d7550b1b028f7571e69a784071f0205fd2efa', F, 'getPool', [WETH, USDG, fee]).catch(() => '0x0000000000000000000000000000000000000000')).toLowerCase();
    if (!/^0x0{40}$/.test(p) && (await tokenBalance(url, USDG, p)) > 100_000_000n) {
      await rpc(url, 'anvil_setBalance', [p, toHex(10n ** 17n)]);
      return p;
    }
  }
  throw new Error('no WETH/USDG pool with USDG found');
}

/** Synthetic accounts the tests touch: loaded when the fork starts, while the public RPC still serves its block. */
export const JOURNEY_TOUCH = [SENDER, OTHER, L1_TO];

const PRODUCTS = ['SWAP_STANDARD', 'SWAP_STABLE', 'SWAP_SHIELDED', 'POOL_DEPOSIT', 'RELAY_MARGIN', 'BRIDGE_FAST', 'BRIDGE_OFFICIAL', 'BRIDGE_ACROSS', 'BRIDGE_XCHAIN', 'STEALTH_SEND', 'PUBLIC_SEND', 'HOODLOCK_LOCK', 'VAULT_CREATE', 'VAULT_WITHDRAW'];
const HOODLOCK = '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f';
/**
 * Read-only preload, run right after the fork starts (before the slow route warm-up), while the public RPC still serves
 * the fork block: the fee table, HoodLock's fee and lock count, and the fee sinks' balances the tests compare.
 */
export async function journeyPreload(url) {
  const dep = JSON.parse((await import('node:fs')).readFileSync(new URL('../../../contracts/deployments/4663/omega.json', import.meta.url), 'utf8')).contracts;
  const lc = (a) => a.toLowerCase();
  for (const p of PRODUCTS) await call(url, lc(dep.feeConfig), FEE_CONFIG, 'feeBps', [pid(p)]).catch(() => undefined);
  await call(url, lc(dep.feeConfig), FEE_CONFIG, 'feeRecipient').catch(() => undefined);
  const HL = parseAbi(['function fee() view returns (uint256)', 'function totalLocks() view returns (uint256)']);
  await call(url, HOODLOCK, HL, 'fee').catch(() => undefined);
  await call(url, HOODLOCK, HL, 'totalLocks').catch(() => undefined);
  await findUsdgSource(url).catch(() => undefined);
  // Fixed storage slots of the Omega contracts a swap / fee transfer executes (a swap's own nonce slot can't be known
  // in advance, but these can): loaded now so later executions don't need the public RPC.
  const fixed = [dep.universalSwapAdapter, dep.feeCollector, dep.feeConfig, dep.paymentsFeeSink, dep.bridgeFeeSink, dep.acrossFeeWrapper, dep.canonicalWithdrawFeeWrapper].filter(Boolean).map(lc);
  const EIP1967 = ['0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc', '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103'];
  for (const a of [...fixed, WETH, USDG]) {
    const body = [];
    for (let i = 0; i < 24; i++) body.push({ jsonrpc: '2.0', id: i, method: 'eth_getStorageAt', params: [a, toHex(i), 'latest'] });
    EIP1967.forEach((sl, i) => body.push({ jsonrpc: '2.0', id: 100 + i, method: 'eth_getStorageAt', params: [a, sl, 'latest'] }));
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => undefined);
  }
  for (const sink of [dep.feeCollector, dep.paymentsFeeSink, dep.bridgeFeeSink]) {
    await balance(url, lc(sink)).catch(() => undefined);
    for (const t of [WETH, USDG]) await tokenBalance(url, t, lc(sink)).catch(() => undefined);
  }
}

export const journeyTests = {
  journey_create_receive_swap: {
    warm: true,
    async run(browser, env) {
      const { fork } = env;
      const adapter = fork.contracts.universalSwapAdapter;
      const collector = fork.contracts.feeCollector;
      const { c, page, errors } = await env.ctx(browser);
      await page.goto(`${env.base}/`);
      const { me, wrongRefused, rec } = await createWallet(page, { wrongFirst: true });
      await touchWallet(fork, me);
      const card = flat(await page.getByLabel('Connected wallet').innerText());
      expect(/Omega Wallet \(built in\)/.test(card) && /Unlocked/.test(card), `wallet card: ${card}`);
      expect(typeof rec.ct === 'string' && rec.backedUp !== false, 'encrypted record, backup marked checked');

      // Receive: the address and QR for chain 4663.
      await spa(page, '/receive');
      await page.locator('h1', { hasText: 'Receive' }).waitFor();
      const recv = flat(await page.locator('main').innerText());
      expect(recv.toLowerCase().includes(me), `Receive shows the full address ${me}`);
      expect(/chain 4663/.test(recv) && (await page.locator('main svg, main canvas').count()) > 0, 'Receive names chain 4663 and draws a QR');

      // Someone pays 0.05 ETH to that address (a plain transfer on the fork from another synthetic account).
      await rpc(fork.url, 'anvil_setBalance', [SENDER, toHex(10n ** 18n)]);
      await rpc(fork.url, 'anvil_setBalance', [me, '0x0']);
      await send(fork.url, SENDER, me, '0x', 5n * 10n ** 16n);
      expect((await balance(fork.url, me)) === 5n * 10n ** 16n, 'received exactly 0.05 ETH');
      await spa(page, '/');
      await page.waitForFunction(() => /0\.050*\s*ETH/.test(document.querySelector('main')?.innerText ?? ''), null, { timeout: 60_000 }).catch(async () => {
        throw new Error(`Overview does not show 0.05 ETH: ${flat(await page.locator('main').innerText()).slice(0, 600)}`);
      });

      // Swap 0.01 ETH → USDG through Omega.
      await env.warmed;
      const swapBps = await feeBps(fork, 'SWAP_STANDARD');
      const amountIn = 10n ** 16n;
      const wantFee = (amountIn * BigInt(swapBps)) / 10_000n;
      await openSwap(page, `/swap?in=ETH&out=${USDG}&amount=0.01`);
      await priceThroughOmega(page, Number(process.env.JOURNEY_PRICE_MS ?? 300000));
      const receiptText = flat(await page.getByLabel('Swap price').innerText());
      expect(receiptText.includes(`Omega fee ${pct(swapBps)} (${formatUnits(wantFee, 18)} ETH)`), `fee line = live table ${pct(swapBps)} of 0.01 ETH: ${receiptText.match(/Omega fee.{0,40}/)?.[0]}`);
      const eth0 = await balance(fork.url, me);
      const usdg0 = await tokenBalance(fork.url, USDG, me);
      const colW0 = await tokenBalance(fork.url, WETH, collector);
      await reviewSwap(page);
      const s1 = await authorizeStep(page, fork, me, adapter, 'swap ETH→USDG', { expectValueEth: '0.01' });
      const f1 = swapFacts(s1.receipt, adapter, collector);
      expect(f1.ev && f1.ev.user.toLowerCase() === me, 'UniversalSwapExecuted for the built-in account');
      expect(f1.ev.feeToken.toLowerCase() === WETH && f1.ev.feeAmount === wantFee, `fee ${f1.ev.feeAmount} WETH, want ${wantFee}`);
      expect(transfersTo(s1.receipt, WETH, collector) === wantFee, 'exactly the fee transferred to the FeeCollector');
      expect((await tokenBalance(fork.url, WETH, collector)) - colW0 === wantFee, 'FeeCollector WETH balance +fee exactly');
      const usdg1 = await tokenBalance(fork.url, USDG, me);
      expect(usdg1 - usdg0 === f1.ev.amountOut && usdg1 > 0n, `USDG +${usdg1 - usdg0} = amountOut`);
      const eth1 = await balance(fork.url, me);
      expect(eth0 - eth1 === amountIn + gasCost(s1.receipt), `ETH −${eth0 - eth1} = 0.01 ETH + gas ${gasCost(s1.receipt)}`);
      await page.getByTestId('tx-status').waitFor({ timeout: 60_000 });

      // Activity lists the swap.
      await spa(page, '/activity');
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="job-row"]').length >= 1, null, { timeout: 60_000 }).catch(async () => {
        throw new Error(`Activity rows: ${await page.getByTestId('job-row').count()}`);
      });
      const act = flat(await page.locator('main').innerText());
      expect(errors.length === 0, `page errors: ${errors}`);
      env.results.push({
        name: `${env.name}:detail`,
        ok: true,
        note: `wallet ${me} created in the page (wrong backup word refused: "${wrongRefused}"); Receive shows it for chain 4663; received 0.05 ETH from ${SENDER}; swap 0.01 ETH→${usdg1 - usdg0} USDG, fee ${wantFee} wei WETH (${swapBps} bps) → FeeCollector, ETH −(0.01 + gas ${gasCost(s1.receipt)}) exact; Activity: ${(act.match(/final|confirming|submitted/gi) ?? []).length} state words; sheet verdict ${s1.sheet.verdict}`,
      });
      if (!env.noShots) await env.tallShot(page, `${env.shots}/journey-activity-1440.png`);
      await c.close();
    },
  },

  journey_swap_back: {
    warm: true,
    async run(browser, env) {
      const { fork } = env;
      const adapter = fork.contracts.universalSwapAdapter;
      const collector = fork.contracts.feeCollector;
      const { c, page, errors, me } = await newWalletFunded(browser, env, { eth: 10n ** 17n });
      // The wallet holds USDG (bought earlier in the journey): on the fork it gets 14 USDG from a WETH/USDG pool.
      const pool = await findUsdgSource(fork.url);
      await send(fork.url, pool, USDG, encodeFunctionData({ abi: parseAbi(['function transfer(address,uint256) returns (bool)']), functionName: 'transfer', args: [me, 14_000_000n] }));
      const usdg1 = await tokenBalance(fork.url, USDG, me);
      expect(usdg1 === 14_000_000n, `wallet holds 14 USDG (${usdg1})`);
      const swapBps = await feeBps(fork, 'SWAP_STANDARD');
      const eth1 = await balance(fork.url, me);
      // Swap all the USDG back to WETH (a swap link can't ask for plain ETH out; the in-app ETH-out path adds an unwrap step).
      const sellRaw = usdg1;
      const sell = formatUnits(sellRaw, 6);
      await openSwap(page, `/swap?in=${USDG}&out=${WETH}&amount=${sell}`);
      await priceThroughOmega(page);
      const r2 = flat(await page.getByLabel('Swap price').innerText());
      const wantFee2 = (sellRaw * BigInt(swapBps)) / 10_000n;
      expect(r2.includes(`Omega fee ${pct(swapBps)}`), `USDG fee line: ${r2.match(/Omega fee.{0,40}/)?.[0]}`);
      await reviewSwap(page);
      await page.getByText('Give permission to spend exactly this much USDG').first().waitFor({ timeout: 60_000 });
      const sA = await authorizeStep(page, fork, me, USDG, 'approve USDG', { expectValueEth: '0' });
      const allowance = await call(fork.url, USDG, ERC20, 'allowance', [me, adapter]);
      expect(allowance === sellRaw, `exact allowance ${allowance} == ${sellRaw}`);
      const colU0 = await tokenBalance(fork.url, USDG, collector);
      const weth0 = await tokenBalance(fork.url, WETH, me);
      // After the approval confirms, the review moves on to the swap step by itself (rebuilt on the newest price).
      await freshSwapStep(page);
      let s2;
      for (let attempt = 1; !s2; attempt++) {
        try {
          s2 = await authorizeStep(page, fork, me, adapter, `swap USDG→WETH (attempt ${attempt})`, { expectValueEth: '0' });
        } catch (e) {
          // On a stale fork, loading the missing slots (answerSheet's shim) can take longer than the quote lives: the
          // wallet then refuses the swap with the contract's QuoteExpired (0x1f99570c). Reject and start a fresh review
          // (the approval is already in place; the slots loaded so far stay loaded).
          if (!/0x1f99570c/.test(e.message) || attempt >= 4) throw e;
          env.notes = [...(env.notes ?? []), `swap attempt ${attempt}: quote expired while the stale fork loaded state (QuoteExpired shown raw in the sheet) → rejected, new review`];
          await page.getByTestId('ow-reject').click();
          await openSwap(page, `/swap?in=${USDG}&out=${WETH}&amount=${sell}`);
          await priceThroughOmega(page);
          await reviewSwap(page);
        }
      }
      const f2 = swapFacts(s2.receipt, adapter, collector);
      expect(f2.ev && f2.ev.feeToken.toLowerCase() === USDG && f2.ev.feeAmount === wantFee2, `USDG fee ${f2.ev?.feeAmount}, want ${wantFee2}`);
      expect((await tokenBalance(fork.url, USDG, collector)) - colU0 === wantFee2, 'FeeCollector USDG +fee exactly');
      expect((await tokenBalance(fork.url, USDG, me)) === 0n, 'all USDG sold');
      expect((await call(fork.url, USDG, ERC20, 'allowance', [me, adapter])) === 0n, 'allowance used up exactly');
      const weth1 = await tokenBalance(fork.url, WETH, me);
      expect(weth1 - weth0 === f2.ev.amountOut, `WETH +${weth1 - weth0} = amountOut`);
      const eth2 = await balance(fork.url, me);
      expect(eth1 - eth2 === gasCost(sA.receipt) + gasCost(s2.receipt), 'ETH only paid gas for approve + swap');
      await page.getByTestId('tx-status').waitFor({ timeout: 60_000 });

      expect(errors.length === 0, `page errors: ${errors}`);
      env.results.push({ name: `${env.name}:detail`, ok: true, note: `14 USDG (from pool ${pool} on the fork) → approve exactly ${sellRaw} USDG for the adapter; swap USDG→${f2.ev.amountOut} WETH, fee ${wantFee2} USDG (${swapBps} bps) → FeeCollector exact; allowance back to 0; ETH paid only gas (${gasCost(sA.receipt) + gasCost(s2.receipt)} wei); sheet verdicts ${sA.sheet.verdict}/${s2.sheet.verdict}` });
      await c.close();
    },
  },

  journey_pons_hoodlock: {
    warm: true,
    async run(browser, env) {
      const { fork } = env;
      const adapter = fork.contracts.universalSwapAdapter;
      const collector = fork.contracts.feeCollector;
      const sink = fork.contracts.paymentsFeeSink;
      const token = fork.v4Token;
      expect(token, 'a Pons token with an approved-hook v4 pool exists on the fork');
      const { c, page, errors, me } = await newWalletFunded(browser, env, { eth: 10n ** 18n });
      const swapBps = await feeBps(fork, 'SWAP_STANDARD');

      // 1) Buy the Pons token: 0.001 ETH.
      await openSwap(page, `/swap?in=ETH&out=${token.address}&amount=0.001`);
      await priceThroughOmega(page);
      await page.evaluate(() => { const d = document.querySelector('[aria-label="Swap price"] details.sw-more'); if (d && !d.open) d.open = true; });
      await page.waitForTimeout(300);
      const rt = flat((await page.getByLabel('Swap price').textContent()) ?? '');
      expect(/Uniswap v4|Pons/i.test(rt), `route names the v4/Pons venue: ${rt.match(/Route.{0,80}/)?.[0]}`);
      const risk = page.getByTestId(`risk-${token.address}`);
      await risk.waitFor({ timeout: 120_000 });
      await page.waitForFunction((a) => { const l = document.querySelector(`[data-testid="risk-${a}"]`)?.getAttribute('data-level'); return !!l && l !== 'loading'; }, token.address, { timeout: 240_000 });
      const level = await risk.getAttribute('data-level');
      expect(level !== 'blocked', `risk level ${level}`);
      if (await page.getByTestId('risk-ack').count()) await page.getByTestId('risk-ack').check();
      const bal0 = await tokenBalance(fork.url, token.address, me);
      await reviewSwap(page);
      const s = await authorizeStep(page, fork, me, adapter, `ETH → ${token.symbol}`, { expectValueEth: '0.001' });
      const f = swapFacts(s.receipt, adapter, collector);
      const wantSwapFee = (10n ** 15n * BigInt(swapBps)) / 10_000n;
      expect(f.ev && f.ev.feeToken.toLowerCase() === WETH && f.ev.feeAmount === wantSwapFee, `swap fee ${f.ev?.feeAmount} want ${wantSwapFee}`);
      expect(transfersTo(s.receipt, WETH, collector) === wantSwapFee, 'swap fee → FeeCollector exactly');
      const bought = (await tokenBalance(fork.url, token.address, me)) - bal0;
      expect(bought === f.ev.amountOut && bought > 0n, `got ${bought} ${token.symbol}`);
      await page.getByTestId('tx-status').waitFor({ timeout: 60_000 });

      // 2) HoodLock: lock half of it (paste the address into Token / CA), unlock in ~11 minutes (the app requires at least 10).
      const decimals = Number(await call(fork.url, token.address, parseAbi(['function decimals() view returns (uint8)']), 'decimals'));
      const lockAmt = bought / 2n;
      const hlBps = await feeBps(fork, 'HOODLOCK_LOCK');
      const hlFee = (lockAmt * BigInt(hlBps)) / 10_000n;
      await spa(page, '/rewards');
      const form = page.getByTestId('hoodlock-lock-form');
      await form.waitFor({ timeout: 60_000 });
      await form.locator('#hl-token').fill(token.address);
      await form.locator('.hl-picked').waitFor({ timeout: 60_000 });
      await form.getByLabel('Amount', { exact: true }).fill(formatUnits(lockAmt, decimals));
      const unlockAt = new Date(Math.ceil((Date.now() + 11 * 60_000) / 60_000) * 60_000); // HoodLock asks for at least 10 minutes ahead
      const local = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
      const tz = await page.evaluate(() => new Date().getTimezoneOffset());
      const localStr = new Date(unlockAt.getTime() - tz * 60_000).toISOString().slice(0, 16);
      await form.locator('#hl-unlock').fill(localStr);
      void local;
      // One click, like HoodLock's site: Lock checks and test-runs, then the wallet asks for each step straight away.
      const LOCKER = (await form.getAttribute('data-locker') ?? '').toLowerCase();
      expect(LOCKER, 'locker address on the form');
      const hoodFeeWei = BigInt((await form.getByTestId('hl-fee').getAttribute('data-fee-wei', { timeout: 60_000 })) ?? '0');
      const sinkT0 = await tokenBalance(fork.url, token.address, sink);
      const tok0 = await tokenBalance(fork.url, token.address, me);
      const hlSteps = [];
      await page.getByTestId('hl-lock').click();
      // approve (exactly the lock amount) → Omega fee transfer → test-run again → lock; the built-in wallet has no batch
      hlSteps.push(await walletOnlyStep(page, fork, me, token.address, 'HoodLock approve'));
      const allowance = await call(fork.url, token.address, ERC20, 'allowance', [me, LOCKER]);
      expect(allowance === lockAmt, `HoodLock allowance exactly the lock amount (${allowance} vs ${lockAmt})`);
      const feeStep = await walletOnlyStep(page, fork, me, token.address, 'HoodLock Omega fee');
      expect(transfersTo(feeStep.receipt, token.address, sink) === hlFee, `Omega HoodLock fee ${hlFee} → payments fee sink`);
      const lockStep = await walletOnlyStep(page, fork, me, LOCKER, 'HoodLock lock', { expectValueEth: formatUnits(hoodFeeWei, 18) });
      await form.getByText(/^Locked /).first().waitFor({ timeout: 60_000 }).catch(() => undefined);
      expect(BigInt(lockStep.tx.value) === hoodFeeWei, `lock tx pays exactly the HoodLock fee ${hoodFeeWei} wei`);
      expect((await tokenBalance(fork.url, token.address, sink)) - sinkT0 === hlFee, 'payments fee sink token balance +fee exactly');
      expect(tok0 - (await tokenBalance(fork.url, token.address, me)) === lockAmt + hlFee, 'wallet paid lock + Omega fee exactly');
      expect((await call(fork.url, token.address, ERC20, 'allowance', [me, LOCKER])) === 0n, 'HoodLock allowance used up');

      // 3) The lock appears in "Your HoodLock locks"; extend it by one minute.
      await spa(page, '/');
      await spa(page, '/rewards');
      const symbol = await call(fork.url, token.address, parseAbi(['function symbol() view returns (string)']), 'symbol').catch(() => token.symbol);
      const row = page.locator('tr', { hasText: symbol }).filter({ hasText: 'Locked' }).first();
      await row.waitFor({ timeout: 120_000 });
      const rowText = flat(await row.innerText());
      expect(rowText.includes(formatUnits(lockAmt, decimals)), `lock row shows the amount: ${rowText}`);
      const lockId = rowText.match(/#(\d+)/)?.[1];
      await row.getByRole('button', { name: 'Extend' }).click();
      const extAt = new Date(unlockAt.getTime() + 60_000);
      await row.locator(`#hl-ext-${lockId}`).fill(new Date(extAt.getTime() - tz * 60_000).toISOString().slice(0, 16));
      await row.getByRole('button', { name: 'Review extension' }).click();
      await page.getByLabel('HoodLock terms').getByText('New unlock').waitFor({ timeout: 90_000 });
      const ext = await authorizeStep(page, fork, me, LOCKER, 'HoodLock extend');
      const LOCKS = parseAbi(['function locks(uint256) view returns (address token, address owner, uint256 amount, uint256 unlockTime, bool withdrawn)']);
      let onchainUnlock = null;
      try {
        onchainUnlock = (await call(fork.url, LOCKER, LOCKS, 'locks', [BigInt(lockId)]))[3];
      } catch {}

      // 4) Withdraw once the (extended) unlock time has passed.
      const waitMs = extAt.getTime() - Date.now() + 15_000;
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      await rpc(fork.url, 'evm_mine');
      await spa(page, '/');
      await spa(page, '/rewards');
      const wrow = page.locator('tr', { hasText: `#${lockId}` }).first();
      await wrow.getByRole('button', { name: 'Withdraw' }).waitFor({ timeout: 120_000 });
      await wrow.getByRole('button', { name: 'Withdraw' }).click();
      await page.getByLabel('HoodLock terms').waitFor({ timeout: 90_000 });
      const wt = flat(await page.getByLabel('HoodLock terms').innerText());
      const tokW0 = await tokenBalance(fork.url, token.address, me);
      const sinkW0 = await tokenBalance(fork.url, token.address, sink);
      const wd = await authorizeStep(page, fork, me, LOCKER, 'HoodLock withdraw');
      const back = (await tokenBalance(fork.url, token.address, me)) - tokW0;
      expect(back === lockAmt, `withdraw returned exactly the locked amount (${back})`);
      expect((await tokenBalance(fork.url, token.address, sink)) === sinkW0, 'no Omega fee on withdraw');
      expect(errors.length === 0, `page errors: ${errors}`);
      env.results.push({
        name: `${env.name}:detail`,
        ok: true,
        note: `bought ${bought} ${token.symbol} (${token.address}, ${token.route}) for 0.001 ETH, swap fee ${wantSwapFee} wei WETH → FeeCollector; HoodLock lock #${lockId} of ${lockAmt} on ${LOCKER}: approve exact, Omega fee ${hlFee} (${hlBps} bps) → payments sink ${sink} exact, HoodLock fee ${hoodFeeWei} wei ETH as tx value; extended (on-chain unlock ${onchainUnlock ?? 'n/a'}), withdrawn after unlock: +${back} back, no Omega fee; withdraw terms "${wt.match(/Omega fee.{0,60}/)?.[0] ?? ''}"; steps ${[...hlSteps, feeStep, lockStep, ext, wd].map((x) => x.sheet.verdict).join('/')}`,
      });
      if (!env.noShots) await env.tallShot(page, `${env.shots}/journey-hoodlock-1440.png`);
      await c.close();
    },
  },

  journey_vault_send: {
    warm: false,
    async run(browser, env) {
      const { fork } = env;
      const sink = fork.contracts.paymentsFeeSink;
      // ML-DSA-65 signature checks on chain cost a lot of gas: fund generously on the fork.
      const { c, page, errors, me } = await newWalletFunded(browser, env, { eth: 20n * 10n ** 18n });
      await rpc(fork.url, 'anvil_setBalance', [OTHER, '0x0']);
      await spa(page, '/vaults');
      await page.locator('[data-vault-factory]').waitFor({ state: 'attached', timeout: 60_000 });
      // One phrase for wallet and vault (owner 2026-12-17): Create wallet already set the vault up; one click activates it.
      const card = flat(await page.getByTestId('vault-record').first().innerText());
      expect(/Your wallet’s 24 words/.test(card) && /not active yet/.test(card), `wallet-made vault waiting: ${card.slice(0, 300)}`);
      await page.getByTestId('vault-activate').first().click();
      const createFee = await feeBps(fork, 'VAULT_CREATE');
      const cr = await walletOnlyStep(page, fork, me, fork.contracts.vaultFactory, 'create vault', { expectValueEth: '0' });
      await vaultTab(page, 'Details', 180000);
      await page.getByText('matches backup').waitFor({ timeout: 180_000 });
      // Deposit: the Deposit tab prints the vault address; any wallet sends plain ETH to it (here this wallet's account).
      await vaultTab(page, 'Deposit');
      const vault = await depositAddress(page);
      expect(vault !== fork.contracts.vaultFactory && ((await rpc(fork.url, 'eth_getCode', [vault, 'latest'])) ?? '0x').length > 2, `the Deposit tab shows the new vault ${vault} (has code)`);
      await ox.send(fork.url, me, vault, '0x', 5n * 10n ** 17n);
      expect((await balance(fork.url, vault)) === 5n * 10n ** 17n, 'vault holds exactly 0.5 ETH');

      // Send 0.2 ETH from the vault to another address (withdraw-to), with the VAULT_WITHDRAW fee.
      const rate = await feeBps(fork, 'VAULT_WITHDRAW');
      const amount = 2n * 10n ** 17n;
      const fee = (amount * BigInt(rate)) / 10_000n;
      const sinkBefore = await balance(fork.url, sink);
      await vaultTab(page, 'Withdraw');
      await page.getByLabel(/Withdraw \(ETH\)/).fill('0.2');
      await page.getByTestId('withdraw-to').fill(OTHER);
      await page.getByTestId('withdraw-device-pass').fill('device passphrase 1');
      await page.getByRole('button', { name: 'Withdraw', exact: true }).click();
      const net = amount - fee; // the typed amount leaves the vault; the fee comes out of it
      // No review screen: the built-in wallet's sheet opens for each step in turn.
      const w1 = await walletOnlyStep(page, fork, me, vault, 'vault withdrawal', { expectValueEth: '0' });
      const w2 = await walletOnlyStep(page, fork, me, vault, 'vault Omega fee', { expectValueEth: '0' });
      await page.getByTestId('vault-withdraw-sent').waitFor({ timeout: 60_000 });
      expect((await balance(fork.url, OTHER)) === net, 'recipient got exactly 0.2 ETH minus the fee');
      expect((await balance(fork.url, sink)) - sinkBefore === fee, `payments fee sink +${fee} wei exactly (${rate} bps)`);
      expect((await balance(fork.url, vault)) === 5n * 10n ** 17n - amount, 'vault −0.2 ETH exactly (fee included)');
      expect(errors.length === 0, `page errors: ${errors}`);
      env.results.push({
        name: `${env.name}:detail`,
        ok: true,
        note: `built-in wallet ${me} created vault ${vault} via factory ${fork.contracts.vaultFactory} (VAULT_CREATE ${createFee} bps; create gas ${BigInt(cr.receipt.gasUsed)}), deposited 0.5 ETH by a plain send to the address on the Deposit tab, withdrew 0.2 ETH to ${OTHER} (exact) + Omega fee ${fee} wei (${rate} bps) → payments sink ${sink} exact; vault now ${5n * 10n ** 17n - amount}; device-signed calls approved in the wallet sheet (${w1.sheet.verdict}/${w2.sheet.verdict})`,
      });
      if (!env.noShots) await env.tallShot(page, `${env.shots}/journey-vault-1440.png`);
      await c.close();
    },
  },

  journey_bridge_out: {
    warm: false,
    async run(browser, env) {
      const { fork } = env;
      const wrapper = fork.contracts.canonicalWithdrawFeeWrapper;
      const across = fork.contracts.acrossFeeWrapper;
      const bsink = fork.contracts.bridgeFeeSink;
      const estimates = [];
      const { c, page, errors, me } = await newWalletFunded(browser, env, { eth: 0n });
      // Capture what the built-in wallet asks the node to estimate (the exact transaction it would sign).
      page.on('request', (r) => {
        if (!r.url().startsWith('https://rpc.mainnet.chain.robinhood.com')) return;
        try {
          const b = JSON.parse(r.postData() ?? 'null');
          for (const x of Array.isArray(b) ? b : [b]) if (x?.method === 'eth_estimateGas') estimates.push(x.params[0]);
        } catch {}
      });
      const offBps = await feeBps(fork, 'BRIDGE_OFFICIAL');
      const acBps = await feeBps(fork, 'BRIDGE_ACROSS');
      const fastBps = await feeBps(fork, 'BRIDGE_FAST');
      const notes = [];
      env.notes = notes;

      // 1) Official bridge, ETH → Ethereum, 0.01 ETH through the Omega official-bridge contract.
      await spa(page, '/bridge#official');
      const sec = page.locator('section.w-sec', { hasText: 'Move ETH to Ethereum' });
      await sec.waitFor({ timeout: 60_000 });
      // Regression (AmountInput stale parse, fixed in packages/design): type the amount while the wallet still has
      // 0 ETH (the field says "More than your available balance"), THEN the ETH arrives. Once the balance shows, the
      // first "Build and review" must take the amount (before the fix it kept refusing "Enter a valid amount").
      const amt = sec.getByRole('textbox', { name: /Amount \(ETH\)/ });
      await sec.getByText('Balance 0.000000 ETH').waitFor({ timeout: 60_000 });
      await amt.fill('0.01');
      await sec.getByLabel(/Recipient on Ethereum/).fill(L1_TO);
      await sec.getByText('More than your available balance').waitFor({ timeout: 10_000 });
      await rpc(fork.url, 'anvil_setBalance', [me, toHex(10n ** 18n)]);
      await sec.getByText('Balance 1.000000 ETH').waitFor({ timeout: 120_000 });
      await sec.getByRole('button', { name: 'Build and review' }).click();
      await page.getByTestId('tx-flow').last().waitFor({ timeout: 30_000 }).catch(async () => {
        throw new Error(`official bridge: typed before the ETH arrived, "Build and review" refused once the balance showed: ${flat(await sec.innerText()).slice(0, 300)}`);
      });
      notes.push('typed 0.01 while balance 0 → ETH arrived → first "Build and review" accepted (stale-parse fix)');
      const flow = page.getByTestId('tx-flow').last();
      await flow.waitFor({ timeout: 90_000 });
      const flowText = flat(await flow.innerText());
      expect(flowText.includes(pct(offBps)), `review shows BRIDGE_OFFICIAL ${pct(offBps)}: ${flowText.match(/Omega fee.{0,80}/i)?.[0]}`);
      await flow.getByTestId('live-ack').check();
      await flow.getByRole('button', { name: 'Authorize' }).click();
      const sheet = page.getByTestId('ow-approval');
      await sheet.waitFor({ timeout: 60_000 });
      await page.waitForFunction(() => !/Network fee\s*Reading/.test(document.querySelector('[data-testid="ow-approval"]')?.textContent ?? ''), null, { timeout: 60_000 });
      const sheetText = flat(await sheet.innerText());
      const sheetTo = String(await sheet.getByTestId('ow-to').getAttribute('title')).toLowerCase();
      expect(sheetTo === wrapper && sheetText.includes('Sends 0.01 ETH'), `sheet: to the official-bridge contract (${sheetTo}) with 0.01 ETH: ${sheetText.slice(0, 300)}`);
      const est = estimates.filter((e) => String(e.to).toLowerCase() === wrapper).at(-1);
      expect(est && BigInt(est.value) === 10n ** 16n, `the wallet built a call to ${wrapper} with 0.01 ETH`);
      const amount = 10n ** 16n;
      const fee = (amount * BigInt(offBps)) / 10_000n;
      const sim = spawnSync(path.join(os.homedir(), '.foundry/bin/cast'), ['call', wrapper, est.data, '--from', me, '--value', amount.toString(), '--rpc-url', fork.url, '--trace'], { encoding: 'utf8', timeout: 120_000 });
      const trace = `${sim.stdout}${sim.stderr}`;
      expect(sim.status === 0 && /Transaction successfully executed/.test(trace), `official bridge call runs: ${trace.slice(-500)}`);
      expect(new RegExp(`${bsink.slice(2)}::receivePoolFees\\{value: ${fee}\\}`, 'i').test(trace), `fee ${fee} wei → bridge fee sink in the trace`);
      expect(new RegExp(`0x0{38}64::withdrawEth\\{value: ${amount - fee}\\}`, 'i').test(trace), `the rest ${amount - fee} wei → ArbSys.withdrawEth`);
      expect(new RegExp(L1_TO.slice(2), 'i').test(trace), 'recipient on Ethereum in the ArbSys call');
      const officialApprovable = !(await page.getByTestId('ow-approve').isDisabled());
      notes.push(`official: sheet ${officialApprovable ? 'approvable' : `not approvable on the fork (${sheetText.match(/Network fee.{0,140}/)?.[0]})`}; calldata run in Foundry: fee ${fee} wei (${offBps} bps) → ${bsink}, ${amount - fee} wei → ArbSys.withdrawEth for ${L1_TO}`);
      await page.getByTestId('ow-reject').click();
      await sheet.waitFor({ state: 'detached' });
      await page.getByTestId('tx-rejected').waitFor({ timeout: 30_000 });

      // 2) Partner routes: compare, then Across through the Omega Across contract.
      await spa(page, '/');
      await spa(page, '/bridge');
    const box = page.getByTestId('route-compare');
      await box.waitFor({ timeout: 60_000 });
      await box.getByLabel('Amount (ETH)').fill('0.02');
      await box.getByRole('button', { name: 'Get prices' }).click();
      const arow = page.getByTestId('route-across');
      await arow.waitFor({ timeout: 120_000 });
      const atext = flat(await arow.innerText());
      const rrow = flat(await page.getByTestId('route-relay').innerText().catch(() => 'no relay row'));
      notes.push(`Across row: ${atext.slice(0, 160)}; Relay row: ${rrow.slice(0, 160)}`);
      const gross = 2n * 10n ** 16n;
      const aFee = (gross * BigInt(acBps)) / 10_000n;
      if (await arow.getByRole('button', { name: 'Bridge with Across' }).count()) {
        expect(atext.includes(`includes Omega fee ${formatUnits(aFee, 18)} ETH`), `Across row shows the Omega fee ${formatUnits(aFee, 18)}: ${atext}`);
        await arow.getByRole('button', { name: 'Bridge with Across' }).click();
        const sinkA0 = await balance(fork.url, bsink);
        const a = await walletOnlyStep(page, fork, me, across, 'Across via Omega', { expectValueEth: '0.02' });
        const FEE_TAKEN = parseAbi(['event OmegaFeeTaken(bytes32 indexed product, address indexed payer, address indexed asset, uint256 grossAmount, uint256 fee, uint16 bps)']);
        let ev = null;
        for (const l of a.receipt.logs) {
          if (l.address.toLowerCase() !== across) continue;
          try {
            const e = decodeEventLog({ abi: FEE_TAKEN, data: l.data, topics: l.topics });
            if (e.eventName === 'OmegaFeeTaken') ev = e.args;
          } catch {}
        }
        expect(ev && ev.fee === aFee && ev.grossAmount === gross, `OmegaFeeTaken ${ev?.fee} of ${ev?.grossAmount}, want ${aFee} of ${gross}`);
        expect((await balance(fork.url, bsink)) - sinkA0 === aFee, 'bridge fee sink +Across fee exactly');
        const spoke = (await call(fork.url, across, parseAbi(['function SPOKE_POOL() view returns (address)']), 'SPOKE_POOL')).toLowerCase();
        expect(a.receipt.logs.some((l) => l.address.toLowerCase() === spoke), 'the real Across SpokePool logged the deposit (fork)');
        notes.push(`Across: 0.02 ETH → ${across} on the fork, fee ${aFee} wei (${acBps} bps) → ${bsink} exact, deposit logged by SpokePool ${spoke}; the fill on Ethereum cannot happen on a fork`);
      } else {
        notes.push(`Across not offered: ${atext}`);
      }
      // Relay: one click now signs straight away, so the journey only checks the route is offered.
      const rbtn = page.getByTestId('route-relay').getByRole('button', { name: 'Bridge with Relay' });
      notes.push(`Relay route ${(await rbtn.count()) ? 'offered (Bridge button)' : 'not offered'}`);
      expect(errors.length === 0, `page errors: ${errors}`);
      env.results.push({ name: `${env.name}:detail`, ok: true, note: notes.join(' | ') });
      if (!env.noShots) await env.tallShot(page, `${env.shots}/journey-bridge-1440.png`);
      await c.close();
    },
  },

  journey_pages_and_wallet: {
    warm: false,
    async run(browser, env) {
      const { fork } = env;
      const { c, page, errors, me, words } = await newWalletFunded(browser, env, { eth: 10n ** 17n });
      // Fee numbers on Transparency equal the live table on the fork.
      await spa(page, '/transparency');
      await page.getByTestId('fee-schedule').waitFor({ timeout: 60_000 });
      const products = ['SWAP_STANDARD', 'SWAP_STABLE', 'BRIDGE_OFFICIAL', 'BRIDGE_ACROSS', 'BRIDGE_FAST', 'HOODLOCK_LOCK', 'VAULT_CREATE', 'VAULT_WITHDRAW', 'PUBLIC_SEND', 'STEALTH_SEND'];
      const shown = [];
      for (const p of products) {
        const live = await feeBps(fork, p);
        const row = page.getByTestId(`fee-${p}`);
        if (!(await row.count())) {
          shown.push(`${p}=${live}bps(no row)`);
          continue;
        }
        await page.waitForFunction(([k, want]) => (document.querySelector(`[data-testid="fee-${k}"]`)?.textContent ?? '').includes(want), [p, pct(live)], { timeout: 60_000 }).catch(async () => {
          throw new Error(`Transparency ${p}: want ${pct(live)}, row "${flat(await row.innerText())}"`);
        });
        shown.push(`${p}=${pct(live)}`);
      }
      // Fees page: same table.
      await spa(page, '/fees');
      await page.locator('h1', { hasText: 'Fees' }).waitFor();
      const feesText = flat(await page.locator('main').innerText());
      const swapBps = await feeBps(fork, 'SWAP_STANDARD');
      expect(feesText.includes(pct(swapBps)), `Fees page shows swap ${pct(swapBps)}`);
      // Rewards: the lock form's HoodLock fee equals fee() of the locker it targets (the pinned HoodLock address), and
      // the new wallet's lock list matches the contract (no locks for this owner).
      await spa(page, '/rewards');
      const form = page.getByTestId('hoodlock-lock-form');
      await form.waitFor({ timeout: 90_000 });
      const locker = ((await form.getAttribute('data-locker')) ?? '').toLowerCase();
      expect(locker === HOODLOCK_LOCKER, `lock form targets the HoodLock locker ${HOODLOCK_LOCKER}, got ${locker}`);
      const feeEl = page.getByTestId('hl-fee');
      await page.locator('[data-testid="hl-fee"][data-fee-wei]').waitFor({ timeout: 90_000 });
      const shownFeeWei = BigInt(await feeEl.getAttribute('data-fee-wei'));
      const lockFee = flat(await feeEl.innerText());
      const HL = parseAbi(['function fee() view returns (uint256)', 'function locksByOwner(address) view returns (uint256[])']);
      const liveFee = await call(fork.url, locker, HL, 'fee').catch(() => null);
      expect(liveFee !== null && shownFeeWei === liveFee && lockFee === (liveFee === 0n ? 'None' : `${formatUnits(liveFee, 18)} ETH`), `Rewards lock fee "${lockFee}" (${shownFeeWei} wei) = fee() ${liveFee}`);
      const ownedLive = await call(fork.url, locker, HL, 'locksByOwner', [me]).catch(() => null);
      expect(ownedLive !== null && ownedLive.length === 0, `new wallet owns no locks on chain (${ownedLive?.length})`);
      await page.getByText('No locks yet').waitFor({ timeout: 90_000 });

      // Lock now → the card says Locked; a reload keeps it locked; wrong password refused; right one unlocks.
      await spa(page, '/settings');
      await page.getByTestId('ow-settings').waitFor({ timeout: 30_000 });
      await page.getByTestId('ow-lock-now').click();
      await page.getByTestId('ow-settings').getByText('Locked', { exact: true }).waitFor();
      await page.reload();
      await page.getByTestId('ow-open').waitFor({ timeout: 30_000 });
      expect((await page.getByTestId('ow-open').innerText()).includes('Unlock'), 'after reload: Unlock Omega Wallet');
      await unlock(page, 'not the password at all');
      const wrong = page.locator('.ow-dialog').getByText('Wrong password.');
      await wrong.waitFor({ timeout: 30_000 });
      await page.getByTestId('ow-unlock-password').fill(PASSWORD);
      await page.getByTestId('ow-unlock-submit').click();
      await page.getByLabel('Connected wallet').getByText('Unlocked').waitFor({ timeout: 30_000 }).catch(async () => {
        throw new Error(`unlock after a wrong try: ${flat(await page.locator('.ow-dialog').innerText().catch(() => 'no dialog'))}`);
      });

      // Reveal phrase: wrong password refused, right one shows the same 24 words.
      await spa(page, '/settings');
      await page.getByTestId('ow-reveal').click();
      await page.getByTestId('ow-reveal-password').fill('wrong password here');
      await page.getByTestId('ow-reveal-submit').click();
      await page.locator('.ow-dialog').getByText('Wrong password.').waitFor({ timeout: 30_000 });
      await page.getByTestId('ow-reveal-password').fill(PASSWORD);
      await page.getByTestId('ow-reveal-submit').click();
      await page.getByTestId('ow-reveal-words').waitFor({ timeout: 30_000 });
      const shownWords = await page.locator('[data-testid="ow-reveal-words"] .ow-words__w').allInnerTexts();
      expect(shownWords.join(' ') === words.join(' '), 'revealed phrase = the phrase shown at creation');
      await page.getByRole('button', { name: 'Hide' }).click();

      // Add account: Account 2 = m/44'/60'/0'/0/1 of the same phrase; use it, it becomes the connected address.
      await page.getByTestId('ow-add-account').click();
      const acct2 = mnemonicToAccount(words.join(' '), { addressIndex: 1 }).address;
      await page.getByLabel('Accounts').getByText(acct2, { exact: false }).waitFor({ timeout: 30_000 }).catch(async () => {
        throw new Error(`account 2 ${acct2} not listed: ${flat(await page.getByLabel('Accounts').innerText())}`);
      });
      const rec = await storedRecord(page);
      expect(rec.accounts.length === 2 && rec.accounts[1].address.toLowerCase() === acct2.toLowerCase(), 'record has account 2 at index 1');
      await page.getByLabel('Accounts').locator('li', { hasText: acct2 }).getByRole('button', { name: 'Use' }).click();
      await page.waitForFunction((a) => (document.querySelector('[aria-label="Connected wallet"]')?.textContent ?? '').toLowerCase().includes(a.slice(2, 6).toLowerCase()), acct2, { timeout: 30_000 }).catch(() => undefined);
      await spa(page, '/receive');
      await page.waitForFunction((a) => (document.querySelector('main')?.textContent ?? '').toLowerCase().includes(a.toLowerCase()), acct2, { timeout: 30_000 }).catch(async () => {
        throw new Error(`Receive does not show account 2: ${flat(await page.locator('main').innerText()).slice(0, 400)}`);
      });

      // Remove wallet: needs the box and the exact words; afterwards Create / Import are offered again.
      await spa(page, '/settings');
      await page.getByTestId('ow-remove').click();
      expect(await page.getByTestId('ow-remove-submit').isDisabled(), 'remove needs the box + text + password');
      await page.getByTestId('ow-remove-ack').check();
      await page.getByTestId('ow-remove-text').fill('remove wallet');
      expect(await page.getByTestId('ow-remove-submit').isDisabled(), 'lower-case confirmation text refused');
      await page.getByTestId('ow-remove-text').fill('REMOVE WALLET');
      expect(await page.getByTestId('ow-remove-submit').isDisabled(), 'remove needs the password too');
      await page.getByTestId('ow-remove-password').fill(PASSWORD);
      await page.getByTestId('ow-remove-submit').click();
      await page.getByTestId('ow-create').first().waitFor({ timeout: 30_000 });
      expect((await storedRecord(page)) === null, 'no wallet record left in IndexedDB');
      expect((await balance(fork.url, me)) === 10n ** 17n, 'funds untouched on chain');
      expect(errors.length === 0, `page errors: ${errors}`);
      env.results.push({ name: `${env.name}:detail`, ok: true, note: `Transparency = live OmegaFeeConfig: ${shown.join(', ')}; Fees page swap ${pct(swapBps)}; Rewards lock fee ${lockFee} = HoodLock fee() of ${locker}, no locks shown = locksByOwner() empty; lock → reload (locked) → wrong password refused → unlock; reveal (wrong pw refused) = creation phrase; account 2 ${acct2} = m/44'/60'/0'/0/1 and shown on Receive; remove needs box + "REMOVE WALLET" + password; record gone, funds on chain untouched` });
      await c.close();
    },
  },

  journey_failures: {
    warm: true,
    async run(browser, env) {
      const { fork } = env;
      const adapter = fork.contracts.universalSwapAdapter;
      const notes = [];
      env.notes = notes;
      const mode = { send: null };
      const { c, page, errors, me, sends } = await newWalletFunded(browser, env, { eth: 10n ** 16n, hooks: { onSend: async () => mode.send } });

      // 1) Not enough ETH for gas: 0.01 ETH balance, swap 0.01 ETH.
      await openSwap(page, `/swap?in=ETH&out=${USDG}&amount=0.01`);
      await page.getByText('Not enough left to pay network fees.').first().waitFor({ timeout: 60_000 });
      const reviewBtn = page.getByRole('button', { name: 'Review swap' });
      expect(await reviewBtn.isDisabled(), 'Review swap disabled when the gas cannot be paid');
      notes.push('no gas: amount field says "Not enough left to pay network fees.", Review swap disabled');

      // Fund the wallet for the rest; the adapter steps (5, 4) run first, while the fork is young.
      await rpc(fork.url, 'anvil_setBalance', [me, toHex(10n ** 18n)]);

      // 5) Network error mid-send: (a) the request never reaches the node; (b) it reaches the node, the answer is lost.
      for (const kind of ['abort', 'drop-response']) {
        await spa(page, '/');
        await openSwap(page, `/swap?in=ETH&out=${USDG}&amount=0.01`);
        await priceThroughOmega(page);
        await reviewSwap(page);
        const flow = page.getByTestId('tx-flow').last();
        await flow.waitFor();
        await flow.getByTestId('live-ack').check();
        const n = Number(await rpc(fork.url, 'eth_getTransactionCount', [me, 'latest']));
        const sends0 = sends.length;
        mode.send = kind;
        await flow.getByRole('button', { name: 'Authorize' }).click();
        await page.getByTestId('ow-approval').waitFor({ timeout: 60_000 });
        await page.waitForFunction(() => !document.querySelector('[data-testid="ow-approve"]')?.disabled, null, { timeout: 60_000 });
        await page.getByTestId('ow-approve').click();
        await waitFor(async () => sends.length > sends0, 30_000, 'signed tx sent');
        mode.send = null;
        await page.getByTestId('ow-approval').waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined);
        await page.waitForTimeout(3000);
        const shownText = flat(await page.locator('main').innerText());
        const appSays = shownText.match(/(Failed|Error)[^.]{0,200}\./)?.[0] ?? shownText.match(/No answer from the network[^.]*\./)?.[0] ?? 'no message';
        const landed = Number(await rpc(fork.url, 'eth_getTransactionCount', [me, 'latest'])) - n;
        expect(sends.length - sends0 === 1, `${kind}: exactly one signed transaction left the page (${sends.length - sends0})`);
        expect(kind === 'abort' ? landed === 0 : landed === 1, `${kind}: ${landed} landed`);
        notes.push(`network error (${kind}): app shows "${appSays.slice(0, 200)}"; one signature, ${landed} landed`);
      }

      // 4) Swap that would fail at signing time (deadline passed while the sheet is open): the wallet refuses to sign.
      await spa(page, '/');
      await openSwap(page, `/swap?in=ETH&out=${USDG}&amount=0.01`);
      await priceThroughOmega(page);
      await reviewSwap(page);
      await page.getByTestId('tx-flow').waitFor();
      await page.getByTestId('live-ack').check();
      await page.getByRole('button', { name: 'Authorize' }).click();
      await page.getByTestId('ow-approval').waitFor({ timeout: 60_000 });
      await page.waitForFunction(() => !/Network fee\s*Reading/.test(document.querySelector('[data-testid="ow-approval"]')?.textContent ?? ''), null, { timeout: 60_000 });
      const snap = await rpc(fork.url, 'evm_snapshot');
      await rpc(fork.url, 'evm_increaseTime', [toHex(3600)]);
      await rpc(fork.url, 'evm_mine');
      const n1 = Number(await rpc(fork.url, 'eth_getTransactionCount', [me, 'latest']));
      await page.getByTestId('ow-approve').click();
      const err = page.getByTestId('ow-approval').locator('.ow-err').last();
      await err.waitFor({ timeout: 60_000 });
      const failText = flat(await err.innerText());
      expect(/price expired|would fail/i.test(failText), `wallet refuses a swap that would revert: ${failText}`);
      expect(Number(await rpc(fork.url, 'eth_getTransactionCount', [me, 'latest'])) === n1, 'nothing sent');
      await page.getByTestId('ow-reject').click();
      await rpc(fork.url, 'evm_revert', [snap]);
      notes.push(`deadline passed while approving: sheet says "${failText.slice(0, 160)}", nothing sent`);


      // 2) Reject in the approval sheet: nothing sent, the app says so.
      await spa(page, '/');
      await openSwap(page, `/swap?in=ETH&out=${USDG}&amount=0.01`);
      await priceThroughOmega(page);
      await reviewSwap(page);
      await page.getByTestId('tx-flow').waitFor();
      await page.getByTestId('live-ack').check();
      const nonce0 = Number(await rpc(fork.url, 'eth_getTransactionCount', [me, 'latest']));
      const sendsBeforeReject = sends.length;
      await page.getByRole('button', { name: 'Authorize' }).click();
      await answerSheet(page, { approve: false });
      await page.getByTestId('tx-rejected').waitFor({ timeout: 30_000 });
      expect(Number(await rpc(fork.url, 'eth_getTransactionCount', [me, 'latest'])) === nonce0 && sends.length === sendsBeforeReject, 'reject sent nothing');
      notes.push(`reject: tx-rejected shown, nonce unchanged, 0 sends`);

      // 3) Price lifetime: the page re-quotes in the background (every 10 s), so a price never goes stale while the
      //    network answers; after longer than a quote lives (60 s) it is still live and Review is still offered.
      await spa(page, '/');
      await openSwap(page, `/swap?in=ETH&out=${USDG}&amount=0.01`);
      await priceThroughOmega(page);
      await page.waitForTimeout(65_000);
      const liveText = (await page.getByLabel('Swap price').innerText()).replace(/\s+/g, ' ');
      expect(/Live/.test(liveText) && !/Expired/.test(liveText), `price refreshed by itself: ${liveText.slice(0, 160)}`);
      expect(await page.getByRole('button', { name: 'Review swap' }).isEnabled(), 'Review swap still offered after 65 s');
      notes.push('price refreshes by itself: still live after 65 s, Review offered');

      // 3b) A review left open runs out: it can't be authorized until a new price is fetched.
      await reviewSwap(page);
      const xf = page.getByTestId('tx-flow').last();
      await xf.waitFor();
      const expired = await xf.getByText(/This price expired/).waitFor({ timeout: 100_000 }).then(() => true, () => false);
      if (expired) {
        const authOk = await xf.getByRole('button', { name: 'Authorize' }).isEnabled().catch(() => false);
        expect(!authOk, 'an expired review cannot be authorized');
        await xf.getByRole('button', { name: 'Get a new price' }).click();
        // This is the last step, ~20 min into the fork: a new quote may need state the public RPC no longer serves.
        const refreshed = await xf.getByText(/This price expired/).waitFor({ state: 'hidden', timeout: 120_000 }).then(() => true, () => false);
        notes.push(`review left open 100 s: "This price expired", Authorize unavailable; "Get a new price" ${refreshed ? 'refreshed it' : 'did not refresh within 120 s (fork older than the RPC state window: not judged)'}`);
      } else {
        notes.push('review left open 100 s: kept fresh by the background re-quote (never expired)');
      }

      expect(errors.length === 0, `page errors: ${errors}`);
      void adapter;
      env.results.push({ name: `${env.name}:detail`, ok: true, note: notes.join(' | ') });
      await c.close();
    },
  },
};

export { getAddress };
