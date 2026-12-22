import { spawn } from 'node:child_process';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';
// Multichain Milestone A walkthrough (docs/multichain/milestone-a.md), in real Chromium against the devnet build.
// Every network is a SYNTHETIC fixture served by page routes: Robinhood Chain (4663), Base (8453) and, in this local build, the next networks (42161, 10, 1). Nothing reaches a
// public RPC, nothing is signed, and any send method is aborted and fails the test.

export const RH_RPC = 'https://rpc.mainnet.chain.robinhood.com';
const BASE_RPC = 'https://mainnet.base.org';
/** The next networks (docs/multichain/next-chains.md): offered read-only in local and e2e builds, so the "All networks"
 * view reads them too. Served as empty fixtures so nothing reaches their public RPCs. */
const NEXT_RPCS = [['https://arb1.arbitrum.io', 42161], ['https://mainnet.optimism.io', 10], ['https://ethereum-rpc.publicnode.com', 1]];
const ETH = 10n ** 18n;
const hex = (n) => `0x${BigInt(n).toString(16)}`;
const ORACLE = '0x420000000000000000000000000000000000000f';

/** A fixture chain: fixed balances per address, a block height, gas data; every send is refused and recorded. */
function fixtureChain(chainId, state) {
  return (x) => {
    state.calls.push(`${chainId}:${x.method}`);
    if (x.method === 'eth_sendRawTransaction' || x.method === 'eth_sendTransaction') {
      state.sends.push(x.method);
      return { jsonrpc: '2.0', id: x.id, error: { code: -32000, message: 'fixture: sending is not allowed' } };
    }
    const p = x.params ?? [];
    const r = (result) => ({ jsonrpc: '2.0', id: x.id, result });
    switch (x.method) {
      case 'eth_chainId':
        return r(hex(chainId));
      case 'eth_blockNumber':
        return r(hex(chainId === 8453 ? 40_000_000 : 9_000_000));
      case 'eth_getBalance':
        return r(hex(state.balances[chainId]?.[String(p[0]).toLowerCase()] ?? 0n));
      case 'eth_getCode':
        return r('0x');
      case 'eth_gasPrice':
        return r(hex(5_000_000));
      case 'eth_maxPriorityFeePerGas':
        return r(hex(1_000_000));
      case 'eth_feeHistory':
        return r({ oldestBlock: hex(1), baseFeePerGas: [hex(2_000_000), hex(2_000_000), hex(2_000_000), hex(2_000_000), hex(2_000_000)], gasUsedRatio: [0.5, 0.5, 0.5, 0.5], reward: [[hex(1_000_000)], [hex(1_000_000)], [hex(1_000_000)], [hex(1_000_000)]] });
      case 'eth_getTransactionCount':
        return r('0x0');
      case 'eth_estimateGas':
        return r(hex(21_000));
      case 'eth_getBlockByNumber':
        return r({ number: hex(chainId === 8453 ? 40_000_000 : 9_000_000), baseFeePerGas: hex(2_000_000), timestamp: hex(Math.floor(Date.now() / 1000)), hash: '0x' + '11'.repeat(32), parentHash: '0x' + '22'.repeat(32), transactions: [], gasLimit: hex(30_000_000), gasUsed: '0x0', logsBloom: '0x' + '00'.repeat(256), miner: '0x' + '00'.repeat(20), extraData: '0x', difficulty: '0x0', totalDifficulty: '0x0', size: '0x0', nonce: '0x0000000000000000', receiptsRoot: '0x' + '33'.repeat(32), sha3Uncles: '0x' + '44'.repeat(32), stateRoot: '0x' + '55'.repeat(32), transactionsRoot: '0x' + '66'.repeat(32), uncles: [], mixHash: '0x' + '77'.repeat(32) });
      case 'eth_call': {
        const to = String(p[0]?.to ?? '').toLowerCase();
        // OP Stack GasPriceOracle getL1Fee: a fixed data fee of 0.000000007 ETH.
        if (chainId === 8453 && to === ORACLE) return r('0x' + (7_000_000_000n).toString(16).padStart(64, '0'));
        return r('0x' + '0'.repeat(64));
      }
      default:
        return { jsonrpc: '2.0', id: x.id, error: { code: -32601, message: `fixture: ${x.method} not served` } };
    }
  };
}

export async function serve(c, url, chainId, state) {
  await c.route(`${url}/**`, async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
    if (chainId === 8453 && state.baseDown) return route.abort('internetdisconnected');
    let body;
    try {
      body = JSON.parse(route.request().postData() ?? 'null');
    } catch {}
    const one = fixtureChain(chainId, state);
    return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(Array.isArray(body) ? body.map(one) : one(body ?? {})) });
  });
}

export function multichainTests({ ctx, connect, expect, BASE, USER, SHOTS, noShots }) {
  const OTHER = '0x000000000000000000000000000000000000e2e2';
  const BOB = '0x000000000000000000000000000000000000b0b0';
  const shot = async (page, name) => {
    if (!noShots) await page.screenshot({ path: `${SHOTS}/${name}.png` });
  };
  const cell = (page, chainId) => page.locator(`[data-network-row="${chainId}"]`);

  return {
    async multichain_base(browser) {
      const state = { calls: [], sends: [], baseDown: false, balances: { 4663: { [USER]: 2n * ETH, [OTHER]: ETH }, 8453: { [USER]: ETH / 2n, [OTHER]: 3n * ETH } } };
      const { c, page, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'reject' }, reducedMotion: true });
      await serve(c, RH_RPC, 4663, state);
      await serve(c, BASE_RPC, 8453, state);
      for (const [url, id] of NEXT_RPCS) await serve(c, url, id, state);

      // Robinhood regression: the default view reads Robinhood Chain only and makes no request to Base.
      await page.goto(`${BASE}/`);
      await connect(page);
      await page.getByTestId('network-switch').waitFor();
      expect((await page.getByTestId('network-balances').count()) === 0, 'Robinhood view shows the Robinhood overview, not the network table');
      await page.waitForTimeout(1500);
      expect(!state.calls.some((x) => x.startsWith('8453:')), `no Base request before the user chooses Base: ${state.calls.filter((x) => x.startsWith('8453:'))}`);

      // A. All networks: separate ETH balances with network labels and one current total.
      await page.getByTestId('network-switch').getByRole('button', { name: 'All networks' }).click();
      await page.locator('[data-testid="network-total"][data-complete="true"]').waitFor({ timeout: 20_000 });
      expect((await cell(page, 4663).innerText()).includes('2.000000'), `Robinhood ETH: ${await cell(page, 4663).innerText()}`);
      expect((await cell(page, 8453).innerText()).includes('0.500000'), `Base ETH: ${await cell(page, 8453).innerText()}`);
      expect((await page.getByTestId('network-total').innerText()).includes('2.500000'), `total: ${await page.getByTestId('network-total').innerText()}`);
      await shot(page, 'multichain-all-desktop');

      // B. Base: receive shows the exact network; a preview shows recipient, fee, network, balance after, simulation.
      await page.goto(`${BASE}/receive`);
      await page.getByRole('group', { name: 'Network to receive on' }).getByRole('button', { name: 'Base' }).click();
      await page.getByTestId('receive-base-warning').waitFor();
      expect((await page.getByTestId('receive-card').getAttribute('data-chain')) === '8453', 'receive card is for chain 8453');
      await page.goto(`${BASE}/send`);
      await page.getByRole('group', { name: 'Network to send on' }).getByRole('button', { name: 'Base' }).click();
      const sendOnBase = async () => {
        await page.getByTestId('send-to').fill(BOB);
        await page.waitForTimeout(600);
        if ((await page.getByTestId('send-to-check').getAttribute('data-level')) === 'warn' && !(await page.getByTestId('send-warn-ack').isChecked())) await page.getByTestId('send-warn-ack').check();
        await page.getByLabel(/Amount \(/).fill('0.1');
        await page.getByTestId('send-review').click();
        await page.getByText('You said no in your wallet. Nothing was sent.').waitFor({ timeout: 30_000 });
      };
      await sendOnBase();
      const asked = await page.evaluate(() => ({ sent: window.__sentTx, switches: window.__chainSwitches }));
      const tx = asked.sent[asked.sent.length - 1];
      expect(asked.switches.map(Number).includes(8453), `asked the wallet to switch to Base: ${asked.switches}`);
      expect(tx && tx.to.toLowerCase() === BOB && BigInt(tx.value) === ETH / 10n && tx.from.toLowerCase() === USER, `wallet asked for exactly 0.1 ETH to BOB from the user: ${JSON.stringify(tx)}`);
      await shot(page, 'multichain-base-send-desktop');

      // C. Change account: the next request is bound to the new account; changing the network clears the Base form.
      await page.evaluate((a) => window.__mockWallet.setAccount(a), OTHER);
      await page.getByTestId('send-review').waitFor();
      await sendOnBase();
      const tx2 = await page.evaluate(() => window.__sentTx[window.__sentTx.length - 1]);
      expect(tx2.from.toLowerCase() === OTHER, `the new request comes from the new account: ${JSON.stringify(tx2)}`);
      await page.getByRole('group', { name: 'Network to send on' }).getByRole('button', { name: 'Robinhood Chain' }).click();
      expect((await page.getByTestId('send-to').inputValue()) === '', 'the Robinhood form starts empty: nothing carries over from Base');
      await page.evaluate((a) => window.__mockWallet.setAccount(a), USER);

      // D. Base RPC lost: partial data with last update and a retry; Robinhood still works. Restore and reconcile.
      await page.goto(`${BASE}/`);
      await page.locator('[data-testid="network-total"][data-complete="true"]').waitFor({ timeout: 20_000 });
      state.baseDown = true;
      await page.getByTestId('network-refresh').click();
      await page.getByTestId('network-unavailable').waitFor({ timeout: 30_000 });
      const downText = await cell(page, 8453).innerText();
      expect(/Last balance from \d/.test(downText) && downText.includes('0.500000'), `Base keeps its last balance with its time, marked not current: ${downText}`);
      const partial = await page.getByTestId('network-total').innerText();
      expect((await page.getByTestId('network-total').getAttribute('data-complete')) === 'false' && partial.includes('Leaves out Base'), `partial total: ${partial}`);
      expect(partial.includes('2.000000'), `total counts only Robinhood: ${partial}`);
      expect((await cell(page, 4663).getAttribute('data-state')) === 'current', 'Robinhood row still current');
      await shot(page, 'multichain-base-down-desktop');
      state.baseDown = false;
      await page.getByTestId('retry-8453').click();
      await page.locator('[data-testid="network-total"][data-complete="true"]').waitFor({ timeout: 20_000 });
      expect((await page.getByTestId('network-total').innerText()).includes('2.500000'), 'total reconciled after the RPC is back');

      // E. Vaults on Base: the Base vault page names the staged factory and the two-step activation; nothing from
      //    Robinhood Chain shows there.
      await page.getByTestId('network-switch').getByRole('button', { name: 'Base' }).click();
      await page.goto(`${BASE}/vaults`);
      await page.locator('[data-vault-factory="0x18ccf3206be1892b6943a1e4ce6cce3f1c37c804"]').waitFor({ state: 'attached' });
      const why = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
      expect(/Vaults on Base/i.test(why) && /two steps/.test(why), `explains vaults on Base and the two steps: ${why.slice(0, 400)}`);
      expect((await page.getByTestId('vault-record').count()) === 0, 'no Robinhood Chain vault on the Base vault page');

      // F. Reopen: the network choice and the wallet come back; no new recovery material appears.
      const keysBefore = await page.evaluate(() => Object.keys(localStorage).filter((k) => /key|vault|words|seed/i.test(k)).sort().join(','));
      await page.reload();
      await page.locator('[data-vault-factory]').waitFor({ state: 'attached' });
      const keysAfter = await page.evaluate(() => Object.keys(localStorage).filter((k) => /key|vault|words|seed/i.test(k)).sort().join(','));
      expect(keysBefore === keysAfter, `no new key or recovery storage: ${keysBefore} → ${keysAfter}`);
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('omega.web.v1.settings') || '{}').networkView);
      expect(saved === 'base', `network choice kept: ${saved}`);

      // Phone (390 px): the all-networks view and the Base preview fit.
      await page.goto(`${BASE}/`);
      await page.getByTestId('network-switch').getByRole('button', { name: 'All networks' }).click();
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('[data-testid="network-total"][data-complete="true"]').waitFor({ timeout: 20_000 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow <= 1, `no sideways scroll at 390 px (overflow ${overflow}px)`);
      await shot(page, 'multichain-all-phone');
      await page.goto(`${BASE}/send`);
      await page.getByRole('group', { name: 'Network to send on' }).getByRole('button', { name: 'Base' }).click();
      await page.getByTestId('send-to').fill(BOB);
      await page.getByLabel(/Amount \(/).fill('0.1');
      await page.waitForTimeout(800);
      await shot(page, 'multichain-base-send-phone');

      expect(state.sends.length === 0, `nothing reached an RPC as a send: ${state.sends}`);
      expect(errors.length === 0, `page errors: ${errors}`);
      await c.close();
    },
  };
}

// ---- Base send on a LOCAL fork of Base (gate G2 evidence) ----
// anvil forks Base mainnet on 127.0.0.1; the mock wallet forwards eth_sendTransaction to that fork only (anvil signs
// for its own unlocked dev account: disposable, no real key). Robinhood Chain is a fixture. Nothing reaches mainnet.

const ANVIL0 = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';

async function rpcCall(url, method, params = []) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}

export async function startBaseFork(port = 8653) {
  const url = `http://127.0.0.1:${port}`;
  const p = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ['--fork-url', BASE_RPC, ...forkBlockArgs(8453, BASE_RPC), '--port', String(port), '--chain-id', '8453', '--silent'], { stdio: 'ignore' });
  for (let i = 0; i < 150; i++) {
    try {
      if ((await rpcCall(url, 'eth_chainId')) === '0x2105') break;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  // Disposable funds on the fork; clear any delegation code the dev account may have on Base mainnet (EIP-7702).
  await rpcCall(url, 'anvil_setCode', [ANVIL0, '0x']);
  await rpcCall(url, 'anvil_setBalance', [ANVIL0, '0xde0b6b3a7640000']);
  return { url, stop: () => p.kill('SIGTERM') };
}

export function baseForkTests({ ctx, expect, BASE, SHOTS, noShots }) {
  return {
    async multichain_base_send_fork(browser) {
      const fork = await startBaseFork();
      try {
        const BOB = '0x000000000000000000000000000000000000b0b0';
        const before = BigInt(await rpcCall(fork.url, 'eth_getBalance', [BOB, 'latest']));
        const state = { calls: [], sends: [], baseDown: false, balances: { 4663: { [ANVIL0]: ETH } } };
        const { c, page, errors } = await ctx(browser, { wallet: { mode: 'rpc', rpcChainId: '0x2105', chainId: '0x2105', account: ANVIL0 }, reducedMotion: true });
        await c.exposeFunction('__e2eRpc', async (method, params) => {
          try {
            return await rpcCall(fork.url, method, params).then((result) => ({ result }));
          } catch (e) {
            return { error: { code: -32603, message: e.message } };
          }
        });
        await serve(c, RH_RPC, 4663, state);
        // Base reads go to the local fork.
        await c.route(`${BASE_RPC}/**`, async (route) => {
          if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
          const r = await fetch(fork.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: route.request().postData() ?? '' });
          return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await r.text() });
        });
        await page.goto(`${BASE}/send`);
        await page.getByRole('button', { name: 'Connect wallet' }).first().click();
        await page.getByRole('button', { name: /Mock Wallet \(E2E\)/ }).click();
        await page.getByLabel('Connected wallet').waitFor();
        await page.getByRole('group', { name: 'Network to send on' }).getByRole('button', { name: 'Base' }).click();
        await page.getByTestId('send-to').fill(BOB);
        await page.waitForTimeout(600);
        if ((await page.getByTestId('send-to-check').getAttribute('data-level')) === 'warn') await page.getByTestId('send-warn-ack').check();
        await page.getByLabel(/Amount \(/).fill('0.1');
        await page.getByTestId('send-review').click();
        await page.getByTestId('send-review-panel').getByRole('heading', { name: 'Sent' }).waitFor({ timeout: 90_000 }).catch(async () => {
          throw new Error(`not sent: ${(await page.locator('main').innerText()).replace(/\s+/g, ' ').slice(-400)}`);
        });
        const after = BigInt(await rpcCall(fork.url, 'eth_getBalance', [BOB, 'latest']));
        expect(after - before === ETH / 10n, `recipient got exactly 0.1 ETH on the Base fork (got ${after - before})`);
        if (!noShots) await page.screenshot({ path: `${SHOTS}/multichain-base-sent-desktop.png` });

        // USDC on Base (Circle's contract): fund the disposable account on the fork, send 12.5 USDC, read balanceOf.
        const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
        const bal = async (who) => BigInt(await rpcCall(fork.url, 'eth_call', [{ to: USDC, data: '0x70a08231' + who.slice(2).padStart(64, '0') }, 'latest']));
        // FiatToken v2.2 keeps balances in mapping slot 9: keccak256(abi.encode(account, 9)).
        const { keccak256, encodeAbiParameters } = await import('viem');
        const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [ANVIL0, 9n]));
        await rpcCall(fork.url, 'anvil_setStorageAt', [USDC, slot, '0x' + (50_000_000n).toString(16).padStart(64, '0')]);
        expect((await bal(ANVIL0)) === 50_000_000n, 'fork account holds 50 USDC');
        const usdcBefore = await bal(BOB);
        await page.getByTestId('send-again').click();
        await page.getByTestId('send-token').click();
        await page.getByTestId(`token-option-${USDC}`).click();
        await page.getByTestId('send-to').fill(BOB);
        await page.waitForTimeout(600);
        if ((await page.getByTestId('send-to-check').getAttribute('data-level')) === 'warn' && !(await page.getByTestId('send-warn-ack').isChecked())) await page.getByTestId('send-warn-ack').check();
        await page.getByLabel(/Amount \(/).fill('12.5');
        await page.getByTestId('send-review').click();
        await page.getByTestId('send-review-panel').getByRole('heading', { name: 'Sent' }).waitFor({ timeout: 90_000 }).catch(async () => {
          throw new Error(`USDC not sent: ${(await page.locator('main').innerText()).replace(/\s+/g, ' ').slice(-400)}`);
        });
        expect((await bal(BOB)) - usdcBefore === 12_500_000n, `recipient got exactly 12.5 USDC on the Base fork (got ${(await bal(BOB)) - usdcBefore})`);
        expect(state.sends.length === 0, 'nothing sent to the Robinhood fixture');
        expect(errors.length === 0, `page errors: ${errors}`);
        await c.close();
      } finally {
        fork.stop();
      }
    },
  };
}
