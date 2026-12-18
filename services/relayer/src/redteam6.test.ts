/**
 * Red team round 6 (2026-12-17): the revert budget under concurrency (RT6-REL-01). Synthetic addresses and keys only;
 * no network (injected chain fake).
 */
import { describe, expect, it } from 'vitest';
import { getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { computeContext } from './context.ts';
import { createRelayer, type RelayerConfig } from './relayer.ts';
import { createLogger } from './log.ts';
import { memoryStore } from './store.ts';
import type { RelayerChain } from './chain.ts';
import type { Receipt } from './wallet.ts';

const KEY_A = `0x${'1'.repeat(64)}` as Hex; // synthetic, not a dev key
const ADDR_A = privateKeyToAccount(KEY_A).address;
const POOL = getAddress('0x00000000000000000000000000000000000a0011');
const RECIPIENT = getAddress('0x00000000000000000000000000000000000c0005');
const SCOPE = 777n;
const ASP_ROOT = 4242n;
const NOW = 1_800_000_000_000;

function job(nullifier: bigint) {
  const w = { processor: ADDR_A, recipient: RECIPIENT, feeRecipient: ADDR_A, relayFee: 10n ** 15n, data: '0x' as Hex };
  return {
    chainId: 4663,
    pool: POOL,
    withdrawal: { ...w, relayFee: w.relayFee.toString() },
    proof: Array.from({ length: 24 }, (_, i) => String(i + 1)),
    publicSignals: ['1', nullifier.toString(), (10n ** 18n).toString(), '3', ASP_ROOT.toString(), computeContext(4663, POOL, SCOPE, w).toString()],
  };
}

function setup(over: Partial<RelayerConfig> = {}, chainOver: Partial<RelayerChain> = {}) {
  let t = NOW;
  const sent: Hex[] = [];
  const receipts: ((r: Receipt) => void)[] = [];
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
    // Receipts arrive only when the test releases them (the window a concurrent attacker uses).
    waitForReceipt: () => new Promise<Receipt>((ok) => receipts.push(ok)),
    aspRoot: async () => ASP_ROOT,
    ...chainOver,
  };
  const relayer = createRelayer(
    { poolAllowlist: [POOL], processor: ADDR_A, feeRecipient: ADDR_A, minFee: 0n, tokens: [], mode: 'live', chainId: 4663, publicJobs: true, now: () => t, ...over },
    chain,
    memoryStore(),
    createLogger(() => undefined),
  );
  const revertAll = () => receipts.splice(0).forEach((r) => r({ status: 'reverted', gasUsed: 1n, effectiveGasPrice: 1n, blockNumber: 1n }));
  return { relayer, sent, revertAll, advance: (ms: number) => void (t += ms) };
}

describe('RT6-REL-01 revert budget vs concurrent jobs', () => {
  it('ten doomed jobs sent at once by one caller: at most maxRevertsPerHour reach the chain (was: all ten)', async () => {
    const s = setup();
    const scope = s.relayer.publicScope('ip-1');
    const all = Array.from({ length: 10 }, (_, i) => s.relayer.submitJob(job(BigInt(100 + i)), scope, null, 'r', 'ip-1').catch((e: { code: string }) => e.code));
    await new Promise((r) => setTimeout(r, 20));
    s.revertAll();
    const codes = await Promise.all(all);
    expect(codes.filter((c) => c === 'tx_reverted')).toHaveLength(2);
    expect(codes.filter((c) => c === 'jobs_in_flight')).toHaveLength(8);
    expect(s.sent).toHaveLength(2);
    // Budget spent: refused before any RPC work for the rest of the hour.
    await expect(s.relayer.submitJob(job(200n), scope, null, 'r', 'ip-1')).rejects.toMatchObject({ code: 'revert_budget' });
  });

  it('the slot is freed when a job ends any other way (success, refusal, send failure)', async () => {
    let fail = true;
    const s = setup({}, {
      simulate: async () => (fail ? { ok: false as const, reason: 'revert' } : { ok: true as const }),
      waitForReceipt: async () => ({ status: 'success', gasUsed: 1n, effectiveGasPrice: 1n, blockNumber: 1n }),
    });
    const scope = s.relayer.publicScope('ip-1');
    for (let i = 0; i < 5; i++) await expect(s.relayer.submitJob(job(BigInt(i)), scope, null, 'r', 'ip-1')).rejects.toMatchObject({ code: 'simulation_failed' });
    fail = false;
    for (let i = 10; i < 15; i++) await expect(s.relayer.submitJob(job(BigInt(i)), scope, null, 'r', 'ip-1')).resolves.toMatchObject({ receipt: 'success' });
  });

  it('a pending receipt holds its slot until reconciled, or at most pendingHoldMs (a dropped tx cannot lock a caller out)', async () => {
    const s = setup({ pendingHoldMs: 60_000 }, { waitForReceipt: async () => { throw new Error('timeout'); }, receiptOf: async () => null });
    const scope = s.relayer.publicScope('ip-1');
    await s.relayer.submitJob(job(1n), scope, null, 'r', 'ip-1');
    await s.relayer.submitJob(job(2n), scope, null, 'r', 'ip-1');
    await expect(s.relayer.submitJob(job(3n), scope, null, 'r', 'ip-1')).rejects.toMatchObject({ code: 'jobs_in_flight' });
    s.advance(60_001);
    await expect(s.relayer.submitJob(job(3n), scope, null, 'r', 'ip-1')).resolves.toMatchObject({ receipt: 'pending' });
  });

  it('without receipt lookups (anvil fire-and-forget) nothing is held', async () => {
    const s = setup({}, { waitForReceipt: undefined, receiptOf: undefined });
    const scope = s.relayer.publicScope('ip-1');
    for (let i = 0; i < 5; i++) await expect(s.relayer.submitJob(job(BigInt(i)), scope, null, 'r', 'ip-1')).resolves.toMatchObject({ status: 'submitted' });
  });
});
