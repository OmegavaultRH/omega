/**
 * Agent wallets, owner side (/agents): which assets the page offers per network, the wallets of the connected owner
 * (factory events, plus the wallets this browser made or added), reading one wallet with its assets named, and preparing
 * an owner transaction (simulated with the owner as sender, with an explicit gas limit below Base's 2^24 cap). The
 * contract logic, ABIs and builders are shared with the MCP server in @omega/chain (agentWallet.ts).
 */
import { z } from 'zod';
import { erc20Abi, getAddress, type Address, type Hex, type PublicClient } from 'viem';
import { AGENT_ETH_ASSET, AGENT_WALLET_FACTORY_ABI, AgentWalletError, agentGasLimit, agentWalletFactory, explainAgentRevert, findAgentWallets, readAgentWallet, type AgentAssetInfo, type AgentOwnerTx, type AgentPolicy, type AgentWalletState } from '@omega/chain';
import { createStore } from '../lib/store.ts';
import { load, save } from '../lib/persist.ts';
import { tokensFor } from './tokens.ts';
import type { BuiltTx } from './swap.ts';

const lc = (a: string) => a.toLowerCase();
const same = (a: string | undefined | null, b: string | undefined | null) => !!a && !!b && lc(a) === lc(b);

/** ETH and the chain's verified tokens (Robinhood Chain: WETH, USDG and $OMEGA once launched; Base: USDC, WETH). */
export function agentAssets(chainId: number): AgentAssetInfo[] {
  const out: AgentAssetInfo[] = [{ address: AGENT_ETH_ASSET, symbol: 'ETH', decimals: 18 }];
  for (const t of tokensFor(chainId)) if (t.address !== 'native' && t.standard === 'erc20') out.push({ address: getAddress(t.address), symbol: t.symbol, decimals: t.decimals });
  // USDC first after ETH where it exists (Base), then the rest in list order.
  return [out[0]!, ...out.slice(1).sort((a, b) => Number(b.symbol === 'USDC') - Number(a.symbol === 'USDC'))];
}

// ---- wallets this browser knows (made or added here), per owner and network; addresses only, nothing secret ----
const KnownSchema = z.array(z.object({ chainId: z.number().int(), owner: z.string().regex(/^0x[0-9a-fA-F]{40}$/), wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/), addedAt: z.number() }));
export type KnownAgentWallet = z.infer<typeof KnownSchema>[number];
export const knownAgentWalletsStore = createStore<KnownAgentWallet[]>(load('agentWallets', KnownSchema, []));
knownAgentWalletsStore.subscribe(() => save('agentWallets', knownAgentWalletsStore.get()));

export function rememberAgentWallet(chainId: number, owner: string, wallet: string, now = Date.now()): void {
  knownAgentWalletsStore.set((all) => (all.some((x) => x.chainId === chainId && same(x.owner, owner) && same(x.wallet, wallet)) ? all : [{ chainId, owner: lc(owner), wallet: lc(wallet), addedAt: now }, ...all]));
}
export function forgetAgentWallet(chainId: number, owner: string, wallet: string): void {
  knownAgentWalletsStore.set((all) => all.filter((x) => !(x.chainId === chainId && same(x.owner, owner) && same(x.wallet, wallet))));
}
export function knownAgentWallets(all: readonly KnownAgentWallet[], chainId: number, owner: string): Address[] {
  return all.filter((x) => x.chainId === chainId && same(x.owner, owner)).map((x) => getAddress(x.wallet));
}

/** getLogs per request: Robinhood Chain's public RPC takes large ranges; Base's public RPC takes small ones, if any. */
const LOG_RANGE: Readonly<Record<number, { size: bigint; max: number }>> = { 4663: { size: 5_000_000n, max: 20 }, 8453: { size: 10_000n, max: 30 } };

export interface OwnerWallets {
  wallets: Address[];
  /** Set when the network refused the event search: only the wallets this browser knows are listed. */
  searchError: string | null;
}

/** The owner's agent wallets on a network: the factory's events (where the RPC allows) and the ones this browser knows. */
export async function ownerAgentWallets(client: PublicClient, chainId: number, owner: Address, known: readonly Address[]): Promise<OwnerWallets> {
  const factory = agentWalletFactory(chainId);
  if (!factory) return { wallets: [...known], searchError: null };
  let found: Address[] = [];
  let searchError: string | null = null;
  try {
    const r = LOG_RANGE[chainId] ?? { size: 5_000_000n, max: 20 };
    found = await findAgentWallets(client, { chainId, owner, factory, rangeSize: r.size, maxRanges: r.max });
  } catch (e) {
    searchError = (e as { shortMessage?: string }).shortMessage ?? (e as Error).message?.split('\n')[0] ?? 'the network refused the search';
  }
  const all = [...found];
  for (const k of known) if (!all.some((x) => same(x, k))) all.push(k);
  return { wallets: all, searchError };
}

export interface AgentWalletView extends AgentWalletState {
  assets: AgentAssetInfo[];
}

/** One wallet with every capped asset named (the page's list, else symbol and decimals read from the token). */
export async function readAgentWalletView(client: PublicClient, chainId: number, wallet: Address): Promise<AgentWalletView> {
  const s = await readAgentWallet(client, chainId, wallet, agentWalletFactory(chainId));
  const assets = agentAssets(chainId);
  for (const c of s.caps) {
    if (assets.some((a) => same(a.address, c.asset))) continue;
    const [symbol, decimals] = await Promise.all([client.readContract({ address: c.asset, abi: erc20Abi, functionName: 'symbol' }).catch(() => `${c.asset.slice(0, 6)}…`), client.readContract({ address: c.asset, abi: erc20Abi, functionName: 'decimals' }).catch(() => 0)]);
    assets.push({ address: c.asset, symbol: String(symbol).slice(0, 16), decimals: Number(decimals) });
  }
  return { ...s, assets };
}

/** Balances the wallet holds of the page's assets that have no cap (deposited but not usable by the agent). */
export async function uncappedBalances(client: PublicClient, s: AgentWalletView): Promise<{ asset: AgentAssetInfo; balance: bigint }[]> {
  const out: { asset: AgentAssetInfo; balance: bigint }[] = [];
  await Promise.all(
    s.assets.map(async (a) => {
      if (s.caps.some((c) => same(c.asset, a.address))) return;
      const balance = (await client.readContract({ address: a.address, abi: erc20Abi, functionName: 'balanceOf', args: [s.wallet] }).catch(() => 0n)) as bigint;
      if (balance > 0n) out.push({ asset: a, balance });
    }),
  );
  return out;
}

export function assetOf(s: Pick<AgentWalletView, 'assets'>, address: string): AgentAssetInfo {
  return s.assets.find((a) => same(a.address, address)) ?? { address: getAddress(address), symbol: `${address.slice(0, 6)}…`, decimals: 0 };
}

/** Reads the revert data from a viem error, if any. */
function revertData(e: unknown): Hex | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur; i++) {
    const d = (cur as { data?: unknown }).data;
    if (typeof d === 'string' && d.startsWith('0x')) return d as Hex;
    if (d && typeof d === 'object' && typeof (d as { data?: unknown }).data === 'string') return (d as { data: Hex }).data;
    const raw = (cur as { raw?: unknown }).raw;
    if (typeof raw === 'string' && raw.startsWith('0x')) return raw as Hex;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * The transaction as the wallet will get it: simulated from the owner (a refusal comes back in plain words, before the
 * wallet opens) and with an explicit gas limit from the estimate, below Base's 2^24 cap.
 */
export async function prepareOwnerTx(client: PublicClient, from: Address, tx: AgentOwnerTx): Promise<BuiltTx & { description: string; gasEstimate: bigint }> {
  let gasEstimate: bigint;
  try {
    gasEstimate = await client.estimateGas({ account: from, to: tx.to, data: tx.data, value: tx.value });
  } catch (e) {
    const data = revertData(e);
    const why = data ? explainAgentRevert(data) : ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message?.split('\n')[0] ?? 'unknown error');
    throw new AgentWalletError(`This would fail: ${why}. Nothing was sent.`);
  }
  return { chainId: tx.chainId, to: tx.to, data: tx.data, value: tx.value, gas: agentGasLimit(gasEstimate), description: tx.description, gasEstimate };
}

/** The address the factory will give the new wallet. */
export async function predictAgentWallet(client: PublicClient, factory: Address, owner: Address, salt: Hex, policy: AgentPolicy): Promise<Address> {
  return (await client.readContract({ address: factory, abi: AGENT_WALLET_FACTORY_ABI, functionName: 'predictWallet', args: [owner, salt, policy] })) as Address;
}

/** Checks that a pasted address is an agent wallet from Omega's factory on this network, owned by `owner`. */
export async function checkAddedWallet(client: PublicClient, chainId: number, wallet: Address, owner: Address): Promise<void> {
  const factory = agentWalletFactory(chainId);
  if (!factory) throw new AgentWalletError('Agent wallets are not on this network yet.');
  const isWallet = (await client.readContract({ address: factory, abi: AGENT_WALLET_FACTORY_ABI, functionName: 'isWallet', args: [wallet] })) as boolean;
  if (!isWallet) throw new AgentWalletError('This address is not an agent wallet made by Omega’s factory on this network.');
  const s = await readAgentWallet(client, chainId, wallet, factory);
  if (!same(s.owner, owner)) throw new AgentWalletError(`This agent wallet belongs to ${s.owner}, not to the connected wallet.`);
}

export const AGENT_DOCS_URL = 'https://docs.omegavault.tech/developers/agents';

/** The MCP server settings for the agent's machine, and the line that tells the agent which wallet is its own. */
export function mcpSnippet(chainId: number, wallet: string): { config: string; instruction: string } {
  const env: Record<string, string> = { OMEGA_AGENT_SIGNER: '1', OMEGA_AGENT_PASSPHRASE: '<a long passphrase, kept on the agent’s machine>' };
  const config = JSON.stringify({ mcpServers: { omega: { command: 'npx', args: ['-y', '@omegavaultrh/mcp'], env } } }, null, 2);
  const net = chainId === 8453 ? 'Base (chain 8453)' : 'Robinhood Chain (chain 4663)';
  const instruction = `Your Omega agent wallet is ${getAddress(wallet)} on ${net}. Pass it as agentWallet (and chainId ${chainId}) to omega_swap_build, omega_bridge_build and omega_send_build, then send with omega_agent_execute. Check what is left with omega_agent_wallet_read.`;
  return { config, instruction };
}
