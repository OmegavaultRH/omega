/**
 * Read-only chain access on Robinhood Chain (4663) via @omega/chain. Nothing here signs or sends. Every result
 * carries freshness (block, time, provider) and the screens print it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  createReadClient,
  createHoodLockAdapter,
  getNativeBalance,
  quoteUniswapV3ExactIn,
  readErc20Metadata,
  ROBINHOOD_MAINNET,
  type BalanceRead,
  type OwnedLocks,
  type ReadClient,
  type UniswapQuoteResult,
} from '@omega/chain';
import { scanAllowances, type AllowanceScan } from '@omega/security';
import { DEFAULT_API_BASE, revenueView, type RevenueView } from '../lib/transparency';

let client: ReadClient | null = null;
export function readClient(): ReadClient {
  if (!client) client = createReadClient(ROBINHOOD_MAINNET.id, { timeoutMs: 12_000, retryCount: 1 });
  return client;
}

/** Ethereum (parent chain of Robinhood Chain), read-only: canonical bridge tracking and claims. */
let parent: ReadClient | null = null;
export function parentReadClient(): ReadClient {
  if (!parent) parent = createReadClient(1, { timeoutMs: 15_000, retryCount: 1 });
  return parent;
}

/** Read client for a partner-bridge origin (Robinhood Chain or Ethereum only). */
export function readClientFor(chainId: number): ReadClient {
  if (chainId === ROBINHOOD_MAINNET.id) return readClient();
  if (chainId === 1) return parentReadClient();
  throw new Error(`no read client for chain ${chainId}`);
}

const VAULT_DEVICE_ABI = [{ type: 'function', name: 'isDeviceActive', stateMutability: 'view', inputs: [{ name: 'keyHash', type: 'bytes32' }], outputs: [{ name: '', type: 'bool' }] }] as const;

/** Read-only: does the vault list this device key as active? (`isDeviceActive(keyHash)` on the vault contract.) */
export async function readIsDeviceActive(chainId: number, vault: `0x${string}`, keyHash: `0x${string}`, rc: ReadClient = chainId === ROBINHOOD_MAINNET.id ? readClient() : createReadClient(chainId, { timeoutMs: 12_000, retryCount: 1 })): Promise<{ active: boolean; block: bigint; provider: string }> {
  const block = await rc.client.getBlockNumber();
  const active = (await rc.client.readContract({ address: vault, abi: VAULT_DEVICE_ABI, functionName: 'isDeviceActive', args: [keyHash], blockNumber: block })) as boolean;
  return { active, block, provider: rc.provider };
}

export type Loadable<T> = { status: 'idle' } | { status: 'loading' } | { status: 'ok'; data: T; at: number } | { status: 'error'; error: string; at: number };

/** Generic async loader with stale tracking. `key === null` disables the load. */
export function useLoad<T>(key: string | null, fn: () => Promise<T>): [Loadable<T>, () => void] {
  const [s, set] = useState<Loadable<T>>({ status: 'idle' });
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const run = useCallback(() => {
    if (key === null) return;
    set({ status: 'loading' });
    fnRef
      .current()
      .then((data) => set({ status: 'ok', data, at: Date.now() }))
      .catch((e: unknown) => set({ status: 'error', error: e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : String(e), at: Date.now() }));
  }, [key]);
  useEffect(() => {
    run();
  }, [run]);
  return [s, run];
}

export async function readWatchedBalance(address: `0x${string}`): Promise<BalanceRead> {
  return getNativeBalance(readClient(), address);
}

export async function readLocks(address: `0x${string}`): Promise<OwnedLocks> {
  return createHoodLockAdapter(readClient()).getOwnedLocks(address);
}

/** Bounded allowance scan: the range is printed in the UI because approvals outside it are not included. */
export const ALLOWANCE_WINDOW_BLOCKS = 2_000_000n;
export async function readAllowances(owner: `0x${string}`): Promise<AllowanceScan> {
  const rc = readClient();
  const head = await rc.client.getBlockNumber();
  const fromBlock = head > ALLOWANCE_WINDOW_BLOCKS ? head - ALLOWANCE_WINDOW_BLOCKS : 0n;
  return scanAllowances(rc, owner, { fromBlock, pageSize: 200_000n, maxPages: 10 });
}

export const USDG = ROBINHOOD_MAINNET.contracts.usdg?.address as `0x${string}`;

export async function quoteEthToUsdg(amountInWei: bigint, recipient: `0x${string}`, slippageBps: number): Promise<{ result: UniswapQuoteResult; outDecimals: number; outSymbol: string }> {
  const rc = readClient();
  const meta = await readErc20Metadata(rc, USDG);
  if (meta.decimals === null || !meta.symbol) throw new Error(`token metadata unreadable: ${meta.issues.join('; ')}`);
  const tokenOut = { address: USDG, symbol: meta.symbol, decimals: meta.decimals };
  const result = await quoteUniswapV3ExactIn(rc, {
    tokenIn: { address: 'native', symbol: 'ETH', decimals: 18 },
    tokenOut,
    amountIn: amountInWei,
    recipient,
    slippageBps,
    ttlMs: 30_000,
  });
  return { result, outDecimals: tokenOut.decimals, outSymbol: tokenOut.symbol };
}

/** Public read-only API (services/api), live at api.omegavault.tech. EXPO_PUBLIC_OMEGA_API_URL overrides it. */
export const API_BASE = (process.env.EXPO_PUBLIC_OMEGA_API_URL || DEFAULT_API_BASE).replace(/\/$/, '');
export async function readTransparencySummary(fetchFn: typeof fetch = fetch, base = API_BASE): Promise<RevenueView> {
  if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) throw new Error('The public API address must start with https.');
  const r = await fetchFn(`${base}/v1/revenue/summary?chainId=4663`, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`The public API did not answer (status ${r.status}). Try again later.`);
  return revenueView(await r.json());
}

/** Live chain head for the "live" chip: polls the block number every few seconds while mounted. */
export function useChainHead(enabled = true, everyMs = 4_000): { block: bigint | null; at: number | null; error: string | null } {
  const [s, set] = useState<{ block: bigint | null; at: number | null; error: string | null }>({ block: null, at: null, error: null });
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const tick = () =>
      readClient()
        .client.getBlockNumber({ cacheTime: 0 })
        .then((b) => alive && set({ block: b, at: Date.now(), error: null }))
        .catch((e: unknown) => alive && set((p) => ({ ...p, error: e instanceof Error ? e.message.split('\n')[0]!.slice(0, 120) : String(e) })));
    tick();
    const t = setInterval(tick, everyMs);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [enabled, everyMs]);
  return s;
}

export interface Holding {
  symbol: string;
  name: string;
  address: `0x${string}` | 'native';
  decimals: number;
  raw: bigint;
}

/** ETH plus the checked registry tokens, all read at ONE block so the list is consistent. */
export async function readPortfolio(owner: `0x${string}`, tokens: readonly { address: `0x${string}`; symbol: string; name: string; decimals: number }[]): Promise<{ block: bigint; holdings: Holding[]; provider: string }> {
  const rc = readClient();
  const block = await rc.client.getBlockNumber();
  const eth = await rc.client.getBalance({ address: owner, blockNumber: block });
  const rows = await Promise.all(
    tokens.map(async (t) => {
      const raw = (await rc.client.readContract({ address: t.address, abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ name: 'a', type: 'address' }], outputs: [{ name: '', type: 'uint256' }] }] as const, functionName: 'balanceOf', args: [owner], blockNumber: block })) as bigint;
      return { symbol: t.symbol, name: t.name, address: t.address, decimals: t.decimals, raw };
    }),
  );
  return { block, provider: rc.provider, holdings: [{ symbol: 'ETH', name: 'Ether', address: 'native', decimals: 18, raw: eth }, ...rows] };
}
