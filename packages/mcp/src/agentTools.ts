/**
 * MCP tools for Omega agent wallets: read a wallet, build the owner's transactions (unsigned), wrap a built swap /
 * bridge / send for an agent wallet, and (only when the operator enabled the signer) create a local agent key and sign
 * and send agent batches. See agentWallet.ts for the checks and docs/agents/agent-wallets.md for the design.
 */
import { encodeFunctionData, erc20Abi, getAddress, isAddress, zeroAddress, type Address, type Hex, type PublicClient } from 'viem';
import { formatUnits } from '@omega/domain';
import {
  AGENT_CHAINS,
  AGENT_GAS_LIMIT_CAP,
  AGENT_WALLET_ABI,
  AGENT_WALLET_FACTORY_ABI,
  AgentWalletError,
  agentWalletFactoryFor,
  decodeExecute,
  defaultRules,
  ETH_ASSET,
  parseCapAmount,
  periodSeconds,
  prepareExecute,
  readAgentWallet,
  saltFor,
  type Call,
  type Policy,
} from './agentWallet.ts';
import { AgentSignerError, createAgentKey, DEFAULT_KDF, listAgentKeys, loadAgentAccount, signerEnabled, type KdfParams } from './agentSigner.ts';

type Env = Record<string, string | undefined>;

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
  action: 'create' | 'setCap' | 'removeCap' | 'setAgent' | 'revokeAgent' | 'pause' | 'unpause' | 'setRecipient' | 'withdraw';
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
  if (!/^0x[0-9a-fA-F]{40}$/.test(t)) throw new AgentWalletError(`${field}: "${t.slice(0, 60)}" is not an address.`);
  const body = t.slice(2);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && !isAddress(t, { strict: true })) throw new AgentWalletError(`${field}: ${t} has a wrong checksum, so a character is mistyped.`);
  return getAddress(t);
}

const j = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

export function createAgentTools(o: AgentToolOptions) {
  const env = o.env ?? process.env;
  const kdf = o.kdf ?? DEFAULT_KDF;

  function chain(chainId: number | undefined): number {
    const c = chainId ?? 4663;
    if (!AGENT_CHAINS[c]) throw new AgentWalletError(`Agent wallets run on ${Object.entries(AGENT_CHAINS).map(([id, x]) => `${x.name} (${id})`).join(' and ')}; not chain ${c}.`);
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
      return { address: a, symbol: String(symbol).slice(0, 16), decimals: Number(decimals) };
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

  async function read(i: { wallet: string; chainId?: number }) {
    const chainId = chain(i.chainId);
    const client = o.clientFor(chainId);
    const s = await readAgentWallet(client, chainId, addr(i.wallet, 'wallet'), agentWalletFactoryFor(chainId, env));
    const f = await formatter(client, chainId, s.caps.map((c) => c.asset));
    const { labels } = defaultRules(chainId);
    return j({
      chainId,
      wallet: s.wallet,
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
        windowResetsAt: c.resetsAt > 0n ? new Date(Number(c.resetsAt) * 1000).toISOString() : null,
      })),
      allowedCalls: s.rules.map((r) => ({ target: r.target, name: labels[r.target.toLowerCase()] ?? null, selector: r.selector, addressCheck: ['none', 'must be the wallet', 'wallet or allowlisted recipient'][r.check] })),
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
    const now = BigInt(Math.floor(Date.now() / 1000));
    const validDays = (d: number | undefined) => {
      const x = d ?? 30;
      if (!Number.isFinite(x) || x <= 0 || x > 3650) throw new AgentWalletError('agentValidDays must be more than 0 and at most 3650.');
      return now + BigInt(Math.round(x * 86400));
    };

    if (i.action === 'create') {
      const factory = factoryOrRefuse(chainId);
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
      const d = defaultRules(chainId);
      const recipients = (i.recipients?.length ? i.recipients.map((r) => addr(r, 'recipients')) : [owner]).filter((v, k, arr) => arr.findIndex((x) => x.toLowerCase() === v.toLowerCase()) === k);
      const validUntil = validDays(i.agentValidDays);
      const policy: Policy = { agents: [{ agent, validUntil }], caps, rules: d.rules, spenders: d.spenders, recipients };
      const salt = saltFor(i.salt ? `${i.salt}` : undefined);
      const wallet = (await client.readContract({ address: factory, abi: AGENT_WALLET_FACTORY_ABI, functionName: 'predictWallet', args: [owner, salt, policy] })) as Address;
      push(`Create the agent wallet ${wallet} (owner ${owner}, agent ${agent} until ${new Date(Number(validUntil) * 1000).toISOString()})`, factory, encodeFunctionData({ abi: AGENT_WALLET_FACTORY_ABI, functionName: 'createWallet', args: [owner, salt, policy] }));
      if (i.fundEth) {
        const v = parseCapAmount(i.fundEth, 18, 'fundEth');
        if (v > 0n) push(`Fund the agent wallet with ${i.fundEth} ETH`, wallet, '0x', v);
      }
      return j({
        ok: true,
        chainId,
        wallet,
        owner,
        agent,
        agentValidUntil: new Date(Number(validUntil) * 1000).toISOString(),
        caps: capText,
        allowedCalls: d.rules.map((r) => ({ target: r.target, name: d.labels[r.target.toLowerCase()] ?? null, selector: r.selector })),
        recipients,
        salt,
        transactions: txs,
        howToSend: `The OWNER (${owner}) signs and sends these in order on chain ${chainId}. The agent key never signs them. The agent also needs a little ETH on its own address for gas.`,
      });
    }

    const wallet = addr(i.wallet, 'wallet');
    const s = await readAgentWallet(client, chainId, wallet, agentWalletFactoryFor(chainId, env));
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
    const p = await prepareExecute(client, { chainId, wallet, agent, calls, factory: agentWalletFactoryFor(chainId, env) }, f);
    const rest = Object.fromEntries(Object.entries(b).filter(([k]) => !['transactions', 'simulation', 'howToSend', 'expiresAt', 'validUntil'].includes(k)));
    if (!p.ok) return j({ ok: false, refused: p.refused, reason: p.reason, agentWallet: wallet, agent, built: rest, innerCalls: b.transactions.map((t) => t.description) });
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

  function keyCreate() {
    try {
      const k = createAgentKey(env, kdf);
      return j({ ok: true, address: k.address, keystore: k.file, encryptedAtRest: 'Web3 Secret Storage v3 (scrypt, AES-128-CTR), file mode 600', next: `Ask the owner to create an agent wallet for ${k.address} (omega_agent_wallet_build action "create") and to send a little ETH to ${k.address} for gas. The private key never leaves this machine and is never shown.` });
    } catch (e) {
      throw new AgentSignerError(e instanceof AgentSignerError ? e.message : 'Could not create the agent key.');
    }
  }

  async function execute(i: { chainId?: number; agentWallet: string; transaction: { to: string; data: string; value?: string; chainId?: number }; agent?: string }) {
    if (!signerEnabled(env)) throw new AgentSignerError('The agent signer is off. The operator enables it with OMEGA_AGENT_SIGNER=1.');
    const chainId = chain(i.chainId);
    const wallet = addr(i.agentWallet, 'agentWallet');
    const t = i.transaction;
    if (!t || addr(t.to, 'transaction.to').toLowerCase() !== wallet.toLowerCase()) return j({ ok: false, refused: 'not an agent wallet call', reason: 'The signer only signs execute calls to the agent wallet itself.' });
    if (t.value !== undefined && t.value !== '0') return j({ ok: false, refused: 'value not allowed', reason: 'Agent batches carry no ETH value; the wallet pays from its own balance.' });
    if (t.chainId !== undefined && t.chainId !== chainId) return j({ ok: false, refused: 'wrong chain', reason: `The transaction is for chain ${t.chainId}, not ${chainId}.` });
    if (!/^0x([0-9a-fA-F]{2})*$/.test(t.data ?? '')) throw new AgentWalletError('transaction.data must be 0x-prefixed hex.');
    let calls: Call[];
    try {
      calls = decodeExecute(t.data as Hex);
    } catch {
      return j({ ok: false, refused: 'not an execute call', reason: 'The signer only signs OmegaAgentWallet.execute calls.' });
    }
    const account = loadAgentAccount(env, i.agent);
    const client = o.clientFor(chainId);
    const f = await formatter(client, chainId, [ETH_ASSET, ...calls.map((c) => c.target)]);
    const p = await prepareExecute(client, { chainId, wallet, agent: account.address, calls, factory: agentWalletFactoryFor(chainId, env) }, f);
    if (!p.ok) return j({ ...p, agentWallet: wallet, agent: account.address });
    try {
      const [nonce, block, tip, bal] = await Promise.all([client.getTransactionCount({ address: account.address, blockTag: 'pending' }), client.getBlock(), client.estimateMaxPriorityFeePerGas().catch(() => 0n), client.getBalance({ address: account.address })]);
      let gas = (p.gasEstimate * 125n) / 100n + 20_000n;
      if (gas > AGENT_GAS_LIMIT_CAP) gas = AGENT_GAS_LIMIT_CAP;
      // 2x the current base fee + tip: stays valid through a few blocks of rising fees.
      const maxFee = (block.baseFeePerGas ?? 0n) * 2n + tip;
      const fees = { maxPriorityFeePerGas: tip };
      if (bal < gas * maxFee) return j({ ok: false, refused: 'agent key needs gas', reason: `The agent key ${account.address} holds ${formatUnits(bal, 18)} ETH; this needs up to ${formatUnits(gas * maxFee, 18)} ETH for gas on chain ${chainId}.` });
      const raw = await account.signTransaction({ type: 'eip1559', chainId, nonce, to: wallet, data: p.transaction.data, value: 0n, gas, maxFeePerGas: maxFee, maxPriorityFeePerGas: fees.maxPriorityFeePerGas ?? 0n });
      const hash = await client.sendRawTransaction({ serializedTransaction: raw });
      const r = await client.waitForTransactionReceipt({ hash, timeout: o.receiptTimeoutMs ?? 90_000 });
      return j({ ok: r.status === 'success', status: r.status, hash, block: r.blockNumber, gasUsed: r.gasUsed, agentWallet: wallet, agent: account.address, spend: p.spend.map((x) => ({ asset: x.asset === ETH_ASSET ? 'ETH' : x.asset, expected: f(x.asset, x.expected) })) });
    } catch (e) {
      // Never echo anything that could carry key material: only the first line of the node's answer.
      const m = e instanceof Error ? (e as { shortMessage?: string }).shortMessage ?? e.message.split('\n')[0] : 'unknown error';
      throw new AgentSignerError(`Sending failed: ${String(m).replace(/0x[0-9a-fA-F]{64,}/g, '0x…').slice(0, 200)}`);
    }
  }

  return {
    agentWalletRead: read,
    agentWalletBuild: build,
    agentWrap: wrap,
    agentKeyCreate: keyCreate,
    agentExecute: execute,
    agentSignerEnabled: () => signerEnabled(env),
  };
}

export type AgentTools = ReturnType<typeof createAgentTools>;
