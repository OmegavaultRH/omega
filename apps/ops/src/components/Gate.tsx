import { useState, type FormEvent } from 'react';

/**
 * LOCAL DEV GATE — not security. The passphrase is held in memory only (never localStorage) and is
 * sent only as `x-ops-passphrase` on incident edits, which the local monitoring service checks.
 * Production requires SSO/WebAuthn + least privilege: docs/runbooks/ops-access.md.
 */
export function Gate({ onUnlock }: { onUnlock: (passphrase: string) => void }) {
  const [value, setValue] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (value.length > 0) onUnlock(value);
  };
  return (
    <main className="gate">
      <h1>OMEGA Ops</h1>
      <p className="gate-warning" role="note">
        <strong>LOCAL DEV GATE — not security.</strong> Production requires SSO/WebAuthn + least privilege, see{' '}
        <code>docs/runbooks/ops-access.md</code>.
      </p>
      <form onSubmit={submit}>
        <label htmlFor="pp">Dev passphrase</label>
        <input id="pp" type="password" autoComplete="off" autoFocus value={value} onChange={(e) => setValue(e.target.value)} />
        <button type="submit" disabled={value.length === 0}>
          Enter console
        </button>
      </form>
      <p className="muted">
        Viewing is gated client-side only. The passphrase is checked by the local monitoring service when you save incidents.
        It is kept in memory and cleared on reload.
      </p>
    </main>
  );
}
