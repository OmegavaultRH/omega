/**
 * The one "not connected" box. Every page that needs a wallet shows exactly this: the same title and the same
 * Connect wallet button, which opens the wallet picker. Do not restyle or reword it per page.
 */
import { Button, EmptyState } from '@omega/design';
import { openConnectWallet } from '../state/walletPanel.ts';

export function ConnectWalletPrompt({ headingLevel = 2 }: { headingLevel?: 2 | 3 }) {
  return (
    <EmptyState
      headingLevel={headingLevel}
      title="Connect a wallet first"
      className="w-connect-prompt"
      action={
        <Button variant="ink" arrow onClick={openConnectWallet} data-testid="connect-wallet-prompt">
          Connect wallet
        </Button>
      }
    />
  );
}
