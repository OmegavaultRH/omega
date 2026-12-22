// Quantum-resistant vaults on Base, end to end on a LOCAL fork of Base against the REAL deployed contracts
// (docs/multichain/base-vaults-privacy.md). LOCAL ONLY:
//  * starts its own anvil on a free 127.0.0.1 port, forked from Base's public RPC (read only), chain 8453, with
//    --auto-impersonate so a SYNTHETIC user can send (no key exists); the anvil is stopped at the end;
//  * the app is built with the real Base deployments file (packages/chain/src/deployments.8453.ts) in a local build
//    (`vite build --mode forkdeployed`), so the deployed OmegaVaultFactoryStaged, MLDSA65Verifier, fee config and
//    payments fee sink on Base are what the page uses;
//  * in the browser: Vaults → Base → Create vault (device key and 24 words made in the page), then the two activation
//    steps (submitProof device, cancel, submitProof device again after a reload, submitProof recovery, which creates the
//    vault), deposits of ETH and USDC to the vault address, and withdrawals of ETH and USDC signed with the device's
//    ML-DSA-65 key, each followed by the 0.10% VAULT_WITHDRAW fee to the real Base payments fee sink.
// Every transaction's gasUsed must be below Base's 2^24 per-transaction cap, and its gas limit too. Robinhood Chain is a
// synthetic fixture (multichain.mjs). Nothing is sent to a real network.
import { spawn, execSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodeFunctionData, keccak256, parseAbi, toHex } from 'viem';
import { freePort } from './deploy-admin.mjs';
import { RH_RPC, serve } from './multichain.mjs';
import { createWordsVault, depositAddress, vaultTab } from './words.mjs';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const WEB = fileURLToPath(new URL('../', import.meta.url));
const REAL_DEPLOYMENTS_TS = fileURLToPath(new URL('../../../packages/chain/src/deployments.8453.ts', import.meta.url));
const FOUNDRY = path.join(os.homedir(), '.foundry/bin');
const BASE_RPC = 'https://mainnet.base.org';
const USER = '0x000000000000000000000000000000000000e2b7'; // synthetic, no key (creator and gas payer)
const TO = '0x000000000000000000000000000000000000e2b8'; // synthetic withdrawal recipient
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const ETH = 10n ** 18n;
const CAP = 16_777_216n;
const OTHER = '0x000000000000000000000000000000000000e2b9'; // synthetic wallet of the recovering browser
const PASS = 'base vault passphrase 1';
const RPASS = 'recovered base passphrase 2';
const sel = (sig) => '0x' + keccak256(new TextEncoder().encode(sig)).slice(2, 10);
const PENDING_RECOVERY = sel('pendingRecovery()');
const IS_DEVICE_ACTIVE = sel('isDeviceActive(bytes32)');
const ERC20 = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);
const FEE_CONFIG = parseAbi(['function feeBps(bytes32 product) view returns (uint16)']);

async function rpc(url, method, params = []) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('refusing a non-local RPC');
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(120_000) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const balanceOf = async (url, token, who) => BigInt(await rpc(url, 'eth_call', [{ to: token, data: '0x70a08231' + who.slice(2).toLowerCase().padStart(64, '0') }, 'latest']));
const ethOf = async (url, who) => BigInt(await rpc(url, 'eth_getBalance', [who, 'latest']));
const waitFor = async (fn, ms, what) => {
  const t = Date.now();
  while (Date.now() - t < ms) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timeout waiting for ${what}`);
};

async function startFork(procs, log) {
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
  return { url, proc };
}

/** Every transaction from `from` mined after block `after`, with its receipt (newest last). */
async function minedFrom(url, from, after) {
  const head = Number(await rpc(url, 'eth_blockNumber'));
  const out = [];
  for (let b = after + 1; b <= head; b++) {
    const blk = await rpc(url, 'eth_getBlockByNumber', [toHex(b), true]);
    for (const tx of blk?.transactions ?? []) if (tx.from.toLowerCase() === from.toLowerCase()) out.push({ tx, receipt: await rpc(url, 'eth_getTransactionReceipt', [tx.hash]) });
  }
  return out;
}

export function baseVaultForkTests({ ctx, expect, SHOTS, noShots, procs, tmp, port, results }) {
  return {
    async multichain_base_vault_fork(browser) {
      const log = (m) => console.log('base vault fork:', m);
      const { DEPLOYMENTS_8453 } = await import('../../../packages/chain/src/deployments.8453.ts');
      const C = Object.fromEntries(Object.entries(DEPLOYMENTS_8453.contracts).map(([k, v]) => [k, v.toLowerCase()]));
      const factory = C.vaultFactoryStaged;
      const sink = C.paymentsFeeSink;
      const fork = await startFork(procs, log);
      const url = fork.url;
      try {
        for (const k of ['vaultFactoryStaged', 'mldsaVerifier', 'paymentsFeeSink', 'feeConfig']) expect((await rpc(url, 'eth_getCode', [C[k], 'latest'])).length > 2, `real Base ${k} ${C[k]} has code on the fork`);
        const rate = BigInt(await rpc(url, 'eth_call', [{ to: C.feeConfig, data: encodeFunctionData({ abi: FEE_CONFIG, functionName: 'feeBps', args: [keccak256(new TextEncoder().encode('VAULT_WITHDRAW'))] }) }, 'latest']));
        expect(rate === 10n, `VAULT_WITHDRAW is 10 bps on Base (${rate})`);

        // The app built with the real Base deployments file, as a local build (Base vault cells are `local` or `live`).
        const dist = `${tmp}/base-vault-dist-${port}`;
        execSync(`npx vite build --mode forkdeployed --outDir ${dist} --emptyOutDir`, { cwd: WEB, stdio: 'ignore', env: { ...process.env, OMEGA_E2E_DEPLOYMENTS_8453: REAL_DEPLOYMENTS_TS } });
        const preview = spawn('npx', ['vite', 'preview', '--port', String(port), '--strictPort', '--host', '127.0.0.1', '--outDir', dist, '--bypass-lock'], { cwd: WEB, stdio: 'ignore' });
        procs.push(preview);
        const web = `http://127.0.0.1:${port}`;
        await waitFor(async () => (await fetch(`${web}/`).catch(() => null))?.ok, 30_000, 'preview');

        await rpc(url, 'anvil_setBalance', [USER, toHex(ETH)]);
        await rpc(url, 'anvil_setBalance', [TO, '0x0']);
        // 100 USDC for the synthetic user (FiatToken v2.2 balances: mapping slot 9), deposited into the vault later.
        await rpc(url, 'anvil_setStorageAt', [USDC, keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [USER, 9n])), toHex(100_000_000n, { size: 32 })]);

        const state = { calls: [], sends: [], baseDown: false, balances: { 4663: {} } };
        /** A browser profile with the mock wallet of `account` on Base; Base reads and its sends go to the LOCAL fork only. */
        const open = async (account) => {
          const o = await ctx(browser, { wallet: { mode: 'rpc', rpcChainId: '0x2105', chainId: '0x2105', account }, reducedMotion: true });
          await o.c.exposeFunction('__e2eRpc', async (method, params) => {
            try {
              return { result: await rpc(url, method, params) };
            } catch (e) {
              return { error: { code: -32603, message: e.message } };
            }
          });
          await serve(o.c, RH_RPC, 4663, state);
          await o.c.route(`${BASE_RPC}/**`, async (route) => {
            if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
            const body = route.request().postData() ?? '';
            if (/eth_sendRawTransaction|eth_sendTransaction/.test(body)) return route.abort();
            try {
              const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(120_000) });
              return await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await r.text() });
            } catch {
              return route.abort().catch(() => undefined);
            }
          });
          return o;
        };
        const connectOnBase = async (pg) => {
          await pg.goto(`${web}/vaults`);
          await pg.getByRole('button', { name: 'Connect wallet' }).first().click();
          await pg.getByRole('button', { name: /Mock Wallet \(E2E\)/ }).click();
          await pg.getByLabel('Connected wallet').waitFor();
          await pg.getByRole('group', { name: 'Network for vaults' }).getByRole('button', { name: 'Base' }).click();
          await pg.locator(`[data-vault-factory="${factory}"]`).waitFor({ state: 'attached', timeout: 30_000 });
        };
        const { c, page, errors } = await open(USER);
        const gas = [];
        let R;
        try {
          const fail = async (what, e, pg = page) => {
            if (!noShots) await pg.screenshot({ path: `${SHOTS}/multichain-base-vault-fail.png`, fullPage: true }).catch(() => undefined);
            throw new Error(`${what}: ${e.message.split('\n')[0]} · page: ${(await pg.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(-900)}`);
          };
          /** Waits for the wallet request `n`, then for its transaction to be mined; returns it with its receipt. */
          const sentAndMined = async (label, n, block0, to, pg = page, from = USER) => {
            await waitFor(async () => (await pg.evaluate(() => window.__sentTx.length)) >= n, 120_000, `${label} sent`).catch((e) => fail(label, e, pg));
            const req = (await pg.evaluate(() => window.__sentTx))[n - 1];
            expect(req.to.toLowerCase() === to, `${label}: to ${to} (${req.to})`);
            expect(req.gas !== undefined && BigInt(req.gas) < CAP, `${label}: explicit gas limit below 2^24 (${req.gas})`);
            const m = await waitFor(async () => (await minedFrom(url, from, block0)).find((x) => x.tx.to?.toLowerCase() === to && x.tx.input === req.data), 60_000, `${label} mined`);
            expect(m.receipt.status === '0x1', `${label}: succeeded on the fork`);
            const used = BigInt(m.receipt.gasUsed);
            expect(used < CAP, `${label}: gasUsed ${used} below 2^24`);
            gas.push(`${label} ${used}`);
            log(`${label}: gasUsed ${used} (limit ${BigInt(req.gas)})`);
            return { req, ...m, used };
          };
          const head = async () => Number(await rpc(url, 'eth_blockNumber'));

          await connectOnBase(page).catch((e) => fail('Base vault page', e));

          // 1. Device key and 24 words, made in the page; both proofs signed for this wallet (the creator).
          const words = await createWordsVault(page, { pass: PASS });
          const rec = await page.evaluate(() => JSON.parse(localStorage.getItem('omega.web.v1.vaults') || '[]')[0]);
          expect(rec.chainId === 8453 && rec.creator === USER && rec.factory === factory && /^0x[0-9a-f]{40}$/.test(rec.predicted), `Base vault record with creator and predicted address (${JSON.stringify({ chainId: rec.chainId, creator: rec.creator, factory: rec.factory, predicted: rec.predicted })})`);
          const vault = rec.predicted;
          await page.getByTestId('vault-staged').waitFor({ timeout: 30_000 });
          const text = (await page.getByTestId('vault-staged').innerText()).replace(/\s+/g, ' ');
          expect(/Step 1 of 2/.test(text) && /Step 2 of 2/.test(text), `two steps shown: ${text}`);
          if (!noShots) await page.screenshot({ path: `${SHOTS}/multichain-base-vault-steps-desktop.png` });

          // 2. Step 1 (device proof), then cancel it, then reload (page closed between the steps) and send step 1 again.
          let b0 = await head();
          await page.getByTestId('vault-staged-send-1').click();
          const s1a = await sentAndMined('step 1 (device proof)', 1, b0, factory);
          const SUBMIT = '0x' + keccak256(new TextEncoder().encode('submitProof((bytes32,bytes32,bytes32,uint64,bytes32),uint8,(bytes,bytes))')).slice(2, 10);
          expect(s1a.req.data.startsWith(SUBMIT) && (s1a.req.data.length - 2) / 2 > 1952 + 3309, 'submitProof calldata carries the 1,952-byte key and the 3,309-byte signature');
          await page.locator('[data-testid="vault-staged-step-1"][data-done="true"]').waitFor({ timeout: 60_000 }).catch((e) => fail('step 1 done', e));
          b0 = await head();
          await page.getByTestId('vault-staged-cancel').click();
          await sentAndMined('cancel set-up', 2, b0, factory);
          await page.locator('[data-testid="vault-staged"][data-stage="0"]').waitFor({ timeout: 60_000 }).catch((e) => fail('cancelled', e));
          b0 = await head();
          await page.getByTestId('vault-staged-send-1').click();
          await sentAndMined('step 1 again', 3, b0, factory);
          await page.locator('[data-testid="vault-staged-step-1"][data-done="true"]').waitFor({ timeout: 60_000 });
          await page.reload();
          await page.getByTestId('vault-staged').waitFor({ timeout: 60_000 });
          await page.locator('[data-testid="vault-staged-step-1"][data-done="true"]').waitFor({ timeout: 60_000 }).catch((e) => fail('resume after reload', e));
          expect((await page.getByTestId('vault-staged-send-1').count()) === 0, 'after the reload only step 2 is offered');
          expect((await rpc(url, 'eth_getCode', [vault, 'latest'])) === '0x', 'no vault before step 2');

          // 3. Step 2 (recovery proof): creates the vault at the predicted address.
          b0 = await head();
          const n2 = (await page.evaluate(() => window.__sentTx.length)) + 1;
          await page.getByTestId('vault-staged-send-2').click();
          const s2 = await sentAndMined('step 2 (backup proof + vault)', n2, b0, factory);
          expect((await rpc(url, 'eth_getCode', [vault, 'latest'])).length > 2, `vault deployed at the predicted address ${vault}`);
          const isVault = await rpc(url, 'eth_call', [{ to: factory, data: '0x' + keccak256(new TextEncoder().encode('isVault(address)')).slice(2, 10) + vault.slice(2).padStart(64, '0') }, 'latest']);
          expect(BigInt(isVault) === 1n, 'the real factory registers the vault');
          await vaultTab(page, 'Details', 120_000).catch((e) => fail('vault active', e));
          await page.getByText('matches backup').waitFor({ timeout: 60_000 }).catch((e) => fail('recovery key matches', e));

          // 4. Deposits: plain sends to the vault address shown on the Deposit tab (0.5 ETH and 50 USDC).
          await vaultTab(page, 'Deposit');
          expect((await depositAddress(page)) === vault, 'Deposit tab shows the vault address');
          await rpc(url, 'eth_sendTransaction', [{ from: USER, to: vault, value: toHex(ETH / 2n) }]);
          await rpc(url, 'eth_sendTransaction', [{ from: USER, to: USDC, data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [vault, 50_000_000n] }) }]);
          expect((await ethOf(url, vault)) === ETH / 2n && (await balanceOf(url, USDC, vault)) === 50_000_000n, 'vault holds 0.5 ETH and 50 USDC');

          // 5. Withdraw 0.2 ETH: device-signed transfer, then the 0.10% fee to the Base payments sink, as on Robinhood Chain.
          const withdraw = async (sym, amountText, amount, read) => {
            await vaultTab(page, 'Withdraw');
            await page.getByTestId(`withdraw-token-${sym}`).waitFor({ timeout: 60_000 }).catch((e) => fail(`${sym} listed`, e));
            await page.getByTestId(`withdraw-token-${sym}`).click();
            await page.getByLabel(new RegExp(`Withdraw \\(${sym}\\)`)).fill(amountText);
            await page.getByTestId('withdraw-to').fill(TO);
            await page.getByTestId('withdraw-device-pass').fill(PASS);
            const fee = (amount * rate) / 10_000n;
            const to0 = await read(TO);
            const sink0 = await read(sink);
            const v0 = await read(vault);
            const n = await page.evaluate(() => window.__sentTx.length);
            const blk = await head();
            await page.getByRole('button', { name: 'Withdraw', exact: true }).click();
            const w1 = await sentAndMined(`withdraw ${amountText} ${sym}`, n + 1, blk, vault);
            const w2 = await sentAndMined(`${sym} withdrawal fee`, n + 2, blk, vault);
            await page.getByTestId('vault-withdraw-sent').waitFor({ timeout: 60_000 }).catch((e) => fail(`${sym} sent`, e));
            const got = (await read(TO)) - to0;
            const feeGot = (await read(sink)) - sink0;
            const left = v0 - (await read(vault));
            expect(got === amount - fee, `${sym}: recipient got exactly amount − fee (${got})`);
            expect(feeGot === fee, `${sym}: the real Base payments sink got exactly ${rate} bps (${feeGot})`);
            expect(left === amount, `${sym}: the vault lost exactly the amount (${left})`);
            await page.getByRole('button', { name: 'Close' }).click().catch(() => undefined);
            return { fee, w1, w2 };
          };
          const e = await withdraw('ETH', '0.2', ETH / 5n, (a) => ethOf(url, a));
          const u = await withdraw('USDC', '20', 20_000_000n, (a) => balanceOf(url, USDC, a));
          if (!noShots) await page.screenshot({ path: `${SHOTS}/multichain-base-vault-done-desktop.png` });

          // 6. Recovery on Base: a second browser (its own wallet) imports the vault with the 24 words. That starts a
          //    recovery into its new key (initiateRecovery: the backup key's signature and the new key's proof, two
          //    ML-DSA-65 checks in one transaction). The fork's clock passes the 7-day delay; the browser finishes it.
          await rpc(url, 'anvil_setBalance', [OTHER, toHex(ETH)]);
          R = await open(OTHER);
          await connectOnBase(R.page).catch((x) => fail('second browser on Base', x));
          let rb = await head();
          await R.page.getByTestId('vault-import-open').click();
          await R.page.getByTestId('vault-import-words').fill(words.join(' '));
          await R.page.getByTestId('vault-import-pass').fill(RPASS);
          await R.page.getByTestId('vault-import-pass2').fill(RPASS);
          await R.page.getByTestId('vault-import-submit').click();
          const ir = await sentAndMined('start recovery (initiateRecovery)', 1, rb, vault, R.page, OTHER);
          const pending = await rpc(url, 'eth_call', [{ to: vault, data: PENDING_RECOVERY }, 'latest']);
          const newKey = '0x' + pending.slice(2, 66);
          const after = BigInt('0x' + pending.slice(66, 130));
          expect(after > 0n && !/^0x0+$/.test(newKey), `recovery pending for a new key (${newKey.slice(0, 10)}…, after ${after})`);
          const blk = await rpc(url, 'eth_getBlockByNumber', ['latest', false]);
          await rpc(url, 'evm_increaseTime', [Number(after - BigInt(blk.timestamp)) + 60]);
          await rpc(url, 'evm_mine', []);
          rb = await head();
          await R.page.reload();
          if (await R.page.getByRole('button', { name: 'Connect wallet' }).first().isVisible().catch(() => false)) {
            await R.page.getByRole('button', { name: 'Connect wallet' }).first().click();
            await R.page.getByRole('button', { name: /Mock Wallet \(E2E\)/ }).click();
          }
          // The page reloaded: the wallet's request list starts again at 0, so wait for the first request after it.
          await sentAndMined('finish recovery (finalizeRecovery)', 1, rb, vault, R.page, OTHER);
          const active = await rpc(url, 'eth_call', [{ to: vault, data: IS_DEVICE_ACTIVE + newKey.slice(2) }, 'latest']);
          expect(BigInt(active) === 1n, 'the recovered browser’s key is active on the vault');
          const oldActive = await rpc(url, 'eth_call', [{ to: vault, data: IS_DEVICE_ACTIVE + rec.deviceKeyHash.slice(2) }, 'latest']);
          expect(BigInt(oldActive) === 0n, 'the first device key is no longer active');
          expect(R.errors.length === 0, `page errors (second browser): ${R.errors}`);

          expect(state.sends.length === 0, 'nothing sent to the Robinhood Chain fixture');
          expect(errors.length === 0, `page errors: ${errors}`);
          const note = `fork of Base, real factory ${factory}: vault ${vault} created in two steps (step 1 ${s1a.used}, step 2 ${s2.used} gas; cancel and resume after reload); deposit 0.5 ETH + 50 USDC; withdraw 0.2 ETH (fee ${e.fee} wei) and 20 USDC (fee ${u.fee} units) to the real payments sink ${sink}; recovery with the 24 words in a second browser (initiateRecovery ${ir.used} gas, 7-day delay passed on the fork, finalized, new key active); gas: ${gas.join(', ')}`;
          log(note);
          results?.push({ name: 'multichain_base_vault_fork:detail', ok: true, note });
        } finally {
          await c.close();
          await R?.c.close();
          preview.kill('SIGTERM');
        }
      } finally {
        fork.proc.kill('SIGTERM');
      }
    },
  };
}
