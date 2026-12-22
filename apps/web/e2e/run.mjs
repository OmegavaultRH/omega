// E2E for @omega/web in real Chromium. Usage: node e2e/run.mjs [--only name,name] [--no-shots]
// Never broadcasts: the mock wallet rejects (4001), returns a synthetic hash, or forwards to local anvil only.
import { createWordsVault, depositAddress, readWords, typeBack, vaultTab } from './words.mjs';
import { spawn, execSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { decodeFunctionData, formatEther, getAddress } from 'viem';
import { UNIVERSAL_ADAPTER_ABI, acrossFlooredOutput, acrossNetRequest } from '@omega/chain';
import { stealthKeysFromWalletSignature } from '@omega/crypto';
import { chromium } from 'playwright';
import { mockWalletScript, mockExtensionScript } from './mocks.mjs';
import { startAnvil, deploy } from './devnet.mjs';
import { syntheticChain, TOKENS as SYN_TOKENS, SWAP_ROUTER, SWAP_FEE_BPS } from './anytoken-chain.mjs';
import { prepareDeployFork, tamperTest, signAllTest } from './deploy-admin.mjs';
import { prepareBaseDeployFork } from './deploy-base.mjs';
import { ceremonyTest, freePort } from './ceremony.mjs';
import { ceremonyHostedTest } from './ceremony-hosted.mjs';
import { startExecFork } from './omega-exec.mjs';
import { execTests } from './exec-tests.mjs';
import { VAULT_E2E_ACCOUNTS } from './exec-vault.mjs';
import { BRIDGE_E2E_ACCOUNTS } from './exec-bridge.mjs';
import { LIFECYCLE_E2E_ACCOUNTS } from './exec-vault-lifecycle.mjs';
import { TWAP_E2E_ACCOUNTS, preloadPricePush } from './exec-swap-twap.mjs';
import { startPrivacyFork, privacyForkTests, PRIVACY_FORK_ACCOUNTS } from './privacy-fork.mjs';
import { multichainTests, baseForkTests } from './multichain.mjs';
import { baseSwapForkTests } from './base-swap-fork.mjs';
import { baseVaultForkTests } from './base-vault-fork.mjs';
import { agentsForkTests } from './agents-fork.mjs';
import { handoffBaseForkTests } from './handoff-base-fork.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
// OMEGA_WEB_E2E_PORT / OMEGA_WEB_E2E_OUTDIR let the suite run next to a running `vite preview` of apps/web/dist on 3200
// without taking its port or rebuilding the files it serves (Vite 8's per-project preview lock is bypassed only on a
// non-default port; the other preview is not touched). Defaults keep the original behaviour.
const PORT = Number(process.env.OMEGA_WEB_E2E_PORT ?? 3200);
const OUTDIR = process.env.OMEGA_WEB_E2E_OUTDIR ?? '';
const BASE = `http://127.0.0.1:${PORT}`;
process.env.__E2E_BASE = BASE;
const SHOTS = `${ROOT}shots`;
const TMP = `${ROOT}e2e/.tmp`;
mkdirSync(SHOTS, { recursive: true });
mkdirSync(TMP, { recursive: true });
const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1].split(',') : null;
const noShots = args.includes('--no-shots');

const USER = '0x000000000000000000000000000000000000e2e1'; // synthetic E2E account (no key, no funds)
const ANVIL0 = '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266'; // anvil dev account 0 (local only)
const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2'; // Uniswap SwapRouter02 (the v3 venue the Omega router calls)
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const USDG_4663 = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
// Venues the Omega swap router may use on 4663 (PINNED_VENUES_4663 in src/flows/anyToken.ts: v3 SwapRouter02, v4
// PoolManager, v2 factory, the two approved Pons hooks). A leg anywhere else fails the test.
const OMEGA_VENUES = [ROUTER, '0x8366a39cc670b4001a1121b8f6a443a643e40951', '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f', '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc', '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044'];
const MAINNET_RPC = 'https://rpc.mainnet.chain.robinhood.com';
const ETHEREUM_RPC = 'https://ethereum-rpc.publicnode.com';
const L1_INBOX = '0x1a07cc4bd17e0118bdb54d70990d2158abad7a2d'; // Robinhood Chain Delayed Inbox on Ethereum (verified)

const results = [];
const procs = [];
let stopDevnetServices = () => {};
const cleanup = () => (stopDevnetServices(), procs.forEach((p) => { try { p.kill('SIGTERM'); } catch {} }));
process.on('exit', cleanup);
process.on('SIGINT', () => (cleanup(), process.exit(130)));

function expect(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function waitUntil(f, ms, msg) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    if (await f()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`timeout: ${msg}`);
}

async function waitHttp(url, ms = 30_000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timeout waiting for ${url}`);
}

/** Context with the mock wallet; records every JSON-RPC method sent to the public mainnet RPC. */
async function ctx(browser, { wallet, viewport = { width: 1440, height: 900 }, reducedMotion, ext, mockBalance, mockL1, mockTokenBalance, mockChain, forkRpc, forkSends, tokenLists } = {}) {
  const c = await browser.newContext({ viewport, acceptDownloads: true, ...(reducedMotion ? { reducedMotion: 'reduce' } : {}) });
  if (wallet) await c.addInitScript({ content: mockWalletScript(wallet) });
  if (ext) await c.addInitScript({ content: mockExtensionScript(ext) });
  const rpcMethods = [];
  await c.route(`${MAINNET_RPC}/**`, async (route) => {
    let body;
    try {
      body = JSON.parse(route.request().postData() ?? 'null');
    } catch {}
    const calls = Array.isArray(body) ? body : body ? [body] : [];
    calls.forEach((x) => rpcMethods.push(x.method));
    // Sends never reach the public RPC. Only the built-in wallet test (forkSends) may send, and only to the LOCAL fork:
    // a transaction signed in the page by a key generated in the page for this test.
    if (calls.some((x) => x.method === 'eth_sendRawTransaction' || x.method === 'eth_sendTransaction') && !(forkSends && forkRpc)) return route.abort();
    // Deployed-contract tests: every read goes to the LOCAL anvil fork with OMEGA deployed (apps/web/e2e/omega-exec.mjs).
    if (forkRpc) {
      if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(forkRpc)) return route.abort();
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
      try {
        const r = await fetch(forkRpc, { method: 'POST', headers: { 'content-type': 'application/json' }, body: route.request().postData() ?? '', signal: AbortSignal.timeout(120_000) });
        return await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await r.text() });
      } catch {
        return route.abort().catch(() => undefined);
      }
    }
    // Any-token swap test: the whole chain is synthetic (labeled); nothing reaches the public RPC.
    if (mockChain) {
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' } });
      const res = Array.isArray(body) ? body.map((x) => mockChain.answer(x)) : mockChain.answer(body ?? {});
      return route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(res) });
    }
    // Only for the swap test: give the synthetic account 1 ETH so the gas check passes (labeled in the report).
    if (mockBalance && !Array.isArray(body) && body?.method === 'eth_getBalance' && String(body.params?.[0]).toLowerCase() === USER) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result: '0xde0b6b3a7640000' }) });
    }
    // Only for the HoodLock test: ERC-20 balanceOf(synthetic account) answers 1 token (labeled in the report).
    if (mockTokenBalance && !Array.isArray(body) && body?.method === 'eth_call' && String(body.params?.[0]?.data ?? body.params?.[0]?.input ?? '').toLowerCase() === `0x70a08231${USER.slice(2).padStart(64, '0')}`) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result: `0x${(10n ** 18n).toString(16).padStart(64, '0')}` }) });
    }
    return route.continue();
  });
  // Only for the bridge test: a synthetic Ethereum RPC (labeled): chain 1, 1 ETH for the synthetic account, no code.
  if (mockL1) {
    await c.route(`${ETHEREUM_RPC}/**`, async (route) => {
      let body;
      try {
        body = JSON.parse(route.request().postData() ?? 'null');
      } catch {}
      const one = (x) => {
        rpcMethods.push(`l1:${x.method}`);
        const result = { eth_chainId: '0x1', eth_blockNumber: '0x1965a00', eth_getBalance: '0xde0b6b3a7640000', eth_getCode: '0x' }[x.method];
        return result === undefined ? { jsonrpc: '2.0', id: x.id, error: { code: -32601, message: 'not mocked' } } : { jsonrpc: '2.0', id: x.id, result };
      };
      if ((Array.isArray(body) ? body : [body]).some((x) => x?.method === 'eth_sendRawTransaction' || x?.method === 'eth_sendTransaction')) return route.abort();
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)) });
    });
  }
  if (tokenLists) await mockTokenLists(c, tokenLists === true ? {} : tokenLists);
  const page = await c.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return { c, page, rpcMethods, errors };
}

// The token picker's lists (labeled, synthetic): Relay's public token list (api.relay.link/currencies/v2) answers the
// three registry tokens only, without pictures; HoodLock's holdings index answers `held` (default none) and has no
// logos. Any other token is found by pasting its contract address, which the app reads from the chain itself.
const RELAY_LIST_4663 = [
  { chainId: 4663, address: '0x0000000000000000000000000000000000000000', symbol: 'ETH', name: 'Ether', decimals: 18, metadata: { verified: true } },
  { chainId: 4663, address: USDG_4663, symbol: 'USDG', name: 'Global Dollar', decimals: 6, metadata: { verified: true } },
  { chainId: 4663, address: WETH, symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, metadata: { verified: true } },
];
async function mockTokenLists(c, { held = [], calls = [] } = {}) {
  const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST, GET' };
  await c.route('https://api.relay.link/currencies/**', async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    let q = {};
    try {
      q = JSON.parse(route.request().postData() ?? '{}');
    } catch {}
    calls.push(`relay:${q.address ?? q.term ?? (q.verified ? 'verified' : '')}`);
    const term = String(q.term ?? '').toLowerCase();
    const list = RELAY_LIST_4663.filter((t) => (q.chainIds ?? []).includes(t.chainId) && (q.address ? t.address === String(q.address).toLowerCase() : term ? t.symbol.toLowerCase().startsWith(term) || t.name.toLowerCase().includes(term) : true));
    return route.fulfill({ contentType: 'application/json', headers: cors, body: JSON.stringify(list) });
  });
  await c.route('https://hoodlock.tech/api/**', async (route) => {
    const u = new URL(route.request().url());
    calls.push(`hoodlock:${u.pathname}`);
    if (u.pathname === '/api/wallet/tokens') return route.fulfill({ contentType: 'application/json', headers: cors, body: JSON.stringify({ items: held }) });
    return route.fulfill({ status: 404, contentType: 'application/json', headers: cors, body: '{}' });
  });
}

/**
 * Decodes a wallet request to the Omega swap router (OmegaSwapRouter, deployments `swapRouter`) and checks what the user
 * would sign: the right contract and function, the connected account as payer and recipient, the amount and ETH value,
 * the tokens, and every leg on a venue in `venues`. Returns the decoded quote.
 */
function expectOmegaSwap(tx, { user, tokenIn, tokenOut, amountIn, venues, feeBps }) {
  expect(tx.to.toLowerCase() === SWAP_ROUTER, `to ${tx.to} (want the Omega swap router ${SWAP_ROUTER})`);
  const d = decodeFunctionData({ abi: UNIVERSAL_ADAPTER_ABI, data: tx.data });
  expect(d.functionName === 'swap', `function ${d.functionName}`);
  const q = d.args[0];
  expect(q.user.toLowerCase() === user && q.recipient.toLowerCase() === user, `payer ${q.user} / recipient ${q.recipient}`);
  expect(q.tokenIn.toLowerCase() === tokenIn && q.tokenOut.toLowerCase() === tokenOut, `tokens ${q.tokenIn} → ${q.tokenOut}`);
  expect(q.amountIn === amountIn && BigInt(tx.value) === amountIn, `amountIn ${q.amountIn}, value ${tx.value}`);
  expect(q.minAmountOut > 0n, 'a minimum amount out is set');
  expect(q.legs.length > 0 && q.legs.every((l) => venues.includes(l.venue.toLowerCase())), `venues ${q.legs.map((l) => l.venue).join(',')}`);
  if (feeBps !== undefined) expect(Number(q.feeBps) === feeBps, `feeBps ${q.feeBps}`);
  expect(Number(q.deadline) * 1000 > Date.now(), `deadline ${q.deadline} in the future`);
  return q;
}

async function connect(page) {
  if (await page.getByLabel('Connected wallet').count()) return;
  await page.getByRole('button', { name: 'Connect wallet' }).first().click();
  await page.getByRole('button', { name: /Mock Wallet \(E2E\)/ }).click();
  await page.getByLabel('Connected wallet').waitFor();
}

/** Tall viewport instead of fullPage: the shell rails are sticky, which full-page capture repeats mid-image. */
async function tallShot(page, path) {
  const h = await page.evaluate(() => Math.min(2400, Math.max(900, document.documentElement.scrollHeight)));
  await page.setViewportSize({ width: 1440, height: h });
  await page.waitForTimeout(300);
  await page.screenshot({ path });
  await page.setViewportSize({ width: 1440, height: 900 });
}

/** Waits for the relayer request, or fails fast with the error the page shows. */
async function proved(page) {
  await page.getByTestId('relayer-request').or(page.getByTestId('action-error')).first().waitFor({ timeout: 120_000 });
  if (await page.getByTestId('action-error').count()) throw new Error(`action error: ${await page.getByTestId('action-error').innerText()}`);
}

/** Records key-worker lifecycle (Playwright worker events) in order. */
function trackWorkers(page) {
  const log = [];
  let n = 0;
  page.on('worker', (w) => {
    const i = n++;
    log.push(`created#${i}`);
    w.on('close', () => log.push(`closed#${i}`));
  });
  return log;
}

// /admin/deploy: one local 4663 fork + generated plan, shared by both deploy tests (made on first use).
let deployFork = null;
const getDeployFork = () => (deployFork ??= prepareDeployFork(TMP, procs));

// /ceremony: the ceremony file + upload server needs a port the devnet build's CSP names (VITE_CEREMONY_ORIGINS).
const CEREMONY_PORT = Number(process.env.OMEGA_WEB_E2E_CEREMONY_PORT ?? 0) || (await freePort());

const tests = {
  // /ceremony: since 2026-12-16 the privacy proofs are PLONK over the public Hermez ptau, so there is no ceremony to run.
  // The page explains that (the contribution flows ceremony.mjs / ceremony-hosted.mjs are kept but out of the suite).
  async ceremony_none_needed(browser) {
    const { c, page, errors } = await ctx(browser, {});
    await page.goto(`${BASE}/ceremony`);
    await page.getByText('No setup ceremony needed').first().waitFor();
    await page.getByText(/982372c867d229c2/).first().waitFor();
    expect(errors.length === 0, `page errors: ${errors}`);
    await c.close();
    results.push({ name: 'ceremony_none_needed:detail', ok: true, note: '/ceremony: "No setup ceremony needed", Hermez ptau blake2b shown' });
  },

  async admin_deploy_tamper(browser) {
    const fork = await getDeployFork();
    const note = await tamperTest(browser, { ctx, connect, fork, tmp: TMP });
    results.push({ name: 'admin_deploy_tamper:detail', ok: true, note });
  },

  async admin_deploy_sign_all(browser) {
    const fork = await getDeployFork();
    const note = await signAllTest(browser, { ctx, connect, fork, tmp: TMP, shot: noShots ? null : (page, f) => tallShot(page, `${SHOTS}/${f}`) });
    results.push({ name: 'admin_deploy_sign_all:detail', ok: true, note });
  },

  // The Base plan (plan.mjs --base) signed on /admin/deploy against a local Base fork.
  async admin_deploy_base_sign_all(browser) {
    const fork = await prepareBaseDeployFork(TMP, procs);
    const note = await signAllTest(browser, { ctx, connect, fork, tmp: TMP, shot: noShots ? null : (page, f) => tallShot(page, `${SHOTS}/${f}`) });
    results.push({ name: 'admin_deploy_base_sign_all:detail', ok: true, note });
  },

  async connect_overview(browser) {
    const { c, page, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'reject' } });
    await page.goto(`${BASE}/`);
    await page.getByRole('heading', { level: 1, name: 'Overview' }).waitFor();
    // Not connected: the shared "Connect a wallet first" box; its button opens the wallet picker.
    const prompt = page.getByTestId('connect-wallet-prompt');
    await prompt.waitFor();
    await prompt.click();
    await page.getByRole('button', { name: /Mock Wallet \(E2E\)/ }).click();
    await page.getByLabel('Connected wallet').waitFor();
    await prompt.waitFor({ state: 'detached' });
    await page.getByRole('heading', { name: 'Your tokens' }).waitFor();
    await page.getByRole('columnheader', { name: 'Total owned' }).waitFor({ timeout: 20_000 });
    await page.locator('.w-fresh', { hasText: /Updated .* from rpc/ }).first().waitFor({ timeout: 20_000 });
    expect(errors.length === 0, `page errors: ${errors}`);
    await c.close();
  },

  // Any token, on a fully synthetic chain (synthetic token/pool addresses, mocked RPC; nothing reaches a network):
  // discovery list → identicon + full address → token check "high" needs the checkbox → route through the Omega swap
  // router (Uniswap v3 venue, Omega fee shown) → review cross-checks → wallet request rejected. Then a pasted "trap" token is blocked, and the
  // extension/mobile deep link pre-fills the page.
  async swap_any_token(browser) {
    const chain = syntheticChain({ user: USER });
    const { c, page, rpcMethods, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'reject' }, mockChain: chain, tokenLists: true });
    const NEWT = SYN_TOKENS.NEWT.address;
    const TRAP = SYN_TOKENS.TRAP.address;
    await page.goto(`${BASE}/swap`);
    await connect(page);
    // Any token by its contract address (the one token picker): no list knows NEWT, so the app reads it from the chain.
    await page.getByTestId('swap-out').click();
    const box = page.getByRole('combobox', { name: 'Search by symbol, name or address' });
    await box.waitFor();
    await box.fill(NEWT);
    const opt = page.getByTestId(`token-option-${NEWT}`);
    await opt.waitFor({ timeout: 30_000 });
    await opt.getByText('Unverified', { exact: true }).waitFor();
    expect((await opt.innerText()).includes('NEWT'), 'symbol read from the token contract');
    const imgSrcs = await page.locator('img').evaluateAll((xs) => xs.map((x) => x.getAttribute('src') ?? ''));
    expect(imgSrcs.every((u) => u.startsWith('/token-logos/') || u.startsWith('data:image/png;base64,')), `only shipped logos or API pictures (data:), got ${imgSrcs.join(', ')}`);
    if (!noShots) await page.screenshot({ path: `${SHOTS}/state-swap-anytoken-picker-1440.png` });
    await opt.click();
    await box.waitFor({ state: 'detached' });
    // The pick reads the token from its contract first, then To shows NEWT by its address.
    await page.getByTestId('swap-out').and(page.locator(`[aria-label^="To: NEWT, unverified, ${NEWT}" i]`)).waitFor({ timeout: 30_000 });
    await page.getByTestId('swap-out-address').getByText(getAddress(NEWT)).waitFor();
    // Token check before the swap: brand new → high → checkbox.
    const risk = page.getByTestId(`risk-${NEWT}`);
    await risk.and(page.locator('[data-level="high"]')).waitFor({ timeout: 30_000 });
    await risk.getByText(/brand new/).first().waitFor();
    await page.getByLabel(/You pay/).fill('0.001');
    const receipt = page.getByLabel('Swap price');
    await receipt.waitFor({ timeout: 30_000 });
    await page.locator('[data-route-mode="omega"]').waitFor();
    for (const label of ['Minimum you get', 'Omega fee']) await receipt.getByText(label, { exact: true }).first().waitFor();
    await receipt.getByText(/^0\.30% \(/).first().waitFor();
    // One button: Swap goes straight to the wallet (no review screen), only after the high-risk acknowledgement.
    const swap = page.getByRole('button', { name: 'Swap', exact: true });
    expect(await swap.isDisabled(), 'Swap disabled until the high-risk checkbox is ticked');
    await page.getByTestId('risk-gate-reason').waitFor();
    await page.getByTestId('risk-ack').check();
    await waitUntil(async () => !(await swap.isDisabled()), 15_000, 'Swap enabled after the acknowledgement');
    await swap.click();
    await page.getByText('You said no in your wallet. Nothing was sent.').waitFor({ timeout: 15_000 });
    expect((await page.getByTestId('tx-flow').count()) === 0, 'no review screen');
    if (!noShots) await tallShot(page, `${SHOTS}/state-swap-anytoken-review-1440.png`);
    const sent = await page.evaluate(() => window.__sentTx);
    expect(sent.length === 1, `expected one wallet request, got ${sent.length}`);
    const tx = sent[0];
    const sq = expectOmegaSwap(tx, { user: USER, tokenIn: WETH, tokenOut: NEWT, amountIn: 1_000_000_000_000_000n, venues: [ROUTER], feeBps: SWAP_FEE_BPS });
    expect(sq.legs.length === 1 && sq.legs[0].tokenOut.toLowerCase() === NEWT, 'one Uniswap v3 leg WETH → NEWT');
    // Pasted trap token, chosen with the keyboard (Enter picks the first result): blocked, no swap.
    await page.getByTestId('swap-out').click();
    await box.waitFor();
    await box.fill(TRAP);
    await page.getByTestId(`token-option-${TRAP}`).waitFor({ timeout: 30_000 });
    await box.press('Enter');
    await box.waitFor({ state: 'detached' });
    await page.getByTestId(`risk-${TRAP}`).and(page.locator('[data-level="blocked"]')).waitFor({ timeout: 30_000 });
    await page.getByTestId(`risk-${TRAP}`).getByText('We could not sell it in a test').first().waitFor();
    await page.getByText('You can’t swap this token here.').waitFor();
    await page.getByLabel('Swap price').waitFor({ timeout: 30_000 });
    expect(await page.getByRole('button', { name: 'Swap', exact: true }).isDisabled(), 'Swap disabled for a blocked token');
    if (!noShots) await tallShot(page, `${SHOTS}/state-swap-anytoken-blocked-1440.png`);
    // Deep link (extension / mobile hand-off): tokens and amount pre-filled, nothing signed.
    await page.goto(`${BASE}/swap?in=ETH&out=${NEWT}&amount=0.002`);
    await page.getByTestId('swap-out').and(page.locator(`[aria-label^="To: NEWT, unverified, ${NEWT}"]`)).waitFor({ timeout: 30_000 });
    expect((await page.getByLabel(/You pay/).inputValue()) === '0.002', 'amount from the link');
    await page.getByText('Opened from a link').waitFor();
    expect(!rpcMethods.includes('eth_sendRawTransaction'), 'nothing broadcast');
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'swap_any_token:detail', ok: true, note: `synthetic chain + token lists only; NEWT pasted (read from the chain) high → ack → one-click swap() on the Omega swap router ${tx.to} (v3 leg via SwapRouter02, fee ${sq.feeBps} bps, ${(tx.data.length - 2) / 2} bytes), rejected 4001; TRAP pasted + Enter → blocked; deep link ok; RPC: ${[...new Set(chain.calls.map((x) => x.split(':')[0]))].join(',')}` });
    await c.close();
  },

  // Token pictures (@omega/tokens): verified logos from this origin (/token-logos/…), a creator picture through the
  // (mocked) Omega API with "from the creator · not verified", a look-alike answer (409) shown as a warning sign, and
  // an identicon when the API has nothing (404). Synthetic chain and tokens only; screenshots in light and dark.
  async token_logos(browser) {
    const NEWT = SYN_TOKENS.NEWT.address;
    const TRAP = SYN_TOKENS.TRAP.address;
    const SAMPLE = readFileSync(new URL('../../../packages/tokens/fixtures/creator-sample.png', import.meta.url));
    const DIR = `${SHOTS}/token-logos`;
    mkdirSync(DIR, { recursive: true });
    const notes = [];
    for (const theme of ['paper', 'graphite']) {
      const chain = syntheticChain({ user: USER });
      const { c, page, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'reject' }, mockChain: chain, tokenLists: true });
      // The devnet build's CSP allows the local API origin; the app asks it for creator pictures.
      await c.addInitScript(`localStorage.setItem('omega.web.v1.settings', JSON.stringify(Object.assign(JSON.parse(localStorage.getItem('omega.web.v1.settings')||'{}'), { apiBaseUrl: 'http://127.0.0.1:3500', theme: '${theme}', transparency: 'full' })))`);
      let mode = 'none'; // first pass: the API has no picture for anything (identicons)
      const logoCalls = [];
      await page.route('**/v1/token-logo/**', async (route) => {
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
        if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        const addr = route.request().url().split('/').pop().toLowerCase();
        logoCalls.push(`${mode}:${addr}`);
        if (mode === 'api' && addr === NEWT) return route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'image/png', 'cache-control': 'no-store' }, body: SAMPLE });
        if (mode === 'api' && addr === TRAP) return route.fulfill({ status: 409, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ error: { code: 'lookalike', message: 'This token looks like a verified token.', details: { resembles: 'USDG' } } }) });
        return route.fulfill({ status: 404, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify({ error: { code: 'not_found', message: 'No picture.' } }) });
      });
      const foreignImages = [];
      page.on('request', (r) => {
        const u = r.url();
        if (r.resourceType() === 'image' && !u.startsWith('data:') && !u.startsWith(`${BASE}/`)) foreignImages.push(u);
      });
      const box = page.getByRole('combobox', { name: 'Search by symbol, name or address' });
      // The one token picker: any token by pasting its contract address (no list knows NEWT or TRAP).
      const pasted = async (addr) => {
        await page.getByTestId('swap-out').click();
        await box.waitFor();
        await box.fill(addr);
        const opt = page.getByTestId(`token-option-${addr}`);
        await opt.waitFor({ timeout: 30_000 });
        return opt;
      };
      await page.goto(`${BASE}/swap`);
      await connect(page);
      // Verified: ETH on the From side, its logo from this origin, decoded.
      const ethIcon = page.getByTestId('swap-in').locator('[data-token-icon="verified"] img');
      await ethIcon.waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('[data-token-icon="verified"] img')].every((i) => i.complete && i.naturalWidth > 0));
      const src = await ethIcon.getAttribute('src');
      expect(/^\/token-logos\/[0-9a-f]{16}\.png$/.test(src), `verified logo from this origin, got ${src}`);
      // The picker with nothing typed: the registry tokens with the logos shipped with the app (ETH included).
      await page.getByTestId('swap-out').click();
      await box.waitFor();
      const rowImgs = page.locator('.br-tpd__row img');
      await rowImgs.first().waitFor({ timeout: 15_000 });
      await page.waitForFunction(() => [...document.querySelectorAll('.br-tpd__row img')].every((i) => i.complete && i.naturalWidth > 0));
      const pickerSrcs = await rowImgs.evaluateAll((xs) => xs.map((x) => x.getAttribute('src') ?? ''));
      expect(pickerSrcs.length >= 2 && pickerSrcs.every((u) => /^\/token-logos\/[0-9a-f]{16}\.png$/.test(u)), `picker logos from this origin, got ${pickerSrcs.join(', ')}`);
      await page.keyboard.press('Escape');
      await box.waitFor({ state: 'detached' });
      // Pass 1: the API has no pictures → NEWT gets an identicon; its row in the picker shows letters, no picture.
      {
        const opt = await pasted(NEWT);
        await opt.getByText('Unverified', { exact: true }).waitFor();
        expect((await opt.locator('img').count()) === 0, 'no picture for an unknown token in the picker');
        await opt.click();
        await box.waitFor({ state: 'detached' });
        await page.getByTestId('swap-out').locator('[data-token-icon="identicon"]').waitFor({ timeout: 15_000 });
        expect((await page.getByTestId('swap-out').locator(`svg[data-identicon="${NEWT}"]`).count()) === 1, 'identicon for NEWT when the API has no picture');
        await page.getByTestId('swap-out-address').getByText(getAddress(NEWT)).waitFor();
      }
      // Pass 2: the API now has a creator picture for NEWT and calls TRAP a look-alike of USDG (fresh page, empty cache).
      mode = 'api';
      await page.reload();
      await page.getByTestId('swap-out').waitFor();
      // TRAP, chosen with the keyboard: the field shows the warning sign (no picture), the tag and the full address.
      await pasted(TRAP);
      await box.press('Enter');
      await box.waitFor({ state: 'detached' });
      await page.getByTestId('swap-out').locator('[data-token-icon="lookalike"]').waitFor({ timeout: 15_000 });
      expect((await page.getByTestId('swap-out').locator('[data-token-icon="lookalike"] img').count()) === 0, 'no picture for a look-alike');
      await page.getByTestId('swap-out-tag').locator('[data-token-logo-tag="lookalike"]').waitFor();
      await page.getByTestId('swap-out-address').getByText(getAddress(TRAP)).waitFor();
      // Choose NEWT: the field shows the creator picture (data: URL from the Omega API), the tag and the full address.
      await (await pasted(NEWT)).click();
      await box.waitFor({ state: 'detached' });
      const creator = page.getByTestId('swap-out').locator('[data-token-icon="creator"] img');
      await creator.waitFor({ timeout: 15_000 });
      expect((await creator.getAttribute('src')).startsWith('data:image/png;base64,'), 'creator picture as a data: URL');
      await page.getByTestId('swap-out-tag').locator('[data-token-logo-tag="creator"]').waitFor();
      await page.getByTestId('swap-out-address').getByText(getAddress(NEWT)).waitFor();
      // Price: the pair shows both pictures, the creator words and full addresses.
      await page.getByTestId(`risk-${NEWT}`).and(page.locator('[data-level="high"]')).waitFor({ timeout: 30_000 });
      await page.getByLabel(/You pay/).fill('0.001');
      await page.getByLabel('Swap price').waitFor({ timeout: 30_000 });
      const pair = page.getByTestId('swap-pair').first();
      await pair.locator('[data-token-icon="verified"]').waitFor();
      await pair.locator('[data-token-icon="creator"]').waitFor();
      await pair.locator('[data-token-logo-tag="creator"]').getByText('from the creator · not verified').waitFor();
      await pair.getByText(getAddress(NEWT)).waitFor();
      await pair.getByText('Native asset').waitFor();
      await page.getByTestId('risk-ack').check();
      await pair.scrollIntoViewIfNeeded();
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${DIR}/swap-price-${theme}.png` });
      // Home: the hero and the "Your tokens" table carry the shipped ETH logo.
      await page.goto(`${BASE}/`);
      await page.getByRole('heading', { level: 1, name: 'Overview' }).waitFor();
      await page.locator('.g-hero [data-token-icon="verified"] img').waitFor({ timeout: 20_000 });
      await page.getByRole('columnheader', { name: 'Total owned' }).waitFor({ timeout: 20_000 });
      const ownedIcon = page.locator('.w-table [data-token-icon="verified"]').first();
      const hasOwned = await ownedIcon.waitFor({ timeout: 10_000 }).then(() => true, () => false);
      await page.waitForFunction(() => [...document.querySelectorAll('[data-token-icon] img')].every((i) => i.complete && i.naturalWidth > 0));
      await page.screenshot({ path: `${DIR}/home-${theme}.png` });
      await page.setViewportSize({ width: 1440, height: 1250 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${DIR}/home-owned-${theme}.png` });
      await page.setViewportSize({ width: 1440, height: 900 });
      expect(foreignImages.length === 0, `third-party image requests: ${foreignImages.join(', ')}`);
      expect(logoCalls.every((x) => !/native|0x0bd7d3|0x5fc536/.test(x)), `no API request for verified tokens: ${logoCalls.join(', ')}`);
      expect(errors.length === 0, `page errors: ${errors}`);
      notes.push(`${theme}: verified ${src}; API calls ${[...new Set(logoCalls.map((x) => x.split(':')[0]))].join('/')} (${logoCalls.length}); owned-table icon ${hasOwned ? 'yes' : 'no rows'}`);
      await c.close();
    }
    results.push({ name: 'token_logos:detail', ok: true, note: `synthetic chain + token lists + mocked /v1/token-logo; picker logos (ETH included) from this origin; NEWT creator (data:), TRAP look-alike of USDG, identicon on 404; no third-party images. ${notes.join(' · ')}` });
  },

  async swap_review_rejected(browser) {
    const { c, page, rpcMethods, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'reject' }, mockBalance: true, tokenLists: true });
    await page.goto(`${BASE}/swap`);
    await connect(page);
    expect((await page.locator('select').count()) === 0, 'no native <select> on Swap');
    await page.getByTestId('swap-in').getByText('Verified').waitFor();
    // Keyboard-only token choice through the design-system AssetPicker sheet.
    const pick = async (field, query, symbol, address) => {
      await page.getByTestId(field).focus();
      await page.keyboard.press('Enter');
      const box = page.getByRole('combobox', { name: 'Search by symbol, name or address' });
      await box.waitFor();
      await box.focus();
      await page.keyboard.type(query);
      // The results for what was typed, the checked token first; Enter picks it.
      await page.locator('.br-tpd__row').first().and(page.getByTestId(`token-option-${address}`)).waitFor({ timeout: 15_000 });
      await page.keyboard.press('Enter');
      await box.waitFor({ state: 'detached' });
      expect((await page.getByTestId(field).getAttribute('aria-label')).startsWith(`${field === 'swap-in' ? 'From' : 'To'}: ${symbol}, verified`), `${field} shows ${symbol}`);
    };
    await pick('swap-out', 'weth', 'WETH', WETH);
    await pick('swap-out', USDG_4663, 'USDG', USDG_4663);
    if (!noShots) {
      await page.getByTestId('swap-in').click();
      await page.getByRole('combobox', { name: 'Search by symbol, name or address' }).waitFor();
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${SHOTS}/state-swap-picker-1440.png` });
      await page.keyboard.press('Escape');
      await page.getByRole('combobox', { name: 'Search by symbol, name or address' }).waitFor({ state: 'detached' });
    }
    await page.getByLabel(/You pay/).fill('0.001');
    const receipt = page.getByLabel('Swap price');
    await receipt.waitFor({ timeout: 30_000 });
    // Compact price: rate, minimum and the Omega fee; the rest is one tap away under "More details".
    for (const label of ['Minimum you get', 'Omega fee']) await receipt.getByText(label, { exact: true }).first().waitFor();
    await receipt.getByText('More details').click();
    for (const label of ['Route', 'Price good for']) await receipt.getByText(label, { exact: true }).first().waitFor();
    // One button: Swap goes straight to the wallet (no review screen). The mock wallet says no.
    await page.getByRole('button', { name: 'Swap', exact: true }).click();
    await page.getByText('You said no in your wallet. Nothing was sent.').waitFor({ timeout: 15_000 });
    expect((await page.getByTestId('tx-flow').count()) === 0, 'no review screen');
    const sent = await page.evaluate(() => window.__sentTx);
    expect(sent.length === 1, `expected one wallet request, got ${sent.length}`);
    const tx = sent[0];
    // Live route (since 16 Dec 2026): swap() on the Omega swap router, legs only on its pinned venues.
    expect(tx.from.toLowerCase() === USER, `from ${tx.from}`);
    const sq = expectOmegaSwap(tx, { user: USER, tokenIn: WETH, tokenOut: USDG_4663, amountIn: 1_000_000_000_000_000n, venues: OMEGA_VENUES });
    expect(!rpcMethods.includes('eth_sendRawTransaction'), 'nothing broadcast');
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'swap_review_rejected:detail', ok: true, note: `wallet request constructed: swap() on the Omega swap router to=${tx.to} value=${tx.value} fee ${sq.feeBps} bps, legs ${sq.legs.map((l) => l.venue).join('+')} (${(tx.data.length - 2) / 2} bytes); rejected with 4001; RPC methods seen: ${[...new Set(rpcMethods)].join(',')}` });
    if (!noShots) await tallShot(page, `${SHOTS}/state-swap-rejected-1440.png`);
    await c.close();
  },

  async swap_usdg_eth(browser) {
    // USDG → ETH, the pair the founder hit "Enter a valid amount" on: the amount is typed (or comes from a link) while
    // the USDG balance is still loading. Once it loads, the field and the button must agree: price shown, Review on.
    // Balances are mocked for the synthetic account (1 ETH; balanceOf answers 1e18 base units = 1,000,000,000,000 USDG)
    // and the balanceOf answer is first held back 4 s, later first answered 0 (an old read) before the real balance.
    const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
    const { c, page, rpcMethods, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'reject' }, mockBalance: true, mockTokenBalance: true });
    let zeroUntil = 0;
    await page.route(`${MAINNET_RPC}/**`, async (route) => {
      const body = (() => { try { return JSON.parse(route.request().postData() ?? 'null'); } catch { return null; } })();
      const isBalanceOf = (x) => String(x?.params?.[0]?.data ?? x?.params?.[0]?.input ?? '').toLowerCase() === `0x70a08231${USER.slice(2).padStart(64, '0')}`;
      if (!Array.isArray(body) && isBalanceOf(body) && Date.now() < zeroUntil) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result: `0x${'0'.repeat(64)}` }) });
      if ((Array.isArray(body) ? body : [body]).some(isBalanceOf)) await new Promise((r) => setTimeout(r, 4000));
      return route.fallback();
    });
    const sides = async (from, to) => {
      await page.getByTestId('swap-in').and(page.locator(`[aria-label^="From: ${from},"]`)).waitFor({ timeout: 30_000 });
      await page.getByTestId('swap-out').and(page.locator(`[aria-label^="To: ${to},"]`)).waitFor({ timeout: 30_000 });
    };
    const agrees = async (amount) => {
      const review = page.getByRole('button', { name: 'Swap', exact: true });
      await page.getByLabel('Swap price').waitFor({ timeout: 30_000 });
      await page.getByText(/^Balance [1-9][\d,.]* USDG$/).first().waitFor({ timeout: 60_000 });
      await waitUntil(async () => !(await review.isDisabled()), 60_000, `Swap enabled for ${amount} USDG`);
      expect((await page.locator('.sw-amount .om-field__error').count()) === 0, `no amount error for ${amount} USDG`);
      expect((await page.getByText(/valid amount|Fix the amount|Not enough USDG/).count()) === 0, `no stale amount message for ${amount} USDG`);
    };
    // 1. Deep link `out=ETH` alone: ETH was the default input, so the sides swap to USDG → ETH.
    await page.goto(`${BASE}/swap?out=ETH&amount=5`);
    await connect(page);
    await sides('USDG', 'ETH');
    expect((await page.getByLabel(/You pay/).inputValue()) === '5', 'amount from the link');
    await agrees('5');
    // 2. Typed while the balance still reads 0 (fresh page, flip to USDG → ETH): "Not enough USDG" is right at first;
    //    when the next read (30 s refresh) brings the real balance, both the field and the button must clear.
    zeroUntil = Date.now() + 10_000;
    await page.goto(`${BASE}/swap`);
    await sides('ETH', 'USDG');
    await page.getByRole('button', { name: 'Swap direction' }).click();
    await sides('USDG', 'ETH');
    await page.getByText(/^Balance 0(\.0+)? USDG$/).first().waitFor({ timeout: 30_000 });
    await page.getByLabel(/You pay/).fill('2.5');
    await page.getByText('Not enough USDG.').first().waitFor({ timeout: 30_000 });
    await agrees('2.5');
    // One click: the first step (approve USDG) goes straight to the wallet, which says no; nothing is sent.
    await page.getByRole('button', { name: 'Swap', exact: true }).click();
    await page.getByText('You said no in your wallet. Nothing was sent.').waitFor({ timeout: 15_000 });
    expect((await page.getByTestId('tx-flow').count()) === 0, 'no review screen');
    const sent = await page.evaluate(() => window.__sentTx);
    expect(sent.length === 1 && sent[0].to.toLowerCase() === USDG && sent[0].data.startsWith('0x095ea7b3'), `first request approves USDG (${sent[0]?.to} ${sent[0]?.data?.slice(0, 10)})`);
    expect(!rpcMethods.includes('eth_sendRawTransaction'), 'nothing broadcast');
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'swap_usdg_eth:detail', ok: true, note: 'link ?out=ETH&amount=5 (balance held back 4 s) → USDG → ETH, price + Swap on; typed 2.5 while the balance read 0 → "Not enough USDG", then the real balance → no stale amount error, Swap on; one click → approve(USDG) asked and rejected (4001)' });
    if (!noShots) await tallShot(page, `${SHOTS}/state-swap-usdg-eth-1440.png`);
    await c.close();
  },

  async bridge_partner_routes_rejected(browser) {
    // Across / Relay APIs answered from the recorded fixtures (synthetic user swapped for the E2E account, Across quote
    // times moved to now). Checks the comparison table and that the Across deposit request targets the pinned SpokePool.
    const { c, page, rpcMethods, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'reject' }, mockBalance: true });
    const FX = new URL('../../../packages/chain/src/fixtures/partner/', import.meta.url);
    const swapUser = (t) => t.replace(/0{36}dead/gi, `${'0'.repeat(36)}${USER.slice(-4)}`);
    const apiCalls = [];
    await c.route('https://app.across.to/**', async (route) => {
      apiCalls.push('across');
      const j = JSON.parse(swapUser(readFileSync(new URL('across-suggested-fees-weth-4663-1.json', FX), 'utf8')));
      const now = Math.floor(Date.now() / 1000);
      Object.assign(j, { timestamp: String(now), fillDeadline: String(now + 7200) });
      await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(j) });
    });
    await c.route('https://api.relay.link/**', async (route) => {
      apiCalls.push('relay');
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST' } });
      // Relay is quoted for the deposit after the Omega fee (the Omega Relay contract takes it on top): the recorded
      // quote is moved to the amount asked for, as packages/chain/src/relayFee.test.ts does.
      const j = JSON.parse(swapUser(readFileSync(new URL('relay-quote-eth-4663-1.json', FX), 'utf8')));
      const amount = String(JSON.parse(route.request().postData() ?? '{}').amount ?? '');
      if (/^\d+$/.test(amount)) {
        j.details.currencyIn.amount = amount;
        if (j.protocol?.v2?.paymentDetails) j.protocol.v2.paymentDetails.amount = amount;
        for (const st of j.steps) if (st.id === 'deposit') st.items[0].data.value = amount;
      }
      await route.fulfill({ contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: JSON.stringify(j) });
    });
    await page.goto(`${BASE}/bridge`);
    await connect(page);
    const box = page.getByTestId('route-compare');
    await box.waitFor();
    await box.getByLabel('Amount (ETH)').fill('0.1');
    await box.getByRole('button', { name: /^(Get|Refresh) prices$/ }).click();
    const table = page.getByRole('region', { name: 'Bridge routes' });
    await table.waitFor({ timeout: 15_000 });
    for (const id of ['across', 'relay']) await page.getByTestId(`route-${id}`).waitFor();
    if (await page.getByTestId('route-canonical').count()) throw new Error('the official bridge is no longer offered on /bridge');
    // Across is quoted for the amount after the Omega fee (10 bps, live fee table), then floored to the 4663 minimum
    // relayer fee: the full-precision amount on hover is exactly that.
    const acrossNet = acrossNetRequest({ originChainId: 4663, destinationChainId: 1, asset: 'ETH', amount: 10n ** 17n, depositor: USER, recipient: USER }, { wrapper: '0x4925669b7f9ef4b11fab16e80d25d1768b10990b', bps: 10 }).amount;
    await page.getByTestId('route-across').getByTitle(`${formatEther(acrossFlooredOutput(4663, acrossNet, 99_868_733_274_651_514n))} ETH`, { exact: true }).waitFor();
    // Across goes through the Omega Across contract (BRIDGE_ACROSS), Relay through the Omega Relay contract (BRIDGE_FAST,
    // live since 2026-12-18): both show the Omega fee they include.
    await page.getByTestId('omega-fee-across').getByText(/Includes Omega fee/).waitFor();
    await page.getByTestId('omega-fee-relay').getByText(/Includes Omega fee/).waitFor();
    if (!noShots) await tallShot(page, `${SHOTS}/state-bridge-routes-1440.png`);
    // One click (owner 2026-12-17): "Bridge" goes straight to the wallet, no review screen.
    await page.getByTestId('bridge-go-across').click();
    await page.getByTestId('bridge-auto').waitFor();
    await page.getByText('You said no in your wallet. Nothing was sent.').waitFor({ timeout: 15_000 });
    expect((await page.getByTestId('tx-flow').count()) === 0, 'no review screen');
    const sent = await page.evaluate(() => window.__sentTx);
    expect(sent.length === 1, `expected one wallet request, got ${sent.length}`);
    const tx = sent[0];
    // Live since go-live: Across goes through the deployed OmegaAcrossFeeWrapper (fee 10 bps), which calls the SpokePool.
    expect(tx.to.toLowerCase() === '0x4925669b7f9ef4b11fab16e80d25d1768b10990b', `to ${tx.to}`);
    expect(tx.data.slice(0, 10) === '0xd863b1cc', `selector ${tx.data.slice(0, 10)}`); // deposit(AcrossDeposit,uint16,uint64)
    expect(BigInt(tx.value) === 100_000_000_000_000_000n, `value ${tx.value}`);
    expect(tx.data.toLowerCase().includes(USER.slice(2).toLowerCase()), 'recipient/depositor is the connected account');
    expect(!rpcMethods.some((m) => /sendRawTransaction|sendTransaction/.test(m)), 'nothing broadcast');
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'bridge_partner_routes_rejected:detail', ok: true, note: `Across/Relay APIs from recorded fixtures (${[...new Set(apiCalls)].join(',')}); Across and Relay compared, both with the Omega fee; Across deposit via the Omega wrapper to ${tx.to} (${(tx.data.length - 2) / 2} bytes, value ${tx.value}) rejected with 4001` });
    await c.close();
  },

  async bridge_one_click_auto_switch(browser) {
    // Bridge from Ethereum while the wallet is on Robinhood Chain: one click switches the wallet to Ethereum by itself,
    // asks for the deposit, and switches back to Robinhood Chain afterwards (here the wallet declines the deposit).
    // Live Across prices; the mock wallet never signs.
    const FROM = '0x405004fe5f2120afb6c30e0d4bf7a7068e96c400';
    const { c, page, errors } = await ctx(browser, { wallet: { account: FROM, chainId: '0x1237', mode: 'reject' } });
    await page.goto(`${BASE}/bridge`);
    await connect(page);
    const box = page.getByTestId('route-compare');
    await box.waitFor();
    await page.getByRole('button', { name: 'Swap direction' }).click();
    await page.getByRole('button', { name: 'From: Ethereum' }).waitFor();
    await box.getByLabel('Amount (ETH)').fill('0.002');
    const go = page.locator('[data-testid="bridge-go-across"], [data-testid="bridge-go-relay"]').first();
    await go.waitFor({ timeout: 45_000 });
    await go.click();
    await page.getByText('You said no in your wallet. Nothing was sent.').waitFor({ timeout: 30_000 });
    await page.waitForTimeout(500);
    const switches = await page.evaluate(() => window.__chainSwitches);
    const calls = await page.evaluate(() => window.__walletCalls);
    const sent = await page.evaluate(() => window.__sentTx);
    expect(sent.length === 1, `one wallet request, got ${sent.length}`);
    expect(Number(switches[0]) === 1, `switched to Ethereum first: ${switches}`);
    expect(Number(switches[switches.length - 1]) === 4663, `switched back to Robinhood Chain: ${switches}`);
    expect(calls.indexOf('wallet_switchEthereumChain') < calls.indexOf('eth_sendTransaction'), 'switch before the request');
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'bridge_one_click_auto_switch:detail', ok: true, note: `switches ${switches.join(' → ')}; one request to ${sent[0].to} on Ethereum, declined; wallet back on 4663` });
    await c.close();
  },

  async bridge_deposit_switch_rejected(browser) {
    const { c, page, rpcMethods, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'reject' }, mockL1: true });
    await page.goto(`${BASE}/bridge#official`);
    await connect(page);
    await page.getByRole('heading', { level: 1, name: 'Bridge' }).waitFor();
    await page.getByText('Balance on Ethereum: 1 ETH').waitFor({ timeout: 20_000 });
    await page.getByLabel('Amount (ETH)').first().fill('0.01');
    await page.getByRole('button', { name: 'Build and review deposit' }).click();
    await page.getByTestId('tx-flow').waitFor();
    const review = page.getByRole('article', { name: /Review:/ });
    for (const label of ['Requested by', 'Account', 'Network', 'Recipient', 'Amount', 'Balance change', 'Fees', 'Approved with']) await review.getByText(label, { exact: true }).first().waitFor();
    // The raw transaction under review targets the Robinhood Chain Delayed Inbox on Ethereum (chain 1).
    const raw = JSON.parse(await page.getByTestId('raw-tx').textContent());
    expect(raw.chainId === 1 && raw.to.toLowerCase() === L1_INBOX, `reviewed tx chain ${raw.chainId} to ${raw.to}`);
    // Wallet is on Robinhood Chain; the deposit is signed on Ethereum: the gate asks for a network switch first.
    await page.getByTestId('switch-network').click();
    await page.getByText('I understand this is a live transaction on Ethereum.').waitFor();
    const authorize = page.getByRole('button', { name: 'Authorize' });
    expect(await authorize.isDisabled(), 'Authorize disabled before the acknowledgement');
    await page.getByTestId('live-ack').check();
    await authorize.click();
    await page.getByTestId('tx-rejected').waitFor({ timeout: 15_000 });
    const sent = await page.evaluate(() => window.__sentTx);
    const calls = await page.evaluate(() => window.__walletCalls);
    expect(sent.length === 1, `expected one wallet request, got ${sent.length}`);
    const tx = sent[0];
    expect(tx.to.toLowerCase() === L1_INBOX, `to ${tx.to}`);
    expect(tx.data === '0x439370b1', `data ${tx.data}`);
    expect(BigInt(tx.value) === 10_000_000_000_000_000n, `value ${tx.value}`);
    expect(calls.includes('wallet_switchEthereumChain'), 'switched network through the wallet');
    const switches = await page.evaluate(() => window.__chainSwitches);
    expect(switches.length > 0 && switches.every((x) => Number(x) === 1), `network switch asked for Ethereum (chain 1) only: ${switches}`);
    expect(calls.indexOf('wallet_switchEthereumChain') < calls.lastIndexOf('eth_sendTransaction'), 'switch asked before the transaction');
    expect(!rpcMethods.some((m) => /sendRawTransaction|sendTransaction/.test(m)), 'nothing broadcast');
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'bridge_deposit_switch_rejected:detail', ok: true, note: `Ethereum RPC mocked (synthetic 1 ETH, no code). Wallet switched 0x1237 → 0x1; request to=${tx.to} data=${tx.data} value=${tx.value}; rejected with 4001. RPC methods: ${[...new Set(rpcMethods)].join(',')}` });
    if (!noShots) await tallShot(page, `${SHOTS}/state-bridge-deposit-rejected-1440.png`);
    await c.close();
  },

  async hoodlock_lock_review_rejected(browser) {
    // Live reads of the real HoodLock locker (fee, allowance) on 4663; balances of the synthetic account are mocked.
    const LOCKER = '0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f';
    const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
    const { c, page, rpcMethods, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'reject' }, mockBalance: true, mockTokenBalance: true });
    await page.goto(`${BASE}/rewards`);
    await connect(page);
    const form = page.getByTestId('hoodlock-lock-form');
    await form.waitFor();
    await form.locator('#hl-token').fill(WETH);
    await form.getByLabel('Amount', { exact: true }).fill('0.01');
    // One click, like HoodLock's site: Lock checks and test-runs, then asks the wallet straight away (no review screen).
    await form.getByText(/0\.005 ETH/).first().waitFor({ timeout: 30_000 });
    await page.getByTestId('hl-lock').click();
    await form.getByText('You said no in your wallet. Nothing was sent.').waitFor({ timeout: 30_000 });
    const sent = await page.evaluate(() => window.__sentTx);
    expect(sent.length === 1, `expected one wallet request, got ${sent.length}`);
    const tx = sent[0];
    expect(tx.to.toLowerCase() === WETH, `approval goes to the token (${tx.to})`);
    expect(BigInt(tx.value ?? '0x0') === 0n, `no ETH on approval (${tx.value})`);
    expect(tx.data.toLowerCase() === `0x095ea7b3${LOCKER.slice(2).padStart(64, '0')}${(10n ** 16n).toString(16).padStart(64, '0')}`, `exact approve(locker, 0.01 WETH): ${tx.data}`);
    expect(!rpcMethods.includes('eth_sendRawTransaction'), 'nothing broadcast');
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'hoodlock_lock_review_rejected:detail', ok: true, note: `live fee and allowance read from HoodLock; balances mocked for the synthetic account; one-click Lock; wallet asked for approve(locker, 1e16) exactly; rejected with 4001; RPC methods: ${[...new Set(rpcMethods)].join(',')}` });
    if (!noShots) await tallShot(page, `${SHOTS}/state-hoodlock-lock-review-1440.png`);
    await c.close();
  },

  // Send is one click (owner 2026-12-17): the Send button checks, then asks the wallet straight away (no review screen).
  async send_one_click_rejected(browser) {
    const FRIEND = '0x1234567890abcdef1234567890abcdef12345678';
    // A public mainnet account that holds a little ETH, so the network-fee estimate works. The mock wallet only declines:
    // nothing can be signed or sent.
    const FROM = '0x405004fe5f2120afb6c30e0d4bf7a7068e96c400';
    const { c, page, rpcMethods, errors } = await ctx(browser, { wallet: { account: FROM, chainId: '0x1237', mode: 'reject' } });
    await page.goto(`${BASE}/send`);
    await connect(page);
    await page.getByTestId('send-to').fill(FRIEND);
    await page.locator('[data-testid="send-to-check"][data-level="ok"], [data-testid="send-to-check"][data-level="warn"]').waitFor({ timeout: 45_000 });
    if ((await page.getByTestId('send-to-check').getAttribute('data-level')) === 'warn') await page.getByTestId('send-warn-ack').check();
    // 0.0001 ETH: the account holds well under 0.001 ETH now (0.00084 on 2026-12-21), and Send stays off above the balance.
    await page.getByLabel(/Amount \(/).fill('0.0001');
    await page.getByTestId('send-review').click();
    await page.getByText('You said no in your wallet. Nothing was sent.').waitFor({ timeout: 30_000 }).catch(async () => { throw new Error(`no decline message: ${(await page.locator('main').innerText()).replace(/\s+/g, ' ').slice(-300)}`); });
    expect((await page.getByTestId('tx-flow').count()) === 0, 'no review screen');
    const sent = await page.evaluate(() => window.__sentTx);
    expect(sent.length === 1, `one wallet request, got ${sent.length}`);
    expect(sent[0].to.toLowerCase() === FRIEND && BigInt(sent[0].value) === 10n ** 14n && (sent[0].data ?? '0x') === '0x', `exact 0.0001 ETH to the friend: ${JSON.stringify(sent[0])}`);
    expect(!rpcMethods.includes('eth_sendRawTransaction'), 'nothing broadcast');
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'send_one_click_rejected:detail', ok: true, note: 'Send → wallet asked for exactly 0.0001 ETH to the friend, no review screen; declined → "Nothing was sent"' });
    await c.close();
  },

  async vault_create_verify(browser) {
    // 24-word backup (owner 2026-12-17): no file. Words shown once, 3 typed back; key sessions kept apart.
    const { c, page, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'reject' } });
    const wlog = trackWorkers(page);
    await page.goto(`${BASE}/vaults`);
    // Signed out: no vaults, and Create vault asks for a wallet first (owner 2026-12-17).
    await page.getByText('Connect your wallet').first().waitFor();
    await connect(page);
    await page.getByTestId('vault-create-open').click();
    // Too short: red text under the field, nothing made.
    await page.getByTestId('device-pass').fill('short');
    await page.getByTestId('vault-create').click();
    await page.getByText('Too short. Use at least 10 characters.').waitFor();
    await page.getByTestId('device-pass').fill('device passphrase 1');
    await page.getByTestId('device-pass2').fill('device passphrase 1');
    let downloaded = false;
    page.on('download', () => (downloaded = true));
    await page.getByTestId('vault-create').click();
    await page.getByTestId('vault-words').waitFor({ timeout: 120_000 });
    const words = await readWords(page, 'vault-words');
    await page.getByTestId('vault-wrote').check();
    await page.getByTestId('vault-to-check').click();
    // A wrong word is refused.
    const first = page.locator('input[data-testid^="vault-check-"]').first();
    await typeBack(page, words, 'vault');
    await first.fill('zzzz');
    await page.getByTestId('vault-check-submit').click();
    await page.getByText('At least one word does not match').waitFor();
    await typeBack(page, words, 'vault');
    await page.getByTestId('vault-check-submit').click();
    await page.getByTestId('vault-record').first().waitFor();
    // The device worker is closed before the words' session starts, and that session is closed afterwards.
    expect(wlog.indexOf('closed#0') !== -1 && wlog.indexOf('closed#0') < wlog.indexOf('created#1') && wlog.includes('closed#1'), `worker order ${wlog.join(' ')}`);
    results.push({ name: 'vault_create_verify:workers', ok: true, note: wlog.join(' ') });
    const card = (await page.getByTestId('vault-record').first().innerText()).replace(/\s+/g, ' ');
    expect(/24 words, checked/.test(card) && /not active yet/.test(card), `card: ${card.slice(0, 300)}`);
    await page.getByTestId('vault-activate').waitFor();
    // Disconnect vault (with a confirmation) hides it; Import vault with the 24 words brings it back.
    await page.getByTestId('vault-disconnect').click();
    await page.getByTestId('vault-disconnect-confirm').click();
    await page.getByText('No vault yet').waitFor();
    await page.getByTestId('vault-import-open').click();
    await page.getByTestId('vault-import-words').fill(words.slice(0, 23).join(' '));
    await page.getByTestId('vault-import-submit').click();
    await page.getByText('Type the 24 words').waitFor();
    await page.getByTestId('vault-import-words').fill(words.join(' '));
    await page.getByTestId('vault-import-submit').click();
    await page.getByTestId('vault-record').first().waitFor({ timeout: 60_000 });
    expect(!downloaded, 'nothing downloaded');
    const stored = await page.evaluate(() => JSON.stringify(localStorage));
    expect(!/passphrase|container/i.test(stored) && !stored.includes(words.slice(0, 4).join(' ')), 'no secrets or words in localStorage');
    expect(errors.length === 0, `page errors: ${errors}`);
    if (!noShots) await tallShot(page, `${SHOTS}/state-vault-verified-1440.png`);
    await c.close();
  },

  async security_lookalike(browser) {
    const { c, page, errors } = await ctx(browser, {});
    await page.goto(`${BASE}/security`);
    await page.getByRole('tab', { name: /Check an address/ }).click();
    const input = page.getByTestId('poison-input');
    await input.fill('0x1234aa00000000000000000000000000000beef9');
    await page.getByTestId('poison-unknown').waitFor();
    await page.getByLabel('Name for this address').fill('My exchange');
    await page.getByRole('button', { name: 'Save address' }).click();
    await page.getByTestId('poison-known').getByText('This is My exchange').waitFor();
    await input.fill('0x1234aa99999999999999999999999999999beef9');
    const warn = page.getByTestId('poison-lookalike');
    await warn.getByText('Careful: this is a look-alike').waitFor();
    expect(/My exchange/.test(await warn.innerText()), 'names the address it imitates');
    expect(errors.length === 0, `page errors: ${errors}`);
    if (!noShots) await tallShot(page, `${SHOTS}/state-security-lookalike-1440.png`);
    await c.close();
  },

  // Plain error messages (claims sweep 2026-12-15): RPC down, wallet on the wrong network, amount above the balance,
  // and the API's contract list (with null fields for external contracts) shown as the API's, not "not reachable".
  async plain_errors(browser) {
    // 1) Robinhood Chain RPC down: the home screen says so in words, the balance is "Unknown", no crash.
    {
      const { c, page, errors } = await ctx(browser, {});
      await c.route(`${MAINNET_RPC}/**`, (r) => r.abort());
      await c.addInitScript(`localStorage.setItem('omega.web.v1.settings', JSON.stringify({ watched: '${USER}' }))`);
      await page.goto(`${BASE}/`);
      await page.getByText('Network not answering').waitFor({ timeout: 30_000 });
      await page.locator('.g-hero__num', { hasText: 'Unknown' }).waitFor({ timeout: 30_000 });
      await page.locator('.om-error').first().waitFor({ timeout: 30_000 });
      const text = await page.locator('main').innerText();
      expect(!/TypeError|undefined|NaN/.test(text), 'no raw error text on the page');
      expect(!/\{\w+\}/.test(text), `no unfilled {placeholder} in messages: ${text.match(/.{0,40}\{\w+\}/)?.[0]}`);
      expect(errors.length === 0, `page errors: ${errors}`);
      await c.close();
    }
    // 2) Wallet on Ethereum (chain 1) while the page is Robinhood Chain. On connect the page asks the wallet to move to
    //    4663 (and only there); a wallet that agrees ends on 4663 with no note.
    {
      const { c, page, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1', mode: 'reject' } });
      await page.goto(`${BASE}/`);
      await connect(page);
      await page.getByLabel('Connected wallet').getByText(/Robinhood Chain/).waitFor({ timeout: 20_000 });
      const switches = await page.evaluate(() => window.__chainSwitches);
      expect(switches.length === 1 && Number(switches[0]) === 4663, `asked to switch to 4663 once on connect: ${switches}`);
      expect((await page.getByTestId('wrong-network-note').count()) === 0, 'no wrong-network note once on 4663');
      expect(errors.length === 0, `page errors: ${errors}`);
      await c.close();
    }
    //    A wallet that refuses the switch stays on chain 1: a plain note before anything is sent, and nothing is sent.
    {
      const { c, page, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1', mode: 'reject', refuseSwitch: true } });
      await page.goto(`${BASE}/`);
      await connect(page);
      const note = page.getByTestId('wrong-network-note');
      await note.waitFor({ timeout: 20_000 });
      const nt = await note.innerText();
      expect(/\(chain 1\)/.test(nt) && /chain 4663/.test(nt), `wrong-network note names both chains: ${nt}`);
      expect((await page.evaluate(() => window.__sentTx)).length === 0, 'nothing sent on the wrong network');
      expect(errors.length === 0, `page errors: ${errors}`);
      await c.close();
    }
    // 3) More than the balance (synthetic account, real zero balance): plain message, no review.
    {
      const { c, page, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'reject' } });
      await page.goto(`${BASE}/swap`);
      await connect(page);
      await page.getByText(/Balance 0(\.0+)? ETH/).first().waitFor({ timeout: 20_000 });
      await page.getByLabel(/You pay/).fill('5');
      await page.getByText('More than your available balance.').first().waitFor();
      const swap = page.getByRole('button', { name: 'Swap', exact: true });
      await swap.waitFor();
      expect(await swap.isDisabled(), 'no swap for an amount above the balance');
      expect(errors.length === 0, `page errors: ${errors}`);
      await c.close();
    }
    // 4) The API's contract list with null fields: apps/web/src/flows/transparencyContracts.test.ts (its page is not routed).
    results.push({ name: 'plain_errors:detail', ok: true, note: 'RPC down → "Network not answering" + Unknown balance; wallet chain 1 → asked to switch to 4663 on connect; refused → wrong-network note (chain 1 vs 4663); 5 ETH on a 0-balance account → "More than your available balance." and Swap off' });
  },

  // Owner 2026-12-19: the Transparency page stays hidden until Omega has users and earned fees (TRANSPARENCY_PAGE_OPEN in
  // apps/web/src/app/pageFlags.ts). The route answers "Page not found"; no nav item, no command, nothing fetched for it.
  async transparency_empty_and_demo(browser) {
    const { c, page, errors } = await ctx(browser, {});
    const apiCalls = [];
    await c.route('http://127.0.0.1:3500/**', (r) => (apiCalls.push(new URL(r.request().url()).pathname), r.abort()));
    await page.goto(`${BASE}/transparency`);
    await page.getByText('Page not found').first().waitFor({ timeout: 20_000 });
    expect((await page.getByTestId('fee-notice').count()) === 0, 'no transparency sections');
    expect((await page.getByRole('switch', { name: 'Demo dataset' }).count()) === 0, 'no demo switch');
    expect((await page.locator('a[href="/transparency"]').count()) === 0, 'no link to the hidden page');
    await page.keyboard.press('Control+k');
    const cmd = page.getByRole('combobox', { name: 'Search commands' });
    await cmd.waitFor();
    await page.keyboard.type('transparency');
    await page.waitForTimeout(400);
    expect((await page.getByRole('option', { name: /Transparency|Demo dataset/ }).count()) === 0, 'no command opens it');
    await page.keyboard.press('Escape');
    expect(!apiCalls.some((x) => /revenue|team-ledger|burns|contracts/.test(x)), `nothing fetched for it: ${apiCalls.join(', ')}`);
    expect(errors.length === 0, `page errors: ${errors}`);
    if (!noShots) await tallShot(page, `${SHOTS}/state-transparency-hidden-1440.png`);
    await c.close();
    results.push({ name: 'transparency_empty_and_demo:detail', ok: true, note: 'page hidden (owner 2026-12-19): /transparency → Page not found, no nav link, no command, no API reads for it' });
  },

  async fees_public_and_admin(browser) {
    const { c, page, errors } = await ctx(browser, {});
    await c.route('http://127.0.0.1:3500/**', (r) => r.abort());
    // The public fee table lives on /fees (its old home, the Transparency page, is hidden).
    await page.goto(`${BASE}/fees`);
    await page.getByTestId('fee-notice').waitFor({ timeout: 20_000 });
    const notice = await page.getByTestId('fee-notice').innerText();
    expect(/Fee changes are announced 48 hours ahead/.test(notice), `fee notice: ${notice}`);
    expect((await page.getByTestId('fee-SWAP_STANDARD').innerText()).includes('0.30%'), 'swap fee 0.30%');
    expect((await page.getByTestId('fee-POOL_DEPOSIT').innerText()).includes('0.25%'), 'deposit fee 0.25%');
    expect((await page.getByTestId('fee-SWAP_SHIELDED').innerText()).includes('0.50%'), 'private swap 0.50%');
    // The change form sits in the folded "For multisig signers" section of /fees.
    await page.getByTestId('fees-signers').locator(':scope > summary').click();
    await page.getByTestId('fee-product').waitFor();
    await page.getByTestId('fee-config-input').fill('0x00000000000000000000000000000000000fee01');
    await page.getByTestId('fee-product').selectOption('POOL_DEPOSIT');
    await page.getByTestId('fee-new').fill('0.30');
    await page.getByTestId('fee-prepare').click();
    const s1 = await page.getByTestId('fee-call-summary').first().innerText();
    expect(/0\.25% → 0\.30%.*Announced now/.test(s1), `increase is announced: ${s1}`);
    await page.getByTestId('fee-product').selectOption('SWAP_STANDARD');
    await page.getByTestId('fee-new').fill('0.20');
    await page.getByTestId('fee-prepare').click();
    const s2 = await page.getByTestId('fee-call-summary').nth(1).innerText();
    expect(/0\.30% → 0\.20%.*as soon as/.test(s2), `decrease is immediate: ${s2}`);
    await page.getByTestId('fee-new').fill('1.5');
    await page.getByTestId('fee-prepare').click();
    expect(/never be above 1\.00%/.test(await page.getByTestId('fee-error').innerText()), 'cap enforced in the form');
    const text = await page.locator('main, body').first().innerText();
    expect(/signed by the Omega multisig, not here/i.test(text), 'admin page says changes are signed by the multisig, not here');
    expect(errors.length === 0, `page errors: ${errors}`);
    if (!noShots) await tallShot(page, `${SHOTS}/state-fees-admin-1440.png`);
    await c.close();
  },

  async keyboard_only(browser) {
    const { c, page } = await ctx(browser, {});
    await page.goto(`${BASE}/`);
    await page.keyboard.press('Tab');
    expect((await page.evaluate(() => document.activeElement?.textContent)) === 'Skip to content', 'first Tab = skip link');
    let found = false;
    for (let i = 0; i < 60 && !found; i++) {
      await page.keyboard.press('Tab');
      found = await page.evaluate(() => document.activeElement?.getAttribute('href') === '/swap');
    }
    expect(found, 'Swap link reachable by Tab');
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { level: 1, name: 'Swap' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'page-title');
    await page.keyboard.press('Control+k');
    await page.getByRole('combobox', { name: 'Search commands' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.getAttribute('role') === 'combobox');
    await page.keyboard.type('Go to Security');
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { level: 1, name: 'Security' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'page-title');
    await c.close();
  },

  async reduced_motion(browser) {
    const { c, page } = await ctx(browser, { reducedMotion: true });
    await page.goto(`${BASE}/`);
    await page.getByRole('heading', { level: 1, name: 'Overview' }).waitFor();
    const m = await page.evaluate(() => ({ root: document.documentElement.dataset.motion, wrapper: document.querySelector('.om-motion-root')?.getAttribute('data-motion') }));
    expect(m.root === 'off' && m.wrapper === 'off', `motion flags ${JSON.stringify(m)}`);
    const running = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running' && (a.effect?.getComputedTiming().duration ?? 0) > 0).length);
    expect(running === 0, `${running} running animations under reduced motion`);
    await c.close();
  },

  async handoff_sign_once(browser) {
    const job = { jobId: 'job_e2eh4nd0ff', token: '0123456789abcdef0123456789abcdef', ext: 'bljndhadbeejlcaohjggpojmhlkjcikf', from: USER, summary: 'Approve 25 dUSD (demo token) for a demo spender', reviewedDigest: '0x' + '5a'.repeat(32), tx: { to: '0x00000000000000000000000000000000000de0d1', data: '0x095ea7b3' + '000000000000000000000000' + '00000000000000000000000000000000000de0d2' + (25_000_000).toString(16).padStart(64, '0'), value: '0', chainId: 4663 } };
    const { c, page, rpcMethods, errors } = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'hash' }, ext: job });
    const url = `${BASE}/handoff#job=${job.jobId}&t=${job.token}&ext=${job.ext}`;
    await page.goto(url);
    await page.getByText('What you are signing').waitFor();
    expect(!page.url().includes('#'), 'fragment stripped from the address bar');
    await page.getByText(/Connect the wallet 0x[0-9a-fA-F]{40} with “Connect wallet” at the top of this page/).first().waitFor();
    await connect(page);
    await page.getByTestId('tx-flow').waitFor();
    const authorize = page.getByRole('button', { name: 'Authorize' });
    expect(await authorize.isDisabled(), 'disabled before live acknowledgement');
    await page.getByTestId('live-ack').check();
    await authorize.click();
    await page.getByTestId('handoff-report').waitFor({ timeout: 15_000 });
    const msgs = await page.evaluate(() => window.__extMessages);
    const rep = msgs.find((m) => m.type === 'handoff.report');
    expect(rep && rep.payload.txHash === '0x' + 'e2'.repeat(32) && rep.payload.chainId === 4663, 'reported hash to the extension');
    expect((await page.evaluate(() => window.__sentTx)).length === 1, 'exactly one wallet request');
    // Same link again (fresh document) → single use: nothing to sign.
    await page.goto(`${BASE}/activity`);
    await page.goto(url);
    await page.getByText(/Already submitted, nothing to sign|already signed/).first().waitFor();
    expect((await page.getByRole('button', { name: 'Authorize' }).count()) === 0, 'no Authorize on second open');
    expect((await page.evaluate(() => window.__sentTx)).length === 0, 'no second wallet request');
    expect(!rpcMethods.includes('eth_sendRawTransaction'), 'nothing broadcast');
    expect(errors.length === 0, `page errors: ${errors}`);
    await c.close();
    // Wrong account: refused.
    const w = await ctx(browser, { wallet: { account: '0x000000000000000000000000000000000000e2e2', chainId: '0x1237', mode: 'hash' }, ext: { ...job, jobId: 'job_e2eh4nd0f2' } });
    await w.page.goto(`${BASE}/handoff#job=job_e2eh4nd0f2&t=${job.token}&ext=${job.ext}`);
    await connect(w.page);
    await w.page.getByText('Wrong account').waitFor();
    expect((await w.page.getByRole('button', { name: 'Authorize' }).count()) === 0, 'no Authorize for another sender');
    if (!noShots) await tallShot(w.page, `${SHOTS}/state-handoff-wrong-account-1440.png`);
    await w.c.close();
    // Unknown extension id in the link: refused before anything is sent to it.
    const foreign = 'ponmlkjihgfedcbaponmlkjihgfedcba';
    const u = await ctx(browser, { wallet: { account: USER, chainId: '0x1237', mode: 'hash' }, ext: { ...job, ext: foreign } });
    await u.page.goto(`${BASE}/handoff#job=${job.jobId}&t=${job.token}&ext=${foreign}`);
    await u.page.getByTestId('handoff-untrusted').getByText('not an OMEGA extension known to this build').waitFor();
    expect((await u.page.evaluate(() => window.__extMessages.length)) === 0, 'no message sent to an unknown extension');
    expect((await u.page.getByRole('button', { name: 'Authorize' }).count()) === 0, 'no Authorize for an unknown extension');
    if (!noShots) await tallShot(u.page, `${SHOTS}/state-handoff-unknown-extension-1440.png`);
    await u.c.close();
  },

  // Red team: hostile URLs must not blank the app or reach the extension.
  async redteam_hostile_urls(browser) {
    const { c, page, errors } = await ctx(browser, { ext: { jobId: 'job_e2eh4nd0ff', token: '0'.repeat(32), ext: 'bljndhadbeejlcaohjggpojmhlkjcikf', tx: { to: ROUTER, data: '0x', value: '0', chainId: 4663 }, from: USER, summary: 'x', reviewedDigest: '', expiresAt: 0 } });
    const dialogs = [];
    page.on('dialog', (d) => (dialogs.push(d.message()), d.dismiss()));
    // malformed percent-escape in a wildcard route used to throw URIError during render (white screen). vite preview
    // 404s such a URL itself, so reach it the way an in-app link or a SPA-fallback host would: History API + popstate.
    await page.goto(`${BASE}/help`);
    await page.locator('h1').first().waitFor({ timeout: 10_000 });
    await page.evaluate(() => (history.pushState(null, '', '/help/%E0%A4%A'), dispatchEvent(new PopStateEvent('popstate'))));
    await page.waitForTimeout(500);
    expect((await page.locator('h1').count()) > 0, 'app still renders after a malformed route');
    expect(errors.length === 0, `no page error on a malformed route: ${errors}`);
    // script-ish handoff fragments are refused before any extension message
    for (const frag of ['#job=<img src=x onerror=alert(1)>&t=' + '0'.repeat(32) + '&ext=bljndhadbeejlcaohjggpojmhlkjcikf', '#job=job_e2eh4nd0ff&t=javascript:alert(1)&ext=bljndhadbeejlcaohjggpojmhlkjcikf']) {
      await page.goto(`${BASE}/activity`);
      await page.goto(`${BASE}/handoff${frag}`);
      await page.getByText('Nothing to sign').first().waitFor();
      expect((await page.evaluate(() => window.__extMessages.length)) === 0, 'nothing sent to the extension for a malformed link');
    }
    await page.waitForTimeout(300);
    expect(dialogs.length === 0, 'no script ran from the URL');
    expect(errors.length === 0, `page errors: ${errors}`);
    await c.close();
  },

  // Shielded actions on the local devnet, end to end: notes file → deposit (wallet) → receive code → private send in
  // note mode (local prover + relayer) → incoming note → exit ragequit (wallet) → shielded swap up to the relayer request.
  async privacy_shielded_devnet(browser) {
    // /privacy moved into Help on 2026-12-17 (owner decision): the tool page is hidden, its code is kept. Re-enable with the page.
    results.push({ name: 'privacy_shielded_devnet', ok: true, note: 'skipped: privacy tools hidden (owner decision 2026-12-17)' });
    return;
    const { c, page, errors } = await ctx(browser, { wallet: { account: ANVIL0, chainId: '0x7a69', mode: 'anvil' } });
    const relayerCalls = [];
    page.on('request', (r) => r.url().startsWith('http://127.0.0.1:3502/') && relayerCalls.push(`${r.method()} ${new URL(r.url()).pathname}`));
    await page.goto(`${BASE}/settings`);
    await page.getByText('Local devnet', { exact: true }).first().click();
    await page.getByTestId('env-confirm').fill('LOCAL');
    await page.getByRole('button', { name: 'Switch', exact: true }).click();
    await page.goto(`${BASE}/privacy`);
    await connect(page);
    await page.getByTestId('notes-pass').fill('notes passphrase 123');
    await page.getByTestId('notes-pass2').fill('notes passphrase 123');
    await page.getByRole('button', { name: 'Create encrypted notes file' }).click();
    await page.getByTestId('notes-open').waitFor({ timeout: 60_000 });
    // deposit 0.1 ETH into pool A (wallet-signed, public)
    await page.getByLabel('Deposit (ETH)').fill('0.1');
    await page.getByTestId('deposit-review').click();
    await page.getByTestId('deposit-deposit').waitFor();
    await page.getByRole('button', { name: 'Authorize' }).click();
    await page.getByTestId('deposit-msg').getByText(/Deposited: your private money is in/).waitFor({ timeout: 30_000 });
    await page.getByTestId('note-unspent').first().waitFor();
    // receive code into pool B (exit owner = this account)
    const tabs = page.getByRole('tablist', { name: 'Private actions' });
    await tabs.getByRole('tab', { name: 'Receive' }).click();
    await page.getByTestId('receive-pool').selectOption({ index: 1 });
    await page.getByTestId('receive-new').click();
    const code = (await page.getByTestId('receive-code-text').innerText()).trim();
    expect(/^omega-rc2:31337:0x[0-9a-fA-F]{40}:\d+:0x[0-9a-f]{64}$/.test(code) || code.startsWith('omega-rc2:31337:'), `receive code ${code}`);
    // private send in note mode
    await tabs.getByRole('tab', { name: 'Send', exact: true }).click();
    await page.getByTestId('note-pick').selectOption({ index: 1 });
    await page.getByTestId('send-to').fill(code);
    await page.getByTestId('send-dest').getByText('ETH pool B').waitFor();
    await page.getByTestId('tab-send').getByLabel('Amount (ETH)').fill('0.06');
    await page.getByTestId('send-build').click();
    await page.getByTestId('action-review').waitFor({ timeout: 30_000 });
    await page.getByText('Becomes public', { exact: true }).waitFor();
    await page.getByTestId('action-limits').getByText(/Amounts are public/).waitFor();
    expect(await page.getByTestId('action-prove').isDisabled(), 'prove disabled before acknowledging the limits');
    await page.getByTestId('action-ack').check();
    await page.getByTestId('action-prove').click();
    await proved(page);
    const reqText = await page.getByTestId('relayer-request').locator('pre').innerText();
    expect(reqText.includes('"publicSignals"') && !/nullifier"|secret"/.test(reqText), 'relayer request is public data only');
    if (!noShots) await tallShot(page, `${SHOTS}/state-privacy-send-request-1440.png`);
    await page.getByTestId('action-submit').click();
    await page.getByTestId('action-done').or(page.getByTestId('action-error')).first().waitFor({ timeout: 60_000 });
    if (await page.getByTestId('action-error').count()) throw new Error(`relay error: ${await page.getByTestId('action-error').innerText()}`);
    // the recipient side (same device here): find the new note
    await page.getByTestId('notes-refresh').click();
    await page.getByTestId('notes-incoming').getByText(/note.? updated/).waitFor({ timeout: 30_000 });
    const table = await page.getByTestId('notes-table').innerText();
    expect(/received/.test(table) && /0\.0599 ETH/.test(table), `received note listed: ${table.replace(/\s+/g, ' ')}`);
    if (!noShots) await tallShot(page, `${SHOTS}/state-privacy-notes-devnet-1440.png`);
    // exit ragequit of the received note (exit owner = this account)
    await tabs.getByRole('tab', { name: 'Emergency exit', exact: true }).click();
    const before = BigInt((await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [ANVIL0, 'latest'] }) }).then((x) => x.json())).result);
    await page.locator('.om-row', { hasText: 'received' }).getByRole('button', { name: 'Exit to my address' }).click();
    await page.getByTestId('tx-flow').waitFor();
    await page.getByRole('button', { name: 'Authorize' }).click();
    await page.getByTestId('exit-msg').getByText(/Exited in/).waitFor({ timeout: 30_000 });
    const after = BigInt((await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [ANVIL0, 'latest'] }) }).then((x) => x.json())).result);
    expect(after - before > 59_000_000_000_000_000n, `exit paid the exit owner (${after - before} wei after gas)`);
    // shielded swap: built and proved up to the relayer request (no DEX on the devnet → not sent)
    await tabs.getByRole('tab', { name: 'Swap', exact: true }).click();
    await page.getByTestId('note-pick').selectOption({ index: 1 });
    await page.getByTestId('swap-out').selectOption({ label: 'dUSD pool (test token) (dUSD)' });
    await page.getByLabel('Amount from the note (ETH)').fill('0.01');
    await page.getByTestId('swap-min').fill('10');
    await page.getByTestId('swap-build').click();
    await page.getByTestId('action-review').waitFor({ timeout: 30_000 });
    await page.getByText('Minimum received').first().waitFor();
    await page.getByTestId('action-ack').check();
    await page.getByTestId('action-prove').click();
    await proved(page);
    await page.getByText(/Built and proved up to the relayer request/).waitFor();
    expect((await page.getByTestId('action-submit').count()) === 0, 'swap request not sent on the devnet');
    if (!noShots) await tallShot(page, `${SHOTS}/state-privacy-swap-request-1440.png`);
    // encrypted backup: ciphertext only
    const dl = page.waitForEvent('download');
    await page.getByTestId('notes-backup').click();
    const f = `${TMP}/notes-backup.omgs`;
    await (await dl).saveAs(f);
    const backup = readFileSync(f, 'utf8');
    expect(/^[A-Za-z0-9_-]+$/.test(backup) && !backup.includes('nullifier'), 'backup is the sealed file');
    expect(relayerCalls.filter((x) => x === 'POST /v1/jobs').length === 1, `exactly one relayer job (${relayerCalls.join(', ')})`);
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'privacy_shielded_devnet:detail', ok: true, note: `deposit 0.1 ETH → receive code (pool B) → private send 0.06 (note mode, local Groth16 proof, relayer) → received note 0.0599 → exit ragequit +${Number(after - before) / 1e18} ETH to the exit owner; swap proved up to the relayer request (not sent: no DEX on devnet); relayer calls: ${relayerCalls.join(', ')}` });
    await c.close();
  },

  // Stealth key setup on Robinhood Chain (read-only): own-screen EIP-712 request (synthetic key signs in Node),
  // meta-address shown, bounded finalized scan, registration review ends in a wallet rejection (nothing sent).
  async privacy_stealth(browser) {
    // /privacy moved into Help on 2026-12-17 (owner decision): the tool page is hidden, its code is kept. Re-enable with the page.
    results.push({ name: 'privacy_stealth', ok: true, note: 'skipped: privacy tools hidden (owner decision 2026-12-17)' });
    return;
    const key = `0x${'5e'.repeat(32)}`; // synthetic test key, no funds, never used on any network
    const acct = privateKeyToAccount(key);
    const { c, page, errors, rpcMethods } = await ctx(browser, { wallet: { account: acct.address.toLowerCase(), chainId: '0x1237', mode: 'reject', signTypedData: true } });
    let signed = null;
    await page.exposeFunction('__e2eSignTypedData', async (json) => {
      const td = JSON.parse(json);
      const { EIP712Domain, ...types } = td.types;
      signed = await acct.signTypedData({ domain: td.domain, types, primaryType: td.primaryType, message: td.message });
      return signed;
    });
    await page.goto(`${BASE}/privacy`);
    await page.getByTestId('tab-swap').getByText(/coming soon to Robinhood Chain/).waitFor();
    await connect(page);
    await page.getByTestId('notes-pass').fill('notes passphrase 123');
    await page.getByTestId('notes-pass2').fill('notes passphrase 123');
    await page.getByRole('button', { name: 'Create encrypted notes file' }).click();
    await page.getByTestId('notes-open').waitFor({ timeout: 60_000 });
    await page.getByTestId('stealth-setup').click();
    await page.getByTestId('stealth-request').getByText('Creates your stealth keys').waitFor();
    await page.getByTestId('stealth-sign').click();
    await page.getByTestId('stealth-meta').waitFor({ timeout: 30_000 });
    const meta = (await page.getByTestId('stealth-meta-text').innerText()).trim();
    const keys = await stealthKeysFromWalletSignature(acct.address, signed);
    expect(meta === `st:eth:${keys.stealthMetaAddress}`, `meta-address derived from the signature (${meta.slice(0, 24)}…)`);
    // bounded scan against the public chain up to the finalized block (read-only)
    await page.getByTestId('stealth-scan').click();
    await page.getByTestId('stealth-results').or(page.getByTestId('stealth-scan-error')).first().waitFor({ timeout: 180_000 });
    const scanned = await page.getByTestId('stealth-results').count();
    // registration: review + live acknowledgement; the mock wallet rejects → nothing is sent
    await page.getByTestId('stealth-register').click();
    await page.getByTestId('stealth-register-review').waitFor();
    await page.getByTestId('live-ack').check();
    await page.getByRole('button', { name: 'Authorize' }).click();
    await page.getByTestId('tx-rejected').waitFor({ timeout: 15_000 });
    expect(!rpcMethods.includes('eth_sendRawTransaction') && !rpcMethods.includes('eth_sendTransaction'), 'nothing broadcast');
    if (!noShots) await tallShot(page, `${SHOTS}/state-privacy-stealth-1440.png`);
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'privacy_stealth:detail', ok: true, note: `synthetic key ${acct.address}; meta-address matches Node derivation; scan ${scanned ? 'completed' : 'reported an RPC error (shown, not hidden)'}; register → wallet rejected, nothing sent` });
    await c.close();
  },

  // An old extension "Send privately" link (/privacy#send=<destination>). The privacy tools are hidden (owner
  // 2026-12-17; the extension now pays receive codes from its own private balance): the link opens the Privacy guide
  // in Help, and the destination does not stay in the address bar. (Pre-fill with the tools on: the privacy fork run.)
  async privacy_send_prefill(browser) {
    const { c, page, errors } = await ctx(browser, {});
    const dest = 'st:eth:0x' + '02' + 'ab'.repeat(32) + '03' + 'cd'.repeat(32);
    await page.goto(`${BASE}/privacy#send=${encodeURIComponent(dest)}`);
    await page.waitForURL(`${BASE}/help/privacy`, { timeout: 20_000 });
    await page.getByText('Private payments in OMEGA').first().waitFor();
    expect(!page.url().includes('send=') && !page.url().includes('st:eth'), `destination dropped from the address bar: ${page.url()}`);
    expect((await page.getByRole('tab', { name: 'Send', exact: true }).count()) === 0, 'no private send tab');
    expect((await page.getByText(dest.slice(0, 24)).count()) === 0, 'destination not shown anywhere');
    expect(errors.length === 0, `page errors: ${errors}`);
    await c.close();
  },

  async devnet_vault(browser) {
    const { c, page, errors } = await ctx(browser, { wallet: { account: ANVIL0, chainId: '0x7a69', mode: 'anvil' } });
    await page.goto(`${BASE}/settings`);
    await page.getByText('Local devnet', { exact: true }).first().click();
    await page.getByTestId('env-confirm').fill('LOCAL');
    await page.getByRole('button', { name: 'Switch', exact: true }).click();
    await page.goto(`${BASE}/vaults`);
    await page.getByText(/Factory 0x/).waitFor();
    await connect(page);
    // The devnet factory is built from source, so it takes "None" (no waiting time).
    await page.getByTestId('vault-create-open').click();
    await page.getByTestId('delay-0').click();
    await page.getByText('No waiting time: anyone with your 24 words').waitFor();
    await page.getByRole('button', { name: 'Cancel' }).click();
    const words = await createWordsVault(page, { pass: 'device passphrase 1', days: 0 });
    // One click: the wallet gets createVault straight away, no review screen.
    await page.getByTestId('vault-activate').click();
    for (let i = 0; i < 120 && !(await page.evaluate(() => window.__sentTx?.length)); i++) await page.waitForTimeout(250);
    const sent = await page.evaluate(() => window.__sentTx);
    await page.getByText('Deployed', { exact: false }).first().waitFor({ timeout: 45_000 });
    await vaultTab(page, 'Details', 180000);
    await page.getByText('matches backup').waitFor({ timeout: 30_000 });
    // deposit: the Deposit tab shows the vault address; any wallet sends to it (here anvil account 0, plain ETH send).
    await vaultTab(page, 'Deposit');
    const vaultAddr = ((await page.getByTestId('vault-deposit-address').innerText()).match(/0x[0-9a-fA-F]{40}/) ?? [''])[0].toLowerCase();
    expect(/^0x[0-9a-f]{40}$/.test(vaultAddr), `vault address shown on the Deposit tab (${vaultAddr})`);
    expect(!(await page.getByRole('button', { name: /Review deposit/ }).count()), 'no deposit form to fill in');
    await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendTransaction', params: [{ from: ANVIL0, to: vaultAddr, value: '0x6f05b59d3b20000' }] }) }).then((x) => x.json());
    let bal = 0n;
    for (let i = 0; i < 40 && bal === 0n; i++) {
      const r = await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [vaultAddr, 'latest'] }) }).then((x) => x.json());
      bal = BigInt(r.result);
      if (bal === 0n) await new Promise((r) => setTimeout(r, 250));
    }
    expect(bal === 500_000_000_000_000_000n, `vault balance on anvil ${bal}`);
    const code = await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [vaultAddr, 'latest'] }) }).then((x) => x.json());
    expect(code.result.length > 2, 'vault has code');
    const dl = await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: vaultAddr, data: '0x3758ca7a' }, 'latest'] }) }).then((x) => x.json());
    expect(BigInt(dl.result) === 0n, `recovery delay on chain is None (${dl.result})`);
    // The vault balance on the card follows the deposit (read again once it is confirmed).
    await page.getByTestId('vault-record').first().getByText('0.5000', { exact: true }).waitFor({ timeout: 30_000 });
    if (!noShots) {
      await tallShot(page, `${SHOTS}/state-vault-devnet-deployed-1440.png`);
      await vaultTab(page, 'Devices');
      await tallShot(page, `${SHOTS}/state-vault-devnet-devices-1440.png`);
      await vaultTab(page, 'Withdraw');
      await tallShot(page, `${SHOTS}/state-vault-devnet-withdraw-1440.png`);
      await vaultTab(page, 'Deposit');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${SHOTS}/state-vault-devnet-deployed-390.png`, fullPage: true });
    }
    // Another browser: Import vault finds it on the chain from the 24 words alone.
    {
      const o = await ctx(browser, { wallet: { account: ANVIL0, chainId: '0x7a69', mode: 'anvil' } });
      await o.page.goto(`${BASE}/settings`);
      await o.page.getByText('Local devnet', { exact: true }).first().click();
      await o.page.getByTestId('env-confirm').fill('LOCAL');
      await o.page.getByRole('button', { name: 'Switch', exact: true }).click();
      await o.page.goto(`${BASE}/vaults`);
      await connect(o.page);
      await o.page.getByTestId('vault-import-open').click();
      // Watch the whole flow: the review screen's "I understand…" box must never show (owner 2026-12-18).
      await o.page.evaluate(() => {
        window.__ackSeen = 0;
        new MutationObserver(() => {
          if (document.querySelector('[data-testid="live-ack"], [data-testid="tx-flow"]')) window.__ackSeen++;
        }).observe(document.body, { childList: true, subtree: true });
      });
      // As the owner did: the vault was imported earlier (no passphrase then), so the card offers "Add this browser".
      await o.page.getByTestId('vault-import-words').fill(words.join(' '));
      await o.page.getByTestId('vault-import-submit').click();
      await o.page.getByText('Type a new passphrase for this browser').waitFor({ timeout: 60_000 });
      await o.page.getByRole('button', { name: 'Cancel', exact: true }).first().click();
      await o.page.getByTestId('vault-add-browser-start').click({ timeout: 60_000 });
      await o.page.getByTestId('recover-words').fill(words.join(' '));
      await o.page.getByTestId('recover-pass').fill('other browser passphrase');
      await o.page.getByTestId('recover-pass2').fill('other browser passphrase');
      await o.page.getByTestId('recover-start').click();
      await o.page.getByTestId('vault-record').first().waitFor({ timeout: 60_000 });
      const shown = await depositAddress(o.page);
      expect(shown === vaultAddr.toLowerCase(), `imported vault ${vaultAddr} shows in the other browser (${shown})`);
      // Owner 2026-12-18: importing the 24 words must be enough to use the vault here ("Unlock" did nothing before).
      expect(!(await o.page.getByRole('button', { name: 'Unlock' }).count()), 'no dead Unlock button');
      // Import alone gives this browser its key: start and finish go straight to the wallet (no review screen,
      // owner 2026-12-18), the words are typed once.
      expect(!(await o.page.getByTestId('tx-flow').count()), 'no review screen');
      // Finished: the same card now has this browser's key, so Withdraw is offered.
      await o.page.getByTestId('vault-record').first().getByRole('tab', { name: 'Withdraw', exact: true }).waitFor({ timeout: 60_000 }).catch(async (e) => {
        await o.page.screenshot({ path: `${SHOTS}/fail-added-browser.png`, fullPage: true });
        throw new Error(`${e.message.split('\n')[0]} · ${(await o.page.locator('main').innerText()).replace(/\s+/g, ' ').slice(0, 1500)}`);
      });
      expect((await o.page.getByTestId('vault-record').count()) === 1, 'still one vault card (the imported one got the key)');
      expect((await o.page.evaluate(() => window.__ackSeen)) === 0, 'no review screen or "I understand" box at any point');
      expect((await o.page.evaluate(() => window.__sentTx.length)) === 2, `two wallet sends (start + finish), got ${await o.page.evaluate(() => window.__sentTx.length)}`);
      if (!noShots) await tallShot(o.page, `${SHOTS}/state-vault-devnet-added-browser-1440.png`);
      // The same browser under another wallet (e.g. the Omega Wallet after MetaMask): one click opens the vault.
      await o.page.evaluate(() => {
        const k = 'omega.web.v1.vaults';
        const all = JSON.parse(localStorage.getItem(k));
        localStorage.setItem(k, JSON.stringify(all.map((x) => ({ ...x, owners: ['0x00000000000000000000000000000000000000aa'] }))));
      });
      await o.page.reload();
      await o.page.getByTestId('vault-elsewhere-use').first().click({ timeout: 30_000 });
      await o.page.getByTestId('vault-record').first().waitFor({ timeout: 30_000 });
      // Withdraw: one button, no review screen (owner 2026-12-18); the amount typed is what leaves the vault.
      const TO = '0x000000000000000000000000000000000000d0d0';
      await vaultTab(o.page, 'Withdraw');
      await o.page.getByLabel(/Withdraw \(ETH\)/).fill('0.1');
      await o.page.getByTestId('withdraw-to').fill(TO);
      await o.page.getByTestId('withdraw-device-pass').fill('other browser passphrase');
      const w0 = await o.page.evaluate(() => window.__sentTx.length);
      await o.page.getByRole('button', { name: 'Withdraw', exact: true }).click();
      await o.page.getByTestId('vault-withdraw-sent').waitFor({ timeout: 120_000 });
      const toBal = BigInt((await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [TO, 'latest'] }) }).then((x) => x.json())).result);
      const vBal = BigInt((await fetch('http://127.0.0.1:8545', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getBalance', params: [vaultAddr, 'latest'] }) }).then((x) => x.json())).result);
      expect(vBal === 4n * 10n ** 17n, `vault lost exactly 0.1 ETH, fee included (now ${vBal})`);
      // The balances on the page follow at once (owner 2026-12-18: the fee stayed on screen for ~10 s).
      await o.page.getByTestId('vault-record').first().locator('.om-bal__num', { hasText: '0.4000' }).waitFor({ timeout: 5_000 });
      expect(toBal > 0n && toBal <= 10n ** 17n, `recipient got 0.1 ETH minus any fee (${toBal})`);
      expect((await o.page.evaluate(() => window.__ackSeen ?? 0)) === 0 && !(await o.page.getByTestId('tx-flow').count()) && (await o.page.evaluate(() => window.__sentTx.length)) > w0, 'withdrawn with no review screen');
      await o.c.close();
    }
    expect(errors.length === 0, `page errors: ${errors}`);
    results.push({ name: 'devnet_vault:detail', ok: true, note: `createVault calldata ${(sent[0].data.length - 2) / 2} bytes to factory ${sent[0].to}; vault ${vaultAddr} deployed on anvil 31337 (real MLDSA65Verifier); on-chain recovery hash matches the 24-word backup; deposit 0.5 ETH confirmed by eth_getBalance; Import vault in another browser found it from the 24 words; recovery delay None (0)` });
    await c.close();
  },
};
Object.assign(tests, multichainTests({ ctx, connect, expect, BASE, USER, SHOTS, noShots }), baseForkTests({ ctx, expect, BASE, SHOTS, noShots }));
// Swaps on Base on a LOCAL fork of Base with the Base contracts deployed (e2e/base-swap-fork.mjs): its own fork, build and preview.
Object.assign(tests, baseSwapForkTests({ ctx, expect, SHOTS, noShots, procs, tmp: TMP, port: Number(process.env.OMEGA_WEB_E2E_BASESWAP_PORT ?? PORT + 3) }));
// Vaults on Base on a LOCAL fork of Base against the real deployed staged factory (e2e/base-vault-fork.mjs): own fork, build and preview.
Object.assign(tests, baseVaultForkTests({ ctx, expect, SHOTS, noShots, procs, tmp: TMP, port: Number(process.env.OMEGA_WEB_E2E_BASEVAULT_PORT ?? PORT + 4), results }));
// Agent wallets (/agents) on LOCAL forks against the real deployed agent wallet factories (e2e/agents-fork.mjs): own forks, build and preview.
Object.assign(tests, agentsForkTests({ ctx, expect, SHOTS, noShots, procs, tmp: TMP, port: Number(process.env.OMEGA_WEB_E2E_AGENTS_PORT ?? PORT + 5), results }));
// Extension handoff on Base on a LOCAL fork of Base (e2e/handoff-base-fork.mjs): own fork, the suite's build.
Object.assign(tests, handoffBaseForkTests({ ctx, connect, expect, BASE, SHOTS, noShots, procs }));
// Deployed-contract tests (e2e/exec-tests.mjs) run against the fork build; they get the helpers they need.
for (const [name, fn] of Object.entries(execTests)) tests[name] = (browser) => fn(browser, { ctx, connect, fork: execFork, base: EXEC_BASE, results, noShots, shots: SHOTS, tallShot, tmp: TMP });

// Privacy add-on on a fork of 4663 (e2e/privacy-fork.mjs): its own fork, build and preview; tests share one session.
for (const [name, fn] of Object.entries(privacyForkTests)) tests[name] = (browser) => fn(browser, { ctx, connect, privacyFork, base: PF_BASE, results, noShots, shots: SHOTS, tallShot, tmp: TMP });

const ROUTES = ['/', '/ceremony', '/vaults', '/privacy', '/swap', '/bridge', '/liquidity', '/security', '/activity', '/rewards', '/transparency', '/fees', '/admin/deploy', '/settings', '/help', '/help/getting-started', '/help/privacy', '/states', '/review/job_doesnotexist', '/handoff', '/nope'];

async function screenshots(browser) {
  for (const vp of [{ width: 1440, height: 900, tag: '1440' }, { width: 390, height: 844, tag: '390' }]) {
    const { c, page, errors } = await ctx(browser, { viewport: { width: vp.width, height: vp.height }, wallet: { account: USER, chainId: '0x1237', mode: 'reject' } });
    await page.goto(`${BASE}/`);
    if (vp.tag === '1440') await connect(page);
    for (const r of ROUTES) {
      await page.goto(`${BASE}${r}`);
      await page.locator('h1').first().waitFor();
      await page.waitForTimeout(r === '/' || r === '/rewards' || r === '/liquidity' ? 2500 : 700);
      const name = r === '/' ? 'overview' : r.slice(1).replace(/[/:]/g, '-');
      await page.screenshot({ path: `${SHOTS}/${name}-${vp.tag}.png`, fullPage: false });
    }
    results.push({ name: `screenshots_${vp.tag}`, ok: errors.length === 0, note: `${ROUTES.length} routes${errors.length ? ' errors: ' + errors.join(' | ') : ''}` });
    await c.close();
  }
}

async function perf(browser) {
  const out = {};
  for (const r of ['/', '/transparency', '/swap']) {
    const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await c.route('http://127.0.0.1:3500/**', (x) => x.abort());
    await c.addInitScript(() => {
      window.__lcp = 0;
      window.__cls = 0;
      new PerformanceObserver((l) => l.getEntries().forEach((e) => (window.__lcp = e.startTime))).observe({ type: 'largest-contentful-paint', buffered: true });
      new PerformanceObserver((l) => l.getEntries().forEach((e) => { if (!e.hadRecentInput) window.__cls += e.value; })).observe({ type: 'layout-shift', buffered: true });
    });
    const page = await c.newPage();
    const files = new Set();
    page.on('response', (res) => {
      const u = new URL(res.url());
      if (u.origin === BASE) files.add(u.pathname === '/' || !u.pathname.includes('.') ? '/index.html' : u.pathname);
    });
    await page.goto(`${BASE}${r}`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);
    const m = await page.evaluate(() => ({ lcp: Math.round(window.__lcp), cls: Number(window.__cls.toFixed(4)), fcp: Math.round(performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0), dcl: Math.round(performance.getEntriesByType('navigation')[0].domContentLoadedEventEnd) }));
    let raw = 0;
    let gz = 0;
    for (const f of files) {
      try {
        const b = readFileSync(`${ROOT}dist${f}`);
        raw += b.length;
        gz += gzipSync(b, { level: 9 }).length;
      } catch {}
    }
    out[r] = { ...m, files: files.size, rawKB: +(raw / 1024).toFixed(1), gzipKB: +(gz / 1024).toFixed(1) };
    await c.close();
  }
  const assets = readdirSync(`${ROOT}dist/assets`);
  const entry = assets.find((f) => /^index-.*\.js$/.test(f));
  const css = assets.filter((f) => f.endsWith('.css'));
  out.entryJs = { file: entry, rawKB: +(statSync(`${ROOT}dist/assets/${entry}`).size / 1024).toFixed(1), gzipKB: +(gzipSync(readFileSync(`${ROOT}dist/assets/${entry}`), { level: 9 }).length / 1024).toFixed(1) };
  out.css = css.map((f) => ({ file: f, gzipKB: +(gzipSync(readFileSync(`${ROOT}dist/assets/${f}`)).length / 1024).toFixed(1) }));
  writeFileSync(`${SHOTS}/perf.json`, JSON.stringify(out, null, 2));
  results.push({ name: 'perf', ok: true, note: JSON.stringify(out) });
}

// ---- main ----
console.log('build…');
// Production build first: its CSP must not allow local endpoints (G-W2). Then the devnet-mode build that the suite runs on.
execSync(`npx vite build --outDir ${TMP}/prod-dist-${PORT} --emptyOutDir`, { cwd: ROOT, stdio: 'ignore' });
{
  const html = readFileSync(`${TMP}/prod-dist-${PORT}/index.html`, 'utf8');
  const csp = html.match(/Content-Security-Policy" content="([^"]+)"/)?.[1] ?? '';
  // Base is live in production (docs/multichain): its RPC must be allowed, or every Base read is blocked.
  const ok = csp.length > 0 && !/127\.0\.0\.1|localhost/.test(csp) && !csp.includes('frame-ancestors') && / https:\/\/mainnet\.base\.org[ ;]/.test(csp);
  results.push({ name: 'prod_build_csp', ok, note: `production connect-src: ${csp.split('; ').find((d) => d.startsWith('connect-src'))}` });
  console.log(ok ? 'PASS' : 'FAIL', 'prod_build_csp');
}
// The handoff tests open links that name this unpacked-extension id: the build must know it (a local .env.devnet may
// name another checkout's id; the variable from the environment wins).
const E2E_EXTENSION_ID = 'bljndhadbeejlcaohjggpojmhlkjcikf';
execSync(`npx vite build --mode devnet${OUTDIR ? ` --outDir ${OUTDIR} --emptyOutDir` : ''}`, { cwd: ROOT, stdio: 'ignore', env: { ...process.env, VITE_CEREMONY_ORIGINS: `http://127.0.0.1:${CEREMONY_PORT}`, VITE_EXTENSION_DEV_ID: E2E_EXTENSION_ID } });
let devnet = null;
const DEVNET_TESTS = ['devnet_vault', 'privacy_shielded_devnet'];
if (!only || only.some((n) => DEVNET_TESTS.includes(n))) {
  try {
    procs.push(await startAnvil());
    devnet = await deploy({ privacy: !only || only.includes('privacy_shielded_devnet'), outDirs: OUTDIR ? [resolve(ROOT, OUTDIR)] : [], webOrigins: [BASE, `http://localhost:${PORT}`] });
    stopDevnetServices = () => devnet.stopServices?.();
    console.log('devnet', devnet.factory, devnet.verifierKind);
  } catch (e) {
    console.log('devnet unavailable:', e.message);
  }
}
// Deployed-contract tests (EXEC_TESTS): a LOCAL anvil fork of 4663 with OMEGA deployed by the deploy scripts, and a
// second build of the app (--mode forkdeployed) that reads that deployment, served on EXEC_PORT.
const EXEC_TESTS = Object.keys(execTests);
const EXEC_PORT = Number(process.env.OMEGA_WEB_E2E_EXEC_PORT ?? PORT + 1);
const EXEC_BASE = `http://127.0.0.1:${EXEC_PORT}`;
let execFork = null;
if (!only || only.some((n) => EXEC_TESTS.includes(n))) {
  try {
    execFork = await startExecFork({ procs, tmp: TMP, log: (m) => console.log('exec fork:', m), touch: [...VAULT_E2E_ACCOUNTS, ...BRIDGE_E2E_ACCOUNTS, ...LIFECYCLE_E2E_ACCOUNTS, ...TWAP_E2E_ACCOUNTS], warm: process.env.OMEGA_EXEC_WARM !== '0' && (!only || only.some((n) => EXEC_TESTS.includes(n) && /swap/.test(n))), preload: !only || only.includes('exec_swap_price_pushed') ? preloadPricePush : null });
    execSync(`npx vite build --mode forkdeployed --outDir ${TMP}/exec-fork-dist-${EXEC_PORT} --emptyOutDir`, { cwd: ROOT, stdio: 'ignore', env: { ...process.env, OMEGA_E2E_DEPLOYMENTS_4663: execFork.deploymentsTs } });
    procs.push(spawn('npx', ['vite', 'preview', '--port', String(EXEC_PORT), '--strictPort', '--host', '127.0.0.1', '--outDir', `${TMP}/exec-fork-dist-${EXEC_PORT}`, '--bypass-lock'], { cwd: ROOT, stdio: 'ignore' }));
    await waitHttp(`${EXEC_BASE}/`);
  } catch (e) {
    console.log('exec fork unavailable:', e.message.split('\n')[0]);
    execFork = null;
  }
}
// Privacy add-on tests (PFORK_TESTS): a LOCAL fork of 4663 with the live core + the privacy add-on, the relayer in live
// mode, and a forkdeployed build with the PLONK proving keys pinned (served from its own /privacy/keys/).
const PFORK_TESTS = Object.keys(privacyForkTests);
const PF_PORT = Number(process.env.OMEGA_WEB_E2E_PRIVACY_PORT ?? PORT + 2);
const PF_BASE = `http://127.0.0.1:${PF_PORT}`;
let privacyFork = null;
if (only && only.some((n) => PFORK_TESTS.includes(n)) || (!only && process.env.OMEGA_E2E_PRIVACY_FORK !== '0')) {
  try {
    privacyFork = await startPrivacyFork({ procs, tmp: TMP, log: (m) => console.log('privacy fork:', m), touch: PRIVACY_FORK_ACCOUNTS });
    const out = `${TMP}/privacy-fork-dist-${PF_PORT}`;
    execSync(`npx vite build --mode forkdeployed --outDir ${out} --emptyOutDir`, { cwd: ROOT, stdio: 'ignore', env: { ...process.env, VITE_PRIVACY_TOOLS: 'on', OMEGA_E2E_DEPLOYMENTS_4663: privacyFork.deploymentsTs, VITE_PRIVACY_KEYS_SHA256: privacyFork.keys.manifestSha256 } });
    cpSync(privacyFork.keys.dir, `${out}/privacy/keys`, { recursive: true });
    procs.push(spawn('npx', ['vite', 'preview', '--port', String(PF_PORT), '--strictPort', '--host', '127.0.0.1', '--outDir', out, '--bypass-lock'], { cwd: ROOT, stdio: 'ignore' }));
    await waitHttp(`${PF_BASE}/`);
  } catch (e) {
    console.log('privacy fork unavailable:', e.message.split('\n')[0]);
    privacyFork = null;
  }
}
const preview = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1', ...(OUTDIR ? ['--outDir', OUTDIR] : []), ...(PORT !== 3200 ? ['--bypass-lock'] : [])], { cwd: ROOT, stdio: 'ignore' });
procs.push(preview);
await waitHttp(`${BASE}/`);
const browser = await chromium.launch();
for (const [name, fn] of Object.entries(tests)) {
  if (only && !only.includes(name)) continue;
  if (DEVNET_TESTS.includes(name) && !devnet) {
    results.push({ name, ok: false, note: 'skipped: devnet not available' });
    continue;
  }
  if (PFORK_TESTS.includes(name) && !privacyFork) {
    results.push({ name, ok: false, note: 'skipped: privacy fork not available' });
    continue;
  }
  if (EXEC_TESTS.includes(name) && !execFork) {
    results.push({ name, ok: false, note: 'skipped: deployed-contract fork not available' });
    continue;
  }
  // The cross-chain endpoint is not deployed on mainnet: on the LIVE fork its test is not applicable (run it with
  // OMEGA_EXEC_DEPLOY=1, which deploys the core and the add-on on the fork).
  if (name === 'exec_xchain_open' && execFork?.live && !execFork.contracts.xchainEndpoint) {
    results.push({ name, ok: true, note: 'not applicable on the LIVE fork: the cross-chain endpoint is not deployed on mainnet (OMEGA_EXEC_DEPLOY=1 runs it)' });
    console.log('N/A', name);
    continue;
  }
  const t = Date.now();
  try {
    await fn(browser);
    results.push({ name, ok: true, ms: Date.now() - t });
    console.log('PASS', name, Date.now() - t, 'ms');
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t, note: e.message.split('\n')[0] });
    console.log('FAIL', name, e.message.split('\n').slice(0, 3).join(' | '));
    // OMEGA_WEB_E2E_FAIL_DIR=<dir>: screenshot and text of every page the failed test left open (for debugging).
    if (process.env.OMEGA_WEB_E2E_FAIL_DIR) {
      mkdirSync(process.env.OMEGA_WEB_E2E_FAIL_DIR, { recursive: true });
      let i = 0;
      for (const p of browser.contexts().flatMap((x) => x.pages())) {
        const f = `${process.env.OMEGA_WEB_E2E_FAIL_DIR}/${name}-${i++}`;
        await p.screenshot({ path: `${f}.png`, fullPage: true }).catch(() => undefined);
        writeFileSync(`${f}.txt`, `${p.url()}\n\n${await p.evaluate(() => document.body.innerText).catch(() => '')}`);
      }
    }
    // A failed test leaves its context open: close it so the next test starts clean.
    await Promise.all(browser.contexts().map((x) => x.close().catch(() => undefined)));
  }
}
if (!noShots && (!only || only.includes('shots'))) await screenshots(browser);
if (!only || only.includes('perf')) await perf(browser);
await browser.close();
cleanup();
writeFileSync(`${SHOTS}/e2e-results.json`, JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} ok`);
for (const r of results.filter((x) => x.note)) console.log('-', r.name, r.ok ? '' : 'FAILED', r.note.slice(0, 400));
process.exit(failed.length ? 1 : 0);
