// Deployed-contract E2E for the vault lifecycle, LIVE mode (omega-exec.mjs): a fresh anvil fork of 4663 holding the
// REAL deployed vault factory and ML-DSA-65 verifier. Real ML-DSA keys are made in the browser; synthetic wallets only
// (anvil auto-impersonation, no key exists). Nothing is sent to a real network.
//  * exec_vault_link_device: browser A makes a vault; browser B answers A's linking code; A compares the 6-digit code,
//    signs ENROLL_DEVICE; B (its own key) then withdraws with the Omega fee.
//  * exec_vault_recovery: A makes a vault (2-day delay); browser R starts recovery with the kit; A cancels; R starts
//    again; time is moved forward on the fork; R finishes; only R's key is active.
//  * exec_vault_lp: a real Uniswap v3 WETH/USDG position (minted on the fork by the synthetic wallet) is moved into the
//    vault through the app, then taken out (remove all liquidity, collect, burn) with a device signature (LP_WITHDRAW).
import { createWordsVault, depositAddress, readWords, typeBack, vaultTab } from './words.mjs';
import { encodeFunctionData, formatEther, keccak256, parseAbi, toHex, decodeEventLog } from 'viem';
import { rpc, send, balance, call, WETH, USDG } from './omega-exec.mjs';
import { authorize, bridge, retry, waitFor } from './exec-vault.mjs';

const OWNER = '0x000000000000000000000000000000000000e2f1'; // synthetic wallet of the vault's first browser
const OTHER = '0x000000000000000000000000000000000000e2f2'; // synthetic wallet of the second / recovering browser
const TO = '0x000000000000000000000000000000000000e2f3'; // synthetic withdrawal recipient (fresh, 0 ETH)
const LP = '0x000000000000000000000000000000000000e2f4'; // synthetic wallet that mints the LP position
export const LIFECYCLE_E2E_ACCOUNTS = [OWNER, OTHER, TO, LP];

const NPM = '0x73991a25c818bf1f1128deaab1492d45638de0d3';
const V3_FACTORY = '0x1f7d7550b1b028f7571e69a784071f0205fd2efa';
const VAULT = parseAbi([
  'function isDeviceActive(bytes32) view returns (bool)',
  'function activeDeviceCount() view returns (uint32)',
  'function pendingRecovery() view returns (bytes32 newDeviceKeyHash, uint64 executeAfter)',
  'function deviceEpoch() view returns (uint64)',
  'function recoveryNonce() view returns (uint256)',
  'function recoveryKeyHash() view returns (bytes32)',
  'function recoveryDelay() view returns (uint64)',
  'function nonce() view returns (uint256)',
  'event DeviceEnrolled(bytes32 indexed keyHash, bytes32 challengeHash, uint64 epoch)',
]);
const DEVICE_ENROLLED = keccak256(new TextEncoder().encode('DeviceEnrolled(bytes32,bytes32,uint64)'));

/** Device key hashes in enrollment order, from the vault's own DeviceEnrolled events on the fork. */
async function enrolledKeys(url, vault) {
  const logs = await rpc(url, 'eth_getLogs', [{ address: vault, topics: [DEVICE_ENROLLED], fromBlock: '0x' + (Number(await rpc(url, 'eth_blockNumber')) - 2000).toString(16), toBlock: 'latest' }]);
  return logs.map((l) => l.topics[1].toLowerCase());
}

/**
 * Give this browser the vault's key from the 24 words: Import vault (words + new passphrase; starts the recovery by
 * itself) when the vault is not shown yet, otherwise "Add this browser" / "Start again" on its card.
 */
async function addThisBrowser(page, words, pass = 'recovered device passphrase') {
  // After a reload the saved vault card renders a moment after the page: wait briefly before choosing the path.
  await page.getByTestId('vault-record').first().waitFor({ timeout: 8_000 }).catch(() => undefined);
  if (!(await page.getByTestId('vault-record').count())) {
    await page.getByTestId('vault-import-open').click();
    await page.getByTestId('vault-import-words').fill(words.join(' '));
    await page.getByTestId('vault-import-pass').fill(pass);
    await page.getByTestId('vault-import-pass2').fill(pass);
    await page.getByTestId('vault-import-submit').click();
    return;
  }
  await page.getByTestId('vault-add-browser-start').first().click({ timeout: 90_000 });
  await page.getByTestId('recover-words').fill(words.join(' '));
  await page.getByTestId('recover-pass').fill(pass);
  await page.getByTestId('recover-pass2').fill(pass);
  await page.getByTestId('recover-start').click();
}

/** B (its own browser profile) links to A's vault: A shows the code, B answers, A compares the code and approves. */
async function linkSecond(A, B, url, vault, label = 'Second browser') {
  await vaultTab(A.page, 'Devices');
  await A.page.getByTestId('pair-start').click();
  const offer = await A.page.getByTestId('pair-offer-text').inputValue();
  // On B: Import vault → "I have a linking code instead".
  await B.page.getByTestId('vault-import-open').click();
  await B.page.getByTestId('vault-import-use-code').click();
  await B.page.getByTestId('link-offer').fill(offer).catch(async (e) => {
    throw new Error(`${e.message.split('\n')[0]} · page: ${(await B.page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 900)}`);
  });
  await B.page.getByTestId('link-offer-check').click();
  await B.page.getByText('Omega vault').first().waitFor({ timeout: 30_000 });
  await B.page.getByTestId('link-label').fill(label);
  await B.page.getByTestId('link-pass').fill('second device passphrase');
  await B.page.getByTestId('link-pass2').fill('second device passphrase');
  await B.page.getByTestId('link-answer-make').click();
  await B.page.getByTestId('link-answer-text').waitFor({ timeout: 60_000 });
  const answer = await B.page.getByTestId('link-answer-text').inputValue();
  const sas = (await B.page.getByTestId('link-sas').innerText()).trim();
  await A.page.getByTestId('pair-answer').fill(answer);
  await A.page.getByTestId('pair-check').click();
  await A.page.getByTestId('pair-code').fill(sas);
  await A.page.getByTestId('pair-device-pass').fill(DEVICE_PASS);
  await A.page.getByTestId('pair-sign').click();
  await authorize(A.page, 'add device');
  await waitFor(async () => Number(await call(url, vault, VAULT, 'activeDeviceCount')) === 2, 60_000, 'two active devices');
  await B.page.getByTestId('link-done').waitFor({ state: 'visible', timeout: 90_000 }).catch(async (e) => {
    throw new Error(`${e.message.split('\n')[0]} (the vault lists 2 devices) · B: ${(await B.page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 700)}`);
  });
}
const FEE_CONFIG = parseAbi(['function feeBps(bytes32 product) view returns (uint16)']);
const WETH_ABI = parseAbi(['function deposit() payable', 'function approve(address,uint256) returns (bool)', 'function balanceOf(address) view returns (uint256)']);
const V3 = parseAbi([
  'function getPool(address,address,uint24) view returns (address)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16, uint16, uint16, uint8, bool)',
  'function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline) p) payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'function ownerOf(uint256) view returns (address)',
  'function positions(uint256) view returns (uint96, address, address, address, uint24, int24, int24, uint128, uint256, uint256, uint128, uint128)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
]);

const expect = (c, m) => {
  if (!c) throw new Error(m);
};
const DEVICE_PASS = 'device passphrase 1';

async function open(browser, env, account) {
  const { c, page, errors } = await env.ctx(browser, { wallet: { mode: 'rpc', rpcChainId: '0x1237', chainId: '0x1237', account }, forkRpc: env.fork.url });
  await bridge(c, env.fork.url);
  await page.goto(`${env.base}/vaults`);
  await page.locator('[data-vault-factory]').waitFor({ state: 'attached', timeout: 30_000 });
  await ensureConnected(page, env);
  return { c, page, errors };
}

const log = (m) => console.log(`  · ${m}`);

/** Connect the mock wallet unless the page already reconnected it (after a reload the session comes back by itself). */
async function ensureConnected(page, env) {
  const connected = page.getByLabel('Connected wallet');
  try {
    await connected.waitFor({ timeout: 4_000 });
    return;
  } catch {}
  await env.connect(page);
}

const screen = async (page) => (await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(-900);

/** Create a vault through the UI (device key, 24 words, activate via the deployed factory). Returns { vault, words }. */
async function createVault(page, env, { days = 7 }) {
  const words = await createWordsVault(page, { pass: DEVICE_PASS, days });
  const n0 = await page.evaluate(() => window.__sentTx.length);
  await page.getByTestId('vault-activate').click();
  await waitFor(async () => (await page.evaluate(() => window.__sentTx.length)) > n0, 60_000, 'create vault sent');
  const created = (await page.evaluate(() => window.__sentTx)).at(-1);
  // New vaults go to the newest deployed factory (vaultFactoryV2 on 4663), as in exec-vault.mjs.
  const factory = (env.fork.contracts.vaultFactoryV2 ?? env.fork.contracts.vaultFactory ?? '').toLowerCase();
  expect(created.to.toLowerCase() === factory, `createVault goes to the deployed factory ${factory} (${created.to})`);
  await vaultTab(page, 'Details', 180000);
  await page.getByText('matches backup').waitFor({ timeout: 180_000 }).catch(async (e) => {
    throw new Error(`${e.message.split('\n')[0]} · page: ${await screen(page)}`);
  });
  // The vault's address is on its Deposit tab (the Details tab no longer prints it), as in exec-vault.mjs.
  await vaultTab(page, 'Deposit');
  const vault = await depositAddress(page);
  await vaultTab(page, 'Details');
  return { vault, words };
}

/** Deposit = a plain ETH send to the address on the Deposit tab, from any wallet (here the synthetic OWNER). */
async function deposit(page, url, vault, eth) {
  await vaultTab(page, 'Deposit');
  expect((await depositAddress(page)) === vault, 'the Deposit tab shows this vault');
  const want = BigInt(Math.round(eth * 1e6)) * 10n ** 12n;
  await send(url, OWNER, vault, '0x', want);
  await waitFor(async () => (await balance(url, vault)) >= want, 30_000, 'vault deposit');
}

export const lifecycleExecTests = {
  async exec_vault_link_device(browser, env) {
    const { fork, tmp, results } = env;
    const url = fork.url;
    for (const a of [OWNER, OTHER]) await retry(() => rpc(url, 'anvil_setBalance', [a, toHex(100n * 10n ** 18n)]), 'fund wallets');
    await retry(() => rpc(url, 'anvil_setBalance', [TO, '0x0']), 'reset recipient');
    const A = await open(browser, env, OWNER);
    const { vault } = await createVault(A.page, env, {});
    log(`vault ${vault} created`);
  await deposit(A.page, url, vault, 0.5);
  log('deposited 0.5 ETH');

    // A shows the one-time linking code; B (a separate browser profile, its own key store) answers it.
    await vaultTab(A.page, 'Devices');
    await A.page.getByTestId('pair-start').click();
    const offer = await A.page.getByTestId('pair-offer-text').inputValue();
    expect(offer.startsWith('omega-pair:v1?c=4663&v=' + vault), `offer names the vault: ${offer}`);
    const B = await open(browser, env, OTHER);
    // The linking-code field sits behind Import vault → "I have a linking code instead", as in linkSecond.
    await B.page.getByTestId('vault-import-open').click();
    await B.page.getByTestId('vault-import-use-code').click();
    await B.page.getByTestId('link-offer').fill(offer);
    await B.page.getByTestId('link-offer-check').click();
    await B.page.getByText('Omega vault').first().waitFor({ timeout: 30_000 });
    await B.page.getByTestId('link-label').fill('Second browser');
    await B.page.getByTestId('link-pass').fill('second device passphrase');
    await B.page.getByTestId('link-pass2').fill('second device passphrase');
    await B.page.getByTestId('link-answer-make').click();
    await B.page.getByTestId('link-answer-text').waitFor({ timeout: 60_000 });
    const answer = await B.page.getByTestId('link-answer-text').inputValue();
    const sasB = (await B.page.getByTestId('link-sas').innerText()).trim();
    expect(/^\d{3} \d{3}$/.test(sasB), `B shows a 6-digit code (${sasB})`);

    // A receives the answer, shows the same code; a wrong typed code is refused, the right one goes to review.
    await A.page.getByTestId('pair-answer').fill(answer);
    await A.page.getByTestId('pair-check').click();
    const sasA = (await A.page.getByTestId('pair-sas').innerText()).trim();
    expect(sasA === sasB, `same code on both screens (${sasA} / ${sasB})`);
    const wrong = sasA === '000 000' ? '000 001' : '000 000';
    await A.page.getByTestId('pair-code').fill(wrong);
    await A.page.getByTestId('pair-device-pass').fill(DEVICE_PASS);
    await A.page.getByTestId('pair-sign').click();
    await A.page.getByText(/code you typed is not the code/).waitFor({ timeout: 10_000 });
    await A.page.getByTestId('pair-code').fill(sasB);
    await A.page.getByTestId('pair-device-pass').fill(DEVICE_PASS);
    await A.page.getByTestId('pair-sign').click();
    const checks = await authorize(A.page, 'add device');
    log(`enrollDevice sent (code ${sasA})`);
    const enroll = (await A.page.evaluate(() => window.__sentTx)).at(-1);
    expect(enroll.to.toLowerCase() === vault && enroll.data.startsWith('0x'), 'enrollDevice goes to the vault');

    // B sees its key active on the vault, then withdraws with its own key (two device signatures, fee from the live table).
    await B.page.getByTestId('link-done').waitFor({ state: 'visible', timeout: 90_000 }).catch(async (e) => {
      throw new Error(`${e.message.split('\n')[0]} · B: ${await screen(B.page)}`);
    });
    const count = await call(url, vault, VAULT, 'activeDeviceCount');
    expect(Number(count) === 2, `two active devices (${count})`);
    await B.page.reload();
    await ensureConnected(B.page, env);
    const rate = Number(await call(url, fork.contracts.feeConfig, FEE_CONFIG, 'feeBps', [keccak256(new TextEncoder().encode('VAULT_WITHDRAW'))]));
    const amount = 10n ** 17n;
    const fee = (amount * BigInt(rate)) / 10_000n;
    const sink = fork.contracts.paymentsFeeSink;
    const sinkBefore = await balance(url, sink);
    const vaultBefore = await balance(url, vault);
    await vaultTab(B.page, 'Withdraw');
    await B.page.getByLabel(/Withdraw \(ETH\)/).waitFor({ timeout: 60_000 });
    await B.page.getByLabel(/Withdraw \(ETH\)/).fill('0.1');
    await B.page.getByTestId('withdraw-to').fill(TO);
    await B.page.getByTestId('withdraw-device-pass').fill('second device passphrase');
    await B.page.getByRole('button', { name: 'Withdraw', exact: true }).click();
    await waitFor(async () => (await balance(url, TO)) === amount - fee, 60_000, 'recipient balance');
    await waitFor(async () => (await balance(url, sink)) - sinkBefore === fee, 30_000, 'fee at the payments fee address');
    const vaultAfter = await balance(url, vault);
    expect(vaultBefore - vaultAfter === amount, `vault paid exactly the amount, fee included (${vaultBefore - vaultAfter})`);
    expect(A.errors.length === 0 && B.errors.length === 0, `page errors: ${A.errors} ${B.errors}`);
    results.push({ name: 'exec_vault_link_device:detail', ok: true, note: `vault ${vault}: linked second browser (code ${sasA} on both screens, wrong typed code refused, checks ${checks}); 2 active devices; linked key withdrew ${amount} wei in total: ${amount - fee} wei → ${TO} (exact) + Omega fee ${rate} bps = ${fee} wei → payments sink (exact)` });
    await A.c.close();
    await B.c.close();
  },

  async exec_vault_recovery(browser, env) {
    const { fork, tmp, results } = env;
    const url = fork.url;
    for (const a of [OWNER, OTHER]) await retry(() => rpc(url, 'anvil_setBalance', [a, toHex(100n * 10n ** 18n)]), 'fund wallets');
    const A = await open(browser, env, OWNER);
    const { vault, words } = await createVault(A.page, env, { days: 2 });
    const R = await open(browser, env, OTHER);

    const start = async (label) => {
      // Import vault with the 24 words, then "Add this browser" on its card (a recovery into this browser's new key).
      const n0 = await R.page.evaluate(() => window.__sentTx.length);
      await addThisBrowser(R.page, words);
      // Straight to the wallet (no review screen); the decoded checks still gate the send.
      await waitFor(async () => (await R.page.evaluate(() => window.__sentTx.length)) > n0, 90_000, `${label} sent`).catch(async (e) => {
        throw new Error(`${e.message} · page: ${(await R.page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 900)}`);
      });
      const c = 'sent without a review screen';
      const [pk, after] = await waitFor(async () => {
        const p = await call(url, vault, VAULT, 'pendingRecovery');
        return p[1] !== 0n ? p : null;
      }, 60_000, `${label}: pending recovery`);
      return { pk: pk.toLowerCase(), after, checks: c };
    };

    // 1. Start from the kit (new browser, all other devices "lost").
    log(`vault ${vault} created (2-day delay)`);
    const first = await start('start recovery');
    log(`recovery 1 started → ${first.pk.slice(0, 10)}`);
    const n1 = await call(url, vault, VAULT, 'recoveryNonce');
    // 2. The owner's device sees the countdown and cancels.
    await A.page.reload();
    await ensureConnected(A.page, env);
    await A.page.getByTestId('recovery-panel').waitFor({ timeout: 60_000 });
    const countdown = (await A.page.getByTestId('recovery-panel').innerText()).replace(/\s+/g, ' ');
    expect(/Time left\s*\d d \d\d h/.test(countdown), `countdown shown: ${countdown.slice(0, 300)}`);
    await A.page.getByTestId('recovery-cancel-pass').fill(DEVICE_PASS);
    await A.page.getByTestId('recovery-cancel').click();
    await authorize(A.page, 'cancel recovery');
    await waitFor(async () => (await call(url, vault, VAULT, 'pendingRecovery'))[1] === 0n, 60_000, 'recovery cancelled');
    log('recovery cancelled by the owner device');
    // 3. Start again (new recovery number), then move the fork's clock past the delay and finish.
    await R.page.reload();
    await ensureConnected(R.page, env);
    const second = await start('start recovery again');
    expect(second.pk !== first.pk, 'a fresh key for the second attempt');
    const n2 = await call(url, vault, VAULT, 'recoveryNonce');
    expect(n2 === n1 + 1n, `recovery nonce moved on (${n1} → ${n2})`);
    const head = await rpc(url, 'eth_getBlockByNumber', ['latest', false]);
    await rpc(url, 'evm_increaseTime', [Number(second.after - BigInt(head.timestamp)) + 60]);
    await rpc(url, 'evm_mine', []);
    await R.page.reload();
    await ensureConnected(R.page, env);
    // Ready: this browser's own recovery is finished straight from the wallet, without a click.
    await waitFor(async () => (await call(url, vault, VAULT, 'pendingRecovery'))[1] === 0n && (await call(url, vault, VAULT, 'isDeviceActive', [second.pk])), 60_000, 'recovery finished');
    const epoch = await call(url, vault, VAULT, 'deviceEpoch');
    const count = await call(url, vault, VAULT, 'activeDeviceCount');
    expect(epoch === 1n && Number(count) === 1, `epoch ${epoch}, active ${count}`);
    expect(!(await call(url, vault, VAULT, 'isDeviceActive', [first.pk])), 'the cancelled key never became active');
    expect(A.errors.length === 0 && R.errors.length === 0, `page errors: ${A.errors} ${R.errors}`);
    results.push({ name: 'exec_vault_recovery:detail', ok: true, note: `vault ${vault} (2-day delay): recovery 1 → new key ${first.pk.slice(0, 10)}… (checks ${first.checks}), cancelled from the owner's device; recovery 2 → ${second.pk.slice(0, 10)}… (nonce ${n1}→${n2}); clock +${Number(second.after - BigInt(head.timestamp)) + 60} s; finished: epoch ${epoch}, ${count} active device (the recovered key)` });
    await A.c.close();
    await R.c.close();
  },

  async exec_vault_revoke_device(browser, env) {
    const { fork, tmp, results } = env;
    const url = fork.url;
    for (const a of [OWNER, OTHER]) await retry(() => rpc(url, 'anvil_setBalance', [a, toHex(100n * 10n ** 18n)]), 'fund wallets');
    const A = await open(browser, env, OWNER);
    const { vault } = await createVault(A.page, env, {});
    const B = await open(browser, env, OTHER);
    await linkSecond(A, B, url, vault);
    const [aKey, bKey] = await enrolledKeys(url, vault);
    expect(aKey && bKey && aKey !== bKey, `two enrolled keys (${aKey} ${bKey})`);
    log(`vault ${vault}: B linked (${bKey.slice(0, 10)}…)`);
    const nonceBefore = await call(url, vault, VAULT, 'nonce');
    const balBefore = await balance(url, vault);

    // A sees both devices and removes B (device signature, then the usual review, then the wallet sends it).
    await A.page.reload();
    await ensureConnected(A.page, env);
    await vaultTab(A.page, 'Devices');
    const panel = A.page.getByTestId('devices-panel');
    await panel.waitFor({ timeout: 60_000 });
    await A.page.getByTestId(`revoke-pick-${bKey.slice(2, 10)}`).waitFor({ timeout: 60_000 });
    const listed = (await panel.innerText()).replace(/\s+/g, ' ');
    expect(/This browser/.test(listed) && /Second browser|Another device/.test(listed), `both devices listed: ${listed.slice(0, 300)}`);
    await A.page.getByTestId(`revoke-pick-${bKey.slice(2, 10)}`).click();
    await A.page.getByTestId('revoke-pass').fill(DEVICE_PASS);
    await A.page.getByTestId('revoke-sign').click();
    const checks = await authorize(A.page, 'remove device');
    const sent = (await A.page.evaluate(() => window.__sentTx)).at(-1);
    expect(sent.to.toLowerCase() === vault && sent.data.startsWith('0x'), 'revokeDevice goes to the vault');
    await waitFor(async () => !(await call(url, vault, VAULT, 'isDeviceActive', [bKey])), 60_000, 'B removed');
    expect(Number(await call(url, vault, VAULT, 'activeDeviceCount')) === 1, 'one active device left');
    expect(await call(url, vault, VAULT, 'isDeviceActive', [aKey]), 'A still active');
    expect((await call(url, vault, VAULT, 'nonce')) === nonceBefore + 1n, 'one device action used');
    expect((await balance(url, vault)) === balBefore, 'no money moved');
    log('B removed by A');

    // A is now the only device: its own Remove button is disabled (the vault refuses the last device).
    await A.page.getByRole('button', { name: 'Close' }).first().click().catch(() => undefined);
    await A.page.reload();
    await ensureConnected(A.page, env);
    await vaultTab(A.page, 'Devices');
    const selfBtn = A.page.getByTestId(`revoke-pick-${aKey.slice(2, 10)}`);
    await selfBtn.waitFor({ timeout: 60_000 });
    await A.page.waitForFunction((id) => /only device/.test(document.querySelector(`[data-testid="${id}"]`)?.getAttribute('title') ?? ''), `revoke-pick-${aKey.slice(2, 10)}`, { timeout: 60_000 });
    // The longer reason sits behind the (?) next to the heading.
    await A.page.getByTestId('devices-panel').getByRole('button', { name: 'What is this?' }).hover();
    await A.page.getByRole('tooltip').getByText(/only device, so it can’t be removed/).waitFor({ timeout: 10_000 });
    expect(await selfBtn.isDisabled(), 'the last device cannot be removed');

    // B: its key is no longer active, so it gets no withdraw form, only the removed-device notice.
    await B.page.goto(`${env.base}/vaults`);
    await ensureConnected(B.page, env);
    await B.page.getByTestId('vault-record').first().waitFor({ timeout: 60_000 });
    await waitFor(async () => !(await B.page.getByLabel(/Withdraw \(ETH\)/).count()) && /Device removed|revoked|removed/i.test(await B.page.getByTestId('vault-record').first().innerText()), 60_000, 'B shows the removed state');
    expect(A.errors.length === 0 && B.errors.length === 0, `page errors: ${A.errors} ${B.errors}`);
    results.push({ name: 'exec_vault_revoke_device:detail', ok: true, note: `vault ${vault}: B linked, then removed by A (REVOKE_DEVICE ${bKey.slice(0, 10)}…, checks ${checks}): B inactive, 1 active device (A), nonce +1, vault balance unchanged; A's own Remove disabled as the last device; B shows the removed-device state with no withdraw form` });
    await A.c.close();
    await B.c.close();
  },

  async exec_vault_rotate_recovery(browser, env) {
    const { fork, tmp, results } = env;
    const url = fork.url;
    for (const a of [OWNER, OTHER]) await retry(() => rpc(url, 'anvil_setBalance', [a, toHex(100n * 10n ** 18n)]), 'fund wallets');
    const A = await open(browser, env, OWNER);
    const { vault, words: oldKit } = await createVault(A.page, env, { days: 2 });
    const oldHash = (await call(url, vault, VAULT, 'recoveryKeyHash')).toLowerCase();
    log(`vault ${vault} created (2-day delay)`);
    const R = await open(browser, env, OTHER);
    const startRecovery = async (kit) => {
      // Import vault with the 24 words, then "Add this browser" on its card (a recovery into this browser's new key).
      await addThisBrowser(R.page, kit);
    };
    // 1. Someone with the OLD kit starts a recovery (so the change must also cancel it).
    await startRecovery(oldKit);
    await waitFor(async () => (await call(url, vault, VAULT, 'pendingRecovery'))[1] !== 0n, 60_000, 'pending recovery');
    log('recovery with the old kit is waiting');

    // 2. A replaces the kit: new kit made and downloaded, opened again with its passphrase, device signs, 7-day wait.
    await A.page.reload();
    await ensureConnected(A.page, env);
    await vaultTab(A.page, 'Backup');
    await A.page.getByTestId('rotate-open').click({ timeout: 60_000 });
    await A.page.getByRole('button', { name: /^7 days/ }).last().click();
    await A.page.getByTestId('rotate-make').click();
    const newKit = await readWords(A.page, 'rotate-words');
    expect(newKit.join(' ') !== oldKit.join(' '), 'new words differ from the old ones');
    await A.page.getByTestId('rotate-wrote').check();
    await A.page.getByTestId('rotate-to-check').click();
    await typeBack(A.page, newKit, 'rotate');
    await A.page.getByTestId('rotate-device-pass').fill(DEVICE_PASS);
    await A.page.getByTestId('rotate-sign').click();
    await A.page.getByTestId('tx-flow').or(A.page.getByTestId('rotate-error')).first().waitFor({ timeout: 120_000 });
    if (await A.page.getByTestId('rotate-error').isVisible()) throw new Error(`rotate: ${await A.page.getByTestId('rotate-error').innerText()}`);
    const review = (await A.page.getByTestId('tx-flow').innerText()).replace(/\s+/g, ' ');
    expect(/old backup .* stops working/i.test(review) && /waiting now is cancelled/.test(review), `review says what changes: ${review.slice(0, 400)}`);
    const checks = await authorize(A.page, 'replace recovery kit');
    await waitFor(async () => (await call(url, vault, VAULT, 'recoveryKeyHash')).toLowerCase() !== oldHash, 60_000, 'new recovery key on chain');
    const newHash = (await call(url, vault, VAULT, 'recoveryKeyHash')).toLowerCase();
    const delay = await call(url, vault, VAULT, 'recoveryDelay');
    expect(delay === 7n * 86_400n, `delay now 7 days (${delay})`);
    expect((await call(url, vault, VAULT, 'pendingRecovery'))[1] === 0n, 'the waiting recovery was cancelled');
    log(`kit replaced: ${oldHash.slice(0, 10)}… → ${newHash.slice(0, 10)}…, 7 days, waiting recovery cancelled`);
    // A's record follows the vault: the network key matches the (new) kit again.
    await A.page.getByRole('button', { name: 'Close' }).first().click().catch(() => undefined);
    await A.page.reload();
    await ensureConnected(A.page, env);
    await vaultTab(A.page, 'Details', 180000);
    await A.page.getByText('matches backup').waitFor({ timeout: 90_000 });

    // 3. The OLD kit no longer works: the app refuses it before anything is sent.
    await R.page.reload();
    await ensureConnected(R.page, env);
    const sentBefore = (await R.page.evaluate(() => window.__sentTx)).length;
    await startRecovery(oldKit);
    await R.page.getByText('These 24 words are not the backup of this vault.').waitFor({ timeout: 90_000 });
    expect((await R.page.evaluate(() => window.__sentTx)).length === sentBefore, 'nothing sent with the old kit');
    // 4. The NEW kit starts a recovery with the new 7-day wait.
    await R.page.reload();
    await ensureConnected(R.page, env);
    const n0 = await R.page.evaluate(() => window.__sentTx.length);
    await startRecovery(newKit);
    // Straight to the wallet (no review screen), as in exec_vault_recovery.
    await waitFor(async () => (await R.page.evaluate(() => window.__sentTx.length)) > n0, 90_000, 'start recovery with the new kit sent');
    const [, after] = await waitFor(async () => {
      const p = await call(url, vault, VAULT, 'pendingRecovery');
      return p[1] !== 0n ? p : null;
    }, 60_000, 'pending recovery (new kit)');
    const head = await rpc(url, 'eth_getBlockByNumber', ['latest', false]);
    const wait = Number(after) - Number(head.timestamp);
    expect(wait > 6.9 * 86_400 && wait <= 7 * 86_400, `new wait ≈ 7 days (${wait} s)`);
    expect(A.errors.length === 0 && R.errors.length === 0, `page errors: ${A.errors} ${R.errors}`);
    results.push({ name: 'exec_vault_rotate_recovery:detail', ok: true, note: `vault ${vault}: recovery with old kit ${oldHash.slice(0, 10)}… waiting; A replaced the kit (ROTATE_RECOVERY, checks ${checks}) → ${newHash.slice(0, 10)}… (= the new words), delay 2 → 7 days, waiting recovery cancelled; old kit refused by the app (nothing sent); new kit started a recovery with a ${wait} s wait` });
    await A.c.close();
    await R.c.close();
  },

  async exec_vault_lp(browser, env) {
    const { fork, tmp, results } = env;
    // Owner 2026-12-18: Protected liquidity is off the vault page and has no other place in the app yet.
    if (process.env.OMEGA_E2E_LP !== '1') return results.push({ name: 'exec_vault_lp:detail', ok: true, note: 'skipped: Protected liquidity has no place in the app right now (removed from /vaults 2026-12-18)' });
    const url = fork.url;
    await retry(() => rpc(url, 'anvil_setBalance', [LP, toHex(100n * 10n ** 18n)]), 'fund wallet');
    // Setup (not an app flow): the synthetic wallet mints a WETH-only WETH/USDG 0.05% position just above the price.
    const pool = await call(url, V3_FACTORY, V3, 'getPool', [WETH, USDG, 500]);
    const [, tick] = await call(url, pool, V3, 'slot0');
    const tickLower = (Math.floor(Number(tick) / 10) + 20) * 10;
    const tickUpper = tickLower + 1000;
    const amount0 = 2n * 10n ** 17n;
    await send(url, LP, WETH, encodeFunctionData({ abi: WETH_ABI, functionName: 'deposit' }), amount0);
    await send(url, LP, WETH, encodeFunctionData({ abi: WETH_ABI, functionName: 'approve', args: [NPM, amount0] }));
    const head = await rpc(url, 'eth_getBlockByNumber', ['latest', false]);
    const r = await send(url, LP, NPM, encodeFunctionData({ abi: V3, functionName: 'mint', args: [{ token0: WETH, token1: USDG, fee: 500, tickLower, tickUpper, amount0Desired: amount0, amount1Desired: 0n, amount0Min: 0n, amount1Min: 0n, recipient: LP, deadline: BigInt(head.timestamp) + 3600n }] }));
    const mintLog = r.logs.find((l) => l.address.toLowerCase() === NPM && l.topics.length === 4 && BigInt(l.topics[1]) === 0n);
    const tokenId = BigInt(mintLog.topics[3]);
    log(`position #${tokenId} minted`);
    const liq = (await call(url, NPM, V3, 'positions', [tokenId]))[7];
    expect(liq > 0n, 'position minted with liquidity');

    const A = await open(browser, env, LP);
    const { vault } = await createVault(A.page, env, {});
    // 1. Move the position into the vault through the app (wallet-signed safeTransferFrom, reviewed and screened).
    await A.page.getByTestId('vault-lp-fold').locator('summary').click();
    await A.page.getByTestId('lp-deposit-id').fill(tokenId.toString());
    await A.page.getByTestId('lp-deposit-check').click();
    await A.page.getByTestId('lp-deposit-review').click({ timeout: 60_000 });
    await authorize(A.page, 'move position into vault');
    await waitFor(async () => (await call(url, NPM, V3, 'ownerOf', [tokenId])).toLowerCase() === vault, 60_000, 'vault owns the position');
    log('position moved into the vault');
    await A.page.getByRole('button', { name: 'Close' }).first().click().catch(() => undefined);
    // 2. Take everything out: terms first, then the device signature, then the review.
    const wethBefore = await call(url, WETH, WETH_ABI, 'balanceOf', [vault]);
    await A.page.getByTestId('lp-token-id').fill(tokenId.toString());
    await A.page.getByTestId('lp-build').click();
    await A.page.getByTestId('lp-description').waitFor({ timeout: 60_000 }).catch(async (e) => {
      throw new Error(`${e.message.split('\n')[0]} · page: ${await screen(A.page)}`);
    });
    const desc = await A.page.getByTestId('lp-description').innerText();
    expect(/LP_WITHDRAW/.test(desc) && /burn the empty position NFT/.test(desc) && desc.includes(`remove liquidity ${liq}`), `terms shown first: ${desc}`);
    await A.page.getByTestId('lp-device-pass').fill(DEVICE_PASS);
    await A.page.getByTestId('lp-sign').click();
    await A.page.getByTestId('tx-flow').or(A.page.getByTestId('lp-error')).first().waitFor({ timeout: 120_000 });
    if (await A.page.getByTestId('lp-error').isVisible()) throw new Error(`LP sign: ${await A.page.getByTestId('lp-error').innerText()}`);
    const checks = await authorize(A.page, 'remove liquidity');
    const sent = (await A.page.evaluate(() => window.__sentTx)).at(-1);
    expect(sent.to.toLowerCase() === vault, 'withdrawLiquidity is sent to the vault');
    await waitFor(async () => (await call(url, NPM, V3, 'ownerOf', [tokenId]).then(() => false, () => true)), 60_000, 'position burned');
    const wethAfter = await call(url, WETH, WETH_ABI, 'balanceOf', [vault]);
    const got = wethAfter - wethBefore;
    expect(got > 0n && got <= amount0 && got >= (amount0 * 995n) / 1000n, `vault received the WETH (${got} of ${amount0})`);
    expect(A.errors.length === 0, `page errors: ${A.errors}`);
    results.push({ name: 'exec_vault_lp:detail', ok: true, note: `vault ${vault}: Uniswap v3 WETH/USDG 0.05% position #${tokenId} (liquidity ${liq}, ticks ${tickLower}..${tickUpper}) moved in through the app, then LP_WITHDRAW full exit signed by the device (checks ${checks}): position burned, vault +${got} wei WETH` });
    await A.c.close();
  },
};

export { decodeEventLog };
