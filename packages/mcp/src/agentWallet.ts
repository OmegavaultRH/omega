/**
 * Omega agent wallets (contracts/src/agents, docs/agents/agent-wallets.md): an account an agent operates within caps
 * its owner set on chain. Here: the ABIs, the default policy for a chain, reading a wallet, building owner
 * transactions (unsigned), and wrapping a built swap / bridge / send in `execute` for the agent key, after checking the
 * allowlist and the remaining caps locally and simulating the batch, so the agent gets a clear refusal, not a revert.
 * Chain-agnostic: Robinhood Chain (4663) and Base (8453).
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  decodeErrorResult,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  isAddress,
  keccak256,
  parseAbi,
  toFunctionSelector,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { feeWrapperDeployment, omegaDeployment, universalAdapterFor } from '@omega/chain';
import { formatUnits, parseUnits } from '@omega/domain';

export class AgentWalletError extends Error {}

export const AGENT_CHAINS: Readonly<Record<number, { name: string; defaultRpc: string }>> = {
  4663: { name: 'Robinhood Chain', defaultRpc: 'https://rpc.mainnet.chain.robinhood.com' },
  8453: { name: 'Base', defaultRpc: 'https://mainnet.base.org' },
};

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
]);

export const ETH_ASSET = '0x0000000000000000000000000000000000000000' as Address;
export const CHECK = { none: 0, self: 1, recipient: 2 } as const;
const APPROVE = '0x095ea7b3';
const TRANSFER = '0xa9059cbb';
export const MAX_CALLS = 8;
/** Every agent transaction stays below this (Base's per-transaction gas cap is 2^24). */
export const AGENT_GAS_LIMIT_CAP = 16_000_000n;

export interface Rule {
  target: Address;
  selector: Hex;
  check: number;
  inTuple: boolean;
  arg: number;
  field: number;
}
export interface Call {
  target: Address;
  value: bigint;
  data: Hex;
}
export interface Policy {
  agents: { agent: Address; validUntil: bigint }[];
  caps: { asset: Address; perTx: bigint; perPeriod: bigint; period: number }[];
  rules: Rule[];
  spenders: Address[];
  recipients: Address[];
}

const lc = (a: string) => a.toLowerCase();
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && lc(a) === lc(b);

/** The factory on a chain: OMEGA_AGENT_WALLET_FACTORY_<chainId> (before the deployments file has it), else the deployments file. */
export function agentWalletFactoryFor(chainId: number, env: Record<string, string | undefined> = process.env): Address | undefined {
  const o = env[`OMEGA_AGENT_WALLET_FACTORY_${chainId}`];
  if (o && isAddress(o, { strict: false })) return getAddress(o);
  return omegaDeployment(chainId, 'agentWalletFactory');
}

/**
 * Default rules: the Omega swap router (swap, swapToEth: the quote's recipient, field 8 of the dynamic quote tuple, must
 * be the wallet), the Omega Across contract (deposit: p.recipient, the first word of the static tuple, must be an
 * allowlisted recipient) and the Omega send contract (send: `to`, argument 2, must be an allowlisted recipient).
 */
export function defaultRules(chainId: number): { rules: Rule[]; spenders: Address[]; labels: Record<string, string> } {
  const rules: Rule[] = [];
  const spenders: Address[] = [];
  const labels: Record<string, string> = {};
  const router = universalAdapterFor(chainId);
  if (router) {
    const r = getAddress(router);
    for (const sig of ['swap((address,address,address,uint256,(uint8,address,address,address,bytes)[],address,uint16,uint256,address,uint256,uint64),bytes)', 'swapToEth((address,address,address,uint256,(uint8,address,address,address,bytes)[],address,uint16,uint256,address,uint256,uint64))']) {
      rules.push({ target: r, selector: toFunctionSelector(`function ${sig}`), check: CHECK.self, inTuple: true, arg: 0, field: 8 });
    }
    spenders.push(r);
    labels[lc(r)] = 'Omega swap router';
  }
  const w = feeWrapperDeployment(chainId);
  if (w.acrossWrapper) {
    const a = getAddress(w.acrossWrapper);
    rules.push({ target: a, selector: toFunctionSelector('function deposit((address,address,address,uint256,uint256,uint256,address,uint32,uint32,uint32),uint16,uint64)'), check: CHECK.recipient, inTuple: false, arg: 0, field: 0 });
    spenders.push(a);
    labels[lc(a)] = 'Omega Across contract';
  }
  if (w.transferRouter) {
    const t = getAddress(w.transferRouter);
    rules.push({ target: t, selector: toFunctionSelector('function send(address,uint256,address,uint16,uint64)'), check: CHECK.recipient, inTuple: false, arg: 2, field: 0 });
    spenders.push(t);
    labels[lc(t)] = 'Omega send contract';
  }
  return { rules, spenders, labels };
}

// ------------------------------------------------------------------------------------------------ reading
export interface AgentWalletState {
  chainId: number;
  wallet: Address;
  fromFactory: boolean | null;
  owner: Address;
  pendingOwner: Address;
  paused: boolean;
  policyNonce: bigint;
  agents: { agent: Address; validUntil: bigint; active: boolean }[];
  caps: { asset: Address; perTx: bigint; perPeriod: bigint; period: number; windowStart: bigint; spent: bigint; remainingPerTx: bigint; remainingInWindow: bigint; resetsAt: bigint; balance: bigint }[];
  rules: Rule[];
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
    rd<readonly Rule[]>('rules'),
    rd<readonly Address[]>('spenders'),
    rd<readonly Address[]>('recipients'),
    client.getBlock(),
    factory ? (client.readContract({ address: factory, abi: AGENT_WALLET_FACTORY_ABI, functionName: 'isWallet', args: [wallet] }) as Promise<boolean>) : Promise.resolve(null),
  ]);
  const now = block.timestamp;
  const caps = await Promise.all(
    [ETH_ASSET, ...assets].map(async (asset) => {
      const [c, r, balance] = await Promise.all([
        rd<readonly [bigint, bigint, number, bigint, bigint]>('cap', [asset]),
        rd<readonly [bigint, bigint, bigint]>('remaining', [asset]),
        asset === ETH_ASSET ? client.getBalance({ address: wallet }) : (client.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [wallet] }) as Promise<bigint>),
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

/** The wallet's own check of one call (OmegaAgentWallet._checkCall), as text when it would refuse. */
export function checkCall(s: Pick<AgentWalletState, 'wallet' | 'rules' | 'spenders' | 'recipients' | 'caps'>, c: Call, i: number): { problem?: string; approve?: { token: Address; spender: Address; amount: bigint }; transfer?: { token: Address; amount: bigint } } {
  const capped = (a: string) => s.caps.some((x) => x.asset !== ETH_ASSET && same(x.asset, a));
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
  if (r.check !== CHECK.none) {
    const ptr = r.inTuple ? word(c.data, BigInt(r.arg) * 32n) : 0n;
    const a = ptr === null ? null : addrAt(c.data, r.inTuple ? ptr + BigInt(r.field) * 32n : BigInt(r.arg) * 32n);
    if (!a) return { problem: `call ${i + 1} has malformed calldata` };
    if (!same(a, s.wallet) && (r.check === CHECK.self || !s.recipients.some((x) => same(x, a)))) {
      return { problem: r.check === CHECK.self ? `call ${i + 1} would send the output to ${a}; for this rule it must come back to the agent wallet` : `call ${i + 1} pays ${a}, which is not an allowlisted recipient` };
    }
  }
  return {};
}

/** What the batch is expected to move per asset (ETH value, approve and transfer amounts). The wallet measures the real outflow. */
export function expectedOutflow(s: Pick<AgentWalletState, 'wallet' | 'rules' | 'spenders' | 'recipients' | 'caps'>, calls: Call[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  const add = (a: string, v: bigint) => out.set(lc(a), (out.get(lc(a)) ?? 0n) + v);
  calls.forEach((c, i) => {
    if (c.value > 0n) add(ETH_ASSET, c.value);
    const r = checkCall(s, c, i);
    if (r.approve) add(r.approve.token, r.approve.amount);
    if (r.transfer) add(r.transfer.token, r.transfer.amount);
  });
  return out;
}

export function encodeExecute(calls: Call[]): Hex {
  return encodeFunctionData({ abi: AGENT_WALLET_ABI, functionName: 'execute', args: [calls.map((c) => ({ target: c.target, value: c.value, data: c.data }))] });
}

export function decodeExecute(data: Hex): Call[] {
  const d = decodeFunctionData({ abi: AGENT_WALLET_ABI, data });
  if (d.functionName !== 'execute') throw new AgentWalletError('This is not an agent wallet execute call.');
  return (d.args[0] as readonly { target: Address; value: bigint; data: Hex }[]).map((c) => ({ target: getAddress(c.target), value: c.value, data: c.data }));
}

/** Plain text for a wallet revert. */
export function explainRevert(data: Hex | undefined, fmtAsset: (a: string, v: bigint) => string = (a, v) => `${v} of ${a}`): string {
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

function revertData(e: unknown): Hex | undefined {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError || (typeof (x as { data?: unknown }).data === 'string' && String((x as { data: string }).data).startsWith('0x')));
    if (r instanceof ContractFunctionRevertedError) return r.raw;
    const d = (r as { data?: unknown } | null)?.data;
    if (typeof d === 'string' && d.startsWith('0x')) return d as Hex;
    if (d && typeof d === 'object' && typeof (d as { data?: unknown }).data === 'string') return (d as { data: Hex }).data;
  }
  return undefined;
}

// ------------------------------------------------------------------------------------------------ checking an agent batch
export interface PreparedExecute {
  ok: true;
  chainId: number;
  wallet: Address;
  agent: Address;
  calls: Call[];
  transaction: { to: Address; data: Hex; value: '0'; chainId: number; from: Address };
  gasEstimate: bigint;
  policyNonce: bigint;
  spend: { asset: Address; expected: bigint; remainingPerTx: bigint; remainingInWindow: bigint }[];
}
export interface RefusedExecute {
  ok: false;
  refused: string;
  reason: string;
}

/** Checks a batch for `agent` on `wallet`: factory origin, agent active, every call allowed, caps, then a simulation. */
export async function prepareExecute(client: PublicClient, i: { chainId: number; wallet: Address; agent: Address; calls: Call[]; factory: Address | undefined; requireFactory?: boolean }, fmtAsset?: (a: string, v: bigint) => string): Promise<PreparedExecute | RefusedExecute> {
  const refuse = (refused: string, reason: string): RefusedExecute => ({ ok: false, refused, reason });
  if (i.calls.length === 0 || i.calls.length > MAX_CALLS) return refuse('bad batch', `An agent batch has 1 to ${MAX_CALLS} calls.`);
  const s = await readAgentWallet(client, i.chainId, i.wallet, i.factory);
  if (i.requireFactory !== false && s.fromFactory !== true) return refuse('not an Omega agent wallet', s.fromFactory === null ? `The Omega agent wallet factory is not deployed on chain ${i.chainId} yet.` : `${i.wallet} was not created by the Omega agent wallet factory.`);
  if (s.paused) return refuse('wallet paused', 'The owner paused this agent wallet. Ask the owner.');
  const ag = s.agents.find((a) => same(a.agent, i.agent));
  if (!ag) return refuse('not an agent', `${i.agent} is not an agent of ${i.wallet}. The owner adds it with omega_agent_wallet_build (setAgent).`);
  if (ag.validUntil < s.now) return refuse('agent key expired', `This agent key expired at ${new Date(Number(ag.validUntil) * 1000).toISOString()}. The owner can extend it (setAgent).`);
  for (let k = 0; k < i.calls.length; k++) {
    const r = checkCall(s, i.calls[k]!, k);
    if (r.problem) return refuse('not allowed by the wallet policy', r.problem);
  }
  const f = fmtAsset ?? ((a: string, v: bigint) => `${v} (base units) of ${a}`);
  const spend: PreparedExecute['spend'] = [];
  for (const [asset, expected] of expectedOutflow(s, i.calls)) {
    const c = s.caps.find((x) => lc(x.asset) === asset);
    if (!c || (asset !== lc(ETH_ASSET) && c.perPeriod === 0n)) return refuse('asset not capped', `${asset === lc(ETH_ASSET) ? 'ETH' : asset} has no cap on this wallet, so the agent cannot move it.`);
    if (expected > c.remainingPerTx || expected > c.remainingInWindow) {
      const over = expected > c.perTx ? `the per-transaction cap is ${f(c.asset, c.perTx)}` : `only ${f(c.asset, c.remainingInWindow)} is left in this window${c.resetsAt > 0n ? ` (resets ${new Date(Number(c.resetsAt) * 1000).toISOString()})` : ''}`;
      return refuse('over the cap', `This moves ${f(c.asset, expected)}; ${over}.`);
    }
    if (expected > c.balance) return refuse('insufficient balance', `The agent wallet holds ${f(c.asset, c.balance)}, this needs ${f(c.asset, expected)}.`);
    spend.push({ asset: c.asset, expected, remainingPerTx: c.remainingPerTx, remainingInWindow: c.remainingInWindow });
  }
  const data = encodeExecute(i.calls);
  let gasEstimate: bigint;
  try {
    await client.call({ account: i.agent, to: i.wallet, data });
    gasEstimate = await client.estimateGas({ account: i.agent, to: i.wallet, data });
  } catch (e) {
    return refuse('simulation reverted', explainRevert(revertData(e), f));
  }
  if (gasEstimate > AGENT_GAS_LIMIT_CAP) return refuse('too much gas', `The batch needs ${gasEstimate} gas, above the ${AGENT_GAS_LIMIT_CAP} limit.`);
  return { ok: true, chainId: i.chainId, wallet: s.wallet, agent: getAddress(i.agent), calls: i.calls, transaction: { to: s.wallet, data, value: '0', chainId: i.chainId, from: getAddress(i.agent) }, gasEstimate, policyNonce: s.policyNonce, spend };
}

// ------------------------------------------------------------------------------------------------ owner transactions
export function parseCapAmount(v: string, decimals: number, field: string): bigint {
  const s = String(v ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new AgentWalletError(`${field}: "${v}" is not an amount. Use a plain decimal like 0.05.`);
  const raw = parseUnits(s, decimals);
  if (raw >= 2n ** 128n) throw new AgentWalletError(`${field} is too large.`);
  return raw;
}

export function periodSeconds(hours: number | undefined): number {
  const h = hours ?? 24;
  if (!Number.isFinite(h) || h < 1 || h > 24 * 365) throw new AgentWalletError('periodHours must be from 1 to 8760 (one year).');
  return Math.round(h * 3600);
}

export function saltFor(label: string | undefined): Hex {
  return label ? keccak256(toHex(label)) : keccak256(toHex(`omega-agent-wallet:${Date.now()}:${Math.random()}`));
}

export function formatAsset(decimals: number, symbol: string) {
  return (v: bigint) => `${formatUnits(v, decimals)} ${symbol}`;
}
