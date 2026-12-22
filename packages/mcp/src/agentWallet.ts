/**
 * Omega agent wallets for the MCP server (contracts/src/agents, docs/agents/agent-wallets.md). The ABIs, default rules,
 * reads, the local policy check and the owner transaction builders are shared with the web app in @omega/chain
 * (agentWallet.ts) and re-exported here under the names the MCP tools use. Here only: the factory override from the
 * environment and the agent-side check of a batch (prepareExecute) before the agent key signs it.
 * Chain-agnostic: Robinhood Chain (4663), Base (8453), and Arbitrum One (42161), OP Mainnet (10) and Ethereum (1) once
 * the factory is in their deployments file (or set with OMEGA_AGENT_WALLET_FACTORY_<chainId>).
 */
import { BaseError, ContractFunctionRevertedError, getAddress, isAddress, type Address, type Hex, type PublicClient } from 'viem';
import {
  AGENT_CHAINS,
  AGENT_CHECK,
  AGENT_ETH_ASSET,
  AGENT_GAS_LIMIT_CAP,
  AGENT_MAX_CALLS,
  AGENT_WALLET_ABI,
  AGENT_WALLET_FACTORY_ABI,
  AgentWalletError,
  agentChainList,
  agentExpectedOutflow,
  agentPeriodSeconds,
  agentSaltFor,
  agentWalletFactory,
  agentWalletFactoryV2,
  checkAgentCall,
  decodeAgentExecute,
  defaultAgentRules,
  encodeAgentExecute,
  explainAgentRevert,
  formatAgentAsset,
  parseAgentAmount,
  readAgentWallet,
  remoteChain,
  type AgentCall,
  type AgentPolicy,
  type AgentRule,
  type AgentWalletState,
} from '@omega/chain';

export { AGENT_CHAINS, AGENT_GAS_LIMIT_CAP, AGENT_WALLET_ABI, AGENT_WALLET_FACTORY_ABI, AgentWalletError, agentChainList, readAgentWallet, type AgentWalletState };

/** The environment variable that sets a dedicated RPC for a remote chain: OMEGA_BASE_RPC_URL, OMEGA_ARBITRUM_RPC_URL, OMEGA_OPTIMISM_RPC_URL, OMEGA_ETHEREUM_RPC_URL. */
export function remoteRpcEnv(chainId: number): string {
  const c = remoteChain(chainId);
  if (!c) throw new AgentWalletError(`Chain ${chainId} is not a remote chain.`);
  return `OMEGA_${c.slug.toUpperCase()}_RPC_URL`;
}

/** The RPC for a remote chain: its OMEGA_<SLUG>_RPC_URL, else the chain's public RPC. */
export function remoteRpcUrl(chainId: number, env: Record<string, string | undefined> = process.env): string {
  const c = remoteChain(chainId);
  if (!c) throw new AgentWalletError(`Chain ${chainId} is not a remote chain.`);
  return env[remoteRpcEnv(chainId)] || c.rpc;
}
export const ETH_ASSET = AGENT_ETH_ASSET;
export const CHECK = AGENT_CHECK;
export const MAX_CALLS = AGENT_MAX_CALLS;
export type Rule = AgentRule;
export type Call = AgentCall;
export type Policy = AgentPolicy;
export const defaultRules = defaultAgentRules;
export const checkCall = checkAgentCall;
export const expectedOutflow = agentExpectedOutflow;
export const encodeExecute = encodeAgentExecute;
export const decodeExecute = decodeAgentExecute;
export const explainRevert = explainAgentRevert;
export const parseCapAmount = parseAgentAmount;
export const periodSeconds = agentPeriodSeconds;
export const saltFor = agentSaltFor;
export const formatAsset = formatAgentAsset;

const lc = (a: string) => a.toLowerCase();
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && lc(a) === lc(b);

/** The factory on a chain: OMEGA_AGENT_WALLET_FACTORY_<chainId> (before the deployments file has it), else the deployments file. */
export function agentWalletFactoryFor(chainId: number, env: Record<string, string | undefined> = process.env): Address | undefined {
  const o = env[`OMEGA_AGENT_WALLET_FACTORY_${chainId}`];
  if (o && isAddress(o, { strict: false })) return getAddress(o);
  return agentWalletFactory(chainId);
}

/**
 * The v2 factory on a chain: OMEGA_AGENT_WALLET_FACTORY_V2_<chainId> (before the deployments file has it), else the
 * deployments file (contracts/deployments/<chainId>/agentwalletv2.json, key agentWalletFactoryV2). Undefined: not
 * deployed, so new wallets are created with v1.
 */
export function agentWalletFactoryV2For(chainId: number, env: Record<string, string | undefined> = process.env): Address | undefined {
  const o = env[`OMEGA_AGENT_WALLET_FACTORY_V2_${chainId}`];
  if (o && isAddress(o, { strict: false })) return getAddress(o);
  return agentWalletFactoryV2(chainId);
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
  /** The wallet's version, once it was read (an over-cap batch on a v2 wallet can be proposed to the owner instead). */
  version?: 1 | 2;
}

/** Checks a batch for `agent` on `wallet`: factory origin, agent active, every call allowed, caps, then a simulation. */
export async function prepareExecute(client: PublicClient, i: { chainId: number; wallet: Address; agent: Address; calls: Call[]; factory: Address | undefined; factoryV2?: Address | undefined; requireFactory?: boolean }, fmtAsset?: (a: string, v: bigint) => string): Promise<PreparedExecute | RefusedExecute> {
  let version: 1 | 2 | undefined;
  const refuse = (refused: string, reason: string): RefusedExecute => ({ ok: false, refused, reason, ...(version ? { version } : {}) });
  if (i.calls.length === 0 || i.calls.length > MAX_CALLS) return refuse('bad batch', `An agent batch has 1 to ${MAX_CALLS} calls.`);
  const s = await readAgentWallet(client, i.chainId, i.wallet, i.factory, 'factoryV2' in i ? { factoryV2: i.factoryV2 } : {});
  version = s.version;
  if (i.requireFactory !== false && s.fromFactory !== true) return refuse('not an Omega agent wallet', s.fromFactory === null ? `The Omega agent wallet factory${s.version === 2 ? ' (v2)' : ''} is not deployed on chain ${i.chainId} yet.` : `${i.wallet} was not created by the Omega agent wallet factory.`);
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
      const when = c.resetsAt > 0n ? ` (${s.version === 2 ? 'more frees up from' : 'resets'} ${new Date(Number(c.resetsAt) * 1000).toISOString()})` : '';
      const over = expected > c.perTx ? `the per-transaction cap is ${f(c.asset, c.perTx)}` : `only ${f(c.asset, c.remainingInWindow)} is left in ${s.version === 2 ? 'the rolling window' : 'this window'}${when}`;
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
