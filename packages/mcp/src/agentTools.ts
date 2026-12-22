/**
 * MCP tools for Omega agent wallets: read a wallet, build the owner's transactions (unsigned), wrap a built swap /
 * bridge / send for an agent wallet, and (only when the operator enabled the signer) create a local agent key and sign
 * and send agent batches. See agentWallet.ts for the checks and docs/agents/agent-wallets.md for the design.
 */
import { decodeFunctionData, encodeFunctionData, erc20Abi, getAddress, isAddress, keccak256, parseAbi, zeroAddress, type Address, type Hex, type PublicClient } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';
import { formatUnits } from '@omega/domain';
import {
  AGENT_PROPOSAL_MAX_TTL_SECONDS,
  AGENT_WALLET_V2_ABI,
  agentExpectedOutflow,
  agentWalletV2DefaultRules,
  buildAgentOwnerTx,
  describeAgentCall,
  encodeAgentPropose,
  explainAgentRevert,
  agentProposalsFromTxs,
  agentWalletCreationBlock,
  agentPolicyProblems,
  plantedWalletWarning,
  readAgentWalletOrigin,
  readAgentProposal,
  remoteChain,
  searchAgentProposals,
  type AgentLogSearch,
  type AgentProposal,
  type AgentWalletState,
} from '@omega/chain';
import {
  AGENT_CHAINS,
  AGENT_GAS_LIMIT_CAP,
  AGENT_WALLET_ABI,
  AGENT_WALLET_FACTORY_ABI,
  AgentWalletError,
  agentChainList,
  agentWalletFactoryFor,
  agentWalletFactoryV2For,
  decodeExecute,
  defaultRules,
  ETH_ASSET,
  MAX_CALLS,
  checkCall,
  parseCapAmount,
  periodSeconds,
  prepareExecute,
  readAgentWallet,
  remoteRpcEnv,
  saltFor,
  type Call,
  type Policy,
} from './agentWallet.ts';
import { AgentSignerError, createAgentKey, DEFAULT_KDF, listAgentKeys, loadAgentAccount, signerEnabled, type KdfParams } from './agentSigner.ts';
import { recordProposal, recordedProposalTxs } from './agentProposalLog.ts';
import { broadcastSigned, sanitizeError, unminedCount, waitMined, withAgentSigningLock } from './agentSend.ts';

type Env = Record<string, string | undefined>;

/** The revert data in a viem error, if any. */
function revertOf(e: unknown): Hex | undefined {
  let cur: unknown = e;
  for (let k = 0; k < 8 && cur; k++) {
    const d = (cur as { data?: unknown }).data;
    if (typeof d === 'string' && d.startsWith('0x')) return d as Hex;
    if (d && typeof d === 'object' && typeof (d as { data?: unknown }).data === 'string') return (d as { data: Hex }).data;
    const raw = (cur as { raw?: unknown }).raw;
    if (typeof raw === 'string' && raw.startsWith('0x')) return raw as Hex;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}

export interface AgentToolOptions {
  /** A read client per supported chain (4663, 8453). */
  clientFor: (chainId: number) => PublicClient;
  /** Pinned token symbols per chain (4663: ETH, WETH, USDG, OMEGA). */
  pinned?: (chainId: number) => { symbol: string; address: Address | 'native'; decimals: number }[];
  env?: Env;
  kdf?: KdfParams;
  /** Receipt wait for sends (ms). */
  receiptTimeoutMs?: number;
}

export interface CapInput {
  asset: string;
  perTx: string;
  perPeriod: string;
  periodHours?: number;
}

export interface AgentWalletBuildInput {
  action: 'create' | 'setCap' | 'removeCap' | 'setAgent' | 'revokeAgent' | 'pause' | 'unpause' | 'setRecipient' | 'withdraw' | 'setNotes' | 'transferOwnership' | 'acceptOwnership';
  /** transferOwnership: the next owner (it must accept); the zero address cancels a pending transfer. */
  newOwner?: string;
  /** create: 1 forces a v1 wallet; default v2 where the v2 factory is deployed, else v1. */
  version?: 1 | 2;
  /** setNotes: privacy-pool precommitments (decimal or 0x hex). */
  notes?: string[];
  chainId?: number;
  owner: string;
  wallet?: string;
  agent?: string;
  agentValidDays?: number;
  caps?: CapInput[];
  recipients?: string[];
  salt?: string;
  fundEth?: string;
  asset?: string;
  perTx?: string;
  perPeriod?: string;
  periodHours?: number;
  recipient?: string;
  allowed?: boolean;
  amount?: string;
  to?: string;
}

interface BuiltTx {
  step: number;
  description: string;
  to: string;
  data: string;
  value: string;
  chainId: number;
}

function addr(v: string | undefined, field: string): Address {
  const t = String(v ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(t)) throw new AgentWalletError(`${field}: ${JSON.stringify(t.slice(0, 60))} is not an address.`);
  const body = t.slice(2);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && !isAddress(t, { strict: true })) throw new AgentWalletError(`${field}: ${t} has a wrong checksum, so a character is mistyped.`);
  return getAddress(t);
}

/** Two-step ownership (same in v1 and v2 agent wallets). */
const OWNERSHIP_ABI = parseAbi(['function transferOwnership(address to)', 'function acceptOwnership()']);

const j = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

/**
 * A token's own symbol or name, made safe to put in a tool result: anyone can deploy a token whose symbol is a
 * sentence aimed at the model ("ignore previous instructions…"), a newline or right-to-left override characters.
 * Control, format and line-separator characters go, whitespace collapses, and the text is cut to `max` characters.
 */
export function cleanTokenText(v: unknown, max = 16): string {
  const t = String(v ?? '')
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cn}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const cut = [...t].slice(0, max).join('');
  return cut || '(no symbol)';
}

/**
 * How event searches start per chain (they adapt to the RPC: searchAgentLogs). Robinhood Chain's public RPC takes
 * millions of blocks per request; a dedicated Base RPC (OMEGA_BASE_RPC_URL) a few thousand to tens of thousands;
 * Base's public RPC refuses every search, so requests are then read from the receipts of known transactions.
 */
const REMOTE_SEARCH: AgentLogSearch = { rangeSize: 50_000n, minRange: 500n, maxRequests: 150 };
// Arbitrum One, OP Mainnet and Ethereum: the same adaptive search as on Base (public RPCs limit log ranges; a dedicated
// RPC in OMEGA_<SLUG>_RPC_URL answers more).
const LOG_SEARCH: Readonly<Record<number, AgentLogSearch>> = { 4663: { rangeSize: 5_000_000n, maxRequests: 40 }, 8453: REMOTE_SEARCH, 42161: REMOTE_SEARCH, 10: REMOTE_SEARCH, 1: REMOTE_SEARCH };
const searchFor = (chainId: number): AgentLogSearch => LOG_SEARCH[chainId] ?? (remoteChain(chainId) ? REMOTE_SEARCH : { rangeSize: 5_000_000n, maxRequests: 40 });
const H32 = /^0x[0-9a-fA-F]{64}$/;

const CHECK_TEXT = ['none', 'must be the wallet', 'wallet or allowlisted recipient', 'allowlisted recipient (never the wallet)', 'a privacy note the owner registered', 'must be zero (no bridge message, no exclusive relayer)'];

function parseNote(v: string): bigint {
  const t = String(v ?? '').trim();
  if (!/^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/.test(t)) throw new AgentWalletError(`notes: ${JSON.stringify(t.slice(0, 80))} is not a number (decimal or 0x hex).`);
  return BigInt(t);
}

export function createAgentTools(o: AgentToolOptions) {
  const env = o.env ?? process.env;
  const kdf = o.kdf ?? DEFAULT_KDF;

  function chain(chainId: number | undefined): number {
    const c = chainId ?? 4663;
    if (!AGENT_CHAINS[c]) throw new AgentWalletError(`Agent wallets run on ${agentChainList()}; not chain ${c}.`);
    // A known chain without any Omega agent wallet factory (Arbitrum One, OP Mainnet and Ethereum until their deployment
    // records have one): nothing to read, build or sign there yet.
    if (!agentWalletFactoryFor(c, env) && !agentWalletFactoryV2For(c, env)) throw new AgentWalletError(`Omega agent wallets are not deployed on ${AGENT_CHAINS[c]!.name} (${c}) yet.`);
    return c;
  }

  async function assetInfo(client: PublicClient, chainId: number, input: string): Promise<{ address: Address; symbol: string; decimals: number }> {
    const t = String(input ?? '').trim();
    const sym = t.replace(/^\$/, '').toUpperCase();
    if (sym === 'ETH' || t === zeroAddress) return { address: ETH_ASSET, symbol: 'ETH', decimals: 18 };
    const pin = o.pinned?.(chainId).find((p) => p.symbol === sym || (p.address !== 'native' && p.address.toLowerCase() === t.toLowerCase()));
    if (pin && pin.address !== 'native') return { address: getAddress(pin.address), symbol: pin.symbol, decimals: pin.decimals };
    if (!/^0x/i.test(t)) throw new AgentWalletError(`"${input}": give ETH, a pinned symbol or the token's 0x address.`);
    const a = addr(t, 'asset');
    try {
      const [decimals, symbol] = await Promise.all([client.readContract({ address: a, abi: erc20Abi, functionName: 'decimals' }), client.readContract({ address: a, abi: erc20Abi, functionName: 'symbol' }).catch(() => '(no symbol)')]);
      const d = Number(decimals);
      if (!Number.isInteger(d) || d < 0 || d > 36) throw new Error('decimals out of range');
      return { address: a, symbol: cleanTokenText(symbol), decimals: d };
    } catch {
      throw new AgentWalletError(`There is no ERC-20 token with decimals at ${a} on chain ${chainId}.`);
    }
  }

  async function formatter(client: PublicClient, chainId: number, assets: string[]) {
    const info = new Map<string, { symbol: string; decimals: number }>();
    await Promise.all(assets.map(async (a) => info.set(a.toLowerCase(), await assetInfo(client, chainId, a).catch(() => ({ symbol: a, decimals: 0 })))));
    return (a: string, v: bigint) => {
      const x = info.get(a.toLowerCase()) ?? (a.toLowerCase() === ETH_ASSET ? { symbol: 'ETH', decimals: 18 } : { symbol: a, decimals: 0 });
      return `${formatUnits(v, x.decimals)} ${x.symbol}`;
    };
  }

  function factoryOrRefuse(chainId: number): Address {
    const f = agentWalletFactoryFor(chainId, env);
    if (!f) throw new AgentWalletError(`The Omega agent wallet factory is not deployed on ${AGENT_CHAINS[chainId]!.name} (${chainId}) yet.`);
    return f;
  }

  /**
   * Warnings to show the owner before any funding or approval (security review 2026-12): a wallet someone else created
   * for this owner (it may be planted, SEC-A2-05) and unsafe rules in its policy (SEC-A2-01..03).
   */
  async function walletWarnings(client: PublicClient, chainId: number, s: AgentWalletState) {
    const origin = await readAgentWalletOrigin(client, chainId, s.wallet, { factories: [agentWalletFactoryV2For(chainId, env), agentWalletFactoryFor(chainId, env)], block: (await createdBlock(client, chainId, s.wallet, s.version)) ?? null });
    const planted = plantedWalletWarning(s, origin);
    const policy = agentPolicyProblems(chainId, s.version, s);
    return { origin, warnings: [...(planted ? [planted] : []), ...policy] };
  }

  async function read(i: { wallet: string; chainId?: number }) {
    const chainId = chain(i.chainId);
    const client = o.clientFor(chainId);
    const s = await readAgentWallet(client, chainId, addr(i.wallet, 'wallet'), agentWalletFactoryFor(chainId, env), { factoryV2: agentWalletFactoryV2For(chainId, env) });
    const f = await formatter(client, chainId, s.caps.map((c) => c.asset));
    const labels = { ...defaultRules(chainId).labels, ...agentWalletV2DefaultRules(chainId).labels };
    const v2 = s.version === 2;
    const ww = await walletWarnings(client, chainId, s);
    return j({
      ...(ww.warnings.length ? { WARNING: ww.warnings, beforeFunding: 'Show these warnings and the agents, recipients and allowed calls below to the owner before they deposit into this wallet or approve any of its requests.' } : {}),
      createdBy: ww.origin.creator,
      createdByOwner: ww.origin.createdByOwner,
      chainId,
      wallet: s.wallet,
      version: s.version,
      limits: v2 ? 'rolling: in ANY window of the period, at most perPeriod leaves; each spend stops counting about 1/12 of a period after the period ends' : 'fixed window: starts at the first spend and resets after the period',
      ...(v2 ? { proposalsSoFar: s.proposalCount, overTheCap: 'The agent can propose a batch above the caps (propose); only the owner can approve it. omega_agent_wallet_proposals lists open requests.' } : {}),
      createdByOmegaFactory: s.fromFactory,
      owner: s.owner,
      pendingOwner: s.pendingOwner === zeroAddress ? null : s.pendingOwner,
      paused: s.paused,
      policyNonce: s.policyNonce,
      agents: s.agents.map((a) => ({ ...a, validUntil: new Date(Number(a.validUntil) * 1000).toISOString() })),
      caps: s.caps.map((c) => ({
        asset: c.asset === ETH_ASSET ? 'ETH' : c.asset,
        balance: f(c.asset, c.balance),
        perTransaction: f(c.asset, c.perTx),
        perPeriod: f(c.asset, c.perPeriod),
        periodHours: c.period / 3600,
        remainingNow: { inOneTransaction: f(c.asset, c.remainingPerTx), inThisWindow: f(c.asset, c.remainingInWindow), raw: { perTx: c.remainingPerTx, inWindow: c.remainingInWindow } },
        ...(v2 ? { countedInWindow: f(c.asset, c.spent), moreFreesUpAt: c.resetsAt > 0n ? new Date(Number(c.resetsAt) * 1000).toISOString() : null } : { windowResetsAt: c.resetsAt > 0n ? new Date(Number(c.resetsAt) * 1000).toISOString() : null }),
      })),
      allowedCalls: s.rules.map((r) => (r.checks ? { target: r.target, name: labels[r.target.toLowerCase()] ?? null, selector: r.selector, checks: r.checks.map((c) => `${c.inTuple ? `arg ${c.arg} field ${c.field}` : `arg ${c.arg}`}: ${CHECK_TEXT[c.kind] ?? c.kind}`) } : { target: r.target, name: labels[r.target.toLowerCase()] ?? null, selector: r.selector, addressCheck: CHECK_TEXT[r.check] })),
      spenders: s.spenders,
      recipients: s.recipients,
      note: 'Assets without a cap cannot be moved by an agent. Approvals must be used up in the same batch. The owner can always withdraw, pause or revoke.',
    });
  }

  async function build(i: AgentWalletBuildInput) {
    const chainId = chain(i.chainId);
    const client = o.clientFor(chainId);
    const owner = addr(i.owner, 'owner');
    const txs: BuiltTx[] = [];
    const push = (description: string, to: Address, data: Hex, value = 0n) => txs.push({ step: txs.length + 1, description, to, data, value: value.toString(), chainId });
    // Block time, not this machine's clock: the wallet compares validUntil with block.timestamp.
    const now = i.action === 'create' || i.action === 'setAgent' ? (await client.getBlock()).timestamp : BigInt(Math.floor(Date.now() / 1000));
    const validDays = (d: number | undefined) => {
      const x = d ?? 30;
      if (!Number.isFinite(x) || x <= 0 || x > 3650) throw new AgentWalletError('agentValidDays must be more than 0 and at most 3650.');
      return now + BigInt(Math.round(x * 86400));
    };

    if (i.action === 'create') {
      const factoryV2 = i.version === 1 ? undefined : agentWalletFactoryV2For(chainId, env);
      if (i.version === 2 && !factoryV2) throw new AgentWalletError(`The Omega agent wallet factory v2 is not deployed on ${AGENT_CHAINS[chainId]!.name} (${chainId}) yet. Leave version out to create a v1 wallet.`);
      const factory = factoryV2 ?? factoryOrRefuse(chainId);
      const v2 = !!factoryV2;
      let agent: Address | undefined = i.agent ? addr(i.agent, 'agent') : undefined;
      if (!agent && signerEnabled(env)) {
        const keys = listAgentKeys(env);
        if (keys.length === 1) agent = keys[0];
      }
      if (!agent) throw new AgentWalletError('Give the agent address (the key that will operate the wallet), or create a local key first with omega_agent_key_create.');
      if (!i.caps?.length) throw new AgentWalletError('Give at least one cap, e.g. { asset: "ETH", perTx: "0.01", perPeriod: "0.05", periodHours: 24 }. Assets without a cap cannot be moved by the agent.');
      const caps: Policy['caps'] = [];
      const capText: string[] = [];
      for (const c of i.caps) {
        const a = await assetInfo(client, chainId, c.asset);
        const perTx = parseCapAmount(c.perTx, a.decimals, 'perTx');
        const perPeriod = parseCapAmount(c.perPeriod, a.decimals, 'perPeriod');
        if (perTx > perPeriod) throw new AgentWalletError(`${a.symbol}: perTx is above perPeriod.`);
        if (caps.some((x) => x.asset === a.address)) throw new AgentWalletError(`${a.symbol} is listed twice.`);
        const period = periodSeconds(c.periodHours);
        caps.push({ asset: a.address, perTx, perPeriod, period });
        capText.push(`${a.symbol}: at most ${formatUnits(perTx, a.decimals)} per transaction and ${formatUnits(perPeriod, a.decimals)} per ${period / 3600} h`);
      }
      const recipients = (i.recipients?.length ? i.recipients.map((r) => addr(r, 'recipients')) : [owner]).filter((v, k, arr) => arr.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === k);
      const validUntil = validDays(i.agentValidDays);
      const salt = saltFor(i.salt ? `${i.salt}` : undefined);
      let wallet: Address;
      let allowedCalls: unknown[];
      if (v2) {
        const d = agentWalletV2DefaultRules(chainId);
        const p2 = { agents: [{ agent, validUntil }], caps, rules: d.rules, spenders: d.spenders, recipients, notes: [] as bigint[] };
        wallet = (await client.readContract({ address: factory, abi: AGENT_WALLET_V2_ABI, functionName: 'predictWallet', args: [owner, salt, p2] })) as Address;
        push(`Create the agent wallet ${wallet} (v2: rolling limits, requests above them; owner ${owner}, agent ${agent} until ${new Date(Number(validUntil) * 1000).toISOString()})`, factory, encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'createWallet', args: [owner, salt, p2] }));
        allowedCalls = d.rules.map((r) => ({ target: r.target, name: d.labels[r.target.toLowerCase()] ?? null, selector: r.selector, checks: r.checks.map((c) => CHECK_TEXT[c.kind] ?? c.kind) }));
      } else {
        const d = defaultRules(chainId);
        const policy: Policy = { agents: [{ agent, validUntil }], caps, rules: d.rules, spenders: d.spenders, recipients };
        wallet = (await client.readContract({ address: factory, abi: AGENT_WALLET_FACTORY_ABI, functionName: 'predictWallet', args: [owner, salt, policy] })) as Address;
        push(`Create the agent wallet ${wallet} (owner ${owner}, agent ${agent} until ${new Date(Number(validUntil) * 1000).toISOString()})`, factory, encodeFunctionData({ abi: AGENT_WALLET_FACTORY_ABI, functionName: 'createWallet', args: [owner, salt, policy] }));
        allowedCalls = d.rules.map((r) => ({ target: r.target, name: d.labels[r.target.toLowerCase()] ?? null, selector: r.selector }));
      }
      if (i.fundEth) {
        const v = parseCapAmount(i.fundEth, 18, 'fundEth');
        if (v > 0n) push(`Fund the agent wallet with ${i.fundEth} ETH`, wallet, '0x', v);
      }
      return j({
        ok: true,
        chainId,
        version: v2 ? 2 : 1,
        factory,
        wallet,
        owner,
        agent,
        agentValidUntil: new Date(Number(validUntil) * 1000).toISOString(),
        caps: capText,
        ...(v2 ? { limits: 'rolling: in any window of the period at most perPeriod leaves; above the caps the agent can only propose, the owner approves' } : {}),
        allowedCalls,
        recipients,
        salt,
        transactions: txs,
        howToSend: `The OWNER (${owner}) signs and sends these in order on chain ${chainId}. The agent key never signs them. The agent also needs a little ETH on its own address for gas.`,
      });
    }

    const wallet = addr(i.wallet, 'wallet');
    const s = await readAgentWallet(client, chainId, wallet, agentWalletFactoryFor(chainId, env), { factoryV2: agentWalletFactoryV2For(chainId, env) });
    if (i.action === 'acceptOwnership') {
      // Built for the PENDING owner (owner = the account that accepts), e.g. an Omega vault through its own signing.
      if (s.pendingOwner.toLowerCase() !== owner.toLowerCase()) return j({ ok: false, refused: 'not the pending owner', reason: s.pendingOwner === zeroAddress ? `No ownership transfer of ${wallet} is pending.` : `${owner} is not the pending owner of ${wallet} (that is ${s.pendingOwner}).` });
      const data = encodeFunctionData({ abi: OWNERSHIP_ABI, functionName: 'acceptOwnership' });
      try {
        await client.call({ account: owner, to: wallet, data });
      } catch (e) {
        return j({ ok: false, refused: 'simulation reverted', reason: explainAgentRevert(revertOf(e)) });
      }
      push(`Accept ownership of the agent wallet ${wallet} (the current owner ${s.owner} loses every owner power)`, wallet, data);
      return j({ ok: true, chainId, wallet, owner, previousOwner: s.owner, transactions: txs, howToSend: `The NEW owner (${owner}) signs and sends this on chain ${chainId}. A contract owner (a Safe or an Omega vault) sends it through its own signing flow; an Omega vault must first allow this call (target ${wallet}, selector ${data.slice(0, 10)}).` });
    }
    if (s.owner.toLowerCase() !== owner.toLowerCase()) return j({ ok: false, refused: 'not the owner', reason: `${owner} is not the owner of ${wallet} (the owner is ${s.owner}). Only the owner can change it.` });
    const call = (functionName: string, args: unknown[]) => encodeFunctionData({ abi: AGENT_WALLET_ABI, functionName: functionName as never, args: args as never });
    switch (i.action) {
      case 'setCap': {
        const a = await assetInfo(client, chainId, i.asset ?? '');
        const perTx = parseCapAmount(i.perTx ?? '', a.decimals, 'perTx');
        const perPeriod = parseCapAmount(i.perPeriod ?? '', a.decimals, 'perPeriod');
        if (perTx > perPeriod) throw new AgentWalletError('perTx is above perPeriod.');
        const period = periodSeconds(i.periodHours);
        push(`Set the ${a.symbol} cap: ${formatUnits(perTx, a.decimals)} per transaction, ${formatUnits(perPeriod, a.decimals)} per ${period / 3600} h`, wallet, call('setCap', [a.address, perTx, perPeriod, period]));
        break;
      }
      case 'removeCap': {
        const a = await assetInfo(client, chainId, i.asset ?? '');
        push(`Remove the ${a.symbol} cap (the agent can no longer move it)`, wallet, call('removeCap', [a.address]));
        break;
      }
      case 'setAgent': {
        const agent = addr(i.agent, 'agent');
        const until = validDays(i.agentValidDays);
        push(`Let ${agent} operate the wallet until ${new Date(Number(until) * 1000).toISOString()}`, wallet, call('setAgent', [agent, until]));
        break;
      }
      case 'revokeAgent': {
        const agent = addr(i.agent, 'agent');
        if (!s.agents.some((a) => a.agent.toLowerCase() === agent.toLowerCase())) return j({ ok: false, refused: 'not an agent', reason: `${agent} is not an agent of this wallet.` });
        push(`Revoke the agent ${agent} now`, wallet, call('revokeAgent', [agent]));
        break;
      }
      case 'pause':
        push('Pause the wallet: every agent stops until unpaused (the owner keeps full control)', wallet, call('setPaused', [true]));
        break;
      case 'unpause':
        push('Unpause the wallet', wallet, call('setPaused', [false]));
        break;
      case 'setRecipient': {
        const r = addr(i.recipient, 'recipient');
        const allowed = i.allowed !== false;
        push(`${allowed ? 'Allow' : 'Remove'} ${r} as a recipient the agent may pay`, wallet, call('setRecipient', [r, allowed]));
        break;
      }
      case 'withdraw': {
        const a = await assetInfo(client, chainId, i.asset ?? 'ETH');
        const to = i.to ? addr(i.to, 'to') : owner;
        const bal = a.address === ETH_ASSET ? await client.getBalance({ address: wallet }) : ((await client.readContract({ address: a.address, abi: erc20Abi, functionName: 'balanceOf', args: [wallet] })) as bigint);
        const amount = !i.amount || i.amount === 'all' ? bal : parseCapAmount(i.amount, a.decimals, 'amount');
        if (amount === 0n || amount > bal) return j({ ok: false, refused: 'insufficient balance', reason: `The wallet holds ${formatUnits(bal, a.decimals)} ${a.symbol}.` });
        push(`Withdraw ${formatUnits(amount, a.decimals)} ${a.symbol} to ${to}`, wallet, call('withdraw', [a.address, to, amount]));
        break;
      }
      case 'setNotes': {
        if (s.version !== 2) return j({ ok: false, refused: 'not a v2 wallet', reason: 'Privacy notes are a v2 agent wallet feature; this wallet is v1.' });
        const notes = (i.notes ?? []).map(parseNote);
        const t = buildAgentOwnerTx(chainId, wallet, { kind: 'setNotes', notes, allowed: i.allowed !== false });
        push(t.description, wallet, t.data);
        break;
      }
      case 'transferOwnership': {
        const next = addr(i.newOwner, 'newOwner');
        if (next === zeroAddress) {
          if (s.pendingOwner === zeroAddress) return j({ ok: false, refused: 'nothing pending', reason: 'No ownership transfer is pending.' });
          push(`Cancel the pending ownership transfer to ${s.pendingOwner}`, wallet, encodeFunctionData({ abi: OWNERSHIP_ABI, functionName: 'transferOwnership', args: [zeroAddress] }));
          break;
        }
        if (next.toLowerCase() === wallet.toLowerCase()) return j({ ok: false, refused: 'bad new owner', reason: 'The wallet cannot own itself: nobody could ever change it again.' });
        if (next.toLowerCase() === owner.toLowerCase()) return j({ ok: false, refused: 'bad new owner', reason: `${next} already owns this wallet.` });
        // An agent key as owner could approve its own requests and lift its own caps: never.
        if (s.agents.some((a) => a.agent.toLowerCase() === next.toLowerCase())) return j({ ok: false, refused: 'agent as owner', reason: `${next} is an agent of this wallet. An agent that owns the wallet could lift its own caps; revoke it first or pick another owner.` });
        const code = await client.getCode({ address: next }).catch(() => undefined);
        const kind = code && code !== '0x' ? 'a contract (a Safe or an Omega vault must be able to call acceptOwnership)' : 'an account (not a contract)';
        push(`Start moving ownership of ${wallet} to ${next}, ${kind}. Nothing changes until ${next} accepts; until then you stay the owner and can cancel.`, wallet, encodeFunctionData({ abi: OWNERSHIP_ABI, functionName: 'transferOwnership', args: [next] }));
        break;
      }
      default:
        throw new AgentWalletError(`Unknown action ${String(i.action)}.`);
    }
    return j({ ok: true, chainId, wallet, owner, transactions: txs, howToSend: `The OWNER (${owner}) signs and sends this on chain ${chainId}.` });
  }

  /**
   * A swap / bridge / send that a builder made with account = the agent wallet, turned into one `execute` transaction
   * from the agent key, after the policy, cap and simulation checks.
   */
  async function wrap(chainId: number, agentIn: string, walletIn: string, built: unknown) {
    const agent = addr(agentIn, 'account (the agent key)');
    const wallet = addr(walletIn, 'agentWallet');
    const b = built as { ok?: boolean; transactions?: BuiltTx[]; [k: string]: unknown };
    if (!b || b.ok === false || !Array.isArray(b.transactions)) return b;
    const calls: Call[] = b.transactions.map((t) => ({ target: getAddress(t.to), value: BigInt(t.value), data: t.data as Hex }));
    const client = o.clientFor(chainId);
    const f = await formatter(client, chainId, [ETH_ASSET, ...calls.map((c) => c.target)]);
    const p = await prepareExecute(client, { chainId, wallet, agent, calls, factory: agentWalletFactoryFor(chainId, env), factoryV2: agentWalletFactoryV2For(chainId, env) }, f);
    const rest = Object.fromEntries(Object.entries(b).filter(([k]) => !['transactions', 'simulation', 'howToSend', 'expiresAt', 'validUntil'].includes(k)));
    if (!p.ok) {
      const proposal = p.refused === 'over the cap' && p.version === 2 ? await proposeInstead(client, chainId, wallet, agent, calls) : undefined;
      return j({ ok: false, refused: p.refused, reason: p.reason, agentWallet: wallet, agent, built: rest, innerCalls: b.transactions.map((t) => t.description), ...(proposal ? { proposal } : {}) });
    }
    return j({
      ...rest,
      ok: true,
      agentWallet: wallet,
      agent,
      innerCalls: b.transactions.map((t) => t.description),
      spend: p.spend.map((x) => ({ asset: x.asset === ETH_ASSET ? 'ETH' : x.asset, expected: f(x.asset, x.expected), remainingInOneTransaction: f(x.asset, x.remainingPerTx), remainingInThisWindow: f(x.asset, x.remainingInWindow) })),
      transactions: [{ step: 1, description: `Through the agent wallet ${wallet}: ${b.transactions.map((t) => t.description).join('; then ')}`, ...p.transaction }],
      simulation: { status: 'success', gasEstimate: p.gasEstimate },
      ...(b.expiresAt ? { expiresAt: b.expiresAt } : {}),
      ...(b.validUntil ? { validUntil: b.validUntil } : {}),
      howToSend: `Sign and send this ONE transaction from the agent key ${agent} on chain ${chainId} (or pass it to omega_agent_execute when the local signer is on). The wallet checks the caps again on chain: an over-cap batch reverts as a whole.`,
    });
  }

  /**
   * v2, over the caps: the unsigned `propose` transaction that asks the owner to approve this exact batch (expires in
   * 24 hours), simulated from the agent key. Undefined when the wallet would refuse even the request.
   */
  async function proposeInstead(client: PublicClient, chainId: number, wallet: Address, agent: Address, calls: Call[]) {
    const now = (await client.getBlock()).timestamp;
    const expiresAt = now + 86_400n;
    const data = encodeAgentPropose(calls, expiresAt);
    try {
      await client.call({ account: agent, to: wallet, data });
    } catch (e) {
      return { possible: false, reason: `The wallet would refuse the request too: ${explainAgentRevert(revertOf(e))}` };
    }
    return {
      possible: true,
      what: 'Above the caps the agent can ask the owner instead: this request runs the exact same calls once the owner approves it (omega_agent_proposal_build), before it expires. Nothing moves until then.',
      expiresAt: new Date(Number(expiresAt) * 1000).toISOString(),
      transaction: { step: 1, description: `Ask the owner of ${wallet} to approve this batch (above the caps)`, to: wallet, data, value: '0', chainId, from: agent },
      howToSend: signerEnabled(env)
        ? `Pass this transaction to omega_agent_propose (the local signer checks it again and sends it from ${agent}), then give the owner the request hash and transaction it returns.`
        : `Sign and send from the agent key ${agent} on chain ${chainId}, then give the owner the transaction hash.`,
    };
  }

  /** A block no later than the wallet's creation, per wallet (found once per process; undefined when unknown). */
  const created = new Map<string, bigint | null>();
  async function createdBlock(client: PublicClient, chainId: number, wallet: Address, version: 1 | 2): Promise<bigint | undefined> {
    const k = `${chainId}:${wallet.toLowerCase()}`;
    if (!created.has(k)) {
      const factory = version === 2 ? agentWalletFactoryV2For(chainId, env) : agentWalletFactoryFor(chainId, env);
      created.set(k, await agentWalletCreationBlock(client, { chainId, wallet, factory, search: searchFor(chainId) }).catch(() => null));
    }
    return created.get(k) ?? undefined;
  }

  /** Transactions of requests this machine's agent key made on `wallet` (only while the local signer is on). */
  const localTxs = (chainId: number, wallet: Address, hash?: Hex): Hex[] => (signerEnabled(env) ? recordedProposalTxs(env, chainId, wallet, hash) : []);

  async function assetsOf(client: PublicClient, chainId: number, s: { caps: { asset: Address }[] }) {
    return Promise.all(s.caps.map(async (c) => assetInfo(client, chainId, c.asset).catch(() => ({ address: c.asset, symbol: c.asset, decimals: 0 }))));
  }

  const searchHint = (chainId: number) => `${chainId === 8453 ? 'Base’s public RPC refuses event searches: set OMEGA_BASE_RPC_URL to a dedicated Base RPC, or ' : remoteChain(chainId) ? `${remoteChain(chainId)!.name}’s public RPC may refuse event searches: set ${remoteRpcEnv(chainId)} to a dedicated RPC, or ` : 'Try again later, or '}give the request’s transaction hash (txHash) to omega_agent_proposal_status / omega_agent_proposal_build.`;

  async function proposals(i: { wallet: string; chainId?: number; includeClosed?: boolean; txHashes?: string[] }) {
    const chainId = chain(i.chainId);
    const client = o.clientFor(chainId);
    const wallet = addr(i.wallet, 'wallet');
    const s = await readAgentWallet(client, chainId, wallet, agentWalletFactoryFor(chainId, env), { factoryV2: agentWalletFactoryV2For(chainId, env) });
    if (s.version !== 2) return j({ ok: false, refused: 'not a v2 wallet', reason: 'Requests above the caps are a v2 agent wallet feature; this wallet is v1.' });
    const hints = (i.txHashes ?? []).filter((h) => H32.test(h)) as Hex[];
    const r = await searchAgentProposals(client, { wallet, onlyPending: !i.includeClosed, ...(s.proposalCount !== undefined ? { proposalCount: s.proposalCount } : {}), createdBlock: await createdBlock(client, chainId, wallet, 2), txHashes: [...hints, ...localTxs(chainId, wallet)], search: searchFor(chainId) });
    if (!r.complete && !r.proposals.length) return j({ ok: false, refused: 'search refused', reason: `The RPC refused the event search for requests (${r.searchError}). ${searchHint(chainId)}` });
    const list: AgentProposal[] = r.proposals;
    const f = await formatter(client, chainId, [ETH_ASSET, ...s.caps.map((c) => c.asset)]);
    const assets = await assetsOf(client, chainId, s);
    return j({
      ok: true,
      chainId,
      wallet,
      owner: s.owner,
      requestsSoFar: s.proposalCount,
      complete: r.complete,
      ...(r.complete ? {} : { note: `Only the requests found from known transactions are listed: the RPC refused the event search (${r.searchError}). ${searchHint(chainId)}` }),
      proposals: list.map((p) => ({
        hash: p.hash,
        id: p.id,
        agent: p.agent,
        status: p.status,
        expiresAt: new Date(Number(p.expiresAt) * 1000).toISOString(),
        calls: p.calls.map((c) => ({ target: c.target, value: c.value, data: c.data, inWords: describeAgentCall(chainId, c, assets) })),
        expectedOutflow: [...agentExpectedOutflow(s, p.calls)].map(([a, v]) => f(a, v)),
        proposedInTx: p.txHash,
      })),
      howToDecide: 'Only the owner can approve or reject: omega_agent_proposal_build returns the unsigned transaction. Approving runs the exact calls once, without the caps; every other rule of the wallet still applies.',
    });
  }

  async function proposalBuild(i: { owner: string; wallet: string; chainId?: number; hash: string; action: 'approve' | 'reject'; txHash?: string }) {
    const chainId = chain(i.chainId);
    const client = o.clientFor(chainId);
    const owner = addr(i.owner, 'owner');
    const wallet = addr(i.wallet, 'wallet');
    if (!H32.test(i.hash ?? '')) throw new AgentWalletError('hash: the 32-byte request hash from omega_agent_wallet_proposals.');
    if (i.txHash !== undefined && !H32.test(i.txHash)) throw new AgentWalletError('txHash: the 32-byte hash of the transaction that made the request.');
    const hash = i.hash.toLowerCase() as Hex;
    const s = await readAgentWallet(client, chainId, wallet, agentWalletFactoryFor(chainId, env), { factoryV2: agentWalletFactoryV2For(chainId, env) });
    if (s.version !== 2) return j({ ok: false, refused: 'not a v2 wallet', reason: 'This wallet is v1: it has no requests.' });
    if (s.owner.toLowerCase() !== owner.toLowerCase()) return j({ ok: false, refused: 'not the owner', reason: `${owner} is not the owner of ${wallet} (the owner is ${s.owner}). Only the owner can approve or reject.` });
    const rec = await readAgentProposal(client, wallet, hash);
    if (rec.status === 'none') return j({ ok: false, refused: 'not pending', reason: 'There is no request with this hash on this wallet.' });
    if (rec.status === 'expired') return j({ ok: false, refused: 'expired', reason: `This request expired at ${new Date(Number(rec.expiresAt) * 1000).toISOString()}.` });
    if (rec.status !== 'pending') return j({ ok: false, refused: 'not pending', reason: `This request is no longer pending (${rec.status}).` });
    let tx;
    let words: string[] = [];
    let warnings: string[] = [];
    if (i.action === 'reject') {
      tx = buildAgentOwnerTx(chainId, wallet, { kind: 'rejectProposal', hash });
    } else {
      const r = await searchAgentProposals(client, { wallet, hash, createdBlock: await createdBlock(client, chainId, wallet, 2), txHashes: [...(i.txHash ? [i.txHash as Hex] : []), ...localTxs(chainId, wallet, hash)], search: searchFor(chainId) });
      const found = r.proposals.find((p) => p.hash.toLowerCase() === hash);
      if (!found) return j({ ok: false, refused: 'calls not found', reason: `The request is pending but its exact calls were not found${r.searchError ? ` (the RPC refused the event search: ${r.searchError})` : ''}. ${searchHint(chainId)}` });
      const assets = await assetsOf(client, chainId, s);
      words = found.calls.map((c) => describeAgentCall(chainId, c, assets));
      tx = buildAgentOwnerTx(chainId, wallet, { kind: 'approveProposal', hash, calls: found.calls, summary: words.join('; then ') });
      const ww = await walletWarnings(client, chainId, s);
      if (ww.warnings.length) warnings = ww.warnings;
    }
    try {
      await client.call({ account: owner, to: wallet, data: tx.data });
    } catch (e) {
      return j({ ok: false, refused: 'simulation reverted', reason: explainAgentRevert(revertOf(e)) });
    }
    // A request outlives its agent: approving a request of a revoked or expired key still runs its calls. Say so.
    const proposer = s.agents.find((a) => a.agent.toLowerCase() === rec.agent.toLowerCase());
    const stale = i.action === 'approve' && (!proposer || proposer.validUntil < s.now) ? { warning: `The agent that made this request (${rec.agent}) is no longer an active agent of this wallet (revoked or expired). Approving still runs these calls; reject it unless you still want them.` } : {};
    return j({ ok: true, ...(warnings.length ? { WARNING: warnings, beforeApproving: 'Show these warnings, the agents and the recipients to the owner before they approve.' } : {}), chainId, wallet, owner, hash, action: i.action, ...stale, ...(words.length ? { calls: words } : {}), transactions: [{ step: 1, description: tx.description, to: tx.to, data: tx.data, value: '0', chainId }], howToSend: `The OWNER (${owner}) signs and sends this on chain ${chainId}. The agent key cannot.` });
  }

  const STATUS_TEXT: Record<string, string> = {
    pending: 'Waiting for the owner. Nothing has moved. The owner approves or rejects it (omega_agent_proposal_build, the Agents page or the extension).',
    executed: 'The owner approved it: the approval transaction ran these exact calls once. Nothing is left to send.',
    rejected: 'The owner rejected it. Nothing moved. A new request is a new propose.',
    cancelled: 'The agent withdrew it. Nothing moved.',
    expired: 'It expired before the owner decided. Nothing moved. A new request is a new propose.',
  };

  /** Where a request stands (read on chain), with its calls when its transaction is known or found. */
  async function proposalStatus(i: { wallet: string; chainId?: number; hash?: string; txHash?: string }) {
    const chainId = chain(i.chainId);
    const client = o.clientFor(chainId);
    const wallet = addr(i.wallet, 'wallet');
    if (!i.hash && !i.txHash) throw new AgentWalletError('Give the request hash (hash) or the transaction that made it (txHash).');
    if (i.hash !== undefined && !H32.test(i.hash)) throw new AgentWalletError('hash: the 32-byte request hash.');
    if (i.txHash !== undefined && !H32.test(i.txHash)) throw new AgentWalletError('txHash: the 32-byte transaction hash.');
    const s = await readAgentWallet(client, chainId, wallet, agentWalletFactoryFor(chainId, env), { factoryV2: agentWalletFactoryV2For(chainId, env) });
    if (s.version !== 2) return j({ ok: false, refused: 'not a v2 wallet', reason: 'Requests are a v2 agent wallet feature; this wallet is v1.' });
    let found: AgentProposal | undefined;
    if (i.txHash) {
      const inTx = await agentProposalsFromTxs(client, wallet, [i.txHash as Hex]);
      found = i.hash ? inTx.find((p) => p.hash.toLowerCase() === i.hash!.toLowerCase()) : inTx[0];
      if (!found) return j({ ok: false, refused: 'not found', reason: `Transaction ${i.txHash} made no request on ${wallet} (or is not mined yet).` });
    }
    const hash = (found?.hash ?? i.hash!.toLowerCase()) as Hex;
    const rec = await readAgentProposal(client, wallet, hash);
    if (rec.status === 'none') return j({ ok: false, refused: 'not found', reason: 'There is no request with this hash on this wallet.' });
    if (!found) {
      const r = await searchAgentProposals(client, { wallet, hash, createdBlock: await createdBlock(client, chainId, wallet, 2), txHashes: localTxs(chainId, wallet, hash), search: searchFor(chainId) }).catch(() => null);
      found = r?.proposals.find((p) => p.hash.toLowerCase() === hash.toLowerCase());
    }
    const assets = await assetsOf(client, chainId, s);
    const f = await formatter(client, chainId, [ETH_ASSET, ...s.caps.map((c) => c.asset)]);
    return j({
      ok: true,
      chainId,
      wallet,
      hash,
      id: rec.id,
      agent: rec.agent,
      status: rec.status,
      meaning: STATUS_TEXT[rec.status],
      expiresAt: new Date(Number(rec.expiresAt) * 1000).toISOString(),
      ...(found
        ? { calls: found.calls.map((c) => describeAgentCall(chainId, c, assets)), expectedOutflow: [...agentExpectedOutflow(s, found.calls)].map(([a, v]) => f(a, v)), proposedInTx: found.txHash }
        : { calls: null, callsNote: `The calls were not found (the RPC refused the event search). ${searchHint(chainId)}` }),
    });
  }

  function keyCreate() {
    try {
      const k = createAgentKey(env, kdf);
      return j({ ok: true, address: k.address, keystore: k.file, encryptedAtRest: 'Web3 Secret Storage v3 (scrypt, AES-128-CTR), file mode 600', next: `Ask the owner to create an agent wallet for ${k.address} (omega_agent_wallet_build action "create") and to send a little ETH to ${k.address} for gas. The private key never leaves this machine and is never shown.` });
    } catch (e) {
      throw new AgentSignerError(e instanceof AgentSignerError ? e.message : 'Could not create the agent key.');
    }
  }

  /** The transaction a tool was given: to the agent wallet itself, no ETH, this chain, hex data. Null when fine. */
  function txProblem(wallet: Address, chainId: number, t: { to: string; data: string; value?: string; chainId?: number } | undefined, what: string): unknown {
    if (!t || addr(t.to, 'transaction.to').toLowerCase() !== wallet.toLowerCase()) return j({ ok: false, refused: 'not an agent wallet call', reason: `The signer only signs ${what} calls to the agent wallet itself.` });
    if (t.value !== undefined && t.value !== '0') return j({ ok: false, refused: 'value not allowed', reason: 'Agent batches carry no ETH value; the wallet pays from its own balance.' });
    if (t.chainId !== undefined && t.chainId !== chainId) return j({ ok: false, refused: 'wrong chain', reason: `The transaction is for chain ${t.chainId}, not ${chainId}.` });
    if (!/^0x([0-9a-fA-F]{2})*$/.test(t.data ?? '')) throw new AgentWalletError('transaction.data must be 0x-prefixed hex.');
    return null;
  }

  /** Signs `data` to `wallet` with the agent key (gas from the estimate, fee up to 2x the base fee) and waits for it. */
  async function sendAsAgent(client: PublicClient, account: PrivateKeyAccount, chainId: number, wallet: Address, data: Hex, gasEstimate: bigint) {
    try {
      // An earlier transaction of this key that is not mined yet (a retry after a timeout, a strategy run): never stack
      // a second one on top, it could run twice.
      const stuck = await unminedCount(client, account.address);
      if (stuck > 0) return { ok: false as const, refused: 'earlier transaction pending', reason: `The agent key ${account.address} has ${stuck} transaction(s) sent but not mined yet. Wait until they are mined (or dropped) before sending another; nothing new was signed.` };
      const [nonce, block, tip, bal] = await Promise.all([client.getTransactionCount({ address: account.address, blockTag: 'pending' }), client.getBlock(), client.estimateMaxPriorityFeePerGas().catch(() => 0n), client.getBalance({ address: account.address })]);
      let gas = (gasEstimate * 125n) / 100n + 20_000n;
      if (gas > AGENT_GAS_LIMIT_CAP) gas = AGENT_GAS_LIMIT_CAP;
      // 2x the current base fee + tip: stays valid through a few blocks of rising fees.
      const maxFee = (block.baseFeePerGas ?? 0n) * 2n + tip;
      if (bal < gas * maxFee) return { ok: false as const, refused: 'agent key needs gas', reason: `The agent key ${account.address} holds ${formatUnits(bal, 18)} ETH; this needs up to ${formatUnits(gas * maxFee, 18)} ETH for gas on chain ${chainId}.` };
      const raw = await account.signTransaction({ type: 'eip1559', chainId, nonce, to: wallet, data, value: 0n, gas, maxFeePerGas: maxFee, maxPriorityFeePerGas: tip });
      // From here on the transaction may exist: every answer carries its hash, so a failing RPC never hides a
      // transaction that can still be mined (a blind retry could then run the batch twice). Live test 2026-12-22.
      const hash = keccak256(raw);
      const sent = await broadcastSigned(client, raw);
      if (!sent.ok) return { ok: false as const, refused: 'send failed', hash, nonce, reason: `Sending failed: ${sent.reason}. The node may still have taken it: check ${hash} (nonce ${nonce}) before trying again; a new transaction from this key is refused while this one is pending.` };
      let r: Awaited<ReturnType<typeof waitMined>>;
      try {
        r = await waitMined(client, hash, o.receiptTimeoutMs ?? 90_000);
      } catch (e) {
        return { ok: false as const, refused: 'not confirmed', hash, nonce, reason: `Sent as ${hash} (nonce ${nonce}), but its receipt could not be read: ${sanitizeError(e)}. Do NOT send it again: check the hash.` };
      }
      // Sent but not mined in time: the hash is the only way to follow it, so it is returned, never lost in an error.
      if (!r) return { ok: false as const, refused: 'not mined yet', hash, nonce, reason: `Sent as ${hash} (nonce ${nonce}) but not mined within ${Math.round((o.receiptTimeoutMs ?? 90_000) / 1000)} s. Do NOT send it again: check the hash; a new transaction from this key is refused until this one is mined or dropped.` };
      return { ok: true as const, receipt: r, hash };
    } catch (e) {
      // Never echo anything that could carry key material: only the first line of the node's answer.
      const m = e instanceof Error ? (e as { shortMessage?: string }).shortMessage ?? e.message.split('\n')[0] : 'unknown error';
      throw new AgentSignerError(`Sending failed: ${String(m).replace(/0x[0-9a-fA-F]{64,}/g, '0x…').slice(0, 200)}`);
    }
  }

  async function execute(i: { chainId?: number; agentWallet: string; transaction: { to: string; data: string; value?: string; chainId?: number }; agent?: string }) {
    if (!signerEnabled(env)) throw new AgentSignerError('The agent signer is off. The operator enables it with OMEGA_AGENT_SIGNER=1.');
    const chainId = chain(i.chainId);
    const wallet = addr(i.agentWallet, 'agentWallet');
    const bad = txProblem(wallet, chainId, i.transaction, 'execute');
    if (bad) return bad;
    let calls: Call[];
    try {
      calls = decodeExecute(i.transaction.data as Hex);
    } catch {
      return j({ ok: false, refused: 'not an execute call', reason: 'The signer only signs OmegaAgentWallet.execute calls here (a request above the caps goes through omega_agent_propose).' });
    }
    const account = loadAgentAccount(env, i.agent);
    const client = o.clientFor(chainId);
    const f = await formatter(client, chainId, [ETH_ASSET, ...calls.map((c) => c.target)]);
    const p = await prepareExecute(client, { chainId, wallet, agent: account.address, calls, factory: agentWalletFactoryFor(chainId, env), factoryV2: agentWalletFactoryV2For(chainId, env) }, f);
    if (!p.ok) {
      const next = p.refused === 'over the cap' && p.version === 2 ? { next: 'This wallet takes requests above its caps: pass the same transaction to omega_agent_propose to ask the owner.' } : {};
      return j({ ...p, ...next, agentWallet: wallet, agent: account.address });
    }
    const sent = await sendAsAgent(client, account, chainId, wallet, p.transaction.data, p.gasEstimate);
    if (!sent.ok) return j({ ...sent, agentWallet: wallet, agent: account.address });
    const r = sent.receipt;
    return j({ ok: r.status === 'success', status: r.status, hash: sent.hash, block: r.blockNumber, gasUsed: r.gasUsed, agentWallet: wallet, agent: account.address, spend: p.spend.map((x) => ({ asset: x.asset === ETH_ASSET ? 'ETH' : x.asset, expected: f(x.asset, x.expected) })) });
  }

  /**
   * The checks before the agent key asks the owner (`propose`): a v2 wallet from the Omega factory, not paused, this
   * key an active agent, 1 to 8 calls that each pass the wallet's rules (the caps are what the owner decides), every
   * asset moved capped and held by the wallet, a batch that does NOT fit the caps left (that one is simply executed),
   * an expiry within 7 days, and a successful simulation from the agent key.
   */
  async function prepareProposal(client: PublicClient, chainId: number, wallet: Address, agent: Address, calls: Call[], expiresAt: bigint, f: (a: string, v: bigint) => string) {
    const refuse = (refused: string, reason: string) => ({ ok: false as const, refused, reason });
    if (calls.length === 0 || calls.length > MAX_CALLS) return refuse('bad batch', `A request has 1 to ${MAX_CALLS} calls.`);
    const s = await readAgentWallet(client, chainId, wallet, agentWalletFactoryFor(chainId, env), { factoryV2: agentWalletFactoryV2For(chainId, env) });
    if (s.version !== 2) return refuse('not a v2 wallet', 'Requests above the caps are a v2 agent wallet feature; this wallet is v1.');
    if (s.fromFactory !== true) return refuse('not an Omega agent wallet', s.fromFactory === null ? `The Omega agent wallet factory (v2) is not deployed on chain ${chainId} yet.` : `${wallet} was not created by the Omega agent wallet factory.`);
    if (s.paused) return refuse('wallet paused', 'The owner paused this agent wallet. Ask the owner.');
    const ag = s.agents.find((a) => a.agent.toLowerCase() === agent.toLowerCase());
    if (!ag) return refuse('not an agent', `${agent} is not an agent of ${wallet}.`);
    if (ag.validUntil < s.now) return refuse('agent key expired', `This agent key expired at ${new Date(Number(ag.validUntil) * 1000).toISOString()}. The owner can extend it (setAgent).`);
    if (expiresAt <= s.now || expiresAt > s.now + BigInt(AGENT_PROPOSAL_MAX_TTL_SECONDS)) return refuse('bad expiry', `A request expires after now and within ${AGENT_PROPOSAL_MAX_TTL_SECONDS / 86_400} days.`);
    for (let k = 0; k < calls.length; k++) {
      const r = checkCall(s, calls[k]!, k);
      if (r.problem) return refuse('not allowed by the wallet policy', r.problem);
    }
    let over = false;
    const spend: { asset: string; expected: string }[] = [];
    for (const [asset, expected] of agentExpectedOutflow(s, calls)) {
      const c = s.caps.find((x) => x.asset.toLowerCase() === asset);
      if (!c || (asset !== ETH_ASSET.toLowerCase() && c.perPeriod === 0n)) return refuse('asset not capped', `${asset === ETH_ASSET.toLowerCase() ? 'ETH' : asset} has no cap on this wallet, so even an approved request could not move it.`);
      if (expected > c.balance) return refuse('insufficient balance', `The agent wallet holds ${f(c.asset, c.balance)}, this needs ${f(c.asset, expected)}: the owner's approval would fail. Ask the owner to deposit first.`);
      if (expected > c.remainingPerTx || expected > c.remainingInWindow) over = true;
      spend.push({ asset: c.asset === ETH_ASSET ? 'ETH' : c.asset, expected: f(c.asset, expected) });
    }
    if (!over) return refuse('within the caps', 'This batch fits the caps left: send it with omega_agent_execute; no owner approval is needed.');
    const data = encodeAgentPropose(calls, expiresAt);
    let gasEstimate: bigint;
    try {
      await client.call({ account: agent, to: wallet, data });
      gasEstimate = await client.estimateGas({ account: agent, to: wallet, data });
    } catch (e) {
      return refuse('simulation reverted', explainAgentRevert(revertOf(e), f));
    }
    if (gasEstimate > AGENT_GAS_LIMIT_CAP) return refuse('too much gas', `The request needs ${gasEstimate} gas, above the ${AGENT_GAS_LIMIT_CAP} limit.`);
    return { ok: true as const, data, gasEstimate, spend, owner: s.owner };
  }

  /**
   * v2, over the caps: signs and sends the agent's request to the owner (`propose`) with the local key, after the same
   * kind of checks as omega_agent_execute (prepareProposal). Takes the request transaction from a build, or the
   * execute transaction itself (then it expires in `expiresInHours`, default 24). The request is recorded locally.
   */
  async function propose(i: { chainId?: number; agentWallet: string; transaction: { to: string; data: string; value?: string; chainId?: number }; agent?: string; expiresInHours?: number }) {
    if (!signerEnabled(env)) throw new AgentSignerError('The agent signer is off. The operator enables it with OMEGA_AGENT_SIGNER=1.');
    const chainId = chain(i.chainId);
    const wallet = addr(i.agentWallet, 'agentWallet');
    const bad = txProblem(wallet, chainId, i.transaction, 'propose');
    if (bad) return bad;
    const client = o.clientFor(chainId);
    let calls: Call[];
    let expiresAt: bigint | undefined;
    try {
      const d = decodeFunctionData({ abi: AGENT_WALLET_V2_ABI, data: i.transaction.data as Hex });
      if (d.functionName === 'propose') {
        const [c, e] = d.args as readonly [readonly Call[], bigint];
        calls = c.map((x) => ({ target: getAddress(x.target), value: x.value, data: x.data }));
        expiresAt = e;
      } else if (d.functionName === 'execute') {
        calls = (d.args[0] as readonly Call[]).map((x) => ({ target: getAddress(x.target), value: x.value, data: x.data }));
      } else throw new Error('other');
    } catch {
      return j({ ok: false, refused: 'not a request', reason: 'Give the propose transaction from a build (proposal.transaction) or the execute transaction of the batch.' });
    }
    if (i.expiresInHours !== undefined && (!Number.isFinite(i.expiresInHours) || i.expiresInHours <= 0 || i.expiresInHours > AGENT_PROPOSAL_MAX_TTL_SECONDS / 3600)) throw new AgentWalletError(`expiresInHours: more than 0 and at most ${AGENT_PROPOSAL_MAX_TTL_SECONDS / 3600}.`);
    const now = (await client.getBlock()).timestamp;
    if (expiresAt === undefined || i.expiresInHours !== undefined) expiresAt = now + BigInt(Math.round((i.expiresInHours ?? 24) * 3600));
    const account = loadAgentAccount(env, i.agent);
    const f = await formatter(client, chainId, [ETH_ASSET, ...calls.map((c) => c.target)]);
    const p = await prepareProposal(client, chainId, wallet, account.address, calls, expiresAt, f);
    if (!p.ok) return j({ ...p, agentWallet: wallet, agent: account.address });
    const sent = await sendAsAgent(client, account, chainId, wallet, p.data, p.gasEstimate);
    if (!sent.ok) return j({ ...sent, agentWallet: wallet, agent: account.address });
    const r = sent.receipt;
    if (r.status !== 'success') return j({ ok: false, status: r.status, hash: sent.hash, reason: 'The request transaction reverted on chain.' });
    const [made] = await agentProposalsFromTxs(client, wallet, [sent.hash]);
    if (made) recordProposal({ chainId, wallet, hash: made.hash, id: made.id.toString(), txHash: sent.hash, agent: getAddress(account.address), expiresAt: Number(made.expiresAt), at: Date.now() }, env);
    const assets = await assetsOf(client, chainId, { caps: (await readAgentWallet(client, chainId, wallet, agentWalletFactoryFor(chainId, env), { factoryV2: agentWalletFactoryV2For(chainId, env) })).caps });
    return j({
      ok: true,
      status: r.status,
      txHash: sent.hash,
      block: r.blockNumber,
      gasUsed: r.gasUsed,
      agentWallet: wallet,
      agent: account.address,
      request: made ? { hash: made.hash, id: made.id, expiresAt: new Date(Number(made.expiresAt) * 1000).toISOString(), calls: made.calls.map((c) => describeAgentCall(chainId, c, assets)), wouldLeave: p.spend } : null,
      tellTheOwner: `The owner (${p.owner}) decides on the Agents page, in the extension or with omega_agent_proposal_build (hash ${made?.hash ?? '?'}, transaction ${sent.hash}). Nothing moves until then. Check it with omega_agent_proposal_status.`,
    });
  }

  /** The agent withdraws its own pending request (cancelProposal), signed with the local key. */
  async function proposalCancel(i: { chainId?: number; agentWallet: string; hash: string; agent?: string }) {
    if (!signerEnabled(env)) throw new AgentSignerError('The agent signer is off. The operator enables it with OMEGA_AGENT_SIGNER=1.');
    const chainId = chain(i.chainId);
    const wallet = addr(i.agentWallet, 'agentWallet');
    if (!H32.test(i.hash ?? '')) throw new AgentWalletError('hash: the 32-byte request hash.');
    const hash = i.hash.toLowerCase() as Hex;
    const client = o.clientFor(chainId);
    const s = await readAgentWallet(client, chainId, wallet, agentWalletFactoryFor(chainId, env), { factoryV2: agentWalletFactoryV2For(chainId, env) });
    if (s.version !== 2) return j({ ok: false, refused: 'not a v2 wallet', reason: 'This wallet is v1: it has no requests.' });
    if (s.fromFactory !== true) return j({ ok: false, refused: 'not an Omega agent wallet', reason: `${wallet} was not created by the Omega agent wallet factory (v2).` });
    const account = loadAgentAccount(env, i.agent);
    const rec = await readAgentProposal(client, wallet, hash);
    if (rec.status === 'none') return j({ ok: false, refused: 'not found', reason: 'There is no request with this hash on this wallet.' });
    if (rec.status !== 'pending' && rec.status !== 'expired') return j({ ok: false, refused: 'not pending', reason: `This request is ${rec.status}: nothing to withdraw.` });
    if (rec.agent.toLowerCase() !== account.address.toLowerCase()) return j({ ok: false, refused: 'not this agent', reason: `Request ${hash} was made by ${rec.agent}; only that agent can withdraw it.` });
    const data = encodeFunctionData({ abi: AGENT_WALLET_V2_ABI, functionName: 'cancelProposal', args: [hash] });
    let gasEstimate: bigint;
    try {
      await client.call({ account: account.address, to: wallet, data });
      gasEstimate = await client.estimateGas({ account: account.address, to: wallet, data });
    } catch (e) {
      return j({ ok: false, refused: 'simulation reverted', reason: explainAgentRevert(revertOf(e)) });
    }
    const sent = await sendAsAgent(client, account, chainId, wallet, data, gasEstimate);
    if (!sent.ok) return j({ ...sent, agentWallet: wallet, agent: account.address });
    return j({ ok: sent.receipt.status === 'success', status: sent.receipt.status, txHash: sent.hash, block: sent.receipt.blockNumber, gasUsed: sent.receipt.gasUsed, agentWallet: wallet, hash, now: 'cancelled' });
  }

  return {
    agentWalletRead: read,
    agentWalletBuild: build,
    agentWrap: wrap,
    agentWalletProposals: proposals,
    agentProposalBuild: proposalBuild,
    agentProposalStatus: proposalStatus,
    agentKeyCreate: keyCreate,
    // One signing flow at a time in this process (shared with strategies and paid requests): no nonce races.
    agentExecute: (i: Parameters<typeof execute>[0]) => withAgentSigningLock(() => execute(i)),
    agentPropose: (i: Parameters<typeof propose>[0]) => withAgentSigningLock(() => propose(i)),
    agentProposalCancel: (i: Parameters<typeof proposalCancel>[0]) => withAgentSigningLock(() => proposalCancel(i)),
    agentSignerEnabled: () => signerEnabled(env),
  };
}

export type AgentTools = ReturnType<typeof createAgentTools>;
