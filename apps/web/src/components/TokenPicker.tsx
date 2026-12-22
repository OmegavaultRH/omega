/**
 * Token picker for the bridge: search any token by name, symbol or contract address on a given chain.
 *
 * Search goes to Relay's public token list (api.relay.link/currencies/v2, keyless, already allowed by the CSP). A pasted
 * address that Relay doesn't list is read from the contract itself on Robinhood Chain. Names and symbols come from
 * token contracts and can be anything: they are shortened, and an unverified token says so.
 */
import { useEffect, useMemo, useState } from 'react';
import { Dialog } from '@omega/design';
import { getReadableChain, readErc20Metadata } from '@omega/chain';
import { erc20Abi, formatUnits, isAddress } from 'viem';
import { VERIFIED_TOKENS, verifiedLogoUrl, verifiedToken } from '@omega/tokens/list';
import { readClient } from '../data/clients.ts';
import './tokenPicker.css';

export interface BridgeTok {
  address: `0x${string}` | 'native';
  /** What the connected wallet holds (only for tokens it holds). */
  balance?: bigint;
  symbol: string;
  decimals: number;
  name?: string;
  logo?: string;
  verified?: boolean;
  /** Same ticker as a verified token, different contract. */
  lookalike?: boolean;
  /** On Omega's checked logo list (@omega/tokens: logo checked by contract address), not the registry. */
  listed?: boolean;
}

export const ETH_TOK: BridgeTok = { address: 'native', symbol: 'ETH', decimals: 18, name: 'Ether', logo: 'https://assets.relay.link/icons/1/light.png', verified: true };

/** Logo hosts the CSP allows (img-src). Anything else falls back to letters. */
const LOGO_HOSTS = new Set(['coin-images.coingecko.com', 'assets.coingecko.com', 'assets.relay.link', 'hoodlock.tech', 'cdn.dexscreener.com', 'dd.dexscreener.com', 'cdn.robinhood.com']);
function safeLogo(u: unknown): string | undefined {
  if (typeof u !== 'string') return undefined;
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && LOGO_HOSTS.has(x.hostname) ? x.href : undefined;
  } catch {
    return undefined;
  }
}
const ZERO = '0x0000000000000000000000000000000000000000';
/** Tokens Omega checked itself (registry): shown as verified even where Relay's list does not say so. */
const KNOWN: Record<number, readonly BridgeTok[]> = {
  4663: [
    { address: '0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94', symbol: 'LOCK', name: 'HoodLock', decimals: 18, verified: true },
    { address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', symbol: 'USDG', name: 'Global Dollar', decimals: 6, verified: true },
    { address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, verified: true },
  ],
  // Red team WEB-B3: Base had none, so "verified" there came only from Relay's answer, and a search that missed the
  // real USDC showed fakes as merely unverified. Same addresses as flows/tokens.ts TOKENS_8453.
  8453: [
    { address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', symbol: 'USDC', name: 'USD Coin', decimals: 6, verified: true },
    { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, verified: true },
  ],
};

/** Homoglyphs of Latin capitals used in fake tickers (Cyrillic and Greek). */
const CONFUSABLE: Record<string, string> = { А: 'A', В: 'B', С: 'C', Е: 'E', Н: 'H', І: 'I', К: 'K', М: 'M', О: 'O', Р: 'P', Т: 'T', Х: 'X', У: 'Y', Ѕ: 'S', Ј: 'J', Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X' };
/**
 * A ticker as compared for look-alikes: NFKC (fullwidth and styled letters), invisible format characters and spaces
 * removed, common homoglyphs folded, leading `$` dropped, lower case. `USDG\u200b`, `USDС` (Cyrillic С) and `ＵＳＤＣ`
 * all compare equal to the real ticker.
 */
export function tickerKey(symbol: string): string {
  return symbol
    .normalize('NFKC')
    .replace(/[\p{Cf}\s]/gu, '')
    .toUpperCase()
    .replace(/./gu, (ch) => CONFUSABLE[ch] ?? ch)
    .replace(/^\$+/, '')
    .toLowerCase();
}
const KNOWN_VERIFIED = new Set(Object.entries(KNOWN).flatMap(([c, l]) => l.map((t) => `${c}:${t.address}`)));

/**
 * Search results in a safe order: the real (verified) token first, added if the search missed it; a token copying a
 * verified token's ticker from another contract is marked as a look-alike; then the rest.
 */
export function rankSearch(chainId: number, term: string, r0: BridgeTok[]): BridgeTok[] {
  const q = term.trim().replace(/^\$+/, '').toLowerCase();
  if (!q) return r0;
  // Omega's own checked list (cbBTC, PONS, stock tokens…): found by ticker, name or address without the network.
  const listed: BridgeTok[] = VERIFIED_TOKENS.filter((t) => t.chainId === chainId && t.address !== 'native' && !KNOWN_VERIFIED.has(`${chainId}:${t.address}`) && (t.symbol.toLowerCase().startsWith(q) || t.name.toLowerCase().includes(q) || t.address.toLowerCase() === q)).map((t) => ({ address: t.address.toLowerCase() as `0x${string}`, symbol: t.symbol, name: t.name, decimals: t.decimals, listed: true }));
  const r = [...listed, ...r0.filter((x) => !listed.some((l) => l.address === x.address))];
  if (isAddr(q)) return [...(KNOWN[chainId] ?? []).filter((k) => k.address === q), ...r.filter((x) => x.address !== q || !KNOWN_VERIFIED.has(`${chainId}:${q}`))];
  const known = (KNOWN[chainId] ?? []).filter((k) => k.symbol.toLowerCase().startsWith(q) || (k.name ?? '').toLowerCase().includes(q));
  const real = new Map(known.map((k) => [k.address, { ...k, ...(r.find((x) => x.address === k.address)?.logo ? { logo: r.find((x) => x.address === k.address)!.logo } : {}) }]));
  const verifiedSyms = new Set([...(KNOWN[chainId] ?? []), ...r.filter((x) => x.verified)].map((k) => tickerKey(k.symbol)));
  const rest = r
    .filter((x) => !real.has(x.address as `0x${string}`))
    .map((x) => (!x.verified && !x.listed && verifiedSyms.has(tickerKey(x.symbol)) ? { ...x, lookalike: true } : x));
  const score = (x: BridgeTok) => (x.verified ? 0 : x.listed ? 1 : x.lookalike ? 3 : 2);
  return [...real.values(), ...rest.sort((a, b) => score(a) - score(b))];
}

/**
 * The wallet's own tokens, shown with nothing typed: Omega's checked tokens first, then the ones on its list, then the
 * rest; a token that copies a checked token's ticker from another contract (airdropped USDG, WETH or USDC fakes) is
 * marked as a look-alike and goes last. Holdings come from an index in address order, which put such fakes above the
 * real token.
 */
export function orderWalletTokens(chainId: number, held: readonly BridgeTok[]): BridgeTok[] {
  const listedAddrs = new Set(VERIFIED_TOKENS.filter((t) => t.chainId === chainId && t.address !== 'native').map((t) => t.address.toLowerCase()));
  const realSyms = new Set(['eth', ...(KNOWN[chainId] ?? []).map((k) => tickerKey(k.symbol)), ...VERIFIED_TOKENS.filter((t) => t.chainId === chainId).map((t) => tickerKey(t.symbol))]);
  const marked = held.map((h): BridgeTok => {
    if (h.address === 'native' || h.verified || KNOWN_VERIFIED.has(`${chainId}:${h.address}`)) return { ...h, verified: true };
    if (listedAddrs.has(h.address)) return { ...h, listed: true };
    return realSyms.has(tickerKey(h.symbol)) ? { ...h, lookalike: true } : h;
  });
  const score = (x: BridgeTok) => (x.address === 'native' ? -1 : x.verified ? 0 : x.listed ? 1 : x.lookalike ? 3 : 2);
  return marked.map((x, i) => ({ x, i })).sort((a, b) => score(a.x) - score(b.x) || a.i - b.i).map((e) => e.x);
}

const isAddr = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);
const clean = (s: unknown, n: number) => String(s ?? '').replace(/[\u0000-\u001f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '').slice(0, n);

async function searchRelay(chainId: number, q: string, signal: AbortSignal): Promise<BridgeTok[]> {
  const term = q.trim();
  const body = { chainIds: [chainId], limit: 30, ...(isAddr(term) ? { address: term.toLowerCase() } : term ? { term } : { verified: true }) };
  const res = await fetch('https://api.relay.link/currencies/v2', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!res.ok) throw new Error(`Relay ${res.status}`);
  const j = (await res.json()) as { chainId?: number; address?: string; symbol?: string; name?: string; decimals?: number; metadata?: { logoURI?: string; verified?: boolean } }[];
  const out: BridgeTok[] = [];
  for (const t of Array.isArray(j) ? j : []) {
    if (t.chainId !== chainId || typeof t.address !== 'string' || !isAddr(t.address)) continue;
    const d = Number(t.decimals);
    if (!Number.isInteger(d) || d < 0 || d > 36) continue;
    const native = t.address.toLowerCase() === ZERO;
    const logo = safeLogo(t.metadata?.logoURI);
    out.push({ address: native ? 'native' : (t.address.toLowerCase() as `0x${string}`), symbol: clean(t.symbol, 24) || 'TOKEN', decimals: d, name: clean(t.name, 48), ...(logo ? { logo } : {}), verified: !!t.metadata?.verified || KNOWN_VERIFIED.has(`${chainId}:${t.address.toLowerCase()}`) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------- wallet holdings
/** Shown with nothing typed: the wallet's own tokens first, then only these few (anything else: search). */
const TOP_COUNT: Record<number, number> = { 4663: 2, 1: 3 };
const HOODLOCK = 'https://hoodlock.tech';

/** Every token the wallet holds on Robinhood Chain, from HoodLock's index (the list hoodlock.tech shows). */
async function hoodlockWalletTokens(owner: string): Promise<BridgeTok[]> {
  const res = await fetch(`${HOODLOCK}/api/wallet/tokens?address=${owner}&from=omega`, { credentials: 'omit', referrerPolicy: 'no-referrer', headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HoodLock ${res.status}`);
  const j = (await res.json()) as { items?: { token?: { address?: string; symbol?: string; name?: string; decimals?: string | number }; value?: string }[] };
  const out: BridgeTok[] = [];
  for (const it of j.items ?? []) {
    const a = String(it.token?.address ?? '');
    const d = Number(it.token?.decimals ?? 18);
    let bal = 0n;
    try {
      bal = BigInt(it.value ?? '0');
    } catch {
      continue;
    }
    if (!isAddress(a, { strict: false }) || !Number.isInteger(d) || d < 0 || d > 36 || bal <= 0n) continue;
    out.push({ address: a.toLowerCase() as `0x${string}`, symbol: clean(it.token?.symbol, 24) || 'TOKEN', name: clean(it.token?.name, 48), decimals: d, balance: bal, verified: false });
  }
  return out;
}

/** Ethereum has no token index here: check the wallet's balance of Relay's verified tokens (one multicall). */
async function ethereumWalletTokens(owner: `0x${string}`): Promise<BridgeTok[]> {
  const list = (await searchRelay(1, '', new AbortController().signal)).filter((t) => t.address !== 'native');
  const rc = readClient(1);
  const res = await rc.client.multicall({ contracts: list.map((t) => ({ address: t.address as `0x${string}`, abi: erc20Abi, functionName: 'balanceOf' as const, args: [owner] as const })), allowFailure: true });
  return list.flatMap((t, i) => {
    const r = res[i];
    return r && r.status === 'success' && (r.result as bigint) > 0n ? [{ ...t, balance: r.result as bigint }] : [];
  });
}

const walletCache = new Map<string, { at: number; p: Promise<BridgeTok[]> }>();
/** What the wallet holds on `chainId` (native first), largest holdings first; cached 30 s. Never throws. */
function walletTokens(chainId: number, owner: `0x${string}`): Promise<BridgeTok[]> {
  const k = `${chainId}:${owner.toLowerCase()}`;
  const hit = walletCache.get(k);
  if (hit && Date.now() - hit.at < 30_000) return hit.p;
  const p = (async () => {
    const [eth, toks] = await Promise.all([
      readClient(chainId).client.getBalance({ address: owner }).catch(() => 0n),
      (chainId === 4663 ? hoodlockWalletTokens(owner) : chainId === 1 ? ethereumWalletTokens(owner) : Promise.resolve([])).catch(() => [] as BridgeTok[]),
    ]);
    return [...(eth > 0n ? [{ ...ETH_TOK, balance: eth }] : []), ...toks];
  })();
  walletCache.set(k, { at: Date.now(), p });
  return p;
}

/** HoodLock's logo for a Robinhood Chain token (on-chain logo(), Dexscreener, contractURI), from known hosts only. */
async function hoodlockLogo(addr: string): Promise<string | undefined> {
  const res = await fetch(`${HOODLOCK}/api/tokenlogo/${addr.toLowerCase()}?from=omega`, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!res.ok) return undefined;
  const u = ((await res.json()) as { url?: unknown }).url;
  return typeof u === 'string' ? safeLogo(new URL(u, HOODLOCK).href) : undefined;
}

/** Logo for a token that came without one (pinned tokens, flips): looked up once per chain+address on Relay's list. */
const logoCache = new Map<string, Promise<string | undefined>>();
function lookupLogo(chainId: number, address: `0x${string}`): Promise<string | undefined> {
  const k = `${chainId}:${address.toLowerCase()}`;
  let p = logoCache.get(k);
  if (!p) {
    p = searchRelay(chainId, address, new AbortController().signal)
      .then((r) => r.find((x) => x.address === address.toLowerCase())?.logo)
      .then((u) => u ?? (chainId === 4663 ? hoodlockLogo(address).catch(() => undefined) : undefined))
      .catch(() => (logoCache.delete(k), undefined));
    logoCache.set(k, p);
  }
  return p;
}
function useLogo(t: BridgeTok, chainId?: number): string | undefined {
  const [found, setFound] = useState<string | undefined>(undefined);
  useEffect(() => {
    setFound(undefined);
    if (t.logo || chainId === undefined || t.address === 'native') return;
    let live = true;
    void lookupLogo(chainId, t.address).then((u) => live && setFound(u));
    return () => {
      live = false;
    };
  }, [t.logo, t.address, chainId]);
  // Omega's own checked logo (by contract address, served from this site) wins over any list's picture.
  return (chainId !== undefined ? shippedLogo(chainId, t.address) : undefined) ?? t.logo ?? found;
}

/**
 * Omega's own checked logo for a token, served from this site, or undefined. Native ETH included: on every ETH-gas
 * network it is the one verified ETH picture, so the picker never loads a third-party image for it.
 */
export function shippedLogo(chainId: number, address: string): string | undefined {
  const c = address === 'native' && chainId !== 4663 && getReadableChain(chainId)?.nativeCurrency.symbol === 'ETH' ? 4663 : chainId;
  const v = verifiedToken(c, address);
  return v ? verifiedLogoUrl(v) : undefined;
}

/**
 * Keyboard in the search box: the arrows move the highlight through the rows (it stops at the ends), Enter picks the
 * highlighted row (the first one unless the arrows moved it). Nothing happens while there are no rows.
 */
export function pickerKey(key: string, active: number, count: number): { active: number; pick: boolean } {
  if (count <= 0) return { active: 0, pick: false };
  const a = Math.min(Math.max(active, 0), count - 1);
  if (key === 'ArrowDown') return { active: Math.min(a + 1, count - 1), pick: false };
  if (key === 'ArrowUp') return { active: Math.max(a - 1, 0), pick: false };
  if (key === 'Home') return { active: 0, pick: false };
  if (key === 'End') return { active: count - 1, pick: false };
  return { active: a, pick: key === 'Enter' };
}

/** A balance short enough for the list: fewer decimals as it grows, never rounded up. */
function shortBal(raw: bigint, decimals: number): string {
  const [w, f = ''] = formatUnits(raw, decimals).split('.');
  const keep = w!.length >= 7 ? 0 : w!.length >= 4 ? 2 : 4;
  const fr = f.slice(0, keep).replace(/0+$/, '');
  const whole = Number(w).toLocaleString('en-US');
  return fr ? `${whole}.${fr}` : whole === '0' && raw > 0n ? '<0.0001' : whole;
}

export function TokenMark({ t, size = 24, chainId }: { t: BridgeTok; size?: number; chainId?: number }) {
  const [broken, setBroken] = useState(false);
  const logo = useLogo(t, chainId);
  useEffect(() => setBroken(false), [logo]);
  if (logo && !broken) return <img className="br-tm" src={logo} alt="" width={size} height={size} referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  return (
    <span className="br-tm br-tm--txt" style={{ width: size, height: size, fontSize: size * 0.38 }} aria-hidden="true">
      {t.symbol.replace(/^\$+/, '').slice(0, 2).toUpperCase()}
    </span>
  );
}

/** The pill on the card: logo + symbol + chevron. `fixed` shows the token without a menu. */
export function TokenButton({ t, onClick, fixed, label, chainId }: { t: BridgeTok; onClick?: () => void; fixed?: boolean; label: string; chainId?: number }) {
  return (
    <button type="button" className="br-tb" onClick={onClick} disabled={fixed} aria-label={`${label}: ${t.symbol}`} data-testid={`bridge-token-${label.toLowerCase()}`}>
      <TokenMark t={t} size={22} {...(chainId !== undefined ? { chainId } : {})} />
      <span>{t.symbol.replace(/^\$+/, '')}</span>
      {fixed ? null : (
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </button>
  );
}

/**
 * The one token picker of the app (bridge, swap, send): search by name or paste a contract address; the wallet's own
 * tokens first; Omega's checked tokens first in results; look-alikes marked. `noNative` hides ETH (where it cannot
 * be used).
 */
export function TokenPickerDialog({ open, chainId, chainName, onClose, onPick, options, account, noNative }: { open: boolean; chainId: number; chainName: string; onClose: () => void; onPick: (t: BridgeTok) => void; options?: readonly BridgeTok[]; account?: `0x${string}` | null; noNative?: boolean }) {
  const [q, setQ] = useState('');
  const [list, setList] = useState<BridgeTok[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    const ctl = new AbortController();
    setErr(null);
    // A new search: never leave the previous results up while Relay answers.
    if (q.trim()) setList(null);
    if (options) {
      const term = q.trim().toLowerCase();
      setList(options.filter((x) => !term || x.symbol.toLowerCase().includes(term) || (x.name ?? '').toLowerCase().includes(term) || (x.address !== 'native' && x.address.startsWith(term))));
      return;
    }
    const t = setTimeout(async () => {
      try {
        let r = await searchRelay(chainId, q, ctl.signal);
        const term = q.trim();
        r = rankSearch(chainId, term, r);
        // A pasted address Relay doesn't list: read it from the contract (Robinhood Chain only).
        if (!r.length && isAddr(term) && chainId === 4663) {
          const m = await readErc20Metadata(readClient(4663), term as `0x${string}`);
          if (m.decimals !== null) r = [{ address: term.toLowerCase() as `0x${string}`, symbol: clean(m.symbol, 24) || 'TOKEN', decimals: m.decimals, name: clean(m.name, 48), verified: false }];
        }
        if (!term) {
          // Nothing typed: the wallet's own tokens first (largest first), then only the top few. Anything else: search.
          const top = [ETH_TOK, ...r.filter((x) => x.address !== 'native')].slice(0, TOP_COUNT[chainId] ?? 3);
          // Show the top tokens at once; the wallet's own tokens slot in above them when they arrive.
          if (!ctl.signal.aborted) setList(top);
          const held = account ? await walletTokens(chainId, account) : [];
          if (ctl.signal.aborted) return;
          const logoOf = new Map(r.map((x) => [x.address, x]));
          const mine = held.map((h) => (KNOWN_VERIFIED.has(`${chainId}:${h.address}`) ? { ...h, verified: true } : h)).map((h) => ({ ...(logoOf.get(h.address) ?? {}), ...h, ...(logoOf.get(h.address)?.logo ? { logo: logoOf.get(h.address)!.logo } : {}), ...(logoOf.get(h.address)?.verified ? { verified: true } : {}) }));
          r = [...orderWalletTokens(chainId, mine), ...top.filter((t) => !held.some((h) => h.address === t.address))];
          if (!held.length) return;
        }
        setList(r);
      } catch (e) {
        if (!ctl.signal.aborted) setErr('Couldn’t search right now. Try again in a moment.');
      }
    }, q ? 250 : 0);
    return () => (clearTimeout(t), ctl.abort());
  }, [open, chainId, q, options, account]);
  useEffect(() => {
    if (!open) (setQ(''), setList(null));
  }, [open]);
  const rows = useMemo(() => (list ?? []).filter((t) => !(noNative && t.address === 'native')), [list, noNative]);
  // Keyboard: the highlighted row (arrows), picked with Enter; back to the first row whenever the results change.
  const [active, setActive] = useState(0);
  useEffect(() => setActive(0), [rows]);
  useEffect(() => {
    if (open && rows.length) document.getElementById(`tok-opt-${active}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active, rows]);
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter'].includes(e.key)) return;
    if ((e.key === 'Home' || e.key === 'End') && !rows.length) return;
    e.preventDefault();
    const r = pickerKey(e.key, active, rows.length);
    setActive(r.active);
    if (r.pick) onPick(rows[r.active]!);
  };
  return (
    <Dialog open={open} onClose={onClose} kicker={`On ${chainName}`} title="Select a token" className="br-tpd">
      <input className="om-input br-tpd__q" autoFocus role="combobox" aria-expanded="true" aria-controls="tok-pick-list" aria-autocomplete="list" {...(rows.length ? { 'aria-activedescendant': `tok-opt-${Math.min(active, rows.length - 1)}` } : {})} onKeyDown={onKey} placeholder="Search a name or paste a contract address" value={q} onChange={(e) => setQ(e.target.value)} spellCheck={false} autoComplete="off" aria-label="Search by symbol, name or address" data-testid="token-search" />
      <div className="br-tpd__list" role="listbox" id="tok-pick-list" aria-label="Tokens">
        {err ? <p className="br-tpd__note">{err}</p> : list === null ? <p className="br-tpd__note">Loading…</p> : rows.length === 0 ? <p className="br-tpd__note">No token found on {chainName}. Check the name, or paste the contract address.</p> : null}
        {rows.map((t, i) => (
          <button key={t.address} id={`tok-opt-${i}`} type="button" role="option" aria-selected={i === active} className={`br-tpd__row${i === active ? ' is-active' : ''}`} onClick={() => onPick(t)} onMouseMove={() => i !== active && setActive(i)} data-testid={`token-option-${t.address}`}>
            <TokenMark t={t} size={32} chainId={chainId} />
            <span className="br-tpd__t">
              <b>
                {t.symbol.replace(/^\$+/, '')}
                {t.verified ? <span className="br-tpd__ok">Verified</span> : t.listed ? <span className="br-tpd__listed" title="Logo checked by contract address. The token is still checked before you swap.">Listed</span> : t.lookalike ? <span className="br-tpd__warn br-tpd__warn--bad" title="Same ticker as a verified token, but a different contract. Check the address.">Look-alike</span> : <span className="br-tpd__warn">Unverified</span>}
              </b>
              <span>{t.name || ''}</span>
            </span>
            {t.balance !== undefined ? (
              <span className="br-tpd__bal om-data">{shortBal(t.balance, t.decimals)}</span>
            ) : (
              <span className="br-tpd__a om-data">{t.address === 'native' ? 'Native' : `${t.address.slice(0, 6)}…${t.address.slice(-4)}`}</span>
            )}
          </button>
        ))}
        {!q.trim() && chainId === 1 && rows.length > 0 ? <p className="br-tpd__note br-tpd__more">Search to find other tokens.</p> : null}
      </div>
    </Dialog>
  );
}
