import { useState } from 'react';
import { useAnnounce } from './Feedback.tsx';
import { cx } from './util.ts';

/**
 * Middle-ellipsis form of a long hex value: `0x` + first `head` + `…` + last `tail` characters.
 * Values that are not longer than the shortened form are returned unchanged. Case is never changed.
 */
export function shortHex(value: string, head = 6, tail = 4): string {
  const pre = value.startsWith('0x') || value.startsWith('0X') ? value.slice(0, 2) : '';
  const body = value.slice(pre.length);
  if (body.length <= head + tail + 1) return value;
  return `${pre}${body.slice(0, head)}…${body.slice(body.length - tail)}`;
}

export interface HexProps {
  /** The full value: a transaction hash, calldata, a key, a nullifier. For addresses prefer <Address>. */
  value: string;
  /** What it is, read before the value ("Transaction hash"). */
  label?: string;
  /** Characters kept after `0x` (default 6) and at the end (default 4). */
  head?: number;
  tail?: number;
  /**
   * Print the whole value. It wraps at any character and never overflows its container (review screens,
   * receipts that must show everything). Default: middle ellipsis with the full value in `title`.
   */
  full?: boolean;
  /** Copy button for the full value. Default true. */
  copy?: boolean;
  href?: string;
  /** Link text for `href`. Default "Explorer". */
  linkLabel?: string;
  className?: string;
}

/**
 * A long hex value that never overflows at 320 px. Short form: middle ellipsis, the full value in `title` and in
 * the accessible text, plus a Copy button. Full form: the whole value, wrapping at any character.
 */
export function Hex({ value, label, head = 6, tail = 4, full, copy = true, href, linkLabel = 'Explorer', className }: HexProps) {
  const announce = useAnnounce();
  const [copied, setCopied] = useState(false);
  const short = shortHex(value, head, tail);
  const shortened = !full && short !== value;
  const doCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      announce(`${label ?? 'Value'} copied.`);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      announce('Copy failed. Select the value to copy it manually.', 'assertive');
    }
  };
  return (
    <span className={cx('om-hex', full && 'is-full', className)}>
      {shortened ? (
        <span className="om-hex__v om-data" title={value}>
          <span aria-hidden="true">{short}</span>
          <span className="om-sr-only">{`${label ? `${label}: ` : ''}${value}`}</span>
        </span>
      ) : (
        <span className="om-hex__v om-data om-break" title={full ? undefined : value}>
          {label ? <span className="om-sr-only">{`${label}: `}</span> : null}
          {value}
        </span>
      )}
      {copy ? (
        <button type="button" className="om-addr__btn om-hex__btn" onClick={doCopy} aria-label={`Copy ${label ? label.toLowerCase() : 'full value'}`}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      ) : null}
      {href ? (
        <a className="om-addr__btn om-link om-hex__btn" href={href} target="_blank" rel="noreferrer noopener">
          {linkLabel}
        </a>
      ) : null}
    </span>
  );
}
