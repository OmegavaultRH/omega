/**
 * Overview holdings: wallet, vault, private, LP and reward-liability buckets combined with aggregateHoldings, which
 * refuses double counting (an address can only be in one bucket; derived values and liabilities are excluded from
 * owned totals; different assets are never summed).
 */
import { getNativeBalance, readErc20Balance, type ReadClient } from '@omega/chain';
import { aggregateHoldings, assetId, formatUnits, type AssetTotals, type Holding } from '@omega/domain';
import { TOKENS_4663 } from './tokens.ts';
import type { Fresh } from '../data/queryCache.ts';

export async function readWalletHoldings(rc: ReadClient, address: `0x${string}`): Promise<Fresh<Holding[]>> {
  const block = await rc.client.getBlockNumber();
  const at = Date.now();
  const tokens = rc.chain.id === 4663 ? TOKENS_4663 : [];
  const native = await getNativeBalance(rc, address, block);
  const rows: Holding[] = [{ bucket: 'wallet', sourceId: address.toLowerCase(), assetId: `${rc.chain.id}:native`, raw: native.raw, decimals: rc.chain.nativeCurrency.decimals, observedAt: { block, at, provider: rc.provider } }];
  for (const t of tokens) {
    if (t.address === 'native') continue;
    const b = await readErc20Balance(rc, t.address, address, block);
    rows.push({ bucket: 'wallet', sourceId: address.toLowerCase(), assetId: assetId(t), raw: b.raw, decimals: t.decimals, observedAt: { block, at, provider: rc.provider } });
  }
  return { data: rows, source: rc.provider, block };
}

export function vaultHolding(chainId: number, vault: `0x${string}`, raw: bigint, block: bigint, provider: string): Holding {
  return { bucket: 'vault', sourceId: vault.toLowerCase(), assetId: `${chainId}:native`, raw, decimals: 18, observedAt: { block, at: Date.now(), provider } };
}

export interface HoldingsView {
  totals: AssetTotals[];
  error: string | null;
}

export function summarizeHoldings(h: readonly Holding[]): HoldingsView {
  try {
    return { totals: [...aggregateHoldings(h).values()], error: null };
  } catch (e) {
    return { totals: [], error: (e as Error).message };
  }
}

export function symbolOf(id: string): string {
  if (id.endsWith(':native')) return id.startsWith('31337:') ? 'ETH (devnet)' : 'ETH';
  return TOKENS_4663.find((t) => assetId(t) === id)?.symbol ?? id.slice(0, 14);
}

export function fmtRaw(raw: bigint, decimals: number, max = 6): string {
  const s = formatUnits(raw, decimals, { fixedDecimals: decimals > max ? max : decimals });
  const trimmed = s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
  return trimmed;
}
