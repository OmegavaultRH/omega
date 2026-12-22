/**
 * Omega agent wallets (contracts/src/agents, docs/agents/agent-wallets.md): an account an agent operates within caps its
 * owner set on chain. Shared by the web app (owner side: list, create, manage) and the MCP server (agent side): the ABIs,
 * the default policy for a chain, reading a wallet, the wallet's own call check (locally), owner transaction builders
 * and plain-words descriptions. Browser-safe: pure builders and reads; nothing here signs, sends or touches a key.
 * Chain-agnostic: Robinhood Chain (4663), Base (8453) and the next remote chains (Arbitrum One 42161, OP Mainnet 10,
 * Ethereum 1; remoteChains.ts). A chain is usable once its factory is in its deployments file (agentWalletFactory /
 * agentWalletFactoryV2 below); until then every tool says the factory is not deployed there yet.
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  isAddress,
  keccak256,
  parseAbi,
  parseAbiItem,
  toFunctionSelector,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { formatUnits, parseUnits } from '@omega/domain';
import { omegaDeployment } from './deployments.ts';
import { feeWrapperDeployment } from './feeWrappers.ts';
import { REMOTE_CHAINS } from './remoteChains.ts';
import { TX_GAS_CAP } from './stagedVault.ts';
import { universalAdapterFor } from './universalSwapLive.ts';
import { ACROSS_SPOKE_POOLS, BRIDGE_TOKENS, PARTNER_MAX_FEE_BPS } from './across.ts';
import { AGENT_PROPOSAL_MAX_TTL_SECONDS, AGENT_PROPOSAL_STATUS, AGENT_WALLET_V2_ABI, AGENT_WALLET_V2_CHECK, AGENT_WALLET_V2_ERRORS_ABI, agentWalletFactoryV2, agentWalletV2DefaultRules, type AgentWalletV2Check } from './agentWalletV2.ts';

export class AgentWalletError extends Error {}

/**
 * Chains agent wallets know: Robinhood Chain and every remote chain (Base, Arbitrum One, OP Mainnet, Ethereum). Knowing a
 * chain offers nothing by itself: creating, reading as an Omega wallet and paying all need the chain's factory in its
 * deployments file (agentWalletFactory / agentWalletFactoryV2), so a chain whose record is still empty is refused with
 * "not deployed on <name> yet".
 */
export const AGENT_CHAINS: Readonly<Record<number, { name: string; defaultRpc: string }>> = {
  4663: { name: 'Robinhood Chain', defaultRpc: 'https://rpc.mainnet.chain.robinhood.com' },
  ...Object.fromEntries(REMOTE_CHAINS.map((c) => [c.chainId, { name: c.name, defaultRpc: c.rpc }])),
};

/** `Robinhood Chain (4663), Base (8453), …`: the chains agent wallets know, for messages. */
export const agentChainList = (): string => Object.entries(AGENT_CHAINS).map(([id, x]) => `${x.name} (${id})`).join(', ');

/** Chains where an Omega agent wallet factory (v1 or v2) is in the deployments file. */
export function agentChainsDeployed(): number[] {
  return Object.keys(AGENT_CHAINS).map(Number).filter((id) => !!agentWalletFactory(id) || !!omegaDeployment(id, 'agentWalletFactoryV2'));
}

/**
 * The block that created the agent wallet factory on each chain (contracts/deployments/<chainId>/agentwallet.json): no
 * agent wallet can be older, so a search for an owner's wallets starts here.
 */
export const AGENT_FACTORY_DEPLOY_BLOCK: Readonly<Record<number, bigint>> = { 4663: 143_437_179n, 8453: 73_389_600n };

export const AGENT_WALLET_ABI = parseAbi([
  'struct Call { address target; uint256 value; bytes data; }',
  'struct Rule { address target; bytes4 selector; uint8 check; bool inTuple; uint8 arg; uint8 field; }',
  'function execute(Call[] calls) returns (bytes[] results)',
  'function owner() view returns (address)',
  'function pendingOwner() view returns (address)',
  'function paused() view returns (bool)',
  'function policyNonce() view returns (uint64)',
  'function agents() view returns (address[] a, uint64[] validUntil)',
  'function isActiveAgent(address) view returns (bool)',
  'function cappedAssets() view returns (address[])',
  'function cap(address asset) view returns (uint128 perTx, uint128 perPeriod, uint32 period, uint64 windowStart, uint128 spent)',
  'function remaining(address asset) view returns (uint256 perTx, uint256 inWindow, uint64 resetsAt)',
  'function rules() view returns (Rule[])',
  'function spenders() view returns (address[])',
  'function recipients() view returns (address[])',
  'function setAgent(address agent, uint64 validUntil)',
  'function revokeAgent(address agent)',
  'function setCap(address asset, uint128 perTx, uint128 perPeriod, uint32 period)',
  'function removeCap(address asset)',
  'function resetWindow(address asset)',
  'function setRule(Rule r)',
  'function removeRule(address target, bytes4 selector)',
  'function setSpender(address spender, bool allowed)',
  'function setRecipient(address recipient, bool allowed)',
  'function setPaused(bool p)',
  'function withdraw(address asset, address to, uint256 amount)',
  'error NotOwner()',
  'error NotAgent(address caller)',
  'error AgentExpired(address agent, uint64 validUntil)',
  'error WalletPaused()',
  'error Reentrancy()',
  'error BadCallCount(uint256 n)',
  'error SelfCall()',
  'error CallNotAllowed(uint256 index, address target, bytes4 selector)',
  'error SpenderNotAllowed(uint256 index, address spender)',
  'error RecipientNotAllowed(uint256 index, address recipient)',
  'error AssetNotCapped(uint256 index, address asset)',
  'error BadCalldata(uint256 index)',
  'error ValueNotAllowed(uint256 index)',
  'error CallFailed(uint256 index, bytes reason)',
  'error AllowanceLeft(address token, address spender, uint256 allowance)',
  'error OverTxCap(address asset, uint256 amount, uint256 perTx)',
  'error OverPeriodCap(address asset, uint256 amount, uint256 remaining)',
  'error BalanceReadFailed(address asset)',
  'error TooMany()',
  'error BadConfig()',
  'error TransferFailed(address asset)',
]);

export const AGENT_WALLET_FACTORY_ABI = parseAbi([
  'struct Rule { address target; bytes4 selector; uint8 check; bool inTuple; uint8 arg; uint8 field; }',
  'struct CapConfig { address asset; uint128 perTx; uint128 perPeriod; uint32 period; }',
  'struct AgentConfig { address agent; uint64 validUntil; }',
  'struct Policy { AgentConfig[] agents; CapConfig[] caps; Rule[] rules; address[] spenders; address[] recipients; }',
  'function createWallet(address owner, bytes32 salt, Policy policy) returns (address wallet)',
  'function predictWallet(address owner, bytes32 salt, Policy policy) view returns (address)',
  'function isWallet(address) view returns (bool)',
  'event WalletCreated(address indexed wallet, address indexed owner, bytes32 salt, bytes32 policyHash)',
  'error AlreadyExists(address wallet)',
]);

export const AGENT_WALLET_CREATED_EVENT = parseAbiItem('event WalletCreated(address indexed wallet, address indexed owner, bytes32 salt, bytes32 policyHash)');

export const AGENT_ETH_ASSET = '0x0000000000000000000000000000000000000000' as Address;
export const AGENT_CHECK = { none: 0, self: 1, recipient: 2 } as const;
const APPROVE = '0x095ea7b3';
const TRANSFER = '0xa9059cbb';
export const AGENT_MAX_CALLS = 8;
export const AGENT_MAX_AGENTS = 8;
export const AGENT_MAX_ASSETS = 16;
export const AGENT_MAX_LIST = 32;
/** The contract's period bounds (MIN_PERIOD, MAX_PERIOD), in hours. */
export const AGENT_PERIOD_HOURS = { min: 1, max: 24 * 365 } as const;
/** Every agent transaction stays below this (Base's per-transaction gas cap is 2^24). */
export const AGENT_GAS_LIMIT_CAP = 16_000_000n;

export interface AgentRule {
  target: Address;
  selector: Hex;
  /** v1: the one check. v2: the first check (0 when none); every check is in `checks`. */
  check: number;
  inTuple: boolean;
  arg: number;
  field: number;
  /** v2 only: up to 4 checks (AGENT_WALLET_V2_CHECK kinds). */
  checks?: AgentWalletV2Check[];
}
export interface AgentCall {
  target: Address;
  value: bigint;
  data: Hex;
}
export interface AgentCapConfig {
  asset: Address;
  perTx: bigint;
  perPeriod: bigint;
  period: number;
}
export interface AgentPolicy {
  agents: { agent: Address; validUntil: bigint }[];
  caps: AgentCapConfig[];
  rules: AgentRule[];
  spenders: Address[];
  recipients: Address[];
  /** v2 only: one-time values for NOTE checks (privacy-pool precommitments the owner holds the secrets of). */
  notes?: bigint[];
}

/** 1: OmegaAgentWallet (fixed window). 2: OmegaAgentWalletV2 (rolling window, proposals, several checks per rule). */
export type AgentWalletVersion = 1 | 2;

const lc = (a: string) => a.toLowerCase();
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && lc(a) === lc(b);

/** The factory in the deployments file of `chainId`, if Omega deployed it there. */
export function agentWalletFactory(chainId: number): Address | undefined {
  return omegaDeployment(chainId, 'agentWalletFactory');
}

/**
 * The factory new wallets are created with on `chainId`: v2 where its factory is in the deployments file, else v1.
 * Undefined when neither is deployed.
 */
export function agentWalletCreateFactory(chainId: number): { factory: Address; version: AgentWalletVersion } | undefined {
  const v2 = agentWalletFactoryV2(chainId);
  if (v2) return { factory: v2, version: 2 };
  const v1 = agentWalletFactory(chainId);
  return v1 ? { factory: v1, version: 1 } : undefined;
}

/** A v2 rule as the agent wallet stores it, for the policy shapes the app uses. */
function ruleFromV2(r: { target: Address; selector: Hex; checks: readonly AgentWalletV2Check[] }): AgentRule {
  const first = r.checks[0];
  return { target: getAddress(r.target), selector: r.selector, check: first?.kind ?? 0, inTuple: first?.inTuple ?? false, arg: first?.arg ?? 0, field: first?.field ?? 0, checks: r.checks.map((c) => ({ kind: Number(c.kind), inTuple: c.inTuple, arg: Number(c.arg), field: Number(c.field) })) };
}

/** The policy in the struct shape of the v2 factory (rules with `checks`, plus `notes`). */
export function agentPolicyV2(p: AgentPolicy) {
  return {
    agents: p.agents,
    caps: p.caps,
    rules: p.rules.map((r) => ({ target: r.target, selector: r.selector, checks: r.checks ?? (r.check ? [{ kind: r.check, inTuple: r.inTuple, arg: r.arg, field: r.field }] : []) })),
    spenders: p.spenders,
    recipients: p.recipients,
    notes: p.notes ?? [],
  };
}

/** The policy in the struct shape of the v1 factory (one check per rule). */
export function agentPolicyV1(p: AgentPolicy) {
  return { agents: p.agents, caps: p.caps, rules: p.rules.map((r) => ({ target: r.target, selector: r.selector, check: r.check, inTuple: r.inTuple, arg: r.arg, field: r.field })), spenders: p.spenders, recipients: p.recipients };
}

/**
 * Default rules: the Omega swap router (swap, swapToEth: the quote's recipient, field 8 of the dynamic quote tuple, must
 * be the wallet), the Omega Across contract (deposit: p.recipient, the first word of the static tuple, must be an
 * allowlisted recipient) and the Omega send contract (send: `to`, argument 2, must be an allowlisted recipient).
 */
export function defaultAgentRules(chainId: number): { rules: AgentRule[]; spenders: Address[]; labels: Record<string, string> } {
  const rules: AgentRule[] = [];
  const spenders: Address[] = [];
  const labels: Record<string, string> = {};
  const router = universalAdapterFor(chainId);
  if (router) {
    const r = getAddress(router);
    for (const sig of ['swap((address,address,address,uint256,(uint8,address,address,address,bytes)[],address,uint16,uint256,address,uint256,uint64),bytes)', 'swapToEth((address,address,address,uint256,(uint8,address,address,address,bytes)[],address,uint16,uint256,address,uint256,uint64))']) {
      rules.push({ target: r, selector: toFunctionSelector(`function ${sig}`), check: AGENT_CHECK.self, inTuple: true, arg: 0, field: 8 });
    }
    spenders.push(r);
    labels[lc(r)] = 'Omega swap router';
  }
  const w = feeWrapperDeployment(chainId);
  if (w.acrossWrapper) {
    const a = getAddress(w.acrossWrapper);
    rules.push({ target: a, selector: toFunctionSelector('function deposit((address,address,address,uint256,uint256,uint256,address,uint32,uint32,uint32),uint16,uint64)'), check: AGENT_CHECK.recipient, inTuple: false, arg: 0, field: 0 });
    spenders.push(a);
    labels[lc(a)] = 'Omega Across contract';
  }
  if (w.transferRouter) {
    const t = getAddress(w.transferRouter);
    rules.push({ target: t, selector: toFunctionSelector('function send(address,uint256,address,uint16,uint64)'), check: AGENT_CHECK.recipient, inTuple: false, arg: 2, field: 0 });
    spenders.push(t);
    labels[lc(t)] = 'Omega send contract';
  }
  return { rules, spenders, labels };
}

// ------------------------------------------------------------------------------------------------ reading
export interface AgentWalletCap {
  asset: Address;
  perTx: bigint;
  perPeriod: bigint;
  period: number;
  /** v1: the start of the fixed window. v2: 0 (rolling window). */
  windowStart: bigint;
  /** v1: spent in the fixed window. v2: counted in the rolling window now (perPeriod - remainingInWindow). */
  spent: bigint;
  remainingPerTx: bigint;
  remainingInWindow: bigint;
  /** v1: when the fixed window resets. v2: when the oldest spend still counted stops counting (0: nothing counted). */
  resetsAt: bigint;
  balance: bigint;
}
export interface AgentWalletState {
  chainId: number;
  wallet: Address;
  version: AgentWalletVersion;
  fromFactory: boolean | null;
  owner: Address;
  pendingOwner: Address;
  paused: boolean;
  policyNonce: bigint;
  agents: { agent: Address; validUntil: bigint; active: boolean }[];
  caps: AgentWalletCap[];
  rules: AgentRule[];
  spenders: Address[];
  recipients: Address[];
  now: bigint;
  /** v2 only: proposals made so far (ids 1..proposalCount). */
  proposalCount?: bigint;
}

/** Which agent wallet version `wallet` is: v2 answers proposalCount(), v1 has no such function (and no fallback). */
export async function agentWalletVersion(client: PublicClient, wallet: Address): Promise<AgentWalletVersion> {
  try {
    await client.readContract({ address: wallet, abi: AGENT_WALLET_V2_ABI, functionName: 'proposalCount' });
    return 2;
  } catch (e) {
    // Only a revert means "no such function" (v1). A network error must not turn a v2 wallet into a v1 one.
    const reverted = e instanceof BaseError ? !!e.walk((x) => x instanceof ContractFunctionRevertedError || /revert/i.test((x as Error).message ?? '')) : /revert/i.test(String((e as Error)?.message ?? e));
    if (reverted) return 1;
    throw e;
  }
}

/**
 * Reads an agent wallet of either version. `factory` is the v1 factory; the v2 factory comes from `opts.factoryV2`
 * (default: the deployments file). `fromFactory` is null when the factory of the wallet's version is not deployed.
 */
export async function readAgentWallet(client: PublicClient, chainId: number, wallet: Address, factory: Address | undefined, opts: { factoryV2?: Address | undefined } = {}): Promise<AgentWalletState> {
  const code = await client.getCode({ address: wallet });
  if (!code || code === '0x') throw new AgentWalletError(`${wallet} has no contract on chain ${chainId}: no agent wallet there (create it first).`);
  const rd = <T>(functionName: string, args: unknown[] = []) => client.readContract({ address: wallet, abi: AGENT_WALLET_ABI, functionName: functionName as never, args: args as never }) as Promise<T>;
  const rd2 = <T>(functionName: string, args: unknown[] = []) => client.readContract({ address: wallet, abi: AGENT_WALLET_V2_ABI, functionName: functionName as never, args: args as never }) as Promise<T>;
  let owner: Address;
  try {
    owner = await rd<Address>('owner');
  } catch {
    throw new AgentWalletError(`${wallet} is not an Omega agent wallet (it does not answer owner()).`);
  }
  const version = await agentWalletVersion(client, wallet);
  const factoryV2 = 'factoryV2' in opts ? opts.factoryV2 : agentWalletFactoryV2(chainId);
  const ownFactory = version === 2 ? factoryV2 : factory;
  const [pendingOwner, paused, policyNonce, ag, assets, rawRules, spenders, recipients, block, fromFactory, proposalCount] = await Promise.all([
    rd<Address>('pendingOwner'),
    rd<boolean>('paused'),
    rd<bigint>('policyNonce'),
    rd<readonly [readonly Address[], readonly bigint[]]>('agents'),
    rd<readonly Address[]>('cappedAssets'),
    version === 2 ? rd2<readonly { target: Address; selector: Hex; checks: readonly AgentWalletV2Check[] }[]>('rules').then((rs) => rs.map(ruleFromV2)) : rd<readonly AgentRule[]>('rules'),
    rd<readonly Address[]>('spenders'),
    rd<readonly Address[]>('recipients'),
    client.getBlock(),
    ownFactory ? (client.readContract({ address: ownFactory, abi: AGENT_WALLET_FACTORY_ABI, functionName: 'isWallet', args: [wallet] }) as Promise<boolean>) : Promise.resolve(null),
    version === 2 ? rd2<bigint>('proposalCount') : Promise.resolve(undefined),
  ]);
  const rules = rawRules;
  const now = block.timestamp;
  const caps = await Promise.all(
    [AGENT_ETH_ASSET, ...assets].map(async (asset) => {
      const [c, r, balance] = await Promise.all([
        version === 2 ? rd2<readonly [bigint, bigint, number]>('cap', [asset]).then((x) => [x[0], x[1], x[2], 0n, 0n] as const) : rd<readonly [bigint, bigint, number, bigint, bigint]>('cap', [asset]),
        rd<readonly [bigint, bigint, bigint]>('remaining', [asset]),
        asset === AGENT_ETH_ASSET ? client.getBalance({ address: wallet }) : (client.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [wallet] }) as Promise<bigint>),
      ]);
      const spent = version === 2 ? (c[1] > r[1] ? c[1] - r[1] : 0n) : c[4];
      return { asset: getAddress(asset), perTx: c[0], perPeriod: c[1], period: Number(c[2]), windowStart: c[3], spent, remainingPerTx: r[0], remainingInWindow: r[1], resetsAt: r[2], balance };
    }),
  );
  return {
    chainId,
    wallet: getAddress(wallet),
    version,
    ...(proposalCount !== undefined ? { proposalCount } : {}),
    fromFactory,
    owner: getAddress(owner),
    pendingOwner: getAddress(pendingOwner),
    paused,
    policyNonce,
    agents: ag[0].map((a, i) => ({ agent: getAddress(a), validUntil: ag[1][i]!, active: !paused && ag[1][i]! >= now })),
    caps,
    rules: rules.map((r) => ({ ...r, target: getAddress(r.target) })),
    spenders: spenders.map((a) => getAddress(a)),
    recipients: recipients.map((a) => getAddress(a)),
    now,
  };
}

/** Splits [from, to] into getLogs-sized ranges (inclusive). */
export function agentLogRanges(from: bigint, to: bigint, size: bigint): [bigint, bigint][] {
  if (size <= 0n) throw new AgentWalletError('range size must be positive');
  const out: [bigint, bigint][] = [];
  for (let a = from; a <= to; a += size) out.push([a, a + size - 1n < to ? a + size - 1n : to]);
  return out;
}

// ------------------------------------------------------------------------------------------------ log searches
/**
 * How one event-log search runs. RPCs differ a lot: Robinhood Chain's public RPC answers millions of blocks per request,
 * dedicated Base providers a few thousand, Base's public RPC refuses every search ("request limit reached"). So a
 * search starts at `rangeSize` blocks, halves the range when the node says it is too large (down to `minRange`), grows
 * it back after a few answers, retries a busy or rate-limited node with backoff, and gives up after `maxRequests`.
 */
export interface AgentLogSearch {
  /** Blocks per request to start with (and the most). Default 5,000,000. */
  rangeSize?: bigint;
  /** Smallest range before a "too large" refusal is passed on. Default 100 blocks. */
  minRange?: bigint;
  /** Most getLogs requests in one search. Default 200. */
  maxRequests?: number;
  /** Retries of a busy or rate-limited request (400 ms, 800 ms, ...). Default 2. */
  retries?: number;
  /** Tests: no real waiting. */
  sleep?: (ms: number) => Promise<void>;
}

function errorText(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let k = 0; k < 6 && cur; k++) {
    const x = cur as { shortMessage?: string; message?: string; details?: string; code?: unknown; status?: unknown };
    parts.push(String(x.shortMessage ?? ''), String(x.details ?? ''), String(x.message ?? '').split('\n')[0] ?? '', x.code !== undefined ? `code ${String(x.code)}` : '', x.status !== undefined ? `status ${String(x.status)}` : '');
    cur = (cur as { cause?: unknown }).cause;
  }
  return parts.join(' ');
}
/** The node refused because the range (or its result) is too large: a smaller range may work. */
const TOO_LARGE = /block range|range (is )?too (large|wide|big)|too many (logs|results|blocks)|more than \d+ (logs|results|blocks)|response (size|is too)|exceed|query returned|limited to|max(imum)? (block )?range|code -32005|status 413|timeout|timed out/i;
/** The node is busy or rate-limits this client: the same request may work a moment later. */
const BUSY = /rate.?limit|request limit|too many requests|status 429|code 429|code -32011|capacity|temporarily|unavailable|status 50[23]|ECONNRESET|socket hang up/i;

/** Classifies a refused log search, for messages: 'too large', 'busy' or 'other'. */
export function agentLogSearchRefusal(e: unknown): 'too large' | 'busy' | 'other' {
  const t = errorText(e);
  return TOO_LARGE.test(t) ? 'too large' : BUSY.test(t) ? 'busy' : 'other';
}

/**
 * Runs `fetch(fromBlock, toBlock)` over [from, to], newest range first, adapting the range to what the node accepts
 * (AgentLogSearch). Stops early when `stop(found)` says enough was found. Throws the node's error when it refuses
 * even the smallest range, stays busy, or the search needs more than `maxRequests` requests.
 */
export async function searchAgentLogs<T>(fetch: (fromBlock: bigint, toBlock: bigint) => Promise<readonly T[]>, from: bigint, to: bigint, o: AgentLogSearch & { stop?: (found: readonly T[]) => boolean } = {}): Promise<T[]> {
  const max = o.rangeSize ?? 5_000_000n;
  if (max <= 0n) throw new AgentWalletError('range size must be positive');
  const min = (o.minRange ?? 100n) < max ? (o.minRange ?? 100n) : max;
  const maxRequests = o.maxRequests ?? 200;
  const retries = o.retries ?? 2;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const out: T[] = [];
  let size = max;
  let hi = to;
  let requests = 0;
  let attempt = 0;
  let answered = 0;
  while (hi >= from) {
    const lo = hi - size + 1n > from ? hi - size + 1n : from;
    if (++requests > maxRequests) throw new AgentWalletError(`The event search needs more than ${maxRequests} requests on this RPC (${size} blocks per request). A dedicated RPC answers larger ranges.`);
    let logs: readonly T[];
    try {
      logs = await fetch(lo, hi);
    } catch (e) {
      const why = agentLogSearchRefusal(e);
      if (why === 'too large' && size > min) {
        size = size / 2n < min ? min : size / 2n;
        attempt = 0;
        continue;
      }
      if (why === 'busy' && attempt < retries) {
        await sleep(400 * 2 ** attempt);
        attempt++;
        continue;
      }
      throw e;
    }
    attempt = 0;
    out.push(...logs);
    if (o.stop?.(out)) break;
    hi = lo - 1n;
    // A node that took a smaller range may take a larger one again later in the history.
    if (++answered % 4 === 0 && size < max) size = size * 2n > max ? max : size * 2n;
  }
  return out;
}

/** One wallet a factory created: its WalletCreated event. */
export interface AgentWalletRecord {
  wallet: Address;
  owner: Address;
  factory: Address;
  block: bigint;
  txHash: Hex | null;
}

/**
 * The agent wallets the factory created for `owner`, from its WalletCreated events (the owner is an indexed topic), from
 * the factory's deployment block to `toBlock`, newest first, with the block each was created in. `maxRanges` bounds the
 * search to the newest `rangeSize x maxRanges` blocks. Some public RPCs refuse log searches; then this throws and the
 * caller falls back to the wallets it already knows. Wallets whose ownership moved are still listed here: the caller
 * reads owner() before offering owner actions.
 */
export async function findAgentWalletRecords(client: PublicClient, i: { chainId: number; owner: Address; factory: Address; toBlock?: bigint; fromBlock?: bigint; rangeSize?: bigint; maxRanges?: number; search?: AgentLogSearch }): Promise<AgentWalletRecord[]> {
  const head = i.toBlock ?? (await client.getBlockNumber());
  let start = i.fromBlock ?? AGENT_FACTORY_DEPLOY_BLOCK[i.chainId] ?? 0n;
  const size = i.search?.rangeSize ?? i.rangeSize ?? 5_000_000n;
  if (i.maxRanges !== undefined) {
    const bound = head - size * BigInt(i.maxRanges) + 1n;
    if (bound > start) start = bound;
  }
  if (start > head) return [];
  const logs = await searchAgentLogs((fromBlock, toBlock) => client.getLogs({ address: i.factory, event: AGENT_WALLET_CREATED_EVENT, args: { owner: i.owner }, fromBlock, toBlock }), start, head, { ...i.search, rangeSize: size });
  const out: AgentWalletRecord[] = [];
  for (const l of logs) {
    const w = l.args.wallet;
    if (w && same(l.args.owner, i.owner) && !out.some((x) => same(x.wallet, w))) out.push({ wallet: getAddress(w), owner: getAddress(i.owner), factory: getAddress(i.factory), block: l.blockNumber ?? 0n, txHash: l.transactionHash ?? null });
  }
  return out;
}

/** The addresses of findAgentWalletRecords. */
export async function findAgentWallets(client: PublicClient, i: Parameters<typeof findAgentWalletRecords>[1]): Promise<Address[]> {
  return (await findAgentWalletRecords(client, i)).map((r) => r.wallet);
}

/**
 * The block an agent wallet was created in (its first block with code), or null when neither way works:
 *   1. a binary search on eth_getCode at past blocks (about 27 reads; needs a node with historical state, such as
 *      Base's public RPC; Robinhood Chain's public RPC has none),
 *   2. else the factory's WalletCreated event for this wallet (the wallet is an indexed topic), searched from the
 *      factory's deployment block (needs a node that answers log searches, such as Robinhood Chain's public RPC).
 * Bounds every later search for the wallet's own events (requests, notes).
 */
export async function agentWalletCreationBlock(client: PublicClient, i: { chainId: number; wallet: Address; factory?: Address | undefined; fromBlock?: bigint; toBlock?: bigint; search?: AgentLogSearch }): Promise<bigint | null> {
  const head = i.toBlock ?? (await client.getBlockNumber());
  const floor = i.fromBlock ?? (i.factory && same(i.factory, agentWalletFactory(i.chainId)) ? (AGENT_FACTORY_DEPLOY_BLOCK[i.chainId] ?? 0n) : 0n);
  const has = async (b: bigint) => {
    const c = await client.getCode({ address: i.wallet, blockNumber: b });
    return !!c && c !== '0x';
  };
  try {
    if (!(await has(head))) return null;
    if (floor > 0n && (await has(floor))) return floor;
    let lo = floor; // no code at lo (or lo = 0)
    let hi = head; // code at hi
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n;
      if (await has(mid)) hi = mid;
      else lo = mid;
    }
    return (await has(lo)) ? lo : hi;
  } catch {
    // No historical state on this node: the factory's event instead.
  }
  if (!i.factory) return null;
  const logs = await searchAgentLogs((fromBlock, toBlock) => client.getLogs({ address: i.factory!, event: AGENT_WALLET_CREATED_EVENT, args: { wallet: i.wallet }, fromBlock, toBlock }), floor, head, { ...i.search, stop: (f) => f.length > 0 });
  const l = logs.find((x) => same(x.args.wallet, i.wallet));
  return l?.blockNumber ?? null;
}

// ------------------------------------------------------------------------------------------------ the policy, locally
function word(data: Hex, off: bigint): bigint | null {
  const body = data.slice(10);
  const start = Number(off) * 2;
  if (off > BigInt(body.length / 2) || start + 64 > body.length) return null;
  return BigInt(`0x${body.slice(start, start + 64)}`);
}
function addrAt(data: Hex, off: bigint): Address | null {
  const w = word(data, off);
  if (w === null || w >> 160n !== 0n) return null;
  return getAddress(`0x${w.toString(16).padStart(40, '0')}`);
}

type PolicyView = Pick<AgentWalletState, 'wallet' | 'rules' | 'spenders' | 'recipients' | 'caps'> & {
  /** v2 NOTE checks: the registered notes, when known. Without it a NOTE check is left to the wallet (the simulation). */
  notes?: ReadonlySet<bigint>;
};

/** One v2 check on call `i` (OmegaAgentWalletV2._applyCheck), as text when it would refuse. */
function checkV2(s: PolicyView, c: AgentCall, i: number, ck: AgentWalletV2Check): string | null {
  const ptr = ck.inTuple ? word(c.data, BigInt(ck.arg) * 32n) : 0n;
  if (ptr === null) return `call ${i + 1} has malformed calldata`;
  const w = word(c.data, ck.inTuple ? ptr + BigInt(ck.field) * 32n : BigInt(ck.arg) * 32n);
  if (w === null) return `call ${i + 1} has malformed calldata`;
  if (ck.kind === AGENT_WALLET_V2_CHECK.note) return s.notes && !s.notes.has(w) ? `call ${i + 1} deposits into a privacy pool with a note the owner did not register (setNotes): only the owner may hold the notes of this wallet` : null;
  if (ck.kind === AGENT_WALLET_V2_CHECK.zero) return w === 0n ? null : ck.inTuple ? `call ${i + 1} carries a bridge message; this wallet allows only plain deposits (no message)` : `call ${i + 1} names an exclusive relayer (or another value that must be zero); this wallet allows only deposits any relayer may fill`;
  if (w >> 160n !== 0n) return `call ${i + 1} has malformed calldata`;
  const a = getAddress(`0x${w.toString(16).padStart(40, '0')}`);
  const listed = s.recipients.some((x) => same(x, a));
  if (ck.kind === AGENT_WALLET_V2_CHECK.self) return same(a, s.wallet) ? null : `call ${i + 1} would send the output to ${a}; for this rule it must come back to the agent wallet`;
  if (ck.kind === AGENT_WALLET_V2_CHECK.recipient) return same(a, s.wallet) || listed ? null : `call ${i + 1} pays ${a}, which is not an allowlisted recipient`;
  if (ck.kind === AGENT_WALLET_V2_CHECK.listed) return listed ? null : `call ${i + 1} pays ${a}, which is not an allowlisted recipient${same(a, s.wallet) ? ' (the wallet’s own address on another chain belongs to nobody)' : ''}`;
  return `call ${i + 1}: unknown check ${ck.kind}`;
}

/** The wallet's own check of one call (OmegaAgentWallet._checkCall), as text when it would refuse. */
export function checkAgentCall(s: PolicyView, c: AgentCall, i: number): { problem?: string; approve?: { token: Address; spender: Address; amount: bigint }; transfer?: { token: Address; amount: bigint } } {
  const capped = (a: string) => s.caps.some((x) => x.asset !== AGENT_ETH_ASSET && same(x.asset, a));
  if (same(c.target, s.wallet)) return { problem: `call ${i + 1} calls the wallet itself; agents can never change the wallet` };
  if (c.data === '0x' || c.data.length === 2) return s.recipients.some((r) => same(r, c.target)) ? {} : { problem: `call ${i + 1} sends ETH to ${c.target}, which is not an allowlisted recipient` };
  if (c.data.length < 10) return { problem: `call ${i + 1} has malformed calldata` };
  const sel = c.data.slice(0, 10).toLowerCase();
  if (sel === APPROVE || sel === TRANSFER) {
    if (!capped(c.target)) return { problem: `call ${i + 1} moves ${c.target}, a token without a cap: the agent cannot move it` };
    if (c.value !== 0n) return { problem: `call ${i + 1} sends ETH with a token call` };
    if (c.data.length !== 2 + 68 * 2) return { problem: `call ${i + 1} has malformed calldata` };
    const a = addrAt(c.data, 0n);
    const amount = word(c.data, 32n) ?? 0n;
    if (!a) return { problem: `call ${i + 1} has malformed calldata` };
    if (sel === APPROVE) return s.spenders.some((x) => same(x, a)) ? { approve: { token: getAddress(c.target), spender: a, amount } } : { problem: `call ${i + 1} approves ${a}, which is not an allowlisted spender` };
    return s.recipients.some((x) => same(x, a)) ? { transfer: { token: getAddress(c.target), amount } } : { problem: `call ${i + 1} transfers to ${a}, which is not an allowlisted recipient` };
  }
  const r = s.rules.find((x) => same(x.target, c.target) && lc(x.selector) === sel);
  if (!r) return { problem: `call ${i + 1} (${sel} on ${c.target}) is not allowed by this wallet's rules` };
  if (r.checks) {
    for (const ck of r.checks) {
      const p = checkV2(s, c, i, ck);
      if (p) return { problem: p };
    }
    const extra = valueProblem(s, c, i);
    return extra ? { problem: extra } : {};
  }
  if (r.check !== AGENT_CHECK.none) {
    const ptr = r.inTuple ? word(c.data, BigInt(r.arg) * 32n) : 0n;
    const a = ptr === null ? null : addrAt(c.data, r.inTuple ? ptr + BigInt(r.field) * 32n : BigInt(r.arg) * 32n);
    if (!a) return { problem: `call ${i + 1} has malformed calldata` };
    if (!same(a, s.wallet) && (r.check === AGENT_CHECK.self || !s.recipients.some((x) => same(x, a)))) {
      return { problem: r.check === AGENT_CHECK.self ? `call ${i + 1} would send the output to ${a}; for this rule it must come back to the agent wallet` : `call ${i + 1} pays ${a}, which is not an allowlisted recipient` };
    }
  }
  const extra = valueProblem(s, c, i);
  return extra ? { problem: extra } : {};
}

// ------------------------------------------------------------------------------------------------ value checks (client)
// The on-chain rules bind addresses (who receives) but cannot bind amounts or tokens to a value. These checks refuse,
// before anything is signed, the calls whose value could go somewhere other than where the owner expects (security
// review 2026-12: SEC-A2-01, SEC-A2-02). A misbehaving agent key can skip them: on chain the caps bound that loss.

const ACROSS_SPOKE_SELECTORS: readonly string[] = ['0x7b939232', '0xad5425c6'];
const ACROSS_WRAPPER_DEPOSIT_SELECTOR = toFunctionSelector('function deposit((address,address,address,uint256,uint256,uint256,address,uint32,uint32,uint32),uint16,uint64)').toLowerCase();
const SWAP_SELECTOR = toFunctionSelector('function swap((address,address,address,uint256,(uint8,address,address,address,bytes)[],address,uint16,uint256,address,uint256,uint64),bytes)').toLowerCase();

/** The fields of an Across deposit (SpokePool depositV3 / deposit, or the Omega Across contract's deposit). */
export interface AcrossDepositFields {
  via: 'spokePool' | 'omega';
  recipient: bigint;
  inputToken: bigint;
  outputToken: bigint;
  inputAmount: bigint;
  outputAmount: bigint;
  destinationChainId: bigint;
  exclusiveRelayer: bigint;
  /** The Omega contract's maxFeeBps (0 for a direct SpokePool deposit). */
  omegaFeeBps: bigint;
}

/** Decodes an Across deposit call, or null when the call is not one (or is malformed). */
export function decodeAcrossDeposit(data: Hex): AcrossDepositFields | null {
  if (data.length < 10) return null;
  const sel = data.slice(0, 10).toLowerCase();
  const at = (k: number) => word(data, BigInt(k) * 32n);
  if (ACROSS_SPOKE_SELECTORS.includes(sel)) {
    const f = [2, 3, 4, 5, 6, 7, 1].map(at);
    if (f.some((x) => x === null)) return null;
    return { via: 'spokePool', recipient: f[6]!, inputToken: f[0]!, outputToken: f[1]!, inputAmount: f[2]!, outputAmount: f[3]!, destinationChainId: f[4]!, exclusiveRelayer: f[5]!, omegaFeeBps: 0n };
  }
  if (sel === ACROSS_WRAPPER_DEPOSIT_SELECTOR) {
    const f = [1, 2, 3, 4, 5, 6, 10, 0].map(at);
    if (f.some((x) => x === null)) return null;
    return { via: 'omega', recipient: f[7]!, inputToken: f[0]!, outputToken: f[1]!, inputAmount: f[2]!, outputAmount: f[3]!, destinationChainId: f[4]!, exclusiveRelayer: f[5]!, omegaFeeBps: f[6]! };
  }
  return null;
}

const asAddr = (w: bigint): Address | null => (w >> 160n === 0n ? getAddress(`0x${w.toString(16).padStart(40, '0')}`) : null);

/**
 * Why an Across deposit from an agent wallet must not be sent, or null. Refuses: an exclusive relayer (only that
 * relayer could fill, at any output), an input token Omega does not pin, an output token other than the pinned
 * equivalent on the destination chain, a destination without pinned tokens, and an output amount below the input minus
 * the largest fee Omega accepts (PARTNER_MAX_FEE_BPS, plus the Omega fee for the Omega contract).
 */
export function acrossCallProblem(data: Hex, i = 0, wallet?: Address): string | null {
  const d = decodeAcrossDeposit(data);
  if (!d) return null;
  const n = i + 1;
  // v1 wallets accept the wallet itself as a recipient: its address on another chain belongs to nobody (SEC-A1-01).
  if (wallet && d.recipient === BigInt(wallet)) return `call ${n} bridges to the agent wallet’s own address on another chain, which belongs to nobody there`;
  if (d.exclusiveRelayer !== 0n) return `call ${n} gives one relayer the exclusive right to fill this bridge deposit; an agent wallet only makes deposits any relayer may fill`;
  const input = asAddr(d.inputToken);
  const output = asAddr(d.outputToken);
  if (!input || !output) return `call ${n} has malformed calldata`;
  if (d.destinationChainId > 0xffffffffn) return `call ${n} bridges to an unknown chain`;
  const dst = BRIDGE_TOKENS[Number(d.destinationChainId)];
  if (!dst) return `call ${n} bridges to chain ${d.destinationChainId}, which Omega does not offer`;
  let kind: 'WETH' | 'stable' | null = null;
  for (const t of Object.values(BRIDGE_TOKENS)) {
    if (t.WETH && same(t.WETH.address, input)) kind = 'WETH';
    else if ((t.USDC && same(t.USDC.address, input)) || (t.USDG && same(t.USDG.address, input))) kind = 'stable';
    if (kind) break;
  }
  if (!kind) return `call ${n} bridges ${input}, a token Omega does not offer for bridging`;
  const want = kind === 'WETH' ? dst.WETH : (dst.USDC ?? dst.USDG);
  if (!want) return `call ${n} bridges a token chain ${d.destinationChainId} does not receive`;
  if (!same(want.address, output)) return `call ${n} asks for ${output} on chain ${d.destinationChainId}; the equivalent token there is ${getAddress(want.address)}`;
  if (d.inputAmount === 0n) return `call ${n} bridges nothing`;
  const maxBps = BigInt(PARTNER_MAX_FEE_BPS) + d.omegaFeeBps;
  if (d.omegaFeeBps > 100n || d.outputAmount * 10_000n < d.inputAmount * (10_000n - maxBps)) {
    return `call ${n} bridges ${d.inputAmount} base units for only ${d.outputAmount} on the other side: more than ${Number(maxBps) / 100}% would go to the relayer`;
  }
  return null;
}

/** The tokenOut of an Omega swap router `swap` call (field 2 of the dynamic quote tuple), or null. */
function swapTokenOut(data: Hex): Address | null {
  if (data.length < 10 || data.slice(0, 10).toLowerCase() !== SWAP_SELECTOR) return null;
  const ptr = word(data, 0n);
  if (ptr === null) return null;
  const w = word(data, ptr + 64n);
  return w === null ? null : asAddr(w);
}

/**
 * Client-only value checks after the rule passed: Across deposits (acrossCallProblem) and swaps into a token without a
 * cap. Swapped tokens come back to the wallet; one without a cap could then only leave by the owner (the agent cannot
 * move it), and a later rule that turns it back into a capped asset would count as an inflow, not a spend (SEC-A2-02).
 * The owner adds a cap for the token first.
 */
function valueProblem(s: PolicyView, c: AgentCall, i: number): string | null {
  const a = acrossCallProblem(c.data, i, s.wallet);
  if (a) return a;
  const out = swapTokenOut(c.data);
  if (out && !s.caps.some((x) => x.asset !== AGENT_ETH_ASSET && same(x.asset, out))) {
    return `call ${i + 1} swaps into ${out}, which has no limit in this wallet: the agent could not move it afterwards. The owner sets a limit for it first`;
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ policy checks
/**
 * What is unsafe in a wallet's policy, in plain words (empty when nothing is). Used before creating a wallet (the plan
 * refuses any) and when showing a wallet (an existing or planted wallet's rules are flagged before the owner funds or
 * approves anything):
 *   - a rule on a capped token (any function but approve/transfer escapes the allowance and recipient checks: SEC-A2-03),
 *   - a rule on a contract that is not one of Omega's vetted contracts for this network: such a rule may bring value into
 *     the wallet from an asset without a limit (unwrap, redeem, withdraw, claim), which the wallet nets against the
 *     outflow of the same batch instead of counting it (SEC-A2-02),
 *   - an Across rule without the exclusive-relayer check (SEC-A2-01; v2 only: v1 rules carry one check).
 */
export function agentPolicyProblems(chainId: number, version: AgentWalletVersion, p: { rules: readonly AgentRule[]; caps: readonly { asset: string }[] }): string[] {
  const out: string[] = [];
  const vetted = version === 2 ? agentWalletV2DefaultRules(chainId) : defaultAgentRules(chainId);
  const vettedTargets = new Set(vetted.rules.map((r) => lc(r.target)));
  const spoke = ACROSS_SPOKE_POOLS[chainId]?.address;
  for (const r of p.rules) {
    const name = vetted.labels[lc(r.target)];
    if (p.caps.some((c) => c.asset !== AGENT_ETH_ASSET && same(c.asset, r.target))) {
      out.push(`A rule lets the agent call ${r.selector} on ${r.target}, a token with a limit: only approve and transfer are checked for tokens. Remove this rule.`);
      continue;
    }
    if (!vettedTargets.has(lc(r.target)) && !(spoke && same(spoke, r.target))) {
      out.push(`A rule lets the agent call ${r.selector} on ${r.target}, which is not one of Omega’s contracts on this network. Unless you wrote it yourself, remove it: a call that brings value into the wallet is not counted against the limits.`);
      continue;
    }
    if (version === 1 && (ACROSS_SPOKE_SELECTORS.includes(lc(r.selector)) || lc(r.selector) === ACROSS_WRAPPER_DEPOSIT_SELECTOR)) {
      out.push(`The Across rule on ${name ? `the ${name}` : r.target} checks only the recipient (version 1 wallets have one check per rule): an agent key could name its own relayer and output amount and keep almost all of a bridged amount, within the limits. Omega’s tools refuse such deposits, but the wallet does not. Prefer a version 2 wallet for bridging.`);
      continue;
    }
    if (version === 2 && r.checks) {
      const across = ACROSS_SPOKE_SELECTORS.includes(lc(r.selector)) || lc(r.selector) === ACROSS_WRAPPER_DEPOSIT_SELECTOR;
      const relayerArg = ACROSS_SPOKE_SELECTORS.includes(lc(r.selector)) ? 7 : 6;
      if (across && !r.checks.some((k) => k.kind === AGENT_WALLET_V2_CHECK.zero && !k.inTuple && k.arg === relayerArg)) {
        out.push(`The Across rule on ${name ? `the ${name}` : r.target} lets the agent pick an exclusive relayer: a relayer it controls could keep almost all of a bridged amount (within the limits). Replace the rule with Omega’s current default.`);
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ who created a wallet
/** Who sent the transaction that created a wallet, and whether that was the owner it was created for. */
export interface AgentWalletOrigin {
  /** tx.from of the creation transaction; null when it could not be found. */
  creator: Address | null;
  /** The owner the wallet was created for (WalletCreated.owner). */
  createdFor: Address | null;
  /** true: created from the owner's own address. false: someone else created it (it may be planted). null: unknown. */
  createdByOwner: boolean | null;
  txHash: Hex | null;
}

/**
 * Who created `wallet`: anyone may create a wallet for any owner, with any agent and recipients. A wallet the owner did
 * not create from their own address may have been planted in their list by someone else (SEC-A2-05): its agent and
 * recipients must be shown and confirmed before the owner deposits or approves anything. A wallet created through a
 * Safe or a relayer also shows as not created by the owner; the policy shown decides.
 */
export async function readAgentWalletOrigin(client: PublicClient, chainId: number, wallet: Address, hint: { txHash?: Hex | null; block?: bigint | null; factories?: readonly (Address | undefined)[] } = {}): Promise<AgentWalletOrigin> {
  const unknown: AgentWalletOrigin = { creator: null, createdFor: null, createdByOwner: null, txHash: null };
  try {
    let txHash = hint.txHash ?? null;
    let createdFor: Address | null = null;
    const factories = (hint.factories ?? [agentWalletFactoryV2(chainId), agentWalletFactory(chainId)]).filter((f): f is Address => !!f);
    if (!factories.length) return unknown;
    let block = hint.block ?? (await agentWalletCreationBlock(client, { chainId, wallet }));
    for (let k = 0; (block === null || block === undefined) && k < factories.length; k++) block = await agentWalletCreationBlock(client, { chainId, wallet, factory: factories[k] });
    if (block === null || block === undefined) return unknown;
    for (const f of factories) {
      const logs = await client.getLogs({ address: f, event: AGENT_WALLET_CREATED_EVENT, args: { wallet }, fromBlock: block, toBlock: block });
      const l = logs.find((x) => same(x.args.wallet, wallet));
      if (l) {
        createdFor = l.args.owner ? getAddress(l.args.owner) : null;
        txHash ??= l.transactionHash ?? null;
        break;
      }
    }
    if (!txHash) return unknown;
    const tx = await client.getTransaction({ hash: txHash });
    const creator = getAddress(tx.from);
    return { creator, createdFor, createdByOwner: createdFor ? same(creator, createdFor) : null, txHash };
  } catch {
    return unknown;
  }
}

/** Plain-words warnings for a wallet the owner did not create, with its policy, for the owner to read before acting. */
export function plantedWalletWarning(s: Pick<AgentWalletState, 'owner' | 'agents' | 'recipients'>, origin: AgentWalletOrigin | null | undefined): string | null {
  if (!origin || origin.createdByOwner !== false) return null;
  const others = s.recipients.filter((r) => !same(r, s.owner));
  return [
    `This wallet was created by ${origin.creator}, not by you (${origin.createdFor ?? s.owner}). Anyone can create an agent wallet in your name.`,
    `Its agent key${s.agents.length === 1 ? '' : 's'}: ${s.agents.map((a) => a.agent).join(', ') || 'none'}.`,
    others.length ? `It may pay or bridge to addresses that are not yours: ${others.join(', ')}.` : 'It may only pay you.',
    'Check that you know every agent key and recipient before you deposit into it or approve any request. If you do not, do not fund it.',
  ].join(' ');
}

/** What the batch is expected to move per asset (ETH value, approve and transfer amounts). The wallet measures the real outflow. */
export function agentExpectedOutflow(s: PolicyView, calls: AgentCall[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  const add = (a: string, v: bigint) => out.set(lc(a), (out.get(lc(a)) ?? 0n) + v);
  calls.forEach((c, i) => {
    if (c.value > 0n) add(AGENT_ETH_ASSET, c.value);
    const r = checkAgentCall(s, c, i);
    if (r.approve) add(r.approve.token, r.approve.amount);
    if (r.transfer) add(r.transfer.token, r.transfer.amount);
  });
  return out;
}

export function encodeAgentExecute(calls: AgentCall[]): Hex {
  return encodeFunctionData({ abi: AGENT_WALLET_ABI, functionName: 'execute', args: [calls.map((c) => ({ target: c.target, value: c.value, data: c.data }))] });
}

/** v2: an agent's request to run `calls` above the caps once the owner approves (before `expiresAt`). */
export function encodeAgentPropose(calls: AgentCall[], expiresAt: bigint): Hex {
  return encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'propose', args: [calls.map((c) => ({ target: c.target, value: c.value, data: c.data })), expiresAt] });
}

export function decodeAgentExecute(data: Hex): AgentCall[] {
  const d = decodeFunctionData({ abi: AGENT_WALLET_ABI, data });
  if (d.functionName !== 'execute') throw new AgentWalletError('This is not an agent wallet execute call.');
  return (d.args[0] as readonly { target: Address; value: bigint; data: Hex }[]).map((c) => ({ target: getAddress(c.target), value: c.value, data: c.data }));
}

/** Plain text for a wallet revert. */
export function explainAgentRevert(data: Hex | undefined, fmtAsset: (a: string, v: bigint) => string = (a, v) => `${v} of ${a}`): string {
  if (!data || data === '0x') return 'reverted without a reason';
  try {
    const e = decodeErrorResult({ abi: [...AGENT_WALLET_ABI, ...AGENT_WALLET_V2_ERRORS_ABI], data });
    const a = e.args as readonly unknown[] | undefined;
    switch (e.errorName) {
      case 'OverTxCap':
        return `over the per-transaction cap: moves ${fmtAsset(String(a![0]), a![1] as bigint)}, the cap is ${fmtAsset(String(a![0]), a![2] as bigint)}`;
      case 'OverPeriodCap':
        return `over the period cap: moves ${fmtAsset(String(a![0]), a![1] as bigint)}, only ${fmtAsset(String(a![0]), a![2] as bigint)} is left in this window`;
      case 'NotAgent':
        return `${a![0]} is not an agent of this wallet (never added, or revoked)`;
      case 'AgentExpired':
        return `the agent key expired at ${new Date(Number(a![1] as bigint) * 1000).toISOString()}`;
      case 'WalletPaused':
        return 'the owner paused this wallet';
      case 'CallFailed':
        return `call ${Number(a![0] as bigint) + 1} failed inside the batch (${explainInner(a![1] as Hex)})`;
      case 'AllowanceLeft':
        return `an approval of ${a![0]} to ${a![1]} would be left behind (${a![2]}); approvals must be used up in the same batch`;
      case 'NotOwner':
        return 'only the wallet’s owner can do this';
      case 'BadConfig':
        return 'the wallet refused this setting (an expiry in the past, a period outside 1 hour to 1 year, a per-transaction cap above the period cap, or an address that is not allowed)';
      case 'TooMany':
        return 'the wallet’s list is full (at most 8 agents, 16 capped tokens, 32 recipients)';
      case 'NoteNotAllowed':
        return `call ${Number(a![0] as bigint) + 1} uses a privacy note the owner did not register (or one already used)`;
      case 'NotZero':
        return `call ${Number(a![0] as bigint) + 1} carries a value that must be empty or zero (a bridge message, or an exclusive relayer)`;
      case 'BadExpiry':
        return 'the expiry must be in the future: at most 7 days ahead for a request to the owner; for a signed payment at most 1 hour ahead and within the current spend bucket (paymentDeadline)';
      case 'PaymentExists':
        return 'this signed payment is already registered';
      case 'PaymentNotActive':
        return 'this signed payment is not active (cancelled, or never registered)';
      case 'ProposalNotPending':
        return 'this request is no longer pending (already approved, rejected or cancelled)';
      case 'ProposalExpired':
        return `this request expired at ${new Date(Number(a![1] as bigint) * 1000).toISOString()}`;
      case 'ProposalMismatch':
        return 'the calls do not match the request exactly';
      case 'RecipientNotAllowed':
        return `call ${Number(a![0] as bigint) + 1} pays ${a![1]}, which is not an allowlisted recipient`;
      case 'CallNotAllowed':
        return `call ${Number(a![0] as bigint) + 1} (${a![2]} on ${a![1]}) is not allowed by the wallet’s rules`;
      case 'AssetNotCapped':
        return `call ${Number(a![0] as bigint) + 1} moves ${a![1]}, a token without a limit`;
      default:
        return `${e.errorName}(${(a ?? []).map(String).join(', ')})`;
    }
  } catch {
    return explainInner(data);
  }
}

function explainInner(data: Hex): string {
  if (!data || data === '0x') return 'no reason given';
  if (data.startsWith('0x08c379a0')) {
    try {
      return String(decodeErrorResult({ abi: parseAbi(['error Error(string)']), data }).args[0]);
    } catch {
      /* fall through */
    }
  }
  return `error ${data.slice(0, 10)}`;
}

// ------------------------------------------------------------------------------------------------ amounts and periods
export function parseAgentAmount(v: string, decimals: number, field: string): bigint {
  const s = String(v ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new AgentWalletError(`${field}: "${v}" is not an amount. Use a plain decimal like 0.05.`);
  const frac = s.split('.')[1];
  if (frac && frac.length > decimals) throw new AgentWalletError(`${field}: at most ${decimals} decimals.`);
  const raw = parseUnits(s, decimals);
  if (raw >= 2n ** 128n) throw new AgentWalletError(`${field} is too large.`);
  return raw;
}

export function agentPeriodSeconds(hours: number | undefined): number {
  const h = hours ?? 24;
  if (!Number.isFinite(h) || h < AGENT_PERIOD_HOURS.min || h > AGENT_PERIOD_HOURS.max) throw new AgentWalletError('periodHours must be from 1 to 8760 (one year).');
  return Math.round(h * 3600);
}

export function agentSaltFor(label: string | undefined): Hex {
  return label ? keccak256(toHex(label)) : keccak256(toHex(`omega-agent-wallet:${Date.now()}:${Math.random()}`));
}

export function formatAgentAsset(decimals: number, symbol: string) {
  return (v: bigint) => `${formatUnits(v, decimals)} ${symbol}`;
}

/** The period in words, for "every …" and "most per …": "hour", "day", "week", "30 days", "6 hours". */
export function periodText(seconds: number): string {
  const h = seconds / 3600;
  if (h === 1) return 'hour';
  if (h === 24) return 'day';
  if (h === 168) return 'week';
  if (h >= 24 && h % 24 === 0) return `${h / 24} days`;
  return `${Math.round(h * 100) / 100} hours`;
}

// ------------------------------------------------------------------------------------------------ owner transactions
export interface AgentOwnerTx {
  chainId: number;
  to: Address;
  data: Hex;
  value: bigint;
  /** Plain words for the review. */
  description: string;
}

export interface AgentAssetInfo {
  address: Address;
  symbol: string;
  decimals: number;
}

const day = (t: bigint) => new Date(Number(t) * 1000).toISOString().slice(0, 10);

export interface AgentWalletPlanInput {
  chainId: number;
  owner: string;
  agent: string;
  /** Days until the agent key stops working (default 30). */
  agentValidDays?: number;
  /** Amounts as typed (decimal strings). A cap with both amounts empty or zero is left out. */
  caps: { asset: AgentAssetInfo; perTx: string; perPeriod: string }[];
  /** One period for every cap, in hours (default 24). */
  periodHours?: number;
  /** Who the agent may pay or bridge to. Default: the owner. */
  recipients?: string[];
  now: bigint;
  salt?: Hex;
  /** 2: an OmegaAgentWalletV2 (rolling limits, requests above the limits, Across and privacy-pool rules). Default 1. */
  version?: AgentWalletVersion;
}

export interface AgentWalletPlan {
  chainId: number;
  version: AgentWalletVersion;
  owner: Address;
  agent: Address;
  validUntil: bigint;
  salt: Hex;
  policy: AgentPolicy;
  /** The policy in plain words, one line each. */
  summary: string[];
}

function strictAddress(v: string | undefined, field: string): Address {
  const t = String(v ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(t)) throw new AgentWalletError(`${field}: “${t.slice(0, 60)}” is not an address.`);
  const body = t.slice(2);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && !isAddress(t, { strict: true })) throw new AgentWalletError(`${field}: ${t} has a wrong checksum, so a character is mistyped.`);
  if (/^0x0{40}$/i.test(t)) throw new AgentWalletError(`${field}: the zero address is not allowed.`);
  return getAddress(t);
}

/** Parses an address as typed: refuses a wrong checksum, the zero address and anything that is not 20 bytes of hex. */
export function parseAgentAddress(v: string | undefined, field: string): Address {
  return strictAddress(v, field);
}

function validUntilFor(days: number | undefined, now: bigint): bigint {
  const d = days ?? 30;
  if (!Number.isFinite(d) || d <= 0 || d > 3650) throw new AgentWalletError('The agent key must work for more than 0 and at most 3650 days.');
  return now + BigInt(Math.round(d * 86400));
}

/**
 * A new wallet's policy from what the owner typed: the agent, caps per asset (one period for all), the expiry and the
 * recipients, plus the chain's default rules (Omega swap router, Across and send contracts). Throws AgentWalletError
 * with plain words when something is wrong.
 */
export function planAgentWallet(i: AgentWalletPlanInput): AgentWalletPlan {
  if (!AGENT_CHAINS[i.chainId]) throw new AgentWalletError(`Agent wallets run on ${agentChainList()}; not chain ${i.chainId}.`);
  const owner = strictAddress(i.owner, 'Owner');
  const agent = strictAddress(i.agent, 'Agent address');
  if (same(agent, owner)) throw new AgentWalletError('Agent address: use a separate key for the agent, not your own wallet.');
  const period = agentPeriodSeconds(i.periodHours);
  const caps: AgentCapConfig[] = [];
  const summary: string[] = [];
  for (const c of i.caps) {
    const blank = (s: string) => !String(s ?? '').trim() || /^0*(\.0*)?$/.test(String(s).trim());
    if (blank(c.perTx) && blank(c.perPeriod)) continue;
    const perTx = parseAgentAmount(c.perTx || '0', c.asset.decimals, `${c.asset.symbol} per transaction`);
    const perPeriod = parseAgentAmount(c.perPeriod || '0', c.asset.decimals, `${c.asset.symbol} per ${periodText(period)}`);
    if (perTx > perPeriod) throw new AgentWalletError(`${c.asset.symbol}: the amount per transaction is above the amount per ${periodText(period)}.`);
    if (caps.some((x) => same(x.asset, c.asset.address))) throw new AgentWalletError(`${c.asset.symbol} is listed twice.`);
    caps.push({ asset: getAddress(c.asset.address), perTx, perPeriod, period });
    summary.push(`${c.asset.symbol}: at most ${formatUnits(perTx, c.asset.decimals)} in one transaction and ${formatUnits(perPeriod, c.asset.decimals)} every ${periodText(period)}.`);
  }
  if (!caps.length) throw new AgentWalletError('Set a limit for at least one asset. The agent cannot move an asset without a limit.');
  if (caps.length > AGENT_MAX_ASSETS) throw new AgentWalletError(`At most ${AGENT_MAX_ASSETS} assets.`);
  const recipients = (i.recipients?.length ? i.recipients.map((r) => strictAddress(r, 'Recipient')) : [owner]).filter((v, k, arr) => arr.findIndex((x) => same(x, v)) === k);
  if (recipients.length > AGENT_MAX_LIST) throw new AgentWalletError(`At most ${AGENT_MAX_LIST} recipients.`);
  const validUntil = validUntilFor(i.agentValidDays, i.now);
  const version: AgentWalletVersion = i.version === 2 ? 2 : 1;
  const d = version === 2 ? (({ rules, spenders, labels }) => ({ rules: rules.map(ruleFromV2), spenders, labels }))(agentWalletV2DefaultRules(i.chainId)) : defaultAgentRules(i.chainId);
  const names = [...new Set(Object.values(d.labels).map((n) => (/privacy pool/.test(n) ? 'Omega privacy pools (only with notes you register)' : n)))].map((n) => `the ${n}`);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? 'no Omega contract on this network');
  if (version === 2) summary.push(`The limits are rolling: in any ${periodText(period)}, never more than the amount per ${periodText(period)} leaves, counted from each spend. Above a limit the agent can only send you a request; nothing moves until you approve it.`);
  summary.push(`Besides sending to your recipients, the agent can only use ${list}. Swapped tokens always come back to this wallet.`);
  summary.push(`It can only pay or bridge to: ${recipients.map((r) => (same(r, owner) ? `${r} (you)` : r)).join(', ')}.`);
  summary.push(`The agent key ${agent} works until ${day(validUntil)}. You can pause, withdraw or revoke at any time.`);
  if (version === 2 && d.rules.length > AGENT_V2_MAX_RULES) throw new AgentWalletError('Too many default rules for one wallet.');
  // Security review 2026-12: the default policy must pass the same checks shown for existing wallets. v2 refuses any
  // problem (a regression guard); v1's one-check Across rule is stated to the owner instead.
  const problems = agentPolicyProblems(i.chainId, version, { rules: d.rules, caps });
  if (version === 2 && problems.length) throw new AgentWalletError(`The default policy failed a safety check: ${problems.join(' ')}`);
  summary.push(...problems);
  return { chainId: i.chainId, version, owner, agent, validUntil, salt: i.salt ?? agentSaltFor(undefined), policy: { agents: [{ agent, validUntil }], caps, rules: d.rules, spenders: d.spenders, recipients, ...(version === 2 ? { notes: [] } : {}) }, summary };
}

const AGENT_V2_MAX_RULES = 32;

/** createWallet calldata for the factory of the plan's version. */
export function encodeCreateAgentWallet(plan: Pick<AgentWalletPlan, 'version' | 'owner' | 'salt' | 'policy'>): Hex {
  return plan.version === 2
    ? encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'createWallet', args: [plan.owner, plan.salt, agentPolicyV2(plan.policy)] })
    : encodeFunctionData({ abi: AGENT_WALLET_FACTORY_ABI, functionName: 'createWallet', args: [plan.owner, plan.salt, agentPolicyV1(plan.policy)] });
}

/** The address the factory will give the wallet (predictWallet on the factory of the plan's version). */
export async function predictAgentWalletAddress(client: PublicClient, factory: Address, plan: Pick<AgentWalletPlan, 'version' | 'owner' | 'salt' | 'policy'>): Promise<Address> {
  return plan.version === 2
    ? ((await client.readContract({ address: factory, abi: AGENT_WALLET_V2_ABI, functionName: 'predictWallet', args: [plan.owner, plan.salt, agentPolicyV2(plan.policy)] })) as Address)
    : ((await client.readContract({ address: factory, abi: AGENT_WALLET_FACTORY_ABI, functionName: 'predictWallet', args: [plan.owner, plan.salt, agentPolicyV1(plan.policy)] })) as Address);
}

export function buildCreateAgentWalletTx(factory: Address, plan: AgentWalletPlan): AgentOwnerTx {
  return {
    chainId: plan.chainId,
    to: getAddress(factory),
    data: encodeCreateAgentWallet(plan),
    value: 0n,
    description: `Create ${plan.version === 2 ? 'a v2 agent wallet (rolling limits, requests above them)' : 'an agent wallet'} for ${plan.agent}, owned by you (${plan.owner})`,
  };
}

export type AgentOwnerAction =
  | { kind: 'setCap'; asset: AgentAssetInfo; perTx: bigint; perPeriod: bigint; period: number }
  | { kind: 'removeCap'; asset: AgentAssetInfo }
  | { kind: 'setAgent'; agent: Address; validUntil: bigint }
  | { kind: 'revokeAgent'; agent: Address }
  | { kind: 'pause' }
  | { kind: 'unpause' }
  | { kind: 'setRecipient'; recipient: Address; allowed: boolean }
  | { kind: 'withdraw'; asset: AgentAssetInfo; to: Address; amount: bigint }
  /** v2: run a pending request exactly as proposed (the caps do not apply; every other check does). */
  | { kind: 'approveProposal'; hash: Hex; calls: AgentCall[]; summary?: string }
  /** v2: refuse a pending request. */
  | { kind: 'rejectProposal'; hash: Hex }
  /** v2: register (or take back) one-time privacy-pool notes the agent may deposit with. */
  | { kind: 'setNotes'; notes: bigint[]; allowed: boolean };

/** BN254 scalar field: a privacy-pool precommitment is below it and non-zero. */
const SNARK_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

/** One owner transaction to the wallet itself (no ETH). */
export function buildAgentOwnerTx(chainId: number, wallet: Address, a: AgentOwnerAction): AgentOwnerTx {
  const call = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: AGENT_WALLET_ABI, functionName: functionName as never, args: args as never });
  const call2 = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: functionName as never, args: args as never });
  const tx = (data: Hex, description: string): AgentOwnerTx => ({ chainId, to: getAddress(wallet), data, value: 0n, description });
  switch (a.kind) {
    case 'approveProposal':
      if (!/^0x[0-9a-fA-F]{64}$/.test(a.hash)) throw new AgentWalletError('A request is named by its 32-byte hash.');
      if (!a.calls.length || a.calls.length > AGENT_MAX_CALLS) throw new AgentWalletError(`A request has 1 to ${AGENT_MAX_CALLS} calls.`);
      return tx(call2('approveProposal', [a.hash, a.calls.map((c) => ({ target: c.target, value: c.value, data: c.data }))]), `Approve the agent’s request ${a.hash.slice(0, 10)}…${a.summary ? `: ${a.summary}` : ''} (runs once, now; the limits do not apply to it)`);
    case 'rejectProposal':
      if (!/^0x[0-9a-fA-F]{64}$/.test(a.hash)) throw new AgentWalletError('A request is named by its 32-byte hash.');
      return tx(call2('rejectProposal', [a.hash]), `Reject the agent’s request ${a.hash.slice(0, 10)}… (nothing moves)`);
    case 'setNotes': {
      if (!a.notes.length || a.notes.length > 32) throw new AgentWalletError('Register 1 to 32 notes at a time.');
      for (const n of a.notes) if (n <= 0n || n >= SNARK_FIELD) throw new AgentWalletError('A note commitment (precommitment) is a non-zero number below the BN254 field size.');
      if (new Set(a.notes.map(String)).size !== a.notes.length) throw new AgentWalletError('A note is listed twice.');
      return tx(call2('setNotes', [a.notes, a.allowed]), a.allowed ? `Let the agent deposit into an Omega privacy pool with ${a.notes.length} one-time note${a.notes.length === 1 ? '' : 's'} only you can withdraw` : `Take back ${a.notes.length} unused privacy note${a.notes.length === 1 ? '' : 's'}`);
    }
    case 'setCap':
      if (a.perTx > a.perPeriod) throw new AgentWalletError(`${a.asset.symbol}: the amount per transaction is above the amount per period.`);
      if (a.perPeriod >= 2n ** 128n) throw new AgentWalletError(`${a.asset.symbol}: too large.`);
      agentPeriodSeconds(a.period / 3600);
      return tx(call('setCap', [a.asset.address, a.perTx, a.perPeriod, a.period]), `Set the ${a.asset.symbol} limit: at most ${formatUnits(a.perTx, a.asset.decimals)} in one transaction and ${formatUnits(a.perPeriod, a.asset.decimals)} every ${periodText(a.period)}`);
    case 'removeCap':
      return tx(call('removeCap', [a.asset.address]), same(a.asset.address, AGENT_ETH_ASSET) ? 'Set the ETH limit to zero: the agent can no longer move ETH' : `Remove the ${a.asset.symbol} limit: the agent can no longer move ${a.asset.symbol}`);
    case 'setAgent':
      return tx(call('setAgent', [a.agent, a.validUntil]), `Let ${a.agent} operate the wallet until ${day(a.validUntil)}`);
    case 'revokeAgent':
      return tx(call('revokeAgent', [a.agent]), `Remove the agent ${a.agent} now`);
    case 'pause':
      return tx(call('setPaused', [true]), 'Pause the wallet: every agent stops until you unpause it');
    case 'unpause':
      return tx(call('setPaused', [false]), 'Unpause the wallet: agents can act again within their limits');
    case 'setRecipient':
      return tx(call('setRecipient', [a.recipient, a.allowed]), `${a.allowed ? 'Allow the agent to pay' : 'Stop the agent paying'} ${a.recipient}`);
    case 'withdraw':
      if (a.amount <= 0n) throw new AgentWalletError('Enter an amount above zero.');
      return tx(call('withdraw', [a.asset.address, a.to, a.amount]), `Withdraw ${formatUnits(a.amount, a.asset.decimals)} ${a.asset.symbol} to ${a.to}`);
  }
}

/** A deposit from the owner's own wallet: a plain ETH send to the wallet, or an ERC-20 transfer to it. */
export function buildAgentDepositTx(chainId: number, wallet: Address, asset: AgentAssetInfo, amount: bigint): AgentOwnerTx {
  if (amount <= 0n) throw new AgentWalletError('Enter an amount above zero.');
  const description = `Deposit ${formatUnits(amount, asset.decimals)} ${asset.symbol} into the agent wallet ${getAddress(wallet)}`;
  if (same(asset.address, AGENT_ETH_ASSET)) return { chainId, to: getAddress(wallet), data: '0x', value: amount, description };
  return { chainId, to: getAddress(asset.address), data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [getAddress(wallet), amount] }), value: 0n, description };
}

/** Owner functions the app sends to an agent wallet, by selector. */
export const AGENT_OWNER_FUNCTIONS: Readonly<Record<string, string>> = Object.fromEntries(
  ['setCap', 'removeCap', 'setAgent', 'revokeAgent', 'setPaused', 'setRecipient', 'withdraw'].map((n) => {
    const item = AGENT_WALLET_ABI.find((x) => x.type === 'function' && x.name === n)!;
    return [toFunctionSelector(item as never).toLowerCase(), n];
  }),
);
/** Owner functions only v2 wallets have, by selector (approve or reject a request, register privacy notes). */
export const AGENT_OWNER_FUNCTIONS_V2: Readonly<Record<string, string>> = Object.fromEntries(
  ['approveProposal', 'rejectProposal', 'setNotes'].map((n) => {
    const item = AGENT_WALLET_V2_ABI.find((x) => x.type === 'function' && x.name === n)!;
    return [toFunctionSelector(item as never).toLowerCase(), n];
  }),
);
export const AGENT_CREATE_WALLET_SELECTOR = toFunctionSelector(AGENT_WALLET_FACTORY_ABI.find((x) => x.type === 'function' && x.name === 'createWallet') as never).toLowerCase() as Hex;
export const AGENT_CREATE_WALLET_V2_SELECTOR = toFunctionSelector(AGENT_WALLET_V2_ABI.find((x) => x.type === 'function' && x.name === 'createWallet') as never).toLowerCase() as Hex;
export const ERC20_TRANSFER_SELECTOR = TRANSFER as Hex;

/** Decodes an owner call (or a factory createWallet call) for a review; null when it is not one. */
export function decodeAgentOwnerCall(data: Hex): { fn: string; args: readonly unknown[] } | null {
  const sel = data.slice(0, 10).toLowerCase();
  if (AGENT_OWNER_FUNCTIONS_V2[sel] || sel === AGENT_CREATE_WALLET_V2_SELECTOR) {
    try {
      const d = decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data });
      return { fn: d.functionName, args: (d.args ?? []) as readonly unknown[] };
    } catch {
      return null;
    }
  }
  try {
    const d = decodeFunctionData({ abi: AGENT_WALLET_ABI, data });
    if (!AGENT_OWNER_FUNCTIONS[data.slice(0, 10).toLowerCase()]) return null;
    return { fn: d.functionName, args: (d.args ?? []) as readonly unknown[] };
  } catch {
    try {
      const d = decodeFunctionData({ abi: AGENT_WALLET_FACTORY_ABI, data });
      return d.functionName === 'createWallet' ? { fn: 'createWallet', args: d.args as readonly unknown[] } : null;
    } catch {
      return null;
    }
  }
}

/**
 * The gas limit the app sets on an owner transaction: the node's estimate with a margin, never at or above the
 * per-transaction cap of Base (2^24). Throws when even the estimate is too high.
 */
export function agentGasLimit(estimate: bigint): bigint {
  if (estimate >= AGENT_GAS_LIMIT_CAP) throw new AgentWalletError(`This needs ${estimate} gas, above the ${AGENT_GAS_LIMIT_CAP} limit.`);
  const g = (estimate * 13n) / 10n + 30_000n;
  return g < AGENT_GAS_LIMIT_CAP ? g : AGENT_GAS_LIMIT_CAP;
}

/** Plain words for the cap table: what is left now, and when the window resets. */
export function capRemainingText(c: AgentWalletCap, a: AgentAssetInfo, now: bigint, version: AgentWalletVersion = 1): { left: string; resets: string | null } {
  if (c.perPeriod === 0n) return { left: 'Agent can’t move it', resets: null };
  // v2: a rolling window; what is left is what remaining() says, and `resets` is when more frees up.
  if (version === 2) return { left: `${formatUnits(c.remainingInWindow, a.decimals)} ${a.symbol}`, resets: c.resetsAt > now && c.remainingInWindow < c.perPeriod ? new Date(Number(c.resetsAt) * 1000).toISOString() : null };
  const fresh = c.windowStart === 0n || now >= c.windowStart + BigInt(c.period);
  const left = fresh ? c.perPeriod : c.remainingInWindow;
  return { left: `${formatUnits(left, a.decimals)} ${a.symbol}`, resets: !fresh && c.resetsAt > 0n ? new Date(Number(c.resetsAt) * 1000).toISOString() : null };
}

/** True if `gas` is a usable explicit gas limit for Base (below the cap). */
export function belowGasCap(gas: bigint | undefined): boolean {
  return gas !== undefined && gas > 0n && gas < TX_GAS_CAP;
}

// ------------------------------------------------------------------------------------------------ v2: requests above the caps
export type AgentProposalStatus = 'pending' | 'executed' | 'rejected' | 'cancelled' | 'expired';

export interface AgentProposal {
  hash: Hex;
  agent: Address;
  id: bigint;
  expiresAt: bigint;
  status: AgentProposalStatus;
  calls: AgentCall[];
  block: bigint;
  txHash: Hex | null;
}

const PROPOSED_EVENT = AGENT_WALLET_V2_ABI.find((x) => x.type === 'event' && x.name === 'Proposed')!;

/**
 * The block from which a search for open requests must start: no request older than the longest expiry (7 days) can
 * still be pending. Estimated from the block times of the chain (two headers), with an hour and 10% to spare.
 */
export async function agentProposalSearchStart(client: PublicClient, head: bigint, seconds = AGENT_PROPOSAL_MAX_TTL_SECONDS + 3600): Promise<bigint> {
  const sample = head > 100_000n ? 100_000n : head;
  if (sample === 0n) return 0n;
  const [a, b] = await Promise.all([client.getBlock({ blockNumber: head - sample }), client.getBlock({ blockNumber: head })]);
  const dt = Number(b.timestamp - a.timestamp);
  if (dt <= 0) return head > 1_000_000n ? head - 1_000_000n : 0n;
  const blocks = BigInt(Math.ceil(((seconds * Number(sample)) / dt) * 1.1));
  return head > blocks ? head - blocks : 0n;
}

type RawLog = { address?: Address; data: Hex; topics: readonly Hex[]; blockNumber: bigint | null; transactionHash: Hex | null };

/** The Proposed events of `wallet` among `logs`, decoded (others ignored). */
function decodeProposed(wallet: Address, logs: readonly RawLog[]): Omit<AgentProposal, 'status'>[] {
  const out: Omit<AgentProposal, 'status'>[] = [];
  for (const l of logs) {
    if (l.address && !same(l.address, wallet)) continue;
    try {
      const ev = decodeEventLog({ abi: AGENT_WALLET_V2_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
      if (ev.eventName !== 'Proposed') continue;
      const a = ev.args as { hash: Hex; agent: Address; id: bigint; expiresAt: bigint; calls: readonly { target: Address; value: bigint; data: Hex }[] };
      if (out.some((x) => x.hash === a.hash)) continue;
      out.push({ hash: a.hash, agent: getAddress(a.agent), id: a.id, expiresAt: a.expiresAt, calls: a.calls.map((c) => ({ target: getAddress(c.target), value: c.value, data: c.data })), block: l.blockNumber ?? 0n, txHash: l.transactionHash ?? null });
    } catch {
      /* not a Proposed event of this ABI */
    }
  }
  return out;
}

/** Each request with its status read from the wallet now: `pending` only while open and before the expiry. */
async function withStatus(client: PublicClient, wallet: Address, found: readonly Omit<AgentProposal, 'status'>[]): Promise<AgentProposal[]> {
  if (!found.length) return [];
  const now = (await client.getBlock()).timestamp;
  const out = await Promise.all(
    found.map(async (p) => {
      const r = (await client.readContract({ address: wallet, abi: AGENT_WALLET_V2_ABI, functionName: 'proposals', args: [p.hash] })) as readonly [Address, bigint, number, bigint];
      // The wallet must know this request under this hash and id: a receipt of another wallet's request proves nothing.
      if (Number(r[2]) === 0 || r[3] !== p.id) return null;
      const stored = AGENT_PROPOSAL_STATUS[Number(r[2]) as 1 | 2 | 3 | 4];
      const status: AgentProposalStatus = stored === 'pending' && now > p.expiresAt ? 'expired' : (stored ?? 'expired');
      return { ...p, status };
    }),
  );
  return out.filter((x): x is AgentProposal => !!x).sort((a, b) => (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
}

/**
 * The requests made on `wallet` in the given transactions, from their receipts (eth_getTransactionReceipt, which every
 * RPC answers, also Base's public one). For a request the agent reports by its transaction hash, or hashes from an
 * index: each is checked against the wallet (same hash and id), so a wrong hint is dropped, never trusted.
 */
export async function agentProposalsFromTxs(client: PublicClient, wallet: Address, txHashes: readonly Hex[]): Promise<AgentProposal[]> {
  const uniq = [...new Set(txHashes.map((h) => h.toLowerCase() as Hex))].filter((h) => /^0x[0-9a-f]{64}$/.test(h)).slice(0, 64);
  const receipts = await Promise.all(uniq.map((hash) => client.getTransactionReceipt({ hash }).catch(() => null)));
  const logs: RawLog[] = [];
  for (const r of receipts) if (r && r.status === 'success') for (const l of r.logs) logs.push({ address: l.address, data: l.data, topics: l.topics, blockNumber: l.blockNumber, transactionHash: l.transactionHash });
  return withStatus(client, wallet, decodeProposed(wallet, logs));
}

export interface AgentProposalSearch {
  wallet: Address;
  /** First block to search (default: the creation block when given, and for pending ones no older than 7 days). */
  fromBlock?: bigint;
  toBlock?: bigint;
  /** A block no later than the wallet's creation (agentWalletCreationBlock): nothing older is searched. */
  createdBlock?: bigint;
  /** Transactions that made requests (reported by the agent or from an index): read first, from their receipts. */
  txHashes?: readonly Hex[];
  /** Only this request (its hash is an indexed topic: a narrower search). */
  hash?: Hex;
  rangeSize?: bigint;
  /** Searches at most the newest rangeSize x maxRanges blocks. */
  maxRanges?: number;
  search?: AgentLogSearch;
  onlyPending?: boolean;
  /** proposalCount() of the wallet: the search stops once every request is found, and is skipped when it is 0. */
  proposalCount?: bigint;
}

export interface AgentProposalResult {
  proposals: AgentProposal[];
  /** False when the log search was refused: only what the receipts showed is listed. */
  complete: boolean;
  /** The node's refusal, when the log search failed. */
  searchError: string | null;
}

/**
 * Requests an agent made on a v2 wallet (Proposed events, which carry the exact calls), with their status read on
 * chain, newest first. First from the receipts of `txHashes`; then, unless they already cover every request
 * (proposalCount), a log search of the window that can still hold what is asked for: for pending requests the last
 * 7 days (no request lives longer), never before the wallet's creation block. The search adapts to the RPC
 * (searchAgentLogs). A refused search is reported (`complete: false`), not thrown.
 */
export async function searchAgentProposals(client: PublicClient, i: AgentProposalSearch): Promise<AgentProposalResult> {
  if (i.proposalCount === 0n) return { proposals: [], complete: true, searchError: null };
  const fromTxs = i.txHashes?.length ? await agentProposalsFromTxs(client, i.wallet, i.txHashes) : [];
  const pick = (all: AgentProposal[]) => (i.hash ? all.filter((p) => p.hash.toLowerCase() === i.hash!.toLowerCase()) : i.onlyPending ? all.filter((p) => p.status === 'pending') : all);
  const covered = (n: number) => (i.hash ? n > 0 : i.proposalCount !== undefined && BigInt(n) >= i.proposalCount);
  if (covered(pick(fromTxs).length) || (!i.hash && covered(fromTxs.length))) return { proposals: pick(fromTxs), complete: true, searchError: null };
  const head = i.toBlock ?? (await client.getBlockNumber());
  let start = i.fromBlock ?? (i.onlyPending || i.hash || i.createdBlock === undefined ? await agentProposalSearchStart(client, head) : i.createdBlock);
  if (i.createdBlock !== undefined && i.createdBlock > start) start = i.createdBlock;
  const size = i.search?.rangeSize ?? i.rangeSize ?? 5_000_000n;
  if (i.maxRanges !== undefined) {
    const bound = head - size * BigInt(i.maxRanges) + 1n;
    if (bound > start) start = bound;
  }
  let logs: RawLog[] = [];
  let searchError: string | null = null;
  if (start <= head) {
    try {
      const seen = new Set(fromTxs.map((p) => p.hash.toLowerCase()));
      logs = await searchAgentLogs(
        (fromBlock, toBlock) => (client.getLogs as (q: unknown) => Promise<RawLog[]>)({ address: i.wallet, event: PROPOSED_EVENT, ...(i.hash ? { args: { hash: i.hash } } : {}), fromBlock, toBlock }),
        start,
        head,
        {
          ...i.search,
          rangeSize: size,
          // Newest first: once every request the wallet ever made (proposalCount), or the one asked for, is found, older ranges hold none.
          stop: (found) => {
            for (const l of found) if (l.topics[1]) seen.add(l.topics[1].toLowerCase());
            return i.hash ? seen.has(i.hash.toLowerCase()) : i.proposalCount !== undefined && BigInt(seen.size) >= i.proposalCount;
          },
        },
      );
    } catch (e) {
      const x = e as { details?: string; shortMessage?: string; message?: string };
      searchError = (x.details || x.shortMessage || x.message?.split('\n')[0] || 'the network refused the event search').slice(0, 200);
    }
  }
  const fromLogs = await withStatus(client, i.wallet, decodeProposed(i.wallet, logs).filter((p) => !fromTxs.some((x) => x.hash === p.hash)));
  const all = [...fromTxs, ...fromLogs].sort((a, b) => (b.id > a.id ? 1 : b.id < a.id ? -1 : 0));
  return { proposals: pick(all), complete: searchError === null, searchError };
}

/**
 * searchAgentProposals as a list. Throws when the log search was refused and the receipts showed nothing (the caller
 * says the network refused the search).
 */
export async function listAgentProposals(client: PublicClient, i: AgentProposalSearch): Promise<AgentProposal[]> {
  const r = await searchAgentProposals(client, i);
  if (r.searchError !== null && !r.proposals.length) throw new AgentWalletError(`The network refused the event search for requests: ${r.searchError}`);
  return r.proposals;
}

/** A request's on-chain record (proposals(hash)); status 'none' when the wallet has no request with this hash. */
export async function readAgentProposal(client: PublicClient, wallet: Address, hash: Hex): Promise<{ agent: Address; expiresAt: bigint; id: bigint; status: AgentProposalStatus | 'none'; now: bigint }> {
  const [r, block] = await Promise.all([client.readContract({ address: wallet, abi: AGENT_WALLET_V2_ABI, functionName: 'proposals', args: [hash] }) as Promise<readonly [Address, bigint, number, bigint]>, client.getBlock()]);
  const code = Number(r[2]);
  const stored = code === 0 ? 'none' : AGENT_PROPOSAL_STATUS[code as 1 | 2 | 3 | 4];
  return { agent: getAddress(r[0]), expiresAt: r[1], id: r[3], status: stored === 'pending' && block.timestamp > r[1] ? 'expired' : (stored ?? 'none'), now: block.timestamp };
}

const KNOWN_FUNCTIONS: Readonly<Record<string, string>> = {
  '0x095ea7b3': 'approve',
  '0xa9059cbb': 'transfer',
  '0x7b939232': 'Across depositV3',
  '0xad5425c6': 'Across deposit',
  '0x0efe6a8b': 'privacy pool deposit',
};

/**
 * One call of a request in plain words, for the owner's review: who is called (named when it is an Omega contract of
 * the chain), what function, and ETH or token amounts leaving (approve and transfer amounts in base units unless the
 * asset is given in `assets`).
 */
export function describeAgentCall(chainId: number, c: AgentCall, assets: readonly AgentAssetInfo[] = [], version: AgentWalletVersion = 2): string {
  const labels = version === 2 ? agentWalletV2DefaultRules(chainId).labels : defaultAgentRules(chainId).labels;
  const name = labels[lc(c.target)];
  const tok = assets.find((x) => same(x.address, c.target));
  const amt = (v: bigint, a?: AgentAssetInfo) => (a ? `${formatUnits(v, a.decimals)} ${a.symbol}` : `${v} base units of ${c.target}`);
  const eth = c.value > 0n ? ` with ${formatUnits(c.value, 18)} ETH` : '';
  if (c.data === '0x' || c.data.length === 2) return `Send ${formatUnits(c.value, 18)} ETH to ${c.target}`;
  const sel = c.data.slice(0, 10).toLowerCase();
  if ((sel === APPROVE || sel === TRANSFER) && c.data.length === 2 + 68 * 2) {
    const to = addrAt(c.data, 0n);
    const v = word(c.data, 32n) ?? 0n;
    const who = to ? (labels[lc(to)] ? `${labels[lc(to)]} (${to})` : to) : '?';
    return sel === APPROVE ? `Allow ${who} to take ${amt(v, tok)} (used up in the same batch)` : `Transfer ${amt(v, tok)} to ${who}`;
  }
  const fn = KNOWN_FUNCTIONS[sel] ?? sel;
  const warn = acrossCallProblem(c.data);
  return `Call ${fn} on ${name ? `${name} (${c.target})` : c.target}${eth}${warn ? `. WARNING: ${warn.replace(/^call \d+ /, 'it ')}` : ''}`;
}
