/**
 * Red team round 4 (2026-12-16): relay revert griefing (M1), gas-indexed fee (M2), client IP header (M3), dev keys
 * (L4). Synthetic addresses and keys only; no network (injected chain / RPC fakes).
 */
import { describe, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { encodeAbiParameters, getAddress, type Hex } from 'viem';
import { mnemonicToAccount, privateKeyToAccount } from 'viem/accounts';
import { boot, parsePoolAssets, parseUsdPrice, StartRefused } from './boot.ts';
import { computeContext } from './context.ts';
import { createRelayer, networkFee, RelayError, sha256Hex, swapDeadline, type GasFeeConfig, type RelayerConfig } from './relayer.ts';
import { createLogger } from './log.ts';
import { memoryStore, sqliteStore } from './store.ts';
import type { RelayerChain } from './chain.ts';
import type { Receipt } from './wallet.ts';
import { createWallet, isWellKnownDevAddress, WELL_KNOWN_DEV_ADDRESSES, type WalletRpc } from './wallet.ts';
import { resolveAllowlists } from './deployments.ts';

const DEV_KEY_1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex; // anvil #1 (public)
const KEY_A = `0x${'1'.repeat(64)}` as Hex; // synthetic, not a dev key
const KEY_B = `0x${'2'.repeat(64)}` as Hex;
const ADDR_A = privateKeyToAccount(KEY_A).address;
const POOL = getAddress('0x00000000000000000000000000000000000a0011');
const POOL_USD = getAddress('0x00000000000000000000000000000000000a0012');
const SWAP = getAddress('0x00000000000000000000000000000000000a0021');
const SEND = getAddress('0x00000000000000000000000000000000000a0022');
const RECIPIENT = getAddress('0x00000000000000000000000000000000000c0005');
const SCOPE = 777n;
const ASP_ROOT = 4242n;
const NOW = 1_800_000_000_000;
const quiet = createLogger(() => undefined);
const TOKEN_1 = 'grief-token-1-aaaaaaaaaaaa';
const TOKEN_2 = 'grief-token-2-bbbbbbbbbbbb';

function swapData(deadline: bigint): Hex {
  return encodeAbiParameters(
    [{ type: 'tuple', components: [{ type: 'address' }, { type: 'uint24' }, { type: 'uint256' }, { type: 'uint64' }, { type: 'address' }, { type: 'uint256' }, { type: 'bytes32' }, { type: 'uint16' }] }],
    [[RECIPIENT, 500, 1n, deadline, POOL, 9n, `0x${'00'.repeat(32)}`, 30]],
  );
}

function job(o: { nullifier?: bigint; recipient?: `0x${string}`; data?: Hex; fee?: bigint; pool?: `0x${string}`; processor?: `0x${string}` } = {}) {
  const processor = o.processor ?? ADDR_A;
  const pool = o.pool ?? POOL;
  const w = { processor, recipient: o.recipient ?? RECIPIENT, feeRecipient: processor, relayFee: o.fee ?? 10n ** 15n, data: o.data ?? ('0x' as Hex) };
  return {
    chainId: 4663,
    pool,
    withdrawal: { ...w, relayFee: w.relayFee.toString() },
    proof: Array.from({ length: 24 }, (_, i) => String(i + 1)),
    publicSignals: ['1', (o.nullifier ?? 5n).toString(), (10n ** 18n).toString(), '3', ASP_ROOT.toString(), computeContext(4663, pool, SCOPE, w).toString()],
  };
}

function setup(over: Partial<RelayerConfig> = {}, chainOver: Partial<RelayerChain> = {}, store = memoryStore()) {
  let t = NOW;
  const sent: Hex[] = [];
  let receipt: Receipt['status'] | 'timeout' = 'success';
  const chain: RelayerChain = {
    chainId: async () => 4663,
    isAnvil: async () => false,
    poolScope: async () => SCOPE,
    isSpent: async () => false,
    simulate: async () => ({ ok: true }),
    send: async () => {
      const h = `0x${(sent.length + 1).toString(16).padStart(64, '0')}` as Hex;
      sent.push(h);
      return h;
    },
    waitForReceipt: async () => {
      if (receipt === 'timeout') throw new Error('timeout');
      return { status: receipt, gasUsed: 1n, effectiveGasPrice: 1n, blockNumber: 1n };
    },
    aspRoot: async () => ASP_ROOT,
    ...chainOver,
  };
  const relayer = createRelayer(
    {
      poolAllowlist: [POOL, POOL_USD],
      processor: ADDR_A,
      feeRecipient: ADDR_A,
      minFee: 0n,
      tokens: [
        { hash: sha256Hex(TOKEN_1), pools: [POOL], action: 'withdraw', actions: true, expiresAt: NOW / 1000 + 86_400 },
        { hash: sha256Hex(TOKEN_2), pools: [POOL], action: 'withdraw', actions: true, expiresAt: NOW / 1000 + 86_400 },
      ],
      actionAdapters: [SWAP, SEND],
      swapAdapters: [SWAP],
      mode: 'live',
      chainId: 4663,
      publicJobs: true,
      now: () => t,
      ...over,
    },
    chain,
    store,
    quiet,
  );
  return { relayer, sent, store, advance: (ms: number) => void (t += ms), setReceipt: (s: typeof receipt) => void (receipt = s) };
}

describe('M1: shielded swaps with a near deadline are refused before any gas is spent', () => {
  it('decodes ShieldedSwapAdapter.SwapAction', () => {
    expect(swapDeadline(swapData(123n))).toBe(123n);
    expect(swapDeadline('0x1234')).toBeNull();
  });

  it('deadline < now + 120 s → deadline_too_soon; later deadlines pass; undecodable swap data is refused', async () => {
    const s = setup();
    const scope = s.relayer.publicScope('ip-1');
    const nowS = BigInt(NOW / 1000);
    for (const d of [nowS, nowS + 119n]) {
      await expect(s.relayer.submitJob(job({ recipient: SWAP, data: swapData(d) }), scope, null, 'r')).rejects.toMatchObject({ code: 'deadline_too_soon', status: 400 });
    }
    await expect(s.relayer.submitJob(job({ recipient: SWAP, data: '0x1234' }), scope, null, 'r')).rejects.toMatchObject({ code: 'invalid_action_data' });
    expect(s.sent).toHaveLength(0);
    await expect(s.relayer.submitJob(job({ recipient: SWAP, data: swapData(nowS + 120n) }), scope, null, 'r')).resolves.toMatchObject({ receipt: 'success' });
    // Other adapters' data is not a SwapAction and is not decoded.
    await expect(s.relayer.submitJob(job({ nullifier: 6n, recipient: SEND, data: '0x1234' }), scope, null, 'r')).resolves.toMatchObject({ receipt: 'success' });
  });
});

describe('M1: revert budget per client and per scope', () => {
  it('two reverts from one scope → further jobs (any nullifier) refused for an hour, nothing sent', async () => {
    const s = setup();
    s.setReceipt('reverted');
    const scope = s.relayer.publicScope('ip-1');
    for (const n of [1n, 2n]) await expect(s.relayer.submitJob(job({ nullifier: n }), scope, null, 'r', 'ip-1')).rejects.toMatchObject({ code: 'tx_reverted' });
    const err = (await s.relayer.submitJob(job({ nullifier: 3n }), scope, null, 'r', 'ip-1').catch((e: unknown) => e)) as RelayError;
    expect(err).toMatchObject({ code: 'revert_budget', status: 429 });
    expect(err.retryAfter).toBeGreaterThan(3_000);
    expect(s.sent).toHaveLength(2);
    s.advance(3_600_001);
    s.setReceipt('success');
    await expect(s.relayer.submitJob(job({ nullifier: 3n }), scope, null, 'r', 'ip-1')).resolves.toMatchObject({ receipt: 'success' });
  });

  it('the client budget spans tokens; the token budget spans clients', async () => {
    const s = setup();
    s.setReceipt('reverted');
    const t1 = s.relayer.authenticate(`Bearer ${TOKEN_1}`);
    const t2 = s.relayer.authenticate(`Bearer ${TOKEN_2}`);
    await expect(s.relayer.submitJob(job({ nullifier: 1n }), t1, null, 'r', 'ip-A')).rejects.toMatchObject({ code: 'tx_reverted' });
    await expect(s.relayer.submitJob(job({ nullifier: 2n }), t2, null, 'r', 'ip-A')).rejects.toMatchObject({ code: 'tx_reverted' });
    // ip-A has used its budget, whatever token it presents.
    await expect(s.relayer.submitJob(job({ nullifier: 3n }), t2, null, 'r', 'ip-A')).rejects.toMatchObject({ code: 'revert_budget' });
    // t1 has one revert left from another client; a second revert exhausts it for every client.
    await expect(s.relayer.submitJob(job({ nullifier: 4n }), t1, null, 'r', 'ip-B')).rejects.toMatchObject({ code: 'tx_reverted' });
    await expect(s.relayer.submitJob(job({ nullifier: 5n }), t1, null, 'r', 'ip-C')).rejects.toMatchObject({ code: 'revert_budget' });
    expect(s.sent).toHaveLength(3);
  });

  it('pending receipts that later revert are reconciled to reverted and charged', async () => {
    const receipts = new Map<string, Receipt['status']>();
    const r2 = setup({}, { receiptOf: async (h) => (receipts.has(h) ? { status: receipts.get(h)!, gasUsed: 1n, effectiveGasPrice: 1n, blockNumber: 2n } : null), waitForReceipt: async () => { throw new Error('timeout'); } });
    const scope = r2.relayer.publicScope('ip-1');
    const a = await r2.relayer.submitJob(job({ nullifier: 1n }), scope, null, 'r', 'ip-1');
    const b = await r2.relayer.submitJob(job({ nullifier: 2n }), scope, null, 'r', 'ip-1');
    // RT6-REL-01: two outcomes unknown = the whole budget; a third job waits until they are mined.
    await expect(r2.relayer.submitJob(job({ nullifier: 3n }), scope, null, 'r', 'ip-1')).rejects.toMatchObject({ code: 'jobs_in_flight', status: 429 });
    const c = await r2.relayer.submitJob(job({ nullifier: 3n }), r2.relayer.publicScope('ip-2'), null, 'r', 'ip-2');
    expect([a.receipt, b.receipt, c.receipt]).toEqual(['pending', 'pending', 'pending']);
    expect(r2.relayer.getJob(a.jobId).status).toBe('submitted');
    expect(await r2.relayer.reconcilePending()).toBe(0); // nothing mined yet
    receipts.set(a.txHash, 'reverted');
    receipts.set(b.txHash, 'reverted');
    receipts.set(c.txHash, 'success');
    expect(await r2.relayer.reconcilePending()).toBe(3);
    expect([a, b, c].map((j) => r2.relayer.getJob(j.jobId).status)).toEqual(['reverted', 'reverted', 'confirmed']);
    // The reverted note is in cooldown, and the caller's revert budget is spent.
    await expect(r2.relayer.submitJob(job({ nullifier: 1n }), r2.relayer.publicScope('ip-9'), null, 'r', 'ip-9')).rejects.toMatchObject({ code: 'recently_reverted' });
    await expect(r2.relayer.submitJob(job({ nullifier: 4n }), scope, null, 'r', 'ip-1')).rejects.toMatchObject({ code: 'revert_budget' });
  });

  it('sqlite store lists submitted jobs for reconciliation', () => {
    const st = sqliteStore(`${process.env.TMPDIR ?? '/tmp'}/relay-rt4-${Date.now()}-${Math.random()}.sqlite`);
    st.reserve({ jobId: 'j1', nullifierHash: '1', idempotencyKey: null, status: 'reserved', txHash: null, createdAt: 1 });
    st.reserve({ jobId: 'j2', nullifierHash: '2', idempotencyKey: null, status: 'reserved', txHash: null, createdAt: 2 });
    st.update('j1', 'submitted', '0xaa');
    st.update('j2', 'submitted', '0xbb');
    expect(st.listByStatus('submitted', 10).map((r) => r.jobId)).toEqual(['j1', 'j2']);
    st.update('j1', 'reverted', '0xaa');
    expect(st.listByStatus('submitted', 10).map((r) => r.jobId)).toEqual(['j2']);
    expect(st.listByStatus('reverted', 10)[0]!.txHash).toBe('0xaa');
  });
});

describe('M2: relay fee indexed to gas', () => {
  const g: GasFeeConfig = { maxGasPriceWei: 1_000_000_000n, poolAssets: { [POOL.toLowerCase()]: { kind: 'eth' }, [POOL_USD.toLowerCase()]: { kind: 'usd', decimals: 6 } }, ethUsdMicro: 4_000_000_000n, quoteGas: { withdraw: 500_000n, action: 1_000_000n } };

  it('fee = gas × min(2 × base fee, cap) × 1.2, converted for USD pools (rounded up)', () => {
    expect(networkFee(g, { kind: 'eth' }, 500_000n, 20_000_000n)).toBe(500_000n * 40_000_000n * 12n / 10n);
    expect(networkFee(g, { kind: 'eth' }, 500_000n, 10n ** 10n)).toBe(500_000n * 1_000_000_000n * 12n / 10n); // capped
    // 2.4e13 wei × 4000 USD/ETH = 0.096 USD = 96,000 units of 6 decimals
    expect(networkFee(g, { kind: 'usd', decimals: 6 }, 500_000n, 20_000_000n)).toBe(96_000n);
    expect(networkFee(g, { kind: 'usd', decimals: 6 }, 1n, 1n)).toBe(1n);
    expect(() => networkFee({ ...g, ethUsdMicro: undefined }, { kind: 'usd', decimals: 6 }, 1n, 1n)).toThrow(RelayError);
  });

  it('quote shows the dynamic minimum; jobs below the network cost of their own estimate are refused', async () => {
    let base = 20_000_000n;
    const s = setup({ gasFee: g, minFee: 1n }, { baseFee: async () => base, estimateGas: async () => 700_000n });
    const q = await s.relayer.quote(POOL);
    expect(q.networkFee).toEqual({ withdraw: '24000000000000', action: '48000000000000', baseFeeWei: '20000000' });
    expect([q.minFee, q.actionMinFee]).toEqual(['24000000000000', '48000000000000']);
    expect((await s.relayer.quote(POOL_USD)).minFee).toBe('96000');
    const scope = s.relayer.publicScope('ip');
    const need = 700_000n * 40_000_000n * 12n / 10n; // 3.36e13
    await expect(s.relayer.submitJob(job({ fee: need - 1n }), scope, null, 'r')).rejects.toMatchObject({ code: 'fee_below_network_cost' });
    expect(s.sent).toHaveLength(0);
    await expect(s.relayer.submitJob(job({ fee: need }), scope, null, 'r')).resolves.toMatchObject({ receipt: 'success' });
    // Base fee spike: the quote follows (after the 10 s memo).
    base = 200_000_000n;
    s.advance(11_000);
    expect((await s.relayer.quote(POOL)).minFee).toBe((500_000n * 400_000_000n * 12n / 10n).toString());
  });

  it('a pool without a fee asset is refused', async () => {
    const s = setup({ gasFee: { ...g, poolAssets: {} } }, { baseFee: async () => 1n, estimateGas: async () => 1n });
    await expect(s.relayer.quote(POOL)).rejects.toMatchObject({ code: 'pool_asset_unknown' });
  });
});

function walletRpc(): WalletRpc {
  return {
    getChainId: async () => 4663,
    getBalance: async () => 10n ** 18n,
    getTransactionCount: async () => 0,
    estimateGas: async () => 400_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 40_000_000n, maxPriorityFeePerGas: 0n }),
    getBlock: async () => ({ baseFeePerGas: 20_000_000n }),
    sendRawTransaction: async () => `0x${'ab'.repeat(32)}`,
    waitForTransactionReceipt: async () => ({ status: 'success', gasUsed: 300_000n, effectiveGasPrice: 20_000_000n, blockNumber: 1n }),
    getTransactionReceipt: async () => ({ status: 'reverted', gasUsed: 100_000n, effectiveGasPrice: 20_000_000n, blockNumber: 3n }),
  };
}

const liveEnv = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  RELAYER_MODE: 'live',
  RELAYER_CHAIN_ID: '4663',
  RELAYER_RPC_URL: 'http://127.0.0.1:1', // never contacted: the wallet RPC is injected
  RELAYER_SIGNER_KEY: KEY_A,
  RELAYER_PROCESSOR: ADDR_A,
  RELAYER_FEE_RECIPIENT: ADDR_A,
  RELAYER_POOL_ALLOWLIST: `${POOL},${POOL_USD}`,
  RELAYER_PUBLIC_JOBS: 'true',
  RELAYER_MIN_FEES: JSON.stringify({ [POOL]: '30000000000000', [POOL_USD]: '100000' }),
  RELAYER_CLIENT_IP_HEADER: 'x-real-ip',
  RELAYER_POOL_ASSETS: JSON.stringify({ [POOL]: 'eth', [POOL_USD]: 'usd:6' }),
  RELAYER_ETH_USD_PRICE: '4000',
  ...over,
});
const refusal = async (env: Record<string, string | undefined>) => {
  const e = await boot(env, { log: quiet, walletRpc: walletRpc() }).then((b) => (b.stop(), null), (x: unknown) => x);
  expect(e).toBeInstanceOf(StartRefused);
  return (e as StartRefused).reason;
};

describe('boot refusals (M1, M2, M3, L4)', () => {
  it('starts with a complete live configuration', async () => {
    const b = await boot(liveEnv(), { log: quiet, walletRpc: walletRpc() });
    expect(b.relayer.config.gasIndexedFee).toBe(true);
    b.stop();
  });

  it('M3: public live mode without (or with a malformed) RELAYER_CLIENT_IP_HEADER', async () => {
    expect(await refusal(liveEnv({ RELAYER_CLIENT_IP_HEADER: undefined }))).toBe('client_ip_header_required');
    expect(await refusal(liveEnv({ RELAYER_CLIENT_IP_HEADER: 'x real ip' }))).toBe('bad_env');
    const b = await boot(liveEnv({ RELAYER_CLIENT_IP_HEADER: undefined, RELAYER_PUBLIC_JOBS: 'false', RELAYER_AUTH_TOKEN_HASHES: JSON.stringify([{ hash: 'a'.repeat(64), pools: [POOL], action: 'withdraw', expiresAt: 4_000_000_000 }]) }), { log: quiet, walletRpc: walletRpc() });
    b.stop();
  });

  it('M2: every relayed pool needs a fee asset, USD pools a price', async () => {
    expect(await refusal(liveEnv({ RELAYER_POOL_ASSETS: JSON.stringify({ [POOL]: 'eth' }) }))).toBe('pool_asset_unknown');
    expect(await refusal(liveEnv({ RELAYER_ETH_USD_PRICE: undefined }))).toBe('eth_usd_price_required');
    expect(await refusal(liveEnv({ RELAYER_POOL_ASSETS: JSON.stringify({ [POOL]: 'btc', [POOL_USD]: 'usd:6' }) }))).toBe('bad_env');
    expect(parseUsdPrice('4500.25')).toBe(4_500_250_000n);
    expect(() => parseUsdPrice('0')).toThrow(StartRefused);
    expect(() => parseUsdPrice('1e3')).toThrow(StartRefused);
    expect(parsePoolAssets(JSON.stringify({ [POOL]: 'usd:18' }), [POOL])).toEqual({ [POOL.toLowerCase()]: { kind: 'usd', decimals: 18 } });
  });

  it('M2: deployment keys privacyPoolEth / privacyPoolUsdg give the fee assets; shieldedSwapAdapter is a swap adapter', async () => {
    const f = `${process.env.TMPDIR ?? '/tmp'}/relay-rt4-dep-${Date.now()}-${Math.random()}.json`;
    writeFileSync(f, JSON.stringify({ contracts: { privacyPoolEth: POOL, privacyPoolUsdg: POOL_USD, shieldedSwapAdapter: SWAP } }));
    const b = await boot(liveEnv({ RELAYER_POOL_ALLOWLIST: undefined, RELAYER_POOL_ASSETS: undefined, RELAYER_DEPLOYMENT_FILE: f }), { log: quiet, walletRpc: walletRpc() });
    expect(b.relayer.config.swapAdapters).toEqual([SWAP.toLowerCase()]);
    expect((await b.relayer.quote(POOL_USD)).networkFee).not.toBeNull();
    b.stop();
    expect(resolveAllowlists({ RELAYER_SWAP_ADAPTERS: SEND }).swapAdapters).toEqual([SEND]);
    expect(resolveAllowlists({ RELAYER_SWAP_ADAPTERS: SEND }).adapters).toEqual([SEND]);
  });

  it('M1: the ASP postman needs its own key unless sharing is opted into', async () => {
    const asp = { RELAYER_ASP: 'true', RELAYER_ASP_START_BLOCK: '0' };
    expect(await refusal(liveEnv(asp))).toBe('asp_key_required');
    expect(await refusal(liveEnv({ ...asp, RELAYER_ASP_KEY: KEY_A }))).toBe('asp_key_shared');
    const sep = await boot(liveEnv({ ...asp, RELAYER_ASP_KEY: KEY_B }), { log: quiet, walletRpc: walletRpc() });
    expect(sep.postman).toBe(privateKeyToAccount(KEY_B).address);
    expect(sep.postman).not.toBe(sep.signer);
    sep.stop();
    const shared = await boot(liveEnv({ ...asp, RELAYER_ASP_SHARE_SIGNER: 'true' }), { log: quiet, walletRpc: walletRpc() });
    expect(shared.postman).toBe(shared.signer);
    shared.stop();
  });

  it('L4: live mode refuses the published anvil/hardhat keys (signer and postman)', async () => {
    const dev1 = privateKeyToAccount(DEV_KEY_1).address;
    expect(await refusal(liveEnv({ RELAYER_SIGNER_KEY: DEV_KEY_1, RELAYER_PROCESSOR: dev1, RELAYER_FEE_RECIPIENT: dev1 }))).toBe('dev_key');
    // The local-test escape hatch only works against a loopback RPC.
    expect(await refusal(liveEnv({ RELAYER_SIGNER_KEY: DEV_KEY_1, RELAYER_PROCESSOR: dev1, RELAYER_ALLOW_DEV_KEYS: 'true', RELAYER_RPC_URL: 'https://rpc.example.org' }))).toBe('dev_key');
    expect(await refusal(liveEnv({ RELAYER_ASP: 'true', RELAYER_ASP_START_BLOCK: '0', RELAYER_ASP_KEY: DEV_KEY_1 }))).toBe('dev_key');
    const ok = await boot(liveEnv({ RELAYER_SIGNER_KEY: DEV_KEY_1, RELAYER_PROCESSOR: dev1, RELAYER_ALLOW_DEV_KEYS: 'true' }), { log: quiet, walletRpc: walletRpc() });
    ok.stop();
  });

  it('L4: the list is exactly the 20 accounts of the "test … junk" mnemonic', () => {
    const derived = Array.from({ length: 20 }, (_, i) => mnemonicToAccount('test test test test test test test test test test test junk', { addressIndex: i }).address);
    expect([...WELL_KNOWN_DEV_ADDRESSES]).toEqual(derived);
    expect(isWellKnownDevAddress(derived[19]!.toLowerCase())).toBe(true);
    expect(isWellKnownDevAddress(ADDR_A)).toBe(false);
  });
});

describe('wallet: non-blocking receipt (reconciliation)', () => {
  it('receiptOf books the actual cost; a missing receipt is null', async () => {
    const rpc = walletRpc();
    const w = createWallet(rpc, KEY_A, { chainId: 4663, maxGasPriceWei: 10n ** 9n, maxSpendPerHourWei: 10n ** 18n, maxGasPerTx: 5_000_000n });
    const h = await w.sendTx({ to: POOL, data: '0x' });
    expect(w.spentLastHour()).toBe(480_000n * 40_000_000n);
    expect(await w.receiptOf(h)).toMatchObject({ status: 'reverted', blockNumber: 3n });
    expect(w.spentLastHour()).toBe(100_000n * 20_000_000n);
    const none = createWallet({ ...rpc, getTransactionReceipt: async () => { throw new Error('not found'); } }, KEY_A, { chainId: 4663, maxGasPriceWei: 10n ** 9n, maxSpendPerHourWei: 10n ** 18n, maxGasPerTx: 5_000_000n });
    expect(await none.receiptOf(h)).toBeNull();
  });
});
