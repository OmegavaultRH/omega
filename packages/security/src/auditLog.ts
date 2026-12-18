/**
 * Local security audit log with redaction and a hash chain (tamper-evident, not tamper-proof).
 * Records what the user inspected and decided; never secrets, never full calldata blobs, addresses masked by
 * default. Stored locally; exported only by explicit user action (with preview).
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { redact, type RedactOptions } from '@omega/crypto';

export type AuditKind = 'analysis' | 'user_decision' | 'allowance_scan' | 'revoke_built' | 'pairing' | 'error';

export interface AuditEntry {
  seq: number;
  at: number;
  kind: AuditKind;
  summary: string;
  details: unknown;
  prevHash: string;
  hash: string;
}

const te = new TextEncoder();
const GENESIS = '0'.repeat(64);

function entryHash(e: Omit<AuditEntry, 'hash'>): string {
  return bytesToHex(sha256(te.encode(JSON.stringify([e.seq, e.at, e.kind, e.summary, e.details, e.prevHash]))));
}

export class AuditLog {
  private entries: AuditEntry[] = [];
  private readonly opts: RedactOptions & { maxEntries?: number };
  constructor(opts: RedactOptions & { maxEntries?: number } = {}) {
    this.opts = opts;
  }

  append(kind: AuditKind, summary: string, details: unknown, at: number): AuditEntry {
    const prevHash = this.entries[this.entries.length - 1]?.hash ?? GENESIS;
    const base = {
      seq: (this.entries[this.entries.length - 1]?.seq ?? -1) + 1,
      at,
      kind,
      summary: String(redact(summary, this.opts)),
      details: redact(details, this.opts),
      prevHash,
    };
    const e = { ...base, hash: entryHash(base) };
    this.entries.push(e);
    const max = this.opts.maxEntries ?? 1_000;
    if (this.entries.length > max) this.entries = this.entries.slice(-max);
    return e;
  }

  list(): readonly AuditEntry[] {
    return this.entries;
  }

  /** Verifies the chain of stored entries (after truncation, starting at the first kept entry). */
  verify(): boolean {
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i]!;
      if (i > 0 && e.prevHash !== this.entries[i - 1]!.hash) return false;
      const { hash, ...rest } = e;
      if (entryHash(rest) !== hash) return false;
    }
    return true;
  }

  export(): string {
    return JSON.stringify({ format: 'omega-audit-log/1', entries: this.entries });
  }
}
