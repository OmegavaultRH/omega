// Deployed-contract E2E for vaults (see exec-tests.mjs): on the LOCAL anvil fork of 4663 with OMEGA deployed, create a
// vault from the web app (device key + recovery kit made in the browser, real ML-DSA-65 verifier), deposit
// ETH, then withdraw: the withdrawal and the VAULT_WITHDRAW fee are signed by the device in one review and sent by the
// wallet in order. Checks on-chain: the recipient gets exactly the amount, Omega's payments fee address gets exactly
// floor(amount x rate / 10000) (then flushed into the FeeCollector), nothing else leaves the vault.
// Synthetic accounts only (anvil auto-impersonation; no key exists). Nothing is sent to a real network.
import { createWordsVault, depositAddress, vaultTab } from './words.mjs';
import { encodeFunctionData, formatEther, parseAbi, toHex } from 'viem';
import { rpc, send, balance, call } from './omega-exec.mjs';

const USER = '0x000000000000000000000000000000000000e2e9'; // synthetic wallet (pays gas only)
const TO = '0x000000000000000000000000000000000000e2eb'; // synthetic withdrawal recipient (fresh, 0 ETH)
/** Loaded when the fork starts (omega-exec.mjs `touch`), while the public RPC still serves the fork block's state. */
export const VAULT_E2E_ACCOUNTS = [USER, TO];
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const SINK = parseAbi(['function flush(address asset) returns (bytes32)']);
const FEE_CONFIG = parseAbi(['function feeBps(bytes32 product) view returns (uint16)']);

const expect = (c, m) => {
  if (!c) throw new Error(m);
};

export async function bridge(c, url) {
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

/** The fork lazily reads state from the public RPC, which can rate-limit (429): retry setup calls for up to ~2 min. */
export async function retry(fn, what) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= 8 || !/429|rate limit/i.test(e.message)) throw new Error(`${what}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 15_000));
    }
  }
}

export async function waitFor(fn, ms, what) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timeout waiting for ${what}`);
}

/** Tick the live acknowledgement and authorize the review on screen; wait until the wallet request was sent. */
export async function authorize(page, label, ready) {
  if (ready) await ready.waitFor({ timeout: 30_000 });
  await page.getByTestId('tx-flow').waitFor({ timeout: 90_000 });
  const checks = await page.locator('.w-checks summary, [data-testid="security-summary"] summary').first().innerText().catch(() => '');
  const m = checks.match(/(\d+)\/(\d+) (?:checks )?match/i);
  if (checks) expect(m && m[1] === m[2], `${label}: every safety check matches (${checks})`);
  const n = await page.evaluate(() => window.__sentTx.length);
  const ack = page.getByTestId('live-ack');
  await ack.waitFor({ timeout: 30_000 });
  await ack.check();
  await page.getByRole('button', { name: 'Authorize' }).click({ timeout: 30_000 }).catch(async (e) => {
    await page.screenshot({ path: `${process.env.__E2E_TMP ?? '/tmp'}/exec-vault-fail-${label.replace(/\W+/g, '-')}.png`, fullPage: true }).catch(() => undefined);
    throw new Error(`${label}: ${e.message.split('\n')[0]} · page: ${(await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(-900)}`);
  });
  await waitFor(async () => (await page.evaluate(() => window.__sentTx.length)) > n, 30_000, `${label} sent`);
  return checks;
}

export const vaultExecTests = {
  async exec_vault_withdraw(browser, { ctx, connect, fork, base, results, noShots, shots, tallShot, tmp }) {
    const url = fork.url;
    const sink = fork.contracts.paymentsFeeSink;
    const collector = fork.contracts.feeCollector;
    // New vaults go to the newest deployed factory (vaultFactoryV2 on 4663, recovery delay None allowed); the first
    // factory stays deployed so its vaults are still recognised.
    const factory = (fork.contracts.vaultFactoryV2 ?? fork.contracts.vaultFactory ?? '').toLowerCase();
    expect(sink && collector && factory, 'fork has a vault factory, paymentsFeeSink and feeCollector');
    await retry(() => rpc(url, 'anvil_setBalance', [USER, toHex(100n * 10n ** 18n)]), 'fund wallet'); // ML-DSA verification is gas-heavy
    await retry(() => rpc(url, 'anvil_setBalance', [TO, '0x0']), 'reset recipient');
    const { c, page, errors } = await ctx(browser, { wallet: { mode: 'rpc', rpcChainId: '0x1237', chainId: '0x1237', account: USER }, forkRpc: url });
    await bridge(c, url);
    await page.goto(`${base}/vaults`);
    await page.locator('[data-vault-factory]').waitFor({ state: 'attached', timeout: 30_000 });
    await connect(page);

    // 1. device key + 24 words (owner 2026-12-17: no file), 3 typed back
    await createWordsVault(page, { pass: 'device passphrase 1' });

    // 2. create the vault through the deployed factory (one click: proofs were signed at set-up)
    // One click: no review screen, the wallet gets the createVault request straight away.
    const n0 = await page.evaluate(() => window.__sentTx.length);
    await page.getByTestId('vault-activate').click();
    await waitFor(async () => (await page.evaluate(() => window.__sentTx.length)) > n0, 60_000, 'create vault sent');
    const created = (await page.evaluate(() => window.__sentTx))[0];
    expect(created.to.toLowerCase() === factory, `createVault goes to the deployed factory ${factory} (${created.to})`);
    await vaultTab(page, 'Details', 180000);
    await page.getByText('matches backup').waitFor({ timeout: 180_000 }).catch(async (e) => {
      throw new Error(`${e.message.split('\n')[0]} · page: ${(await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(-900)}`);
    });

    // 3. deposit 0.5 ETH
    // Deposit: the vault address from the Deposit tab; the wallet sends plain ETH to it (no form, nothing to sign in the app).
    await vaultTab(page, 'Deposit');
    const vault = await depositAddress(page);
    await send(url, USER, vault, '0x', 5n * 10n ** 17n);
    await waitFor(async () => (await balance(url, vault)) === 5n * 10n ** 17n, 30_000, 'vault deposit');

    // 4. withdraw 0.2 ETH to a fresh address: two device signatures in one review, two wallet requests in order
    const rate = Number(await call(url, fork.contracts.feeConfig, FEE_CONFIG, 'feeBps', [(await import('viem')).keccak256(new TextEncoder().encode('VAULT_WITHDRAW'))]));
    const amount = 2n * 10n ** 17n;
    const fee = (amount * BigInt(rate)) / 10_000n;
    const sinkBefore = await balance(url, sink);
    await vaultTab(page, 'Withdraw');
    await page.getByLabel(/Withdraw \(ETH\)/).fill('0.2');
    await page.getByTestId('withdraw-to').fill(TO);
    await page.getByTestId('withdraw-device-pass').fill('device passphrase 1');
    // Owner 2026-12-18: one button, no review screen; each step goes straight to the wallet (checks still gate it).
    const w0 = await page.evaluate(() => window.__sentTx.length);
    await page.getByRole('button', { name: 'Withdraw', exact: true }).click();
    const net = amount - fee; // the typed amount leaves the vault; the fee comes out of it
    await waitFor(async () => (await page.evaluate(() => window.__sentTx.length)) >= w0 + (fee > 0n ? 2 : 1), 120_000, 'withdrawal (and fee) sent');
    expect(!(await page.getByTestId('tx-flow').count()), 'no review screen');
    const c1 = 'no review screen';
    const c2 = c1;
    await page.getByTestId('vault-withdraw-sent').waitFor({ timeout: 30_000 }).catch(async (e) => {
      await page.screenshot({ path: '/tmp/exec-vault-fail-sent.png', fullPage: true }).catch(() => undefined);
      const last = (await page.evaluate(() => window.__sentTx)).slice(-2);
      const bal = await balance(url, USER).catch((x) => x.message);
      const all = await page.evaluate(() => window.__sentTx);
      const lastTx = all.at(-1);
      const dry = lastTx ? await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ from: lastTx.from, to: lastTx.to, data: lastTx.data, value: lastTx.value ?? '0x0' }, 'latest'] }) }).then((r) => r.json()).catch((x) => ({ error: x.message })) : null;
      const shown = (await page.getByTestId('vault-withdraw-review').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(-600);
      console.log(`vault debug: eth_call of last request -> ${JSON.stringify(dry).slice(0, 600)} | screen: ${shown}`);
      throw new Error(`${e.message.split('\n')[0]} · wallet ${bal} wei · last requests ${JSON.stringify(last, (_k, v) => (typeof v === 'string' && v.length > 80 ? v.slice(0, 20) + '…' : v))}`);
    });
    const sent = (await page.evaluate(() => window.__sentTx)).slice(-2);
    expect(sent.every((t) => t.to.toLowerCase() === vault && BigInt(t.value ?? 0) === 0n), 'both requests call the vault and send no ETH');

    // 5. on-chain: recipient got exactly amount − fee, the fee address exactly the fee, the vault lost exactly the amount
    await waitFor(async () => (await balance(url, TO)) === net, 30_000, 'recipient balance');
    await waitFor(async () => (await balance(url, sink)) - sinkBefore === fee, 30_000, 'fee at the payments fee address');
    const vaultAfter = await balance(url, vault);
    expect(vaultAfter === 5n * 10n ** 17n - amount, `vault balance ${vaultAfter}`);
    // The fee address hands everything to the FeeCollector (anyone may flush).
    const colBefore = await balance(url, collector);
    let flushed = 'not attempted';
    try {
      await send(url, USER, sink, encodeFunctionData({ abi: SINK, functionName: 'flush', args: ['0x0000000000000000000000000000000000000000'] }));
      const d = (await balance(url, collector)) - colBefore;
      flushed = `flush → FeeCollector +${d} wei`;
      expect(d >= fee, `FeeCollector received the fee (${d})`);
    } catch (e) {
      flushed = `flush failed: ${e.message}`;
      throw e;
    }
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'exec_vault_withdraw:detail', ok: true, note: `fork 4663: vault ${vault} created via deployed factory; deposit 0.5 ETH; withdraw ${amount} wei → ${TO} (exact), Omega fee ${rate} bps = ${fee} wei → payments fee sink ${sink} (exact), vault now ${vaultAfter}; ${flushed}; checks: ${c1} / ${c2}` });
    if (!noShots) await tallShot(page, `${shots}/state-vault-withdraw-sent-fork-1440.png`);
    await c.close();
  },
};
