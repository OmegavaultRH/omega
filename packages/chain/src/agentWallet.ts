/**
 * Omega agent wallets (contracts/src/agents, docs/agents/agent-wallets.md): an account an agent operates within caps its
 * owner set on chain. Shared by the web app (owner side: list, create, manage) and the MCP server (agent side): the ABIs,
 * the default policy for a chain, reading a wallet, the wallet's own call check (locally), owner transaction builders
 * and plain-words descriptions. Browser-safe: pure builders and reads; nothing here signs, sends or touches a key.
 * Chain-agnostic: Robinhood Chain (4663) and Base (8453).
 */
import {
  decodeErrorResult,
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
import { TX_GAS_CAP } from './stagedVault.ts';
import { universalAdapterFor } from './universalSwapLive.ts';

export class AgentWalletError extends Error {}

export const AGENT_CHAINS: Readonly<Record<number, { name: string; defaultRpc: string }>> = {
  4663: { name: 'Robinhood Chain', defaultRpc: 'https://rpc.mainnet.chain.robinhood.com' },
  8453: { name: 'Base', defaultRpc: 'https://mainnet.base.org' },
};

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
  check: number;
  inTuple: boolean;
  arg: number;
  field: number;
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
}

const lc = (a: string) => a.toLowerCase();
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && lc(a) === lc(b);

/** The factory in the deployments file of `chainId`, if Omega deployed it there. */
export function agentWalletFactory(chainId: number): Address | undefined {
  return omegaDeployment(chainId, 'agentWalletFactory');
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
  windowStart: bigint;
  spent: bigint;
  remainingPerTx: bigint;
  remainingInWindow: bigint;
  resetsAt: bigint;
  balance: bigint;
}
export interface AgentWalletState {
  chainId: number;
  wallet: Address;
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
}

export async function readAgentWallet(client: PublicClient, chainId: number, wallet: Address, factory: Address | undefined): Promise<AgentWalletState> {
  const code = await client.getCode({ address: wallet });
  if (!code || code === '0x') throw new AgentWalletError(`${wallet} has no contract on chain ${chainId}: no agent wallet there (create it first).`);
  const rd = <T>(functionName: string, args: unknown[] = []) => client.readContract({ address: wallet, abi: AGENT_WALLET_ABI, functionName: functionName as never, args: args as never }) as Promise<T>;
  let owner: Address;
  try {
    owner = await rd<Address>('owner');
  } catch {
    throw new AgentWalletError(`${wallet} is not an Omega agent wallet (it does not answer owner()).`);
  }
  const [pendingOwner, paused, policyNonce, ag, assets, rules, spenders, recipients, block, fromFactory] = await Promise.all([
    rd<Address>('pendingOwner'),
    rd<boolean>('paused'),
    rd<bigint>('policyNonce'),
    rd<readonly [readonly Address[], readonly bigint[]]>('agents'),
    rd<readonly Address[]>('cappedAssets'),
    rd<readonly AgentRule[]>('rules'),
    rd<readonly Address[]>('spenders'),
    rd<readonly Address[]>('recipients'),
    client.getBlock(),
    factory ? (client.readContract({ address: factory, abi: AGENT_WALLET_FACTORY_ABI, functionName: 'isWallet', args: [wallet] }) as Promise<boolean>) : Promise.resolve(null),
  ]);
  const now = block.timestamp;
  const caps = await Promise.all(
    [AGENT_ETH_ASSET, ...assets].map(async (asset) => {
      const [c, r, balance] = await Promise.all([
        rd<readonly [bigint, bigint, number, bigint, bigint]>('cap', [asset]),
        rd<readonly [bigint, bigint, bigint]>('remaining', [asset]),
        asset === AGENT_ETH_ASSET ? client.getBalance({ address: wallet }) : (client.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [wallet] }) as Promise<bigint>),
      ]);
      return { asset: getAddress(asset), perTx: c[0], perPeriod: c[1], period: Number(c[2]), windowStart: c[3], spent: c[4], remainingPerTx: r[0], remainingInWindow: r[1], resetsAt: r[2], balance };
    }),
  );
  return {
    chainId,
    wallet: getAddress(wallet),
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

/**
 * The agent wallets the factory created for `owner`, from its WalletCreated events (the owner is an indexed topic), from
 * the factory's deployment block to `toBlock`, newest range first. Some public RPCs refuse log searches; then this
 * throws and the caller falls back to the wallets it already knows. Wallets whose ownership moved are still listed here:
 * the caller reads owner() before offering owner actions.
 */
export async function findAgentWallets(client: PublicClient, i: { chainId: number; owner: Address; factory: Address; toBlock?: bigint; fromBlock?: bigint; rangeSize?: bigint; maxRanges?: number }): Promise<Address[]> {
  const head = i.toBlock ?? (await client.getBlockNumber());
  const start = i.fromBlock ?? AGENT_FACTORY_DEPLOY_BLOCK[i.chainId] ?? 0n;
  if (start > head) return [];
  let ranges = agentLogRanges(start, head, i.rangeSize ?? 5_000_000n).reverse();
  if (i.maxRanges !== undefined) ranges = ranges.slice(0, i.maxRanges);
  const out: Address[] = [];
  for (const [fromBlock, toBlock] of ranges) {
    const logs = await client.getLogs({ address: i.factory, event: AGENT_WALLET_CREATED_EVENT, args: { owner: i.owner }, fromBlock, toBlock });
    for (const l of logs) {
      const w = l.args.wallet;
      if (w && same(l.args.owner, i.owner) && !out.some((x) => same(x, w))) out.push(getAddress(w));
    }
  }
  return out;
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

type PolicyView = Pick<AgentWalletState, 'wallet' | 'rules' | 'spenders' | 'recipients' | 'caps'>;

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
  if (r.check !== AGENT_CHECK.none) {
    const ptr = r.inTuple ? word(c.data, BigInt(r.arg) * 32n) : 0n;
    const a = ptr === null ? null : addrAt(c.data, r.inTuple ? ptr + BigInt(r.field) * 32n : BigInt(r.arg) * 32n);
    if (!a) return { problem: `call ${i + 1} has malformed calldata` };
    if (!same(a, s.wallet) && (r.check === AGENT_CHECK.self || !s.recipients.some((x) => same(x, a)))) {
      return { problem: r.check === AGENT_CHECK.self ? `call ${i + 1} would send the output to ${a}; for this rule it must come back to the agent wallet` : `call ${i + 1} pays ${a}, which is not an allowlisted recipient` };
    }
  }
  return {};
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

export function decodeAgentExecute(data: Hex): AgentCall[] {
  const d = decodeFunctionData({ abi: AGENT_WALLET_ABI, data });
  if (d.functionName !== 'execute') throw new AgentWalletError('This is not an agent wallet execute call.');
  return (d.args[0] as readonly { target: Address; value: bigint; data: Hex }[]).map((c) => ({ target: getAddress(c.target), value: c.value, data: c.data }));
}

/** Plain text for a wallet revert. */
export function explainAgentRevert(data: Hex | undefined, fmtAsset: (a: string, v: bigint) => string = (a, v) => `${v} of ${a}`): string {
  if (!data || data === '0x') return 'reverted without a reason';
  try {
    const e = decodeErrorResult({ abi: AGENT_WALLET_ABI, data });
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
}

export interface AgentWalletPlan {
  chainId: number;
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
  if (!AGENT_CHAINS[i.chainId]) throw new AgentWalletError(`Agent wallets run on Robinhood Chain (4663) and Base (8453), not chain ${i.chainId}.`);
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
  const d = defaultAgentRules(i.chainId);
  const names = Object.values(d.labels).map((n) => `the ${n}`);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : (names[0] ?? 'no Omega contract on this network');
  summary.push(`Besides sending to your recipients, the agent can only use ${list}. Swapped tokens always come back to this wallet.`);
  summary.push(`It can only pay or bridge to: ${recipients.map((r) => (same(r, owner) ? `${r} (you)` : r)).join(', ')}.`);
  summary.push(`The agent key ${agent} works until ${day(validUntil)}. You can pause, withdraw or revoke at any time.`);
  return { chainId: i.chainId, owner, agent, validUntil, salt: i.salt ?? agentSaltFor(undefined), policy: { agents: [{ agent, validUntil }], caps, rules: d.rules, spenders: d.spenders, recipients }, summary };
}

export function buildCreateAgentWalletTx(factory: Address, plan: AgentWalletPlan): AgentOwnerTx {
  return {
    chainId: plan.chainId,
    to: getAddress(factory),
    data: encodeFunctionData({ abi: AGENT_WALLET_FACTORY_ABI, functionName: 'createWallet', args: [plan.owner, plan.salt, plan.policy] }),
    value: 0n,
    description: `Create an agent wallet for ${plan.agent}, owned by you (${plan.owner})`,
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
  | { kind: 'withdraw'; asset: AgentAssetInfo; to: Address; amount: bigint };

/** One owner transaction to the wallet itself (no ETH). */
export function buildAgentOwnerTx(chainId: number, wallet: Address, a: AgentOwnerAction): AgentOwnerTx {
  const call = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: AGENT_WALLET_ABI, functionName: functionName as never, args: args as never });
  const tx = (data: Hex, description: string): AgentOwnerTx => ({ chainId, to: getAddress(wallet), data, value: 0n, description });
  switch (a.kind) {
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
export const AGENT_CREATE_WALLET_SELECTOR = toFunctionSelector(AGENT_WALLET_FACTORY_ABI.find((x) => x.type === 'function' && x.name === 'createWallet') as never).toLowerCase() as Hex;
export const ERC20_TRANSFER_SELECTOR = TRANSFER as Hex;

/** Decodes an owner call (or a factory createWallet call) for a review; null when it is not one. */
export function decodeAgentOwnerCall(data: Hex): { fn: string; args: readonly unknown[] } | null {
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
export function capRemainingText(c: AgentWalletCap, a: AgentAssetInfo, now: bigint): { left: string; resets: string | null } {
  if (c.perPeriod === 0n) return { left: 'Agent can’t move it', resets: null };
  const fresh = c.windowStart === 0n || now >= c.windowStart + BigInt(c.period);
  const left = fresh ? c.perPeriod : c.remainingInWindow;
  return { left: `${formatUnits(left, a.decimals)} ${a.symbol}`, resets: !fresh && c.resetsAt > 0n ? new Date(Number(c.resetsAt) * 1000).toISOString() : null };
}

/** True if `gas` is a usable explicit gas limit for Base (below the cap). */
export function belowGasCap(gas: bigint | undefined): boolean {
  return gas !== undefined && gas > 0n && gas < TX_GAS_CAP;
}
