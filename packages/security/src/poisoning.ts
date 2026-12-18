/**
 * Address poisoning / lookalike detection against the user's own address book (local only).
 * Attackers generate vanity addresses matching the first and last few hex characters of an address the user
 * has used, then plant zero-value transfers so it appears in history.
 */

export interface AddressBookEntry {
  address: string;
  label: string;
  /** How the user knows this address: they added it, or it came from their history. */
  source: 'user' | 'history';
}

export interface LookalikeMatch {
  candidate: `0x${string}`;
  similarTo: AddressBookEntry;
  prefixLen: number;
  suffixLen: number;
}

function common(a: string, b: string, fromEnd: boolean): number {
  let n = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = fromEnd ? a[a.length - 1 - i] : a[i];
    const y = fromEnd ? b[b.length - 1 - i] : b[i];
    if (x !== y) break;
    n++;
  }
  return n;
}

/**
 * Flags `candidate` when it is NOT in the book but shares ≥ minPrefix leading and ≥ minSuffix trailing hex
 * characters with an entry, or ≥ (minPrefix+minSuffix) on one side. Defaults catch the common 4+4 attack.
 */
export function findLookalikes(candidate: string, book: readonly AddressBookEntry[], opts: { minPrefix?: number; minSuffix?: number } = {}): LookalikeMatch[] {
  const c = candidate.toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(c)) return [];
  const minP = opts.minPrefix ?? 3;
  const minS = opts.minSuffix ?? 3;
  if (book.some((e) => e.address.toLowerCase() === c)) return [];
  const out: LookalikeMatch[] = [];
  for (const e of book) {
    const a = e.address.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(a)) continue;
    const p = common(c.slice(2), a.slice(2), false);
    const s = common(c.slice(2), a.slice(2), true);
    // One-sided threshold: 6 hex characters (2^-24 random-collision odds). It was minP+minS+2 = 8, which let a vanity
    // address matching only the last 7 characters (what many UIs show as "…2345678") pass (red team RT-A6).
    if ((p >= minP && s >= minS) || p >= minP + minS || s >= minP + minS) {
      out.push({ candidate: c as `0x${string}`, similarTo: e, prefixLen: p, suffixLen: s });
    }
  }
  return out.sort((x, y) => y.prefixLen + y.suffixLen - (x.prefixLen + x.suffixLen));
}

export function isKnownAddress(candidate: string, book: readonly AddressBookEntry[]): AddressBookEntry | undefined {
  const c = candidate.toLowerCase();
  return book.find((e) => e.address.toLowerCase() === c);
}
