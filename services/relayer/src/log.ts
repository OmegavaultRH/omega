/**
 * Redacting logger. The relay never logs proofs, recipients, nullifiers, tokens, keys or request bodies. Only event
 * names, request ids, status codes and error codes are written; any string value is passed through `redact` as a
 * second line of defence. Secrets registered with `registerSecret` (the signer / postman keys, the alert webhook URL)
 * are replaced before anything else, in every logger.
 */
export type LogFields = Record<string, string | number | boolean | null | undefined>;
export type LogSink = (line: string) => void;

const HEX = /0x[0-9a-fA-F]{6,}/g;
/** A bare 32-byte hex string (a private key without 0x) is masked too. */
const BARE_KEY = /\b[0-9a-fA-F]{64}\b/g;
const LONG_DIGITS = /\b\d{12,}\b/g;
const BEARER = /bearer\s+\S+/gi;
const secrets = new Set<string>();

/** Register a secret value (min. 8 chars) so no logger ever prints it, in any case or with or without 0x. */
export function registerSecret(value: string | undefined): void {
  if (!value || value.length < 8) return;
  secrets.add(value);
  secrets.add(value.toLowerCase());
  if (/^0x/i.test(value)) secrets.add(value.slice(2).toLowerCase());
}

/** Replaces registered secrets only (case-insensitive match drops the whole value). */
export function redactSecrets(s: string): string {
  let out = s;
  for (const v of secrets) if (out.includes(v)) out = out.split(v).join('[secret]');
  if (secrets.size) {
    const lc = out.toLowerCase();
    for (const v of secrets) if (lc.includes(v)) return '[secret-redacted]';
  }
  return out;
}

export function redact(s: string): string {
  return redactSecrets(s).replace(BEARER, 'bearer [redacted]').replace(HEX, '0x[redacted]').replace(BARE_KEY, '[redacted]').replace(LONG_DIGITS, '[redacted-number]');
}

/** Values that are public by design (an alert line must show WHICH address to top up) can bypass the hex mask. */
export interface PublicValue {
  readonly public: string;
}
export const publicValue = (s: string): PublicValue => ({ public: s });

export function createLogger(sink: LogSink = (l) => process.stdout.write(l + '\n'), maturity = 'local-prototype') {
  return (event: string, fields: Record<string, LogFields[string] | PublicValue> = {}) => {
    const safe: LogFields = {};
    for (const [k, v] of Object.entries(fields)) {
      if (v !== null && typeof v === 'object') {
        // Public values are still checked against registered secrets.
        safe[k] = redactSecrets(v.public);
      } else safe[k] = typeof v === 'string' ? redact(v) : v;
    }
    sink(redactSecrets(JSON.stringify({ at: new Date().toISOString(), svc: 'relayer', maturity, event, ...safe })));
  };
}
export type Logger = ReturnType<typeof createLogger>;
