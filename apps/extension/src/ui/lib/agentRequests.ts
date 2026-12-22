/**
 * Requests from AI agents on the user's v2 agent wallets (docs/agents/agent-wallets.md, "Version 2"): the wallets the
 * v2 factory created for the watched address (its WalletCreated events), the requests still open on each (Proposed
 * events from the wallet's creation block, at most 7 days back; status read on chain), and the owner's approve / reject as a reviewed `agent_wallet` job.
 * Read-only here: the extension never signs on its own; the job goes through the usual review and signing. Where the
 * v2 factory is not in the deployments file of the network, there is nothing to show (and nothing is searched).
 */
import { getAddress, keccak256, type Address, type Hex } from 'viem';
import { agentExpectedOutflow, agentPolicyProblems, agentWalletFactoryV2, plantedWalletWarning, readAgentWalletOrigin, buildAgentOwnerTx, describeAgentCall, agentWalletCreationBlock, findAgentWalletRecords, listAgentProposals, readAgentWallet, type AgentAssetInfo, type AgentLogSearch, type AgentProposal } from '@omega/chain';
import { rc, preSignCheck, tokensFor } from './chain.ts';
import { fmt } from '../parts.tsx';

/**
 * How event searches start per network; they adapt to the RPC (searchAgentLogs): Robinhood Chain's public RPC takes
 * millions of blocks per request, a dedicated Base RPC (the build's Base RPC URL) thousands. Base's public RPC refuses
 * every search: then nothing is listed here (the web app's Agents page can look a request up by its transaction).
 */
const FACTORY_BLOCK = new Map<string, bigint>();
const SEARCH: Readonly<Record<number, AgentLogSearch>> = { 4663: { rangeSize: 5_000_000n, maxRequests: 40 }, 8453: { rangeSize: 50_000n, minRange: 500n, maxRequests: 120 }, 10: { rangeSize: 50_000n, minRange: 500n, maxRequests: 120 }, 42161: { rangeSize: 10_000n, minRange: 500n, maxRequests: 120 }, 130: { rangeSize: 50_000n, minRange: 500n, maxRequests: 120 }, 1: { rangeSize: 10_000n, minRange: 500n, maxRequests: 120 } };
export const AGENT_REQUEST_TTL_MS = 5 * 60_000;

export interface AgentRequestView {
  chainId: number;
  wallet: Address;
  proposal: AgentProposal;
  /** Each call in plain words. */
  words: string[];
  /** What would leave the wallet, formatted. */
  outflow: string[];
  /**
   * Read before approving (security review 2026-12): the wallet was created by someone other than the owner (it may be
   * planted, SEC-A2-05), or its policy has unsafe rules (SEC-A2-01..03). Empty when there is nothing to flag.
   */
  warnings: string[];
}

/** Agent wallets are offered with requests only where the v2 factory is deployed. */
export const agentRequestsOffered = (chainId: number): boolean => !!agentWalletFactoryV2(chainId) && !!SEARCH[chainId];

function assetsFor(chainId: number): AgentAssetInfo[] {
  return tokensFor(chainId).map((t) => ({ address: t.address === 'native' ? '0x0000000000000000000000000000000000000000' : getAddress(t.address), symbol: t.symbol, decimals: t.decimals }));
}

/** Open requests on every v2 agent wallet `owner` owns on `chainId`. Empty where v2 is not deployed. */
export async function openAgentRequests(chainId: number, owner: Address): Promise<AgentRequestView[]> {
  const factory = agentWalletFactoryV2(chainId);
  const search = SEARCH[chainId];
  if (!factory || !search) return [];
  const client = rc(chainId).client;
  // The factory's first block with code (found once per session): the search never scans history from block 0.
  const key = `${chainId}:${factory.toLowerCase()}`;
  if (!FACTORY_BLOCK.has(key)) {
    const b = await agentWalletCreationBlock(client, { chainId, wallet: factory }).catch(() => null);
    if (b !== null) FACTORY_BLOCK.set(key, b);
  }
  const fromBlock = FACTORY_BLOCK.get(key);
  const wallets = await findAgentWalletRecords(client, { chainId, owner, factory, search, ...(fromBlock !== undefined ? { fromBlock } : {}) });
  const assets = assetsFor(chainId);
  const out: AgentRequestView[] = [];
  for (const { wallet, block, txHash } of wallets) {
    const s = await readAgentWallet(client, chainId, wallet, undefined, { factoryV2: factory });
    // Ownership can move: only the current owner can decide.
    if (s.version !== 2 || s.owner.toLowerCase() !== owner.toLowerCase()) continue;
    const origin = await readAgentWalletOrigin(client, chainId, wallet, { txHash, block, factories: [factory] });
    const planted = plantedWalletWarning(s, origin);
    const warnings = [...(planted ? [planted] : []), ...agentPolicyProblems(chainId, 2, s)];
    // Searched from the wallet's creation block (its WalletCreated event above), and for open ones the last 7 days.
    const list = await listAgentProposals(client, { wallet, search, onlyPending: true, createdBlock: block, ...(s.proposalCount !== undefined ? { proposalCount: s.proposalCount } : {}) });
    for (const p of list) {
      const outflow = [...agentExpectedOutflow(s, p.calls)].map(([a, v]) => {
        const x = assets.find((y) => y.address.toLowerCase() === a);
        return x ? `${fmt(v, x.decimals, 8)} ${x.symbol}` : `${v} base units of ${a}`;
      });
      out.push({ chainId, wallet, proposal: p, words: p.calls.map((c) => describeAgentCall(chainId, c, assets)), outflow, warnings });
    }
  }
  return out;
}

export interface AgentJobPayload {
  kind: 'agent_wallet';
  idempotencyKey: string;
  material: { chainId: number; from: `0x${string}`; to: `0x${string}`; assetId: string; amountRaw: string; valueRaw: string; calldataHash: Hex; recipient?: `0x${string}` };
  tx: { to: `0x${string}`; data: Hex; value: string; chainId: number };
  quote: { quoteId: string; expiresAt: number; providerId: string };
  summary: string;
  display: Record<string, string>;
}

/** The owner's approve or reject of one request, simulated from the owner, as a `jobs.create` payload. */
export async function prepareAgentDecision(owner: Address, r: AgentRequestView, decision: 'approve' | 'reject'): Promise<{ ok: true; job: AgentJobPayload } | { ok: false; reason: string }> {
  const p = r.proposal;
  const tx = decision === 'approve' ? buildAgentOwnerTx(r.chainId, r.wallet, { kind: 'approveProposal', hash: p.hash, calls: p.calls, summary: r.words.join('; then ').slice(0, 200) }) : buildAgentOwnerTx(r.chainId, r.wallet, { kind: 'rejectProposal', hash: p.hash });
  let check;
  try {
    check = await preSignCheck(r.chainId, owner, { to: tx.to, data: tx.data, value: 0n });
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  }
  const calldataHash = keccak256(tx.data);
  const block = await rc(r.chainId).client.getBlockNumber();
  const what = decision === 'approve' ? `Approve agent request #${p.id}` : `Reject agent request #${p.id}`;
  return {
    ok: true,
    job: {
      kind: 'agent_wallet',
      idempotencyKey: `ag_${keccak256(new TextEncoder().encode(`${decision}:${owner}:${calldataHash}:${block}`)).slice(2, 34)}`,
      material: { chainId: r.chainId, from: getAddress(owner), to: getAddress(r.wallet), assetId: `${r.chainId}:native`, amountRaw: '0', valueRaw: '0', calldataHash },
      tx: { to: getAddress(r.wallet), data: tx.data, value: '0', chainId: r.chainId },
      quote: { quoteId: `agent:${block}:${calldataHash.slice(0, 18)}`, expiresAt: Date.now() + AGENT_REQUEST_TTL_MS, providerId: 'agent-wallet' },
      summary: `${what} on ${r.wallet.slice(0, 8)}…`.slice(0, 200),
      display: {
        amount: decision === 'approve' ? (r.outflow.length ? `Leaves the agent wallet: ${r.outflow.join(', ')}` : 'No asset leaves the agent wallet') : 'Nothing moves',
        balanceChange: 'Your own wallet pays the network fee only',
        route: (decision === 'approve' ? `approveProposal on ${r.wallet}: ${r.words.join('; then ')}` : `rejectProposal on ${r.wallet}`).slice(0, 400),
        permissions: decision === 'approve' ? 'Runs exactly these calls once, now, without the agent’s limits; every other rule of the wallet still applies' : 'Ends the request; the agent can ask again',
        ...(decision === 'approve' && r.warnings.length ? { warning: r.warnings.join(' ').slice(0, 400) } : {}),
        requestedBy: `Agent ${p.agent} · open until ${new Date(Number(p.expiresAt) * 1000).toISOString().replace('.000Z', ' UTC')}`,
        feeProvider: check.feeNetwork,
        feeOmega: 'None',
        simulation: check.simulation,
      },
    },
  };
}
