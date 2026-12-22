/**
 * Shown instead of a screen whose operation the chosen network does not offer in the extension (today: Base, for
 * bridge, vaults, privacy, HoodLock, WalletConnect and permission checks). The reason is the capability cell's own text
 * (@omega/domain networks.ts); nothing on Base is moved or converted. One tap switches back to Robinhood Chain.
 */
import { getReadableChain } from '@omega/chain';
import { Button } from '@omega/design';
import { remoteReason } from '../shared/baseNetwork.ts';
import { send } from './lib/client.ts';
import { blockedOnChain } from './lib/networks.ts';
import { Note, ScreenHeader } from './parts.tsx';

const TITLE: Record<string, string> = { bridge: 'Bridge', privacy: 'Privacy', protect: 'Vault', vaults: 'Vault', vault: 'Device key', recovery: 'Backup', proof: 'HoodLock', walletconnect: 'WalletConnect', security: 'Security', pair: 'Link a device' };

export function NotOnNetwork({ route, chainId }: { route: string; chainId: number }) {
  const op = blockedOnChain(route, chainId);
  const name = getReadableChain(chainId)?.name ?? `Chain ${chainId}`;
  return (
    <div className="x-screen" data-testid="not-on-network">
      <ScreenHeader title={TITLE[route] ?? 'Not on this network'} kicker={`${name} · ${chainId}`} />
      <Note tone="dotted">
        <b>Not on {name} in the extension.</b> {op ? remoteReason(chainId, op) : null}
      </Note>
      <p className="x-fine">You are on {name}. Switch to Robinhood Chain to use this. Your money on {name} stays where it is.</p>
      <div className="x-actions">
        <Button variant="ink" onClick={() => void send('chain.select', { chainId: 4663 })} data-testid="switch-robinhood">
          Switch to Robinhood Chain
        </Button>
      </div>
    </div>
  );
}
