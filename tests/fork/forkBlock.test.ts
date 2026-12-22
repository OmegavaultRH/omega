import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FORK_PINS, forkBlock, forkBlockArgs } from './forkBlock.ts';

const RH = 'https://rpc.mainnet.chain.robinhood.com';
const BASE = 'https://mainnet.base.org';
const ARCHIVE = 'https://archive.example/v2/key';

/** Highest "block" recorded in contracts/deployments/<chainId>/*.json. */
function newestDeployment(chainId: string): number {
  const dir = new URL(`../../contracts/deployments/${chainId}/`, import.meta.url);
  let max = 0;
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    for (const m of readFileSync(new URL(f, dir), 'utf8').matchAll(/"block"\s*:\s*(\d+)/g)) max = Math.max(max, Number(m[1]));
  }
  return max;
}

describe('pinned fork blocks', () => {
  it('pins Robinhood Chain and Base after every recorded Omega deployment', () => {
    for (const id of ['4663', '8453']) {
      const pin = FORK_PINS[id];
      expect(pin, id).toBeDefined();
      expect(pin!.block).toBeGreaterThan(newestDeployment(id));
    }
  });

  it('uses the pinned block by default where the source can serve it', () => {
    expect(forkBlock(8453, BASE, {})).toBe(BigInt(FORK_PINS['8453']!.block));
    expect(forkBlock(4663, ARCHIVE, {})).toBe(BigInt(FORK_PINS['4663']!.block));
    expect(forkBlockArgs(8453, `${BASE}/`, {})).toEqual(['--fork-block-number', String(FORK_PINS['8453']!.block)]);
  });

  it('forks latest from a public RPC without old state, from a local node, and on chains without a pin', () => {
    expect(forkBlock(4663, RH, {})).toBeUndefined();
    expect(forkBlock(8453, 'http://127.0.0.1:8545', {})).toBeUndefined();
    expect(forkBlock(1, 'https://ethereum-rpc.publicnode.com', {})).toBeUndefined();
    expect(forkBlockArgs(4663, RH, {})).toEqual([]);
  });

  it('honours the per-chain override first, then the global one', () => {
    expect(forkBlock(8453, BASE, { OMEGA_FORK_BLOCK: 'latest' })).toBeUndefined();
    expect(forkBlock(8453, BASE, { OMEGA_FORK_BLOCK: 'latest', OMEGA_FORK_BLOCK_8453: 'pinned' })).toBe(BigInt(FORK_PINS['8453']!.block));
    expect(forkBlock(4663, RH, { OMEGA_FORK_BLOCK_4663: 'pinned' })).toBe(BigInt(FORK_PINS['4663']!.block));
    expect(forkBlock(4663, ARCHIVE, { OMEGA_FORK_BLOCK_4663: '144000000' })).toBe(144_000_000n);
    expect(forkBlock(4663, ARCHIVE, { OMEGA_FORK_BLOCK_4663: 'latest' })).toBeUndefined();
    expect(() => forkBlock(4663, ARCHIVE, { OMEGA_FORK_BLOCK: 'soon' })).toThrow(/latest, pinned or a block number/);
    expect(() => forkBlock(1, BASE, { OMEGA_FORK_BLOCK_1: 'pinned' })).toThrow(/no block for chain 1/);
  });
});
