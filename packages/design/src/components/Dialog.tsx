import { useEffect, useRef, type ReactNode } from 'react';
import { cx, useStableId } from './util.ts';

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  /** Micro line above the title. */
  kicker?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** Close on backdrop click. Default true (false for anything that collects a decision). */
  dismissOnBackdrop?: boolean;
  /** Render in place (non-modal, always open) for documentation and galleries. */
  inline?: boolean;
  className?: string;
  variant?: 'dialog' | 'sheet';
  /**
   * Render the contents only while open. The empty <dialog> element stays mounted (focus return still works),
   * so closed pickers leave no hidden `role=option` lists in the DOM. Default false (contents stay mounted and
   * keep their state across open/close).
   */
  lazy?: boolean;
}

/**
 * Native <dialog> + showModal(): the rest of the page is inert (focus is contained), Esc closes, focus returns to
 * the element that opened it. No portal and no injected <style>, so it is safe under a strict extension CSP.
 */
export function Dialog({ open, onClose, title, kicker, children, footer, dismissOnBackdrop = true, inline, className, variant = 'dialog', lazy }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  const titleId = useStableId('om-dlg');
  useEffect(() => {
    const d = ref.current;
    if (!d || inline) return;
    if (open && !d.open) {
      opener.current = document.activeElement;
      d.showModal();
    } else if (!open && d.open) {
      d.close();
      if (opener.current instanceof HTMLElement) opener.current.focus();
    }
  }, [open, inline]);
  useEffect(() => {
    const d = ref.current;
    if (!d || inline) return;
    const onCancel = (e: Event) => {
      e.preventDefault();
      onClose();
    };
    d.addEventListener('cancel', onCancel);
    return () => d.removeEventListener('cancel', onCancel);
  }, [onClose, inline]);
  return (
    <dialog
      ref={ref}
      className={cx('om-dialog', `om-dialog--${variant}`, inline && 'is-inline', className)}
      aria-labelledby={titleId}
      open={inline ? true : undefined}
      onClick={(e) => {
        if (!inline && dismissOnBackdrop && e.target === ref.current) onClose();
      }}
    >
      {lazy && !open && !inline ? null : (
      <div className="om-dialog__inner">
        <header className="om-dialog__h">
          <div>
            {kicker ? <p className="om-micro">{kicker}</p> : null}
            <h2 className="om-dialog__title" id={titleId}>
              {title}
            </h2>
          </div>
          <button type="button" className="om-dialog__x" onClick={onClose} aria-label="Close">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </header>
        <div className="om-dialog__body">{children}</div>
        {footer ? <footer className="om-dialog__f">{footer}</footer> : null}
      </div>
      )}
    </dialog>
  );
}

export type SheetProps = Omit<DialogProps, 'variant'>;

/** Bottom sheet (extension, mobile web). Same semantics as Dialog; slides up unless reduced motion. */
export function Sheet(props: SheetProps) {
  return <Dialog {...props} variant="sheet" />;
}
