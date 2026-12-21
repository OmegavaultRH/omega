/**
 * Read an arbitrary ERC-20's metadata on-chain, with sanity checks. A token's name and symbol are chosen by whoever
 * deployed it: they are DISPLAY TEXT ONLY and never identify a token. Identity is the address. On Robinhood Chain many
 * launchpad tokens share a symbol (several "OPCAT" and "JOB" contracts were created in one day, 2026-12-14).
 */
import { getAddress, hexToString, isAddress, parseAbi, type Address, type Hex } from 'viem';
import { omegaLookalike, omegaToken } from '@omega/domain/omegaToken';
import type { ReadClient } from './read.ts';

export const ERC20_META_ABI = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
]);
const BYTES32_META_ABI = parseAbi(['function name() view returns (bytes32)', 'function symbol() view returns (bytes32)']);

/** Tokens with D+C evidence on 4663 (chain-support-matrix). A symbol match with a DIFFERENT address is a red flag. */
export const KNOWN_TOKENS: Readonly<Record<number, readonly { address: Address; symbol: string; name: string; decimals: number }[]>> = {
  4663: [
    { address: '0x0bd7d308f8e1639fab988df18a8011f41eacad73', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
    { address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', symbol: 'USDG', name: 'Global Dollar', decimals: 6 },
    // HoodLock's $LOCK: symbol/decimals read on chain 2026-12-17, not a proxy. Another "LOCK" address is a look-alike.
    { address: '0xd5bf43f29bf7aa5bb42ae9e217b84b86eb7a4b94', symbol: 'LOCK', name: 'HoodLock', decimals: 18 },
    // The official $OMEGA (Pons launch), once packages/domain/src/omegaToken.ts has its address.
    ...officialOmega(4663),
  ],
  // Base: the OP Stack WETH predeploy and Circle's native USDC (symbol and decimals read on chain 2026-12-21).
  8453: [
    { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 },
    { address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', symbol: 'USDC', name: 'USD Coin', decimals: 6 },
  ],
};

function officialOmega(chainId: number): { address: Address; symbol: string; name: string; decimals: number }[] {
  const t = omegaToken(chainId);
  return t ? [{ address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals }] : [];
}
/** Symbols that people associate with a specific, well-known asset. Anything else calling itself this is suspicious. */
export const IMPERSONATION_SYMBOLS = ['ETH', 'WETH', 'USDG', 'USDC', 'USDT', 'DAI', 'WBTC', 'BTC', 'HOOD', 'ARB', 'OMEGA'] as const;

export type TokenMetaIssue =
  | 'no_code'
  | 'no_decimals'
  | 'odd_decimals'
  | 'no_symbol'
  | 'hidden_characters'
  | 'non_ascii'
  | 'text_truncated'
  | 'zero_supply'
  | 'impersonates_known_symbol'
  /** Symbol reads as OMEGA (also ΩMEGA, 0MEGA, OMEGA2…) but this is not the official $OMEGA address. */
  | 'impersonates_omega'
  /** Only the name contains OMEGA. Not the official $OMEGA. */
  | 'omega_name_lookalike'
  | 'not_erc20';

export interface TokenMetadata {
  chainId: number;
  address: Address;
  /** Cleaned, length-limited display text. NEVER use for identity. */
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: bigint | null;
  codeSize: number;
  /** True if this address is one of KNOWN_TOKENS. */
  known: boolean;
  issues: TokenMetaIssue[];
  blockNumber: bigint;
}

/**
 * Characters that render as nothing (or as a space) and are used to make a clone look like a known token: C0/C1
 * controls, zero-width and bidi controls, word joiners, BOM, soft hyphen, combining grapheme joiner, Arabic letter
 * mark, Hangul fillers, Khmer inherent vowels, Mongolian vowel separator and free variation selectors, variation
 * selectors, and Unicode tag characters (RT-WEB-02, redteam-apps-2026-12).
 */
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;

/** Latin look-alikes from Cyrillic, Greek, Cherokee, Armenian and Latin small capitals (upper-case Latin target). */
const SKELETON: Readonly<Record<string, string>> = Object.fromEntries(
  (
    [
      ['A', 'АаΑαᎪᴀ'], ['B', 'ВвΒβᏴʙ'], ['C', 'СсϹϲᏟᴄⅭ'], ['D', 'ԀԁᎠᴅⅮ'], ['E', 'ЕеЁёΕεᎬᴇ'], ['G', 'ԌԍᏀɢ'],
      ['H', 'НнҺһΗᎻʜ'], ['I', 'ІіӀΙιᏆɪⅠ'], ['J', 'ЈјᎫᴊ'], ['K', 'КкΚκᏦᴋ'], ['L', 'ᏞʟⅬ'], ['M', 'МмΜᎷᴍⅯ'],
      ['N', 'ΝɴՈ'], ['O', 'ОоΟοՕօᴏ'], ['P', 'РрΡρᏢᴘ'], ['Q', 'Ԛԛ'], ['R', 'ʀᏒ'], ['S', 'ЅѕᏚꜱՏ'], ['T', 'ТтΤτᎢᴛ'],
      ['U', 'ՍᴜυϒЦ'], ['V', 'ѴѵᏙᴠⅤ'], ['W', 'ԜԝᎳᴡ'], ['X', 'ХхΧχⅩ'], ['Y', 'УуҮүΥ'], ['Z', 'ΖᏃᴢ'],
    ] as const
  ).flatMap(([to, from]) => [...from].map((ch) => [ch, to])),
);

/**
 * What a symbol LOOKS like: NFKC (folds full-width and mathematical letters), invisible characters removed, look-alike
 * letters folded to Latin, upper case, A–Z and 0–9 only. "USDС" (Cyrillic Es), "ＵＳＤＧ" and "US­DC" all give
 * the skeleton of the real symbol. Used only to DETECT impersonation, never to display or identify a token.
 */
export function symbolSkeleton(raw: string): string {
  const fold = (ch: string) => SKELETON[ch] ?? ch;
  return [...raw.normalize('NFKC').replace(HIDDEN, '')]
    .map(fold)
    .join('')
    .toUpperCase()
    .split('')
    .map(fold)
    .join('')
    .replace(/[^A-Z0-9]/g, '');
}

/** Strip control, zero-width and bidi-override characters; collapse whitespace; cap the length. */
export function sanitizeTokenText(raw: string, max = 32): { text: string; hidden: boolean; nonAscii: boolean; truncated: boolean } {
  const hidden = HIDDEN.test(raw);
  HIDDEN.lastIndex = 0;
  let t = raw.replace(HIDDEN, '').replace(/\s+/g, ' ').trim();
  const nonAscii = /[^\x20-\x7e]/.test(t);
  const truncated = [...t].length > max;
  if (truncated) t = [...t].slice(0, max).join('') + '…';
  return { text: t, hidden, nonAscii, truncated };
}

/** Short form for UI: 0x1234…abcd. Always show alongside a symbol. */
export function shortAddress(a: string): string {
  return `${a.slice(0, 6)}…${a.slice(-4)}`;
}

async function readString(rc: ReadClient, address: Address, fn: 'name' | 'symbol', blockNumber: bigint): Promise<string | null> {
  try {
    return await rc.client.readContract({ address, abi: ERC20_META_ABI, functionName: fn, blockNumber });
  } catch {
    try {
      const b = (await rc.client.readContract({ address, abi: BYTES32_META_ABI, functionName: fn, blockNumber })) as Hex;
      return hexToString(b, { size: 32 }).replace(/\u0000+$/, '');
    } catch {
      return null;
    }
  }
}

export function isKnownToken(chainId: number, address: string): boolean {
  return (KNOWN_TOKENS[chainId] ?? []).some((t) => t.address === address.toLowerCase());
}

/** Read and check metadata of any token address. Never throws for a bad token: problems are listed in `issues`. */
export async function readTokenMetadata(rc: ReadClient, address: string, blockNumber?: bigint): Promise<TokenMetadata> {
  if (!isAddress(address, { strict: false })) throw new Error('not an address');
  const addr = address.toLowerCase() as Address;
  const block = blockNumber ?? (await rc.client.getBlockNumber());
  const issues: TokenMetaIssue[] = [];
  const code = await rc.client.getCode({ address: getAddress(addr), blockNumber: block });
  const codeSize = code ? (code.length - 2) / 2 : 0;
  const base = { chainId: rc.chain.id, address: addr, codeSize, known: isKnownToken(rc.chain.id, addr), blockNumber: block };
  if (codeSize === 0) return { ...base, name: '', symbol: '', decimals: 0, totalSupply: null, issues: ['no_code'] };
  const [rawName, rawSymbol, decimals, totalSupply] = await Promise.all([
    readString(rc, addr, 'name', block),
    readString(rc, addr, 'symbol', block),
    rc.client.readContract({ address: addr, abi: ERC20_META_ABI, functionName: 'decimals', blockNumber: block }).catch(() => null),
    rc.client.readContract({ address: addr, abi: ERC20_META_ABI, functionName: 'totalSupply', blockNumber: block }).catch(() => null),
  ]);
  const balOk = await rc.client.readContract({ address: addr, abi: ERC20_META_ABI, functionName: 'balanceOf', args: ['0x000000000000000000000000000000000000dEaD'], blockNumber: block }).then(() => true, () => false);
  if (!balOk || totalSupply === null) issues.push('not_erc20');
  const n = sanitizeTokenText(rawName ?? '', 40);
  const s = sanitizeTokenText(rawSymbol ?? '', 16);
  if (!s.text) issues.push('no_symbol');
  if (n.hidden || s.hidden) issues.push('hidden_characters');
  if (n.nonAscii || s.nonAscii) issues.push('non_ascii');
  if (n.truncated || s.truncated) issues.push('text_truncated');
  if (decimals === null) issues.push('no_decimals');
  else if (decimals > 36) issues.push('odd_decimals');
  if (totalSupply === 0n) issues.push('zero_supply');
  // Skeleton of the RAW symbol: look-alike letters and invisible characters must not dodge the check (RT-WEB-02).
  const upper = symbolSkeleton(rawSymbol ?? '');
  const omegaLike = base.known ? null : omegaLookalike(rawName ?? '', rawSymbol ?? '');
  if (omegaLike === 'symbol') issues.push('impersonates_omega');
  else if (!base.known && (IMPERSONATION_SYMBOLS as readonly string[]).includes(upper)) issues.push('impersonates_known_symbol');
  if (omegaLike === 'name') issues.push('omega_name_lookalike');
  return { ...base, name: n.text, symbol: s.text, decimals: decimals === null || decimals > 36 ? 0 : Number(decimals), totalSupply, issues };
}

export const TOKEN_META_ISSUE_TEXT: Readonly<Record<TokenMetaIssue, string>> = {
  no_code: 'There is no token at this address.',
  no_decimals: 'This token does not say how many decimals it uses, so amounts may be shown wrong.',
  odd_decimals: 'This token reports an unusual number of decimals.',
  no_symbol: 'This token has no symbol.',
  hidden_characters: 'The token name contains hidden characters. That is a common trick to look like another token.',
  non_ascii: 'The token name uses unusual letters that can look like other letters.',
  text_truncated: 'The token name is very long and was shortened.',
  zero_supply: 'This token has no supply.',
  impersonates_known_symbol: 'This token uses the name of a well-known token, but it is a different contract. It may be a copy made to trick people.',
  impersonates_omega: 'This token calls itself OMEGA, but it is not the official $OMEGA. It is a copy. Only the address shown in the Omega app is the official $OMEGA.',
  omega_name_lookalike: 'This token has OMEGA in its name, but it is not the official $OMEGA. Only the address shown in the Omega app is the official $OMEGA.',
  not_erc20: 'This address does not behave like a normal token.',
};
