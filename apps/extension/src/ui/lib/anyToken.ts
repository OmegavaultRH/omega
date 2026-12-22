/**
 * Any-token swap helpers for the extension (mirrors apps/web/src/flows/anyToken.ts; apps do not import each other).
 * The extension finds and checks the token and shows a price. It never signs this flow: "Continue" opens the Omega
 * website's swap page with the token addresses and amount, where the review and signing happen.
 * Identity is ALWAYS the contract address; names and symbols can be fake. Token pictures come from the shared TokenIcon
 * (@omega/tokens): verified logos shipped inside the extension, creator pictures only through the Omega server (marked
 * "from the creator · not verified"), a warning sign for look-alikes, otherwise an identicon from the address.
 */
import { getAddress, isAddress } from 'viem';
import {
  checkUniversalRoute,
  DEFAULT_STABLE_ASSETS,
  formatBps,
  formatOpensAt,
  isKnownToken,
  checkRouteTwap,
  quoteAnyTokenRoute,
  summarizeTwap,
  readTokenMetadata,
  readUniversalFeeBps,
  readUniversalVenueStatus,
  recentPoolTokens,
  resolveOmegaFee,
  universalAdapterFor,
  UNISWAP_V3_DEPLOYMENTS,
  UNIVERSAL_LEG_KIND,
  type AnyTokenRoute,
  type TokenMetadata,
  type TwapCheck,
  type UniversalRouteCheck,
} from '@omega/chain';
import { checkTokenRisk, type TokenRiskReport } from '@omega/security';
import { VERIFIED_TOKENS } from '@omega/tokens/list';
import { omegaOnlySwaps, rc, tokensFor, type TokenDef } from './chain.ts';
import { remoteName } from '../../shared/baseNetwork.ts';

export const ANY_TEXT = {
  quoteOnly: 'This route needs the Omega swap contract, which is launching soon.',
  noOmegaFee: 'No Omega fee on this route. It goes straight to Uniswap.',
  viaOmega: 'This swap goes through the Omega swap contract. It takes the Omega fee shown and sends it to Omega’s fee collector.',
  feeChanging: 'The Omega fee is changing right now. Refresh the price in a moment.',
  notAnAddress: 'That is not a token address. A token address starts with 0x and has 40 letters and numbers after it.',
  notAToken: 'There is no token at this address.',
  baseNotDeployed: 'Swaps on Base open once Omega’s swap contract is deployed on Base. Until then there is no price and nothing can be swapped here.',
  baseOmegaOnly: 'On Base, swaps run only through the Omega swap contract. It is not open yet, so this route can’t run.',
} as const;

/** A token in the picker. `checked` = one of the chain registry tokens (ETH, WETH, USDG). */
export interface AnyTokenDef extends TokenDef {
  checked: boolean;
  origin: 'registry' | 'listed' | 'recent_pool' | 'pasted';
  issues: TokenMetadata['issues'];
}

export const registryTokens = (chainId: number): AnyTokenDef[] => tokensFor(chainId).map((t) => ({ ...t, checked: true, origin: 'registry', issues: [] }));

/**
 * Crypto tokens on the verified logo list (@omega/tokens: logo checked by contract address, e.g. cbBTC, PONS, $LOCK).
 * Searchable by ticker and name with no network, same as the web app. Not the registry: each still gets the risk check.
 */
export function listedTokens(chainId: number): AnyTokenDef[] {
  const reg = new Set(registryTokens(chainId).map((t) => t.address.toLowerCase()));
  return VERIFIED_TOKENS.filter((t) => t.chainId === chainId && t.address !== 'native' && t.kind === 'crypto' && !reg.has(t.address.toLowerCase())).map((t) => ({
    id: `${chainId}:${t.address.toLowerCase()}`,
    symbol: t.symbol,
    name: t.name,
    decimals: t.decimals,
    address: t.address.toLowerCase() as `0x${string}`,
    evidence: 'verified logo list (@omega/tokens)',
    checked: false,
    origin: 'listed' as const,
    issues: [],
  }));
}

/** The shared identicon (@omega/tokens): same algorithm and output this file had before, re-exported for callers. */
export { identicon } from '@omega/tokens/identicon';

export function parsePastedAddress(text: string): `0x${string}` | null {
  const t = text.trim();
  return /^0x[0-9a-fA-F]{40}$/.test(t) && isAddress(t, { strict: false }) ? (t.toLowerCase() as `0x${string}`) : null;
}

export const fullAddress = (a: string) => (a === 'native' ? 'Native asset' : getAddress(a));
export const shortAddr = (a: string) => (a === 'native' ? 'Native asset' : `${a.slice(0, 6)}…${a.slice(-4)}`);

export function fromMetadata(chainId: number, m: TokenMetadata, origin: AnyTokenDef['origin']): AnyTokenDef | null {
  if (m.codeSize === 0) return null;
  const reg = registryTokens(chainId).find((t) => t.address === m.address.toLowerCase());
  if (reg) return reg;
  const symbol = (m.symbol || 'Unnamed').slice(0, 32);
  return { id: `${chainId}:${m.address.toLowerCase()}`, symbol, name: (m.name || symbol).slice(0, 100), decimals: m.decimals, address: m.address.toLowerCase() as `0x${string}`, evidence: `on-chain read at block ${m.blockNumber}`, checked: false, origin, issues: m.issues };
}

export async function pastedToken(chainId: number, raw: string): Promise<AnyTokenDef> {
  const a = parsePastedAddress(raw);
  if (!a) throw new Error(ANY_TEXT.notAnAddress);
  const t = fromMetadata(chainId, await readTokenMetadata(rc(chainId), a), 'pasted');
  if (!t) throw new Error(ANY_TEXT.notAToken);
  return t;
}

/** Tokens with a recent pool against ETH, WETH or USDG (newest first). Discovery only: each still gets checked. */
export async function discoveredTokens(chainId: number, limit = 20): Promise<AnyTokenDef[]> {
  const c = rc(chainId);
  const block = await c.client.getBlockNumber();
  const recent = await recentPoolTokens(c, { limit, toBlock: block });
  const metas = await Promise.allSettled(recent.map((r) => readTokenMetadata(c, r.token, block)));
  return metas.flatMap((m) => (m.status === 'fulfilled' ? [fromMetadata(chainId, m.value, 'recent_pool')].filter((x): x is AnyTokenDef => !!x && !x.checked) : []));
}

export function filterTokens(list: readonly AnyTokenDef[], q: string): AnyTokenDef[] {
  const s = q.trim().toLowerCase();
  return s ? list.filter((t) => t.symbol.toLowerCase().includes(s) || t.name.toLowerCase().includes(s) || t.address.toLowerCase().includes(s)) : [...list];
}

export function mergeTokens(...lists: (readonly AnyTokenDef[])[]): AnyTokenDef[] {
  const seen = new Set<string>();
  return lists.flat().filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
}

/** A token that still needs the risk check: not native and not a registry token of ITS network (id `chainId:address`). */
export const needsCheck = (t: AnyTokenDef | TokenDef) => t.address !== 'native' && !isKnownToken(Number(t.id.split(':')[0]) || 4663, t.address);

export const riskReport = (chainId: number, address: string): Promise<TokenRiskReport> => checkTokenRisk(rc(chainId), address);

/** Same rule as the web app: blocked never; high only after the checkbox; unfinished checks never. */
export function riskAllows(reports: readonly (TokenRiskReport | undefined)[], acked: ReadonlySet<string>): { allowed: boolean; reason: string | null } {
  for (const r of reports) {
    if (!r) return { allowed: false, reason: 'We are still checking this token.' };
    if (r.level === 'blocked') return { allowed: false, reason: r.headline };
    if (r.level === 'high' && !acked.has(r.address.toLowerCase())) return { allowed: false, reason: 'Read the warnings and tick the box to confirm you understand the risk.' };
  }
  return { allowed: true, reason: null };
}

/** How a route runs (same rule as the web app): through the Omega swap contract, straight on Uniswap, or price only. */
export type SwapMode = 'omega' | 'direct' | 'quote_only';

export interface AnyRoute extends AnyTokenRoute {
  mode: SwapMode;
  /** Kept for callers that only need "can it run": true for 'omega' and 'direct'. */
  direct: boolean;
  /** Omega fee row text ("0.30% (0.000003 ETH)", "None on this route", "Would be 0.30% once live"). */
  feeText: string;
  /** Plain reason why the route is price-only (names the venue), or null. */
  priceOnlyReason: string | null;
  /** Unix seconds when swaps through the Omega swap contract open (venues queued behind its timelock), else null. */
  omegaOpensAt: number | null;
  /** Every Uniswap v3 pool of the route versus its 30-minute average (round 4). */
  twap: TwapCheck;
}

/**
 * Is the Omega swap contract open? It is deployed (deployments file), but each place it trades (venue) is switched on
 * only after a public 2-day wait. Open = the Uniswap v3 router is switched on. Before that, swaps work as before the
 * deployment (all-Uniswap-v3 routes straight on Uniswap, no Omega fee) and `opensAt` says when the wait ends.
 */
export interface OmegaSwapStatus {
  adapter: `0x${string}` | undefined;
  open: boolean;
  opensAt: number | null;
}

export async function omegaSwapStatus(chainId: number): Promise<OmegaSwapStatus> {
  const adapter = universalAdapterFor(chainId);
  const d = UNISWAP_V3_DEPLOYMENTS[chainId];
  if (!adapter || !d) return { adapter: undefined, open: false, opensAt: null };
  const v = await readUniversalVenueStatus(rc(chainId), adapter, d.swapRouter02, UNIVERSAL_LEG_KIND.v3);
  return { adapter, open: v.enabled, opensAt: v.opensAt };
}

/** "Swaps through Omega open 17 Dec 2026, 17:28 UTC." or null. */
export const omegaOpensText = (opensAt: number | null): string | null => (opensAt ? `Swaps through the Omega swap contract open ${formatOpensAt(opensAt)}.` : null);

/** Names of the places a route trades, for the price-only message. */
export function venueNames(r: Pick<AnyTokenRoute, 'venues' | 'legLabels'>): string {
  const n = r.venues.map((v, i) => (v === 'uniswap-v2' ? 'Uniswap v2' : v === 'uniswap-v3' ? 'Uniswap v3' : v === 'uniswap-v4' ? 'Uniswap v4' : v === 'pons-curve' ? 'the Pons launch curve' : (r.legLabels[i] ?? 'Uniswap v4')));
  return [...new Set(n)].join(' and ');
}

/** Same rule as apps/web priceOnlyReason. */
export function priceOnly(r: Pick<AnyTokenRoute, 'venues' | 'legLabels' | 'executable' | 'feeToken' | 'v3Only' | 'directV3Path'>, check: Pick<UniversalRouteCheck, 'blocked' | 'feeToken'> | null, opensAt: number | null = null): string | null {
  if (!check) return r.v3Only && r.directV3Path ? null : `This route trades on ${venueNames(r)}. ${opensAt ? `It needs the Omega swap contract, which opens ${formatOpensAt(opensAt)}.` : ANY_TEXT.quoteOnly}`;
  if (check.blocked.length) {
    const when = Math.max(0, ...check.blocked.map((b) => b.opensAt ?? 0));
    const queued = check.blocked.every((b) => b.opensAt);
    return `This route trades on ${[...new Set(check.blocked.map((b) => b.name))].join(' and ')}, which the Omega swap contract ${queued && when ? `switches on from ${formatOpensAt(when)}` : 'does not allow yet'}.`;
  }
  if (!r.executable) return `This route trades on ${venueNames(r)}, and Omega’s contract for it is launching soon.`;
  if (!check.feeToken || check.feeToken.toLowerCase() !== r.feeToken.toLowerCase()) return 'The Omega swap contract would take its fee in a different token than this price assumes. Refresh the price.';
  return null;
}

export const swapFeeProduct = (chainId: number, a: string, b: string): 'SWAP_STABLE' | 'SWAP_STANDARD' => {
  const st = new Set((DEFAULT_STABLE_ASSETS[chainId] ?? []).map((x) => x.toLowerCase()));
  return st.has(a.toLowerCase()) && st.has(b.toLowerCase()) ? 'SWAP_STABLE' : 'SWAP_STANDARD';
};

/** Plain decimal (up to ~4 significant decimals). */
export function plainAmount(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  let frac = (raw % base).toString().padStart(decimals, '0');
  const nz = frac.search(/[1-9]/);
  frac = frac.slice(0, nz < 0 ? 0 : Math.min(decimals, Math.max(nz + 4, 6))).replace(/0+$/, '');
  return `${raw / base}${frac ? `.${frac}` : ''}`;
}

/**
 * Price for any pair. Once the Omega swap contract is open, the price includes the Omega fee at the live rate (the
 * fee table and the contract must agree) and the contract is asked whether it allows the route. Before that (deployed
 * but its venues still in their 2-day wait): no Omega fee; only all-Uniswap-v3 routes can run (straight on Uniswap).
 */
export async function anyRoute(chainId: number, tIn: TokenDef, tOut: TokenDef, amountIn: bigint, slippageBps: number): Promise<AnyRoute> {
  const d = UNISWAP_V3_DEPLOYMENTS[chainId];
  if (!d) throw new Error('Swaps only work on Robinhood Chain (4663) and Base (8453).');
  // Base: Omega routes only (same rule as the web app). No contract, no price; contract not open, no route.
  const omegaOnly = omegaOnlySwaps(chainId);
  if (omegaOnly && !universalAdapterFor(chainId)) throw new Error(chainId === 8453 ? ANY_TEXT.baseNotDeployed : `Swaps on ${remoteName(chainId)} open once Omega’s swap contract is deployed there.`);
  const a = (t: TokenDef) => (t.address === 'native' ? d.weth : t.address);
  const c = rc(chainId);
  // Deployed but not open yet (venues still in their public wait): behave as before the deployment, no Omega fee.
  const status = await omegaSwapStatus(chainId);
  const adapter = status.open ? status.adapter : undefined;
  let feeBps = 0;
  if (adapter) {
    const [live, table] = await Promise.all([readUniversalFeeBps(c, adapter, a(tIn), a(tOut)), resolveOmegaFee(c, swapFeeProduct(chainId, a(tIn), a(tOut)))]);
    if (table.deployed && table.bps !== live) throw new Error(ANY_TEXT.feeChanging);
    feeBps = live;
  }
  const r = await quoteAnyTokenRoute(c, { tokenIn: a(tIn), tokenOut: a(tOut), amountIn, slippageBps, feeBps });
  const check = adapter ? await checkUniversalRoute(c, adapter, r, a(tIn), a(tOut), r.blockNumber) : null;
  if (check && check.feeBps !== feeBps) throw new Error(ANY_TEXT.feeChanging);
  const reason = omegaOnly && !adapter ? `${ANY_TEXT.baseOmegaOnly}${status.opensAt ? ` ${omegaOpensText(status.opensAt)}` : ''}` : priceOnly(r, check, status.opensAt);
  const mode: SwapMode = reason ? 'quote_only' : adapter ? 'omega' : 'direct';
  const feeTok = [tIn, tOut, ...registryTokens(chainId)].find((t) => a(t).toLowerCase() === r.feeToken.toLowerCase());
  const sym = feeTok ? (feeTok.address === 'native' ? 'ETH' : feeTok.symbol) : shortAddr(r.feeToken);
  const dec = feeTok?.decimals ?? 18;
  const feeText =
    mode === 'omega'
      ? feeBps === 0
        ? 'None (0.00%)'
        : `${formatBps(feeBps)} (${r.feeSide === 'input' ? '' : 'about '}${plainAmount(r.feeAmount, dec)} ${sym})`
      : mode === 'direct'
        ? status.opensAt
          ? `None on this route (straight to Uniswap). Swaps through Omega open ${formatOpensAt(status.opensAt)}.`
          : 'None on this route'
        : adapter
          ? `${formatBps(feeBps)} (this route can’t run yet)`
          : status.opensAt
            ? `None yet (opens ${formatOpensAt(status.opensAt)})`
            : 'Launching soon';
  const twap = await checkRouteTwap(c, r.legs, { blockNumber: r.blockNumber }).catch(() => summarizeTwap([], r.legs.length));
  return { ...r, mode, direct: mode !== 'quote_only', feeText, priceOnlyReason: reason, omegaOpensAt: status.opensAt, twap };
}

/** Hand-off link to the website's swap page. Only addresses and the amount travel; nothing to sign is in the link. */
export function webSwapUrl(webAppUrl: string, p: { tokenIn: string; tokenOut: string; amount: string }): string {
  const u = new URL('/swap', webAppUrl);
  u.searchParams.set('in', p.tokenIn === 'native' ? 'ETH' : p.tokenIn.toLowerCase());
  u.searchParams.set('out', p.tokenOut === 'native' ? 'ETH' : p.tokenOut.toLowerCase());
  if (/^\d{1,30}(\.\d{1,36})?$/.test(p.amount.trim())) u.searchParams.set('amount', p.amount.trim());
  return u.toString();
}
