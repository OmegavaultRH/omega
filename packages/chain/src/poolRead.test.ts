// discoverTokenPools: a token whose pools could not be READ (network) must not look like a token with no pool.
import { describe, expect, it } from 'vitest';
import { discoverTokenPools, PoolReadError } from './tokenRouting.ts';
import type { ReadClient } from './read.ts';

const TOKEN = '0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94';
const fakeRc = (readContract: (a: { functionName: string }) => Promise<unknown>): ReadClient =>
  ({ provider: 'rpc.test', chain: { id: 4663 } as ReadClient['chain'], client: { getBlockNumber: async () => 1n, readContract } as unknown as ReadClient['client'] }) as ReadClient;

describe('discoverTokenPools', () => {
  it('throws PoolReadError when reads fail for a network reason and nothing was found', async () => {
    const http = Object.assign(new Error('HTTP request failed. Status: 429'), { name: 'HttpRequestError' });
    const err = await discoverTokenPools(fakeRc(async () => Promise.reject(http)), TOKEN, { blockNumber: 1n }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PoolReadError);
    expect((err as Error).message).toBe('the network did not answer while reading this token’s pools.');
    expect((err as Error).cause).toBe(http);
  });
  it('reports no pools (an answer) when the reads only revert', async () => {
    const revert = Object.assign(new Error('The contract function "getPool" reverted.'), { name: 'ContractFunctionExecutionError', cause: { name: 'ContractFunctionRevertedError', message: 'execution reverted' } });
    await expect(discoverTokenPools(fakeRc(async () => Promise.reject(revert)), TOKEN, { blockNumber: 1n })).resolves.toEqual([]);
  });
  it('reports no pools when every pool address is zero', async () => {
    const zero = '0x0000000000000000000000000000000000000000';
    const answer = async ({ functionName }: { functionName: string }) => (functionName === 'getSlot0' ? [0n, 0, 0, 0] : functionName === 'getLiquidity' || functionName === 'liquidity' || functionName === 'balanceOf' ? 0n : zero);
    await expect(discoverTokenPools(fakeRc(answer), TOKEN, { blockNumber: 1n })).resolves.toEqual([]);
  });
});
