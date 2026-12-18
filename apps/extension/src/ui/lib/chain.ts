/**
 * Read-only chain access from extension pages (CORS-enabled public RPC; no host permission needed).
 * Every result carries block, provider and observedAt so the UI can print source and freshness.
 */
import { checkHopsTwap, createReadClient, createHoodLockAdapter, getChain, getNativeBalance, quoteUniswapV3ExactIn, summarizeTwap, readErc20Balance, buildExactInputSingleTx, UNISWAP_V3_DEPLOYMENTS, type FeeTier, type ReadClient } from '@omega/chain';
import { scanAllowances, type AllowanceScan } from '@omega/security';
import { omegaToken, type Quote } from '@omega/domain';

const clients = new Map<number, ReadClient>();
export function rc(chainId: number): ReadClient {
  let c = clients.get(chainId);
  if (!c) clients.set(chainId, (c = createReadClient(chainId, { timeoutMs: 12_000, retryCount: 1 })));
  return c;
}

export interface TokenDef {
  id: string;
  symbol: string;
  name: string;
  decimals: number;
  address: `0x${string}` | 'native';
  /** Evidence for the address (support matrix): D = docs, C = on-chain check. */
  evidence: string;
}

export function tokensFor(chainId: number): TokenDef[] {
  const ch = getChain(chainId);
  if (!ch) return [];
  const out: TokenDef[] = [{ id: `${chainId}:native`, symbol: ch.nativeCurrency.symbol, name: ch.nativeCurrency.name, decimals: ch.nativeCurrency.decimals, address: 'native', evidence: 'native' }];
  // The official $OMEGA once launched on Pons (packages/domain/src/omegaToken.ts); first, so HoodLock lock defaults to it.
  const omega = omegaToken(chainId);
  if (omega) out.push({ id: `${chainId}:${omega.address}`, symbol: omega.symbol, name: omega.name, decimals: omega.decimals, address: omega.address, evidence: 'official $OMEGA (Omega config)' });
  const weth = ch.contracts.weth;
  const usdg = ch.contracts.usdg;
  if (usdg) out.push({ id: `${chainId}:${usdg.address}`, symbol: 'USDG', name: 'Global Dollar', decimals: 6, address: usdg.address, evidence: usdg.evidence });
  if (weth) out.push({ id: `${chainId}:${weth.address}`, symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, address: weth.address, evidence: weth.evidence });
  return out;
}

export interface BalanceSet {
  chainId: number;
  block: bigint;
  observedAt: number;
  provider: string;
  items: { token: TokenDef; raw: bigint | null; error?: string }[];
}

export async function readBalances(chainId: number, owner: `0x${string}`): Promise<BalanceSet> {
  const c = rc(chainId);
  const block = await c.client.getBlockNumber();
  const items = await Promise.all(
    tokensFor(chainId).map(async (t) => {
      try {
        const raw = t.address === 'native' ? (await getNativeBalance(c, owner, block)).raw : (await readErc20Balance(c, t.address, owner, block)).raw;
        return { token: t, raw };
      } catch (e) {
        return { token: t, raw: null, error: (e as Error).message.slice(0, 120) };
      }
    }),
  );
  return { chainId, block, observedAt: Date.now(), provider: c.provider, items };
}

export async function liveQuote(chainId: number, tokenIn: TokenDef, tokenOut: TokenDef, amountIn: bigint, recipient: `0x${string}`, slippageBps: number) {
  const r = await quoteUniswapV3ExactIn(rc(chainId), {
    tokenIn: { address: tokenIn.address, symbol: tokenIn.symbol, decimals: tokenIn.decimals },
    tokenOut: { address: tokenOut.address, symbol: tokenOut.symbol, decimals: tokenOut.decimals },
    amountIn,
    recipient,
    slippageBps,
    ttlMs: 30_000,
  });
  // Average-price check (round 4): this pool's price versus its 30-minute average. Never fails the quote.
  const weth = UNISWAP_V3_DEPLOYMENTS[chainId]!.weth;
  const erc = (t: TokenDef) => (t.address === 'native' ? weth : (t.address.toLowerCase() as `0x${string}`));
  const twap = await checkHopsTwap(rc(chainId), [{ pool: r.best.pool, tokenIn: erc(tokenIn), tokenOut: erc(tokenOut), fee: r.best.fee }], { blockNumber: r.blockNumber }).catch(() => summarizeTwap([], 0));
  return { ...r, twap };
}

export function swapTx(chainId: number, quote: Quote, fee: FeeTier) {
  return buildExactInputSingleTx(chainId, quote, fee);
}

export const swapSupported = (chainId: number) => !!UNISWAP_V3_DEPLOYMENTS[chainId];

export async function ownedLocks(chainId: number, owner: `0x${string}`) {
  const c = rc(chainId);
  const hl = createHoodLockAdapter(c);
  const [locks, total] = await Promise.all([hl.getOwnedLocks(owner), hl.totalLocks()]);
  return { locks, total, provider: c.provider, observedAt: Date.now(), address: hl.address };
}

export async function allowances(chainId: number, owner: `0x${string}`, blocksBack = 100_000n): Promise<AllowanceScan> {
  const c = rc(chainId);
  const latest = await c.client.getBlockNumber();
  return scanAllowances(c, owner, { fromBlock: latest > blocksBack ? latest - blocksBack : 0n, pageSize: 25_000n, maxPages: 6 });
}

export async function latestBlock(chainId: number) {
  const c = rc(chainId);
  return { block: await c.client.getBlockNumber(), provider: c.provider, observedAt: Date.now() };
}
