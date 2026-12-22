import { describe, expect, it } from 'vitest';
import { createPublicClient, custom, encodeAbiParameters, type PublicClient } from 'viem';
import { BASE_MAINNET, chainCheckedTransport, toViemChain, type ReadClient } from '@omega/chain';
import { combineNetworkBalances, effectiveView, offeredViews, viewChainIds, webNetworks } from './multichain.ts';
import { OP_STACK_GAS_PRICE_ORACLE as BASE_GAS_PRICE_ORACLE } from '@omega/chain';

const ME = '0x00000000000000000000000000000000000a11ce' as const;
const BOB = '0x000000000000000000000000000000000000b0b0' as const;
const ETH = 10n ** 18n;

/** A fake Base RPC: synthetic numbers, never a network. `chainId` lets a test pretend to be the wrong chain. */
function fakeBase(o: { balance?: bigint; chainId?: number; fail?: boolean; revert?: boolean; code?: string } = {}): ReadClient & { calls: string[] } {
  const calls: string[] = [];
  const hex = (n: bigint | number) => `0x${n.toString(16)}`;
  const transport = custom({
    async request({ method, params }: { method: string; params?: unknown[] }) {
      calls.push(method);
      if (o.fail) throw new Error('HTTP request failed: fetch failed');
      switch (method) {
        case 'eth_chainId':
          return hex(o.chainId ?? 8453);
        case 'eth_getBalance':
          return hex(o.balance ?? ETH);
        case 'eth_blockNumber':
          return hex(40_000_000);
        case 'eth_getCode':
          return o.code ?? '0x';
        case 'eth_gasPrice':
          return hex(5_000_000n);
        case 'eth_maxPriorityFeePerGas':
          return hex(1_000_000n);
        case 'eth_feeHistory':
          return { oldestBlock: hex(39_999_997), baseFeePerGas: [hex(2_000_000n), hex(2_000_000n), hex(2_000_000n), hex(2_000_000n), hex(2_000_000n)], gasUsedRatio: [0.5, 0.5, 0.5, 0.5], reward: [[hex(1_000_000n)], [hex(1_000_000n)], [hex(1_000_000n)], [hex(1_000_000n)]] };
        case 'eth_getBlockByNumber':
          return { number: hex(40_000_000), baseFeePerGas: hex(2_000_000n), timestamp: hex(1_797_800_000), hash: '0x' + '11'.repeat(32), transactions: [], gasLimit: hex(30_000_000), gasUsed: '0x0', parentHash: '0x' + '22'.repeat(32), logsBloom: '0x' + '00'.repeat(256), miner: ME, extraData: '0x', difficulty: '0x0', totalDifficulty: '0x0', size: '0x0', nonce: '0x0000000000000000', receiptsRoot: '0x' + '33'.repeat(32), sha3Uncles: '0x' + '44'.repeat(32), stateRoot: '0x' + '55'.repeat(32), transactionsRoot: '0x' + '66'.repeat(32), uncles: [], mixHash: '0x' + '77'.repeat(32) };
        case 'eth_getTransactionCount':
          return '0x3';
        case 'eth_estimateGas':
          if (o.revert) throw Object.assign(new Error('execution reverted'), { code: 3 });
          return hex(21_000);
        case 'eth_call': {
          const tx = (params?.[0] ?? {}) as { to?: string };
          if (tx.to?.toLowerCase() === BASE_GAS_PRICE_ORACLE.toLowerCase()) return encodeAbiParameters([{ type: 'uint256' }], [7_000_000_000n]);
          if (o.revert) throw Object.assign(new Error('execution reverted'), { code: 3 });
          return '0x';
        }
        default:
          throw new Error(`unexpected ${method}`);
      }
    },
  });
  const client = createPublicClient({ chain: toViemChain(BASE_MAINNET), transport: chainCheckedTransport(transport, 8453) }) as PublicClient;
  return { chain: BASE_MAINNET, client, provider: 'fake-base', calls };
}

describe('network views', () => {
  it('local and production builds offer Base and Arbitrum One (core deployed) and keep a saved Base view', () => {
    expect(webNetworks('production').map((n) => n.chainId)).toEqual([4663, 8453, 42161]);
    expect(effectiveView('all', 'production')).toBe('all');
    expect(effectiveView('base', 'production')).toBe('base');
    expect(effectiveView('all', 'local')).toBe('all');
    expect(viewChainIds('robinhood', 4663)).toEqual([4663]); // Robinhood view reads Robinhood only (no Base request)
    expect(viewChainIds('all', 4663, 'production')).toEqual([4663, 8453, 42161]);
    expect(offeredViews('production')).toEqual(['robinhood', 'base', 'arbitrum', 'all']);
    expect(effectiveView('arbitrum', 'production')).toBe('arbitrum');
  });

  it('local builds also offer OP Mainnet, Unichain and Ethereum read-only; production does not until their core is deployed', () => {
    expect(webNetworks('local').map((n) => n.chainId)).toEqual([4663, 8453, 42161, 10, 130, 1]);
    expect(offeredViews('local')).toEqual(['robinhood', 'base', 'arbitrum', 'optimism', 'unichain', 'ethereum', 'all']);
    expect(viewChainIds('all', 4663, 'local')).toEqual([4663, 8453, 42161, 10, 130, 1]);
    expect(viewChainIds('unichain', 4663)).toEqual([130]);
    expect(viewChainIds('arbitrum', 4663)).toEqual([42161]);
    expect(viewChainIds('optimism', 4663)).toEqual([10]);
    expect(viewChainIds('ethereum', 4663)).toEqual([1]);
    for (const v of ['optimism', 'unichain', 'ethereum'] as const) {
      expect(effectiveView(v, 'local')).toBe(v);
      expect(effectiveView(v, 'production')).toBe('robinhood'); // a saved local-only view falls back in production
    }
  });
});

describe('balances across networks (A, D)', () => {
  const now = 1_000_000;
  it('shows each network and one current total when every read is current', () => {
    const t = combineNetworkBalances([{ chainId: 4663, status: 'success', raw: 2n * ETH, updatedAt: now - 1000 }, { chainId: 8453, status: 'success', raw: ETH / 2n, updatedAt: now - 2000 }], now);
    expect(t.rows.map((r) => [r.name, r.state])).toEqual([['Robinhood Chain', 'current'], ['Base', 'current']]);
    expect(t.total).toBe(2n * ETH + ETH / 2n);
    expect(t.complete).toBe(true);
  });
  it('leaves an unreachable network out of the total and says so, keeping the last balance only as history', () => {
    const t = combineNetworkBalances([{ chainId: 4663, status: 'success', raw: 2n * ETH, updatedAt: now }, { chainId: 8453, status: 'error', raw: ETH, updatedAt: now - 60_000, error: 'fetch failed' }], now);
    expect(t.rows[1]).toMatchObject({ state: 'unavailable', raw: ETH, updatedAt: now - 60_000 });
    expect(t.total).toBe(2n * ETH);
    expect(t.complete).toBe(false);
    expect(t.missing).toEqual(['Base']);
  });
  it('marks an old read stale instead of presenting it as current', () => {
    const t = combineNetworkBalances([{ chainId: 4663, status: 'success', raw: ETH, updatedAt: now - 300_000 }], now);
    expect(t.rows[0]!.state).toBe('stale');
    expect(t.complete).toBe(false);
    expect(t.outdated).toEqual(['Robinhood Chain']);
  });
  it('a loading network is not counted as zero', () => {
    const t = combineNetworkBalances([{ chainId: 4663, status: 'success', raw: ETH, updatedAt: now }, { chainId: 8453, status: 'loading' }], now);
    expect(t.complete).toBe(false);
    expect(t.missing).toEqual(['Base']);
  });
});

describe('Base fees include the Ethereum data fee (OP Stack)', () => {
  it('adds the GasPriceOracle data fee to a Base send fee', async () => {
    const { sendFee } = await import('./send.ts');
    const rc = fakeBase();
    const fee = await sendFee(rc, ME, { chainId: 8453, to: BOB, data: '0x', value: 1n });
    const { estimateFees } = await import('@omega/chain');
    const gasPart = ((21_000n * 12n) / 10n) * (await estimateFees(rc)).maxFeePerGas;
    expect(fee).toBe(gasPart + (7_000_000_000n * 12n) / 10n);
  });
  it('refuses an RPC that answers for another chain (pinned chain identity)', async () => {
    const { sendFee } = await import('./send.ts');
    await expect(sendFee(fakeBase({ chainId: 1 }), ME, { chainId: 8453, to: BOB, data: '0x', value: 1n })).rejects.toThrow(/expected 8453/);
  });
});

describe('Base tokens', () => {
  it('lists ETH, USDC (Circle) and WETH (predeploy) on Base, and no $OMEGA', async () => {
    const { tokensFor } = await import('./tokens.ts');
    expect(tokensFor(8453).map((t) => `${t.symbol}:${t.address}`)).toEqual(['ETH:native', 'USDC:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'WETH:0x4200000000000000000000000000000000000006']);
    expect(tokensFor(8453).some((t) => /omega/i.test(t.symbol))).toBe(false);
  });

  it('lists ETH, USDC (Circle) and WETH on Arbitrum One, OP Mainnet and Ethereum, and no $OMEGA', async () => {
    const { tokensFor } = await import('./tokens.ts');
    expect(tokensFor(42161).map((t) => `${t.symbol}:${t.address}`)).toEqual(['ETH:native', 'USDC:0xaf88d065e77c8cc2239327c5edb3a432268e5831', 'WETH:0x82af49447d8a07e3bd95bd0d56f35241523fbab1']);
    expect(tokensFor(10).map((t) => `${t.symbol}:${t.address}`)).toEqual(['ETH:native', 'USDC:0x0b2c639c533813f4aa9d7837caf62653d097ff85', 'WETH:0x4200000000000000000000000000000000000006']);
    expect(tokensFor(1).map((t) => `${t.symbol}:${t.address}`)).toEqual(['ETH:native', 'USDC:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 'WETH:0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2']);
    for (const id of [42161, 10, 1]) expect(tokensFor(id).some((t) => /omega/i.test(t.symbol))).toBe(false);
  });
});
