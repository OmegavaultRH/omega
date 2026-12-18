/**
 * Any-token swap helpers for the phone (mirrors apps/web/src/flows/anyToken.ts; apps do not import each other).
 * The phone finds and checks a token and shows a price. It does not sign: "Continue on the website" opens the Omega
 * website's swap page with the token addresses and amount. Identity is ALWAYS the contract address. Token pictures: src/lib/tokenLogo.ts (checked logos ship with the app;
 * creator pictures only through the Omega server, marked "from the creator · not verified"; copycats get a warning).
 */
import { getAddress, isAddress } from 'viem';
import {
  checkHopsTwap,
  checkRouteTwap,
  checkUniversalRoute,
  summarizeTwap,
  twapRowText,
  twapWarningText,
  DEFAULT_STABLE_ASSETS,
  formatBps,
  formatOpensAt,
  isKnownToken,
  quoteAnyTokenRoute,
  readTokenMetadata,
  readUniversalFeeBps,
  readUniversalVenueStatus,
  recentPoolTokens,
  resolveOmegaFee,
  ROBINHOOD_MAINNET,
  universalAdapterFor,
  UNISWAP_V3_DEPLOYMENTS,
  UNIVERSAL_LEG_KIND,
  type AnyTokenRoute,
  type ReadClient,
  type TokenMetadata,
  type TwapCheck,
  type UniversalRouteCheck,
} from '@omega/chain';
import { checkTokenRisk, type TokenRiskReport } from '@omega/security';

export const CHAIN = 4663;
export const WEB_APP_URL = ((typeof process !== 'undefined' && process.env?.EXPO_PUBLIC_OMEGA_WEB_URL) || 'https://app.omegavault.tech').replace(/\/$/, '');

export const ANY_TEXT = {
  quoteOnly: 'This route needs the Omega swap contract, which is launching soon.',
  noOmegaFee: 'No Omega fee on this route. It goes straight to Uniswap.',
  viaOmega: 'This swap goes through the Omega swap contract. It takes the Omega fee shown and sends it to Omega’s fee collector.',
  feeChanging: 'The Omega fee is changing right now. Refresh the price in a moment.',
  notAnAddress: 'That is not a token address. A token address starts with 0x and has 40 letters and numbers after it.',
  notAToken: 'There is no token at this address.',
} as const;

export interface PhoneToken {
  address: `0x${string}`;
  symbol: string;
  name: string;
  decimals: number;
  /** One of the checked tokens (WETH, USDG). */
  checked: boolean;
  origin: 'registry' | 'recent_pool' | 'pasted';
  issues: TokenMetadata['issues'];
}

export function registryTokens(): PhoneToken[] {
  const c = ROBINHOOD_MAINNET.contracts;
  const out: PhoneToken[] = [];
  if (c.usdg) out.push({ address: c.usdg.address.toLowerCase() as `0x${string}`, symbol: 'USDG', name: 'Global Dollar', decimals: 6, checked: true, origin: 'registry', issues: [] });
  if (c.weth) out.push({ address: c.weth.address.toLowerCase() as `0x${string}`, symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, checked: true, origin: 'registry', issues: [] });
  return out;
}

/** Pattern generated from the address (shared with the website and the extension; see @omega/tokens/identicon). */
export { identicon } from '@omega/tokens/identicon';

export function parsePastedAddress(text: string): `0x${string}` | null {
  const t = text.trim();
  return /^0x[0-9a-fA-F]{40}$/.test(t) && isAddress(t, { strict: false }) ? (t.toLowerCase() as `0x${string}`) : null;
}

export const fullAddress = (a: string) => getAddress(a);
export const shortAddr = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function fromMetadata(m: TokenMetadata, origin: PhoneToken['origin']): PhoneToken | null {
  if (m.codeSize === 0) return null;
  const reg = registryTokens().find((t) => t.address === m.address.toLowerCase());
  if (reg) return reg;
  const symbol = (m.symbol || 'Unnamed').slice(0, 32);
  return { address: m.address.toLowerCase() as `0x${string}`, symbol, name: (m.name || symbol).slice(0, 100), decimals: m.decimals, checked: false, origin, issues: m.issues };
}

export async function pastedToken(rc: ReadClient, raw: string): Promise<PhoneToken> {
  const a = parsePastedAddress(raw);
  if (!a) throw new Error(ANY_TEXT.notAnAddress);
  const t = fromMetadata(await readTokenMetadata(rc, a), 'pasted');
  if (!t) throw new Error(ANY_TEXT.notAToken);
  return t;
}

export async function discoveredTokens(rc: ReadClient, limit = 15): Promise<PhoneToken[]> {
  const block = await rc.client.getBlockNumber();
  const recent = await recentPoolTokens(rc, { limit, toBlock: block });
  const metas = await Promise.allSettled(recent.map((r) => readTokenMetadata(rc, r.token, block)));
  return metas.flatMap((m) => (m.status === 'fulfilled' ? [fromMetadata(m.value, 'recent_pool')].filter((x): x is PhoneToken => !!x && !x.checked) : []));
}

export function filterTokens(list: readonly PhoneToken[], q: string): PhoneToken[] {
  const s = q.trim().toLowerCase();
  return s ? list.filter((t) => t.symbol.toLowerCase().includes(s) || t.name.toLowerCase().includes(s) || t.address.includes(s)) : [...list];
}

export function mergeTokens(...lists: (readonly PhoneToken[])[]): PhoneToken[] {
  const seen = new Set<string>();
  return lists.flat().filter((t) => (seen.has(t.address) ? false : (seen.add(t.address), true)));
}

export const needsCheck = (t: PhoneToken) => !t.checked || !isKnownToken(CHAIN, t.address);

export const riskReport = (rc: ReadClient, address: string): Promise<TokenRiskReport> => checkTokenRisk(rc, address);

/** Same rule as the website: blocked never; high only after the confirmation; an unfinished check never. */
export function riskAllows(report: TokenRiskReport | undefined, acked: boolean): { allowed: boolean; reason: string | null } {
  if (!report) return { allowed: false, reason: 'We are still checking this token.' };
  if (report.level === 'blocked') return { allowed: false, reason: report.headline };
  if (report.level === 'high' && !acked) return { allowed: false, reason: 'Read the warnings and confirm you understand the risk.' };
  return { allowed: true, reason: null };
}

export type SwapMode = 'omega' | 'direct' | 'quote_only';
/** What you pay with: plain ETH, or any token (registry, held, pasted). */
export type PayToken = 'native' | PhoneToken;

export interface PhoneRoute extends AnyTokenRoute {
  mode: SwapMode;
  /** True when the route can run (omega or direct). */
  direct: boolean;
  feeText: string;
  priceOnlyReason: string | null;
  /** Unix seconds when swaps through the Omega swap contract open (its venues are in their public wait), else null. */
  omegaOpensAt: number | null;
  /** Every Uniswap v3 pool of the route versus its 30-minute average (red team round 4). */
  twap: TwapCheck;
}

/** Is the Omega swap contract in the deployments file? Then every pair is priced by swapRoute (which checks it is open). */
export const omegaSwapLive = (): boolean => !!universalAdapterFor(CHAIN);

/**
 * Deployed is not open: each place the contract trades (venue) is switched on only after a public 2-day wait. Open =
 * the Uniswap v3 router is switched on. Before that, swaps work as before (all-Uniswap-v3 routes straight on Uniswap,
 * no Omega fee) and `opensAt` says when the wait ends.
 */
export async function omegaSwapStatus(rc: ReadClient): Promise<{ adapter: `0x${string}` | undefined; open: boolean; opensAt: number | null }> {
  const adapter = universalAdapterFor(CHAIN);
  const d = UNISWAP_V3_DEPLOYMENTS[CHAIN];
  if (!adapter || !d) return { adapter: undefined, open: false, opensAt: null };
  const v = await readUniversalVenueStatus(rc, adapter, d.swapRouter02, UNIVERSAL_LEG_KIND.v3);
  return { adapter, open: v.enabled, opensAt: v.opensAt };
}

export function venueNames(r: Pick<AnyTokenRoute, 'venues' | 'legLabels'>): string {
  const n = r.venues.map((v, i) => (v === 'uniswap-v2' ? 'Uniswap v2' : v === 'uniswap-v3' ? 'Uniswap v3' : v === 'uniswap-v4' ? 'Uniswap v4' : v === 'pons-curve' ? 'the Pons launch curve' : (r.legLabels[i] ?? 'Uniswap v4')));
  return [...new Set(n)].join(' and ');
}

/** Same rule as the website (apps/web priceOnlyReason). */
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

export function plainAmount(raw: bigint, decimals: number): string {
  const base = 10n ** BigInt(decimals);
  let frac = (raw % base).toString().padStart(decimals, '0');
  const nz = frac.search(/[1-9]/);
  frac = frac.slice(0, nz < 0 ? 0 : Math.min(decimals, Math.max(nz + 4, 6))).replace(/0+$/, '');
  return `${raw / base}${frac ? `.${frac}` : ''}`;
}

const wethAddr = () => ROBINHOOD_MAINNET.contracts.weth?.address.toLowerCase() as `0x${string}`;
const addrOf = (t: PayToken) => (t === 'native' ? wethAddr() : t.address);

/**
 * Price for paying with ETH or any token. With the Omega swap contract open (deployed and its venues switched on): the price includes the Omega fee at the
 * live rate (fee table and contract must agree) and the contract is asked whether it allows the route. Before: no Omega
 * fee, only all-Uniswap-v3 routes can run.
 */
export async function swapRoute(rc: ReadClient, pay: PayToken, out: PhoneToken, amountIn: bigint, slippageBps: number): Promise<PhoneRoute> {
  const tIn = addrOf(pay);
  const tOut = out.address;
  if (tIn.toLowerCase() === tOut.toLowerCase()) throw new Error('Pick two different tokens. ETH and WETH count as the same thing here.');
  // Deployed but not open yet (venues still in their public wait): behave as before the deployment, no Omega fee.
  const status = await omegaSwapStatus(rc);
  const adapter = status.open ? status.adapter : undefined;
  let feeBps = 0;
  if (adapter) {
    const st = new Set((DEFAULT_STABLE_ASSETS[CHAIN] ?? []).map((x) => x.toLowerCase()));
    const product = st.has(tIn.toLowerCase()) && st.has(tOut.toLowerCase()) ? 'SWAP_STABLE' : 'SWAP_STANDARD';
    const [live, table] = await Promise.all([readUniversalFeeBps(rc, adapter, tIn, tOut), resolveOmegaFee(rc, product)]);
    if (table.deployed && table.bps !== live) throw new Error(ANY_TEXT.feeChanging);
    feeBps = live;
  }
  const r = await quoteAnyTokenRoute(rc, { tokenIn: tIn, tokenOut: tOut, amountIn, slippageBps, feeBps });
  const check = adapter ? await checkUniversalRoute(rc, adapter, r, tIn, tOut, r.blockNumber) : null;
  if (check && check.feeBps !== feeBps) throw new Error(ANY_TEXT.feeChanging);
  const reason = priceOnly(r, check, status.opensAt);
  const mode: SwapMode = reason ? 'quote_only' : adapter ? 'omega' : 'direct';
  const known = [...(pay === 'native' ? [] : [pay]), out, ...registryTokens()].find((t) => t.address.toLowerCase() === r.feeToken.toLowerCase());
  const sym = pay === 'native' && r.feeToken.toLowerCase() === wethAddr() ? 'ETH' : (known?.symbol ?? shortAddr(r.feeToken));
  const feeText =
    mode === 'omega'
      ? feeBps === 0
        ? 'None (0.00%)'
        : `${formatBps(feeBps)} (${r.feeSide === 'input' ? '' : 'about '}${plainAmount(r.feeAmount, known?.decimals ?? 18)} ${sym})`
      : mode === 'direct'
        ? status.opensAt
          ? `None on this route (straight to Uniswap). Swaps through Omega open ${formatOpensAt(status.opensAt)}.`
          : 'None on this route'
        : adapter
          ? `${formatBps(feeBps)} (this route can’t run yet)`
          : status.opensAt
            ? `None yet (opens ${formatOpensAt(status.opensAt)})`
            : 'Launching soon';
  const twap = await checkRouteTwap(rc, r.legs, { blockNumber: r.blockNumber }).catch(() => summarizeTwap([], r.legs.length));
  return { ...r, mode, direct: mode !== 'quote_only', feeText, priceOnlyReason: reason, omegaOpensAt: status.opensAt, twap };
}

// ---- average-price check (red team round 4; same rule as the website and the extension) -------------------------------

/** One Uniswap v3 pool (the ETH → USDG price) versus its 30-minute average. Never throws. */
export function singlePoolTwap(rc: ReadClient, q: { pool: `0x${string}`; fee: number; blockNumber: bigint }, tokenIn: PayToken, tokenOut: `0x${string}`): Promise<TwapCheck> {
  return checkHopsTwap(rc, [{ pool: q.pool, tokenIn: addrOf(tokenIn), tokenOut: tokenOut.toLowerCase() as `0x${string}`, fee: q.fee }], { blockNumber: q.blockNumber }).catch(() => summarizeTwap([], 0));
}

/** Receipt row + note for the phone's swap price. `warn` notes come with a "Continue anyway" switch when against you. */
export function twapView(t: TwapCheck | undefined): { row: { label: string; value: string } | null; note: { tone: 'signal' | 'info'; title: string; body: string } | null; needsConfirm: boolean } {
  if (!t) return { row: null, note: null, needsConfirm: false };
  const w = twapWarningText(t);
  return { row: { label: 'Average price (30 min)', value: twapRowText(t) }, note: w ? { tone: w.tone === 'warn' ? 'signal' : 'info', title: w.title, body: w.body } : null, needsConfirm: t.needsConfirm };
}

export function twapAllows(t: TwapCheck | undefined, acked: boolean): { allowed: boolean; reason: string | null } {
  if (!t || !t.needsConfirm || acked) return { allowed: true, reason: null };
  return { allowed: false, reason: 'The price just moved against you. Read the warning and switch on “Continue anyway”, or wait and get a new price.' };
}

/** ETH → token price (kept for callers; same logic as swapRoute). */
export function ethToTokenRoute(rc: ReadClient, token: PhoneToken, amountIn: bigint, slippageBps: number): Promise<PhoneRoute> {
  return swapRoute(rc, 'native', token, amountIn, slippageBps);
}

/** Website swap link. Only addresses and the amount travel; nothing to sign is in the link. */
export function webSwapUrl(p: { tokenIn: 'native' | string; tokenOut: string; amount: string }, base = WEB_APP_URL): string {
  const u = new URL('/swap', base);
  u.searchParams.set('in', p.tokenIn === 'native' ? 'ETH' : p.tokenIn.toLowerCase());
  u.searchParams.set('out', p.tokenOut.toLowerCase());
  if (/^\d{1,30}(\.\d{1,36})?$/.test(p.amount.trim())) u.searchParams.set('amount', p.amount.trim());
  return u.toString();
}
