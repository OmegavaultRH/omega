import { describe, expect, it } from 'vitest';
import { acceptOmegaStablecoins, chainOfNetwork, TOKENS, toV1, usdcOnArbitrum, usdcOnOptimism, usdcOnUnichain } from './requirements.ts';

const PAY_TO = '0x6666666666666666666666666666666666666666';

describe('USDC on Arbitrum One and OP Mainnet', () => {
  it('builds signed-authorization requirements with the on-chain EIP-712 domain', () => {
    expect(usdcOnArbitrum({ payTo: PAY_TO, price: '0.01' })).toEqual({ scheme: 'exact', network: 'eip155:42161', amount: '10000', asset: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { name: 'USD Coin', version: '2' } });
    expect(usdcOnOptimism({ payTo: PAY_TO, amount: 5n })).toMatchObject({ network: 'eip155:10', amount: '5', asset: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', extra: { name: 'USD Coin', version: '2' } });
    expect(toV1(usdcOnArbitrum({ payTo: PAY_TO, price: '1' }), { url: 'https://x.example', description: 'd', mimeType: 'application/json' }).network).toBe('arbitrum');
    expect(toV1(usdcOnOptimism({ payTo: PAY_TO, price: '1' }), { url: 'https://x.example', description: 'd', mimeType: 'application/json' }).network).toBe('optimism');
  });

  it('reads their network names; Ethereum stays unknown; the default offer is unchanged', () => {
    expect(['arbitrum', 'eip155:42161', 'optimism', 'op-mainnet', 'eip155:10', 'ethereum', 'eip155:1'].map(chainOfNetwork)).toEqual([42161, 42161, 10, 10, 10, null, null]);
    expect(TOKENS.map((t) => t.chainId)).toEqual([8453, 4663, 42161, 10, 130]);
    expect(usdcOnUnichain({ payTo: PAY_TO, price: '0.01' })).toMatchObject({ network: 'eip155:130', asset: '0x078D782b760474a361dDA0AF3839290b0EF57AD6', extra: { name: 'USDC', version: '2' } });
    expect(chainOfNetwork('unichain')).toBe(130);
    expect(acceptOmegaStablecoins({ payTo: PAY_TO, price: '0.01' }).map((r) => r.network)).toEqual(['eip155:8453', 'eip155:4663', 'eip155:8453', 'eip155:4663']);
  });
});
