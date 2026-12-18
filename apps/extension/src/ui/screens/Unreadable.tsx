import { Button } from '@omega/design';
import { useNav } from '../parts.tsx';

export function snapUnreadable(snap: { unreadable?: ('vault' | 'wallet')[] } | null | undefined, what: 'vault' | 'wallet'): boolean {
  return !!snap?.unreadable?.includes(what);
}

/**
 * Stored key material exists but can't be read. Omega never replaces it (that could destroy the only copy), so we
 * explain what is safe and how to get back in, instead of offering "Create".
 */
export function Unreadable({ what }: { what: 'vault' | 'wallet' }) {
  const nav = useNav();
  const wallet = what === 'wallet';
  return (
    <div className="g-card g-card--warn" role="alert" data-testid={`unreadable-${what}`}>
      <b className="g-h2">{wallet ? 'Your saved wallet could not be read' : 'Your device key could not be read'}</b>
      <p className="g-sub" style={{ margin: '8px 0' }}>
        {wallet
          ? 'The encrypted wallet on this computer is still here, but Omega could not read it. Omega will not replace or delete it. Your money is on the blockchain, not in this file, so it is safe.'
          : 'The encrypted device key on this computer is still here, but Omega could not read it. Omega will not replace or delete it.'}
      </p>
      <ol className="x-steps">
        <li>Update Omega to the newest version, then close and reopen the browser.</li>
        {wallet ? <li>Still not working? Your 24 recovery words bring the wallet back: install Omega on another browser profile and choose "I already have a wallet".</li> : <li>Still not working? Restore the key from your recovery kit file and its passphrase.</li>}
        <li>Need help? Save a diagnostics file (it never contains keys or words) and send it to support.</li>
      </ol>
      <div className="x-actions x-actions--row">
        {!wallet ? <Button variant="outline" size="sm" onClick={() => nav.go('recovery')}>Recovery kit</Button> : null}
        <Button variant="quiet" size="sm" onClick={() => nav.go('diagnostics')}>Diagnostics file</Button>
      </div>
    </div>
  );
}
