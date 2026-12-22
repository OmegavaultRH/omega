/**
 * Base (8453) in the extension: what each build offers (capability matrix), the Base tokens and RPC endpoint, and the
 * worker's Base rules: the extension's own jobs sign on Base, websites never do, the data fee is part of the approved
 * maximum, and no Base transaction is signed with more gas than Base's 2^24 cap. RPC is faked; nothing touches a network.
 */
import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, keccak256, parseTransaction, type Hex } from 'viem';
import { BASE, capabilityCell, cellUsable } from '@omega/domain';
import { contentSender, makeApp, makeEnv, msg } from './fakeEnv.ts';
import { call } from './helpers.ts';
import { BASE_CHAIN_ID, BASE_TX_GAS_CAP, baseJobChains, baseOffers, baseSelectable, extensionBuild, gasCapFor, hasDataFee, remoteOffers, rpcUrlFor } from '../shared/baseNetwork.ts';
import { GAS_PRICE_ORACLE, type FetchLike } from '../shared/walletRpc.ts';
import { omegaOnlySwaps, tokensFor } from '../ui/lib/chain.ts';
import { needsCheck, registryTokens } from '../ui/lib/anyToken.ts';
import { blockedOnChain, networkChoices } from '../ui/lib/networks.ts';

const PASS = 'correct horse battery staple';
const MNEMONIC = 'test test test test test test test test test test test junk'; // public anvil/hardhat test phrase
const ACCT0 = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const TO = '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc';
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WEB = { url: 'http://localhost:5173/handoff', origin: 'http://localhost:5173', frameId: 0, tab: { id: 9 } };
const DATA_FEE = 1_234_567_890_123n; // what the fake GasPriceOracle answers (wei)

/** Fake JSON-RPC: canned answers per chain, a configurable gas estimate, and the GasPriceOracle's getL1Fee. */
function fakeRpc(o: { estimate?: bigint } = {}) {
  const sent: Hex[] = [];
  const calls: { url: string; method: string; params: unknown[] }[] = [];
  const fetch: FetchLike = async (url, init) => {
    const { id, method, params } = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
    calls.push({ url, method, params });
    const chainId = url.includes('base') ? 8453 : 4663;
    const ok = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result }) });
    if (method === 'eth_chainId') return ok(`0x${chainId.toString(16)}`);
    if (method === 'eth_getTransactionCount') return ok('0x2');
    if (method === 'eth_getBlockByNumber') return ok({ baseFeePerGas: '0x989680' }); // 0.01 gwei
    if (method === 'eth_maxPriorityFeePerGas') return ok('0xf4240');
    if (method === 'eth_estimateGas') return ok(`0x${(o.estimate ?? 21_000n).toString(16)}`);
    if (method === 'eth_call') {
      const [tx] = params as [{ to: string }];
      if (tx.to.toLowerCase() === GAS_PRICE_ORACLE.toLowerCase()) return ok(encodeAbiParameters([{ type: 'uint256' }], [DATA_FEE]));
    }
    if (method === 'eth_sendRawTransaction') {
      sent.push(params[0] as Hex);
      return ok(keccak256(params[0] as Hex));
    }
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no' } }) };
  };
  return { fetch, sent, calls };
}

async function setup(o: { flavour?: 'dev' | 'prod'; estimate?: bigint; baseRpcUrl?: string } = {}) {
  const fx = makeEnv(o.flavour || o.baseRpcUrl ? { build: { flavour: o.flavour ?? 'dev', handoffOrigins: [], ...(o.baseRpcUrl ? { baseRpcUrl: o.baseRpcUrl } : {}) } } : {});
  const rpc = fakeRpc(o.estimate !== undefined ? { estimate: o.estimate } : {});
  const app = makeApp(fx, { wallet: { pollWaitMs: 0, fetch: rpc.fetch } });
  await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: MNEMONIC });
  return { fx, app, rpc };
}

/** A reviewed and confirmed Base ETH transfer job. */
async function baseTransfer(app: ReturnType<typeof makeApp>, amount = 10n ** 16n, key = 'idem_base_send_00000001') {
  const { job, digest } = await call(app, 'jobs.create', {
    kind: 'transfer',
    idempotencyKey: key,
    material: { chainId: 8453, from: ACCT0, to: TO, recipient: TO, assetId: '8453:native', amountRaw: amount.toString(), valueRaw: amount.toString(), calldataHash: keccak256('0x') },
    tx: { to: TO, data: '0x', value: amount.toString(), chainId: 8453 },
    summary: 'Send 0.01 ETH on Base',
  });
  await call(app, 'jobs.event', { jobId: job.id, event: { type: 'OPEN_REVIEW' } });
  await call(app, 'jobs.event', { jobId: job.id, event: { type: 'USER_CONFIRMED', reviewedDigest: digest } });
  return job.id as string;
}

describe('Base in the extension: what each build offers', () => {
  it('follows the capability matrix: dev / e2e builds offer Base balances, sends, checks and swaps; release builds only once the cells are live', () => {
    expect(extensionBuild('prod')).toBe('production');
    expect(extensionBuild('dev')).toBe('local');
    for (const op of ['discover', 'watch', 'receive', 'send', 'simulation', 'swap'] as const) {
      expect(baseOffers(op, 'dev'), op).toBe(true);
      expect(baseOffers(op, 'prod'), op).toBe(cellUsable(capabilityCell('extension', BASE, op), 'production'));
    }
    for (const op of ['bridge', 'dapp_sessions', 'vault_deposit', 'private_spend', 'buy_omega', 'approval_management'] as const) {
      expect(baseOffers(op, 'dev'), op).toBe(false);
      expect(baseOffers(op, 'prod'), op).toBe(false);
    }
    expect(baseSelectable('dev')).toBe(true);
    expect(baseJobChains('dev')).toEqual([8453]);
    expect(baseJobChains('prod')).toEqual(baseOffers('send', 'prod') ? [8453] : []);
    // Arbitrum One joins once its core is in contracts/deployments/42161 (dev builds; release builds when its cells are live).
    expect(networkChoices('dev')).toEqual([4663, 8453, 42161, 46630]);
    expect(remoteOffers(42161, 'discover', 'dev')).toBe(true);
    expect(remoteOffers(10, 'discover', 'dev')).toBe(false); // OP Mainnet: core not deployed yet
    const arbProd = remoteOffers(42161, 'discover', 'prod');
    expect(networkChoices('prod')).toEqual([4663, ...(baseSelectable('prod') ? [8453] : []), ...(arbProd ? [42161] : []), 46630]);
  });

  it('screens for operations Base does not offer here are replaced by a "not on Base" note; send, receive and swap are not', () => {
    for (const r of ['bridge', 'privacy', 'protect', 'vaults', 'vault', 'recovery', 'proof', 'walletconnect', 'security', 'pair']) expect(blockedOnChain(r, 8453, 'dev'), r).not.toBeNull();
    for (const r of ['home', 'swap', 'pay', 'send', 'receive', 'activity', 'job', 'settings', 'wallet', 'more']) expect(blockedOnChain(r, 8453, 'dev'), r).toBeNull();
    for (const r of ['bridge', 'privacy', 'proof', 'security']) expect(blockedOnChain(r, 4663, 'dev'), r).toBeNull();
  });

  it('Base tokens are ETH, USDC and WETH (same as the web app); USDC and WETH are registry tokens, unknown tokens get the risk check', () => {
    expect(tokensFor(8453).map((t) => [t.symbol, t.address, t.decimals])).toEqual([
      ['ETH', 'native', 18],
      ['USDC', USDC, 6],
      ['WETH', '0x4200000000000000000000000000000000000006', 18],
    ]);
    expect(tokensFor(8453).map((t) => t.id)).toEqual(['8453:native', `8453:${USDC}`, '8453:0x4200000000000000000000000000000000000006']);
    for (const t of registryTokens(8453)) expect(needsCheck(t), t.symbol).toBe(false);
    expect(needsCheck({ id: '8453:0x00000000000000000000000000000000000000aa', symbol: 'X', name: 'X', decimals: 18, address: '0x00000000000000000000000000000000000000aa', evidence: '' })).toBe(true);
    // A Base token address is not a Robinhood Chain registry token, and the reverse.
    expect(needsCheck({ id: `4663:${USDC}`, symbol: 'USDC', name: 'USDC', decimals: 6, address: USDC, evidence: '' })).toBe(true);
    expect(omegaOnlySwaps(8453)).toBe(true);
    expect(omegaOnlySwaps(4663)).toBe(false);
  });

  it('Base RPC: the public endpoint, or the build-time provider URL when it is https on the allowed host', () => {
    expect(rpcUrlFor(8453)).toBe('https://mainnet.base.org');
    expect(rpcUrlFor(8453, { baseRpcUrl: 'https://base-mainnet.g.alchemy.com/v2/k' })).toBe('https://base-mainnet.g.alchemy.com/v2/k');
    expect(rpcUrlFor(8453, { baseRpcUrl: 'https://evil.example/v2/k' })).toBe('https://mainnet.base.org');
    expect(rpcUrlFor(4663, { baseRpcUrl: 'https://base-mainnet.g.alchemy.com/v2/k' })).toBe('https://rpc.mainnet.chain.robinhood.com');
    expect(BASE_TX_GAS_CAP).toBe(16_777_216n);
    expect(gasCapFor(8453, 30_000_000n)).toBe(16_777_216n);
    expect(gasCapFor(4663, 30_000_000n)).toBe(30_000_000n);
    expect(hasDataFee(8453)).toBe(true);
    expect(hasDataFee(4663)).toBe(false);
    expect(BASE_CHAIN_ID).toBe(8453);
  });
});

describe('Base in the worker', () => {
  it('Base is a network choice in dev builds; a release build refuses it while its cells are not usable there', async () => {
    const { app } = await setup();
    await call(app, 'chain.select', { chainId: 8453 });
    expect((await call(app, 'state.get')).profile.chainId).toBe(8453);
    const prod = await setup({ flavour: 'prod' });
    if (baseSelectable('prod')) await call(prod.app, 'chain.select', { chainId: 8453 });
    else await expect(call(prod.app, 'chain.select', { chainId: 8453 })).rejects.toMatchObject({ code: 'invalid_payload' });
  });

  it('signs a reviewed Base transfer: chain 8453 in the signature, fee quote includes the data fee, nothing above the approved maximum', async () => {
    const { app, rpc } = await setup();
    const jobId = await baseTransfer(app);
    const q = await call(app, 'wallet.feeQuote', { jobId });
    expect(q.chainId).toBe(8453);
    expect(BigInt(q.dataFeeWei)).toBe(DATA_FEE);
    expect(BigInt(q.maxFeeWei)).toBe(BigInt(q.gas) * BigInt(q.maxFeePerGas) + DATA_FEE);
    expect(rpc.calls.filter((c) => c.method !== 'eth_chainId').every((c) => c.url === 'https://mainnet.base.org')).toBe(true);
    // Approving only the execution part (without the data fee) is not enough: refused before signing.
    await expect(call(app, 'jobs.signLocal', { jobId, maxFeeWei: (BigInt(q.maxFeeWei) - DATA_FEE).toString() })).rejects.toMatchObject({ code: 'conflict' });
    expect(rpc.sent).toHaveLength(0);
    const { txHash } = await call(app, 'jobs.signLocal', { jobId, maxFeeWei: ((BigInt(q.maxFeeWei) * 12n) / 10n).toString() });
    expect(rpc.sent).toHaveLength(1);
    const tx = parseTransaction(rpc.sent[0]!);
    expect(tx).toMatchObject({ chainId: 8453, to: TO.toLowerCase(), value: 10n ** 16n, gas: 25_200n });
    expect(keccak256(rpc.sent[0]!)).toBe(txHash);
    expect(rpc.calls.some((c) => c.method === 'eth_call' && (c.params[0] as { to: string }).to === GAS_PRICE_ORACLE)).toBe(true);
  });

  it('uses the build-time Base provider URL for the wallet’s Base requests', async () => {
    const { app, rpc } = await setup({ baseRpcUrl: 'https://base-mainnet.g.alchemy.com/v2/test-key' });
    const jobId = await baseTransfer(app);
    await call(app, 'wallet.feeQuote', { jobId });
    expect(new Set(rpc.calls.map((c) => c.url))).toEqual(new Set(['https://base-mainnet.g.alchemy.com/v2/test-key']));
  });

  it('never signs a Base transaction above 2^24 gas: +20 % headroom is lowered to the cap; a larger estimate is refused', async () => {
    // 15,000,000 × 1.2 = 18,000,000 > 16,777,216 → signed with exactly the cap.
    const a = await setup({ estimate: 15_000_000n });
    const j1 = await baseTransfer(a.app);
    const q1 = await call(a.app, 'wallet.feeQuote', { jobId: j1 });
    expect(BigInt(q1.gas)).toBe(16_777_216n);
    await call(a.app, 'jobs.signLocal', { jobId: j1, maxFeeWei: (10n ** 18n).toString() });
    expect(parseTransaction(a.rpc.sent[0]!).gas).toBe(16_777_216n);
    // An estimate above the cap: refused, nothing signed or sent.
    const b = await setup({ estimate: 16_777_217n });
    const j2 = await baseTransfer(b.app, 10n ** 16n, 'idem_base_send_00000002');
    await expect(call(b.app, 'wallet.feeQuote', { jobId: j2 })).rejects.toMatchObject({ code: 'conflict' });
    await expect(call(b.app, 'jobs.signLocal', { jobId: j2, maxFeeWei: (10n ** 18n).toString() })).rejects.toMatchObject({ code: 'conflict' });
    expect(b.rpc.sent).toHaveLength(0);
  });

  it('Robinhood Chain keeps its own gas ceiling and has no data fee', async () => {
    const { app, rpc } = await setup({ estimate: 15_000_000n });
    const { job, digest } = await call(app, 'jobs.create', {
      kind: 'transfer',
      idempotencyKey: 'idem_rh_send_0000000001',
      material: { chainId: 4663, from: ACCT0, to: TO, recipient: TO, assetId: '4663:native', amountRaw: '1', valueRaw: '1', calldataHash: keccak256('0x') },
      tx: { to: TO, data: '0x', value: '1', chainId: 4663 },
      summary: 'Send on Robinhood Chain',
    });
    await call(app, 'jobs.event', { jobId: job.id, event: { type: 'OPEN_REVIEW' } });
    await call(app, 'jobs.event', { jobId: job.id, event: { type: 'USER_CONFIRMED', reviewedDigest: digest } });
    const q = await call(app, 'wallet.feeQuote', { jobId: job.id });
    expect(BigInt(q.gas)).toBe(18_000_000n);
    expect(q.dataFeeWei).toBe('0');
    expect(rpc.calls.some((c) => c.method === 'eth_call')).toBe(false);
  });

  it('Base jobs are handed to the website where this build offers Base: get, report on Base only, then polled to final', async () => {
    const fx = makeEnv();
    const probes: number[] = [];
    const app = makeApp(fx, {
      wallet: { pollWaitMs: 0, fetch: fakeRpc().fetch },
      probe: async (chainId) => {
        probes.push(chainId);
        return { status: 'finalized', blockNumber: 42n };
      },
    });
    await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: MNEMONIC });
    expect(baseJobChains('dev')).toEqual([8453]);
    const jobId = await baseTransfer(app);
    const h = await call(app, 'jobs.handoff', { jobId });
    const token = new URLSearchParams(h.url.split('#')[1]).get('t')!;
    const got = await app.handle(msg('handoff.get', { jobId, token }), WEB, 'external');
    expect(got).toMatchObject({ ok: true, data: { jobId, tx: { chainId: 8453, to: TO, data: '0x' }, from: expect.stringMatching(/^0x/i) } });
    const HASH = `0x${'ab'.repeat(32)}`;
    // The report is bound to the job's chain: a hash "from" Robinhood Chain is refused for a Base job.
    expect(await app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 4663 }), WEB, 'external')).toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
    expect(await app.handle(msg('handoff.report', { jobId, token, txHash: HASH, chainId: 8453 }), WEB, 'external')).toMatchObject({ ok: true, data: { state: 'submitted', duplicate: false } });
    expect(await app.pollNow()).toBe(0);
    expect(probes).toEqual([8453]);
    const list = (await call(app, 'jobs.list')) as { job: { id: string; state: string; txHash?: string } }[];
    expect(list.find((x) => x.job.id === jobId)?.job).toMatchObject({ state: 'finalized', txHash: HASH });
  });

  it('a build that does not offer Base jobs refuses to hand them to the website', async () => {
    if (baseJobChains('prod').length) return; // once the extension is released, release builds hand Base jobs over too
    const fx = makeEnv({ build: { flavour: 'prod', handoffOrigins: ['https://omegavault.app'], webAppUrl: 'https://omegavault.app' } });
    const app = makeApp(fx, { wallet: { pollWaitMs: 0, fetch: fakeRpc().fetch } });
    await call(app, 'wallet.import', { password: PASS, kind: 'mnemonic', secret: MNEMONIC });
    const jobId = await baseTransfer(app);
    await expect(call(app, 'jobs.handoff', { jobId })).rejects.toMatchObject({ code: 'unavailable', message: expect.stringMatching(/Base is not offered/) });
  });

  it('the job store refuses Base handoffs unless the caller passes the Base chain, and never other chains by this rule', async () => {
    const { app } = await setup();
    const jobId = await baseTransfer(app);
    await expect(app.jobs.handoff(jobId)).rejects.toMatchObject({ code: 'unavailable' });
    await expect(app.jobs.handoff(jobId, [10])).rejects.toMatchObject({ code: 'unavailable' });
    await expect(app.jobs.handoff(jobId, [8453])).resolves.toMatchObject({ token: expect.stringMatching(/^[0-9a-f]{32}$/) });
  });

  it('a release build without usable Base cells refuses to sign Base jobs', async () => {
    if (baseOffers('send', 'prod')) return; // once the extension is released, Base signs in release builds too
    const { app, rpc } = await setup({ flavour: 'prod' });
    const jobId = await baseTransfer(app);
    await expect(call(app, 'jobs.signLocal', { jobId, maxFeeWei: (10n ** 18n).toString() })).rejects.toMatchObject({ code: 'invalid_payload' });
    expect(rpc.sent).toHaveLength(0);
  });

  it('websites stay on Robinhood Chain: no switch to Base, and a Base network choice is not their chain', async () => {
    const { app, fx } = await setup();
    const SITE = 'https://app.example.org';
    fx.origins.add(`${SITE}/*`);
    await app.grants.grant(SITE);
    const dapp = (method: string, params?: unknown[]) => app.handle(msg('dapp.rpc', { method, ...(params ? { params } : {}) }), contentSender(SITE), 'content') as Promise<any>;
    const c = await dapp('eth_requestAccounts');
    await call(app, 'walletRequest.decide', { id: c.data.pending, approve: true, account: ACCT0 });
    expect((await dapp('wallet_switchEthereumChain', [{ chainId: '0x2105' }])).data).toEqual({ rpcError: { code: 4902, message: expect.any(String) } });
    await call(app, 'chain.select', { chainId: 8453 });
    expect((await dapp('eth_chainId')).data).toEqual({ result: '0x1237' });
    expect((await call(app, 'state.get')).walletChains).not.toContain(8453);
  });
});
