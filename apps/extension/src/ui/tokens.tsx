/**
 * Token pictures in the extension: thin wrappers around the shared TokenIcon (@omega/tokens/react).
 *  - verified logos ship inside the extension (dist/token-logos/, same origin);
 *  - other tokens: the creator's picture only through the Omega server (re-encoded, marked "from the creator · not
 *    verified"), a warning sign for look-alikes, or a pattern made from the address;
 *  - the contract address is always printed next to the token by the caller (TokenChip prints it itself).
 */
import type { ReactNode } from 'react';
import { Row } from '@omega/design';
import { getAddress } from 'viem';
import { readTokenMetadata, getChain } from '@omega/chain';
import { TokenIcon, TokenLogoProvider, TokenLogoTag } from '@omega/tokens/react';
import { verifiedToken } from '@omega/tokens/list';
import { rc } from './lib/chain.ts';
import { useLive } from './lib/state.tsx';
import { omegaCopyWarning } from './lib/omega.ts';
import { EXT_LOGO_BASE, OMEGA_API_BASE, knownToken, tokenAmountText, tokenCallOf, type TokenRefLite } from './lib/tokenCall.ts';

/** Omega API for creator pictures: production, or the local override of a dev/e2e build. */
const API_BASE: string = (typeof __OMEGA_BUILD__ !== 'undefined' && __OMEGA_BUILD__.apiUrl) || OMEGA_API_BASE;

export function ExtTokenLogos({ children }: { children: ReactNode }) {
  return (
    <TokenLogoProvider apiBase={API_BASE} logoBase={EXT_LOGO_BASE}>
      {children}
    </TokenLogoProvider>
  );
}

type Ref = { chainId: number; address: string; symbol?: string | undefined; name?: string | undefined; trusted?: boolean | undefined };

const props = (t: Ref) => {
  const k = knownToken(t.chainId, t.address);
  const symbol = t.symbol ?? k?.symbol;
  const name = t.name ?? k?.name;
  // The gas token of any ETH chain (testnets, the local dev chain) is ETH: same verified ETH logo.
  const chainId = t.address === 'native' && symbol === 'ETH' && !verifiedToken(t.chainId, 'native') ? 4663 : t.chainId;
  return { chainId, address: t.address === 'native' ? 'native' : t.address.toLowerCase(), ...(symbol ? { symbol } : {}), ...(name ? { name } : {}), trusted: t.trusted ?? !!k?.trusted };
};

/** The round token picture. Registry tokens are trusted automatically. */
export function TokenMark({ size = 32, className, ...t }: Ref & { size?: number; className?: string }) {
  return <TokenIcon {...props(t)} size={size} {...(className ? { className } : {})} />;
}

/** "from the creator · not verified" / "looks like X · picture hidden" tag (nothing for verified logos). */
export function TokenTag(t: Ref) {
  return <TokenLogoTag {...props(t)} />;
}

/** Two tokens, overlapped (swap rows). */
export function TokenPair({ a, b, size = 30 }: { a: Ref; b: Ref; size?: number }) {
  return (
    <span className="x-tpair" style={{ width: Math.round(size * 1.55), height: size }}>
      <TokenMark {...a} size={Math.round(size * 0.8)} className="x-tpair__a" />
      <TokenMark {...b} size={Math.round(size * 0.8)} className="x-tpair__b" />
    </span>
  );
}

const shortA = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/**
 * Picture + symbol + tag + address, on one line (reviews and lists). `address`: 'short' (default), 'full' or 'none'
 * (only when the caller prints the address right next to it).
 */
export function TokenChip({ t, size = 20, address = 'short', testId }: { t: Ref; size?: number; address?: 'short' | 'full' | 'none'; testId?: string }) {
  const p = props(t);
  return (
    <span className="x-tchip" data-testid={testId}>
      <TokenMark {...t} size={size} />
      <b className="x-tchip__sym">{p.symbol ?? (p.address === 'native' ? 'Native asset' : 'Unknown token')}</b>
      <TokenTag {...t} />
      {p.address === 'native' ? (
        address === 'none' ? null : <span className="x-micro">native</span>
      ) : address === 'none' ? null : (
        <span className="om-data x-tchip__addr" title={getAddress(p.address)}>{address === 'full' ? getAddress(p.address) : shortA(p.address)}</span>
      )}
    </span>
  );
}

/**
 * Symbol / name / decimals for a token the registry does not know (approval windows): read from the chain the request
 * is for, when the extension can read that chain. Names are display text only; identity stays the address.
 */
export function useTokenFacts(chainId: number | undefined, address: string | undefined): TokenRefLite | null {
  const k = chainId !== undefined && address ? knownToken(chainId, address) : null;
  const can = !k && chainId !== undefined && !!address && /^0x[0-9a-fA-F]{40}$/.test(address) && !!getChain(chainId);
  const [m] = useLive(can ? `tmeta:${chainId}:${address!.toLowerCase()}` : null, () => readTokenMetadata(rc(chainId!), address!));
  if (k) return k;
  if (chainId === undefined || !address) return null;
  const base: TokenRefLite = { chainId, address: address.toLowerCase(), trusted: false };
  if (m.status === 'ok' && m.data.codeSize > 0) return { ...base, ...(m.data.symbol ? { symbol: m.data.symbol } : {}), ...(m.data.name ? { name: m.data.name } : {}), decimals: m.data.decimals };
  return base;
}

/**
 * Approval windows: when a site (or a WalletConnect app) asks to call a token contract directly (approve, transfer,
 * …), show which token it is, with its picture, symbol, tag and full contract address, and the amount it covers.
 */
export function TokenCallRows({ chainId, tx }: { chainId: number | undefined; tx: { to?: string | null | undefined; data?: string | null | undefined } }) {
  const call = tokenCallOf({ to: tx.to ?? null, data: tx.data ?? null });
  const facts = useTokenFacts(call ? chainId : undefined, call?.token);
  if (!call || !facts) return null;
  const amount = tokenAmountText(call.amount, facts.decimals, facts.symbol);
  // A token that calls itself $OMEGA but is not the official address: the shared scam warning, right here.
  const omegaCopy = chainId !== undefined ? omegaCopyWarning(chainId, facts.address, facts.name, facts.symbol) : null;
  return (
    <>
      <Row label="Token" value={<TokenChip t={facts} size={22} address="full" testId="w-token" />} data={false} />
      {omegaCopy ? <p className="x-note x-note--signal" role="alert" data-testid="w-omega-copy">{omegaCopy}</p> : null}
      <Row label={call.action === 'approve' || call.action === 'increaseAllowance' ? 'Permission to spend' : 'Moves'} value={amount} data={false} />
    </>
  );
}
