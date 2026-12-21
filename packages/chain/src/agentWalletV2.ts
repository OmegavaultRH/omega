/**
 * Omega agent wallet v2 (contracts/src/agents/OmegaAgentWalletV2.sol; docs/agents/agent-wallets.md, "Version 2"):
 * the ABI fragments tools need and the default rules a new v2 wallet gets on Robinhood Chain (4663) and Base (8453).
 *
 *   A v2 rule is (target, selector, checks[]); each check pins one calldata word:
 *     SELF       the address is the wallet (swap output, Across refund address)
 *     RECIPIENT  the wallet or an allowlisted recipient (same-chain sends)
 *     LISTED     an allowlisted recipient, never the wallet itself (cross-chain recipients: the wallet's address on the
 *                other chain belongs to nobody)
 *     NOTE       a one-time value the owner registered (setNotes): the precommitment of a privacy-pool note whose
 *                secret only the owner holds, so only the owner can withdraw the note
 *     ZERO       the word is 0 (the length of the Across `message`: no message handler can forward the output)
 *
 * Nothing in this module signs or sends.
 */
import { getAddress, parseAbi, toFunctionSelector, type Address, type Hex } from 'viem';
import { ACROSS_SELECTORS, ACROSS_SPOKE_POOLS } from './across.ts';
import { omegaDeployment, privacyPoolKeys } from './deployments.ts';
import { feeWrapperDeployment } from './feeWrappers.ts';
import { universalAdapterFor } from './universalSwapLive.ts';

export const AGENT_WALLET_V2_CHECK = { self: 1, recipient: 2, listed: 3, note: 4, zero: 5 } as const;

export interface AgentWalletV2Check {
  kind: number;
  inTuple: boolean;
  arg: number;
  field: number;
}
export interface AgentWalletV2Rule {
  target: Address;
  selector: Hex;
  checks: AgentWalletV2Check[];
}

/**
 * Across SpokePools an agent may deposit into directly (the route the bridge builds when the Omega fee is 0):
 * 4663 from ACROSS_SPOKE_POOLS (verified, across.ts); 8453 from contracts/deploy/base.config.json `fees.acrossSpokePool`
 * (the Base SpokePool the Base fee forwarder uses).
 */
export const AGENT_WALLET_V2_SPOKE_POOLS: Readonly<Record<number, Address>> = {
  4663: getAddress(ACROSS_SPOKE_POOLS[4663]!.address),
  8453: '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64',
};

const SWAP_SIGS = [
  'swap((address,address,address,uint256,(uint8,address,address,address,bytes)[],address,uint16,uint256,address,uint256,uint64),bytes)',
  'swapToEth((address,address,address,uint256,(uint8,address,address,address,bytes)[],address,uint16,uint256,address,uint256,uint64))',
];
const ACROSS_WRAPPER_DEPOSIT = 'deposit((address,address,address,uint256,uint256,uint256,address,uint32,uint32,uint32),uint16,uint64)';
const SEND = 'send(address,uint256,address,uint16,uint64)';
export const PRIVACY_POOL_DEPOSIT_SELECTOR = toFunctionSelector('function deposit(address,uint256,uint256)');

const c = (kind: number, arg: number, inTuple = false, field = 0): AgentWalletV2Check => ({ kind, inTuple, arg, field });
const lc = (a: string) => a.toLowerCase();

/**
 * Default rules, spenders and labels for a new v2 wallet on `chainId`:
 *   - Omega swap router `swap` / `swapToEth`: quote.recipient (field 8 of the dynamic quote tuple) = SELF;
 *   - Omega Across contract `deposit`: p.recipient (first word of the static tuple) = LISTED;
 *   - Omega send contract `send`: `to` (argument 2) = RECIPIENT;
 *   - Across SpokePool `depositV3` and `deposit` (bytes32 addresses): depositor (arg 0) = SELF, recipient (arg 1) =
 *     LISTED, message (arg 11, a dynamic `bytes`: its length word) = ZERO. Output chain and token as given;
 *   - every Omega privacy pool of the chain (classical and quantum, ETH and USDC / USDG) `deposit(asset, value,
 *     precommitment)`: precommitment (arg 2) = NOTE. Deposits are charged against the caps like any outflow.
 * Spenders: the swap router, the Omega Across and send contracts, the SpokePool and the ERC-20 pools.
 */
export function agentWalletV2DefaultRules(chainId: number): { rules: AgentWalletV2Rule[]; spenders: Address[]; labels: Record<string, string> } {
  const rules: AgentWalletV2Rule[] = [];
  const spenders: Address[] = [];
  const labels: Record<string, string> = {};
  const add = (a: Address, label: string, spender: boolean) => {
    if (spender && !spenders.some((s) => lc(s) === lc(a))) spenders.push(a);
    labels[lc(a)] = label;
  };
  const router = universalAdapterFor(chainId);
  if (router) {
    const r = getAddress(router);
    for (const sig of SWAP_SIGS) rules.push({ target: r, selector: toFunctionSelector(`function ${sig}`), checks: [c(AGENT_WALLET_V2_CHECK.self, 0, true, 8)] });
    add(r, 'Omega swap router', true);
  }
  const w = feeWrapperDeployment(chainId);
  if (w.acrossWrapper) {
    const a = getAddress(w.acrossWrapper);
    rules.push({ target: a, selector: toFunctionSelector(`function ${ACROSS_WRAPPER_DEPOSIT}`), checks: [c(AGENT_WALLET_V2_CHECK.listed, 0)] });
    add(a, 'Omega Across contract', true);
  }
  if (w.transferRouter) {
    const t = getAddress(w.transferRouter);
    rules.push({ target: t, selector: toFunctionSelector(`function ${SEND}`), checks: [c(AGENT_WALLET_V2_CHECK.recipient, 2)] });
    add(t, 'Omega send contract', true);
  }
  const spoke = AGENT_WALLET_V2_SPOKE_POOLS[chainId];
  if (spoke) {
    const checks = [c(AGENT_WALLET_V2_CHECK.self, 0), c(AGENT_WALLET_V2_CHECK.listed, 1), c(AGENT_WALLET_V2_CHECK.zero, 11, true, 0)];
    rules.push({ target: spoke, selector: ACROSS_SELECTORS.depositV3, checks });
    rules.push({ target: spoke, selector: ACROSS_SELECTORS.deposit, checks });
    add(spoke, 'Across SpokePool', true);
  }
  for (const key of privacyPoolKeys(chainId)) {
    const p = omegaDeployment(chainId, key);
    if (!p || /^0x0{40}$/i.test(p)) continue;
    const pool = getAddress(p);
    rules.push({ target: pool, selector: PRIVACY_POOL_DEPOSIT_SELECTOR, checks: [c(AGENT_WALLET_V2_CHECK.note, 2)] });
    const erc20 = !key.endsWith('Eth');
    add(pool, `Omega ${key.startsWith('quantum') ? 'quantum ' : ''}privacy pool (${key.replace(/^(privacyPool|quantumPool)/, '').toUpperCase()})`, erc20);
  }
  return { rules, spenders, labels };
}

/** Fragments of OmegaAgentWalletV2 / OmegaAgentWalletFactoryV2 that tools and UIs use. */
export const AGENT_WALLET_V2_ABI = parseAbi([
  'struct Call { address target; uint256 value; bytes data; }',
  'struct Check { uint8 kind; bool inTuple; uint8 arg; uint8 field; }',
  'struct Rule { address target; bytes4 selector; Check[] checks; }',
  'struct CapConfig { address asset; uint128 perTx; uint128 perPeriod; uint32 period; }',
  'struct AgentConfig { address agent; uint64 validUntil; }',
  'struct Policy { AgentConfig[] agents; CapConfig[] caps; Rule[] rules; address[] spenders; address[] recipients; uint256[] notes; }',
  'function execute(Call[] calls) returns (bytes[])',
  'function propose(Call[] calls, uint64 expiresAt) returns (bytes32)',
  'function cancelProposal(bytes32 hash)',
  'function approveProposal(bytes32 hash, Call[] calls) returns (bytes[])',
  'function rejectProposal(bytes32 hash)',
  'function proposals(bytes32 hash) view returns (address agent, uint64 expiresAt, uint8 status, uint64 id)',
  'function proposalHash(uint64 id, Call[] calls) view returns (bytes32)',
  'function remaining(address asset) view returns (uint256 perTx, uint256 inWindow, uint64 nextReleaseAt)',
  'function cap(address asset) view returns (uint128 perTx, uint128 perPeriod, uint32 period)',
  'function rules() view returns (Rule[])',
  'function setRule(Rule r)',
  'function setNotes(uint256[] notes, bool allowed)',
  'function isNote(uint256 note) view returns (bool)',
  'function setPaused(bool p)',
  'function owner() view returns (address)',
  'event Proposed(bytes32 indexed hash, address indexed agent, uint64 id, uint64 expiresAt, Call[] calls)',
  'event ProposalApproved(bytes32 indexed hash, address indexed agent)',
  'event ProposalRejected(bytes32 indexed hash)',
  'event ProposalCancelled(bytes32 indexed hash)',
  'function createWallet(address owner, bytes32 salt, Policy policy) returns (address)',
  'function predictWallet(address owner, bytes32 salt, Policy policy) view returns (address)',
]);
