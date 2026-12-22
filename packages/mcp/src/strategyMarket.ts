/**
 * Prices and swaps for agent strategies, on Robinhood Chain (4663) and Base (8453), and on Arbitrum One (42161), OP
 * Mainnet (10) and Ethereum (1) once Omega's swap router is in their deployments file, through the Omega swap router of
 * the chain. Built for the agent WALLET (it pays and receives: the router rule pins the recipient to the wallet), as
 * the inner calls of one `execute`: an exact approval when the input is a token (the wallet requires it to be used up
 * in the same batch), then the swap.
 *
 * Strategies trade only pinned tokens: ETH, WETH and the chain's dollar (Circle's USDC on the remote chains, USDG on 4663), plus $OMEGA on
 * 4663. No other token can be named, so no token risk check is needed and no look-alike can slip in.
 */
import { encodeFunctionData, erc20Abi, getAddress, type Address } from 'viem';
import { NoRouteError, quoteAnyTokenRoute, readUniversalFeeBps, remoteChain, REMOTE_CHAINS, universalAdapterFor, UNISWAP_V3_DEPLOYMENTS, USDC_8453, USDG_4663, type AnyTokenRoute, type ReadClient } from '@omega/chain';
import { OMEGA_TOKEN } from '@omega/domain/omegaToken';
import { buildOmegaRouterSwap } from '@omega/security';
import { AgentWalletError, ETH_ASSET, type Call } from './agentWallet.ts';

export interface MarketToken {
  symbol: string;
  /** 'native' = ETH. */
  address: Address | 'native';
  decimals: number;
}

export interface SwapQuote {
  amountIn: bigint;
  expectedOut: bigint;
  minOut: bigint;
}

export interface BuiltSwap extends SwapQuote {
  calls: Call[];
  description: string;
}

/** What a strategy needs from the chain; tests pass a fake. */
export interface Market {
  token(chainId: number, symbol: string): MarketToken;
  /** The dollar token of a chain (rebalance values everything in it). */
  stable(chainId: number): MarketToken;
  quote(chainId: number, tokenIn: MarketToken, tokenOut: MarketToken, amountIn: bigint, slippageBps: number): Promise<SwapQuote>;
  /** Calls for `wallet` to swap; the output must be at least max(quote with slippage, minOutFloor). */
  buildSwap(chainId: number, wallet: Address, tokenIn: MarketToken, tokenOut: MarketToken, amountIn: bigint, slippageBps: number, minOutFloor?: bigint): Promise<BuiltSwap>;
  balance(chainId: number, wallet: Address, token: MarketToken): Promise<bigint>;
}

export const STRATEGY_TOKENS: Readonly<Record<number, readonly string[]>> = { 4663: ['ETH', 'WETH', 'USDG', 'OMEGA'], ...Object.fromEntries(REMOTE_CHAINS.filter((c) => UNISWAP_V3_DEPLOYMENTS[c.chainId]).map((c) => [c.chainId, ['ETH', 'WETH', 'USDC']])) };

/** `Robinhood Chain (4663), Base (8453), …`: chains strategies know, for messages. */
export const strategyChainList = (): string => ['Robinhood Chain (4663)', ...REMOTE_CHAINS.filter((c) => STRATEGY_TOKENS[c.chainId]).map((c) => `${c.name} (${c.chainId})`)].join(', ');

export function strategyToken(chainId: number, symbol: string): MarketToken {
  const s = String(symbol ?? '').trim().replace(/^\$/, '').toUpperCase();
  const d = UNISWAP_V3_DEPLOYMENTS[chainId];
  const list = STRATEGY_TOKENS[chainId];
  if (!d || !list) throw new AgentWalletError(`Strategies run on ${strategyChainList()}; not chain ${chainId}.`);
  if (s === 'ETH') return { symbol: 'ETH', address: 'native', decimals: 18 };
  if (s === 'WETH') return { symbol: 'WETH', address: getAddress(d.weth), decimals: 18 };
  if (s === 'USDC' && chainId === 8453) return { symbol: 'USDC', address: getAddress(USDC_8453), decimals: 6 };
  const remote = remoteChain(chainId);
  if (s === 'USDC' && remote && chainId !== 8453) return { symbol: 'USDC', address: getAddress(remote.usdc.address), decimals: remote.usdc.decimals };
  if (s === 'USDG' && chainId === 4663) return { symbol: 'USDG', address: getAddress(USDG_4663), decimals: 6 };
  const o = OMEGA_TOKEN[chainId];
  if (s === 'OMEGA' && o) return { symbol: 'OMEGA', address: getAddress(o.address), decimals: o.decimals };
  throw new AgentWalletError(`"${symbol}": strategies on chain ${chainId} trade only ${list.join(', ')}.`);
}

export const assetOf = (t: MarketToken): Address => (t.address === 'native' ? ETH_ASSET : t.address);

/** The live market: quotes with `quoteClientFor` (may be another RPC than the one transactions go to). */
export function createLiveMarket(o: { readClientFor: (chainId: number) => ReadClient; quoteClientFor?: (chainId: number) => ReadClient; deadlineSeconds?: bigint; now?: () => number }): Market {
  const qc = o.quoteClientFor ?? o.readClientFor;
  const deadline = o.deadlineSeconds ?? 600n;
  const nowS = () => BigInt(Math.floor((o.now ?? Date.now)() / 1000));

  function routeAddr(chainId: number, t: MarketToken): Address {
    return t.address === 'native' ? getAddress(UNISWAP_V3_DEPLOYMENTS[chainId]!.weth) : t.address;
  }
  function adapter(chainId: number): Address {
    const a = universalAdapterFor(chainId);
    if (!a) throw new AgentWalletError(`The Omega swap router is not deployed on ${remoteChain(chainId)?.name ?? 'chain'} (${chainId}) yet.`);
    return getAddress(a);
  }

  async function route(chainId: number, a: MarketToken, b: MarketToken, amountIn: bigint, slippageBps: number): Promise<{ route: AnyTokenRoute; feeBps: number }> {
    if (routeAddr(chainId, a) === routeAddr(chainId, b)) throw new AgentWalletError('Pick two different tokens (ETH and WETH count as the same here).');
    const rc = qc(chainId);
    const feeBps = await readUniversalFeeBps(rc, adapter(chainId), routeAddr(chainId, a), routeAddr(chainId, b));
    try {
      return { route: await quoteAnyTokenRoute(rc, { tokenIn: routeAddr(chainId, a), tokenOut: routeAddr(chainId, b), amountIn, slippageBps, feeBps }), feeBps };
    } catch (e) {
      if (e instanceof NoRouteError) throw new AgentWalletError(`No route: ${e.message}`);
      throw e;
    }
  }

  return {
    token: strategyToken,
    stable: (chainId) => strategyToken(chainId, remoteChain(chainId) ? 'USDC' : 'USDG'),
    async quote(chainId, a, b, amountIn, slippageBps) {
      const r = await route(chainId, a, b, amountIn, slippageBps);
      return { amountIn, expectedOut: r.route.expectedOut, minOut: r.route.minAmountOut };
    },
    async buildSwap(chainId, wallet, a, b, amountIn, slippageBps, minOutFloor) {
      const r = await route(chainId, a, b, amountIn, slippageBps);
      if (!r.route.executable) throw new AgentWalletError('This route cannot run through the Omega swap router right now.');
      const floor = minOutFloor ?? 0n;
      const rt: AnyTokenRoute = { ...r.route, minAmountOut: r.route.minAmountOut > floor ? r.route.minAmountOut : floor };
      if (rt.minAmountOut > rt.expectedOut) throw new AgentWalletError('The limit is above what the route gives now.');
      const now = nowS();
      const ad = adapter(chainId);
      const built = buildOmegaRouterSwap({ chainId, adapter: ad, account: wallet, route: rt, tokenIn: a.address, tokenOut: b.address, amountIn, feeBps: r.feeBps, deadline: now + deadline, nowSeconds: now });
      if (!built.ok) throw new AgentWalletError(`The built swap failed its checks: ${built.checks.filter((c) => !c.ok).map((c) => c.label).join('; ')}`);
      const calls: Call[] = [];
      if (built.approveToken) calls.push({ target: getAddress(built.approveToken), value: 0n, data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ad, amountIn] }) });
      calls.push({ target: getAddress(built.tx.to), value: built.tx.value, data: built.tx.data });
      return { calls, amountIn, expectedOut: rt.expectedOut, minOut: rt.minAmountOut, description: `swap ${a.symbol} for ${b.symbol} through the Omega swap router` };
    },
    async balance(chainId, wallet, t) {
      const c = o.readClientFor(chainId).client;
      return t.address === 'native' ? c.getBalance({ address: wallet }) : ((await c.readContract({ address: t.address, abi: erc20Abi, functionName: 'balanceOf', args: [wallet] })) as bigint);
    },
  };
}
