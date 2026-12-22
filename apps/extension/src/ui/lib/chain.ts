/**
 * Read-only chain access from extension pages (CORS-enabled public RPC; no host permission needed).
 * Every result carries block, provider and observedAt so the UI can print source and freshness.
 */
import { checkHopsTwap, createReadClient, estimateFees, opStackDataFee, createHoodLockAdapter, getChain, getReadableChain, getNativeBalance, quoteUniswapV3ExactIn, summarizeTwap, readErc20Balance, buildExactInputSingleTx, UNISWAP_V3_DEPLOYMENTS, type FeeTier, type ReadClient } from '@omega/chain';
import { scanAllowances, type AllowanceScan } from '@omega/security';
import { formatEther } from 'viem';
import { omegaToken, type Quote } from '@omega/domain';
import { BASE_CHAIN_ID, BASE_TOKENS, gasCapFor, isNextChain, nextTokens, remoteOffers, rpcUrlFor } from '../../shared/baseNetwork.ts';
const FLAVOUR_CHAIN: 'dev' | 'prod' = typeof __OMEGA_BUILD__ !== 'undefined' ? __OMEGA_BUILD__.flavour : 'dev';

const clients = new Map<number, ReadClient>();
const BUILD_CFG: { baseRpcUrl?: string } = typeof __OMEGA_BUILD__ !== 'undefined' ? __OMEGA_BUILD__ : {};
export function rc(chainId: number): ReadClient {
  let c = clients.get(chainId);
  // Base: the build's dedicated provider when configured, else the public endpoint (src/shared/baseNetwork.ts).
  const rpcUrl = chainId === BASE_CHAIN_ID ? rpcUrlFor(chainId, BUILD_CFG) : undefined;
  if (!c) clients.set(chainId, (c = createReadClient(chainId, { timeoutMs: 12_000, retryCount: 1, ...(rpcUrl ? { rpcUrl } : {}) })));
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
  // Base: ETH, USDC and WETH, the same list as the web app (src/shared/baseNetwork.ts BASE_TOKENS).
  if (chainId === BASE_CHAIN_ID) return [{ id: `${chainId}:native`, symbol: 'ETH', name: 'Ether', decimals: 18, address: 'native', evidence: 'Base native asset (docs.base.org)' }, ...BASE_TOKENS.map((t) => ({ id: `${chainId}:${t.address}`, symbol: t.symbol, name: t.name, decimals: t.decimals, address: t.address, evidence: t.evidence }))];
  // The next networks: ETH, USDC and WETH from the remote chain registry (src/shared/baseNetwork.ts nextTokens).
  if (isNextChain(chainId)) return [{ id: `${chainId}:native`, symbol: 'ETH', name: 'Ether', decimals: 18, address: 'native', evidence: 'native asset' }, ...nextTokens(chainId).map((t) => ({ id: `${chainId}:${t.address}`, ...t }))];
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

export const swapSupported = (chainId: number) => !!UNISWAP_V3_DEPLOYMENTS[chainId] && (!isNextChain(chainId) || remoteOffers(chainId, 'swap', FLAVOUR_CHAIN));
/**
 * Networks where a swap runs only through Omega's swap contract (no plain Uniswap route, no website hand-off): Base,
 * like the web app (apps/web/src/flows/anyToken.ts). Robinhood Chain keeps its direct Uniswap fallback.
 */
export const omegaOnlySwaps = (chainId: number) => chainId === BASE_CHAIN_ID || isNextChain(chainId);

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

export interface PreSignCheck {
  /** "Test run worked (eth_call at block N)". */
  simulation: string;
  /** Network fee estimate text, with the data fee on OP Stack chains (Base). */
  feeNetwork: string;
  gas: bigint;
  dataFee: bigint;
}

/**
 * Pre-sign checks for a transaction built here (Base sends and approvals; same as the web app's Base send checks:
 * apps/web/src/flows/send.ts sendFee): a test run with eth_call, the gas estimate (refused above the network's
 * per-transaction cap, Base 2^24) and, on OP Stack chains, the data fee from the GasPriceOracle. Read-only; throws
 * a plain sentence when the transaction would fail.
 */
export async function preSignCheck(chainId: number, from: `0x${string}`, tx: { to: `0x${string}`; data: `0x${string}`; value: bigint }): Promise<PreSignCheck> {
  const c = rc(chainId);
  const block = await c.client.getBlockNumber();
  try {
    await c.client.call({ account: from, to: tx.to, data: tx.data, value: tx.value, blockNumber: block });
  } catch (e) {
    throw new Error(`The test run failed, so nothing was prepared: ${e instanceof Error ? e.message.split('\n')[0]!.slice(0, 160) : String(e)}`);
  }
  const [gas, fees, dataFee] = await Promise.all([c.client.estimateGas({ account: from, to: tx.to, data: tx.data, value: tx.value }), estimateFees(c), opStackDataFee(c, from, tx)]);
  const cap = gasCapFor(chainId, 30_000_000n);
  if (gas > cap) throw new Error(`This transaction needs ${gas} gas, more than ${getReadableChain(chainId)?.name ?? 'this network'} allows in one transaction (${cap}). Nothing was prepared.`);
  const exec = ((gas * 12n) / 10n) * fees.maxFeePerGas;
  const l1 = (dataFee * 12n) / 10n;
  // Rounded UP to 8 decimals (a ceiling stays a ceiling).
  const eth = (v: bigint) => `${formatEther(((v + 9_999_999_999n) / 10_000_000_000n) * 10_000_000_000n)} ETH`;
  return {
    simulation: `Test run worked (eth_call at block ${block}, ${c.provider}) · gas ${gas}`,
    feeNetwork: `≤ ${eth(exec + l1)}${dataFee > 0n ? ` (includes about ${eth(l1)} data fee for posting to Ethereum)` : ''} · set exactly when you sign`,
    gas,
    dataFee,
  };
}
