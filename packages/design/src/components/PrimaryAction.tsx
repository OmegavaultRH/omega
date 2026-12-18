import { cx } from './util.ts';

export type PrimaryKind = 'create-vault' | 'protect' | 'review-approval' | 'manage-vault';

const DEFAULTS: Record<PrimaryKind, { title: string; detail: string }> = {
  'create-vault': { title: 'Create vault', detail: 'Its own step. Nothing is signed yet.' },
  protect: { title: 'Protect assets', detail: 'Move assets from your wallet into the vault.' },
  'review-approval': { title: 'Check this permission', detail: 'Taking it back needs one approval in your wallet.' },
  'manage-vault': { title: 'Manage vault', detail: 'Devices, recovery and limits.' },
};

export interface PrimaryActionProps {
  /** Chosen by the caller from the real selected context. */
  kind: PrimaryKind;
  onClick: () => void;
  title?: string;
  detail?: string;
  /** An operation is in flight: dashed + hatched edge, never looks done. */
  pending?: boolean;
  /** For review-approval: the finding number it addresses. Turns the action amber (risk only). */
  finding?: number;
  disabled?: boolean;
  className?: string;
}

/** One adaptive primary action. Amber only when it addresses a finding. */
export function PrimaryAction({ kind, onClick, title, detail, pending, finding, disabled, className }: PrimaryActionProps) {
  const d = DEFAULTS[kind];
  const risk = kind === 'review-approval' && finding !== undefined;
  return (
    <button
      type="button"
      className={cx('om-primary', risk && 'is-risk', pending && 'is-pending', className)}
      onClick={onClick}
      disabled={disabled}
      aria-busy={pending || undefined}
    >
      {risk ? (
        <span className="om-marker" aria-label={`Warning ${finding}`}>
          {finding}
        </span>
      ) : null}
      <span className="om-primary__text">
        <b className="om-primary__title">{title ?? d.title}</b>
        <small className="om-primary__detail">{detail ?? d.detail}</small>
      </span>
      <span className="om-primary__arrow" aria-hidden="true">
        →
      </span>
    </button>
  );
}
