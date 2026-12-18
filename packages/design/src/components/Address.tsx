import { useState } from 'react';
import { addressParts, checksumStatus, groupHex } from '../core/address.ts';
import { useAnnounce } from './Feedback.tsx';
import { cx } from './util.ts';

export interface AddressProps {
  address: string;
  /** Label read before the address, e.g. "Recipient". */
  label?: string;
  /** Show the full grouped address permanently (e.g. on a review screen). */
  full?: boolean;
  copy?: boolean;
  explorerHref?: string;
  className?: string;
}

/**
 * Address with poisoning-safe display: the first and last 4 characters (after 0x) are boxed so a look-alike
 * address with the same ends is the thing users compare. Middle-truncated by default; the full, grouped address
 * appears on focus/hover. Checksum is verified and a mixed-case mismatch is printed as a warning.
 */
export function Address({ address, label, full, copy = true, explorerHref, className }: AddressProps) {
  const announce = useAnnounce();
  const [copied, setCopied] = useState(false);
  const status = checksumStatus(address);
  if (status === 'invalid') {
    return (
      <span className={cx('om-addr', 'is-invalid', className)}>
        <span className="om-data">{address}</span> <span className="om-addr__warn">Not a valid address</span>
      </span>
    );
  }
  const p = addressParts(address);
  const doCopy = async () => {
    try {
      await navigator.clipboard.writeText(`0x${p.head}${p.middle}${p.tail}`);
      setCopied(true);
      announce('Address copied. Compare the first and last four characters after pasting.');
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      announce('Copy failed. Select the address to copy it manually.', 'assertive');
    }
  };
  const spoken = `${label ? label + ': ' : ''}0x ${p.head.split('').join(' ')} … ${p.tail.split('').join(' ')}`;
  return (
    <span className={cx('om-addr', full && 'is-full', className)}>
      <span className="om-addr__short om-data" tabIndex={full ? undefined : 0} aria-label={full ? undefined : `${spoken}. Focus shows the full address.`}>
        <span className="om-addr__pre">0x</span>
        <b className="om-addr__hl">{p.head}</b>
        <span className="om-addr__mid" aria-hidden={!full}>
          {full ? (
            <span className="om-addr__groups">{groupHex(p.middle).map((g, i) => <span key={i}>{g}</span>)}</span>
          ) : (
            <span className="om-addr__ell">…</span>
          )}
        </span>
        <b className="om-addr__hl">{p.tail}</b>
        {!full ? (
          <span className="om-addr__pop" role="tooltip">
            0x<b>{p.head}</b> {groupHex(p.middle).join(' ')} <b>{p.tail}</b>
          </span>
        ) : null}
      </span>
      {status === 'mismatch' ? <span className="om-addr__warn">Checksum mismatch, do not use</span> : null}
      {copy ? (
        <button type="button" className="om-addr__btn" onClick={doCopy} aria-label="Copy full address">
          {copied ? 'Copied' : 'Copy'}
        </button>
      ) : null}
      {explorerHref ? (
        <a className="om-addr__btn om-link" href={explorerHref} target="_blank" rel="noreferrer noopener">
          Explorer
        </a>
      ) : null}
    </span>
  );
}
