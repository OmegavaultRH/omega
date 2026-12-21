/**
 * Single policy for "may this screen submit a transaction?". Every submit button calls evaluateWrite().
 *
 *  - Vault create / deposit / vault actions: on the local devnet (31337) when the user deliberately chose the Local
 *    devnet environment; on Robinhood Chain (4663) once the vault factory is in the deployments file (Mainnet
 *    environment, live acknowledgement). Otherwise: "Launching soon".
 *  - Swap / approve / revoke on Robinhood Chain 4663: the user's OWN wallet signs a live transaction with their
 *    own funds. Allowed only in the Mainnet environment, after the explicit live-transaction acknowledgement and
 *    a full review. Omega contracts are not involved and Omega sends nothing itself.
 *  - Revoke on the local devnet: allowed (no value).
 *  - Canonical bridge (deposit, approve for deposit, withdrawal, claim, retryable redeem): the user's OWN wallet signs
 *    on Robinhood Chain or on its parent chain (Ethereum for mainnet, Sepolia for testnet), only when the bridge
 *    contracts for that environment are verified (canonicalBridgeDeployment), after review and the live acknowledgement.
 *  - HoodLock lock / extend / withdraw on 4663: the user's OWN wallet calls HoodLock's own locker (not an Omega
 *    contract), Mainnet environment only, after review and the live acknowledgement. The approval for a lock is 'approve'.
 *  - Privacy pool deposit / exit ragequit / quantum-pool withdrawal (wallet-signed): on the local devnet in the Local
 *    devnet environment; on Robinhood Chain (4663) once the privacy add-on (registry + pools) is in the deployments file,
 *    in the Mainnet environment after the live acknowledgement. Before that: "Coming soon".
 *  - Stealth registry registration (ERC-6538 singleton, not an Omega contract): the user's own wallet, on chains where
 *    the singleton is verified, after review and the live acknowledgement.
 *  - Switch on a swap route (/admin/activate): enableVenue / enableRouter on Omega's deployed swap adapters, which ANY
 *    account may call once the public waiting period is over (no role, no value). Your own wallet, on Robinhood Chain
 *    in the Mainnet environment, after review and the live acknowledgement; or on the local devnet.
 *  - Liquidity: design only.
 */
import { canonicalBridgeDeployment, omegaDeployment, stealthDeployment } from '@omega/chain';
import type { Environment } from '../state/settings.ts';
import { BASE, capabilityCell, cellUsable } from '@omega/domain';
import { BUILD } from './multichain.ts';

export type WriteKind = 'swap' | 'approve' | 'transfer' | 'revoke' | 'vault_create' | 'vault_deposit' | 'vault_action' | 'bridge' | 'liquidity' | 'privacy' | 'stealth' | 'handoff' | 'hoodlock' | 'activate';

export interface WriteContext {
  kind: WriteKind;
  environment: Environment;
  /** Chain the transaction is built for. */
  txChainId: number;
  wallet: { connected: boolean; chainId: number | null };
  /** "I understand this is a live transaction on Robinhood Chain" was ticked. */
  liveAck?: boolean;
}

export type WriteBlock =
  | 'not_deployed'
  | 'design_only'
  | 'review_only'
  | 'wrong_environment'
  | 'disconnected'
  | 'wrong_network'
  | 'live_ack_required';

export type WriteDecision =
  | { allowed: true; mode: 'live_user_signed' | 'local_devnet'; label: string }
  | { allowed: false; block: WriteBlock; label: string; reason: string };

const LOCAL = 31337;
const MAINNET = 4663;

export function evaluateWrite(c: WriteContext): WriteDecision {
  const policy = basePolicy(c);
  if (!policy.allowed) return policy;
  if (!c.wallet.connected) return { allowed: false, block: 'disconnected', label: 'Wallet not connected', reason: 'Connect your wallet to approve. Nothing has been sent.' };
  if (c.wallet.chainId !== c.txChainId) {
    return { allowed: false, block: 'wrong_network', label: 'Wrong network', reason: `Your wallet is on chain ${c.wallet.chainId ?? 'unknown'}; this transaction is for chain ${c.txChainId}. Switch networks in your wallet.` };
  }
  if (policy.mode === 'live_user_signed' && !c.liveAck) {
    return { allowed: false, block: 'live_ack_required', label: 'Confirmation needed', reason: 'Read the review, then tick “I understand this is a live transaction”.' };
  }
  return policy;
}

function basePolicy(c: WriteContext): WriteDecision {
  switch (c.kind) {
    case 'vault_create':
    case 'vault_deposit':
    case 'vault_action':
      if (c.txChainId === LOCAL && c.environment === 'local') return { allowed: true, mode: 'local_devnet', label: 'Local devnet' };
      if (c.txChainId === LOCAL) return { allowed: false, block: 'wrong_environment', label: 'Select Local devnet', reason: 'Choose the Local devnet environment in Settings to submit to your local chain.' };
      // Robinhood Chain once the vault factory is in the deployments file: your own wallet sends, after the live ack.
      if (c.txChainId === MAINNET && omegaDeployment(MAINNET, 'vaultFactory')) {
        if (c.environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
        return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Omega vaults are live on Robinhood Chain mainnet. Switch the environment to Mainnet in Settings to send with your own wallet.' };
      }
      return { allowed: false, block: 'not_deployed', label: 'Launching soon', reason: 'Omega vaults launch on Robinhood Chain when the vault contracts are deployed. You can look at the transaction, but it can’t be sent yet.' };
    case 'hoodlock':
      if (c.txChainId === MAINNET && c.environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
      if (c.txChainId === MAINNET) return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'HoodLock is deployed on Robinhood Chain mainnet. Switch the environment to Mainnet in Settings to sign with your own wallet.' };
      return { allowed: false, block: 'not_deployed', label: 'HoodLock is not deployed on this chain', reason: 'The HoodLock locker is verified only on Robinhood Chain mainnet (4663).' };
    case 'swap':
    case 'approve':
      if (c.txChainId === MAINNET && c.environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
      if (c.txChainId === MAINNET) return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Swaps use Uniswap v3 on Robinhood Chain mainnet. Switch the environment to Mainnet in Settings to sign with your own wallet.' };
      return { allowed: false, block: 'not_deployed', label: 'No verified swap route on this chain', reason: 'Uniswap v3 is verified only on Robinhood Chain mainnet (4663).' };
    case 'transfer':
      // Plain sends: ETH or a token, from your own wallet, on Robinhood Chain (or the local test network).
      if (c.txChainId === MAINNET && c.environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
      if (c.txChainId === LOCAL && c.environment === 'local') return { allowed: true, mode: 'local_devnet', label: 'Local devnet' };
      // Base: a mainnet network, offered only where its capability cell is usable in this build (docs/multichain).
      if (c.txChainId === BASE.chainId) {
        if (!cellUsable(capabilityCell('web', BASE, 'send'), BUILD)) return { allowed: false, block: 'not_deployed', label: 'Not on Base yet', reason: capabilityCell('web', BASE, 'send').reason };
        if (c.environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
        return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Base is a real network. Switch to Mainnet in Settings to send on Base.' };
      }
      return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Switch to Mainnet in Settings to send on Robinhood Chain.' };
    case 'revoke':
      if (c.txChainId === MAINNET && c.environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
      if (c.txChainId === LOCAL && c.environment === 'local') return { allowed: true, mode: 'local_devnet', label: 'Local devnet' };
      return { allowed: false, block: 'wrong_environment', label: 'Not available in this environment', reason: 'Revocations are signed on Robinhood Chain mainnet (Mainnet environment) or on the local devnet.' };
    case 'bridge': {
      // Canonical bridge only: the deployment for the environment's Robinhood Chain must be verified.
      const l2 = c.environment === 'mainnet' ? MAINNET : c.environment === 'testnet' ? 46630 : null;
      const d = l2 === null ? undefined : canonicalBridgeDeployment(l2);
      if (!d) return { allowed: false, block: 'not_deployed', label: 'Not available in this environment', reason: c.environment === 'local' ? 'The official bridge only connects Robinhood Chain and Ethereum (or the testnet and Sepolia), not the local test network.' : 'We haven’t verified the official bridge for this network, so Omega won’t build bridge transactions for it.' };
      if (c.txChainId !== d.l2ChainId && c.txChainId !== d.l1ChainId) return { allowed: false, block: 'wrong_environment', label: 'Other environment', reason: `This bridge transaction is for chain ${c.txChainId}. Choose the environment whose Robinhood Chain or parent chain it belongs to.` };
      return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
    }
    case 'handoff': {
      // Extension handoff: the user's own wallet signs exactly the payload reviewed in the extension and again here.
      // Canonical-bridge steps on the parent chain (deposit, claim) belong to the same environment; validateHandoff
      // accepts a parent-chain payload only when it targets a verified bridge entry point.
      const envChain = c.environment === 'local' ? LOCAL : c.environment === 'testnet' ? 46630 : MAINNET;
      const parent = canonicalBridgeDeployment(envChain)?.l1ChainId;
      if (c.txChainId !== envChain && c.txChainId !== parent) return { allowed: false, block: 'wrong_environment', label: `Select the environment for chain ${c.txChainId}`, reason: `This transaction is for chain ${c.txChainId}. Choose the matching environment in Settings (a deliberate, typed confirmation), then return to this page.` };
      if (c.txChainId === LOCAL) return { allowed: true, mode: 'local_devnet', label: 'Local devnet' };
      return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
    }
    case 'privacy':
      return privacyPolicy(c.environment, c.txChainId);
    case 'stealth': {
      const d = stealthDeployment(c.txChainId);
      if (!d) return { allowed: false, block: 'not_deployed', label: 'No stealth registry on this chain', reason: 'The ERC-5564 announcer and ERC-6538 registry singletons are verified only on Robinhood Chain mainnet and testnet, not on the local devnet.' };
      const envChain = c.environment === 'mainnet' ? MAINNET : c.environment === 'testnet' ? 46630 : LOCAL;
      if (envChain !== c.txChainId) return { allowed: false, block: 'wrong_environment', label: 'Other environment', reason: `This transaction is for chain ${c.txChainId}. Choose the matching environment in Settings.` };
      return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
    }
    case 'activate':
      if (c.txChainId === MAINNET && c.environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
      if (c.txChainId === LOCAL && c.environment === 'local') return { allowed: true, mode: 'local_devnet', label: 'Local devnet' };
      return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Omega’s swap contracts are on Robinhood Chain mainnet. Switch the environment to Mainnet in Settings to send with your own wallet.' };
    case 'liquidity':
      return { allowed: false, block: 'design_only', label: 'Coming soon', reason: 'This is planned but not built yet, so it can’t be sent.' };
  }
}

/**
 * Privacy pools and shielded-action adapters: the local devnet, and Robinhood Chain once the privacy add-on is in the
 * deployments file (registry and at least one pool; packages/chain/scripts/gen-deployments.mjs merges
 * contracts/deployments/4663/privacy.json). Used for wallet-signed pool calls (deposit, exit ragequit, quantum-pool
 * withdrawal) through evaluateWrite.
 */
const PRIVACY_POOL_KEYS = ['privacyPoolEth', 'privacyPoolUsdg', 'quantumPoolEth', 'quantumPoolUsdg'] as const;
export function privacyAddonDeployed(chainId: number): boolean {
  return !!omegaDeployment(chainId, 'privacyPoolRegistry') && PRIVACY_POOL_KEYS.some((k) => !!omegaDeployment(chainId, k));
}

export function privacyPolicy(environment: Environment, txChainId: number): WriteDecision {
  if (txChainId === LOCAL && environment === 'local') return { allowed: true, mode: 'local_devnet', label: 'Local devnet' };
  if (txChainId === LOCAL) return { allowed: false, block: 'wrong_environment', label: 'Select Local devnet', reason: 'Choose the Local devnet environment in Settings to use the local privacy pools.' };
  if (txChainId === MAINNET && privacyAddonDeployed(MAINNET)) {
    if (environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
    return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Omega privacy pools are live on Robinhood Chain mainnet. Switch the environment to Mainnet in Settings to send with your own wallet.' };
  }
  return { allowed: false, block: 'not_deployed', label: 'Coming soon', reason: 'OMEGA privacy pools open on Robinhood Chain after deployment. You can look at the action, but nothing is proved or sent.' };
}
