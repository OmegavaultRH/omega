/**
 * Redaction for logs and stored error text. Masks addresses, long hex, credentials in URLs and bearer tokens
 * (via @omega/crypto redactString) and strips RPC URLs down to their host.
 */
import { redactString } from '@omega/crypto';

export function redactText(s: string): string {
  const noUrls = s.replace(/(?:https?|wss?):\/\/[^\s"'<>]+/gi, (u) => {
    try {
      return `<rpc:${new URL(u).host}>`;
    } catch {
      return '<url>';
    }
  });
  // Mask 32-byte hashes too (tx hashes are public, but error text has no need for them).
  // Bare credentials outside URLs (e.g. "apikey=…" echoed by a provider).
  const noKeys = noUrls.replace(/\b(api[-_]?key|access[-_]?token|auth[-_]?token|token|secret|key)=([^&\s"'<>]+)/gi, '$1=[REDACTED]');
  return redactString(noKeys, { maskAddresses: true }).replace(/0x[0-9a-fA-F]{64}\b/g, (m) => `${m.slice(0, 10)}…`);
}

export function redactError(e: unknown): string {
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return redactText(msg).slice(0, 500);
}

/** Structured logger that redacts every string field. Never pass request query addresses to it. */
export function createLogger(service: string, sink: (line: string) => void = (l) => process.stderr.write(l + '\n')) {
  return (msg: string, fields: Record<string, unknown> = {}) => {
    const safe: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) safe[k] = typeof v === 'string' ? redactText(v) : typeof v === 'bigint' ? v.toString() : v;
    sink(JSON.stringify({ t: new Date().toISOString(), service, msg: redactText(msg), ...safe }));
  };
}
