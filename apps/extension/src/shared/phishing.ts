/**
 * Local phishing heuristics for a site origin. These are heuristics (basis: heuristic), never proof. They run on
 * the origin the browser reports for the sender, never on page-provided text.
 */
export interface OriginFinding {
  code: 'unparseable' | 'punycode' | 'non_ascii' | 'lookalike' | 'brand_in_subdomain' | 'insecure_http' | 'ip_host' | 'many_subdomains';
  severity: 'info' | 'medium' | 'high';
  message: string;
  /** For lookalikes: the known domain it resembles. */
  resembles?: string;
}

/** Domains users commonly reach with a wallet on Robinhood Chain / EVM. Lowercase, registrable form. */
export const KNOWN_DOMAINS: readonly string[] = [
  'robinhood.com', 'chain.robinhood.com', 'robinhoodchain.blockscout.com', 'uniswap.org', 'app.uniswap.org', 'metamask.io', 'phantom.com', 'phantom.app',
  'rabby.io', 'coinbase.com', 'etherscan.io', 'arbiscan.io', 'arbitrum.io', 'bridge.arbitrum.io', 'opensea.io', 'revoke.cash', 'safe.global', 'walletconnect.com',
  'privacypools.com', '0xbow.io', 'aave.com', 'curve.fi', 'lido.fi', 'ledger.com', 'trezor.io',
];

// Visual confusables folded to a skeleton (subset of Unicode TR39 + common ASCII tricks).
const CONFUSABLE: Record<string, string> = {
  '0': 'o', '1': 'l', '3': 'e', '5': 's', '7': 't', '|': 'l', 'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'х': 'x', 'у': 'y', 'і': 'i', 'ӏ': 'l',
  'ԁ': 'd', 'ս': 'u', 'ո': 'n', 'ɡ': 'g', 'ı': 'i', 'ⅼ': 'l', 'ｏ': 'o',
  // Added by red team EXT-06: Greek, more Cyrillic, Armenian, Latin IPA and Cherokee letters that render like ASCII.
  'ο': 'o', 'α': 'a', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'ϲ': 'c', 'ϳ': 'j', 'ω': 'w',
  'ѕ': 's', 'ј': 'j', 'һ': 'h', 'ԛ': 'q', 'ԝ': 'w', 'к': 'k', 'м': 'm', 'т': 't', 'в': 'b', 'н': 'h', 'ү': 'y', 'ɩ': 'i', 'ɑ': 'a',
  'օ': 'o', 'ց': 'g', 'հ': 'h', 'ա': 'w', 'ꮯ': 'c', 'ꭺ': 'a', 'ꮃ': 'w', 'ꭼ': 'e', 'ꮪ': 's', 'ꮻ': 'o', 'ꮲ': 'p', 'ꮮ': 'l',
};

export function skeleton(s: string): string {
  let out = '';
  for (const ch of s.normalize('NFKC').toLowerCase()) out += CONFUSABLE[ch] ?? ch;
  return out.replace(/rn/g, 'm').replace(/vv/g, 'w').replace(/cl/g, 'd').replace(/-/g, '');
}

/** Optimal string alignment distance (Damerau-Levenshtein with adjacent transpositions). */
export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1);
      d[i]![j] = v;
    }
  }
  return d[a.length]![b.length]!;
}

/** Approximate registrable domain: last two labels (good enough for heuristics; not a PSL implementation). */
export function registrable(host: string): string {
  const parts = host.split('.').filter(Boolean);
  return parts.slice(-2).join('.');
}

/** Decode one punycode label (RFC 3492). Used only to show the user what an xn-- label renders as. */
export function decodePunycodeLabel(label: string): string {
  if (!label.startsWith('xn--')) return label;
  const input = label.slice(4);
  const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
  let n = 128, i = 0, bias = 72;
  const out: number[] = [];
  const b = input.lastIndexOf('-');
  if (b > 0) for (const c of input.slice(0, b)) out.push(c.charCodeAt(0));
  let pos = b > 0 ? b + 1 : 0;
  const adapt = (delta: number, numPoints: number, first: boolean) => {
    delta = first ? Math.floor(delta / damp) : delta >> 1;
    delta += Math.floor(delta / numPoints);
    let k = 0;
    while (delta > ((base - tMin) * tMax) >> 1) { delta = Math.floor(delta / (base - tMin)); k += base; }
    return k + Math.floor(((base - tMin + 1) * delta) / (delta + skew));
  };
  try {
    while (pos < input.length) {
      const oldi = i;
      let w = 1;
      for (let k = base; ; k += base) {
        const c = input.charCodeAt(pos++);
        const digit = c - 48 < 10 ? c - 22 : c - 65 < 26 ? c - 65 : c - 97 < 26 ? c - 97 : base;
        if (digit >= base || Number.isNaN(digit)) throw new Error('bad');
        i += digit * w;
        const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
        if (digit < t) break;
        w *= base - t;
      }
      bias = adapt(i - oldi, out.length + 1, oldi === 0);
      n += Math.floor(i / (out.length + 1));
      i %= out.length + 1;
      out.splice(i++, 0, n);
    }
    return String.fromCodePoint(...out);
  } catch {
    return label;
  }
}

export function checkOrigin(origin: string, known: readonly string[] = KNOWN_DOMAINS): OriginFinding[] {
  const findings: OriginFinding[] = [];
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return [{ code: 'unparseable', severity: 'high', message: 'This origin could not be parsed.' }];
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol === 'http:' && host !== 'localhost' && host !== '127.0.0.1') findings.push({ code: 'insecure_http', severity: 'high', message: 'This site does not use HTTPS. Anyone on the network could change what it shows you.' });
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) findings.push({ code: 'ip_host', severity: 'medium', message: 'This site is a bare IP address, not a domain name.' });
  const labels = host.split('.');
  const display = labels.map(decodePunycodeLabel).join('.');
  if (labels.some((l) => l.startsWith('xn--'))) {
    findings.push({ code: 'punycode', severity: 'medium', message: `This domain uses international characters. It is shown as "${display}" but its real address is "${host}".` });
  }
  if (/[^\x00-\x7f]/.test(display) && !labels.some((l) => l.startsWith('xn--'))) findings.push({ code: 'non_ascii', severity: 'medium', message: 'This domain contains non-ASCII characters.' });
  if (labels.length > 4) findings.push({ code: 'many_subdomains', severity: 'info', message: 'This address has an unusual number of subdomains.' });

  const reg = registrable(display);
  const knownRegs = new Set(known.map(registrable));
  if (!knownRegs.has(reg) && !known.includes(display)) {
    const sk = skeleton(reg.split('.')[0] ?? reg);
    for (const k of known) {
      const kreg = registrable(k);
      const kname = kreg.split('.')[0] ?? kreg;
      const ksk = skeleton(kname);
      const dist = editDistance(sk, ksk);
      const threshold = ksk.length >= 8 ? 2 : 1;
      if (sk === ksk || (dist > 0 && dist <= threshold) || (sk.length > ksk.length && sk.includes(ksk) && ksk.length >= 5)) {
        findings.push({ code: 'lookalike', severity: 'high', message: `"${display}" looks similar to ${kreg}, but it is a different site.`, resembles: kreg });
        break;
      }
    }
    // Brand used as a subdomain of an unrelated domain (uniswap.org.claim-airdrop.xyz).
    const sub = labels.slice(0, -2).join('.');
    // A known registrable domain spelled out inside the host, as whole labels or joined by hyphens, whatever the brand's
    // length: aave.com.claim-rewards.xyz, lido-fi.com, safe-global.app (red team EXT-06; the substring rule below
    // needs 5+ letters, so aave, lido, safe and curve slipped through).
    const dotted = `.${display.split('.').map((l) => skeleton(l.replace(/-/g, '.'))).join('.').replace(/\.+/g, '.')}.`;
    let spelled: string | undefined;
    for (const k of knownRegs) {
      if (dotted.includes(`.${skeleton(k)}.`)) {
        spelled = k;
        break;
      }
    }
    if (spelled && !findings.some((f) => f.code === 'lookalike' || f.code === 'brand_in_subdomain')) {
      findings.push({ code: 'brand_in_subdomain', severity: 'high', message: `"${spelled}" appears inside this address, but the site is really ${reg}.`, resembles: spelled });
    }
    for (const k of spelled ? [] : knownRegs) {
      if (sub && (sub === k || sub.endsWith(`.${k}`) || sub.includes(k.split('.')[0]!) )) {
        if (k.split('.')[0]!.length >= 5) {
          findings.push({ code: 'brand_in_subdomain', severity: 'high', message: `"${k}" appears inside this address, but the site is really ${reg}.`, resembles: k });
          break;
        }
      }
    }
  }
  return findings;
}
