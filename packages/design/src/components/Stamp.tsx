import { cx } from './util.ts';

export const STAMP_KINDS = ['demo', 'pending', 'final', 'unknown', 'stale', 'launching-soon', 'coming-soon', 'blocked'] as const;
/** Older kind name still accepted from callers; it prints the same word as 'launching-soon'. */
export type LegacyStampKind = 'local-prototype';
export type StampKind = (typeof STAMP_KINDS)[number] | LegacyStampKind;

const WORD: Record<StampKind, string> = {
  demo: 'DEMO',
  pending: 'WAITING',
  final: 'CONFIRMED',
  unknown: 'UNKNOWN',
  stale: 'OUT OF DATE',
  'launching-soon': 'LAUNCHING SOON',
  'coming-soon': 'COMING SOON',
  'local-prototype': 'LAUNCHING SOON',
  blocked: 'BLOCKED',
};

export interface StampProps {
  kind: StampKind;
  /** Extra printed detail, e.g. "4 min" for stale or "BLOCK 1,284,331" for final. */
  detail?: string;
  size?: 'sm' | 'md';
  className?: string;
}

/**
 * Printed state words. Shape carries the meaning as much as the word:
 * DEMO inverted block · FINAL solid ink rule · PENDING hatched + dashed · UNKNOWN/STALE dotted ·
 * LAUNCHING SOON dashed · COMING SOON dashed · BLOCKED double rule.
 */
export function Stamp({ kind, detail, size = 'md', className }: StampProps) {
  return (
    <span className={cx('om-stamp', `om-stamp--${kind === 'local-prototype' ? 'launching-soon' : kind}`, `om-stamp--${size}`, className)}>
      {WORD[kind]}
      {detail ? <span className="om-stamp__detail"> · {detail}</span> : null}
    </span>
  );
}
