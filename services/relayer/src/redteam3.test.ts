/**
 * Red team round 3 (2026-12-15), track C: relay live mode. Synthetic addresses and anvil's public dev keys only; no
 * network (injected chain / RPC fakes).
 */
import { describe, expect, it } from 'vitest';
import { getAddress, type Hex } from 'viem';
import { boot, StartRefused } from './boot.ts';
import { computeContext } from './context.ts';
import { createRelayer, RelayError, type RelayerConfig } from './relayer.ts';
import { createLogger } from './log.ts';
import { memoryStore } from './store.ts';
import type { RelayerChain } from './chain.ts';
import { createWallet, type WalletRpc } from './wallet.ts';
import { viemAspChain } from './asp.ts';

// anvil dev account #1 (public test key, never funded anywhere real)
const DEV_KEY_1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const PROCESSOR = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const POOL_ETH = getAddress('0x00000000000000000000000000000000000a0011');
const POOL_USDG = getAddress('0x00000000000000000000000000000000000a0012');
const ADAPTER = getAddress('0x00000000000000000000000000000000000a0021');
const RECIPIENT = getAddress('0x00000000000000000000000000000000000c0005');
const SCOPE = 777n;
const ASP_ROOT = 4242n;
const NOW = 1_800_000_000_000;
const quiet = createLogger(() => undefined);

function walletRpc(over: Partial<WalletRpc> = {}) {
  const sent: Hex[] = [];
  const rpc: WalletRpc = {
    getChainId: async () => 4663,
    getBalance: async () => 10n ** 18n,
    getTransactionCount: async () => 0,
    estimateGas: async () => 400_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 40_000_000n, maxPriorityFeePerGas: 0n }),
    getBlock: async () => ({ baseFeePerGas: 20_000_000n }),
    sendRawTransaction: async ({ serializedTransaction }) => (sent.push(serializedTransaction), `0x${sent.length.toString(16).padStart(64, '0')}`),
    waitForTransactionReceipt: async () => ({ status: 'success', gasUsed: 300_000n, effectiveGasPrice: 20_000_000n, blockNumber: 1n }),
    ...over,
  };
  return { rpc, sent };
}

const liveEnv = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  RELAYER_MODE: 'live',
  RELAYER_CHAIN_ID: '4663',
  RELAYER_RPC_URL: 'http://127.0.0.1:1', // never contacted: the wallet RPC is injected and ASP is off
  RELAYER_SIGNER_KEY: DEV_KEY_1,
  RELAYER_PROCESSOR: PROCESSOR,
  RELAYER_FEE_RECIPIENT: PROCESSOR,
  RELAYER_POOL_ALLOWLIST: `${POOL_ETH},${POOL_USDG}`,
  RELAYER_PUBLIC_JOBS: 'true',
  RELAYER_CLIENT_IP_HEADER: 'x-real-ip',
  RELAYER_POOL_ASSETS: JSON.stringify({ [POOL_ETH]: 'eth', [POOL_USDG]: 'usd:6' }),
  RELAYER_ETH_USD_PRICE: '3000', // network fee for the quote gas: 86,400 USDG units, below the 100,000 floor
  RELAYER_ALLOW_DEV_KEYS: 'true', // loopback RPC only (L4)
  ...over,
});

describe('RT3-REL-01: a public live relay must charge a fee in each pool asset', () => {
  it('refuses to start with the shipped RELAYER_MIN_FEE=0 (anyone could make it pay gas for free)', async () => {
    const err = await boot(liveEnv({ RELAYER_MIN_FEE: '0' }), { log: quiet, walletRpc: walletRpc().rpc }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StartRefused);
    expect((err as StartRefused).reason).toBe('fee_required');
  });

  it('refuses one global fee for pools of different assets (wei for ETH is dust in USDG units, and back)', async () => {
    const err = await boot(liveEnv({ RELAYER_MIN_FEE: '30000000000000' }), { log: quiet, walletRpc: walletRpc().rpc }).catch((e: unknown) => e);
    expect((err as StartRefused).reason).toBe('fee_required');
    const partial = await boot(liveEnv({ RELAYER_MIN_FEES: JSON.stringify({ [POOL_ETH]: '30000000000000' }) }), { log: quiet, walletRpc: walletRpc().rpc }).catch((e: unknown) => e);
    expect((partial as StartRefused).reason).toBe('fee_required');
    expect((partial as StartRefused).details.pools).toContain(POOL_USDG);
    for (const bad of ['{"0x1":"1"}', `{"${POOL_ETH}":"-1","${POOL_USDG}":"1"}`, `{"${POOL_ETH}":"0","${POOL_USDG}":"1"}`, '[]', 'nope']) {
      const e = await boot(liveEnv({ RELAYER_MIN_FEES: bad }), { log: quiet, walletRpc: walletRpc().rpc }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(StartRefused);
    }
  });

  it('per-pool fees: quotes and jobs use the fee of their own pool', async () => {
    const b = await boot(liveEnv({ RELAYER_MIN_FEES: JSON.stringify({ [POOL_ETH.toLowerCase()]: '30000000000000', [POOL_USDG]: '100000' }) }), { log: quiet, walletRpc: walletRpc().rpc });
    try {
      expect((await b.relayer.quote(POOL_ETH)).minFee).toBe('30000000000000');
      expect((await b.relayer.quote(POOL_USDG)).minFee).toBe('100000');
      const scope = b.relayer.publicScope('ip');
      const job = (pool: `0x${string}`, fee: bigint) => {
        const w = { processor: PROCESSOR, recipient: RECIPIENT, feeRecipient: PROCESSOR, relayFee: fee, data: '0x' as Hex };
        return { chainId: 4663, pool, withdrawal: { ...w, relayFee: fee.toString() }, proof: Array.from({ length: 24 }, (_, i) => String(i + 1)), publicSignals: ['1', '5', '10000000000000000', '3', '4', computeContext(4663, pool, SCOPE, w).toString()] };
      };
      // 100000 is the USDG fee; in the ETH pool it is 0.0000000000001 ETH and must be refused there.
      await expect(b.relayer.submitJob(job(POOL_ETH, 100000n), scope, null, 'r')).rejects.toMatchObject({ code: 'fee_below_quote' });
    } finally {
      b.stop();
    }
  });

  it('token-only (non-public) relays may still run without a fee', async () => {
    const b = await boot(liveEnv({ RELAYER_PUBLIC_JOBS: 'false', RELAYER_AUTH_TOKEN_HASHES: JSON.stringify([{ hash: 'a'.repeat(64), pools: [POOL_ETH], action: 'withdraw', expiresAt: 4_000_000_000 }]) }), { log: quiet, walletRpc: walletRpc().rpc });
    b.stop();
  });
});

function body(o: { nullifier?: bigint; data?: Hex } = {}) {
  const w = { processor: PROCESSOR, recipient: o.data ? ADAPTER : RECIPIENT, feeRecipient: PROCESSOR, relayFee: 0n, data: o.data ?? ('0x' as Hex) };
  const ctx = computeContext(4663, POOL_ETH, SCOPE, w);
  return {
    chainId: 4663,
    pool: POOL_ETH,
    withdrawal: { ...w, relayFee: '0' },
    proof: Array.from({ length: 24 }, (_, i) => String(i + 1)),
    publicSignals: ['1', (o.nullifier ?? 5n).toString(), '1000', '3', ASP_ROOT.toString(), ctx.toString()],
  };
}

describe('RT3-REL-02: a job that passes simulation but reverts on chain cannot be replayed in a loop', () => {
  // A shielded swap whose deadline is the current block time (or a minAmountOut at the current price) passes eth_call
  // and reverts once mined a block later. The note stays unspent, so the same proof could be sent again and again:
  // the relay pays gas every time and the caller pays nothing (the fee is only paid on success).
  function setup(over: Partial<RelayerConfig> = {}) {
    let t = NOW;
    let sends = 0;
    const chain: RelayerChain = {
      chainId: async () => 4663,
      isAnvil: async () => false,
      poolScope: async () => SCOPE,
      isSpent: async () => false,
      simulate: async () => ({ ok: true }),
      send: async () => (sends++, `0x${'ab'.repeat(32)}`),
      waitForReceipt: async () => ({ status: 'reverted', gasUsed: 450_000n, effectiveGasPrice: 20_000_000n, blockNumber: 1n }),
      aspRoot: async () => ASP_ROOT,
    };
    const relayer = createRelayer(
      { poolAllowlist: [POOL_ETH], processor: PROCESSOR, feeRecipient: PROCESSOR, minFee: 0n, tokens: [], actionAdapters: [ADAPTER], mode: 'live', chainId: 4663, publicJobs: true, now: () => t, ...over },
      chain,
      memoryStore(),
      quiet,
    );
    return { relayer, sends: () => sends, advance: (ms: number) => void (t += ms) };
  }
  const action = body({ data: '0x1234' });

  it('the same nullifier is refused for a cooldown after an on-chain revert', async () => {
    const s = setup();
    const scope = s.relayer.publicScope('attacker');
    await expect(s.relayer.submitJob(action, scope, null, 'r1')).rejects.toMatchObject({ code: 'tx_reverted' });
    for (let i = 0; i < 5; i++) await expect(s.relayer.submitJob(action, scope, null, 'r')).rejects.toMatchObject({ code: 'recently_reverted', status: 409 });
    expect(s.sends()).toBe(1);
    s.advance(10 * 60_000);
    await expect(s.relayer.submitJob(action, scope, null, 'r2')).rejects.toMatchObject({ code: 'tx_reverted' });
    expect(s.sends()).toBe(2);
  });

  it('the job is refused with tx_reverted', async () => {
    const s = setup();
    const err = (await s.relayer.submitJob(action, s.relayer.publicScope('x'), null, 'r').catch((e: unknown) => e)) as RelayError;
    expect(err.code).toBe('tx_reverted');
  });
});

describe('RT3-REL-03: job traffic cannot use up the ASP postman budget (when the key is shared by opt-in)', () => {
  it('ASP root publication has its own hourly budget on the shared wallet', async () => {
    const f = walletRpc();
    // Cap = 3 job transactions' worst case (400k * 1.2 * 0.04 gwei = 1.92e13 wei each).
    const w = createWallet(f.rpc, DEV_KEY_1, { chainId: 4663, maxGasPriceWei: 1_000_000_000n, maxSpendPerHourWei: 6n * 10n ** 13n, maxGasPerTx: 5_000_000n });
    for (let i = 0; i < 3; i++) await w.sendTx({ to: POOL_ETH, data: '0x' });
    await expect(w.sendTx({ to: POOL_ETH, data: '0x' })).rejects.toMatchObject({ code: 'spend_cap_reached' });
    // The postman shares the key (RELAYER_ASP_SHARE_SIGNER=true): its setAspRoot must still go out.
    const asp = viemAspChain({} as never, w);
    await expect(asp.publish(POOL_ETH, 1n, `0x${'00'.repeat(32)}`)).resolves.toMatch(/^0x/);
    expect(f.sent).toHaveLength(4);
    // ...and the ASP budget is capped on its own (each receipt books the actual 300k * 0.02 gwei = 6e12 wei).
    let n = 1;
    let refused: unknown = null;
    while (!refused && n < 20) await asp.publish(POOL_ETH, 1n, `0x${'00'.repeat(32)}`).then(() => n++, (e: unknown) => void (refused = e));
    expect(refused).toMatchObject({ code: 'spend_cap_reached' });
    expect(n).toBeLessThanOrEqual(10);
    // Jobs are still refused (their budget did not change).
    await expect(w.sendTx({ to: POOL_ETH, data: '0x' })).rejects.toMatchObject({ code: 'spend_cap_reached' });
  });
});
