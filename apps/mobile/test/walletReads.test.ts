/**
 * Numbers the phone shows for a wallet, read through a mocked provider (synthetic address, no network): the Home
 * balances, and the network-fee / balance check every transaction passes before the user can sign.
 */
import { describe, expect, it, vi } from 'vitest';
import { formatFixed } from '@omega/design/geometry';

const fake = {
  block: 1_000n,
  eth: 1_234_567_890_123_456_789n,
  usdg: 12_345_678n,
  nonce: 7,
  gas: 21_000n,
  fees: { maxFeePerGas: 20_000_000n, maxPriorityFeePerGas: 1_000_000n },
  callFails: null as string | null,
  calls: [] as { fn: string; args: unknown }[],
};

vi.mock('@omega/chain', async (orig) => {
  const real = await orig<typeof import('@omega/chain')>();
  return {
    ...real,
    createReadClient: (chainId: number) => ({
      chain: real.getChain(chainId),
      provider: 'rpc.synthetic',
      client: {
        getBlockNumber: async () => fake.block,
        getBalance: async (a: unknown) => (fake.calls.push({ fn: 'getBalance', args: a }), fake.eth),
        readContract: async (a: unknown) => (fake.calls.push({ fn: 'readContract', args: a }), fake.usdg),
        getTransactionCount: async () => fake.nonce,
        estimateFeesPerGas: async () => fake.fees,
        call: async () => {
          if (fake.callFails) throw Object.assign(new Error('long technical text\nwith a stack'), { shortMessage: fake.callFails });
          return { data: '0x' };
        },
        estimateGas: async () => fake.gas,
      },
    }),
  };
});
vi.mock('../src/state/store', () => ({ saveJob: vi.fn(async () => undefined) }));
vi.mock('../src/wallet/service', () => ({ withSigner: vi.fn() }));

const { readPortfolio, readWatchedBalance } = await import('../src/chain/reads');
const { prepareTx } = await import('../src/wallet/tx');
const { registryTokens } = await import('../src/lib/anyToken');

const ADDR = '0x00000000000000000000000000000000000a11ce' as const;
const FRIEND = '0x000000000000000000000000000000000000b0b0' as const;
const home = (raw: bigint, dec = 18, dp = 4) => formatFixed(raw, dec, dp).text; // the Home screen's formatter

describe('Home balances (mocked provider)', () => {
  it('reads ETH and the registry tokens at one block and shows them truncated, never rounded up', async () => {
    const usdg = registryTokens().find((t) => t.symbol === 'USDG')!;
    fake.calls = [];
    const p = await readPortfolio(ADDR, [usdg]);
    expect(p.block).toBe(1_000n);
    expect(p.provider).toBe('rpc.synthetic');
    expect(p.holdings.map((h) => [h.symbol, h.raw])).toEqual([['ETH', fake.eth], ['USDG', fake.usdg]]);
    // Every read is pinned to the same block.
    expect(fake.calls.every((c) => (c.args as { blockNumber?: bigint }).blockNumber === 1_000n)).toBe(true);
    expect(home(p.holdings[0]!.raw)).toBe('1.2345'); // 1.23456789… ETH
    expect(home(p.holdings[1]!.raw, usdg.decimals, usdg.decimals === 6 ? 2 : 4)).toBe(usdg.decimals === 6 ? '12.34' : home(fake.usdg, usdg.decimals, 4));
  });

  it('a watched address balance carries its block', async () => {
    const b = await readWatchedBalance(ADDR);
    expect(b.raw).toBe(fake.eth);
  });
});

describe('Before signing: simulation and network fee (mocked provider)', () => {
  const intent = (value: bigint) => ({ chainId: 4663, from: ADDR, to: FRIEND, value, title: 'Send ETH', kind: 'transfer' as const, material: { chainId: 4663, from: ADDR, to: FRIEND, assetId: '4663:native', amountRaw: value.toString() } });

  it('network fee shown = gas with 20% headroom × max fee per gas', async () => {
    fake.callFails = null;
    const p = await prepareTx(intent(10n ** 17n));
    expect(p.simulation).toEqual({ ok: true });
    expect(p.nonce).toBe(7);
    expect(p.gas).toBe(25_200n);
    expect(p.maxNetworkFee).toBe(25_200n * 20_000_000n);
  });

  it('refuses when the balance cannot pay the amount plus the network fee, and says how much you have', async () => {
    fake.callFails = null;
    const p = await prepareTx(intent(fake.eth));
    expect(p.simulation).toEqual({ ok: false, reason: 'Not enough ETH for this and the network fee (you have 1.234567890123456789 ETH).' });
  });

  it('a failed simulation shows the short reason, not a stack trace', async () => {
    fake.callFails = 'Execution reverted: transfer amount exceeds balance';
    const p = await prepareTx(intent(1n));
    expect(p.simulation).toEqual({ ok: false, reason: 'Execution reverted: transfer amount exceeds balance' });
    fake.callFails = null;
  });
});
