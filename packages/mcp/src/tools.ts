/**
 * The Omega tools for AI agents: read-only and unsigned. Each tool returns plain JSON (amounts as decimal strings in
 * base units plus a formatted copy). Nothing here signs or sends: the agent's own wallet signs the transactions
 * `omega_swap_build` returns, after the agent (or its user) has read the checks.
 *
 * Token identity is the ADDRESS. Symbols are accepted only for the four tokens Omega pins on Robinhood Chain (ETH, WETH,
 * USDG, OMEGA); any other token must be given by address and goes through the token risk check first.
 */
import { getAddress, isAddress, type Address, type Hex } from 'viem';
import {
  omegaContracts,
  createOmegaSdk,
  SDK_VERSION,
  type OmegaSdk,
} from '@omega/sdk';
import {
  NoRouteError,
  quoteAnyTokenRoute,
  readErc20Allowance,
  readErc20Balance,
  readErc20Metadata,
  readUniversalFeeBps,
  simulateCall,
  universalAdapterFor,
  UNISWAP_V3_DEPLOYMENTS,
  USDG_4663,
  createReadClient,
  remoteChain,
  type AnyTokenRoute,
  type FetchLike,
} from '@omega/chain';
import { formatUnits, parseUnits } from '@omega/domain';
import { OMEGA_TOKEN } from '@omega/domain/omegaToken';
import { createActionTools } from './actions.ts';
import { createAgentTools } from './agentTools.ts';
import { remoteRpcUrl } from './agentWallet.ts';
import { createStrategyTools } from './strategyTools.ts';
import type { KdfParams } from './agentSigner.ts';
import { buildOmegaRouterSwap, checkTokenRisk, tokenRiskGate, type TokenRiskReport } from '@omega/security';

export const OMEGA_MCP_VERSION = '0.3.0' as const;
export const CHAIN_ID = 4663;
/** A built swap is valid for this long (the contract refuses more than 30 minutes). */
export const SWAP_DEADLINE_SECONDS = 600n;
export const MAX_SLIPPAGE_BPS = 500;
export const DEFAULT_SLIPPAGE_BPS = 50;

export interface PinnedToken {
  symbol: 'ETH' | 'WETH' | 'USDG' | 'OMEGA';
  address: Address | 'native';
  decimals: number;
  name: string;
}

/** The only tokens a symbol may name. Everything else is by address. */
export function pinnedTokens(chainId = CHAIN_ID): PinnedToken[] {
  const d = UNISWAP_V3_DEPLOYMENTS[chainId];
  if (!d) return [];
  const out: PinnedToken[] = [
    { symbol: 'ETH', address: 'native', decimals: 18, name: 'Ether' },
    { symbol: 'WETH', address: getAddress(d.weth), decimals: 18, name: 'Wrapped Ether' },
    { symbol: 'USDG', address: getAddress(USDG_4663), decimals: 6, name: 'Global Dollar' },
  ];
  const o = OMEGA_TOKEN[chainId];
  if (o) out.push({ symbol: 'OMEGA', address: getAddress(o.address), decimals: 18, name: o.name });
  return out;
}

export class ToolError extends Error {}

export interface ResolvedToken {
  address: Address | 'native';
  symbol: string;
  name: string;
  decimals: number;
  /** One of Omega's pinned tokens (no risk check needed). */
  pinned: boolean;
}

/** `ETH`, `WETH`, `USDG`, `OMEGA` (any case, optional `$`) or a 0x address. Anything else is refused. */
export async function resolveToken(sdk: OmegaSdk, input: string): Promise<ResolvedToken> {
  const t = input.trim();
  // Mixed case must be the exact checksum: a mistyped character is refused, never lower-cased away.
  if (/^0x/i.test(t) && /[A-F]/.test(t.slice(2)) && /[a-f]/.test(t.slice(2)) && !isAddress(t, { strict: true })) {
    throw new ToolError(`${t} has a wrong checksum: a character is mistyped. Copy the address again.`);
  }
  const sym = t.replace(/^\$/, '').toUpperCase();
  const pin = pinnedTokens(sdk.chainId).find((p) => p.symbol === sym || (p.address !== 'native' && p.address.toLowerCase() === t.toLowerCase()));
  if (pin) return { address: pin.address, symbol: pin.symbol, name: pin.name, decimals: pin.decimals, pinned: true };
  if (!isAddress(t, { strict: false })) {
    throw new ToolError(`"${input}" is not a token Omega knows by name. Give the token's 0x address (symbols are accepted only for ETH, WETH, USDG and OMEGA, because anyone can copy a name).`);
  }
  const address = getAddress(t);
  const m = await readErc20Metadata(sdk.readClient, address).catch(() => null);
  if (!m || m.decimals === null) throw new ToolError(`There is no ERC-20 token with decimals at ${address} on chain ${sdk.chainId}.`);
  return { address, symbol: m.symbol ?? '(no symbol)', name: m.name ?? '(no name)', decimals: m.decimals, pinned: false };
}

/** JSON-safe copy: bigint → decimal string. */
export function toJson(v: unknown): unknown {
  return JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
}

export function parseAmount(amount: string, decimals: number): bigint {
  const s = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new ToolError(`"${amount}" is not an amount. Use a plain decimal number like 0.05.`);
  const raw = parseUnits(s, decimals);
  if (raw <= 0n) throw new ToolError('The amount must be more than zero.');
  return raw;
}

export function clampSlippage(bps: number | undefined): number {
  const s = bps ?? DEFAULT_SLIPPAGE_BPS;
  if (!Number.isInteger(s) || s < 1 || s > MAX_SLIPPAGE_BPS) throw new ToolError(`slippageBps must be a whole number from 1 to ${MAX_SLIPPAGE_BPS} (5%).`);
  return s;
}

const fmt = (raw: bigint, decimals: number, symbol: string) => ({ raw: raw.toString(), formatted: `${formatUnits(raw, decimals)} ${symbol}` });

export interface CreateToolsOptions {
  rpcUrl?: string;
  fetchFn?: FetchLike;
  /** RPC for Base (8453) agent wallets. Default: OMEGA_BASE_RPC_URL, else the public Base RPC. */
  baseRpcUrl?: string;
  /**
   * RPCs for the other remote chains (42161 Arbitrum One, 10 OP Mainnet, 1 Ethereum, 130 Unichain), by chain id. Default:
   * the chain's OMEGA_<SLUG>_RPC_URL (OMEGA_ARBITRUM_RPC_URL, OMEGA_OPTIMISM_RPC_URL, OMEGA_ETHEREUM_RPC_URL,
   * OMEGA_UNICHAIN_RPC_URL), else its
   * public RPC. Used only once Omega's agent wallet factory is deployed there.
   */
  remoteRpcUrls?: Readonly<Record<number, string>>;
  /** Environment for the agent signer (default process.env). */
  env?: Record<string, string | undefined>;
  /** Keystore scrypt cost (tests only). */
  kdf?: KdfParams;
}

export function createTools(opts: CreateToolsOptions = {}) {
  const sdk = createOmegaSdk({ chainId: CHAIN_ID, ...(opts.rpcUrl ? { rpcUrl: opts.rpcUrl } : {}) });
  const rc = sdk.readClient;
  const env = opts.env ?? process.env;
  const remoteClients = new Map<number, ReturnType<typeof createReadClient>>();
  const readClientFor = (chainId: number) => {
    if (chainId === CHAIN_ID) return rc;
    // Each remote chain reads its own RPC; a chain that is neither Robinhood Chain nor a remote chain is refused.
    if (!remoteChain(chainId)) throw new ToolError(`Chain ${chainId} is not supported here.`);
    let c = remoteClients.get(chainId);
    if (!c) {
      const url = chainId === 8453 ? (opts.baseRpcUrl ?? env.OMEGA_BASE_RPC_URL ?? 'https://mainnet.base.org') : (opts.remoteRpcUrls?.[chainId] ?? remoteRpcUrl(chainId, env));
      c = createReadClient(chainId, { rpcUrl: url });
      remoteClients.set(chainId, c);
    }
    return c;
  };
  const agent = createAgentTools({
    clientFor: (chainId) => readClientFor(chainId).client,
    pinned: (chainId) => (chainId === CHAIN_ID ? pinnedTokens(chainId) : []),
    env,
    ...(opts.kdf ? { kdf: opts.kdf } : {}),
  });
  const weth = getAddress(UNISWAP_V3_DEPLOYMENTS[CHAIN_ID]!.weth);
  const routeAddr = (t: ResolvedToken): Address => (t.address === 'native' ? weth : t.address);

  async function risk(t: ResolvedToken): Promise<TokenRiskReport | null> {
    return t.pinned || t.address === 'native' ? null : checkTokenRisk(rc, t.address);
  }

  function riskSummary(r: TokenRiskReport | null) {
    if (!r) return { level: 'pinned', headline: 'One of Omega’s pinned tokens.' };
    return { level: r.level, headline: r.headline, findings: r.findings.map((f) => ({ severity: (f as { severity?: string }).severity, text: (f as { text?: string; title?: string }).text ?? (f as { title?: string }).title })), limitations: r.limitations };
  }

  async function quote(tokenIn: string, tokenOut: string, amount: string, slippageBps?: number) {
    const adapter = universalAdapterFor(CHAIN_ID);
    if (!adapter) throw new ToolError('The Omega swap contract is not deployed on this chain.');
    const [a, b] = await Promise.all([resolveToken(sdk, tokenIn), resolveToken(sdk, tokenOut)]);
    if (routeAddr(a).toLowerCase() === routeAddr(b).toLowerCase()) throw new ToolError('Pick two different tokens (ETH and WETH count as the same here).');
    const amountIn = parseAmount(amount, a.decimals);
    const slip = clampSlippage(slippageBps);
    const feeBps = await readUniversalFeeBps(rc, adapter, routeAddr(a), routeAddr(b));
    let route: AnyTokenRoute;
    try {
      route = await quoteAnyTokenRoute(rc, { tokenIn: routeAddr(a), tokenOut: routeAddr(b), amountIn, slippageBps: slip, feeBps });
    } catch (e) {
      if (e instanceof NoRouteError) throw new ToolError(`No route: ${e.message}`);
      throw e;
    }
    const feeDec = route.feeToken.toLowerCase() === routeAddr(a).toLowerCase() ? a.decimals : b.decimals;
    const feeSym = route.feeToken.toLowerCase() === routeAddr(a).toLowerCase() ? a.symbol : b.symbol;
    return { adapter, a, b, amountIn, slip, feeBps, route, feeDec, feeSym };
  }

  const describeQuote = (q: Awaited<ReturnType<typeof quote>>) => ({
    chainId: CHAIN_ID,
    omegaSwapContract: q.adapter,
    tokenIn: { ...q.a, amount: fmt(q.amountIn, q.a.decimals, q.a.symbol) },
    tokenOut: { ...q.b, expected: fmt(q.route.expectedOut, q.b.decimals, q.b.symbol), atLeast: fmt(q.route.minAmountOut, q.b.decimals, q.b.symbol) },
    omegaFee: { bps: q.feeBps, amount: fmt(q.route.feeAmount, q.feeDec, q.feeSym), side: q.route.feeSide, goesTo: 'Omega’s fee collector, split 40% $LOCK buybacks / 50% lockers / 10% team by contract' },
    route: q.route.legLabels,
    venues: q.route.venues,
    priceImpactBps: q.route.priceImpactBps,
    slippageBps: q.slip,
    executable: q.route.executable,
    block: q.route.blockNumber.toString(),
  });

  const actions = createActionTools(sdk, opts.fetchFn ? { fetchFn: opts.fetchFn } : {});
  const strategies = createStrategyTools({ env, readClientFor });
  const api = {
    sdk,
    ...actions,
    ...agent,
    ...strategies,

    /** With agentWallet: built for the agent wallet (it pays and receives), then wrapped in one execute from `account`, the agent key. */
    async bridgeBuild(i: Parameters<typeof actions.bridgeBuild>[0] & { agentWallet?: string }) {
      if (!i.agentWallet) return actions.bridgeBuild(i);
      return agent.agentWrap(CHAIN_ID, i.account, i.agentWallet, await actions.bridgeBuild({ ...i, account: i.agentWallet, openFill: true }));
    },

    async sendBuild(i: Parameters<typeof actions.sendBuild>[0] & { agentWallet?: string }) {
      if (!i.agentWallet) return actions.sendBuild(i);
      return agent.agentWrap(CHAIN_ID, i.account, i.agentWallet, await actions.sendBuild({ ...i, account: i.agentWallet }));
    },

    async overview() {
      const c = omegaContracts(CHAIN_ID);
      const adapter = universalAdapterFor(CHAIN_ID);
      const usdg = getAddress(USDG_4663);
      const [std, stable] = adapter ? await Promise.all([readUniversalFeeBps(rc, adapter, weth, usdg), readUniversalFeeBps(rc, adapter, usdg, usdg).catch(() => null)]) : [null, null];
      return toJson({
        name: 'OMEGA',
        mcpVersion: OMEGA_MCP_VERSION,
        sdkVersion: SDK_VERSION,
        chain: { id: CHAIN_ID, name: 'Robinhood Chain', explorer: 'https://robinhoodchain.blockscout.com' },
        whatAgentsCanDo: [
          'Quote and build swaps of any Robinhood Chain token through the Omega swap contract (Uniswap v2/v3/v4 and Pons), with the Omega fee',
          'Check a token for risks (honeypot signs, owner powers, liquidity) before buying it',
          'Analyze and simulate any transaction before signing it',
          'Read balances and HoodLock locks',
          'Bridge ETH, WETH and USDG from Robinhood Chain to Ethereum, Base, Arbitrum and other chains with Across, with the Omega fee',
          'Send ETH or tokens with recipient checks (look-alike addresses, token contracts, burn addresses, contracts)',
          'Find and revoke token approvals',
          'Lock, extend and withdraw HoodLock locks',
          'Send privately to a stealth address (ERC-5564)',
          'Read an Omega vault (balances, devices, pending recovery)',
          'Operate an Omega agent wallet within spend caps its owner set on chain (Robinhood Chain and Base): read caps and what is left, build the owner’s setup transactions, wrap swaps, bridges and sends for the agent key',
        ],
        signing: 'Omega never signs or holds keys. Tools return unsigned transactions; the agent’s own wallet signs and sends them in order.',
        omegaToken: OMEGA_TOKEN[CHAIN_ID] ? { address: OMEGA_TOKEN[CHAIN_ID]!.address, symbol: 'OMEGA', buy: 'omega_swap_build with tokenOut "OMEGA"' } : null,
        swapFees: { standardBps: std, stablePairBps: stable, ceilingBps: 100 },
        revenueSplit: { lockBuybacks: '40%', lockers: '50%', team: '10%', enforcedBy: 'RevenueRouter contract' },
        contracts: { swapRouter: adapter ?? null, ...c },
        pinnedTokens: pinnedTokens(),
        docs: 'https://docs.omegavault.tech/developers/agents',
      });
    },

    async tokenInfo(token: string) {
      const t = await resolveToken(sdk, token);
      const r = await risk(t);
      return toJson({ ...t, risk: riskSummary(r) });
    },

    async tokenRisk(token: string) {
      const t = await resolveToken(sdk, token);
      if (t.address === 'native' || t.pinned) return toJson({ ...t, risk: riskSummary(null) });
      const r = await checkTokenRisk(rc, t.address);
      return toJson({ token: t, level: r.level, headline: r.headline, findings: r.findings, bestLiquidity: r.bestLiquidity, limitations: r.limitations, block: r.blockNumber });
    },

    async balances(owner: string, tokens?: string[]) {
      if (!isAddress(owner, { strict: false })) throw new ToolError(`${owner} is not an address.`);
      const who = getAddress(owner);
      const list = tokens?.length ? await Promise.all(tokens.map((t) => resolveToken(sdk, t))) : pinnedTokens().map((p) => ({ ...p, pinned: true }) as ResolvedToken);
      const rows = await Promise.all(
        list.map(async (t) => {
          const raw = t.address === 'native' ? await rc.client.getBalance({ address: who }) : (await readErc20Balance(rc, t.address, who)).raw;
          return { symbol: t.symbol, address: t.address, ...fmt(raw, t.decimals, t.symbol) };
        }),
      );
      return toJson({ owner: who, chainId: CHAIN_ID, balances: rows });
    },

    async swapQuote(i: { tokenIn: string; tokenOut: string; amount: string; slippageBps?: number }) {
      const q = await quote(i.tokenIn, i.tokenOut, i.amount, i.slippageBps);
      const [ra, rb] = await Promise.all([risk(q.a), risk(q.b)]);
      return toJson({ ...describeQuote(q), risk: { tokenIn: riskSummary(ra), tokenOut: riskSummary(rb) }, note: 'A quote only. Call omega_swap_build with the account that will sign to get the transactions.' });
    },

    async swapBuild(i: { account: string; tokenIn: string; tokenOut: string; amount: string; slippageBps?: number; acknowledgeRisk?: boolean; agentWallet?: string }): Promise<unknown> {
      if (i.agentWallet) {
        const { agentWallet, ...rest } = i;
        return agent.agentWrap(CHAIN_ID, i.account, agentWallet, await api.swapBuild({ ...rest, account: agentWallet }));
      }
      if (!isAddress(i.account, { strict: false })) throw new ToolError(`${i.account} is not an address.`);
      const account = getAddress(i.account);
      const q = await quote(i.tokenIn, i.tokenOut, i.amount, i.slippageBps);
      const [ra, rb] = await Promise.all([risk(q.a), risk(q.b)]);
      for (const r of [ra, rb]) {
        if (!r) continue;
        const g = tokenRiskGate(r, i.acknowledgeRisk === true);
        if (!g.allowed) {
          return toJson({ ok: false, refused: r.level === 'blocked' ? 'blocked token' : 'high-risk token needs acknowledgeRisk: true', reason: g.reason, risk: riskSummary(r) });
        }
      }
      if (!q.route.executable) throw new ToolError('This route cannot run through the Omega swap contract right now.');
      const now = BigInt(Math.floor(Date.now() / 1000));
      const built = buildOmegaRouterSwap({
        chainId: CHAIN_ID,
        adapter: q.adapter,
        account,
        route: q.route,
        tokenIn: q.a.address === 'native' ? 'native' : q.a.address,
        tokenOut: q.b.address === 'native' ? 'native' : q.b.address,
        amountIn: q.amountIn,
        feeBps: q.feeBps,
        deadline: now + SWAP_DEADLINE_SECONDS,
        nowSeconds: now,
      });
      if (!built.ok) return toJson({ ok: false, refused: 'checks failed', checks: built.checks });
      const txs: { step: number; description: string; to: Address; data: Hex; value: string; chainId: number }[] = [];
      let needsApproval = false;
      if (built.approveToken) {
        const allowance = (await readErc20Allowance(rc, built.approveToken, account, q.adapter)).raw;
        if (allowance < q.amountIn) {
          needsApproval = true;
          const a = sdk.tx.buildExactApproval(built.approveToken, q.adapter, q.amountIn);
          txs.push({ step: 1, description: `Approve exactly ${formatUnits(q.amountIn, q.a.decimals)} ${q.a.symbol} for the Omega swap contract`, to: a.to, data: a.data, value: '0', chainId: CHAIN_ID });
        }
      }
      txs.push({ step: txs.length + 1, description: `Swap ${formatUnits(q.amountIn, q.a.decimals)} ${q.a.symbol} for at least ${formatUnits(q.route.minAmountOut, q.b.decimals)} ${q.b.symbol} through the Omega swap contract`, to: built.tx.to, data: built.tx.data, value: built.tx.value.toString(), chainId: CHAIN_ID });
      const sim = needsApproval ? null : await simulateCall(rc, { chainId: CHAIN_ID, from: account, to: built.tx.to, data: built.tx.data, value: built.tx.value });
      return toJson({
        ok: true,
        quote: describeQuote(q),
        risk: { tokenIn: riskSummary(ra), tokenOut: riskSummary(rb) },
        transactions: txs,
        checks: built.checks,
        simulation: sim ? { status: sim.status, gasEstimate: sim.gasEstimate, revertReason: sim.revertReason ?? null } : { status: 'skipped', reason: 'The swap needs the approval first; simulate it after the approval confirms.' },
        expiresAt: new Date(Number(now + SWAP_DEADLINE_SECONDS) * 1000).toISOString(),
        howToSend: 'Sign and send the transactions in order from the account above, on chain 4663, waiting for each to confirm. Do not change to, data or value. If it expires, build it again.',
      });
    },

    async analyzeTransaction(i: { from: string; to: string; data?: string; value?: string }) {
      if (!isAddress(i.from, { strict: false }) || !isAddress(i.to, { strict: false })) throw new ToolError('from and to must be addresses.');
      if (i.data !== undefined && !/^0x([0-9a-fA-F]{2})*$/.test(i.data)) throw new ToolError('data must be 0x-prefixed hex.');
      if (i.value !== undefined && !/^\d+$/.test(i.value)) throw new ToolError('value must be a whole number of wei.');
      const tx = { from: getAddress(i.from), to: getAddress(i.to), ...(i.data ? { data: i.data as Hex } : {}), ...(i.value ? { value: BigInt(i.value) } : {}) };
      const r = await sdk.security.analyze(tx, {});
      return toJson({ verdict: r.verdict, verdictText: r.verdictText, caveat: r.caveat, findings: r.findings, decoded: r.decoded ?? null, limitations: r.limitations });
    },

    async hoodlockLocks(owner: string) {
      if (!isAddress(owner, { strict: false })) throw new ToolError(`${owner} is not an address.`);
      return toJson({ owner: getAddress(owner), locks: await sdk.hoodlock.locksOf(getAddress(owner)), note: sdk.hoodlock.lockFlowNotice });
    },
  };
  return api;
}

export type OmegaTools = ReturnType<typeof createTools>;
