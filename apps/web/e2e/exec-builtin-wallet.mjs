// Built-in Omega Wallet E2E on the LOCAL anvil fork of 4663 (omega-exec.mjs). No mock wallet and no injected
// provider: the page creates a NEW wallet with the built-in wallet (a fresh phrase generated in the browser for this
// test only, synthetic, never reused), passes the backup check, gets 5 test ETH on the fork (anvil_setBalance), and
// swaps 0.01 ETH → USDG through Omega's adapter. The transaction is signed in the page only after "Approve and send"
// in the approval sheet, and sent through the app's Robinhood Chain RPC URL, which this harness answers from the
// LOCAL fork (ctx forkSends): nothing reaches a real network.
// Also checked: Reject in the sheet sends nothing; a reload locks the wallet (password needed again); no phrase word
// sequence in localStorage or IndexedDB.
import { toHex } from 'viem';
import { rpc, tokenBalance, USDG, WETH } from './omega-exec.mjs';
import { fillAmount, lastReceiptTo, swapContract, swapFacts, waitFor } from './exec-tests.mjs';

const expect = (c, m) => {
  if (!c) throw new Error(m);
};
const PASSWORD = 'e2e only: synthetic wallet password';

async function createWallet(page) {
  await page.getByTestId('ow-create').first().click();
  await page.getByTestId('ow-password').fill(PASSWORD);
  await page.getByTestId('ow-password2').fill(PASSWORD);
  await page.getByTestId('ow-create-submit').click();
  await page.getByTestId('ow-words').waitFor({ timeout: 30_000 });
  const words = await page.locator('[data-testid="ow-words"] .ow-words__w').allInnerTexts();
  expect(words.length === 24, `24 words shown: ${words.length}`);
  await page.getByTestId('ow-wrote').check();
  await page.getByTestId('ow-to-check').click();
  for (const inp of await page.locator('input[data-testid^="ow-check-"]').all()) {
    const i = Number((await inp.getAttribute('data-testid')).split('-').pop());
    await inp.fill(words[i]);
  }
  await page.getByTestId('ow-check-submit').click();
  await page.getByTestId('ow-done').click();
  await page.getByLabel('Connected wallet').waitFor();
  return words;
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

/** Wait for the approval sheet, check it shows the safety check, then approve (or reject). */
async function answerSheet(page, approve) {
  const sheet = page.getByTestId('ow-approval');
  await sheet.waitFor({ timeout: 60_000 });
  const verdict = await page.getByTestId('ow-verdict').getAttribute('data-verdict');
  const text = (await sheet.innerText()).replace(/\s+/g, ' ');
  if (!approve) {
    await page.getByTestId('ow-reject').click();
    await sheet.waitFor({ state: 'detached' });
    return { verdict, text };
  }
  if (await page.getByTestId('ow-risk-ack').count()) await page.getByTestId('ow-risk-ack').check();
  const btn = page.getByTestId('ow-approve');
  await page.waitForFunction(() => !document.querySelector('[data-testid="ow-approve"]')?.disabled, null, { timeout: 60_000 }).catch(async () => {
    throw new Error(`Approve stays disabled: ${(await sheet.innerText()).replace(/\s+/g, ' ').slice(0, 500)}`);
  });
  await btn.click();
  await sheet.waitFor({ state: 'detached', timeout: 60_000 }).catch(async () => {
    throw new Error(`sheet did not close: ${(await sheet.innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 500)}`);
  });
  return { verdict, text };
}

export const builtinWalletExecTests = {
  /** Create the built-in wallet in the page, fund it on the fork, swap ETH → USDG through Omega with the approval sheet. */
  async exec_builtin_wallet_swap(browser, env) {
    const { fork } = env;
    const { adapter, collector } = swapContract(fork);
    const { c, page, errors } = await env.ctx(browser, { forkRpc: fork.url, forkSends: true });
    await page.goto(`${env.base}/swap`);
    const words = await createWallet(page);
    const rec = await storedRecord(page);
    const me = rec.accounts[0].address.toLowerCase();
    const card = (await page.getByLabel('Connected wallet').innerText()).replace(/\s+/g, ' ');
    expect(/Omega Wallet \(built in\)/.test(card) && /Unlocked/.test(card), `wallet card: ${card}`);
    // Storage hygiene: encrypted record only; no run of phrase words anywhere in localStorage / IndexedDB.
    const ls = await page.evaluate(() => JSON.stringify(localStorage));
    const phraseRun = words.slice(3, 6).join(' ');
    expect(!ls.includes(phraseRun) && !JSON.stringify(rec).includes(phraseRun) && typeof rec.ct === 'string', 'no phrase in browser storage');
    await rpc(fork.url, 'anvil_setBalance', [me, toHex(5n * 10n ** 18n)]);

    // 1) Reject: nothing is sent.
    await fillAmount(page, '0.01');
    await page.locator('[data-route-mode="omega"]').waitFor({ timeout: 180_000 });
    // One-click swap: the Swap button goes straight to the wallet (here the built-in wallet's own sheet).
    const nonce0 = Number(await rpc(fork.url, 'eth_getTransactionCount', [me, 'latest']));
    await page.getByTestId('swap-review-btn').click().catch(async (e) => {
      throw new Error(`${e.message.split('\n')[0]} · page: ${(await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 700)}`);
    });
    const rejected = await answerSheet(page, false);
    expect(/Network fee/.test(rejected.text) && /Sends 0\.01 ETH/.test(rejected.text) && /No known risk|Check carefully|High risk/.test(rejected.text), `sheet shows the review: ${rejected.text.slice(0, 300)}`);
    await page.waitForTimeout(1500);
    expect(Number(await rpc(fork.url, 'eth_getTransactionCount', [me, 'latest'])) === nonce0, 'reject sent nothing');

    // 2) Approve: signed in the page, sent to the (fork-answered) RPC, swap through the adapter with the fee.
    await page.goto(`${env.base}/swap`).catch(() => undefined);
    // A full page load locks the wallet: unlock again (the session key never leaves memory).
    await page.getByTestId('ow-open').waitFor();
    expect((await page.getByTestId('ow-open').innerText()).includes('Unlock'), 'reload locked the wallet');
    await page.getByTestId('ow-open').click();
    await page.getByTestId('ow-unlock-password').fill(PASSWORD);
    await page.getByTestId('ow-unlock-submit').click();
    await page.getByLabel('Connected wallet').waitFor();
    await fillAmount(page, '0.01');
    await page.locator('[data-route-mode="omega"]').waitFor({ timeout: 180_000 });
    const usdg0 = await tokenBalance(fork.url, USDG, me);
    const before = Number(await rpc(fork.url, 'eth_blockNumber'));
    await page.getByTestId('swap-review-btn').click();
    const approved = await answerSheet(page, true);
    const receipt = await waitFor(async () => {
      const x = await lastReceiptTo(fork.url, me, adapter);
      return x && Number(x.blockNumber) > before ? x : null;
    }, 60_000, 'swap mined');
    expect(receipt.status === '0x1', 'swap succeeded on the fork');
    const f = swapFacts(receipt, adapter, collector);
    expect(f.ev && f.ev.user.toLowerCase() === me, `UniversalSwapExecuted for the built-in account: ${f.ev?.user}`);
    expect(f.ev.feeToken.toLowerCase() === WETH && f.ev.feeAmount === 3n * 10n ** 13n, `fee 0.30% in WETH: ${f.ev.feeAmount}`);
    const usdg1 = await tokenBalance(fork.url, USDG, me);
    expect(usdg1 - usdg0 === f.ev.amountOut && usdg1 > usdg0, `USDG received ${usdg1 - usdg0}`);
    const tx = await rpc(fork.url, 'eth_getTransactionByHash', [receipt.transactionHash]);
    expect(tx.from.toLowerCase() === me && Number(tx.chainId) === 4663 && Number(tx.type) === 2, `signed EIP-1559 tx on 4663 from the built-in account (type ${tx.type}, chain ${tx.chainId})`);
    // One-click swap: the page confirms it in place (no review screen with a status line).
    await page.getByTestId('tx-confirmed').waitFor({ timeout: 60_000 });
    expect(errors.length === 0, `page errors: ${errors}`);
    env.results.push({ name: 'exec_builtin_wallet_swap:detail', ok: true, note: `built-in wallet ${me} created in the page (24 words, backup checked); reject sent nothing; reload locked it; approved swap 0.01 ETH → ${usdg1 - usdg0} USDG via adapter ${adapter}, fee ${f.ev.feeAmount} WETH; sheet verdict ${approved.verdict}; tx ${receipt.transactionHash}` });
    if (!env.noShots) await env.tallShot(page, `${env.shots}/state-builtin-wallet-swap-1440.png`);
    await c.close();
  },
};
