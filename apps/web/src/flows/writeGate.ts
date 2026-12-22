/**
 * Single policy for "may this screen submit a transaction?". Every submit button calls evaluateWrite().
 *
 *  - Vault create / deposit / vault actions: on the local devnet (31337) when the user deliberately chose the Local
 *    devnet environment; on Robinhood Chain (4663) once the vault factory is in the deployments file (Mainnet
 *    environment, live acknowledgement). Otherwise: "Launching soon".
 *  - Swap / approve / revoke on Robinhood Chain 4663: the user's OWN wallet signs a live transaction with their
 *    own funds. Allowed only in the Mainnet environment, after the explicit live-transaction acknowledgement and
 *    a full review. Omega contracts are not involved and Omega sends nothing itself.
 *  - Swap / approve on Base 8453: the same, through Omega's swap contract only, where the Base swap capability cell is
 *    usable in this build and the OmegaSwapRouter is in the Base deployments file.
 *  - Revoke on the local devnet: allowed (no value).
 *  - Canonical bridge (deposit, approve for deposit, withdrawal, claim, retryable redeem): the user's OWN wallet signs
 *    on Robinhood Chain or on its parent chain (Ethereum for mainnet, Sepolia for testnet), only when the bridge
 *    contracts for that environment are verified (canonicalBridgeDeployment), after review and the live acknowledgement.
 *  - HoodLock lock / extend / withdraw on 4663: the user's OWN wallet calls HoodLock's own locker (not an Omega
 *    contract), Mainnet environment only, after review and the live acknowledgement. The approval for a lock is 'approve'.
 *  - Privacy pool deposit / exit ragequit / quantum-pool withdrawal (wallet-signed): on the local devnet in the Local
 *    devnet environment; on Robinhood Chain (4663) once the privacy add-on (registry + pools) is in the deployments file,
 *    in the Mainnet environment after the live acknowledgement; on Base (8453) the same, where this build offers Base
 *    privacy (its capability cell, live once the Base relayer is configured). Before that: "Coming soon".
 *  - Stealth registry registration (ERC-6538 singleton, not an Omega contract): the user's own wallet, on chains where
 *    the singleton is verified, after review and the live acknowledgement.
 *  - Switch on a swap route (/admin/activate): enableVenue / enableRouter on Omega's deployed swap adapters, which ANY
 *    account may call once the public waiting period is over (no role, no value). Your own wallet, on Robinhood Chain
 *    in the Mainnet environment, after review and the live acknowledgement; or on the local devnet.
 *  - Vaults on Base (8453): through OmegaVaultFactoryStaged (two submitProof steps, cancelStage) and the vaults it
 *    made, only where the Base vault capability cell for the operation is usable in this build, the staged factory is
 *    in the Base deployments file, the Mainnet environment is chosen and the transaction passes baseVaultTxRule: the
 *    exact contract and function, no ETH, and an explicit gas limit below Base's 2^24 per-transaction cap.
 *  - Agent wallets (/agents) on Robinhood Chain (4663), Base (8453) and Arbitrum One (42161): the owner's own wallet, in the Mainnet environment,
 *    where OmegaAgentWalletFactory (v1) or OmegaAgentWalletFactoryV2 is in the deployments file of that chain, after
 *    review and the live acknowledgement. Every transaction must pass agentWalletTxRule: createWallet on a deployed
 *    factory (each factory only its own encoding); an owner function (setCap, removeCap, setAgent, revokeAgent, setPaused,
 *    setRecipient, withdraw; v2 also approveProposal, rejectProposal, setNotes) on the agent wallet the page checked; a deposit
 *    to that wallet (plain ETH, or transfer() of a verified token of the chain). On Base with an explicit gas limit below
 *    the 2^24 per-transaction cap.
 *  - Extension handoff (/handoff): the user's own wallet signs exactly the payload the extension reviewed, on the
 *    environment's Robinhood Chain or its parent chain; on Base (8453) where this build offers Base (baseHandoffOffered),
 *    in the Mainnet environment, with an explicit gas limit below the 2^24 per-transaction cap.
 *  - Liquidity: design only.
 */
import { AGENT_CREATE_WALLET_SELECTOR, AGENT_CREATE_WALLET_V2_SELECTOR, AGENT_OWNER_FUNCTIONS, AGENT_OWNER_FUNCTIONS_V2, ERC20_TRANSFER_SELECTOR, agentWalletFactory, agentWalletFactoryV2, canonicalBridgeDeployment, CANCEL_STAGE_SELECTOR, omegaDeployment, privacyPoolKeys, remoteChain, remoteFeatureDeployed, STAGED_GAS, stagedVaultFactoryFor, stealthDeployment, SUBMIT_PROOF_SELECTOR, TX_GAS_CAP } from '@omega/chain';
import type { Environment } from '../state/settings.ts';
import { BASE, NEXT_NETWORKS, capabilityCell, cellUsable, type Capability, type NetworkInfo } from '@omega/domain';
import { BUILD, baseHandoffOffered, basePrivacyOffered, remoteHandoffOffered, remotePrivacyOffered, webCell } from './multichain.ts';
import { decodeFunctionData, encodeFunctionData, erc20Abi, keccak256, parseAbi, toBytes, type Hex } from 'viem';
import { tokensFor } from './tokens.ts';

export type WriteKind = 'swap' | 'approve' | 'transfer' | 'revoke' | 'vault_create' | 'vault_deposit' | 'vault_action' | 'bridge' | 'liquidity' | 'privacy' | 'stealth' | 'handoff' | 'hoodlock' | 'activate' | 'agent_wallet';

export interface WriteContext {
  kind: WriteKind;
  environment: Environment;
  /** Chain the transaction is built for. */
  txChainId: number;
  wallet: { connected: boolean; chainId: number | null };
  /** "I understand this is a live transaction on Robinhood Chain" was ticked. */
  liveAck?: boolean;
  /** The transaction itself. Required for vault writes on Base (baseVaultTxRule) and agent wallet writes (agentWalletTxRule). */
  tx?: GateTx;
  /** Agent wallet writes: the agent wallet the page read and checked (factory-made, owned by the connected account). */
  agentWallet?: string;
}

export interface GateTx {
  to: string;
  data: Hex;
  value: bigint;
  gas?: bigint;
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

/**
 * The next networks (Arbitrum One, OP Mainnet, Ethereum): every rule below is Base's rule with the network's own name,
 * gas cap and deployments file (@omega/chain remoteChains.ts). Nothing is allowed there until the network's
 * deployments file holds the contracts the action needs.
 */
export function nextNetwork(chainId: number): NetworkInfo | undefined {
  return NEXT_NETWORKS.find((n) => n.chainId === chainId);
}
/** The per-transaction gas cap of a network other than Robinhood Chain (Base: 2^24). */
export function remoteGasCap(chainId: number): bigint {
  return remoteChain(chainId)?.txGasCap ?? TX_GAS_CAP;
}
const LIVE: WriteDecision = { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
const mainnetOnly = (n: NetworkInfo, what: string): WriteDecision => ({ allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: `${n.name} is a real network. Switch to Mainnet in Settings to ${what} on ${n.name}.` });
const notYet = (n: NetworkInfo, reason: string): WriteDecision => ({ allowed: false, block: 'not_deployed', label: `Not on ${n.name} yet`, reason });

/** Swaps, sends, handoffs and privacy on a next network: the cell must be usable in this build (it reads the deployments file). */
function nextNetworkPolicy(c: WriteContext, n: NetworkInfo): WriteDecision | null {
  switch (c.kind) {
    case 'swap':
    case 'approve': {
      const cell = webCell(n, 'swap');
      if (!cellUsable(cell, BUILD)) return notYet(n, cell.reason);
      if (!remoteFeatureDeployed(n.chainId, 'swap')) return notYet(n, `Swaps on ${n.name} open once Omega’s swap contract is deployed on ${n.name}.`);
      return c.environment === 'mainnet' ? LIVE : mainnetOnly(n, 'swap');
    }
    case 'transfer': {
      const cell = webCell(n, 'send');
      if (!cellUsable(cell, BUILD)) return notYet(n, cell.reason);
      return c.environment === 'mainnet' ? LIVE : mainnetOnly(n, 'send');
    }
    case 'handoff': {
      // Ethereum is also Robinhood Chain's parent chain: canonical-bridge handoffs there keep their own rule below.
      if (canonicalBridgeDeployment(MAINNET)?.l1ChainId === n.chainId) return null;
      // Before the network is offered for handoffs, the existing rule (Robinhood Chain or its parent chain) answers.
      if (!remoteHandoffOffered(n.chainId)) return null;
      const cap = remoteGasCap(n.chainId);
      if (!c.tx || c.tx.gas === undefined || c.tx.gas <= 0n) return { allowed: false, block: 'not_deployed', label: `Not allowed on ${n.name}`, reason: `No gas limit was set. On ${n.name} every transaction carries its own limit below the network cap.` };
      if (c.tx.gas >= cap) return { allowed: false, block: 'not_deployed', label: `Not allowed on ${n.name}`, reason: `Gas limit ${c.tx.gas} is not below ${n.name}’s cap of ${cap}.` };
      return c.environment === 'mainnet' ? LIVE : mainnetOnly(n, 'sign this');
    }
    case 'vault_create':
    case 'vault_deposit':
    case 'vault_action':
      return nextVaultPolicy(c, n);
    case 'privacy':
      return privacyPolicy(c.environment, c.txChainId);
    case 'agent_wallet':
      return agentWalletPolicy(c);
    default:
      // Bridge, stealth, HoodLock, activation, revocations: their own rules below (Ethereum as the parent chain).
      return null;
  }
}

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
  const next = nextNetwork(c.txChainId);
  const nextDecision = next ? nextNetworkPolicy(c, next) : null;
  if (nextDecision) return nextDecision;
  switch (c.kind) {
    case 'vault_create':
    case 'vault_deposit':
    case 'vault_action':
      if (c.txChainId === BASE.chainId) return baseVaultPolicy(c);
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
      // Base: through Omega's swap contract only, where the capability cell is usable in this build and the contract is
      // in the Base deployments file (the same rule as Base transfers, plus the deployment).
      if (c.txChainId === BASE.chainId) {
        const swapCell = capabilityCell('web', BASE, 'swap');
        if (!cellUsable(swapCell, BUILD)) return { allowed: false, block: 'not_deployed', label: 'Not on Base yet', reason: swapCell.reason };
        if (!omegaDeployment(BASE.chainId, 'swapRouter')) return { allowed: false, block: 'not_deployed', label: 'Not on Base yet', reason: 'Swaps on Base open once Omega’s swap contract is deployed on Base.' };
        if (c.environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
        return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Base is a real network. Switch to Mainnet in Settings to swap on Base.' };
      }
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
      // Base: where this build offers Base (baseHandoffOffered, the same cells as a Base send), in the Mainnet
      // environment, with an explicit gas limit below Base's 2^24 per-transaction cap from the page's own estimate.
      if (c.txChainId === BASE.chainId) {
        if (!baseHandoffOffered()) return { allowed: false, block: 'not_deployed', label: 'Not on Base yet', reason: capabilityCell('web', BASE, 'send').reason };
        if (!c.tx || c.tx.gas === undefined || c.tx.gas <= 0n) return { allowed: false, block: 'not_deployed', label: 'Not allowed on Base', reason: 'No gas limit was set. On Base every transaction carries its own limit below the network cap.' };
        if (c.tx.gas >= TX_GAS_CAP) return { allowed: false, block: 'not_deployed', label: 'Not allowed on Base', reason: `Gas limit ${c.tx.gas} is not below Base’s cap of ${TX_GAS_CAP}.` };
        if (c.environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
        return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Base is a real network. Switch to Mainnet in Settings to sign this on Base.' };
      }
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
    case 'agent_wallet':
      return agentWalletPolicy(c);
    case 'liquidity':
      return { allowed: false, block: 'design_only', label: 'Coming soon', reason: 'This is planned but not built yet, so it can’t be sent.' };
  }
}

/**
 * Privacy pools and shielded-action adapters: the local devnet, and Robinhood Chain once the privacy add-on is in the
 * deployments file (registry and at least one of the chain's pools, @omega/chain privacyPoolKeys;
 * packages/chain/scripts/gen-deployments.mjs merges contracts/deployments/<chainId>/privacy.json). Used for wallet-signed pool calls (deposit, exit ragequit, quantum-pool
 * withdrawal) through evaluateWrite.
 */
export function privacyAddonDeployed(chainId: number): boolean {
  return !!omegaDeployment(chainId, 'privacyPoolRegistry') && privacyPoolKeys(chainId).some((k) => !!omegaDeployment(chainId, k));
}

export function privacyPolicy(environment: Environment, txChainId: number): WriteDecision {
  if (txChainId === LOCAL && environment === 'local') return { allowed: true, mode: 'local_devnet', label: 'Local devnet' };
  if (txChainId === LOCAL) return { allowed: false, block: 'wrong_environment', label: 'Select Local devnet', reason: 'Choose the Local devnet environment in Settings to use the local privacy pools.' };
  if (txChainId === MAINNET && privacyAddonDeployed(MAINNET)) {
    if (environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
    return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Omega privacy pools are live on Robinhood Chain mainnet. Switch the environment to Mainnet in Settings to send with your own wallet.' };
  }
  const next = nextNetwork(txChainId);
  if (next) {
    if (!privacyAddonDeployed(next.chainId)) return notYet(next, `Privacy pools on ${next.name} open once they are in the ${next.name} deployments file.`);
    if (!remotePrivacyOffered(next.chainId)) return notYet(next, webCell(next, 'private_spend').reason);
    return environment === 'mainnet' ? LIVE : mainnetOnly(next, 'use the privacy pools');
  }
  if (txChainId === BASE.chainId) {
    if (!privacyAddonDeployed(BASE.chainId)) return { allowed: false, block: 'not_deployed', label: 'Not on Base yet', reason: 'Privacy pools on Base open once they are in the Base deployments file.' };
    if (!basePrivacyOffered()) return { allowed: false, block: 'not_deployed', label: 'Not on Base yet', reason: webCell(BASE, 'private_spend').reason };
    if (environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
    return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Base is a real network. Switch to Mainnet in Settings to use the Base privacy pools.' };
  }
  return { allowed: false, block: 'not_deployed', label: 'Coming soon', reason: 'OMEGA privacy pools open on Robinhood Chain after deployment. You can look at the action, but nothing is proved or sent.' };
}

// ---- vaults on Base ----
const sel = (sig: string) => keccak256(toBytes(sig)).slice(0, 10);
const ACTION = '(uint8,bytes32,address,uint256,address,address,bytes32,bytes32,uint256,address,uint256,uint64)';
const AUTH = '(bytes,bytes,uint256)';
const PROOF = '(bytes,bytes)';
/** OmegaVault functions the app sends on Base, with the capability each belongs to and how many ML-DSA-65 signatures it checks. */
const BASE_VAULT_FUNCTIONS: Readonly<Record<string, { name: string; op: Capability; proofs: 0 | 1 | 2 }>> = {
  [sel(`transfer(${ACTION},${AUTH})`)]: { name: 'transfer', op: 'protected_withdrawal', proofs: 1 },
  [sel(`enrollDevice(${ACTION},${AUTH},${PROOF})`)]: { name: 'enrollDevice', op: 'recovery', proofs: 2 },
  [sel(`revokeDevice(${ACTION},${AUTH})`)]: { name: 'revokeDevice', op: 'recovery', proofs: 1 },
  [sel(`rotateRecovery(${ACTION},${AUTH},${PROOF})`)]: { name: 'rotateRecovery', op: 'recovery', proofs: 2 },
  [sel(`cancelRecovery(${ACTION},${AUTH})`)]: { name: 'cancelRecovery', op: 'recovery', proofs: 1 },
  [sel(`initiateRecovery((bytes32,bytes32,uint256,uint64),${PROOF},${PROOF})`)]: { name: 'initiateRecovery', op: 'recovery', proofs: 2 },
  [sel('finalizeRecovery()')]: { name: 'finalizeRecovery', op: 'recovery', proofs: 0 },
};

export type BaseVaultTxRule = { ok: true; op: Capability; fn: string } | { ok: false; reason: string };

/**
 * The exact transactions the app may send for vaults on Base: submitProof / cancelStage on the deployed
 * OmegaVaultFactoryStaged, or one of the OmegaVault functions above on a vault (never on the factory), with no ETH and an
 * explicit gas limit below 2^24 (Base refuses anything above; a wallet estimate is never relied on).
 */
export function baseVaultTxRule(tx: GateTx | undefined, factory: string | undefined = stagedVaultFactoryFor(BASE.chainId)): BaseVaultTxRule {
  if (!tx) return { ok: false, reason: 'The vault transaction was not checked, so it can’t be sent.' };
  if (!factory) return { ok: false, reason: 'Omega’s vault factory is not deployed on Base.' };
  if (tx.gas === undefined || tx.gas <= 0n) return { ok: false, reason: 'No gas limit was set. On Base every vault transaction carries its own limit below the network cap.' };
  if (tx.gas >= TX_GAS_CAP) return { ok: false, reason: `Gas limit ${tx.gas} is not below Base’s cap of ${TX_GAS_CAP}.` };
  if (tx.value !== 0n) return { ok: false, reason: 'Vault transactions on Base send no ETH from your wallet.' };
  const selector = tx.data.slice(0, 10).toLowerCase();
  const toFactory = tx.to.toLowerCase() === factory.toLowerCase();
  if (toFactory) {
    if (selector === SUBMIT_PROOF_SELECTOR) return { ok: true, op: 'vault_deposit', fn: 'submitProof' };
    if (selector === CANCEL_STAGE_SELECTOR) return { ok: true, op: 'vault_deposit', fn: 'cancelStage' };
    return { ok: false, reason: 'Only submitProof and cancelStage are sent to the vault factory.' };
  }
  const f = BASE_VAULT_FUNCTIONS[selector];
  if (!f) return { ok: false, reason: 'This is not a vault function the app sends on Base.' };
  return { ok: true, op: f.op, fn: f.name };
}

/**
 * The gas limit the app sets on a vault transaction on Base (unchanged elsewhere, and unchanged when it already has one):
 * signed vault calls verify one ML-DSA-65 signature (about 7.3M gas) or two (about 14.6M), so the wallet gets a fixed
 * limit below the cap.
 */
export function withVaultGas<T extends GateTx & { chainId: number }>(kind: WriteKind, tx: T): T & { gas?: bigint } {
  if (!(tx.chainId === BASE.chainId || nextNetwork(tx.chainId)) || tx.gas !== undefined || !(kind === 'vault_create' || kind === 'vault_deposit' || kind === 'vault_action')) return tx;
  // One-transaction creation on a single-factory network (Arbitrum One).
  if (nextNetwork(tx.chainId) && tx.data.slice(0, 10).toLowerCase() === CREATE_VAULT_SELECTOR) return { ...tx, gas: SINGLE_CREATE_GAS };
  const f = BASE_VAULT_FUNCTIONS[tx.data.slice(0, 10).toLowerCase()];
  if (!f) return tx;
  return { ...tx, gas: f.proofs === 2 ? STAGED_GAS.vaultTwoProofs : f.proofs === 1 ? STAGED_GAS.vaultSigned : STAGED_GAS.vaultPlain };
}

const BASE_VAULTS_SOON = 'Vaults on Base open once Omega’s vault factory is deployed there.';

/** True when this build offers vaults on Base: the cells are usable and the staged factory is deployed. */
export function baseVaultsOpen(build: 'production' | 'local' = BUILD): boolean {
  return !!stagedVaultFactoryFor(BASE.chainId) && cellUsable(capabilityCell('web', BASE, 'vault_deposit'), build);
}

/** Whether the wallet's view of a network should say vaults are not there: every remote network except Base once its vaults are open. */
export function vaultsMissingOn(chainId: number, build: 'production' | 'local' = BUILD): boolean {
  return chainId === BASE.chainId ? !baseVaultsOpen(build) : nextNetwork(chainId) ? !remoteVaultsOpen(chainId, build) : true;
}

function baseVaultPolicy(c: WriteContext): WriteDecision {
  if (!stagedVaultFactoryFor(BASE.chainId)) return { allowed: false, block: 'not_deployed', label: 'Not on Base yet', reason: BASE_VAULTS_SOON };
  const rule = baseVaultTxRule(c.tx);
  if (!rule.ok) return { allowed: false, block: 'not_deployed', label: 'Not allowed on Base', reason: rule.reason };
  const cell = capabilityCell('web', BASE, rule.op);
  if (!cellUsable(cell, BUILD)) return { allowed: false, block: 'not_deployed', label: 'Not on Base yet', reason: cell.reason };
  if (c.environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
  return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Base is a real network. Switch to Mainnet in Settings to use your vault on Base.' };
}

// ---- vaults on the next networks ----
const CREATE_VAULT_SELECTOR = encodeFunctionData({ abi: parseAbi(['function createVault(((bytes pubkey, bytes signature) device, (bytes pubkey, bytes signature) recovery, bytes32 challengeHash, uint64 recoveryDelay, bytes32 userSalt) p) returns (address vault)']), functionName: 'createVault', args: [{ device: { pubkey: '0x', signature: '0x' }, recovery: { pubkey: '0x', signature: '0x' }, challengeHash: `0x${'00'.repeat(32)}`, recoveryDelay: 0n, userSalt: `0x${'00'.repeat(32)}` }] }).slice(0, 10);
/** Gas limit for createVault in one transaction (about 18.8M measured on the Arbitrum One fork; below its ~32M cap). */
export const SINGLE_CREATE_GAS = 22_000_000n;

/** The vault factory of a next network: the single OmegaVaultFactory (Arbitrum One) or the staged one (OP, Ethereum). */
export function nextVaultFactory(chainId: number): string | undefined {
  const r = remoteChain(chainId);
  if (!r || !nextNetwork(chainId)) return undefined;
  return r.vaultFactory === 'single' ? omegaDeployment(chainId, 'vaultFactory')?.toLowerCase() : stagedVaultFactoryFor(chainId);
}

/**
 * The exact vault transactions the app may send on a next network: Base's rule (baseVaultTxRule) with the network's
 * own factory and gas cap; on a single-factory network (Arbitrum One) createVault on that factory replaces the two
 * staged steps.
 */
export function nextVaultTxRule(tx: GateTx | undefined, chainId: number, factory: string | undefined = nextVaultFactory(chainId)): BaseVaultTxRule {
  const n = nextNetwork(chainId);
  const r = remoteChain(chainId);
  if (!n || !r) return { ok: false, reason: 'Vaults are not offered on this network.' };
  if (!tx) return { ok: false, reason: 'The vault transaction was not checked, so it can’t be sent.' };
  if (!factory) return { ok: false, reason: `Omega’s vault factory is not deployed on ${n.name}.` };
  if (tx.gas === undefined || tx.gas <= 0n) return { ok: false, reason: `No gas limit was set. On ${n.name} every vault transaction carries its own limit below the network cap.` };
  if (tx.gas >= r.txGasCap) return { ok: false, reason: `Gas limit ${tx.gas} is not below ${n.name}’s cap of ${r.txGasCap}.` };
  if (tx.value !== 0n) return { ok: false, reason: `Vault transactions on ${n.name} send no ETH from your wallet.` };
  const selector = tx.data.slice(0, 10).toLowerCase();
  if (tx.to.toLowerCase() === factory.toLowerCase()) {
    if (r.vaultFactory === 'single') return selector === CREATE_VAULT_SELECTOR ? { ok: true, op: 'vault_deposit', fn: 'createVault' } : { ok: false, reason: 'Only createVault is sent to the vault factory.' };
    if (selector === SUBMIT_PROOF_SELECTOR) return { ok: true, op: 'vault_deposit', fn: 'submitProof' };
    if (selector === CANCEL_STAGE_SELECTOR) return { ok: true, op: 'vault_deposit', fn: 'cancelStage' };
    return { ok: false, reason: 'Only submitProof and cancelStage are sent to the vault factory.' };
  }
  const f = BASE_VAULT_FUNCTIONS[selector];
  if (!f) return { ok: false, reason: `This is not a vault function the app sends on ${n.name}.` };
  return { ok: true, op: f.op, fn: f.name };
}

/** True when this build offers vaults on a network other than Robinhood Chain (Base: baseVaultsOpen). */
export function remoteVaultsOpen(chainId: number, build: 'production' | 'local' = BUILD): boolean {
  if (chainId === BASE.chainId) return baseVaultsOpen(build);
  const n = nextNetwork(chainId);
  return !!n && !!nextVaultFactory(chainId) && remoteFeatureDeployed(chainId, 'vaults') && cellUsable(webCell(n, 'vault_deposit'), build);
}

function nextVaultPolicy(c: WriteContext, n: NetworkInfo): WriteDecision {
  if (!nextVaultFactory(n.chainId) || !remoteFeatureDeployed(n.chainId, 'vaults')) return notYet(n, `Vaults on ${n.name} open once Omega’s vault factory is deployed there.`);
  const rule = nextVaultTxRule(c.tx, n.chainId);
  if (!rule.ok) return { allowed: false, block: 'not_deployed', label: `Not allowed on ${n.name}`, reason: rule.reason };
  const cell = webCell(n, rule.op);
  if (!cellUsable(cell, BUILD)) return notYet(n, cell.reason);
  return c.environment === 'mainnet' ? LIVE : mainnetOnly(n, 'use your vault');
}

// ---- agent wallets ----
/** Networks with Omega agent wallets (the factory must also be in that network's deployments file). */
export const AGENT_WALLET_CHAINS: readonly number[] = [MAINNET, BASE.chainId, ...NEXT_NETWORKS.map((n) => n.chainId)];

/** Agent wallets are offered on `chainId` in this build: a supported network with a factory (v1 or v2) deployed. */
export function agentWalletsOpen(chainId: number): boolean {
  if (nextNetwork(chainId) && !remoteFeatureDeployed(chainId, 'fees')) return false;
  return AGENT_WALLET_CHAINS.includes(chainId) && (!!agentWalletFactory(chainId) || !!agentWalletFactoryV2(chainId));
}

export type AgentWalletTxRule = { ok: true; fn: string } | { ok: false; reason: string };

const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * The exact transactions the Agents page may send: createWallet on the deployed OmegaAgentWalletFactory; an owner
 * function on the agent wallet the page checked; or a deposit into that wallet (plain ETH, or transfer() of one of the
 * chain's verified tokens to it). No ETH except a plain deposit. On Base an explicit gas limit below 2^24.
 */
export function agentWalletTxRule(tx: GateTx | undefined, chainId: number, agentWallet: string | undefined, factory: string | undefined = agentWalletFactory(chainId), factoryV2: string | undefined = agentWalletFactoryV2(chainId)): AgentWalletTxRule {
  if (!tx) return { ok: false, reason: 'The transaction was not checked, so it can’t be sent.' };
  if (!factory && !factoryV2) return { ok: false, reason: 'Omega’s agent wallet factory is not deployed on this network.' };
  if (chainId === BASE.chainId && (tx.gas === undefined || tx.gas <= 0n)) return { ok: false, reason: 'No gas limit was set. On Base every agent wallet transaction carries its own limit below the network cap.' };
  const next = nextNetwork(chainId);
  if (next && (tx.gas === undefined || tx.gas <= 0n)) return { ok: false, reason: `No gas limit was set. On ${next.name} every agent wallet transaction carries its own limit below the network cap.` };
  const cap = next ? remoteGasCap(chainId) : TX_GAS_CAP;
  if (tx.gas !== undefined && tx.gas >= cap) return { ok: false, reason: `Gas limit ${tx.gas} is not below the network cap of ${cap}.` };
  const selector = tx.data.slice(0, 10).toLowerCase();
  if (same(tx.to, factory)) {
    if (selector !== AGENT_CREATE_WALLET_SELECTOR) return { ok: false, reason: 'Only createWallet is sent to the agent wallet factory.' };
    if (tx.value !== 0n) return { ok: false, reason: 'Creating an agent wallet sends no ETH.' };
    return { ok: true, fn: 'createWallet' };
  }
  // The v2 factory: only its own createWallet (the v1 calldata does not fit its Policy struct).
  if (same(tx.to, factoryV2)) {
    if (selector !== AGENT_CREATE_WALLET_V2_SELECTOR) return { ok: false, reason: 'Only createWallet is sent to the agent wallet factory.' };
    if (tx.value !== 0n) return { ok: false, reason: 'Creating an agent wallet sends no ETH.' };
    return { ok: true, fn: 'createWalletV2' };
  }
  if (!agentWallet || same(agentWallet, factory) || same(agentWallet, factoryV2)) return { ok: false, reason: 'This is not a transaction for one of your agent wallets.' };
  if (same(tx.to, agentWallet)) {
    if (tx.data === '0x') return tx.value > 0n ? { ok: true, fn: 'deposit' } : { ok: false, reason: 'A deposit needs an amount.' };
    // v2 owner calls (approveProposal, rejectProposal, setNotes) exist only on v2 wallets: on a v1 wallet they revert.
    const fn = AGENT_OWNER_FUNCTIONS[selector] ?? AGENT_OWNER_FUNCTIONS_V2[selector];
    if (!fn) return { ok: false, reason: 'This is not an agent wallet function the app sends.' };
    if (tx.value !== 0n) return { ok: false, reason: 'Agent wallet settings send no ETH.' };
    return { ok: true, fn };
  }
  if (selector === ERC20_TRANSFER_SELECTOR && tx.value === 0n && tokensFor(chainId).some((t) => t.address !== 'native' && same(t.address, tx.to))) {
    try {
      const d = decodeFunctionData({ abi: erc20Abi, data: tx.data });
      if (d.functionName === 'transfer' && same(d.args[0], agentWallet)) return { ok: true, fn: 'depositToken' };
    } catch {
      /* not a transfer */
    }
  }
  return { ok: false, reason: 'Only agent wallet transactions are sent from this page.' };
}

function agentWalletPolicy(c: WriteContext): WriteDecision {
  if (!AGENT_WALLET_CHAINS.includes(c.txChainId)) return { allowed: false, block: 'not_deployed', label: 'Not on this network', reason: 'Agent wallets run on Robinhood Chain, Base and Arbitrum One.' };
  const next = nextNetwork(c.txChainId);
  if (next && !remoteFeatureDeployed(next.chainId, 'fees')) return notYet(next, `Agent wallets open on ${next.name} once Omega’s contracts are deployed there.`);
  if (!agentWalletFactory(c.txChainId) && !agentWalletFactoryV2(c.txChainId)) return { allowed: false, block: 'not_deployed', label: 'Launching soon', reason: 'Agent wallets open on this network once Omega’s agent wallet factory is deployed there.' };
  const rule = agentWalletTxRule(c.tx, c.txChainId, c.agentWallet);
  if (!rule.ok) return { allowed: false, block: 'not_deployed', label: 'Not allowed', reason: rule.reason };
  if (c.environment === 'mainnet') return { allowed: true, mode: 'live_user_signed', label: 'Live transaction · your wallet' };
  if (next) return mainnetOnly(next, 'use agent wallets');
  return { allowed: false, block: 'wrong_environment', label: 'Mainnet environment required', reason: 'Agent wallets live on Robinhood Chain, Base and Arbitrum One mainnet. Switch to Mainnet in Settings to use them.' };
}
