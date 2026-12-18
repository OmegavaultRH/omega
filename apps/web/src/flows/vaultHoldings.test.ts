import { describe, expect, it } from 'vitest';
import { explorerTokenHints, readVaultHoldings } from './vaultHoldings.ts';

const VAULT = '0x00000000000000000000000000000000000000aa' as const;
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const ODD = '0x00000000000000000000000000000000000000bb';
const GONE = '0x00000000000000000000000000000000000000cc';

const json = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('explorerTokenHints', () => {
  it('keeps ERC-20 addresses (either field name) and drops the rest', async () => {
    const f = json([
      { token: { address_hash: ODD.toUpperCase().replace('0X', '0x'), type: 'ERC-20' }, value: '5' },
      { token: { address: GONE, type: 'ERC-20' }, value: '1' },
      { token: { address: '0x01', type: 'ERC-721' }, value: '1' },
      { token: { address: 'nonsense', type: 'ERC-20' } },
    ]);
    expect(await explorerTokenHints(4663, VAULT, f)).toEqual([ODD, GONE]);
  });
  it('is empty when the explorer fails or the chain has none', async () => {
    expect(await explorerTokenHints(4663, VAULT, json({ message: 'busy' }, 429))).toEqual([]);
    expect(await explorerTokenHints(4663, VAULT, (async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toEqual([]);
    expect(await explorerTokenHints(31337, VAULT, json([]))).toEqual([]);
  });
});

describe('readVaultHoldings', () => {
  it('reads every balance on chain: ETH first, verified tokens, then explorer tokens the chain confirms', async () => {
    const balances: Record<string, bigint> = { [WETH]: 3n, [ODD]: 7n, [GONE]: 0n };
    const rc = {
      client: {
        getBalance: async () => 10n,
        readContract: async ({ address, functionName }: { address: string; functionName: string }) => {
          const a = address.toLowerCase();
          if (functionName === 'balanceOf') return balances[a] ?? 0n;
          if (functionName === 'symbol') return a === ODD ? 'O\u202eDD' : 'X';
          if (functionName === 'decimals') return 6;
          throw new Error('no');
        },
      },
    } as never;
    const f = json([{ token: { address_hash: ODD, type: 'ERC-20' } }, { token: { address_hash: GONE, type: 'ERC-20' } }]);
    const out = await readVaultHoldings(rc, 4663, VAULT, f);
    expect(out.map((h) => [h.symbol, h.balance, h.verified])).toEqual([
      ['ETH', 10n, true],
      ['WETH', 3n, true],
      ['ODD', 7n, false],
    ]);
  });
});
