/**
 * Public revenue/transparency API client . The hosted API is https://api.omegavault.tech; this client defines the
 * typed, versioned, OpenAPI-shaped contract the services track implements.
 * All amounts are base-unit decimal strings on the wire and bigint after validation. Public aggregate data needs
 * no wallet auth; the client never sends addresses unless a method explicitly takes one.
 *
 *   GET /v1/revenue/summary?chainId=&from=&to=          → RevenueSummary
 *   GET /v1/revenue/receipts?chainId=&cursor=&limit=    → Page<RevenueReceipt>
 *   GET /v1/rewards/epochs?cursor=&limit=               → Page<RewardEpoch>
 *   GET /v1/buybacks?cursor=&limit=                     → Page<BuybackRecord>
 *   GET /v1/epochs/:epoch/proof/:address?chain=         → EpochProof (Merkle claims of one address; sends the address)
 *   GET /v1/meta                                        → ApiMeta (version, indexer lag, finalized block)
 *   GET /v1/agent-wallets/:chain/owner/:owner           → AgentPage<AgentWalletEntry> (sends the owner address)
 *   GET /v1/agent-wallets/:chain/:wallet/proposals      → AgentPage<AgentProposalEntry> (sends the wallet address)
 *   GET /v1/agent-wallets/:chain/:wallet/notes          → AgentPage<AgentNoteEntry> (sends the wallet address)
 *   errors: { error: { code, message, requestId } } with HTTP 4xx/5xx; 429 carries Retry-After.
 */
import { z } from 'zod';

const raw = z.string().regex(/^\d+$/).transform((s) => BigInt(s));
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => s.toLowerCase() as `0x${string}`);
const hash = z.string().regex(/^0x[0-9a-fA-F]{64}$/);

export const Provenance = z.object({
  source: z.enum(['onchain', 'offchain_disclosed']),
  chainId: z.number().int(),
  fromBlock: z.string().regex(/^\d+$/),
  toBlock: z.string().regex(/^\d+$/),
  finalizedBlock: z.string().regex(/^\d+$/),
  generatedAt: z.string(),
});

export const AssetAmount = z.object({ assetId: z.string(), symbol: z.string(), decimals: z.number().int().min(0).max(255), amount: raw });

export const RevenueSummary = z.object({
  apiVersion: z.literal('1'),
  provenance: Provenance,
  /** Per asset; amounts of different assets are never summed. */
  byAsset: z.array(
    z.object({
      asset: AssetAmount.omit({ amount: true }),
      realized: raw,
      pending: raw,
      allocated: z.object({ hoodlock: raw, lockers: raw, team: raw, dust: raw }),
      byProduct: z.array(z.object({ product: z.string(), amount: raw })),
    }),
  ),
  /** Fiat is secondary and optional, with pricing source and timestamp. */
  fiat: z.object({ currency: z.string(), source: z.string(), pricedAt: z.string(), total: z.string() }).nullable(),
});

export const RevenueReceipt = z.object({
  receiptId: z.string(),
  chainId: z.number().int(),
  asset: AssetAmount,
  sourceProduct: z.string(),
  status: z.enum(['received', 'settled', 'refunded', 'pending']),
  block: z.string().regex(/^\d+$/),
  txHash: hash,
  logIndex: z.number().int(),
});

export const RewardEpoch = z.object({
  epoch: z.number().int(),
  startsAt: z.string(),
  endsAt: z.string(),
  status: z.enum(['open', 'computing', 'published', 'settled', 'gated']),
  totalEligibleWeight: raw.nullable(),
  allocation: AssetAmount.nullable(),
  claimed: raw.nullable(),
  merkleRoot: hash.nullable(),
  methodologyUrl: z.string().url().nullable(),
});

export const EpochProof = z.object({
  epoch: z.coerce.number().int(),
  chainId: z.number().int(),
  distributor: addr,
  root: hash,
  account: addr,
  claims: z.array(z.object({ asset: addr, amount: raw, leaf: hash, proof: z.array(hash) })),
});

export const BuybackRecord = z.object({
  id: z.string(),
  reserved: AssetAmount,
  purchased: AssetAmount.nullable(),
  burn: z.object({ status: z.enum(['none', 'pending', 'burned', 'sent_to_dead_address']), txHash: hash.nullable(), block: z.string().nullable() }),
  purchaseTx: hash.nullable(),
  contract: addr.nullable(),
});

/**
 * Agent wallet index (/v1/agent-wallets/*): pointers to on-chain events for chains whose public RPC refuses log
 * searches. Every entry carries the transaction that emitted it; verify it by fetching that receipt and decoding the
 * log, and re-read ownership / request status / notes on chain. The index can leave entries out, never vouch for one.
 */
const txh = hash.transform((s) => s.toLowerCase() as `0x${string}`);
export const AgentWalletEntry = z.object({ wallet: addr, factory: addr, version: z.union([z.literal(1), z.literal(2)]), blockNumber: raw, txHash: txh });
export const AgentProposalStatus = z.enum(['pending', 'executed', 'rejected', 'cancelled']);
export const AgentProposalEntry = z.object({ hash: txh, id: raw, agent: addr, expiresAt: raw, blockNumber: raw, txHash: txh, status: AgentProposalStatus });
export const AgentNoteEntry = z.object({ note: raw, allowed: z.boolean(), used: z.boolean(), blockNumber: raw, txHash: txh });
export const agentPage = <T extends z.ZodTypeAny>(item: T) => z.object({ chainId: z.number().int(), items: z.array(item), nextCursor: z.string().nullable(), indexedTo: raw });

export const ApiMeta = z.object({ apiVersion: z.literal('1'), indexerLagBlocks: z.number().int(), finalizedBlock: z.string(), chains: z.array(z.number().int()) });

export const page = <T extends z.ZodTypeAny>(item: T) => z.object({ items: z.array(item), nextCursor: z.string().nullable() });
export const ApiErrorBody = z.object({ error: z.object({ code: z.string(), message: z.string(), requestId: z.string().optional() }) });

export type RevenueSummaryT = z.output<typeof RevenueSummary>;
export type RevenueReceiptT = z.output<typeof RevenueReceipt>;
export type RewardEpochT = z.output<typeof RewardEpoch>;
export type BuybackRecordT = z.output<typeof BuybackRecord>;
export type ApiMetaT = z.output<typeof ApiMeta>;
export type AgentWalletEntryT = z.output<typeof AgentWalletEntry>;
export type AgentProposalEntryT = z.output<typeof AgentProposalEntry>;
export type AgentNoteEntryT = z.output<typeof AgentNoteEntry>;
export interface Page<T> { items: T[]; nextCursor: string | null }
/** One page of the agent wallet index. `indexedTo`: last block indexed (inclusive); newer activity is not listed yet. */
export interface AgentPage<T> extends Page<T> { chainId: number; indexedTo: bigint }

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;
  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface RevenueApiOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export interface AgentPageQuery {
  limit?: number;
  cursor?: string;
}

/** Path segments are validated before they reach the URL (no traversal, no query smuggling). */
function chainSeg(chainId: number): string {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new ApiError(0, 'invalid_request', 'chainId must be a positive integer');
  return String(chainId);
}
function addrSeg(a: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new ApiError(0, 'invalid_request', 'address must be a 0x-prefixed 20-byte hex address');
  return a.toLowerCase();
}

export function createRevenueApiClient(opts: RevenueApiOptions = {}) {
  const baseUrl = opts.baseUrl;
  const f = opts.fetch ?? globalThis.fetch;
  async function get<T extends z.ZodTypeAny>(path: string, schema: T, query: Record<string, string | number | undefined> = {}): Promise<z.output<T>> {
    if (!baseUrl) throw new ApiError(0, 'not_deployed', 'No API address given. The public API is at https://api.omegavault.tech; pass it as baseUrl.');
    const url = new URL(path, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 15_000);
    let res: Response;
    try {
      res = await f(url, { headers: { accept: 'application/json' }, signal: ctrl.signal, credentials: 'omit' });
    } catch (e) {
      throw new ApiError(0, 'network', (e as Error).message);
    } finally {
      clearTimeout(timer);
    }
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
      const parsed = ApiErrorBody.safeParse(body);
      const ra = res.headers.get('retry-after');
      throw new ApiError(res.status, parsed.success ? parsed.data.error.code : 'http_error', parsed.success ? parsed.data.error.message : `HTTP ${res.status}`, ra ? Number(ra) : undefined);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) throw new ApiError(res.status, 'invalid_response', `response failed validation: ${parsed.error.issues[0]?.message ?? ''}`);
    return parsed.data;
  }
  return {
    meta: () => get('v1/meta', ApiMeta),
    revenueSummary: (q: { chainId?: number; from?: string; to?: string } = {}) => get('v1/revenue/summary', RevenueSummary, q),
    revenueReceipts: (q: { chainId?: number; cursor?: string; limit?: number } = {}) => get('v1/revenue/receipts', page(RevenueReceipt), q),
    rewardEpochs: (q: { cursor?: string; limit?: number } = {}) => get('v1/rewards/epochs', page(RewardEpoch), q),
    buybacks: (q: { cursor?: string; limit?: number } = {}) => get('v1/buybacks', page(BuybackRecord), q),
    /**
     * v1 and v2 agent wallets created for `owner` on `chainId`, newest first (sends the owner address). 404
     * `not_found` when agent wallets are not indexed on that chain. Re-check `owner()` on chain.
     */
    agentWalletsOf: async (chainId: number, owner: string, q: AgentPageQuery = {}): Promise<AgentPage<AgentWalletEntryT>> =>
      get(`v1/agent-wallets/${chainSeg(chainId)}/owner/${addrSeg(owner)}`, agentPage(AgentWalletEntry), { limit: q.limit, cursor: q.cursor }),
    /**
     * Requests (proposals) of a v2 agent wallet, newest first, with the indexed status (sends the wallet address). No
     * calldata: decode the Proposed log from the `txHash` receipt. 404 for a wallet the index does not know.
     */
    agentWalletProposals: async (chainId: number, wallet: string, q: AgentPageQuery = {}): Promise<AgentPage<AgentProposalEntryT>> =>
      get(`v1/agent-wallets/${chainSeg(chainId)}/${addrSeg(wallet)}/proposals`, agentPage(AgentProposalEntry), { limit: q.limit, cursor: q.cursor }),
    /** Notes of a v2 agent wallet: allowed now, used ever, last change; newest change first (sends the wallet address). */
    agentWalletNotes: async (chainId: number, wallet: string, q: AgentPageQuery = {}): Promise<AgentPage<AgentNoteEntryT>> =>
      get(`v1/agent-wallets/${chainSeg(chainId)}/${addrSeg(wallet)}/notes`, agentPage(AgentNoteEntry), { limit: q.limit, cursor: q.cursor }),
    /** Claims of `address` in `epoch` (this request sends the address to the API). */
    epochProof: (epoch: number, address: string, q: { chain?: number } = {}) => get(`v1/epochs/${epoch}/proof/${address.toLowerCase()}`, EpochProof, q),
  };
}

export type RevenueApiClient = ReturnType<typeof createRevenueApiClient>;
