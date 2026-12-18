import { useEffect, useState, type ReactNode } from 'react';
import { Button } from './Button.tsx';
import { Receipt } from './Receipt.tsx';
import { Row, RuledList } from './RuledList.tsx';
import { Stamp } from './Stamp.tsx';
import { formatCountdown, reviewReadiness, REVIEW_FIELD_LABEL, type ReviewField, type ReviewValues } from './review.ts';
import { cx, useStableId } from './util.ts';

export interface MaterialChange {
  field: string;
  from: string;
  to: string;
}

export interface TxReviewProps extends ReviewValues {
  /** Title of the action, e.g. "Protect 0.5000 ETH". */
  action: string;
  onReject: () => void;
  onAuthorize: () => void;
  /** Request a new quote (shown when expired). */
  onRequote?: () => void;
  /** Material change since the user last reviewed: lists changes and blocks Authorize until `onReviewed`. */
  materialChanges?: readonly MaterialChange[];
  onReviewed?: () => void;
  /** Wallet is waiting for the signature. Authorize shows "Waiting for wallet…" and is disabled. */
  signing?: boolean;
  /** Clock source for tests / stories (epoch ms). Default Date.now. */
  now?: () => number;
  /** Extra content under the rows (e.g. a FindingNote). */
  children?: ReactNode;
  demo?: boolean;
  /**
   * Compact layout for flows that must fit one screen (swap): the rows a person decides on stay visible (amount, what
   * you get at least, fees, recipient, permissions, how you approve); the others fold into "All details". Every field is
   * still required, a missing one opens the fold and blocks Authorize, exactly like the full layout.
   */
  compact?: boolean;
  /** A condition outside the fields (e.g. an unticked confirmation box) keeps Authorize off; this says why. */
  blockedReason?: string;
  className?: string;
}

function V({ v }: { v: string | undefined }) {
  return v === undefined || v.trim() === '' ? <span className="om-missing">Missing, can’t approve yet</span> : <>{v}</>;
}

/**
 * THE transaction review. Stable layout, no motion, no auto-confirm. Every field is always printed in the same
 * order; a missing field is printed as missing and blocks Authorize. The quote countdown is text only.
 */
export function TxReview(p: TxReviewProps) {
  const now = p.now ?? Date.now;
  const reasonId = useStableId('om-review-reason');
  const [t, setT] = useState(() => now());
  const material = (p.materialChanges?.length ?? 0) > 0;
  const r = reviewReadiness(p, t, material);
  useEffect(() => {
    if (p.expiresAt === undefined) return;
    if (now() >= p.expiresAt) return;
    const id = window.setInterval(() => setT(now()), 1000);
    return () => window.clearInterval(id);
  }, [p.expiresAt, now]);

  const missingLabel = (f: ReviewField) => REVIEW_FIELD_LABEL[f];
  const canAuthorize = r.ready && !p.signing && !p.blockedReason;
  const blockReason = p.signing
    ? 'Waiting for your wallet.'
    : p.blockedReason && r.ready && !material
      ? p.blockedReason
    : material
      ? 'Something changed. Check the changes first.'
      : r.expired
        ? 'This price expired. Get a new price.'
        : r.missing.length
          ? `Missing: ${r.missing.map(missingLabel).join(', ')}.`
          : '';

  const originRow = <Row key="origin" label="Requested by" value={<V v={p.origin} />} unknown={!p.origin} />;
  const accountRow = <Row key="account" label="Account" value={<V v={p.account} />} unknown={!p.account} />;
  const chainRow = <Row key="chain" label="Network" value={<V v={p.chain} />} unknown={!p.chain} />;
  const recipientRow = <Row key="recipient" label="Recipient" value={<V v={p.recipient} />} unknown={!p.recipient} />;
  const amountRow = <Row key="amount" label="Amount" value={<V v={p.amount} />} unknown={!p.amount} className="om-row--strong" />;
  const balanceRow = (
    <Row
      key="balance"
      label="Balance change"
      unknown={!p.balanceChange}
      value={
        p.balanceChange === undefined ? (
          <V v={undefined} />
        ) : p.balanceChange.length === 0 ? (
          'No change'
        ) : (
          <span className="om-review__list">
            {p.balanceChange.map((b) => (
              <span key={b.label}>
                <span className="om-review__sub">{b.label}</span> {b.value}
              </span>
            ))}
          </span>
        )
      }
    />
  );
  const permissionsRow = (
    <Row
      key="permissions"
      label="Permissions"
      unknown={!p.permissions}
      value={p.permissions === undefined ? <V v={undefined} /> : p.permissions.length === 0 ? 'None requested' : <span className="om-review__list">{p.permissions.map((x) => <span key={x}>{x}</span>)}</span>}
    />
  );
  const feesRow = (
    <Row
      key="fees"
      label="Fees"
      unknown={!p.feeProvider || !p.feeNetwork || !p.feeOmega}
      value={
        <span className="om-review__list">
          <span>
            <span className="om-review__sub">Provider</span> <V v={p.feeProvider} />
          </span>
          <span>
            <span className="om-review__sub">Network</span> <V v={p.feeNetwork} />
          </span>
          <span>
            <span className="om-review__sub">Omega</span> <V v={p.feeOmega} />
          </span>
        </span>
      }
    />
  );
  const slippageRow = <Row key="slippage" label="Price can move by" value={<V v={p.slippage} />} unknown={!p.slippage} />;
  const minRow = <Row key="min" label="You get at least" value={<V v={p.minReceived} />} unknown={!p.minReceived} className={p.compact ? 'om-row--strong' : undefined} />;
  const expiresRow = (
    <Row
      key="expires"
      label="Quote expires"
      unknown={p.expiresAt === undefined || r.expired}
      value={p.expiresAt === undefined ? <V v={undefined} /> : r.expired ? <b>Expired</b> : <span role="timer" aria-live="off">in {formatCountdown(r.secondsLeft ?? 0)}</span>}
    />
  );
  const signerRow = <Row key="signer" label="Approved with" value={<V v={p.signingMethod} />} unknown={!p.signingMethod} />;

  return (
    <Receipt
      as="article"
      aria-label={`Review: ${p.action}`}
      className={cx('om-review', p.compact && 'om-review--compact', material && 'is-changed', r.expired && 'is-expired', p.className)}
      title={<>Review · {p.action}</>}
      stamp={p.demo ? <Stamp kind="demo" size="sm" /> : r.expired ? <Stamp kind="stale" size="sm" detail="expired" /> : <Stamp kind="pending" size="sm" detail="not approved yet" />}
      footer={
        <div className="om-review__actions">
          <p className="om-review__reason" id={reasonId} aria-live="polite">
            {blockReason}
          </p>
          <div className="om-review__buttons">
            <Button variant="outline" onClick={p.onReject}>
              Reject
            </Button>
            {r.expired && p.onRequote ? (
              <Button variant="ink" onClick={p.onRequote} arrow>
                Get a new price
              </Button>
            ) : material && p.onReviewed ? (
              <Button variant="ink" onClick={p.onReviewed}>
                I reviewed the changes
              </Button>
            ) : (
              <Button variant="ink" onClick={p.onAuthorize} disabled={!canAuthorize} aria-describedby={blockReason ? reasonId : undefined} busy={p.signing}>
                {p.signing ? 'Waiting for wallet…' : 'Authorize'}
              </Button>
            )}
          </div>
        </div>
      }
    >
      {material ? (
        <div className="om-review__changed" role="alert">
          <b>Something important changed, please check again</b>
          <ul>
            {p.materialChanges!.map((c) => (
              <li key={c.field}>
                <span className="om-micro">{c.field}</span> <s className="om-data">{c.from}</s> → <span className="om-data">{c.to}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {p.compact ? (
        <>
          <RuledList aria-label="Transaction details" dense>
            {amountRow}
            {p.minReceived !== 'Not applicable' ? minRow : null}
            {feesRow}
            {recipientRow}
            {p.permissions?.length ? permissionsRow : null}
            {signerRow}
          </RuledList>
          <details className="om-review__more" open={r.missing.length > 0}>
            <summary>All details</summary>
            <RuledList aria-label="All transaction details" dense>
              {originRow}
              {accountRow}
              {chainRow}
              {balanceRow}
              {p.permissions?.length ? null : permissionsRow}
              {slippageRow}
              {p.minReceived !== 'Not applicable' ? null : minRow}
              {expiresRow}
            </RuledList>
          </details>
        </>
      ) : (
        <RuledList aria-label="Transaction details">
          {originRow}
          {accountRow}
          {chainRow}
          {recipientRow}
          {amountRow}
          {balanceRow}
          {permissionsRow}
          {feesRow}
          {slippageRow}
          {minRow}
          {expiresRow}
          {signerRow}
        </RuledList>
      )}
      {p.children}
    </Receipt>
  );
}
