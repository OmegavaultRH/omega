/**
 * Any-token swaps on Robinhood Chain (4663), and on Base (8453) once Omega's swap contract is deployed there (Omega
 * routes only: no direct Uniswap route, no aggregators, no Pons on Base): pick any token by pasting its address or from tokens that recently got a
 * pool, check it with the token risk check, quote the best route, and run it:
 *   - once the Omega swap contract is in the deployments file (on 4663 the OmegaSwapRouter, live since 16 Dec 2026 with
 *     its venues on from deployment; else the earlier OmegaUniversalSwapAdapter): EVERY route the contract allows
 *     (Uniswap v2 / v3 / v4, Pons curve, one or two legs) runs through it and pays the Omega fee, with the rate read live
 *     (resolveOmegaFee + the contract's own currentFeeBps, which must agree);
 *   - before that, and while the contract's venues still wait out their 2-day switch-on timelock (read live: the
 *     Uniswap v3 router venue is not enabled yet): all-Uniswap-v3 routes run straight on SwapRouter02 (no Omega fee);
 *     other routes are price-only, and the page says when the Omega swap contract opens.
 *
 * Identity is ALWAYS the contract address. Names and symbols come from the token itself and can be fake.
 */
import { decodeFunctionData, encodeFunctionData, getAddress, parseAbi, toFunctionSelector, type Hex } from 'viem';
import {
  APPROVED_V4_HOOKS,
  buildExactInputPathTx,
  buildUniversalSwapTx,
  checkRouteTwap,
  checkUniversalRoute,
  decodeV3Path,
  DEFAULT_FEE_ASSETS,
  DEFAULT_STABLE_ASSETS,
  defaultUniversalFeeBps,
  estimateFees,
  formatBps,
  isKnownToken,
  quoteAnyTokenRoute,
  randomUniversalNonce,
  readTokenMetadata,
  readUniversalFeeBps,
  readUniversalVenueStatus,
  formatOpensAt,
  isSwapRouter,
  isOpStack,
  omegaDeployment,
  opStackDataFee,
  UNIVERSAL_LEG_KIND,
  recentPoolTokens,
  resolveOmegaFee,
  shortAddress,
  summarizeTwap,
  toUniversalQuoteStruct,
  UNISWAP_V3_DEPLOYMENTS,
  UNIVERSAL_ADAPTER_ABI,
  UNIVERSAL_ADAPTER_DEPLOYMENTS,
  type AnyTokenRoute,
  type ReadClient,
  type RecentPoolToken,
  type TokenMetadata,
  type TwapCheck,
  type UniversalRouteCheck,
  remoteChain,
} from '@omega/chain';
import { AssetSchema, assetId, QuoteSchema, type Asset, type Quote, type QuoteInput } from '@omega/domain';
import { OMEGA_PINNED_VENUES_NEXT, omegaPinnedVenues, analyzeTransaction, decodeCalldata, verifyUniversalSwapCall, type TokenRiskReport } from '@omega/security';
import type { Fresh } from '../data/queryCache.ts';
import { isAddressInput } from './send.ts';
import { approvalStep, knownContract, material, payoutChecks, QUOTE_TTL_MS, slippageWarning, MAX_SLIPPAGE_BPS, ZERO_ADDRESS, type BuiltTx, type ReviewCheck, type SwapStep } from './swap.ts';
import { ALL_TOKENS, TOKENS_4663 } from './tokens.ts';
import { VERIFIED_TOKENS } from '@omega/tokens/list';

export const ANY_CHAIN = 4663;
/** Base mainnet: Omega swaps only through the OmegaSwapRouter, once it is in the deployments file. */
export const BASE_CHAIN = 8453;

/** Plain sentences used on the page and in tests. */
export const ANY_TOKEN_TEXT = {
  noOmegaFee: 'No Omega fee on this route. It goes straight to Uniswap.',
  quoteOnly: 'Omega can’t run this route yet.',
  viaOmega: 'This swap goes through the Omega swap contract. It takes the Omega fee shown and sends it to Omega’s fee collector.',
  feeChanging: 'The Omega fee is changing right now. Refresh the price in a moment.',
  notAToken: 'There is no token at this address.',
  notAnAddress: 'That is not a token address. A token address starts with 0x and has 40 letters and numbers after it.',
  riskNotDone: 'We are still checking this token.',
  unwrapInline: 'You receive plain ETH: the Uniswap router swaps to WETH and unwraps it to ETH in the same transaction.',
  unwrapStep: 'You receive plain ETH: the Omega swap contract delivers WETH, then one more short step unwraps exactly what arrived to ETH (no fee on that step).',
  baseNotDeployed: 'Swaps on Base open once Omega’s swap contract is deployed on Base. Until then there is no price and nothing can be swapped here.',
  baseOmegaOnly: 'On Base, swaps run only through the Omega swap contract. It is not open yet, so this route can’t run.',
} as const;

/** The same two sentences for the next networks (Arbitrum One, OP Mainnet, Ethereum). */
export const remoteNotDeployedText = (chainId: number): string => (chainId === BASE_CHAIN ? ANY_TOKEN_TEXT.baseNotDeployed : `Swaps on ${remoteName(chainId)} open once Omega’s swap contract is deployed on ${remoteName(chainId)}. Until then there is no price and nothing can be swapped here.`);
export const remoteOmegaOnlyText = (chainId: number): string => (chainId === BASE_CHAIN ? ANY_TOKEN_TEXT.baseOmegaOnly : `On ${remoteName(chainId)}, swaps run only through the Omega swap contract. It is not open yet, so this route can’t run.`);
const remoteName = (chainId: number) => remoteChain(chainId)?.name ?? `chain ${chainId}`;

// ---------------------------------------------------------------------------------------------- identity

/**
 * Deterministic identicon for an address: 5×5 mirrored grid and two hues from keccak256(address). Generated locally
 * from the address only. Shared with the extension and mobile app (@omega/tokens/identicon); re-exported here so
 * existing callers keep working.
 */
export { identicon } from '@omega/tokens/identicon';

/**
 * Venues an Omega swap may route through, pinned: the universal adapter's venues (contracts/deploy/mainnet.config.json
 * dex: SwapRouter02, v4 PoolManager, v2 factory) and the swap router's constructor venues
 * (contracts/deploy/swaprouter.config.json: the same three plus the two approved Pons hooks), plus each one's Pons v2
 * curve venue from the deployments files. A route through anything else fails the review check.
 */
export const PINNED_VENUES_4663: readonly `0x${string}`[] = [
  '0xcaf681a66d020601342297493863e78c959e5cb2', // Uniswap v3 SwapRouter02
  '0x8366a39cc670b4001a1121b8f6a443a643e40951', // Uniswap v4 PoolManager
  '0x8bceaa40b9acdfaedf85adf4ff01f5ad6517937f', // Uniswap v2 factory
  '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc', // Pons v3 hook
  '0xe5e702641ea86f4ae6cc3cdaed2b886f976be044', // Pons v2 hook (graduated)
];

/**
 * Base (8453): the swap router's constructor venues (contracts/deploy/base.config.json, checked against Uniswap's
 * deployment pages and on chain 2026-12-21). No Pons on Base.
 */
export const PINNED_VENUES_8453: readonly `0x${string}`[] = [
  '0x2626664c2603336e57b271c5c0b26f421741e481', // Uniswap v3 SwapRouter02 (Base)
  '0x498581ff718922c3f8e6a244956af099b2652b2b', // Uniswap v4 PoolManager (Base)
  '0x8909dc15e40173ff4699343b6eb8132c65e18ec6', // Uniswap v2 factory (Base)
];

export function pinnedVenues(chainId: number): `0x${string}`[] {
  if (chainId === BASE_CHAIN) return [...PINNED_VENUES_8453];
  // The next networks: the shared list (@omega/security), pinned only once their swap router is deployed.
  if (OMEGA_PINNED_VENUES_NEXT[chainId]) return omegaPinnedVenues(chainId);
  if (chainId !== 4663) return [];
  const pons = [omegaDeployment(chainId, 'ponsV2Venue'), omegaDeployment(chainId, 'swapRouterPonsV2Venue')].filter((x): x is `0x${string}` => !!x).map((x) => x.toLowerCase() as `0x${string}`);
  return [...new Set([...PINNED_VENUES_4663, ...pons])];
}

/** A pasted value that is exactly one address (spaces allowed around it). Lowercase, or null. */
export function parsePastedAddress(text: string): `0x${string}` | null {
  const t = text.trim();
  // Mixed case must be the exact checksum (a mistyped character is refused, not lower-cased away).
  if (!isAddressInput(t)) return null;
  return t.toLowerCase() as `0x${string}`;
}

/** Looks like the start of an address the user is typing or pasting (used to show the "paste a full address" hint). */
export const looksLikeAddress = (text: string) => /^\s*0x[0-9a-fA-F]{6,}/.test(text);

/** Registry tokens by `chainId:address` (every network Omega lists: Robinhood Chain and Base). */
const KNOWN_BY_ID = new Map(ALL_TOKENS.filter((t) => t.address !== 'native').map((t) => [`${t.chainId}:${String(t.address)}`, t]));
const knownToken = (chainId: number, address: string) => KNOWN_BY_ID.get(`${chainId}:${address.toLowerCase()}`);

/** True when the token is one of the checked registry tokens (ETH, WETH, USDG; on Base ETH, WETH, USDC). */
export function isRegistryToken(a: Pick<Asset, 'address' | 'chainId'>): boolean {
  return a.address === 'native' || (!!knownToken(a.chainId, String(a.address)) && isKnownToken(a.chainId, String(a.address)));
}

/** Needs the token risk check before review: any token that is not ETH, WETH or USDG. */
export function needsRiskCheck(a: Asset): boolean {
  return !isRegistryToken(a);
}

/** The pair goes through the any-token route (risk check + path route) when either side is not a registry token. */
export function usesAnyTokenRoute(a: Asset, b: Asset): boolean {
  return needsRiskCheck(a) || needsRiskCheck(b);
}

/**
 * Asset for the picker from on-chain metadata. Registry tokens keep their checked entry; anything else is
 * 'unverified' with the address as identity. Returns null when there is no contract at the address.
 */
export function assetFromMetadata(m: TokenMetadata): Asset | null {
  if (m.codeSize === 0 || m.issues.includes('no_code')) return null;
  const known = knownToken(m.chainId, m.address);
  if (known) return known;
  const symbol = (m.symbol || 'Unnamed').slice(0, 32);
  return AssetSchema.parse({
    chainId: m.chainId,
    address: m.address.toLowerCase(),
    standard: 'erc20',
    symbol,
    name: (m.name || symbol).slice(0, 100),
    decimals: Math.min(255, Math.max(0, m.decimals)),
    verification: 'unverified',
    verificationSource: `onchain-read at block ${m.blockNumber}`,
  });
}

export interface PickerToken {
  asset: Asset;
  /**
   * Why it is in the list: registry (ETH, WETH, USDG, $OMEGA), listed (logo checked by address, @omega/tokens),
   * recent_pool (new pool on chain), pasted (typed address or picked before), search (Omega API token search).
   */
  origin: 'registry' | 'listed' | 'recent_pool' | 'pasted' | 'search';
  /** For recent-pool tokens: where the pool was found. */
  pool?: Pick<RecentPoolToken, 'venue' | 'block' | 'fee'>;
  /** Problems found in the metadata (e.g. copies a well-known name). */
  issues: TokenMetadata['issues'];
}

export const registryPickerTokens = (chainId: number = ANY_CHAIN): PickerToken[] => (chainId === ANY_CHAIN ? TOKENS_4663 : ALL_TOKENS.filter((t) => t.chainId === chainId)).map((asset) => ({ asset, origin: 'registry' as const, issues: [] }));

/**
 * Tokens on the verified logo list (@omega/tokens: logo checked by contract address, e.g. cbBTC, PONS, $LOCK, stock
 * tokens). Searchable by ticker and name right away, no network. Not the registry: each still gets the risk check.
 */
export function listedPickerTokens(chainId: number = ANY_CHAIN, kind?: 'crypto' | 'stock'): PickerToken[] {
  const out: PickerToken[] = [];
  for (const t of VERIFIED_TOKENS) {
    if (t.chainId !== chainId || t.address === 'native' || knownToken(chainId, t.address) || (kind && t.kind !== kind)) continue;
    const asset = AssetSchema.safeParse({ chainId, address: t.address, standard: 'erc20', symbol: t.symbol, name: t.name, decimals: t.decimals, verification: 'unverified', verificationSource: `verified logo list (@omega/tokens, checked on chain ${t.checkedOnChain.date})` });
    if (asset.success) out.push({ asset: asset.data, origin: 'listed', issues: [] });
  }
  return out;
}

/** Omega API token search (Pons launches, HoodLock tokens, ...): GET /v1/tokens/search. */
export function tokenSearchUrl(apiBase: string, chainId: number, q: string, limit = 20): string {
  const u = new URL(`${apiBase.replace(/\/+$/, '').replace(/\/v1$/, '')}/v1/tokens/search`);
  u.searchParams.set('chain', String(chainId));
  u.searchParams.set('q', q.trim().slice(0, 64));
  u.searchParams.set('limit', String(limit));
  return u.toString();
}

const SEARCH_ADDR = /^0x[0-9a-f]{40}$/;
/**
 * Parse the API's search answer into picker rows. Everything is checked again here (address shape, decimals, text
 * length); identity stays the address, and every row still gets the risk check before review. Bad rows are dropped.
 */
export function parseTokenSearch(body: unknown, chainId: number): PickerToken[] {
  const items = (body as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return [];
  const out: PickerToken[] = [];
  for (const it of items.slice(0, 50)) {
    const r = it as { address?: unknown; symbol?: unknown; name?: unknown; decimals?: unknown };
    const address = typeof r.address === 'string' ? r.address.toLowerCase() : '';
    if (!SEARCH_ADDR.test(address) || typeof r.symbol !== 'string' || !r.symbol.trim()) continue;
    const decimals = typeof r.decimals === 'number' && Number.isInteger(r.decimals) && r.decimals >= 0 && r.decimals <= 255 ? r.decimals : null;
    if (decimals === null) continue;
    const known = knownToken(chainId, address);
    if (known) {
      out.push({ asset: known, origin: 'registry', issues: [] });
      continue;
    }
    const symbol = r.symbol.slice(0, 32);
    const name = (typeof r.name === 'string' && r.name.trim() ? r.name : symbol).slice(0, 100);
    const asset = AssetSchema.safeParse({ chainId, address, standard: 'erc20', symbol, name, decimals, verification: 'unverified', verificationSource: 'Omega API token search' });
    if (asset.success) out.push({ asset: asset.data, origin: 'search', issues: [] });
  }
  return out;
}

type FetchJson = (url: string, init?: { signal?: AbortSignal; credentials?: 'omit'; referrerPolicy?: 'no-referrer'; headers?: Record<string, string> }) => Promise<{ status: number; json(): Promise<unknown> }>;

/** Ask the Omega API for tokens by ticker or name. An API without the route (404) answers "nothing found". */
export async function fetchTokenSearch(apiBase: string, chainId: number, q: string, fetchImpl: FetchJson = (u, i) => (globalThis.fetch as unknown as FetchJson)(u, i)): Promise<PickerToken[]> {
  const res = await fetchImpl(tokenSearchUrl(apiBase, chainId, q), { credentials: 'omit', referrerPolicy: 'no-referrer', headers: { accept: 'application/json' } });
  if (res.status === 404) return [];
  if (res.status !== 200) throw new Error('Token search is not available right now.');
  return parseTokenSearch(await res.json(), chainId);
}

/** Read one pasted address. Throws a plain message for "not an address" / "no token here". */
export async function fetchPastedToken(rc: ReadClient, raw: string): Promise<Fresh<PickerToken>> {
  const address = parsePastedAddress(raw);
  if (!address) throw new Error(ANY_TOKEN_TEXT.notAnAddress);
  const m = await readTokenMetadata(rc, address);
  const asset = assetFromMetadata(m);
  if (!asset) throw new Error(ANY_TOKEN_TEXT.notAToken);
  return { data: { asset, origin: knownToken(rc.chain.id, address) ? 'registry' : 'pasted', issues: m.issues }, source: rc.provider, block: m.blockNumber };
}

/**
 * Tokens that recently got a pool against ETH, WETH or USDG (on-chain discovery, newest first). Being listed is not an
 * endorsement: every one still goes through the risk check before review.
 */
export async function fetchDiscoveredTokens(rc: ReadClient, opts: { limit?: number; lookbackBlocks?: bigint } = {}): Promise<Fresh<PickerToken[]>> {
  const block = await rc.client.getBlockNumber();
  const recent = await recentPoolTokens(rc, { limit: opts.limit ?? 24, toBlock: block, ...(opts.lookbackBlocks ? { lookbackBlocks: opts.lookbackBlocks } : {}) });
  const metas = await Promise.allSettled(recent.map((r) => readTokenMetadata(rc, r.token, block)));
  const out: PickerToken[] = [];
  metas.forEach((res, i) => {
    if (res.status !== 'fulfilled') return;
    const asset = assetFromMetadata(res.value);
    if (!asset || isRegistryToken(asset)) return;
    const r = recent[i]!;
    out.push({ asset, origin: 'recent_pool', pool: { venue: r.venue, block: r.block, fee: r.fee }, issues: res.value.issues });
  });
  return { data: out, source: rc.provider, block };
}

/**
 * How well a token matches a search (lower is better), or null: exact ticker, ticker prefix, exact name, name prefix
 * (or a word of the name), ticker/name contains, address contains. Case-insensitive; a leading "$" is ignored.
 */
export function matchRank(t: Pick<Asset, 'symbol' | 'name' | 'address'>, query: string): number | null {
  const s = query.trim().toLowerCase().replace(/^\$/, '');
  if (!s) return 0;
  const sym = t.symbol.toLowerCase();
  const name = t.name.toLowerCase();
  if (sym === s) return 0;
  if (sym.startsWith(s)) return 1;
  if (name === s) return 2;
  if (name.startsWith(s) || name.split(/[\s\-_.]+/).some((w) => w.startsWith(s))) return 3;
  if (sym.includes(s) || name.includes(s)) return 4;
  if (String(t.address).toLowerCase().includes(s)) return 5;
  return null;
}

/** Search over ticker, name and address, best matches first (exact ticker first). Same ticker twice is expected: the address tells them apart. */
export function filterPickerTokens(list: readonly PickerToken[], query: string): PickerToken[] {
  if (!query.trim()) return [...list];
  return list
    .map((t, i) => ({ t, i, r: matchRank(t.asset, query) }))
    .filter((x): x is { t: PickerToken; i: number; r: number } => x.r !== null)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.t);
}

/** Merge lists by asset id (first wins), so a pasted registry address does not appear twice. */
export function mergePickerTokens(...lists: (readonly PickerToken[])[]): PickerToken[] {
  const seen = new Set<string>();
  const out: PickerToken[] = [];
  for (const l of lists) for (const t of l) {
    const id = assetId(t.asset);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(t);
  }
  return out;
}

/** Symbols that appear on more than one address in the list (shown as "same name as another token"). */
export function duplicateSymbols(list: readonly PickerToken[]): Set<string> {
  const count = new Map<string, number>();
  for (const t of list) count.set(t.asset.symbol.toUpperCase(), (count.get(t.asset.symbol.toUpperCase()) ?? 0) + 1);
  return new Set([...count].filter(([, n]) => n > 1).map(([s]) => s));
}

/** Deep link into the web swap page (used by the extension and mobile hand-off). */
export function swapDeepLink(base: string, p: { tokenIn: string; tokenOut: string; amount?: string }): string {
  const u = new URL('/swap', base);
  u.searchParams.set('in', p.tokenIn === 'native' ? 'ETH' : p.tokenIn.toLowerCase());
  u.searchParams.set('out', p.tokenOut === 'native' ? 'ETH' : p.tokenOut.toLowerCase());
  if (p.amount) u.searchParams.set('amount', p.amount);
  return u.toString();
}

/**
 * Parse the deep link params of /swap. `ETH` works on either side (not both). Unknown or malformed values are dropped
 * (never guessed).
 */
export function parseSwapLink(search: string): { tokenIn?: `0x${string}` | 'native'; tokenOut?: `0x${string}` | 'native'; amount?: string } {
  const p = new URLSearchParams(search);
  const side = (v: string | null) => (v === null ? undefined : v.toUpperCase() === 'ETH' ? ('native' as const) : (parsePastedAddress(v) ?? undefined));
  const tokenIn = side(p.get('in'));
  const outRaw = side(p.get('out'));
  const tokenOut = outRaw && !(outRaw === tokenIn) ? outRaw : undefined;
  const amount = p.get('amount');
  return { ...(tokenIn ? { tokenIn } : {}), ...(tokenOut ? { tokenOut } : {}), ...(amount && /^\d{1,30}(\.\d{1,36})?$/.test(amount) ? { amount } : {}) };
}

// ---------------------------------------------------------------------------------------------- risk

export interface RiskSideState {
  asset: Asset;
  report?: TokenRiskReport;
  loading: boolean;
  error?: string;
}

/**
 * May the user open the review? Every unchecked token needs a finished risk check; 'blocked' never; 'high' only after
 * the checkbox. Returns the first reason in plain words.
 */
export function riskGate(sides: readonly RiskSideState[], acknowledged: ReadonlySet<string>): { allowed: boolean; reason: string | null } {
  for (const s of sides) {
    if (s.error && !s.report) return { allowed: false, reason: `We could not check ${s.asset.symbol} (${shortAddress(String(s.asset.address))}). Try again.` };
    if (!s.report) return { allowed: false, reason: ANY_TOKEN_TEXT.riskNotDone };
    if (s.report.level === 'blocked') return { allowed: false, reason: s.report.headline };
    if (s.report.level === 'high' && !acknowledged.has(s.report.address.toLowerCase())) return { allowed: false, reason: 'Read the warnings and tick the box to confirm you understand the risk.' };
  }
  return { allowed: true, reason: null };
}

export const RISK_LEVEL_WORD: Record<TokenRiskReport['level'], string> = {
  known: 'Known token',
  low: 'No problems found',
  caution: 'Be careful',
  high: 'High risk',
  blocked: 'Blocked',
};

// ---------------------------------------------------------------------------------------------- quote

/**
 * How a route runs: 'omega' through the Omega swap contract (Omega fee charged), 'direct' straight on Uniswap
 * SwapRouter02 (only before the Omega swap contract is live; no Omega fee), 'quote_only' price only.
 */
export type AnyTokenMode = 'omega' | 'direct' | 'quote_only';

export interface AnyTokenOmegaFee {
  /** Rate the Omega swap contract binds for this swap (bps), read live. */
  bps: number;
  /** Token the fee is taken in (a fee asset: the input, the output or the middle token of the route). */
  token: { address: `0x${string}`; symbol: string; decimals: number };
  /** Fee amount in `token` base units (exact when taken from the input, else an estimate at the quoted price). */
  amount: bigint;
  side: 'input' | 'middle' | 'output';
  /** Review text, e.g. "0.30% (about 0.0000030 WETH)". */
  text: string;
}

export interface AnyTokenQuote {
  quote: Quote;
  route: AnyTokenRoute;
  mode: AnyTokenMode;
  /** The Omega fee this route would carry once the Omega swap contract is live (bps). 0 on direct routes. */
  wouldBeFeeBps: number;
  /** Set in 'omega' mode: the fee the Omega swap contract takes. */
  omegaFee?: AnyTokenOmegaFee;
  /** The Omega swap contract (set when it is deployed). */
  adapter?: `0x${string}`;
  /** Venues the Omega swap contract may use (the pinned list, never the route's own legs). */
  allowedVenues?: `0x${string}`[];
  /** Plain reason why this route is price-only (names the venue), or null. */
  priceOnlyReason: string | null;
  /** The Omega swap contract is deployed but not switched on yet: unix seconds when it can be (venue timelock). */
  omegaOpensAt?: number;
  /** Measured price impact (bps) or null when it could not be measured. */
  priceImpactBps: number | null;
  /** Every Uniswap v3 pool of the route versus its 30-minute average (round-4 check: was the price just pushed?). */
  twap: TwapCheck;
  blockNumber: bigint;
  provider: string;
  observedAt: number;
  readOnly: boolean;
}

export interface AnyQuoteRequest {
  tokenIn: Asset;
  tokenOut: Asset;
  amountIn: bigint;
  recipient: `0x${string}` | null;
  slippageBps: number;
  now?: number;
}

/** Omega swap contract address on this chain, or undefined while it is not live. */
export const universalAdapter = (chainId = ANY_CHAIN): `0x${string}` | undefined => {
  const a = UNIVERSAL_ADAPTER_DEPLOYMENTS[chainId];
  return a ? (a.toLowerCase() as `0x${string}`) : undefined;
};

/** How a route can run while the Omega swap contract is NOT live. Only all-v3 routes with a packed path go straight to SwapRouter02. */
export function routeMode(route: Pick<AnyTokenRoute, 'v3Only' | 'directV3Path'>): AnyTokenMode {
  return route.v3Only && route.directV3Path ? 'direct' : 'quote_only';
}

/** Plain names of the places a route trades (for the price-only message). */
export function routeVenueNames(route: Pick<AnyTokenRoute, 'venues' | 'legLabels'>): string {
  const names = route.venues.map((v, i) => (v === 'uniswap-v2' ? 'Uniswap v2' : v === 'uniswap-v3' ? 'Uniswap v3' : v === 'uniswap-v4' ? 'Uniswap v4' : v === 'pons-curve' ? 'the Pons launch curve' : (route.legLabels[i] ?? 'Uniswap v4')));
  return [...new Set(names)].join(' and ');
}

/**
 * Why a route cannot run (null when it can). Before the Omega swap contract is live: every route that is not
 * all-Uniswap-v3. After: a venue the contract does not allow yet, a venue contract that is not deployed, or a fee
 * placement that differs from the one the price assumed.
 */
export function priceOnlyReason(route: Pick<AnyTokenRoute, 'venues' | 'legLabels' | 'executable' | 'feeToken' | 'v3Only' | 'directV3Path'>, check: Pick<UniversalRouteCheck, 'blocked' | 'feeToken'> | null): string | null {
  if (!check) return routeMode(route) === 'direct' ? null : `This route trades on ${routeVenueNames(route)}. ${ANY_TOKEN_TEXT.quoteOnly}`;
  if (check.blocked.length) return `This route trades on ${[...new Set(check.blocked.map((b) => b.name))].join(' and ')}, which the Omega swap contract does not allow yet.`;
  if (!route.executable) return `This route trades on ${routeVenueNames(route)}, and Omega’s contract for it is not live yet.`;
  if (!check.feeToken || check.feeToken.toLowerCase() !== route.feeToken.toLowerCase()) return 'The Omega swap contract would take its fee in a different token than this price assumes. Refresh the price.';
  return null;
}

/** "The Omega swap contract is deployed and switches on after 17 Dec 2026, 17:28 UTC." */
export function omegaOpensText(unixSeconds: number): string {
  return `The Omega swap contract is deployed and switches on after ${formatOpensAt(unixSeconds)} (a public 2-day waiting period). Until then there is no Omega fee on swaps.`;
}

const erc20Address = (a: Asset, weth: `0x${string}`) => (a.address === 'native' ? weth : (a.address as `0x${string}`));

export function anyQuoteKey(i: { tokenIn: Asset; tokenOut: Asset; amountIn: bigint; recipient: string | null; slippageBps: number }): string {
  return `quote:anyswap:${assetId(i.tokenIn)}>${assetId(i.tokenOut)}:${i.amountIn}:${i.slippageBps}:${i.recipient ?? 'none'}`;
}

/** SWAP_STABLE between two stable assets of the deployment, SWAP_STANDARD otherwise (same rule as the contract). */
export function swapFeeProduct(chainId: number, tokenIn: string, tokenOut: string): 'SWAP_STABLE' | 'SWAP_STANDARD' {
  const st = new Set((DEFAULT_STABLE_ASSETS[chainId] ?? []).map((a) => a.toLowerCase()));
  return st.has(tokenIn.toLowerCase()) && st.has(tokenOut.toLowerCase()) ? 'SWAP_STABLE' : 'SWAP_STANDARD';
}

const UNIVERSAL_SWAP_SELECTOR = toFunctionSelector(UNIVERSAL_ADAPTER_ABI.find((x) => x.name === 'swap')!);

/**
 * Best route for any pair (Uniswap v2 / v3 / v4, Pons curve), quoted at one block. With the Omega swap contract live,
 * the price already includes the Omega fee at the live rate and the contract is asked whether it allows the route.
 * Without it: quoted with no Omega fee; quote-only routes show the fee they would carry.
 */
export async function fetchAnyTokenQuote(rc: ReadClient, i: AnyQuoteRequest): Promise<Fresh<AnyTokenQuote>> {
  const chainId = rc.chain.id;
  const d = UNISWAP_V3_DEPLOYMENTS[chainId];
  if (!d) throw new Error('Swaps only work on Robinhood Chain (4663).');
  // Base: Omega routes only, through the Omega swap contract in the deployments file. Before it is deployed there is
  // no price at all (no direct Uniswap route, no fee-free fallback).
  if (chainId === BASE_CHAIN && !universalAdapter(chainId)) throw new Error(ANY_TOKEN_TEXT.baseNotDeployed);
  // The next networks: the same rule (Omega routes only, nothing before the swap router is in the deployments file).
  if (chainId !== BASE_CHAIN && remoteChain(chainId) && !universalAdapter(chainId)) throw new Error(remoteNotDeployedText(chainId));
  if (slippageWarning(i.slippageBps) === 'invalid') throw new Error(`Slippage must be between 1 and ${MAX_SLIPPAGE_BPS} bps.`);
  // Plain ETH out: routes are found to WETH. Straight on Uniswap the router unwraps it in the same transaction; through
  // the Omega swap contract (which delivers WETH) one more step, WETH.withdraw of exactly what arrived, follows.
  const ethOut = i.tokenOut.address === 'native';
  const tIn = erc20Address(i.tokenIn, d.weth);
  const tOut = erc20Address(i.tokenOut, d.weth);
  if (tIn === tOut) throw new Error('Pick two different tokens. ETH and WETH count as the same thing here.');
  const deployedAdapter = universalAdapter(chainId);
  // Deployed is not yet open: the adapter's venues are switched on after a public 2-day timelock. Until the Uniswap v3
  // router venue is enabled, quote exactly as before the contract existed (direct v3, no Omega fee) and say when it opens.
  let adapter = deployedAdapter;
  let omegaOpensAt: number | undefined;
  if (deployedAdapter) {
    const st = await readUniversalVenueStatus(rc, deployedAdapter, d.swapRouter02, UNIVERSAL_LEG_KIND.v3);
    if (!st.enabled) {
      adapter = undefined;
      if (st.opensAt) omegaOpensAt = st.opensAt;
    }
  }
  let feeBps = 0;
  if (adapter) {
    // The contract binds its own live rate; the fee table (resolveOmegaFee) must say the same, else the rate is moving.
    const [live, table] = await Promise.all([readUniversalFeeBps(rc, adapter, tIn, tOut), resolveOmegaFee(rc, swapFeeProduct(chainId, tIn, tOut))]);
    if (table.deployed && table.bps !== live) throw new Error(ANY_TOKEN_TEXT.feeChanging);
    feeBps = live;
  }
  const route = await quoteAnyTokenRoute(rc, { tokenIn: tIn, tokenOut: tOut, amountIn: i.amountIn, slippageBps: i.slippageBps, feeBps });
  const check = adapter ? await checkUniversalRoute(rc, adapter, route, tIn, tOut, route.blockNumber) : null;
  if (check && check.feeBps !== feeBps) throw new Error(ANY_TOKEN_TEXT.feeChanging);
  // The plain Uniswap route (no Omega fee) is offered on Robinhood Chain only; elsewhere a route runs through Omega or not at all.
  const directOk = chainId === ANY_CHAIN;
  const baseReason = !adapter && !directOk ? remoteOmegaOnlyText(chainId) : priceOnlyReason(route, check);
  const reason = baseReason && omegaOpensAt ? `${baseReason} ${omegaOpensText(omegaOpensAt)}` : baseReason;
  const mode: AnyTokenMode = adapter ? (reason ? 'quote_only' : 'omega') : directOk ? routeMode(route) : 'quote_only';
  const fees = await estimateFees(rc).catch(() => undefined);
  const now = i.now ?? Date.now();
  const tok = (a: Asset) => ({ chainId, address: a.address, symbol: a.symbol, decimals: a.decimals });
  const ethTok = { chainId, address: 'native' as const, symbol: 'ETH', decimals: 18 };
  const path = route.directV3Path ? decodeV3Path(route.directV3Path) : null;
  const hops = path ? path.fees.length : route.legs.length;
  const gasUnits = (mode === 'omega' ? 220_000n : 130_000n) + (mode === 'omega' ? 130_000n : 90_000n) * BigInt(hops) + (ethOut ? (mode === 'omega' ? 45_000n : 30_000n) : 0n);
  // OP Stack chains (Base) also charge the Ethereum data fee for the transaction's bytes: estimated from the swap call
  // itself (same route, synthetic nonce), +20% like the send flow (send.ts sendFee). 0 on Robinhood Chain.
  const dataFee = mode === 'omega' && chainId !== ANY_CHAIN && isOpStack(rc) ? await omegaSwapDataFee(rc, adapter!, route, { tIn, tOut, amountIn: i.amountIn, user: i.recipient ?? ZERO_ADDRESS, payWithEth: i.tokenIn.address === 'native', deadline: BigInt(Math.floor((i.now ?? Date.now()) / 1000) + 60) }).catch(() => undefined) : 0n;
  const lpFee = path ? (i.amountIn * BigInt(path.fees[0]!)) / 1_000_000n : 0n;
  const wouldBeFeeBps = mode === 'direct' ? 0 : adapter ? feeBps : defaultUniversalFeeBps(chainId, tIn, tOut);
  const feeAsset = feeTokenAsset(route.feeToken, i.tokenIn, i.tokenOut, d.weth);
  const omegaFee: AnyTokenOmegaFee | undefined =
    mode === 'omega'
      ? { bps: feeBps, token: feeAsset, amount: route.feeAmount, side: route.feeSide, text: feeBps === 0 ? 'None (0.00%)' : `${formatBps(feeBps)} (${route.feeSide === 'input' ? '' : 'about '}${formatTokenAmount(route.feeAmount, feeAsset.decimals)} ${feeAsset.symbol})` }
      : undefined;
  const target = mode === 'omega' ? adapter! : d.swapRouter02;
  const where = mode === 'omega' ? 'through the Omega swap contract' : 'on Uniswap v3';
  const input: QuoteInput = {
    schemaVersion: 1,
    quoteId: `anyswap:${chainId}:${route.blockNumber}:${tIn}:${tOut}:${i.amountIn}:${mode}:${route.directV3Path ?? route.legLabels.join('+')}`,
    providerId: mode === 'direct' ? 'uniswap-v3-path' : 'omega-universal',
    sourceChainId: chainId,
    destinationChainId: chainId,
    tokenIn: tok(i.tokenIn),
    tokenOut: tok(i.tokenOut),
    amountIn: i.amountIn.toString(),
    expectedAmountOut: route.expectedOut.toString(),
    minimumReceived: route.minAmountOut.toString(),
    priceImpactBps: route.priceImpactBps ?? 0,
    slippageBps: i.slippageBps,
    fees: [
      ...(path ? [{ kind: 'provider' as const, label: `Uniswap pool fee ${path.fees.map((f) => `${f / 10_000}%`).join(' + ')}`, token: tok(i.tokenIn), amount: lpFee.toString(), precision: 'estimate' as const }] : []),
      { kind: 'network', label: 'Network fee (estimate)', token: ethTok, amount: fees ? (gasUnits * fees.maxFeePerGas + (dataFee ?? 0n)).toString() : '0', precision: fees && dataFee !== undefined ? 'maximum' : 'estimate' },
      omegaFee
        ? { kind: 'omega', label: `Omega fee ${formatBps(omegaFee.bps)}`, token: { chainId, address: omegaFee.token.address, symbol: omegaFee.token.symbol, decimals: omegaFee.token.decimals }, amount: omegaFee.amount.toString(), precision: omegaFee.side === 'input' ? 'exact' : 'estimate' }
        : { kind: 'omega', label: 'Omega fee', token: tok(i.tokenIn), amount: '0', precision: 'exact' },
    ],
    createdAt: now,
    expiresAt: now + QUOTE_TTL_MS,
    routeSteps: [{ index: 0, kind: 'swap', chainId, protocol: mode === 'direct' ? 'uniswap-v3' : 'omega-universal', target, tokenIn: tok(i.tokenIn), tokenOut: tok(i.tokenOut), visibility: 'public' }],
    privacyMode: 'public',
    limitations: [
      'Public on-chain swap: amounts, addresses and timing are visible to everyone.',
      mode === 'omega' ? ANY_TOKEN_TEXT.viaOmega : mode === 'direct' ? ANY_TOKEN_TEXT.noOmegaFee : (reason ?? ANY_TOKEN_TEXT.quoteOnly),
      ...(ethOut ? [mode === 'omega' ? ANY_TOKEN_TEXT.unwrapStep : ANY_TOKEN_TEXT.unwrapInline] : []),
      ...(omegaOpensAt && mode !== 'quote_only' ? [omegaOpensText(omegaOpensAt)] : []),
      'Tokens that take a fee when moved can deliver less than the minimum. Then the swap is cancelled and you keep what you paid.',
      ...(route.priceImpactBps === null ? ['Price impact could not be measured for this route.'] : ['Price impact compares this amount with a very small trade on the same route (the pools’ current price). The Omega fee is not part of it.']),
      `Quoted at block ${route.blockNumber} from ${rc.provider}; the price can move before your swap goes through.`,
      ...(fees ? [] : ['Network fee could not be estimated.']),
    ],
    target,
    expectedAction: mode === 'omega' ? { description: `Swap ${i.tokenIn.symbol} for ${i.tokenOut.symbol} ${where} (${route.legLabels.join(' → ')})`, selector: UNIVERSAL_SWAP_SELECTOR } : { description: `Swap ${i.tokenIn.symbol} for ${i.tokenOut.symbol} ${where} (path, ${hops} pool${hops > 1 ? 's' : ''})`, selector: '0x5ae401dc' },
    recipient: i.recipient ?? ZERO_ADDRESS,
    ...(i.tokenIn.address !== 'native' ? { approval: { token: tok(i.tokenIn), spender: target, amount: i.amountIn.toString() } } : {}),
  };
  const quote = QuoteSchema.parse(input);
  const twap = await checkRouteTwap(rc, route.legs, { blockNumber: route.blockNumber }).catch(() => summarizeTwap([], route.legs.length));
  // The calldata check compares each leg with a FIXED list (not with the legs themselves, which would always pass).
  const allowedVenues = mode === 'omega' ? pinnedVenues(chainId) : undefined;
  return {
    data: { quote, route, mode, wouldBeFeeBps, ...(omegaFee ? { omegaFee } : {}), ...(adapter ? { adapter } : {}), ...(allowedVenues ? { allowedVenues } : {}), priceOnlyReason: reason, ...(omegaOpensAt ? { omegaOpensAt } : {}), priceImpactBps: route.priceImpactBps, twap, blockNumber: route.blockNumber, provider: rc.provider, observedAt: now, readOnly: i.recipient === null },
    source: rc.provider,
    block: route.blockNumber,
  };
}

/** OP Stack data fee (+20%) of the Omega swap call for this route (Base). */
async function omegaSwapDataFee(rc: ReadClient, adapter: `0x${string}`, route: AnyTokenRoute, p: { tIn: `0x${string}`; tOut: `0x${string}`; amountIn: bigint; user: `0x${string}`; payWithEth: boolean; deadline: bigint }): Promise<bigint> {
  const struct = toUniversalQuoteStruct(route, { user: p.user, recipient: p.user, tokenIn: p.tIn, tokenOut: p.tOut, amountIn: p.amountIn, nonce: randomUniversalNonce(), deadline: p.deadline });
  const data = encodeFunctionData({ abi: UNIVERSAL_ADAPTER_ABI, functionName: 'swap', args: [struct, '0x'] });
  const fee = await opStackDataFee(rc, p.user === ZERO_ADDRESS ? adapter : p.user, { to: adapter, data, value: p.payWithEth ? p.amountIn : 0n });
  return (fee * 12n) / 10n;
}

/** Display data for the fee token (one of the swap's ends, else a registry token such as WETH or USDG). */
function feeTokenAsset(feeToken: `0x${string}`, tokenIn: Asset, tokenOut: Asset, weth: `0x${string}`): AnyTokenOmegaFee['token'] {
  const f = feeToken.toLowerCase();
  for (const a of [tokenIn, tokenOut]) {
    const addr = a.address === 'native' ? weth.toLowerCase() : String(a.address).toLowerCase();
    if (addr === f) return { address: f as `0x${string}`, symbol: a.address === 'native' ? 'ETH' : a.symbol, decimals: a.decimals };
  }
  const reg = knownToken(tokenIn.chainId, f);
  return { address: f as `0x${string}`, symbol: reg?.symbol ?? shortAddress(f), decimals: reg?.decimals ?? 18 };
}

/** Plain decimal for a fee amount (up to 8 significant decimals, no trailing zeros). */
export function formatTokenAmount(raw: bigint, decimals: number): string {
  const neg = raw < 0n;
  const v = neg ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  let frac = (v % base).toString().padStart(decimals, '0');
  const firstNonZero = frac.search(/[1-9]/);
  const keep = firstNonZero < 0 ? 0 : Math.min(decimals, Math.max(firstNonZero + 4, 6));
  frac = frac.slice(0, keep).replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

// ---------------------------------------------------------------------------------------------- plan (Omega swap contract)

export interface OmegaSwapPlan {
  steps: SwapStep[];
  consistent: boolean;
  /** Problems the independent check found (empty when consistent). */
  problems: string[];
  /** ETH out: after the swap confirms, unwrap the WETH it delivered (unwrapStep). */
  unwrapAfter: boolean;
}

/**
 * Exact approval of the Omega swap contract (if needed) + `swap(quote, 0x)` sent by the user themself (the contract
 * needs no signature when the caller is the quote's user). The calldata is decoded back and verified independently
 * (verifyUniversalSwapCall) against what the review shows before anything can be signed.
 */
export function planOmegaSwap(q: AnyTokenQuote, account: `0x${string}`, allowance: bigint | undefined, now: number, nonce: bigint = randomUniversalNonce()): OmegaSwapPlan {
  if (q.mode !== 'omega' || !q.adapter || !q.omegaFee) throw new Error(q.priceOnlyReason ?? ANY_TOKEN_TEXT.quoteOnly);
  const quote = q.quote;
  const chainId = quote.sourceChainId;
  const d = UNISWAP_V3_DEPLOYMENTS[chainId];
  if (!d) throw new Error('no verified Uniswap deployment for this chain');
  if (quote.recipient.toLowerCase() !== account.toLowerCase()) throw new Error('quote recipient is not the connected account; re-quote');
  const adapter = q.adapter;
  const payWithEth = quote.tokenIn.address === 'native';
  const tIn = (payWithEth ? d.weth : quote.tokenIn.address).toLowerCase() as `0x${string}`;
  // ETH out: the swap router add-on pays ETH itself (swapToEth, one transaction); the core adapter delivers WETH and the
  // page adds the unwrap step after the swap.
  const tOut = (quote.tokenOut.address === 'native' ? d.weth : String(quote.tokenOut.address)).toLowerCase() as `0x${string}`;
  const receiveEth = quote.tokenOut.address === 'native' && isSwapRouter(chainId, adapter);
  const steps: SwapStep[] = [];
  const approve = approvalStep(quote, account, allowance, adapter, now, 'the Omega swap contract');
  if (approve) steps.push(approve);
  const deadline = BigInt(Math.floor(quote.expiresAt / 1000));
  const nowS = BigInt(Math.floor(now / 1000));
  const struct = toUniversalQuoteStruct(q.route, { user: account.toLowerCase() as `0x${string}`, recipient: account.toLowerCase() as `0x${string}`, tokenIn: tIn, tokenOut: tOut, amountIn: quote.amountIn, nonce, deadline });
  const feeAssets = (DEFAULT_FEE_ASSETS[chainId] ?? []).map((a) => a.toLowerCase());
  const isFeeAsset = (t: `0x${string}`) => feeAssets.includes(t.toLowerCase());
  const hooks = Object.keys(APPROVED_V4_HOOKS[chainId] ?? {}) as `0x${string}`[];
  const built = buildUniversalSwapTx({ adapter, quote: struct, payWithEth, receiveEth, weth: d.weth, nowSeconds: nowS, isFeeAsset, approvedHooks: hooks });
  const tx: BuiltTx = { chainId, to: built.to.toLowerCase() as `0x${string}`, data: built.data, value: built.value };
  const v = verifyUniversalSwapCall(
    { chainId, to: tx.to, data: tx.data, value: tx.value },
    { chainId, adapter, user: account, tokenIn: tIn, tokenOut: tOut, amountIn: quote.amountIn, minAmountOut: quote.minimumReceived, feeBps: q.omegaFee.bps, payWithEth, receiveEth, allowedVenues: q.allowedVenues ?? [], approvedHooks: hooks, weth: d.weth, nowSeconds: nowS, isFeeAsset },
  );
  const analysis = analyzeTransaction({ from: account, to: tx.to, data: tx.data, value: tx.value }, { chainId, now, intent: { kind: 'swap', recipient: account, spender: adapter }, contractInfo: knownContract });
  const dq = v.quote;
  const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  const checks: ReviewCheck[] = [
    { label: 'Calls the Omega swap contract', ok: same(tx.to, adapter), detail: tx.to },
    { label: 'You pay and you are the recipient', ok: !!dq && same(dq.user, account) && same(dq.recipient, account), detail: dq ? `${dq.user} → ${dq.recipient}` : 'not decoded' },
    { label: 'Amount in matches the quote', ok: dq?.amountIn === quote.amountIn, detail: `${dq?.amountIn ?? '?'} base units` },
    { label: 'You get at least matches the quote', ok: !!dq && dq.minAmountOut === quote.minimumReceived && quote.minimumReceived > 0n, detail: `${dq?.minAmountOut ?? '?'} base units` },
    { label: 'Omega fee rate matches what you see', ok: !!dq && Number(dq.feeBps) === q.omegaFee.bps, detail: dq ? `${formatBps(Number(dq.feeBps))}, taken in ${q.omegaFee.token.symbol}` : 'not decoded' },
    { label: 'Deadline equals the quote expiry', ok: dq?.deadline === deadline, detail: `${dq?.deadline ?? '?'} (unix s)` },
    { label: 'Sends ETH only when ETH is the input', ok: payWithEth ? tx.value === quote.amountIn : tx.value === 0n, detail: `${tx.value} wei` },
    { label: 'Route uses only places the Omega swap contract allows', ok: !!dq && dq.legs.every((l) => (q.allowedVenues ?? []).includes(l.venue.toLowerCase() as `0x${string}`)), detail: q.route.legLabels.join(' → ') },
    { label: 'Independent check of the whole transaction', ok: v.ok, detail: v.ok ? 'No problems found' : v.problems.join(' ') },
  ];
  steps.push({
    id: 'swap',
    title: `Swap ${quote.tokenIn.symbol} for ${quote.tokenOut.symbol}`,
    tx,
    analysis,
    checks,
    material: material(chainId, account, tx, assetId({ chainId, address: quote.tokenIn.address }), quote.amountIn, { recipient: account, slippageBps: quote.slippageBps, providerId: quote.providerId }),
  });
  return { steps, consistent: steps.every((st) => st.checks.every((c) => c.ok)), problems: v.problems, unwrapAfter: quote.tokenOut.address === 'native' && !receiveEth };
}

// ---------------------------------------------------------------------------------------------- unwrap (ETH out via Omega)

const WETH_ABI = parseAbi(['function withdraw(uint256 wad)', 'event Transfer(address indexed src, address indexed dst, uint256 wad)', 'event Withdrawal(address indexed src, uint256 wad)']);

/**
 * WETH that the swap transaction paid to `account`, read from its own receipt logs (Transfer events of the WETH contract
 * to the account). Exact, and never includes WETH the account held before.
 */
export function wethReceived(logs: readonly { address: string; topics: readonly string[]; data: string }[], weth: `0x${string}`, account: `0x${string}`): bigint {
  const transfer = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const me = `0x${account.toLowerCase().slice(2).padStart(64, '0')}`;
  let sum = 0n;
  for (const l of logs) {
    if (l.address.toLowerCase() !== weth.toLowerCase() || l.topics[0]?.toLowerCase() !== transfer || l.topics[2]?.toLowerCase() !== me) continue;
    sum += BigInt(l.data);
  }
  return sum;
}

/** WETH.withdraw(amount): turns exactly the WETH the swap delivered into ETH, in your own account. No fee. */
export function unwrapStep(chainId: number, account: `0x${string}`, amount: bigint, now: number): SwapStep {
  const d = UNISWAP_V3_DEPLOYMENTS[chainId];
  if (!d) throw new Error('no verified WETH for this chain');
  if (amount <= 0n) throw new Error('Nothing to unwrap: the swap did not deliver WETH to this account.');
  const tx: BuiltTx = { chainId, to: d.weth, data: encodeFunctionData({ abi: WETH_ABI, functionName: 'withdraw', args: [amount] }), value: 0n };
  const analysis = analyzeTransaction({ from: account, to: tx.to, data: tx.data, value: tx.value }, { chainId, now, contractInfo: knownContract });
  const back = (() => {
    try {
      const x = decodeFunctionData({ abi: WETH_ABI, data: tx.data });
      return x.functionName === 'withdraw' ? (x.args[0] as bigint) : null;
    } catch {
      return null;
    }
  })();
  const checks: ReviewCheck[] = [
    { label: 'Calls the verified WETH contract', ok: tx.to === d.weth, detail: tx.to },
    { label: 'Unwraps exactly what the swap delivered', ok: back === amount, detail: `${back ?? '?'} wei` },
    { label: 'Sends no ETH', ok: tx.value === 0n, detail: '0 wei' },
  ];
  return { id: 'unwrap', title: 'Unwrap WETH to ETH', tx, analysis, checks, material: material(chainId, account, tx, `${chainId}:${d.weth}`, amount, { recipient: account }) };
}

// ---------------------------------------------------------------------------------------------- plan (direct route)

const PATH_ABI = parseAbi([
  'function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)',
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[])',
]);

/** Read the path back out of our own calldata (independent of the builder input). */
export function pathFromCalldata(data: Hex): { tokens: `0x${string}`[]; fees: number[] } | null {
  try {
    const outer = decodeFunctionData({ abi: PATH_ABI, data });
    if (outer.functionName !== 'multicall') return null;
    const inner = (outer.args[1] as readonly Hex[])[0];
    if (!inner) return null;
    const d = decodeFunctionData({ abi: PATH_ABI, data: inner });
    if (d.functionName !== 'exactInput') return null;
    return decodeV3Path((d.args[0] as { path: Hex }).path);
  } catch {
    return null;
  }
}

export interface PathSwapPlan {
  steps: SwapStep[];
  consistent: boolean;
  path: Hex;
}

/**
 * Exact approval (if needed) + SwapRouter02 multicall(exactInput) for a direct route, cross-checked against the quote:
 * verified router, you as recipient, amount in, minimum received, deadline, ETH value, and the path ends.
 */
export function planDirectSwap(q: AnyTokenQuote, account: `0x${string}`, allowance: bigint | undefined, now: number): PathSwapPlan {
  if (q.mode !== 'direct' || !q.route.directV3Path) throw new Error(ANY_TOKEN_TEXT.quoteOnly);
  const quote = q.quote;
  const chainId = quote.sourceChainId;
  const d = UNISWAP_V3_DEPLOYMENTS[chainId];
  if (!d) throw new Error('no verified router for this chain');
  const router = d.swapRouter02;
  if (quote.recipient.toLowerCase() !== account.toLowerCase()) throw new Error('quote recipient is not the connected account; re-quote');
  const steps: SwapStep[] = [];
  const approve = approvalStep(quote, account, allowance, router, now);
  if (approve) steps.push(approve);
  const payWithEth = quote.tokenIn.address === 'native';
  const receiveEth = quote.tokenOut.address === 'native';
  const s = buildExactInputPathTx(chainId, { path: q.route.directV3Path, recipient: account, amountIn: quote.amountIn, minAmountOut: quote.minimumReceived, deadlineSeconds: BigInt(Math.floor(quote.expiresAt / 1000)), payWithEth, receiveEth });
  const tx: BuiltTx = { chainId, to: s.to, data: s.data, value: s.value };
  const analysis = analyzeTransaction({ from: account, to: tx.to, data: tx.data, value: tx.value }, { chainId, now, intent: { kind: 'swap', recipient: account, spender: router }, contractInfo: knownContract });
  const decoded = decodeCalldata(tx.to, tx.data, tx.value);
  const deadline = (decoded.args['0'] as bigint | undefined) ?? -1n;
  const path = pathFromCalldata(tx.data);
  const wantIn = payWithEth ? d.weth : (quote.tokenIn.address as `0x${string}`);
  const wantOut = receiveEth ? d.weth : (quote.tokenOut.address as `0x${string}`);
  const checks: ReviewCheck[] = [
    { label: 'Calls the verified Uniswap SwapRouter02', ok: tx.to === router, detail: tx.to },
    ...payoutChecks(decoded, quote, account),
    { label: 'Deadline equals the quote expiry', ok: deadline === BigInt(Math.floor(quote.expiresAt / 1000)), detail: `${deadline} (unix s)` },
    { label: 'Sends ETH only when ETH is the input', ok: payWithEth ? tx.value === quote.amountIn : tx.value === 0n, detail: `${tx.value} wei` },
    {
      label: 'Route starts with what you pay and ends with what you get',
      ok: !!path && path.tokens[0] === wantIn && path.tokens[path.tokens.length - 1] === wantOut,
      detail: path ? path.tokens.map((t) => shortAddress(t)).join(' → ') : 'not decoded',
    },
  ];
  steps.push({
    id: 'swap',
    title: `Swap ${quote.tokenIn.symbol} for ${quote.tokenOut.symbol}`,
    tx,
    analysis,
    checks,
    material: material(chainId, account, tx, assetId({ chainId, address: quote.tokenIn.address }), quote.amountIn, { recipient: account, slippageBps: quote.slippageBps, providerId: quote.providerId }),
  });
  return { steps, consistent: steps.every((st) => st.checks.every((c) => c.ok)), path: q.route.directV3Path };
}

/** Checksummed address for display/copy. */
export const fullAddress = (a: string) => (a === 'native' ? 'Native asset (no contract)' : getAddress(a));
