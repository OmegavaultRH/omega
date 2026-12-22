#!/usr/bin/env node
/**
 * Omega Vault E2E on an anvil FORK of Robinhood Chain (4663), entirely in the real unpacked extension (Playwright
 * Chromium): device key, 24 backup words (shown and checked in the extension), vault creation through the deployed factory
 * with the pure-Solidity ML-DSA-65 verifier, deposit, and a withdrawal approved by the extension's device key. Every
 * transaction is signed and sent by the extension's Omega wallet; nothing reaches the real chain.
 * The public 4663 RPC is answered by the local fork (every page and the service worker), so the extension signs and
 * sends real transactions to the fork only; nothing reaches the real chain. Synthetic anvil test key only.
 *
 *   node e2e/fork.mjs                       (needs Foundry's anvil; forks the public RPC once)
 *   OMEGA_FORK_RPC=http://127.0.0.1:8545    reuse a running fork instead of starting one
 *
 * Steps: import key → live balances → swap ETH → USDG through the Omega swap router (sign + send in the extension) →
 * swap USDG → ETH (exact approval job, then swapToEth) → send ETH → send USDG → token search finds $LOCK with its
 * verified logo → dApp connect (EIP-6963) → approval sheet decodes an ERC-20 approve → approve → lock / unlock.
 */
import { chromium } from 'playwright';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createPublicClient, encodeFunctionData, http, parseAbi } from 'viem';
import { startServer } from './server.mjs';
import { forkBlockArgs, stopAnvil } from '../../../tests/fork/forkBlock.ts';

const root = resolve(import.meta.dirname, '..');
const PORT = Number(process.env.OMEGA_EXT_E2E_PORT ?? 4518);
const ANVIL_PORT = Number(process.env.OMEGA_ANVIL_PORT ?? 8747);
const UPSTREAM = 'https://rpc.mainnet.chain.robinhood.com';
const dist = resolve(root, process.env.OMEGA_EXT_DIST ?? 'dist-fork');
const shots = resolve(root, process.env.OMEGA_EXT_E2E_SHOTS ?? 'shots/vault-fork');
mkdirSync(shots, { recursive: true });
// Anvil's well-known test account #1 (public, never used on a real network).
const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ME = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const OTHER = '0x000000000000000000000000000000000000dEaD';
const SPENDER = '0x00000000000000000000000000000000000ae1e2';
const PASS = 'fork e2e wallet password';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const LOCK = '0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94';
const ROUTER = JSON.parse(readFileSync(resolve(root, '../../contracts/deployments/4663/swaprouter.json'), 'utf8')).contracts.swapRouter.toLowerCase();
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);

// Build first: the fork's upstream state is only served for ~12 minutes after it starts.
if (!process.argv.includes('--no-build')) {
  execFileSync('node', ['scripts/build.mjs', '--dev', '--no-zip'], { cwd: root, stdio: 'inherit', env: { ...process.env, OMEGA_E2E: '1', OMEGA_WEB_APP_URL: `http://127.0.0.1:${PORT}`, OMEGA_API_URL: `http://127.0.0.1:${PORT}`, OMEGA_EXT_DIST: dist } });
}

// ------------------------------------------------------------------------------------------------ fork
let anvil = null;
const FORK = process.env.OMEGA_FORK_RPC ?? `http://127.0.0.1:${ANVIL_PORT}`;
if (!process.env.OMEGA_FORK_RPC) {
  const bin = process.env.ANVIL_BIN ?? join(homedir(), '.foundry/bin/anvil');
  // The public RPC answers bursts with 429 "limit will reset in 60 seconds"; an unthrottled fork then sits in its retry
  // backoff (a sent transaction stays pending for minutes). Throttle by default; OMEGA_FORK_CUPS=0 turns it off.
  // OMEGA_FORK_UPSTREAM: a private 4663 RPC with archive state (never committed). The fork reads from it; the extension
  // still calls the public RPC, which the browser routes to the fork. Without it the public RPC is used, throttled.
  const SOURCE = process.env.OMEGA_FORK_UPSTREAM || UPSTREAM;
  const cups = Number(process.env.OMEGA_FORK_CUPS ?? (process.env.OMEGA_FORK_UPSTREAM ? 0 : 60));
  const limit = cups > 0 ? ['--compute-units-per-second', String(cups), '--retries', '40', '--fork-retry-backoff', '2000', '--timeout', '60000'] : ['--no-rate-limit'];
  anvil = spawn(bin, ['--fork-url', SOURCE, ...forkBlockArgs(4663, SOURCE), '--port', String(ANVIL_PORT), '--host', '127.0.0.1', ...limit, '--silent'], { stdio: ['ignore', 'ignore', 'inherit'] });
}
// Never leave the fork running (also on a crash or Ctrl-C).
process.on('exit', () => anvil?.kill('SIGKILL'));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));
if (anvil) anvil.on('exit', (code) => code && code !== 0 && console.error(`anvil exited with ${code} (port ${ANVIL_PORT} in use?)`));
const rpc = async (method, params = []) => {
  const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((x) => x.json());
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
};
for (let i = 0; ; i++) {
  try {
    await rpc('eth_chainId');
    break;
  } catch {
    if (i > 120) throw new Error('anvil fork did not start');
    await new Promise((r) => setTimeout(r, 500));
  }
}
if (Number(await rpc('eth_chainId')) !== 4663) throw new Error('the fork is not chain 4663');
// EIP-2935 block-hash history: mining block b writes slot (b-1) % 393168 of this system contract, whose old value the
// fork would read from the public RPC at the fork block; that RPC keeps state for only ~12 minutes, after which blocks
// stop mining. Seed the upcoming slots locally (same fix as apps/web/e2e/omega-exec.mjs).
{
  const HISTORY = '0x0000f90827f1c53a10cb7a02335b175320002935';
  const from = BigInt(await rpc('eth_blockNumber'));
  const zero = `0x${'0'.repeat(64)}`;
  for (let i = 0; i < 3000; i += 500) {
    const body = [];
    for (let j = i; j < i + 500; j++) body.push({ jsonrpc: '2.0', id: j, method: 'anvil_setStorageAt', params: [HISTORY, `0x${((from + BigInt(j)) % 393168n).toString(16).padStart(64, '0')}`, zero] });
    const r = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((x) => x.json());
    const bad = (Array.isArray(r) ? r : [r]).find((x) => x.error);
    if (bad) throw new Error(`seed block-hash history: ${bad.error.message}`);
  }
}
// The fork reads missing state from the public RPC and can stall on it for minutes: retry reads instead of failing.
const pc = createPublicClient({ transport: http(FORK, { timeout: 120_000, retryCount: 8, retryDelay: 5_000 }) });
await rpc('anvil_setBalance', [ME, '0x56BC75E2D63100000']); // 100 ETH on the fork only
// The anvil test key has an EIP-7702 sweeper delegation on Robinhood Chain that forwards any ETH it receives: clear it
// on the fork so the account behaves like a fresh user's.
await rpc('anvil_setCode', [ME, '0x']);
const forkBlock = BigInt(await rpc('eth_blockNumber'));

// ------------------------------------------------------------------------------------------------ build + browser
const results = { startedAt: new Date().toISOString(), forkBlock: forkBlock.toString(), router: ROUTER, account: ME, steps: [], txs: [] };
const step = async (name, fn) => {
  const t = performance.now();
  try {
    const detail = await fn();
    results.steps.push({ name, ok: true, ms: Math.round(performance.now() - t), ...(detail ? { detail } : {}) });
    console.log(`  ✓ ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  } catch (e) {
    results.steps.push({ name, ok: false, ms: Math.round(performance.now() - t), error: String(e?.message ?? e).split('\n')[0] });
    console.log(`  ✗ ${name} — ${String(e?.message ?? e).split('\n')[0]}`);
    const screenText = await P?.locator('.x-screen').first().innerText().catch(() => '');
    if (screenText) console.log(`    screen: ${screenText.replace(/\s+/g, ' ').slice(-600)}`);
    await P?.screenshot({ path: join(shots, `FAIL-${results.steps.length}.png`) }).catch(() => undefined);
  }
};
const assert = (c, m) => {
  if (!c) throw new Error(`assertion failed: ${m}`);
};

const server = await startServer(PORT);
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`], viewport: { width: 380, height: 640 } });
// Every request to the public 4663 RPC (pages and the service worker) goes to the fork.
let forwarded = 0;
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type' };
await ctx.route((u) => u.href.startsWith(UPSTREAM), async (route) => {
  if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
  forwarded++;
  try {
    const body = await fetch(FORK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: route.request().postData() ?? '' }).then((r) => r.text());
    return await route.fulfill({ contentType: 'application/json', headers: cors, body });
  } catch (e) {
    // The fork is slow (the public RPC rate-limits it) or the page went away: answer as an unreachable node would.
    return route.fulfill({ status: 504, headers: cors, body: String(e?.message ?? e) }).catch(() => undefined);
  }
});
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
const U = (p) => `chrome-extension://${extId}/${p}`;
const errors = [];
const P = await ctx.newPage();
P.on('pageerror', (e) => errors.push(e.message));
const send = (type, payload = {}) => P.evaluate(([type, payload]) => chrome.runtime.sendMessage({ v: 1, id: `fork_${Math.random().toString(16).slice(2, 14)}`, type, payload }), [type, payload]);
const shot = (p, n) => p.screenshot({ path: join(shots, `${n}.png`) });
const bal = (token, who = ME) => pc.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [who] });
const go = async (route) => {
  await P.goto(U('popup.html'));
  await P.waitForFunction(() => performance.getEntriesByName('omega:interactive').length > 0, null, { timeout: 15_000 });
  if (route) {
    await P.keyboard.press('Control+k');
    await P.waitForSelector('[role="dialog"] input, dialog[open] input', { timeout: 3000 });
    await P.keyboard.type(route, { delay: 15 });
    await P.keyboard.press('Enter');
  }
};
/** Review → Authorize → Omega wallet → Sign and send; returns the job's tx hash after the fork mined it. */
const signHere = async (label) => {
  await P.waitForSelector('.om-review', { timeout: 240_000 });
  await P.waitForTimeout(300);
  await shot(P, `${label}-review`);
  assert((await P.locator('.om-missing').count()) === 0, 'no missing review fields');
  // The job on screen (a vault withdrawal also makes a second, newer job for the Omega fee).
  const open = (await send('state.get')).data.jobs.filter((j) => !j.job.txHash && !['rejected', 'cancelled', 'expired', 'failed'].includes(j.job.state));
  const id = open.sort((a, b) => a.job.createdAt - b.job.createdAt)[0].job.id;
  await P.getByRole('button', { name: 'Authorize' }).click();
  await P.getByTestId('sign-sheet').waitFor({ state: 'visible' });
  await P.getByTestId('sign-wallet').click();
  await P.getByTestId('sign-fee').waitFor({ timeout: 30_000 });
  await shot(P, `${label}-sign`);
  await P.getByTestId('sign-wallet-go').click();
  let job;
  for (let i = 0; i < 120; i++) {
    job = (await send('state.get')).data.jobs.find((x) => x.job.id === id)?.job;
    if (job?.txHash) break;
    await P.waitForTimeout(250);
  }
  assert(job?.txHash, `job ${label} has a tx hash (${job?.state})`);
  const rcpt = await pc.waitForTransactionReceipt({ hash: job.txHash, timeout: 420_000 });
  assert(rcpt.status === 'success', `${label} mined on the fork (${rcpt.status})`);
  results.txs.push({ label, hash: job.txHash, to: rcpt.to, gasUsed: rcpt.gasUsed.toString(), job: job.kind });
  await rpc('anvil_mine', ['0x80']);
  await sw.evaluate(() => globalThis.__omegaPollNow?.()).catch(() => undefined);
  await P.keyboard.press('Escape').catch(() => undefined);
  return { hash: job.txHash, to: rcpt.to, kind: job.kind };
};
const pick = async (side, address) => {
  await P.getByTestId(side === 'in' ? 'x-swap-in' : 'x-swap-out').click();
  await P.getByTestId(`x-token-option-${address}`).locator('.om-ap__sym').click();
};
/** Wait for the Omega route; on failure say what the price section shows (loading, error, price-only reason). */
const omegaPrice = async () => {
  try {
    await P.getByTestId('x-via-omega').waitFor({ timeout: 480_000 });
  } catch (e) {
    const t = (await P.locator('.x-screen').first().innerText().catch(() => '?')).replace(/\s+/g, ' ');
    throw new Error(`no Omega route: ${t.slice(t.indexOf('Best price'), t.indexOf('Best price') + 300)}`);
  }
};
const amount = async (v) => {
  const i = P.locator('.x-swap input[inputmode="decimal"]').first();
  await i.fill(v);
};

const DEV_PASS = 'vault e2e device passphrase';
// New vaults come from vaultFactoryV2 (recovery delay None allowed) once it is deployed, as in the extension.
const FACTORY = (JSON.parse(readFileSync(resolve(root, '../../contracts/deployments/4663/vaultfactory.json'), 'utf8')).contracts.vaultFactoryV2 ?? JSON.parse(readFileSync(resolve(root, '../../contracts/deployments/4663/omega.json'), 'utf8')).contracts.vaultFactory)?.toLowerCase();
const FACTORY_ABI = parseAbi(['function isVault(address) view returns (bool)']);
const VAULT_ABI = parseAbi(['function isDeviceActive(bytes32) view returns (bool)', 'function recoveryKeyHash() view returns (bytes32)', 'function nonce() view returns (uint256)']);
const dash = async (route) => {
  await P.goto(U(`dashboard.html#/${route}`));
  await P.waitForFunction(() => performance.getEntriesByName('omega:interactive').length > 0, null, { timeout: 15_000 });
};
/** The fork is slow (a vault creation takes minutes): both keys may auto-lock between steps, as designed. Unlock again. */
const unlockBoth = async () => {
  const s = (await send('state.get')).data;
  if (s.wallet?.locked) assert((await send('wallet.unlock', { password: PASS })).ok, 'wallet unlocked');
  if (s.lock === 'locked') assert((await send('vault.unlock', { passphrase: DEV_PASS })).ok, 'device key unlocked');
};
let vault = '';

await step('import the anvil test key and make the device key (unlocked)', async () => {
  await P.goto(U('popup.html'));
  await send('onboarding.complete', { choice: 'skip' });
  await send('demo.set', { enabled: false });
  const r = await send('wallet.import', { password: PASS, kind: 'privateKey', secret: KEY });
  assert(r.ok, `wallet imported (${JSON.stringify(r).slice(0, 120)})`);
  const c = await send('vault.create', { passphrase: DEV_PASS, label: 'E2E browser' });
  assert(c.ok, `device key made (${JSON.stringify(c).slice(0, 160)})`);
  const u = await send('vault.unlock', { passphrase: DEV_PASS });
  assert(u.ok, 'device key unlocked');
  const s = (await send('state.get')).data;
  assert(s.profile.watch?.address?.toLowerCase() === ME.toLowerCase() && s.lock === 'unlocked', 'wallet account active, device key unlocked');
  return { deviceKey: s.vault.keyHash.slice(0, 18) };
});

await step('create the vault with 24 new backup words (shown, 3 typed back): proofs from both keys, factory call reviewed, signed and sent here', async () => {
  await unlockBoth();
  assert(FACTORY, 'factory address from the deployments file');
  await dash('vaults');
  await P.getByTestId('vh-create').click();
  await P.getByTestId('vh-create-src-new').click().catch(() => undefined); // only offered when the wallet has words
  await shot(P, '02-create-form');
  await P.getByTestId('vh-create-next').click();
  await P.getByTestId('w-reveal').click();
  const words = (await P.getByTestId('w-words').locator('li').allInnerTexts()).map((w) => w.trim());
  assert(words.length === 24 && words.every((w) => /^[a-z]+$/.test(w)), `24 words shown (${words.length})`);
  await P.getByTestId('vh-create-words-wrote').check();
  await P.getByTestId('vh-create-words-next').click();
  const quiz = P.getByTestId('w-quiz');
  await quiz.waitFor();
  const labels = await quiz.locator('label').allInnerTexts();
  const asked = labels.map((l) => Number(/#(\d+)/.exec(l)?.[1])).filter((n) => n > 0);
  assert(asked.length === 3, `three words asked (${labels.join(', ')})`);
  for (const [i, n] of asked.entries()) await P.getByTestId(`w-quiz-${i}`).fill(words[n - 1]);
  await P.getByTestId('w-quiz-check').click();
  await P.getByTestId('vh-create-go').click();
  const r = await signHere('03-create');
  assert(r.to?.toLowerCase() === FACTORY, `sent to the vault factory (${r.to})`);
  const s = (await send('state.get')).data;
  vault = s.vaults?.[0]?.address;
  assert(vault, 'vault saved on this device');
  const isVault = await pc.readContract({ address: FACTORY, abi: FACTORY_ABI, functionName: 'isVault', args: [vault] });
  const active = await pc.readContract({ address: vault, abi: VAULT_ABI, functionName: 'isDeviceActive', args: [s.vault.keyHash] });
  const rk = await pc.readContract({ address: vault, abi: VAULT_ABI, functionName: 'recoveryKeyHash' });
  assert(isVault && active, 'factory knows the vault and this device key is active');
  const saved = s.vaults[0].create?.recoveryKeyHash;
  assert(saved && rk.toLowerCase() === saved.toLowerCase(), 'recovery key on chain is the one made from the 24 words');
  return { vault, hash: r.hash };
});

/** Vault overview loaded (the fork may stall: press the screen's own Try again, as a user would). */
const vaultHome = async () => {
  await dash('vaults');
  for (let i = 0; i < 12; i++) {
    if (await P.getByTestId('vh-deposit').isVisible().catch(() => false)) return;
    const retry = P.getByRole('button', { name: 'Try again' });
    if (await retry.isVisible().catch(() => false)) await retry.click();
    await P.waitForTimeout(10_000);
  }
  throw new Error('vault overview never loaded');
};

await step('put 0.02 ETH into the vault from the Omega wallet', async () => {
  await unlockBoth();
  await vaultHome();
  await P.getByTestId('vh-deposit').click();
  await P.locator('input[inputmode="decimal"]').first().fill('0.02');
  await P.getByTestId('vh-deposit-go').click();
  const r = await signHere('04-deposit');
  const b = await pc.getBalance({ address: vault });
  assert(b === 20_000_000_000_000_000n, `vault holds 0.02 ETH (${b})`);
  return { hash: r.hash, balance: b.toString() };
});

await step('take 0.005 ETH out (Omega fee comes out of it): TRANSFERs signed by the device key in the extension, sent by the Omega wallet', async () => {
  await unlockBoth();
  const before = await pc.getBalance({ address: vault });
  const nonceBefore = await pc.readContract({ address: vault, abi: VAULT_ABI, functionName: 'nonce' });
  await vaultHome();
  await P.getByTestId('vh-withdraw').click();
  await P.locator('input[inputmode="decimal"]').first().fill('0.005');
  await P.getByTestId('vh-withdraw-to').fill(OTHER);
  const toBefore = await pc.getBalance({ address: OTHER });
  await P.getByTestId('vh-withdraw-go').click();
  // Fail fast with the screen's own message if the form refuses (instead of waiting for a review that never comes).
  await Promise.race([P.waitForSelector('.om-review', { timeout: 240_000 }), P.waitForSelector('.x-screen .om-note--signal, .x-screen [class*="signal"]', { timeout: 240_000 }).then(async (h) => { throw new Error(`form refused: ${(await h.innerText()).slice(0, 300)}`); })]);
  const r = await signHere('05-withdraw');
  const toAfter = await pc.getBalance({ address: OTHER });
  const jobs = (await send('state.get')).data.jobs.filter((j) => j.job.kind === 'vault_withdraw');
  // With the Omega fee charged there is a second signed step (next nonce): send it too.
  let fee = null;
  if (jobs.length > 1) {
    const feeJob = jobs.find((j) => !j.job.txHash);
    if (feeJob) {
      await unlockBoth();
      await P.goto(U(`dashboard.html#/job/${feeJob.job.id}`));
      fee = await signHere('06-withdraw-fee');
    }
  }
  const after = await pc.getBalance({ address: vault });
  const nonceAfter = await pc.readContract({ address: vault, abi: VAULT_ABI, functionName: 'nonce' });
  // The Omega fee comes out of the amount typed (0.1% → 0.000005 ETH), so the recipient gets the rest (owner 2026-12-18).
  const expected = fee ? 4_995_000_000_000_000n : 5_000_000_000_000_000n;
  assert(toAfter - toBefore === expected, `recipient got 0.005 ETH minus the Omega fee (${toAfter - toBefore})`);
  assert(before - (await pc.getBalance({ address: vault })) === 5_000_000_000_000_000n, 'exactly 0.005 ETH left the vault');
  assert(nonceAfter === nonceBefore + (fee ? 2n : 1n), `vault nonce advanced (${nonceBefore} → ${nonceAfter})`);
  return { hash: r.hash, fee: fee?.hash ?? 'none charged', vaultBefore: before.toString(), vaultAfter: after.toString() };
});

await step('devices screen lists this browser as the one active device', async () => {
  await unlockBoth();
  await vaultHome();
  await P.getByTestId('vh-devices').click();
  await P.waitForSelector('text=1 active', { timeout: 60_000 });
  await shot(P, '07-devices');
  return 'ok';
});

results.forwardedRpc = forwarded;
results.pageErrors = errors.slice(0, 20);
results.finishedAt = new Date().toISOString();
writeFileSync(join(shots, 'vault-fork-results.json'), JSON.stringify(results, null, 2));
const failed = results.steps.filter((s) => !s.ok).length;
console.log(`\n${results.steps.length - failed}/${results.steps.length} steps passed · ${forwarded} RPC calls answered by the fork · results ${join(shots, 'vault-fork-results.json')}`);
await ctx.close();
server.close();
await stopAnvil(anvil); // waits for anvil to write its RPC cache
process.exit(failed ? 1 : 0);
