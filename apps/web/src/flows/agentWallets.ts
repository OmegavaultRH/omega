/**
 * Agent wallets, owner side (/agents): which assets the page offers per network, the wallets of the connected owner
 * (factory events, plus the wallets this browser made or added), reading one wallet with its assets named, and preparing
 * an owner transaction (simulated with the owner as sender, with an explicit gas limit below Base's 2^24 cap). The
 * contract logic, ABIs and builders are shared with the MCP server in @omega/chain (agentWallet.ts).
 */
import { z } from 'zod';
import { erc20Abi, getAddress, parseAbi, type Address, type Hex, type PublicClient } from 'viem';
import { AGENT_ETH_ASSET, AGENT_WALLET_FACTORY_ABI, AGENT_WALLET_V2_ABI, AgentWalletError, agentGasLimit, agentPolicyProblems, plantedWalletWarning, readAgentWalletOrigin, type AgentWalletOrigin, agentWalletCreationBlock, agentWalletFactory, agentWalletFactoryV2, explainAgentRevert, findAgentWalletRecords, predictAgentWalletAddress, readAgentWallet, searchAgentProposals, type AgentAssetInfo, type AgentLogSearch, type AgentOwnerTx, type AgentProposalResult, type AgentWalletPlan, type AgentWalletState } from '@omega/chain';
import { livePrivacyStatic, newSecrets, noteId, NATIVE, secretsRecord, type Note, type VaultContents } from '@omega/privacy';
import { networkByChainId } from '@omega/domain';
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
/** `fromBlock`: a block no later than the wallet's creation, when this browser made it (bounds the search for requests). */
const KnownSchema = z.array(z.object({ chainId: z.number().int(), owner: z.string().regex(/^0x[0-9a-fA-F]{40}$/), wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/), addedAt: z.number(), fromBlock: z.string().regex(/^\d{1,20}$/).optional() }));
export type KnownAgentWallet = z.infer<typeof KnownSchema>[number];
export const knownAgentWalletsStore = createStore<KnownAgentWallet[]>(load('agentWallets', KnownSchema, []));
knownAgentWalletsStore.subscribe(() => save('agentWallets', knownAgentWalletsStore.get()));

export function rememberAgentWallet(chainId: number, owner: string, wallet: string, now = Date.now(), fromBlock?: bigint): void {
  knownAgentWalletsStore.set((all) => (all.some((x) => x.chainId === chainId && same(x.owner, owner) && same(x.wallet, wallet)) ? all : [{ chainId, owner: lc(owner), wallet: lc(wallet), addedAt: now, ...(fromBlock !== undefined ? { fromBlock: fromBlock.toString() } : {}) }, ...all]));
}

/** A block no later than the wallet's creation, if this browser made it. */
export function knownAgentWalletBlock(all: readonly KnownAgentWallet[], chainId: number, wallet: string): bigint | undefined {
  const b = all.find((x) => x.chainId === chainId && same(x.wallet, wallet) && x.fromBlock)?.fromBlock;
  return b ? BigInt(b) : undefined;
}
export function forgetAgentWallet(chainId: number, owner: string, wallet: string): void {
  knownAgentWalletsStore.set((all) => all.filter((x) => !(x.chainId === chainId && same(x.owner, owner) && same(x.wallet, wallet))));
}
export function knownAgentWallets(all: readonly KnownAgentWallet[], chainId: number, owner: string): Address[] {
  return all.filter((x) => x.chainId === chainId && same(x.owner, owner)).map((x) => getAddress(x.wallet));
}

/**
 * How event searches start per network; they adapt to what the RPC accepts (searchAgentLogs). Robinhood Chain's public
 * RPC takes millions of blocks per request, the dedicated Base RPC (VITE_OMEGA_BASE_RPC_URL, used by readClient when
 * the build has it) thousands; Base's public RPC refuses every search, so the page falls back to what it knows.
 */
// The next networks' public RPCs: OP Mainnet like Base; Arbitrum One and Ethereum start at 10,000 blocks and adapt.
export const AGENT_LOG_SEARCH: Readonly<Record<number, AgentLogSearch>> = { 4663: { rangeSize: 5_000_000n, maxRequests: 60 }, 8453: { rangeSize: 50_000n, minRange: 500n, maxRequests: 150, retries: 1 }, 10: { rangeSize: 50_000n, minRange: 500n, maxRequests: 150, retries: 1 }, 42161: { rangeSize: 10_000n, minRange: 500n, maxRequests: 150, retries: 1 }, 130: { rangeSize: 50_000n, minRange: 500n, maxRequests: 150, retries: 1 }, 1: { rangeSize: 10_000n, minRange: 500n, maxRequests: 150, retries: 1 } };
const searchFor = (chainId: number): AgentLogSearch => AGENT_LOG_SEARCH[chainId] ?? { rangeSize: 5_000_000n, maxRequests: 60 };

export interface OwnerWallets {
  wallets: Address[];
  /** Set when the network refused the event search: only the wallets this browser knows are listed. */
  searchError: string | null;
}

/**
 * The owner's agent wallets on a network: the events of each deployed factory (v2 first, then v1; where the RPC
 * allows) and the ones this browser knows.
 */
export async function ownerAgentWallets(client: PublicClient, chainId: number, owner: Address, known: readonly Address[], index?: AgentWalletIndex): Promise<OwnerWallets> {
  const factories = [agentWalletFactoryV2(chainId), agentWalletFactory(chainId)].filter((f): f is Address => !!f);
  if (!factories.length) return { wallets: [...known], searchError: null };
  const found: Address[] = [];
  let searchError: string | null = null;
  for (const factory of factories) {
    try {
      // The v1 factory's deployment block is known; the v2 factory's is found once (its first block with code) and kept,
      // so the search never scans history from block 0.
      const fromBlock = same(factory, agentWalletFactory(chainId) ?? '0x') ? undefined : await creationBlockOf(client, chainId, factory);
      for (const r of await findAgentWalletRecords(client, { chainId, owner, factory, search: searchFor(chainId), ...(fromBlock !== undefined ? { fromBlock } : {}) })) {
        if (!found.some((x) => same(x, r.wallet))) found.push(r.wallet);
        rememberCreationBlock(chainId, r.wallet, r.block);
      }
    } catch (e) {
      searchError ??= (e as { shortMessage?: string }).shortMessage ?? (e as Error).message?.split('\n')[0] ?? 'the network refused the search';
    }
  }
  // The network refused: Omega's index (only then, so the owner's address is sent only when needed). Each entry is
  // checked on chain: made by one of Omega's factories here and owned by `owner` now.
  if (searchError !== null && index) {
    const entries = await index.walletsOf(chainId, owner).catch(() => []);
    const ok = await Promise.all(entries.map(async (e) => (await isOwnedAgentWallet(client, chainId, e.wallet, owner).catch(() => false)) ? e : null));
    let added = 0;
    for (const e of ok) {
      if (!e) continue;
      rememberCreationBlock(chainId, e.wallet, e.blockNumber);
      if (!found.some((x) => same(x, e.wallet))) (found.push(getAddress(e.wallet)), added++);
    }
    if (added || entries.length) searchError = null;
  }
  const all = [...found];
  for (const k of known) if (!all.some((x) => same(x, k))) all.push(k);
  return { wallets: all, searchError };
}

/**
 * Omega's index of agent wallets (services/indexer, served by the API; @omega/sdk agentWalletsOf /
 * agentWalletProposals). A hint only: wallets are checked on chain, requests are read from their own receipts.
 */
export interface AgentWalletIndex {
  walletsOf(chainId: number, owner: Address): Promise<{ wallet: Address; blockNumber: bigint }[]>;
  requestTxs(chainId: number, wallet: Address): Promise<Hex[]>;
}

/** Made by one of Omega's agent wallet factories on this network and owned by `owner` now. */
export async function isOwnedAgentWallet(client: PublicClient, chainId: number, wallet: Address, owner: Address): Promise<boolean> {
  const factories = [agentWalletFactory(chainId), agentWalletFactoryV2(chainId)].filter((f): f is Address => !!f);
  const made = await Promise.all(factories.map((f) => client.readContract({ address: f, abi: AGENT_WALLET_FACTORY_ABI, functionName: 'isWallet', args: [wallet] }) as Promise<boolean>));
  if (!made.some(Boolean)) return false;
  return same((await client.readContract({ address: wallet, abi: AGENT_WALLET_V2_ABI, functionName: 'owner' })) as Address, owner);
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

/** The address the factory (of the plan's version) will give the new wallet. */
export async function predictAgentWallet(client: PublicClient, factory: Address, plan: Pick<AgentWalletPlan, 'version' | 'owner' | 'salt' | 'policy'>): Promise<Address> {
  return predictAgentWalletAddress(client, factory, plan);
}

/** Checks that a pasted address is an agent wallet from one of Omega's factories on this network, owned by `owner`. */
export async function checkAddedWallet(client: PublicClient, chainId: number, wallet: Address, owner: Address): Promise<void> {
  const factories = [agentWalletFactory(chainId), agentWalletFactoryV2(chainId)].filter((f): f is Address => !!f);
  if (!factories.length) throw new AgentWalletError('Agent wallets are not on this network yet.');
  const made = await Promise.all(factories.map((f) => client.readContract({ address: f, abi: AGENT_WALLET_FACTORY_ABI, functionName: 'isWallet', args: [wallet] }) as Promise<boolean>));
  if (!made.some(Boolean)) throw new AgentWalletError('This address is not an agent wallet made by Omega’s factory on this network.');
  const s = await readAgentWallet(client, chainId, wallet, agentWalletFactory(chainId));
  if (!same(s.owner, owner)) throw new AgentWalletError(`This agent wallet belongs to ${s.owner}, not to the connected wallet.`);
}

// ---- what this browser learned about v2 wallets: creation blocks and request transactions (public data only) ----
const HintsSchema = z.object({
  blocks: z.record(z.string(), z.string().regex(/^\d{1,20}$/)),
  requestTxs: z.record(z.string(), z.array(z.string().regex(/^0x[0-9a-f]{64}$/)).max(64)),
});
export type AgentWalletHints = z.infer<typeof HintsSchema>;
export const agentWalletHintsStore = createStore<AgentWalletHints>(load('agentWalletHints', HintsSchema, { blocks: {}, requestTxs: {} }));
agentWalletHintsStore.subscribe(() => save('agentWalletHints', agentWalletHintsStore.get()));
const hintKey = (chainId: number, wallet: string) => `${chainId}:${lc(wallet)}`;

/** The block a wallet was created in (from its WalletCreated event or found once), kept for later searches. */
export function rememberCreationBlock(chainId: number, wallet: string, block: bigint): void {
  const k = hintKey(chainId, wallet);
  const cur = agentWalletHintsStore.get().blocks[k];
  if (cur !== undefined && BigInt(cur) <= block) return;
  agentWalletHintsStore.set((h) => ({ ...h, blocks: { ...h.blocks, [k]: block.toString() } }));
}

/** A transaction that made a request on `wallet` (the agent reports it), read from its receipt where searches fail. */
export function rememberRequestTx(chainId: number, wallet: string, txHash: string): void {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) throw new AgentWalletError('A transaction hash is 0x and 64 hex characters.');
  const k = hintKey(chainId, wallet);
  agentWalletHintsStore.set((h) => {
    const list = h.requestTxs[k] ?? [];
    return list.includes(lc(txHash)) ? h : { ...h, requestTxs: { ...h.requestTxs, [k]: [lc(txHash), ...list].slice(0, 64) } };
  });
}

export function requestTxsOf(h: AgentWalletHints, chainId: number, wallet: string): Hex[] {
  return (h.requestTxs[hintKey(chainId, wallet)] ?? []) as Hex[];
}

/**
 * A block no later than the wallet's creation: this browser's record (made here, or seen in the factory's events), else
 * found on chain once (past code, else the factory's event; agentWalletCreationBlock) and remembered.
 */
export async function creationBlockOf(client: PublicClient, chainId: number, wallet: Address, known?: bigint): Promise<bigint | undefined> {
  const saved = agentWalletHintsStore.get().blocks[hintKey(chainId, wallet)];
  const best = [known, saved !== undefined ? BigInt(saved) : undefined].filter((x): x is bigint => x !== undefined).sort((a, b) => (a < b ? -1 : 1))[0];
  if (best !== undefined) return best;
  const b = await agentWalletCreationBlock(client, { chainId, wallet, factory: agentWalletFactoryV2(chainId), search: searchFor(chainId) }).catch(() => null);
  if (b !== null) rememberCreationBlock(chainId, wallet, b);
  return b ?? undefined;
}

/**
 * Open requests (v2) of one wallet, newest first: from the receipts of the request transactions this browser knows
 * (`txHashes`), then an event search from the wallet's creation block (no older than 7 days: no request lives longer).
 * Where the network refuses the search, `complete` is false and only the known ones are listed.
 */
export async function pendingAgentProposals(client: PublicClient, chainId: number, wallet: Address, proposalCount?: bigint, createdFrom?: bigint, txHashes: readonly Hex[] = [], index?: AgentWalletIndex): Promise<AgentProposalResult> {
  const createdBlock = await creationBlockOf(client, chainId, wallet, createdFrom);
  const q = { wallet, onlyPending: true, search: searchFor(chainId), ...(proposalCount !== undefined ? { proposalCount } : {}), ...(createdBlock !== undefined ? { createdBlock } : {}) };
  const r = await searchAgentProposals(client, { ...q, txHashes });
  if (r.complete || !index) return r;
  // The network refused the search: the request transactions Omega's index knows, each read from its own receipt.
  const more = await index.requestTxs(chainId, wallet).catch(() => [] as Hex[]);
  if (!more.length) return r;
  const again = await searchAgentProposals(client, { ...q, txHashes: [...txHashes, ...more], search: { ...q.search, maxRequests: 1 } });
  return { ...again, searchError: again.complete ? null : (again.searchError ?? r.searchError) };
}

/**
 * Privacy pools a v2 agent wallet may deposit into with the owner's notes: the chain's classical Omega pools (quantum
 * pools need a per-note signing key, so they are left out) that the wallet has a rule for, with the pool's asset.
 */
export function agentNotePools(chainId: number, s: Pick<AgentWalletState, 'rules'>): { pool: Address; key: string; asset: AgentAssetInfo }[] {
  const live = livePrivacyStatic(chainId);
  if (!live) return [];
  const assets = agentAssets(chainId);
  const out: { pool: Address; key: string; asset: AgentAssetInfo }[] = [];
  for (const p of live.pools) {
    if (p.kind !== 'classical' || !s.rules.some((r) => same(r.target, p.address))) continue;
    const sym = p.key.replace(/^privacyPool/, '').toUpperCase();
    const asset = sym === 'ETH' ? assets[0]! : assets.find((a) => a.symbol.toUpperCase() === sym);
    if (asset) out.push({ pool: p.address, key: p.key, asset });
  }
  return out;
}

export const AGENT_DOCS_URL = 'https://docs.omegavault.tech/developers/agents';

/** The MCP server settings for the agent's machine, and the line that tells the agent which wallet is its own. */
export function mcpSnippet(chainId: number, wallet: string, version: 1 | 2 = 1): { config: string; instruction: string } {
  const env: Record<string, string> = { OMEGA_AGENT_SIGNER: '1', OMEGA_AGENT_PASSPHRASE: '<a long passphrase, kept on the agent’s machine>' };
  const config = JSON.stringify({ mcpServers: { omega: { command: 'npx', args: ['-y', '@omegavaultrh/mcp'], env } } }, null, 2);
  const remote = networkByChainId(chainId);
  const net = chainId === 8453 ? 'Base (chain 8453)' : remote && !remote.home ? `${remote.name} (chain ${chainId})` : 'Robinhood Chain (chain 4663)';
  const instruction = `Your Omega agent wallet is ${getAddress(wallet)} on ${net}. Pass it as agentWallet (and chainId ${chainId}) to omega_swap_build, omega_bridge_build and omega_send_build, then send with omega_agent_execute. Check what is left with omega_agent_wallet_read.${version === 2 ? ' When a batch is above the limits, ask me with omega_agent_propose and tell me the request’s transaction hash; check it with omega_agent_proposal_status.' : ''}`;
  return { config, instruction };
}

/**
 * Fresh privacy notes for an agent wallet's pool deposits (v2 NOTE rule). The secrets are made here, on the owner's
 * device, and kept in the owner's encrypted notes file as pending deposits into `pool` by the agent wallet (`depositor`:
 * the pool records the wallet as depositor, so its ragequit goes back to the wallet); only their precommitments go on
 * chain (setNotes). When the agent deposits with one, the Privacy page finds the deposit by its precommitment (the same
 * search as for any pending deposit) and the note becomes the owner's to withdraw. The agent never sees a secret.
 */
export function makeAgentNotes(chainId: number, pool: { pool: Address; asset: AgentAssetInfo }, count: number, now = Date.now(), wallet?: Address): { notes: Note[]; precommitments: bigint[] } {
  if (!Number.isInteger(count) || count < 1 || count > 32) throw new AgentWalletError('Make 1 to 32 notes at a time.');
  const notes: Note[] = [];
  for (let k = 0; k < count; k++) {
    const sec = newSecrets();
    notes.push({ id: noteId(), chainId, pool: getAddress(pool.pool), asset: same(pool.asset.address, AGENT_ETH_ASSET) ? NATIVE : getAddress(pool.asset.address), value: '0', ...secretsRecord(sec), status: 'pending', origin: { kind: 'deposit' }, ...(wallet ? { depositor: getAddress(wallet) } : {}), createdAt: now });
  }
  return { notes, precommitments: notes.map((n) => BigInt(n.precommitment)) };
}

/** The notes file with the agent's new notes added (no duplicates by precommitment). */
export function withAgentNotes(c: VaultContents, notes: readonly Note[], now = Date.now()): VaultContents {
  const have = new Set(c.notes.map((n) => n.precommitment));
  return { ...c, notes: [...c.notes, ...notes.filter((n) => !have.has(n.precommitment))], changedAt: now };
}

/**
 * Where one of the agent's notes stands, read on chain:
 *   waiting       registered on the wallet (isNote) and not used: the agent can deposit with it;
 *   used          the pool took a deposit with it (usedPrecommitments) but the notes file still has it pending: the
 *                 Privacy page's "Check for money sent to me" adds the deposit (leaf, value) to the note;
 *   landed        the notes file already has the deposit (unspent, spent or exited);
 *   unregistered  not registered and not used: never registered (the owner did not send setNotes) or taken back.
 */
export type AgentNoteState = 'waiting' | 'used' | 'landed' | 'unregistered';
export interface AgentNoteView {
  note: Note;
  state: AgentNoteState;
}

/**
 * The owner's notes made for `wallet`: deposits into a pool by the wallet (`depositor`), plus notes made before that
 * was recorded (pending, value 0, no depositor) that are registered on this wallet now (`registered`).
 */
export function agentNotesOf(c: Pick<VaultContents, 'notes'>, chainId: number, wallet: string, registered: ReadonlySet<string> = new Set()): Note[] {
  return c.notes.filter((n) => n.chainId === chainId && n.origin.kind === 'deposit' && (same(n.depositor, wallet) || (!n.depositor && n.value === '0' && n.status === 'pending' && registered.has(n.precommitment))));
}

const NOTE_READS = parseAbi(['function usedPrecommitments(uint256) view returns (bool)']);

/** isNote on the wallet and usedPrecommitments on the pool, for every candidate note (pending deposits on this chain). */
export async function agentNoteChainState(client: PublicClient, wallet: Address, notes: readonly Pick<Note, 'pool' | 'precommitment'>[]): Promise<Map<string, { registered: boolean; used: boolean }>> {
  const out = new Map<string, { registered: boolean; used: boolean }>();
  await Promise.all(
    notes.map(async (n) => {
      const pc = BigInt(n.precommitment);
      const [registered, used] = await Promise.all([client.readContract({ address: wallet, abi: AGENT_WALLET_V2_ABI, functionName: 'isNote', args: [pc] }) as Promise<boolean>, client.readContract({ address: getAddress(n.pool), abi: NOTE_READS, functionName: 'usedPrecommitments', args: [pc] }) as Promise<boolean>]);
      out.set(n.precommitment, { registered, used });
    }),
  );
  return out;
}

/** The agent's notes of `wallet` with their state (agentNoteChainState), newest first. */
export async function agentNoteViews(client: PublicClient, chainId: number, wallet: Address, c: Pick<VaultContents, 'notes'>): Promise<AgentNoteView[]> {
  const candidates = c.notes.filter((n) => n.chainId === chainId && n.origin.kind === 'deposit' && n.status === 'pending' && (same(n.depositor, wallet) || (!n.depositor && n.value === '0')));
  const st = await agentNoteChainState(client, wallet, candidates);
  const registered = new Set([...st].filter(([, v]) => v.registered).map(([k]) => k));
  return agentNotesOf(c, chainId, wallet, registered)
    .map((note): AgentNoteView => {
      if (note.status !== 'pending') return { note, state: 'landed' };
      const x = st.get(note.precommitment);
      return { note, state: x?.used ? 'used' : x?.registered ? 'waiting' : 'unregistered' };
    })
    .sort((a, b) => b.note.createdAt - a.note.createdAt);
}

/** A note made for the agent may be dropped from the file: never deposited, not registered, and taken back here or old enough that no setNotes for it can still be on its way. */
export const AGENT_NOTE_SETTLE_MS = 10 * 60_000;
export function droppableAgentNote(v: AgentNoteView, now = Date.now(), takenBack: ReadonlySet<string> = new Set()): boolean {
  return v.state === 'unregistered' && v.note.status === 'pending' && (takenBack.has(v.note.precommitment) || now - v.note.createdAt > AGENT_NOTE_SETTLE_MS);
}

/** The notes file without the given notes (by precommitment), only those still pending deposits of `wallet`'s agent. */
export function withoutAgentNotes(c: VaultContents, precommitments: ReadonlySet<string>, now = Date.now()): VaultContents {
  return { ...c, notes: c.notes.filter((n) => !(precommitments.has(n.precommitment) && n.status === 'pending' && n.origin.kind === 'deposit' && n.value === '0')), changedAt: now };
}

/**
 * What the owner must read before funding a wallet or approving its requests (security review 2026-12): a wallet that
 * someone else created in the owner's name (creation tx.from is not the owner; it may be planted, SEC-A2-05) and unsafe
 * rules in its policy (SEC-A2-01..03). Empty `warnings` when there is nothing to flag.
 */
export async function agentWalletRisk(client: PublicClient, chainId: number, s: AgentWalletState): Promise<{ origin: AgentWalletOrigin; warnings: string[] }> {
  const block = await creationBlockOf(client, chainId, s.wallet).catch(() => undefined);
  const origin = await readAgentWalletOrigin(client, chainId, s.wallet, { block: block ?? null });
  const planted = plantedWalletWarning(s, origin);
  return { origin, warnings: [...(planted ? [planted] : []), ...agentPolicyProblems(chainId, s.version, s)] };
}
