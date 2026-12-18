/** ERC-20 metadata, balance and allowance reads (read-only). */
import { erc20Abi, getAddress, hexToString, parseAbi, type Hex } from 'viem';
import type { ReadClient } from './read.ts';

const bytes32MetadataAbi = parseAbi(['function symbol() view returns (bytes32)', 'function name() view returns (bytes32)']);

export interface Erc20Metadata {
  chainId: number;
  address: `0x${string}`;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  /** Problems encountered (e.g. decimals() reverted). Metadata from chain is unverified by itself. */
  issues: string[];
  blockNumber: bigint;
  provider: string;
}

function cleanString(s: string): string {
  // Strip control characters and trim; never trust token metadata for display without sanitizing.
  return s.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, '').trim().slice(0, 64);
}

async function readStringish(rc: ReadClient, address: `0x${string}`, fn: 'name' | 'symbol', blockNumber: bigint): Promise<string | null> {
  try {
    const v = await rc.client.readContract({ address, abi: erc20Abi, functionName: fn, blockNumber });
    return cleanString(v);
  } catch {
    try {
      const v = (await rc.client.readContract({ address, abi: bytes32MetadataAbi, functionName: fn, blockNumber })) as Hex;
      return cleanString(hexToString(v, { size: 32 }));
    } catch {
      return null;
    }
  }
}

export async function readErc20Metadata(rc: ReadClient, token: `0x${string}`, blockNumber?: bigint): Promise<Erc20Metadata> {
  const bn = blockNumber ?? (await rc.client.getBlockNumber());
  const address = getAddress(token);
  const issues: string[] = [];
  const code = await rc.client.getCode({ address, blockNumber: bn });
  if (!code || code === '0x') {
    return { chainId: rc.chain.id, address: address.toLowerCase() as `0x${string}`, name: null, symbol: null, decimals: null, issues: ['no contract code at address'], blockNumber: bn, provider: rc.provider };
  }
  const [name, symbol, decimals] = await Promise.all([
    readStringish(rc, address, 'name', bn),
    readStringish(rc, address, 'symbol', bn),
    rc.client.readContract({ address, abi: erc20Abi, functionName: 'decimals', blockNumber: bn }).then(
      (d) => Number(d),
      () => null,
    ),
  ]);
  if (name === null) issues.push('name() unavailable');
  if (symbol === null) issues.push('symbol() unavailable');
  if (decimals === null) issues.push('decimals() unavailable');
  else if (decimals > 77) issues.push('decimals() unusually large');
  return { chainId: rc.chain.id, address: address.toLowerCase() as `0x${string}`, name, symbol, decimals, issues, blockNumber: bn, provider: rc.provider };
}

export async function readErc20Balance(rc: ReadClient, token: `0x${string}`, owner: `0x${string}`, blockNumber?: bigint) {
  const bn = blockNumber ?? (await rc.client.getBlockNumber());
  const raw = await rc.client.readContract({ address: getAddress(token), abi: erc20Abi, functionName: 'balanceOf', args: [getAddress(owner)], blockNumber: bn });
  return { chainId: rc.chain.id, token: token.toLowerCase() as `0x${string}`, owner: owner.toLowerCase() as `0x${string}`, raw, blockNumber: bn, observedAt: Date.now(), provider: rc.provider };
}

export async function readErc20Allowance(rc: ReadClient, token: `0x${string}`, owner: `0x${string}`, spender: `0x${string}`, blockNumber?: bigint) {
  const bn = blockNumber ?? (await rc.client.getBlockNumber({ cacheTime: 0 }));
  const raw = await rc.client.readContract({ address: getAddress(token), abi: erc20Abi, functionName: 'allowance', args: [getAddress(owner), getAddress(spender)], blockNumber: bn });
  return { chainId: rc.chain.id, token: token.toLowerCase() as `0x${string}`, owner: owner.toLowerCase() as `0x${string}`, spender: spender.toLowerCase() as `0x${string}`, raw, blockNumber: bn, observedAt: Date.now(), provider: rc.provider };
}
