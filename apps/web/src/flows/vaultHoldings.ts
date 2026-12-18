/**
 * Everything a vault holds, for Withdraw (owner 2026-12-18: "user should see all tokens the vault is holding").
 *
 * Candidates come from the verified token list and, on Robinhood Chain, from the explorer's token list for the vault
 * address (a hint only). Every balance, symbol and decimals is then read again on chain; a token the explorer names
 * but the chain does not confirm is dropped. Tokens outside the verified list are marked `verified: false` and always
 * shown with their contract address.
 */
import { erc20Abi, getAddress, type Address } from 'viem';
import { KNOWN_TOKENS, type ReadClient } from '@omega/chain';
import { TOKENS_4663 } from './tokens.ts';

export interface VaultHolding {
  /** null = the chain's own ETH. */
  address: `0x${string}` | null;
  symbol: string;
  decimals: number;
  balance: bigint;
  verified: boolean;
}

const EXPLORER: Record<number, string> = { 4663: 'https://robinhoodchain.blockscout.com' };
const MAX_EXPLORER_TOKENS = 40;

/** ERC-20 contract addresses the explorer lists for `owner` (Blockscout v2). Empty on any failure. */
export async function explorerTokenHints(chainId: number, owner: `0x${string}`, fetchImpl: typeof fetch = fetch): Promise<`0x${string}`[]> {
  const base = EXPLORER[chainId];
  if (!base) return [];
  try {
    const res = await fetchImpl(`${base}/api/v2/addresses/${getAddress(owner)}/token-balances`, { credentials: 'omit', referrerPolicy: 'no-referrer', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return [];
    const rows = (await res.json()) as unknown;
    if (!Array.isArray(rows)) return [];
    const out: `0x${string}`[] = [];
    for (const r of rows as { token?: { address?: unknown; address_hash?: unknown; type?: unknown } }[]) {
      const a = String(r?.token?.address_hash ?? r?.token?.address ?? '').toLowerCase();
      if (r?.token?.type !== 'ERC-20' || !/^0x[0-9a-f]{40}$/.test(a)) continue;
      out.push(a as `0x${string}`);
      if (out.length >= MAX_EXPLORER_TOKENS) break;
    }
    return out;
  } catch {
    return [];
  }
}

function verifiedList(chainId: number): { address: `0x${string}`; symbol: string; decimals: number }[] {
  const fromList = chainId === 4663 ? TOKENS_4663.filter((t) => t.address !== 'native').map((t) => ({ address: String(t.address).toLowerCase() as `0x${string}`, symbol: t.symbol, decimals: t.decimals })) : [];
  const known = (KNOWN_TOKENS[chainId] ?? []).map((t) => ({ address: t.address.toLowerCase() as `0x${string}`, symbol: t.symbol, decimals: t.decimals }));
  const seen = new Set<string>();
  return [...fromList, ...known].filter((t) => !seen.has(t.address) && seen.add(t.address));
}

/** ETH first (always, even at 0), then every token with a balance above 0: verified ones first, then by symbol. */
export async function readVaultHoldings(rc: ReadClient, chainId: number, vault: `0x${string}`, fetchImpl: typeof fetch = fetch): Promise<VaultHolding[]> {
  const verified = verifiedList(chainId);
  const ethBalance = await rc.client.getBalance({ address: getAddress(vault) });
  const verifiedSet = new Set(verified.map((t) => t.address));
  const hints = (await explorerTokenHints(chainId, vault, fetchImpl)).filter((a) => !verifiedSet.has(a));
  const read = <T>(address: Address, functionName: 'balanceOf' | 'symbol' | 'decimals', args?: readonly [Address]) =>
    (rc.client.readContract({ address, abi: erc20Abi, functionName, ...(args ? { args } : {}) } as never) as Promise<T>).catch(() => null);
  const own = await Promise.all(
    verified.map(async (t): Promise<VaultHolding | null> => {
      const b = await read<bigint>(t.address, 'balanceOf', [vault]);
      return b && b > 0n ? { ...t, balance: b, verified: true } : null;
    }),
  );
  const other = await Promise.all(
    hints.map(async (a): Promise<VaultHolding | null> => {
      const [b, sym, dec] = await Promise.all([read<bigint>(a, 'balanceOf', [vault]), read<string>(a, 'symbol'), read<number>(a, 'decimals')]);
      if (!b || b <= 0n || dec === null || dec > 36) return null;
      const symbol = typeof sym === 'string' && sym.trim() ? sym.replace(/[^\p{L}\p{N}$._-]/gu, '').slice(0, 12) || 'TOKEN' : 'TOKEN';
      return { address: a, symbol, decimals: Number(dec), balance: b, verified: false };
    }),
  );
  const tokens = [...own, ...other].filter((x): x is VaultHolding => !!x).sort((x, y) => Number(y.verified) - Number(x.verified) || x.symbol.localeCompare(y.symbol));
  return [{ address: null, symbol: 'ETH', decimals: 18, balance: ethBalance, verified: true }, ...tokens];
}
