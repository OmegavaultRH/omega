/**
 * Log redaction. Use `redact` on any object before logging, telemetry or support export, and
 * `redactString` on free-form text. Conservative by design: false positives are acceptable.
 */

const SENSITIVE_KEY = /(secret|private|priv_?key|seed|mnemonic|phrase|password|passphrase|pin\b|^sk$|secretkey|signature|^sig$|note|viewing_?key|spend(ing)?_?key|stealth_?key|^ephemeral_?key$|nullifier|commitment_?secret|auth(orization)?_?token|token$|^kek$|entropy|xprv|^wif$|credential|bearer|cookie|session_?key|api_?key|recovery_?code|backup_?code)/i;
/** Keys whose 32-byte hex values are public identifiers (kept so support can follow a transaction). */
const PUBLIC_HASH_KEY = /(hash|digest|root|txid)$/i;
const ADDRESS_KEY = /(address|owner|from|to|recipient|spender|account|wallet)$/i;

export interface RedactOptions {
  /** Mask addresses to 0x1234…abcd (default true). Support exports may keep them only with user consent. */
  maskAddresses?: boolean;
  maxDepth?: number;
}

export function maskAddress(a: string): string {
  return /^0x[0-9a-fA-F]{40}$/.test(a) ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

/** Credentials inside URLs: userinfo, and path segments that look like API keys (Infura /v3/<32 hex>, Alchemy /v2/<key>). */
function redactUrl(url: string): string {
  return url
    .replace(/^(https?|wss?):\/\/[^\s/@]+@/i, '$1://[REDACTED]@')
    .replace(/\/((?!0x)[A-Za-z0-9_-]{20,})(?=[/?#]|$)/g, (m, seg: string) => (/[0-9]/.test(seg) && /[A-Za-z]/.test(seg) ? '/[REDACTED]' : m));
}

export function redactString(s: string, opts: RedactOptions & { keepHash32?: boolean } = {}): string {
  let out = s
    // URLs first, so path-embedded keys and user:pass never survive
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, (m) => redactUrl(m))
    // long hex blobs (keys, signatures, ciphertexts): ≥ 128 hex chars
    .replace(/0x[0-9a-fA-F]{128,}/g, (m) => `[REDACTED hex ${(m.length - 2) / 2}B]`)
    .replace(/\b[0-9a-fA-F]{128,}\b/g, (m) => `[REDACTED hex ${m.length / 2}B]`)
    // bearer / basic tokens
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
    // 12/15/18/21/24-word sequences (likely recovery phrases), any case, optionally numbered or comma-separated
    .replace(/\b(?:[A-Za-z]{3,8}(?:\s*,\s*|\s+)(?:\d{1,2}[.):]\s*)?){11,23}[A-Za-z]{3,8}\b/g, '[REDACTED phrase]')
    // Long grouped codes (e.g. printed recovery material) and pairing session material. Pairing data is public by
    // design (key-lifecycle §5.4) but session ids/challenges are single-use and have no place in logs.
    .replace(/\b(?:[0-9A-HJKMNP-TV-Z]{4}-){13,}[0-9A-HJKMNP-TV-Z]{1,4}\b/g, '[REDACTED backup code]')
    .replace(/omega-pair:v1\?[^\s"']+/g, 'omega-pair:v1?[REDACTED]')
    .replace(/omega-pairresp:v1\/[^\s"']+/g, 'omega-pairresp:v1/[REDACTED]')
    // long base64/base64url blobs
    .replace(/[A-Za-z0-9+/_-]{200,}={0,2}/g, (m) => `[REDACTED blob ${m.length}ch]`)
    // URL query secrets
    .replace(/([?&#](?:key|token|apikey|api_key|secret|t)=)[^&#\s]+/gi, '$1[REDACTED]');
  // Exactly 32 bytes of hex (a seed, a secp256k1 private key, a session key). Public hashes are kept only under
  // hash-named keys (txHash, keyHash, blockHash…), see redact().
  if (!opts.keepHash32) out = out.replace(/(?<![0-9a-fA-Fx])(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g, '[REDACTED hex 32B]');
  if (opts.maskAddresses !== false) out = out.replace(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g, (m) => maskAddress(m));
  return out;
}

export function redact(value: unknown, opts: RedactOptions = {}, depth = 0, seen = new WeakSet<object>()): unknown {
  const maxDepth = opts.maxDepth ?? 8;
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string') return redactString(value, opts);
  if (typeof value !== 'object') return value;
  if (value instanceof Uint8Array) return `[bytes ${value.length}]`;
  if (value instanceof Error) return { name: value.name, message: redactString(value.message, opts) };
  if (seen.has(value)) return '[circular]';
  if (depth >= maxDepth) return '[depth]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((v) => redact(v, opts, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY.test(k)) out[k] = '[REDACTED]';
    else if (typeof v === 'string' && ADDRESS_KEY.test(k) && opts.maskAddresses !== false) out[k] = maskAddress(v);
    else if (typeof v === 'string' && PUBLIC_HASH_KEY.test(k)) out[k] = redactString(v, { ...opts, keepHash32: true });
    else out[k] = redact(v, opts, depth + 1, seen);
  }
  return out;
}

/** Wrap a logger so every argument is redacted first. */
export function redactingLogger<T extends (...args: unknown[]) => void>(log: T, opts: RedactOptions = {}): T {
  return ((...args: unknown[]) => log(...args.map((a) => redact(a, opts)))) as T;
}
