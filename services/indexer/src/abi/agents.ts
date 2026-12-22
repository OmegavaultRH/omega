/**
 * Events of the Omega agent wallets the indexer reads (contracts/src/agents). Written by hand, not generated: only
 * the factory's WalletCreated and the v2 wallet's request (proposal) and note events are indexed, so the public API
 * can list an owner's wallets and a wallet's requests on chains whose public RPC refuses eth_getLogs. Every other
 * wallet event (Executed, Spent, policy changes) is counted as undecoded and not stored.
 *
 * The signatures must match the contracts exactly (topic0 is the hash of the signature): agentAbi.test.ts checks
 * them against contracts/src.
 */
import { parseAbi } from 'viem';

const WALLET_CREATED = 'event WalletCreated(address indexed wallet, address indexed owner, bytes32 salt, bytes32 policyHash)';

export const OmegaAgentWalletFactory_ABI = parseAbi([WALLET_CREATED]);
export const OmegaAgentWalletFactoryV2_ABI = parseAbi([WALLET_CREATED]);
export const OmegaAgentWalletV2_ABI = parseAbi([
  'struct Call { address target; uint256 value; bytes data; }',
  'event Proposed(bytes32 indexed hash, address indexed agent, uint64 id, uint64 expiresAt, Call[] calls)',
  'event ProposalApproved(bytes32 indexed hash, address indexed agent)',
  'event ProposalRejected(bytes32 indexed hash)',
  'event ProposalCancelled(bytes32 indexed hash)',
  'event NoteSet(uint256 indexed note, bool allowed)',
  'event NoteUsed(uint256 indexed note)',
]);

export const AGENT_ABIS = {
  OmegaAgentWalletFactory: OmegaAgentWalletFactory_ABI,
  OmegaAgentWalletFactoryV2: OmegaAgentWalletFactoryV2_ABI,
  OmegaAgentWalletV2: OmegaAgentWalletV2_ABI,
} as const;
export type AgentContractName = keyof typeof AGENT_ABIS;
/** Factory contract name → wallet version it creates. */
export const AGENT_FACTORY_VERSION: Readonly<Record<'OmegaAgentWalletFactory' | 'OmegaAgentWalletFactoryV2', 1 | 2>> = { OmegaAgentWalletFactory: 1, OmegaAgentWalletFactoryV2: 2 };
