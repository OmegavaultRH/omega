/**
 * Arbitrum canonical bridge between Ethereum and Robinhood Chain (an Arbitrum Orbit rollup, BoLD, ETH gas token).
 *
 *   Deposit  Ethereum → Robinhood Chain
 *     ETH:    Inbox.depositEth() on Ethereum. Credited on Robinhood Chain by a deposit transaction (no retryable).
 *     ERC-20: token.approve(gateway, amount) and L1GatewayRouter.outboundTransfer(token, to, amount, maxGas,
 *             gasPriceBid, abi.encode(maxSubmissionCost, "")) on Ethereum. Creates a retryable ticket that is
 *             normally auto-redeemed on Robinhood Chain; if not, anyone can call ArbRetryableTx.redeem(ticketId)
 *             within the ticket lifetime (7 days).
 *   Withdrawal Robinhood Chain → Ethereum
 *     ArbSys.withdrawEth / L2GatewayRouter.outboundTransfer on Robinhood Chain emits L2ToL1Tx. After the assertion
 *     containing it is confirmed on Ethereum (~6.4 days on mainnet), the user calls
 *     Outbox.executeTransaction(proof, index, ...) on Ethereum, with the proof from NodeInterface.constructOutboxProof.
 *
 * Every address below was taken from the official docs AND confirmed with read-only calls (see VERIFICATION and
 * docs/research/canonical-bridge-addresses.md). A deployment that is not verified is simply absent: the UI must then
 * show the route as unavailable. Nothing in this module signs or sends a transaction; it builds calldata and reads.
 */
import {
  concat,
  decodeAbiParameters,
  decodeEventLog,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  getAddress,
  keccak256,
  pad,
  parseAbi,
  sliceHex,
  toHex,
  toRlp,
  type Hex,
} from 'viem';
import type { ReadClient } from './read.ts';
import { omegaDeployment } from './deployments.ts';

// ------------------------------------------------------------------------------------------------ deployments
type Addr = `0x${string}`;

export interface CanonicalBridgeDeployment {
  l2ChainId: number;
  l1ChainId: number;
  /** Gas token of the child chain. Verified: Bridge.nativeToken() does not exist (ETH bridge, not ERC20Bridge). */
  nativeToken: 'ETH';
  rollupKind: 'bold';
  l1: {
    rollup: Addr;
    sequencerInbox: Addr;
    /** Delayed inbox. */
    inbox: Addr;
    bridge: Addr;
    outbox: Addr;
    gatewayRouter: Addr;
    erc20Gateway: Addr;
    customGateway: Addr;
    wethGateway: Addr;
    weth: Addr;
  };
  l2: {
    gatewayRouter: Addr;
    erc20Gateway: Addr;
    customGateway: Addr;
    wethGateway: Addr;
    weth: Addr;
  };
  /** Rollup.confirmPeriodBlocks() read on the parent chain (Ethereum blocks, ~12 s each). */
  confirmPeriodBlocks: bigint;
  /** ArbRetryableTx.getLifetime() read on the child chain. */
  retryableLifetimeSeconds: bigint;
  source: string;
  verifiedOn: string;
}

/**
 * Source: https://docs.robinhood.com/chain/protocol-contracts (fetched 2026-12-14).
 * Verification (read-only, 2026-12-14; ethereum-rpc.publicnode.com, ethereum-sepolia-rpc.publicnode.com,
 * rpc.{mainnet,testnet}.chain.robinhood.com):
 *   Rollup.chainId() = 4663 / 46630; Rollup.bridge(), .inbox(), .outbox(), .sequencerInbox() equal the addresses below;
 *   Bridge.rollup() = Rollup; Bridge.allowedDelayedInboxes(Inbox) = true; Bridge.allowedOutboxes(Outbox) = true;
 *   Bridge.nativeToken() reverts (ETH-native bridge); Inbox.bridge() = Outbox.bridge() = SequencerInbox.bridge() = Bridge;
 *   Outbox.rollup() = Rollup; every L1 gateway .inbox() = Inbox and .router() = L1GatewayRouter;
 *   L1GatewayRouter.counterpartGateway() = L2GatewayRouter and vice versa; each L1 gateway's counterpartGateway() is the
 *   L2 gateway below and vice versa; routers' defaultGateway() = the ERC-20 gateways; getGateway(L1 WETH) = WETH gateway;
 *   WETH gateways' l1Weth()/l2Weth() match; ArbSys.arbChainID() = 4663 / 46630; eth_getCode non-empty for all.
 * Re-run: OMEGA_LIVE=1 pnpm vitest run packages/chain/src/canonicalBridge.live.test.ts
 */
export const CANONICAL_BRIDGE_DEPLOYMENTS: Readonly<Record<number, CanonicalBridgeDeployment>> = {
  4663: {
    l2ChainId: 4663,
    l1ChainId: 1,
    nativeToken: 'ETH',
    rollupKind: 'bold',
    l1: {
      rollup: '0x23A19d23e89166adedbDcB432518AB01e4272D94',
      sequencerInbox: '0xBd0D173EEb87D57A09521c24388a12789F33ba96',
      inbox: '0x1A07cc4BD17E0118BdB54D70990D2158AbAD7a2D',
      bridge: '0xDf8755334ce7A73cCF6b581C02eA649AE3E864b3',
      outbox: '0xf0ce991ea4A0d2400A4AB49b20ae333f6Dce3DE9',
      gatewayRouter: '0x6a2E3a1e16FC29f27Ce61429746D558d656975bB',
      erc20Gateway: '0x85001CC4867C5e1C22dA4B79BB8852B9e2a06da0',
      customGateway: '0x9368EAEbFe6E063C69dcF8126711A6997E0eCeE1',
      wethGateway: '0xF7e12b9614b509C747ab4423bC4ACF923759Cf1B',
      weth: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2',
    },
    l2: {
      gatewayRouter: '0x1E324B9316138CA9a73F960213621AD1aaf01B89',
      erc20Gateway: '0xfd9b17206278C16DdaacF6AC8f05dBf97EdCb31e',
      customGateway: '0x912285144fC0f6e89d3Ed16F5Ab72f87A1878959',
      wethGateway: '0x1D187C3E2dA52D72BC9C41e3AbA0fdFa6a7bF055',
      weth: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
    },
    confirmPeriodBlocks: 45_818n,
    retryableLifetimeSeconds: 604_800n,
    source: 'https://docs.robinhood.com/chain/protocol-contracts',
    verifiedOn: '2026-12-14',
  },
  46630: {
    l2ChainId: 46630,
    l1ChainId: 11155111,
    nativeToken: 'ETH',
    rollupKind: 'bold',
    l1: {
      rollup: '0xdc5F8E399DBd8a9F5F87AeC4C23Beb12431b386D',
      sequencerInbox: '0xA0D9dB3DC9791D54b5183C1C1866eFe1eCA7D414',
      inbox: '0xF2939afA86F6f933A3CE17fCAB007907B6b0B7a4',
      bridge: '0x96295BDad104eaD97cC08797b3dC68efF59CcF30',
      outbox: '0x8D180Caf588f3Da027BEf1F42a106Da93F90b166',
      gatewayRouter: '0xF6F11aAEE80875776C264d93B37B34cE437382D1',
      erc20Gateway: '0x52C2976cbDEf48BcC51d07d3c523769F76ECBd09',
      customGateway: '0xFB4aa8024F70B00121723A9C923BaD0Dd2dFaf8F',
      wethGateway: '0x8f8A6799F2b1978c6586318543c73D8Fb12f218f',
      weth: '0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9',
    },
    l2: {
      gatewayRouter: '0x77bF00A6A90c600f214b34BAFBB7918c0cF113A8',
      erc20Gateway: '0x8689aFB9086734e12beA6b5DF541a1da252Ea32a',
      customGateway: '0xE4EE9C15e2cA44136796342e31b67d953E67a70b',
      wethGateway: '0x5A8F55202A625D12FFCb76F857FE4563bC8Ce413',
      weth: '0x7943e237c7F95DA44E0301572D358911207852Fa',
    },
    confirmPeriodBlocks: 20n,
    retryableLifetimeSeconds: 604_800n,
    source: 'https://docs.robinhood.com/chain/protocol-contracts',
    verifiedOn: '2026-12-14',
  },
};

/** Verified deployment for a Robinhood Chain id, or undefined (UI must show the route as unavailable). */
export function canonicalBridgeDeployment(l2ChainId: number): CanonicalBridgeDeployment | undefined {
  return CANONICAL_BRIDGE_DEPLOYMENTS[l2ChainId];
}

/** Deployment whose parent chain is `l1ChainId`. */
export function canonicalBridgeForParent(l1ChainId: number): CanonicalBridgeDeployment | undefined {
  return Object.values(CANONICAL_BRIDGE_DEPLOYMENTS).find((d) => d.l1ChainId === l1ChainId);
}

/** Approximate seconds until a withdrawal can be confirmed (confirm period in parent-chain blocks × 12 s). */
export function confirmPeriodSeconds(d: CanonicalBridgeDeployment): number {
  return Number(d.confirmPeriodBlocks) * L1_BLOCK_SECONDS;
}
export const L1_BLOCK_SECONDS = 12;

/** Verified gateway pairs (L1 → L2). A token routed to any other gateway is refused. */
export function verifiedGatewayPairs(d: CanonicalBridgeDeployment): { l1: Addr; l2: Addr; kind: 'erc20' | 'custom' | 'weth' }[] {
  return [
    { l1: d.l1.erc20Gateway, l2: d.l2.erc20Gateway, kind: 'erc20' },
    { l1: d.l1.customGateway, l2: d.l2.customGateway, kind: 'custom' },
    { l1: d.l1.wethGateway, l2: d.l2.wethGateway, kind: 'weth' },
  ];
}

/** True when (chainId, to) is a verified canonical-bridge entry point the user may be asked to sign for. */
export function isCanonicalBridgeTarget(chainId: number, to: string): boolean {
  const t = to.toLowerCase();
  for (const d of Object.values(CANONICAL_BRIDGE_DEPLOYMENTS)) {
    if (chainId === d.l1ChainId && [d.l1.inbox, d.l1.outbox, d.l1.gatewayRouter].some((a) => a.toLowerCase() === t)) return true;
    if (chainId === d.l2ChainId && [ARBSYS_PRECOMPILE, ARB_RETRYABLE_TX, d.l2.gatewayRouter].some((a) => a.toLowerCase() === t)) return true;
  }
  return false;
}

// ------------------------------------------------------------------------------------------------ ABIs
export const ARBSYS_PRECOMPILE = '0x0000000000000000000000000000000000000064' as const;
export const ARB_RETRYABLE_TX = '0x000000000000000000000000000000000000006E' as const;
export const NODE_INTERFACE = '0x00000000000000000000000000000000000000C8' as const;

export const INBOX_ABI = parseAbi([
  'function depositEth() payable returns (uint256)',
  'function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)',
  'function bridge() view returns (address)',
  'function paused() view returns (bool)',
  'event InboxMessageDelivered(uint256 indexed messageNum, bytes data)',
]);
export const BRIDGE_ABI = parseAbi([
  'event MessageDelivered(uint256 indexed messageIndex, bytes32 indexed beforeInboxAcc, address inbox, uint8 kind, address sender, bytes32 messageDataHash, uint256 baseFeeL1, uint64 timestamp)',
  'function rollup() view returns (address)',
  'function allowedDelayedInboxes(address) view returns (bool)',
  'function allowedOutboxes(address) view returns (bool)',
]);
export const ROLLUP_ABI = parseAbi([
  'function bridge() view returns (address)',
  'function inbox() view returns (address)',
  'function outbox() view returns (address)',
  'function sequencerInbox() view returns (address)',
  'function chainId() view returns (uint256)',
  'function confirmPeriodBlocks() view returns (uint64)',
]);
export const OUTBOX_ABI = parseAbi([
  'function executeTransaction(bytes32[] proof, uint256 index, address l2Sender, address to, uint256 l2Block, uint256 l1Block, uint256 l2Timestamp, uint256 value, bytes data)',
  'function isSpent(uint256 index) view returns (bool)',
  'function roots(bytes32) view returns (bytes32)',
  'function calculateItemHash(address l2Sender, address to, uint256 l2Block, uint256 l1Block, uint256 l2Timestamp, uint256 value, bytes data) pure returns (bytes32)',
  'event SendRootUpdated(bytes32 indexed outputRoot, bytes32 indexed l2BlockHash)',
  'event OutBoxTransactionExecuted(address indexed to, address indexed l2Sender, uint256 indexed zero, uint256 transactionIndex)',
]);
export const L1_GATEWAY_ROUTER_ABI = parseAbi([
  'function outboundTransfer(address _token, address _to, uint256 _amount, uint256 _maxGas, uint256 _gasPriceBid, bytes _data) payable returns (bytes)',
  'function getGateway(address _token) view returns (address)',
  'function calculateL2TokenAddress(address l1ERC20) view returns (address)',
  'function counterpartGateway() view returns (address)',
  'function defaultGateway() view returns (address)',
  'function inbox() view returns (address)',
]);
export const L1_GATEWAY_ABI = parseAbi([
  'function getOutboundCalldata(address _token, address _from, address _to, uint256 _amount, bytes _data) view returns (bytes)',
  'function counterpartGateway() view returns (address)',
  'function router() view returns (address)',
  'function inbox() view returns (address)',
]);
export const NODE_INTERFACE_ABI = parseAbi([
  'function constructOutboxProof(uint64 size, uint64 leaf) view returns (bytes32 send, bytes32 root, bytes32[] proof)',
  'function estimateRetryableTicket(address sender, uint256 deposit, address to, uint256 l2CallValue, address excessFeeRefundAddress, address callValueRefundAddress, bytes data)',
]);
export const ARB_RETRYABLE_TX_ABI = parseAbi([
  'function redeem(bytes32 ticketId) returns (bytes32)',
  'function getTimeout(bytes32 ticketId) view returns (uint256)',
  'function getLifetime() view returns (uint256)',
  'event TicketCreated(bytes32 indexed ticketId)',
  'event RedeemScheduled(bytes32 indexed ticketId, bytes32 indexed retryTxHash, uint64 indexed sequenceNum, uint64 donatedGas, address gasDonor, uint256 maxRefund, uint256 submissionFeeRefund)',
  'event Canceled(bytes32 indexed ticketId)',
]);
export const ARBSYS_EVENTS_ABI = parseAbi([
  'event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position, uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data)',
  'function arbChainID() view returns (uint256)',
]);
export const BRIDGE_ERC20_ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)', 'function allowance(address owner, address spender) view returns (uint256)']);

/** Message kinds in Bridge.MessageDelivered (Arbitrum Nitro `L1MessageType_*`). */
export const L1_MESSAGE_KIND = { submitRetryableTx: 9, ethDeposit: 12 } as const;

// ------------------------------------------------------------------------------------------------ pure helpers
const ALIAS_OFFSET = 0x1111000000000000000000000000000000001111n;
const MOD160 = 1n << 160n;

/** AddressAliasHelper.applyL1ToL2Alias: the address a contract (or delegated EOA) on L1 appears as on L2. */
export function applyL1ToL2Alias(a: Addr): Addr {
  return getAddress(pad(toHex((BigInt(a) + ALIAS_OFFSET) % MOD160), { size: 20 }));
}
export function undoL1ToL2Alias(a: Addr): Addr {
  return getAddress(pad(toHex((BigInt(a) - ALIAS_OFFSET + MOD160) % MOD160), { size: 20 }));
}

/** Minimal big-endian bytes of a non-negative integer, as RLP wants it (0 → empty). */
export function rlpInt(n: bigint): Hex {
  if (n < 0n) throw new Error('negative');
  if (n === 0n) return '0x';
  const h = n.toString(16);
  return `0x${h.length % 2 ? '0' : ''}${h}` as Hex;
}

/**
 * L2 hash of the ArbitrumDepositTx that credits an Inbox.depositEth (Arbitrum SDK EthDepositMessage.calculateDepositTxId):
 * keccak256(0x64 ‖ rlp([chainId, pad32(messageNumber), from, to, value])), `from` being the aliased L1 sender as
 * recorded in Bridge.MessageDelivered.
 */
export function ethDepositTxHash(p: { l2ChainId: number; messageNumber: bigint; from: Addr; to: Addr; value: bigint }): Hex {
  const fields: Hex[] = [rlpInt(BigInt(p.l2ChainId)), pad(rlpInt(p.messageNumber) === '0x' ? '0x00' : rlpInt(p.messageNumber), { size: 32 }), getAddress(p.from), getAddress(p.to), rlpInt(p.value)];
  return keccak256(concat(['0x64', toRlp(fields)]));
}

export interface RetryableParams {
  to: Addr;
  l2CallValue: bigint;
  /** msg.value deposited with the ticket. */
  deposit: bigint;
  maxSubmissionCost: bigint;
  excessFeeRefundAddress: Addr;
  callValueRefundAddress: Addr;
  gasLimit: bigint;
  maxFeePerGas: bigint;
  data: Hex;
}

/** Decode the InboxMessageDelivered payload of a submitRetryableTx message (abi.encodePacked of 9 words + data). */
export function parseRetryableMessageData(data: Hex): RetryableParams {
  const word = (i: number) => BigInt(sliceHex(data, i * 32, (i + 1) * 32));
  const addr = (i: number) => getAddress(pad(toHex(word(i) % MOD160), { size: 20 }));
  const len = Number(word(8));
  const body = len === 0 ? '0x' : sliceHex(data, 9 * 32, 9 * 32 + len);
  return { to: addr(0), l2CallValue: word(1), deposit: word(2), maxSubmissionCost: word(3), excessFeeRefundAddress: addr(4), callValueRefundAddress: addr(5), gasLimit: word(6), maxFeePerGas: word(7), data: body as Hex };
}

/** Encode the same payload (used by tests and to cross-check the parser). */
export function encodeRetryableMessageData(r: RetryableParams): Hex {
  const dataLen = BigInt((r.data.length - 2) / 2);
  return encodePacked(
    ['uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'uint256', 'bytes'],
    [BigInt(r.to), r.l2CallValue, r.deposit, r.maxSubmissionCost, BigInt(r.excessFeeRefundAddress), BigInt(r.callValueRefundAddress), r.gasLimit, r.maxFeePerGas, dataLen, r.data],
  );
}

/**
 * Retryable ticket id = L2 hash of the ArbitrumSubmitRetryableTx (Arbitrum SDK calculateSubmitRetryableId):
 * keccak256(0x69 ‖ rlp([chainId, pad32(msgNum), from, l1BaseFee, deposit, maxFeePerGas, gasLimit, to, l2CallValue,
 * callValueRefundAddress, maxSubmissionCost, excessFeeRefundAddress, data])).
 */
export function retryableTicketId(p: { l2ChainId: number; messageNumber: bigint; from: Addr; l1BaseFee: bigint } & RetryableParams): Hex {
  const zero = /^0x0{40}$/i.test(p.to);
  const fields: Hex[] = [
    rlpInt(BigInt(p.l2ChainId)),
    pad(rlpInt(p.messageNumber) === '0x' ? '0x00' : rlpInt(p.messageNumber), { size: 32 }),
    getAddress(p.from),
    rlpInt(p.l1BaseFee),
    rlpInt(p.deposit),
    rlpInt(p.maxFeePerGas),
    rlpInt(p.gasLimit),
    zero ? '0x' : getAddress(p.to),
    rlpInt(p.l2CallValue),
    getAddress(p.callValueRefundAddress),
    rlpInt(p.maxSubmissionCost),
    getAddress(p.excessFeeRefundAddress),
    p.data,
  ];
  return keccak256(concat(['0x69', toRlp(fields)]));
}

/** Outbox leaf: keccak256(abi.encodePacked(l2Sender, to, l2Block, l1Block, l2Timestamp, value, data)). */
export function outboxItemHash(w: Pick<L2ToL1Message, 'caller' | 'destination' | 'arbBlockNum' | 'ethBlockNum' | 'timestamp' | 'callvalue' | 'data'>): Hex {
  return keccak256(encodePacked(['address', 'address', 'uint256', 'uint256', 'uint256', 'uint256', 'bytes'], [w.caller, w.destination, w.arbBlockNum, w.ethBlockNum, w.timestamp, w.callvalue, w.data]));
}

/** Outbox.calculateMerkleRoot: fold the proof from the leaf (item hash hashed once more) using the index bits. */
export function outboxMerkleRoot(proof: readonly Hex[], index: bigint, item: Hex): Hex {
  let h = keccak256(item);
  for (let i = 0; i < proof.length; i++) {
    const sib = proof[i]!;
    h = (index >> BigInt(i)) & 1n ? keccak256(concat([sib, h])) : keccak256(concat([h, sib]));
  }
  return h;
}

// ------------------------------------------------------------------------------------------------ builders
export interface BuiltCall {
  chainId: number;
  to: Addr;
  data: Hex;
  value: bigint;
}

function need(l2ChainId: number): CanonicalBridgeDeployment {
  const d = canonicalBridgeDeployment(l2ChainId);
  if (!d) throw new Error(`no verified canonical bridge deployment for chain ${l2ChainId}`);
  return d;
}

/** Inbox.depositEth() on the parent chain. The ETH is credited to the sender's own address on L2 (aliased if the sender has code). */
export function buildDepositEth(l2ChainId: number, amount: bigint): BuiltCall {
  if (amount <= 0n) throw new Error('amount must be positive');
  const d = need(l2ChainId);
  return { chainId: d.l1ChainId, to: getAddress(d.l1.inbox), data: encodeFunctionData({ abi: INBOX_ABI, functionName: 'depositEth' }), value: amount };
}

export interface RetryableFees {
  maxSubmissionCost: bigint;
  gasLimit: bigint;
  maxFeePerGas: bigint;
}

/** msg.value the router call must carry: maxSubmissionCost + gasLimit × maxFeePerGas (token amount is not ETH). */
export function retryableValue(f: RetryableFees): bigint {
  return f.maxSubmissionCost + f.gasLimit * f.maxFeePerGas;
}

/** L1GatewayRouter.outboundTransfer for an ERC-20 deposit. `data` = abi.encode(maxSubmissionCost, bytes("")). */
export function buildErc20Deposit(l2ChainId: number, p: { l1Token: Addr; to: Addr; amount: bigint; fees: RetryableFees }): BuiltCall {
  if (p.amount <= 0n) throw new Error('amount must be positive');
  if (p.fees.gasLimit <= 1n || p.fees.maxFeePerGas <= 1n) throw new Error('gas limit and fee must be real estimates (1 is a magic value)');
  const d = need(l2ChainId);
  const inner = encodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }], [p.fees.maxSubmissionCost, '0x']);
  return {
    chainId: d.l1ChainId,
    to: getAddress(d.l1.gatewayRouter),
    data: encodeFunctionData({ abi: L1_GATEWAY_ROUTER_ABI, functionName: 'outboundTransfer', args: [getAddress(p.l1Token), getAddress(p.to), p.amount, p.fees.gasLimit, p.fees.maxFeePerGas, inner] }),
    value: retryableValue(p.fees),
  };
}

/** token.approve(gateway, amount) on the parent chain: exactly the deposit amount, never unlimited. */
export function buildGatewayApprove(l2ChainId: number, p: { l1Token: Addr; gateway: Addr; amount: bigint }): BuiltCall {
  const d = need(l2ChainId);
  if (!verifiedGatewayPairs(d).some((g) => g.l1.toLowerCase() === p.gateway.toLowerCase())) throw new Error('gateway is not a verified canonical gateway');
  return { chainId: d.l1ChainId, to: getAddress(p.l1Token), data: encodeFunctionData({ abi: BRIDGE_ERC20_ABI, functionName: 'approve', args: [getAddress(p.gateway), p.amount] }), value: 0n };
}

/** ArbRetryableTx.redeem(ticketId) on the child chain: anyone may call it while the ticket exists. */
export function buildRedeem(l2ChainId: number, ticketId: Hex): BuiltCall {
  need(l2ChainId);
  if (!/^0x[0-9a-fA-F]{64}$/.test(ticketId)) throw new Error('ticket id must be 32 bytes');
  return { chainId: l2ChainId, to: getAddress(ARB_RETRYABLE_TX), data: encodeFunctionData({ abi: ARB_RETRYABLE_TX_ABI, functionName: 'redeem', args: [ticketId] }), value: 0n };
}

/** Outbox.executeTransaction on the parent chain from an L2ToL1Tx event and its proof. */
export function buildOutboxExecute(l2ChainId: number, m: L2ToL1Message, proof: readonly Hex[]): BuiltCall {
  const d = need(l2ChainId);
  return {
    chainId: d.l1ChainId,
    to: getAddress(d.l1.outbox),
    data: encodeFunctionData({ abi: OUTBOX_ABI, functionName: 'executeTransaction', args: [[...proof], m.position, m.caller, m.destination, m.arbBlockNum, m.ethBlockNum, m.timestamp, m.callvalue, m.data] }),
    value: 0n,
  };
}

// ------------------------------------------------------------------------------------------------ log parsing
export interface L2ToL1Message {
  caller: Addr;
  destination: Addr;
  /** Outbox item hash (uint256 in the event). */
  hash: bigint;
  /** Leaf index in the send Merkle tree = Outbox `index`. */
  position: bigint;
  arbBlockNum: bigint;
  ethBlockNum: bigint;
  timestamp: bigint;
  callvalue: bigint;
  data: Hex;
}

type RawLog = { address: string; topics: readonly Hex[] | Hex[]; data: Hex };

/** L2ToL1Tx events emitted by ArbSys in a child-chain receipt. */
export function parseL2ToL1Messages(logs: readonly RawLog[]): L2ToL1Message[] {
  const out: L2ToL1Message[] = [];
  for (const l of logs) {
    if (l.address.toLowerCase() !== ARBSYS_PRECOMPILE) continue;
    try {
      const e = decodeEventLog({ abi: ARBSYS_EVENTS_ABI, topics: l.topics as [Hex, ...Hex[]], data: l.data });
      if (e.eventName !== 'L2ToL1Tx') continue;
      const a = e.args;
      out.push({ caller: getAddress(a.caller), destination: getAddress(a.destination), hash: a.hash, position: a.position, arbBlockNum: a.arbBlockNum, ethBlockNum: a.ethBlockNum, timestamp: a.timestamp, callvalue: a.callvalue, data: a.data });
    } catch {
      /* not this event */
    }
  }
  return out;
}

/** A withdrawal sent through Omega's official-bridge contract (OmegaCanonicalWithdrawFeeWrapper). */
export interface OmegaWithdrawalAmounts {
  wrapper: Addr;
  from: Addr;
  l1Recipient: Addr;
  /** Zero address = ETH. */
  l1Token: Addr;
  l2Token: Addr;
  /** What the user sent, before the Omega fee. */
  grossAmount: bigint;
  /** What actually crosses to the parent chain (gross minus the Omega fee). */
  bridgedAmount: bigint;
  omegaFee: bigint;
}

const OMEGA_WITHDRAW_EVENT_ABI = parseAbi(['event CanonicalWithdrawalViaOmega(address indexed from, address indexed l1Recipient, address indexed l1Token, address l2Token, uint256 grossAmount, uint256 bridgedAmount)']);

/**
 * CanonicalWithdrawalViaOmega emitted by the deployed Omega wrapper in a child-chain receipt (null when the withdrawal
 * did not go through Omega, or the wrapper is not deployed). Only the wrapper from the deployments file is trusted.
 */
export function parseOmegaWithdrawal(logs: readonly RawLog[], wrapper: string | undefined): OmegaWithdrawalAmounts | null {
  if (!wrapper) return null;
  for (const l of logs) {
    if (l.address.toLowerCase() !== wrapper.toLowerCase()) continue;
    try {
      const e = decodeEventLog({ abi: OMEGA_WITHDRAW_EVENT_ABI, topics: l.topics as [Hex, ...Hex[]], data: l.data });
      const a = e.args;
      if (a.bridgedAmount > a.grossAmount) continue;
      return { wrapper: wrapper.toLowerCase() as Addr, from: getAddress(a.from), l1Recipient: getAddress(a.l1Recipient), l1Token: getAddress(a.l1Token), l2Token: getAddress(a.l2Token), grossAmount: a.grossAmount, bridgedAmount: a.bridgedAmount, omegaFee: a.grossAmount - a.bridgedAmount };
    } catch {
      /* not this event */
    }
  }
  return null;
}

export interface DelayedMessage {
  messageNumber: bigint;
  kind: number;
  /** Sender as recorded by the Bridge (already aliased for retryables and deposits). */
  sender: Addr;
  baseFeeL1: bigint;
  timestamp: bigint;
  inbox: Addr;
  /** InboxMessageDelivered payload. */
  data: Hex;
}

/** Pair Bridge.MessageDelivered with Inbox.InboxMessageDelivered in a parent-chain receipt (same message number). */
export function parseDelayedMessages(d: CanonicalBridgeDeployment, logs: readonly RawLog[]): DelayedMessage[] {
  const bridgeEv = new Map<bigint, { kind: number; sender: Addr; baseFeeL1: bigint; timestamp: bigint; inbox: Addr }>();
  const inboxEv = new Map<bigint, Hex>();
  for (const l of logs) {
    const a = l.address.toLowerCase();
    try {
      if (a === d.l1.bridge.toLowerCase()) {
        const e = decodeEventLog({ abi: BRIDGE_ABI, topics: l.topics as [Hex, ...Hex[]], data: l.data });
        if (e.eventName === 'MessageDelivered') bridgeEv.set(e.args.messageIndex, { kind: e.args.kind, sender: getAddress(e.args.sender), baseFeeL1: e.args.baseFeeL1, timestamp: e.args.timestamp, inbox: getAddress(e.args.inbox) });
      } else if (a === d.l1.inbox.toLowerCase()) {
        const e = decodeEventLog({ abi: INBOX_ABI, topics: l.topics as [Hex, ...Hex[]], data: l.data });
        if (e.eventName === 'InboxMessageDelivered') inboxEv.set(e.args.messageNum, e.args.data);
      }
    } catch {
      /* other event */
    }
  }
  const out: DelayedMessage[] = [];
  for (const [n, b] of bridgeEv) {
    const data = inboxEv.get(n);
    if (data === undefined || b.inbox.toLowerCase() !== d.l1.inbox.toLowerCase()) continue;
    out.push({ messageNumber: n, ...b, data });
  }
  return out.sort((x, y) => (x.messageNumber < y.messageNumber ? -1 : 1));
}

// ------------------------------------------------------------------------------------------------ reads
async function rawCall(rc: ReadClient, to: Addr, data: Hex, blockTag?: 'latest'): Promise<Hex> {
  const r = await rc.client.call({ to, data, ...(blockTag ? { blockTag } : {}) });
  return (r.data ?? '0x') as Hex;
}

/** Latest confirmed send state: the Outbox's newest SendRootUpdated and the L2 block it commits to. */
export interface ConfirmedSendState {
  sendRoot: Hex;
  l2BlockHash: Hex;
  l2BlockNumber: bigint;
  /** Number of L2→L1 messages covered by the confirmed root: leaves < sendCount are claimable. */
  sendCount: bigint;
  /** Parent-chain block of the SendRootUpdated log. */
  l1Block: bigint;
}

/**
 * Find the latest confirmed send root. BoLD calls Outbox.updateSendRoot on every assertion confirmation, so the newest
 * SendRootUpdated log names the L2 block hash of the latest confirmed assertion. Scans backwards in small windows
 * (public RPCs refuse wide or archival log ranges). The L2 block header carries `sendCount` (Arbitrum field).
 */
export async function readLatestConfirmedSend(l1: ReadClient, l2: ReadClient, d: CanonicalBridgeDeployment, opts: { window?: bigint; maxWindows?: number } = {}): Promise<ConfirmedSendState | null> {
  const window = opts.window ?? 2_000n;
  const maxWindows = opts.maxWindows ?? 12;
  const latest = await l1.client.getBlockNumber();
  let to = latest;
  for (let i = 0; i < maxWindows && to > 0n; i++) {
    const from = to > window ? to - window + 1n : 0n;
    const logs = await l1.client.getLogs({ address: getAddress(d.l1.outbox), event: OUTBOX_ABI[4], fromBlock: from, toBlock: to });
    const last = logs[logs.length - 1];
    if (last && last.args.outputRoot && last.args.l2BlockHash) {
      const blk = (await l2.client.request({ method: 'eth_getBlockByHash' as never, params: [last.args.l2BlockHash, false] as never })) as { number?: Hex; sendCount?: Hex } | null;
      if (!blk?.number || !blk.sendCount) throw new Error('L2 RPC did not return the confirmed block or its sendCount');
      return { sendRoot: last.args.outputRoot, l2BlockHash: last.args.l2BlockHash, l2BlockNumber: BigInt(blk.number), sendCount: BigInt(blk.sendCount), l1Block: last.blockNumber ?? to };
    }
    to = from - 1n;
  }
  return null;
}

export async function readIsSpent(l1: ReadClient, d: CanonicalBridgeDeployment, index: bigint): Promise<boolean> {
  return rc_read(l1, d.l1.outbox, OUTBOX_ABI, 'isSpent', [index]) as Promise<boolean>;
}

async function rc_read(rc: ReadClient, address: Addr, abi: readonly unknown[], functionName: string, args: readonly unknown[]): Promise<unknown> {
  return rc.client.readContract({ address: getAddress(address), abi: abi as never, functionName: functionName as never, args: args as never });
}

export interface OutboxProof {
  send: Hex;
  root: Hex;
  proof: Hex[];
}

/** NodeInterface.constructOutboxProof(size, leaf), executed with eth_call on the child chain. */
export async function constructOutboxProof(l2: ReadClient, size: bigint, leaf: bigint): Promise<OutboxProof> {
  const data = encodeFunctionData({ abi: NODE_INTERFACE_ABI, functionName: 'constructOutboxProof', args: [size, leaf] });
  const ret = await rawCall(l2, NODE_INTERFACE, data);
  const [send, root, proof] = decodeFunctionResult({ abi: NODE_INTERFACE_ABI, functionName: 'constructOutboxProof', data: ret }) as readonly [Hex, Hex, readonly Hex[]];
  return { send, root, proof: [...proof] };
}

export type WithdrawalClaimState =
  | { kind: 'not_found' }
  | { kind: 'pending' }
  | { kind: 'reverted' }
  | { kind: 'no_withdrawal' }
  /** Not yet covered by a confirmed assertion. `etaL1Block` is an estimate (ethBlockNum + confirm period). */
  | { kind: 'waiting'; message: L2ToL1Message; confirmed: ConfirmedSendState | null; etaL1Block: bigint; l1Latest: bigint; etaSeconds: number }
  | { kind: 'claimable'; message: L2ToL1Message; confirmed: ConfirmedSendState; proof: OutboxProof; call: BuiltCall }
  | { kind: 'claimed'; message: L2ToL1Message };

export interface WithdrawalClaimObservation {
  l2TxHash: Hex;
  l2Block?: bigint;
  l2Timestamp?: bigint;
  messages: L2ToL1Message[];
  /** One state per L2ToL1Tx in the transaction (usually one). */
  states: WithdrawalClaimState[];
  /** Set when the withdrawal went through Omega's official-bridge contract: what was sent vs what crosses. */
  viaOmega?: OmegaWithdrawalAmounts;
  observedAt: number;
  providers: { l1: string; l2: string };
}

/**
 * Everything needed to show and claim a withdrawal, from chain reads only. For a confirmed message the proof is checked
 * locally (send == item hash, root recomputed) and against the Outbox (`roots(root)` non-zero) before a claim call is
 * offered; a mismatch throws rather than offering a transaction that would revert.
 */
export async function observeWithdrawalClaim(l1: ReadClient, l2: ReadClient, l2ChainId: number, l2TxHash: Hex, nowMs = Date.now()): Promise<WithdrawalClaimObservation> {
  const d = need(l2ChainId);
  const base = { l2TxHash, messages: [] as L2ToL1Message[], observedAt: nowMs, providers: { l1: l1.provider, l2: l2.provider } };
  const receipt = await l2.client.getTransactionReceipt({ hash: l2TxHash }).catch(() => undefined);
  if (!receipt) {
    const tx = await l2.client.getTransaction({ hash: l2TxHash }).catch(() => undefined);
    return { ...base, states: [{ kind: tx ? 'pending' : 'not_found' }] };
  }
  if (receipt.status === 'reverted') return { ...base, l2Block: receipt.blockNumber, states: [{ kind: 'reverted' }] };
  const messages = parseL2ToL1Messages(receipt.logs as unknown as RawLog[]);
  if (messages.length === 0) return { ...base, l2Block: receipt.blockNumber, states: [{ kind: 'no_withdrawal' }] };
  const viaOmega = parseOmegaWithdrawal(receipt.logs as unknown as RawLog[], omegaDeployment(l2ChainId, 'canonicalWithdrawFeeWrapper'));
  if (viaOmega) Object.assign(base, { viaOmega });
  const [confirmed, l1Latest] = await Promise.all([readLatestConfirmedSend(l1, l2, d), l1.client.getBlockNumber()]);
  const states: WithdrawalClaimState[] = [];
  for (const m of messages) {
    if (await readIsSpent(l1, d, m.position)) {
      states.push({ kind: 'claimed', message: m });
      continue;
    }
    if (!confirmed || m.position >= confirmed.sendCount) {
      const etaL1Block = m.ethBlockNum + d.confirmPeriodBlocks;
      const etaSeconds = etaL1Block > l1Latest ? Number(etaL1Block - l1Latest) * L1_BLOCK_SECONDS : 0;
      states.push({ kind: 'waiting', message: m, confirmed, etaL1Block, l1Latest, etaSeconds });
      continue;
    }
    const proof = await constructOutboxProof(l2, confirmed.sendCount, m.position);
    const item = outboxItemHash(m);
    if (proof.send.toLowerCase() !== item.toLowerCase() || BigInt(item) !== m.hash) throw new Error('outbox proof leaf does not match the withdrawal event');
    if (outboxMerkleRoot(proof.proof, m.position, item).toLowerCase() !== proof.root.toLowerCase()) throw new Error('outbox proof does not fold to its root');
    const known = (await rc_read(l1, d.l1.outbox, OUTBOX_ABI, 'roots', [proof.root])) as Hex;
    if (/^0x0{64}$/.test(known)) throw new Error('the Outbox does not know this send root yet');
    states.push({ kind: 'claimable', message: m, confirmed, proof, call: buildOutboxExecute(l2ChainId, m, proof.proof) });
  }
  const blk = await l2.client.getBlock({ blockNumber: receipt.blockNumber }).catch(() => undefined);
  return { ...base, l2Block: receipt.blockNumber, ...(blk ? { l2Timestamp: blk.timestamp } : {}), messages, states };
}

// ---- deposits ----
export interface Erc20DepositQuote {
  l1Token: Addr;
  l2Token: Addr;
  gateway: Addr;
  l2Gateway: Addr;
  gatewayKind: 'erc20' | 'custom' | 'weth';
  outboundCalldata: Hex;
  fees: RetryableFees;
  /** ETH the router call carries (fees only; the token amount moves by transferFrom). */
  value: bigint;
  /** Raw, unbuffered estimates. */
  raw: { submissionFee: bigint; gasLimit: bigint; l2GasPrice: bigint; l1BaseFee: bigint };
  allowance: bigint;
  l1Block: bigint;
  observedAt: number;
  providers: { l1: string; l2: string };
}

/** Buffers (as the Arbitrum SDK defaults): submission fee +300%, L2 fee per gas +500%, gas limit +20%. Excess is refunded on L2. */
export const RETRYABLE_BUFFERS = { submissionPct: 300n, feePerGasPct: 500n, gasLimitPct: 20n } as const;
const up = (v: bigint, pct: bigint) => v + (v * pct) / 100n;

/**
 * Quote an ERC-20 deposit: gateway (must be a verified canonical gateway), L2 token address, the exact L2 calldata
 * the gateway will send, the submission fee for its length (Inbox.calculateRetryableSubmissionFee at the current L1
 * base fee) and the L2 gas limit (NodeInterface.estimateRetryableTicket via eth_estimateGas). Read-only.
 */
export async function quoteErc20Deposit(l1: ReadClient, l2: ReadClient, l2ChainId: number, p: { l1Token: Addr; from: Addr; to: Addr; amount: bigint }): Promise<Erc20DepositQuote> {
  const d = need(l2ChainId);
  const l1Block = await l1.client.getBlock({ blockTag: 'latest' });
  const bn = l1Block.number!;
  const gateway = getAddress((await rc_read(l1, d.l1.gatewayRouter, L1_GATEWAY_ROUTER_ABI, 'getGateway', [getAddress(p.l1Token)])) as Addr);
  const pair = verifiedGatewayPairs(d).find((g) => g.l1.toLowerCase() === gateway.toLowerCase());
  if (!pair) throw new Error(`token is routed to gateway ${gateway}, which is not a verified canonical gateway; Omega will not build this deposit`);
  const [l2Token, outboundCalldata, allowance] = await Promise.all([
    rc_read(l1, d.l1.gatewayRouter, L1_GATEWAY_ROUTER_ABI, 'calculateL2TokenAddress', [getAddress(p.l1Token)]) as Promise<Addr>,
    rc_read(l1, gateway, L1_GATEWAY_ABI, 'getOutboundCalldata', [getAddress(p.l1Token), getAddress(p.from), getAddress(p.to), p.amount, '0x']) as Promise<Hex>,
    rc_read(l1, p.l1Token, BRIDGE_ERC20_ABI, 'allowance', [getAddress(p.from), gateway]) as Promise<bigint>,
  ]);
  const l1BaseFee = l1Block.baseFeePerGas ?? 0n;
  if (l1BaseFee === 0n) throw new Error('parent chain base fee unavailable');
  const dataLen = BigInt((outboundCalldata.length - 2) / 2);
  const submissionFee = (await rc_read(l1, d.l1.inbox, INBOX_ABI, 'calculateRetryableSubmissionFee', [dataLen, l1BaseFee])) as bigint;
  const l2CallValue = pair.kind === 'weth' ? p.amount : 0n;
  const est = encodeFunctionData({ abi: NODE_INTERFACE_ABI, functionName: 'estimateRetryableTicket', args: [applyL1ToL2Alias(gateway), 10n ** 18n + l2CallValue, pair.l2, l2CallValue, getAddress(p.to), getAddress(p.from), outboundCalldata] });
  const [gasLimit, l2GasPrice] = await Promise.all([l2.client.estimateGas({ to: NODE_INTERFACE, data: est }), l2.client.getGasPrice()]);
  const fees: RetryableFees = { maxSubmissionCost: up(submissionFee, RETRYABLE_BUFFERS.submissionPct), gasLimit: up(gasLimit, RETRYABLE_BUFFERS.gasLimitPct), maxFeePerGas: up(l2GasPrice, RETRYABLE_BUFFERS.feePerGasPct) };
  if (fees.maxFeePerGas <= 1n) fees.maxFeePerGas = 2n;
  return { l1Token: getAddress(p.l1Token), l2Token: getAddress(l2Token), gateway, l2Gateway: pair.l2, gatewayKind: pair.kind, outboundCalldata, fees, value: retryableValue(fees), raw: { submissionFee, gasLimit, l2GasPrice, l1BaseFee }, allowance, l1Block: bn, observedAt: Date.now(), providers: { l1: l1.provider, l2: l2.provider } };
}

/** Whether the parent-chain account has code (smart account or EIP-7702 delegation): depositEth would credit an aliased L2 address. */
export async function parentAccountHasCode(l1: ReadClient, account: Addr): Promise<boolean> {
  const code = await l1.client.getCode({ address: getAddress(account) });
  return !!code && code !== '0x';
}

export type RetryableState =
  /** Ticket creation not yet seen on L2 (normally ~10 min after the L1 transaction). */
  | 'not_yet_created'
  | 'creation_failed'
  | 'redeemed'
  /** Ticket exists and was not (successfully) redeemed: the user can redeem it. */
  | 'redeem_needed'
  /** Ticket no longer exists and no successful redeem was found in the scanned range. */
  | 'expired_or_unknown';

export type DepositItem =
  | { kind: 'eth'; message: DelayedMessage; to: Addr; value: bigint; l2TxHash: Hex; credited: boolean | null; l2Block?: bigint }
  | { kind: 'retryable'; message: DelayedMessage; params: RetryableParams; ticketId: Hex; state: RetryableState; autoRedeemTx?: Hex; successfulRedeemTx?: Hex; timeout?: bigint; redeemCall?: BuiltCall; l2Block?: bigint };

export interface DepositObservation {
  l1TxHash: Hex;
  status: 'not_found' | 'pending' | 'reverted' | 'no_messages' | 'ok';
  l1Block?: bigint;
  items: DepositItem[];
  observedAt: number;
  providers: { l1: string; l2: string };
}

/**
 * Track a deposit from its Ethereum transaction: find the delayed messages, compute the L2 transaction / ticket id
 * and read their state on L2. For a ticket whose auto-redeem failed (or never ran) and that still exists, the manual
 * ArbRetryableTx.redeem call is returned for the user to sign.
 */
export async function observeDeposit(l1: ReadClient, l2: ReadClient, l2ChainId: number, l1TxHash: Hex, opts: { nowMs?: number; redeemScanBlocks?: bigint } = {}): Promise<DepositObservation> {
  const d = need(l2ChainId);
  const base = { l1TxHash, items: [] as DepositItem[], observedAt: opts.nowMs ?? Date.now(), providers: { l1: l1.provider, l2: l2.provider } };
  const receipt = await l1.client.getTransactionReceipt({ hash: l1TxHash }).catch(() => undefined);
  if (!receipt) {
    const tx = await l1.client.getTransaction({ hash: l1TxHash }).catch(() => undefined);
    return { ...base, status: tx ? 'pending' : 'not_found' };
  }
  if (receipt.status === 'reverted') return { ...base, status: 'reverted', l1Block: receipt.blockNumber };
  const msgs = parseDelayedMessages(d, receipt.logs as unknown as RawLog[]);
  if (msgs.length === 0) return { ...base, status: 'no_messages', l1Block: receipt.blockNumber };
  const items: DepositItem[] = [];
  for (const m of msgs) {
    if (m.kind === L1_MESSAGE_KIND.ethDeposit) {
      const to = getAddress(sliceHex(m.data, 0, 20));
      const value = BigInt(sliceHex(m.data, 20, 52));
      const l2TxHash = ethDepositTxHash({ l2ChainId, messageNumber: m.messageNumber, from: m.sender, to, value });
      const r = await l2.client.getTransactionReceipt({ hash: l2TxHash }).catch(() => undefined);
      items.push({ kind: 'eth', message: m, to, value, l2TxHash, credited: r ? r.status === 'success' : null, ...(r ? { l2Block: r.blockNumber } : {}) });
    } else if (m.kind === L1_MESSAGE_KIND.submitRetryableTx) {
      const params = parseRetryableMessageData(m.data);
      const ticketId = retryableTicketId({ l2ChainId, messageNumber: m.messageNumber, from: m.sender, l1BaseFee: m.baseFeeL1, ...params });
      items.push(await readRetryable(l2, l2ChainId, m, params, ticketId, opts.redeemScanBlocks));
    }
  }
  return { ...base, status: 'ok', l1Block: receipt.blockNumber, items };
}

async function readRetryable(l2: ReadClient, l2ChainId: number, message: DelayedMessage, params: RetryableParams, ticketId: Hex, scanBlocks = 2_000_000n): Promise<DepositItem> {
  const base = { kind: 'retryable' as const, message, params, ticketId };
  const created = await l2.client.getTransactionReceipt({ hash: ticketId }).catch(() => undefined);
  if (!created) return { ...base, state: 'not_yet_created' };
  if (created.status !== 'success') return { ...base, state: 'creation_failed', l2Block: created.blockNumber };
  const redeems: Hex[] = [];
  const collect = (logs: readonly RawLog[]) => {
    for (const l of logs) {
      if (l.address.toLowerCase() !== ARB_RETRYABLE_TX.toLowerCase()) continue;
      try {
        const e = decodeEventLog({ abi: ARB_RETRYABLE_TX_ABI, topics: l.topics as [Hex, ...Hex[]], data: l.data });
        if (e.eventName === 'RedeemScheduled' && e.args.ticketId.toLowerCase() === ticketId.toLowerCase()) redeems.push(e.args.retryTxHash);
      } catch {
        /* other event */
      }
    }
  };
  collect(created.logs as unknown as RawLog[]);
  const autoRedeemTx = redeems[0];
  const succeeded = async (h: Hex) => (await l2.client.getTransactionReceipt({ hash: h }).catch(() => undefined))?.status === 'success';
  if (autoRedeemTx && (await succeeded(autoRedeemTx))) return { ...base, state: 'redeemed', autoRedeemTx, successfulRedeemTx: autoRedeemTx, l2Block: created.blockNumber };
  // Auto-redeem failed or did not run. Later manual redeems emit RedeemScheduled in their own transactions.
  const timeout = await l2.client
    .readContract({ address: ARB_RETRYABLE_TX, abi: ARB_RETRYABLE_TX_ABI, functionName: 'getTimeout', args: [ticketId] })
    .catch(() => undefined);
  if (timeout !== undefined) {
    return { ...base, state: 'redeem_needed', ...(autoRedeemTx ? { autoRedeemTx } : {}), timeout, redeemCall: buildRedeem(l2ChainId, ticketId), l2Block: created.blockNumber };
  }
  const latest = await l2.client.getBlockNumber();
  const toBlock = created.blockNumber + scanBlocks < latest ? created.blockNumber + scanBlocks : latest;
  const later = await l2.client.getLogs({ address: ARB_RETRYABLE_TX, event: ARB_RETRYABLE_TX_ABI[4], args: { ticketId }, fromBlock: created.blockNumber, toBlock }).catch(() => []);
  for (const l of later) {
    const h = l.args.retryTxHash;
    if (h && h !== autoRedeemTx && (await succeeded(h))) return { ...base, state: 'redeemed', ...(autoRedeemTx ? { autoRedeemTx } : {}), successfulRedeemTx: h, l2Block: created.blockNumber };
  }
  return { ...base, state: 'expired_or_unknown', ...(autoRedeemTx ? { autoRedeemTx } : {}), l2Block: created.blockNumber };
}

// ------------------------------------------------------------------------------------------------ live verification
export interface VerificationCheck {
  label: string;
  ok: boolean;
  detail: string;
}

/**
 * Re-run the address verification read-only (used by the live test and available to UIs that want to re-check).
 * Never signs or sends.
 */
export async function verifyCanonicalBridgeDeployment(l1: ReadClient, l2: ReadClient, d: CanonicalBridgeDeployment): Promise<VerificationCheck[]> {
  const checks: VerificationCheck[] = [];
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const push = (label: string, ok: boolean, detail: string) => checks.push({ label, ok, detail });
  const r = (rc: ReadClient, address: Addr, abi: readonly unknown[], fn: string, args: readonly unknown[] = []) => rc_read(rc, address, abi, fn, args);
  push('parent chain id', (await l1.client.getChainId()) === d.l1ChainId, `eth_chainId on ${l1.provider}`);
  push('child chain id', (await l2.client.getChainId()) === d.l2ChainId, `eth_chainId on ${l2.provider}`);
  for (const [k, a] of Object.entries(d.l1)) {
    const code = await l1.client.getCode({ address: getAddress(a) });
    push(`L1 ${k} has code`, !!code && code !== '0x', `${a} ${code ? (code.length - 2) / 2 : 0} bytes`);
  }
  for (const [k, a] of Object.entries(d.l2)) {
    const code = await l2.client.getCode({ address: getAddress(a) });
    push(`L2 ${k} has code`, !!code && code !== '0x', `${a} ${code ? (code.length - 2) / 2 : 0} bytes`);
  }
  push('Rollup.chainId()', (await r(l1, d.l1.rollup, ROLLUP_ABI, 'chainId')) === BigInt(d.l2ChainId), String(d.l2ChainId));
  for (const [fn, want] of [['bridge', d.l1.bridge], ['inbox', d.l1.inbox], ['outbox', d.l1.outbox], ['sequencerInbox', d.l1.sequencerInbox]] as const) {
    const got = (await r(l1, d.l1.rollup, ROLLUP_ABI, fn)) as string;
    push(`Rollup.${fn}()`, eq(got, want), got);
  }
  push('Rollup.confirmPeriodBlocks()', (await r(l1, d.l1.rollup, ROLLUP_ABI, 'confirmPeriodBlocks')) === d.confirmPeriodBlocks, d.confirmPeriodBlocks.toString());
  push('Bridge.rollup()', eq((await r(l1, d.l1.bridge, BRIDGE_ABI, 'rollup')) as string, d.l1.rollup), d.l1.rollup);
  push('Bridge.allowedDelayedInboxes(Inbox)', (await r(l1, d.l1.bridge, BRIDGE_ABI, 'allowedDelayedInboxes', [d.l1.inbox])) === true, d.l1.inbox);
  push('Bridge.allowedOutboxes(Outbox)', (await r(l1, d.l1.bridge, BRIDGE_ABI, 'allowedOutboxes', [d.l1.outbox])) === true, d.l1.outbox);
  const nativeToken = await l1.client.call({ to: getAddress(d.l1.bridge), data: '0xe1758bd8' }).then(() => 'answered', () => 'reverted');
  push('Bridge.nativeToken() absent (ETH gas token)', nativeToken === 'reverted', nativeToken);
  push('Inbox.bridge()', eq((await r(l1, d.l1.inbox, INBOX_ABI, 'bridge')) as string, d.l1.bridge), d.l1.bridge);
  push('Outbox.isSpent readable', typeof (await r(l1, d.l1.outbox, OUTBOX_ABI, 'isSpent', [0n])) === 'boolean', 'isSpent(0)');
  push('L1 router.counterpartGateway() = L2 router', eq((await r(l1, d.l1.gatewayRouter, L1_GATEWAY_ROUTER_ABI, 'counterpartGateway')) as string, d.l2.gatewayRouter), d.l2.gatewayRouter);
  push('L1 router.inbox()', eq((await r(l1, d.l1.gatewayRouter, L1_GATEWAY_ROUTER_ABI, 'inbox')) as string, d.l1.inbox), d.l1.inbox);
  push('L1 router.defaultGateway()', eq((await r(l1, d.l1.gatewayRouter, L1_GATEWAY_ROUTER_ABI, 'defaultGateway')) as string, d.l1.erc20Gateway), d.l1.erc20Gateway);
  push('L1 router.getGateway(WETH)', eq((await r(l1, d.l1.gatewayRouter, L1_GATEWAY_ROUTER_ABI, 'getGateway', [d.l1.weth])) as string, d.l1.wethGateway), d.l1.wethGateway);
  push('L1 router.calculateL2TokenAddress(WETH)', eq((await r(l1, d.l1.gatewayRouter, L1_GATEWAY_ROUTER_ABI, 'calculateL2TokenAddress', [d.l1.weth])) as string, d.l2.weth), d.l2.weth);
  for (const g of verifiedGatewayPairs(d)) {
    push(`L1 ${g.kind} gateway.counterpartGateway()`, eq((await r(l1, g.l1, L1_GATEWAY_ABI, 'counterpartGateway')) as string, g.l2), g.l2);
    push(`L1 ${g.kind} gateway.router()`, eq((await r(l1, g.l1, L1_GATEWAY_ABI, 'router')) as string, d.l1.gatewayRouter), d.l1.gatewayRouter);
    push(`L1 ${g.kind} gateway.inbox()`, eq((await r(l1, g.l1, L1_GATEWAY_ABI, 'inbox')) as string, d.l1.inbox), d.l1.inbox);
    push(`L2 ${g.kind} gateway.counterpartGateway()`, eq((await r(l2, g.l2, L1_GATEWAY_ABI, 'counterpartGateway')) as string, g.l1), g.l1);
    push(`L2 ${g.kind} gateway.router()`, eq((await r(l2, g.l2, L1_GATEWAY_ABI, 'router')) as string, d.l2.gatewayRouter), d.l2.gatewayRouter);
  }
  push('L2 router.counterpartGateway() = L1 router', eq((await r(l2, d.l2.gatewayRouter, L1_GATEWAY_ROUTER_ABI, 'counterpartGateway')) as string, d.l1.gatewayRouter), d.l1.gatewayRouter);
  push('ArbSys.arbChainID()', (await r(l2, ARBSYS_PRECOMPILE, ARBSYS_EVENTS_ABI, 'arbChainID')) === BigInt(d.l2ChainId), String(d.l2ChainId));
  push('ArbRetryableTx.getLifetime()', (await r(l2, ARB_RETRYABLE_TX, ARB_RETRYABLE_TX_ABI, 'getLifetime')) === d.retryableLifetimeSeconds, d.retryableLifetimeSeconds.toString());
  return checks;
}

/** Decode helper for UIs: the `(maxSubmissionCost, extraData)` tuple inside an outboundTransfer `_data`. */
export function decodeOutboundData(data: Hex): { maxSubmissionCost: bigint; extraData: Hex } {
  const [maxSubmissionCost, extraData] = decodeAbiParameters([{ type: 'uint256' }, { type: 'bytes' }], data);
  return { maxSubmissionCost, extraData };
}
