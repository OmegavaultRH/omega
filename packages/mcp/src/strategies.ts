/**
 * Agent strategies: DCA, limit orders and rebalancing, run by the agent key inside its Omega agent wallet's on-chain
 * caps. Every run goes the omega_agent_execute way (agentSend.ts): the local policy mirror, the remaining caps and a
 * simulation first, then one signed `execute`. A run that would break a cap is a recorded refusal, never a workaround.
 *
 * Exactly-once runs: the signed transaction (hash, nonce, bytes) is written to the state file BEFORE it is broadcast.
 * After a crash, a restart or a receipt timeout the next pass resolves that record first: mined (record the receipt),
 * still pending (wait), never reached the node (re-send the SAME bytes, which can execute at most once) or dead (its
 * nonce went to another transaction: nothing moved, the run may be planned again). A strategy never signs a new run
 * while it has an unresolved one.
 *
 * The scheduler runs only while the MCP process runs and only with OMEGA_AGENT_SIGNER=1; missed runs are not caught
 * up. Wake-ups get a random jitter; RPC errors back off exponentially (capped); three reverted runs in a row stop the
 * strategy (status "error"). One process per state file runs the scheduler (pid lock).
 */
import { randomUUID } from 'node:crypto';
import { getAddress, type Address, type PublicClient } from 'viem';
import { formatUnits, parseUnits } from '@omega/domain';
import { AgentWalletError, agentWalletFactoryV2For, ETH_ASSET, readAgentWallet, type AgentWalletState } from './agentWallet.ts';
import { AgentSignerError, listAgentKeys, signerEnabled } from './agentSigner.ts';
import { broadcastSigned, resolveSigned, sanitizeError, signAgentBatch, waitMined, withAgentSigningLock } from './agentSend.ts';
import { remoteChain, universalAdapterFor } from '@omega/chain';
import { assetOf, STRATEGY_TOKENS, strategyChainList, type Market, type MarketToken } from './strategyMarket.ts';
import { StrategyStore, strategyFile, type DcaParams, type LimitParams, type RebalanceParams, type RunRecord, type Strategy, type StrategyKind } from './strategyStore.ts';

type Env = Record<string, string | undefined>;

export interface StrategyEngineOptions {
  env: Env;
  market: Market;
  clientFor: (chainId: number) => PublicClient;
  factoryFor: (chainId: number) => Address | undefined;
  /** The v2 factory per chain (default: OMEGA_AGENT_WALLET_FACTORY_V2_<chainId>, else the deployments file). */
  factoryV2For?: (chainId: number) => Address | undefined;
  now?: () => number;
  random?: () => number;
  /** How long a run waits for its receipt before leaving it to the next pass (ms). */
  receiptTimeoutMs?: number;
  /** Max random delay added to each wake-up (ms). Default 15 s. */
  jitterMs?: number;
  file?: string;
}

export interface StrategyCreateInput {
  kind: StrategyKind;
  chainId?: number;
  wallet: string;
  agent?: string;
  // dca / limit
  sell?: string;
  buy?: string;
  // dca
  amountPerRun?: string;
  everyMinutes?: number;
  totalAmount?: string;
  maxRuns?: number;
  endAt?: string;
  // limit
  amount?: string;
  minPrice?: string;
  expiresAt?: string;
  checkEveryMinutes?: number;
  // rebalance
  assets?: string[];
  targetPercent?: number[];
  bandPercent?: number;
  minTrade?: string;
  slippageBps?: number;
  startAt?: string;
}

const MIN = 60_000;
const PENDING_RECHECK_MS = 15_000;
const MAX_BACKOFF_MS = 30 * MIN;
const MAX_REVERTS = 3;
const MAX_ACTIVE = 20;

const j = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));
const iso = (ms: number | undefined) => (ms ? new Date(ms).toISOString() : null);

function addr(v: string | undefined, field: string): Address {
  const t = String(v ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(t)) throw new AgentWalletError(`${field}: ${JSON.stringify(t.slice(0, 60))} is not an address.`);
  return getAddress(t.toLowerCase());
}

function amountOf(v: string | undefined, decimals: number, field: string): bigint {
  const s = String(v ?? '').trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new AgentWalletError(`${field}: "${v ?? ''}" is not an amount. Use a plain decimal like 0.01.`);
  const raw = parseUnits(s, decimals);
  if (raw <= 0n) throw new AgentWalletError(`${field} must be more than zero.`);
  return raw;
}

function timeOf(v: string | undefined, field: string): number | undefined {
  if (v === undefined || v === '') return undefined;
  const t = /^\d{9,11}$/.test(v) ? Number(v) * 1000 : Date.parse(v);
  if (!Number.isFinite(t)) throw new AgentWalletError(`${field}: "${v}" is not a time. Use unix seconds or an ISO date-time with a zone.`);
  return t;
}

function minutes(v: number | undefined, def: number, field: string): number {
  const m = v ?? def;
  if (!Number.isFinite(m) || m < 1 || m > 60 * 24 * 30) throw new AgentWalletError(`${field} must be from 1 minute to 30 days.`);
  return m;
}

function slippage(v: number | undefined): number {
  const s = v ?? 50;
  if (!Number.isInteger(s) || s < 1 || s > 500) throw new AgentWalletError('slippageBps must be a whole number from 1 to 500.');
  return s;
}

/** Smallest output for `amountIn` at `minPrice` (units of out per 1 in), rounded up. */
export function limitFloor(amountIn: bigint, minPrice: string, decIn: number, decOut: number): bigint {
  const p = parseUnits(minPrice, 18);
  const num = amountIn * p * 10n ** BigInt(decOut);
  const den = 10n ** BigInt(decIn) * 10n ** 18n;
  return (num + den - 1n) / den;
}

export interface RebalancePlan {
  trade?: { from: number; to: number; amount: bigint; value: bigint; clampedByCap: boolean };
  weightsBps: number[];
  values: bigint[];
  total: bigint;
  note: string;
}

/** The rebalance decision, pure: values in the dollar token, targets and band in bps, the sell-side cap left. */
export function planRebalance(i: { balances: bigint[]; values: bigint[]; targetBps: number[]; bandBps: number; minTrade: bigint; capLeft: (index: number) => bigint }): RebalancePlan {
  const total = i.values.reduce((a, b) => a + b, 0n);
  if (total === 0n) return { weightsBps: i.values.map(() => 0), values: i.values, total, note: 'nothing to rebalance: the wallet holds none of the assets' };
  const w = i.values.map((v) => Number((v * 10_000n) / total));
  const dev = w.map((x, k) => x - i.targetBps[k]!);
  const maxDev = Math.max(...dev.map(Math.abs));
  if (maxDev <= i.bandBps) return { weightsBps: w, values: i.values, total, note: `within the band (largest drift ${maxDev / 100}% ≤ ${i.bandBps / 100}%)` };
  const from = dev.indexOf(Math.max(...dev));
  const to = dev.indexOf(Math.min(...dev));
  const excess = (i.values[from]! * 1n) - (total * BigInt(i.targetBps[from]!)) / 10_000n;
  const deficit = (total * BigInt(i.targetBps[to]!)) / 10_000n - i.values[to]!;
  let value = excess < deficit ? excess : deficit;
  if (value <= 0n || i.values[from]! === 0n) return { weightsBps: w, values: i.values, total, note: 'nothing to sell' };
  let amount = (i.balances[from]! * value) / i.values[from]!;
  let clampedByCap = false;
  const cap = i.capLeft(from);
  if (amount > cap) {
    amount = cap;
    value = (i.values[from]! * amount) / i.balances[from]!;
    clampedByCap = true;
  }
  if (amount === 0n) return { weightsBps: w, values: i.values, total, note: 'the cap of the asset to sell is used up for now' };
  if (value < i.minTrade) return { weightsBps: w, values: i.values, total, note: `the trade (${value} base units of value) is below minTrade` };
  return { trade: { from, to, amount, value, clampedByCap }, weightsBps: w, values: i.values, total, note: clampedByCap ? 'trade reduced to what the cap allows now' : 'trade to the target weights' };
}

export function createStrategyEngine(o: StrategyEngineOptions) {
  const env = o.env;
  const now = o.now ?? Date.now;
  const rnd = o.random ?? Math.random;
  const store = new StrategyStore(o.file ?? strategyFile(env));
  const receiptTimeout = o.receiptTimeoutMs ?? 60_000;
  const jitter = o.jitterMs ?? 15_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let started = false;
  const factoryV2For = o.factoryV2For ?? ((c: number) => agentWalletFactoryV2For(c, env));
  /** Reads a wallet of either version with the factories this server is configured with. */
  const readWallet = (chainId: number, wallet: Address) => readAgentWallet(o.clientFor(chainId), chainId, wallet, o.factoryFor(chainId), { factoryV2: factoryV2For(chainId) });

  /** One signing flow at a time in this process: strategies, payments and the agent tools share the key's nonces. */
  const exclusive = withAgentSigningLock;

  function requireSigner() {
    if (!signerEnabled(env)) throw new AgentSignerError('Strategies need the agent signer. The operator enables it with OMEGA_AGENT_SIGNER=1.');
  }

  function chainOf(c: number | undefined): number {
    const x = c ?? 4663;
    if (x !== 4663 && !(remoteChain(x) && STRATEGY_TOKENS[x])) throw new AgentWalletError(`Strategies run on ${strategyChainList()}; not chain ${x}.`);
    // Arbitrum One, OP Mainnet, Ethereum: only once Omega's swap router and an agent wallet factory are deployed there.
    if (x !== 4663 && x !== 8453 && !universalAdapterFor(x)) throw new AgentWalletError(`Strategies on ${remoteChain(x)!.name} (${x}) open once Omega's swap router is deployed there; it is not deployed yet.`);
    return x;
  }

  function agentKey(a: string | undefined): Address {
    const keys = listAgentKeys(env);
    if (a) {
      const k = keys.find((x) => x.toLowerCase() === a.toLowerCase());
      if (!k) throw new AgentSignerError(`No local agent key for ${a}.`);
      return k;
    }
    if (keys.length !== 1) throw new AgentSignerError(keys.length ? `Several local agent keys (${keys.join(', ')}): say which one with agent.` : 'No local agent key yet: call omega_agent_key_create first.');
    return keys[0]!;
  }

  function capOf(s: AgentWalletState, t: MarketToken) {
    return s.caps.find((c) => c.asset.toLowerCase() === assetOf(t).toLowerCase());
  }

  const fmt = (t: MarketToken, v: bigint | string) => `${formatUnits(BigInt(v), t.decimals)} ${t.symbol}`;

  async function create(i: StrategyCreateInput) {
    requireSigner();
    const chainId = chainOf(i.chainId);
    const wallet = addr(i.wallet, 'wallet');
    const agent = agentKey(i.agent);
    const m = o.market;
    const t0 = now();
    const startAt = timeOf(i.startAt, 'startAt') ?? t0;
    const slip = slippage(i.slippageBps);
    let params: Strategy['params'];
    const needCap: MarketToken[] = [];
    let summary: string;

    if (i.kind === 'dca') {
      const sell = m.token(chainId, i.sell ?? '');
      const buy = m.token(chainId, i.buy ?? '');
      if (assetOf(sell) === assetOf(buy) || (sell.address === 'native' && buy.symbol === 'WETH') || (buy.address === 'native' && sell.symbol === 'WETH')) throw new AgentWalletError('sell and buy must be different assets.');
      const per = amountOf(i.amountPerRun, sell.decimals, 'amountPerRun');
      const total = i.totalAmount ? amountOf(i.totalAmount, sell.decimals, 'totalAmount') : undefined;
      if (total !== undefined && total < per) throw new AgentWalletError('totalAmount is less than amountPerRun.');
      const maxRuns = i.maxRuns;
      if (maxRuns !== undefined && (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > 100_000)) throw new AgentWalletError('maxRuns must be a whole number from 1 to 100000.');
      const endAt = timeOf(i.endAt, 'endAt');
      if (total === undefined && maxRuns === undefined && endAt === undefined) throw new AgentWalletError('A DCA needs an end: totalAmount, maxRuns or endAt.');
      if (endAt !== undefined && endAt <= t0) throw new AgentWalletError('endAt is in the past.');
      const every = minutes(i.everyMinutes, 60, 'everyMinutes');
      params = { sell: sell.symbol, buy: buy.symbol, amountPerRun: per.toString(), everyMinutes: every, ...(total !== undefined ? { totalAmount: total.toString() } : {}), ...(maxRuns !== undefined ? { maxRuns } : {}), ...(endAt !== undefined ? { endAt } : {}), slippageBps: slip } satisfies DcaParams;
      needCap.push(sell);
      summary = `Buy ${buy.symbol} with ${fmt(sell, per)} every ${every} min${total !== undefined ? `, ${fmt(sell, total)} in total` : ''}${maxRuns !== undefined ? `, at most ${maxRuns} runs` : ''}${endAt !== undefined ? `, until ${iso(endAt)}` : ''}`;
    } else if (i.kind === 'limit') {
      const sell = m.token(chainId, i.sell ?? '');
      const buy = m.token(chainId, i.buy ?? '');
      if (assetOf(sell) === assetOf(buy)) throw new AgentWalletError('sell and buy must be different assets.');
      const amount = amountOf(i.amount, sell.decimals, 'amount');
      const p = String(i.minPrice ?? '').trim();
      if (!/^\d+(\.\d+)?$/.test(p) || parseUnits(p, 18) === 0n) throw new AgentWalletError('minPrice: give the least units of buy per 1 sell as a decimal, e.g. "3500".');
      const expiresAt = timeOf(i.expiresAt, 'expiresAt');
      if (expiresAt === undefined) throw new AgentWalletError('A limit order needs expiresAt (at most 30 days ahead).');
      if (expiresAt <= t0 || expiresAt > t0 + 30 * 24 * 60 * MIN) throw new AgentWalletError('expiresAt must be in the future and at most 30 days ahead.');
      const every = minutes(i.checkEveryMinutes, 1, 'checkEveryMinutes');
      params = { sell: sell.symbol, buy: buy.symbol, amount: amount.toString(), minPrice: p, expiresAt, checkEveryMinutes: every, slippageBps: slip } satisfies LimitParams;
      needCap.push(sell);
      summary = `Sell ${fmt(sell, amount)} for ${buy.symbol} once the Omega router gives at least ${p} ${buy.symbol} per ${sell.symbol} (at least ${fmt(buy, limitFloor(amount, p, sell.decimals, buy.decimals))}); expires ${iso(expiresAt)}`;
    } else if (i.kind === 'rebalance') {
      const stable = m.stable(chainId);
      const assets = (i.assets?.length ? i.assets : ['ETH', stable.symbol]).map((a) => m.token(chainId, a));
      if (assets.length < 2 || assets.length > 3) throw new AgentWalletError(`Rebalance between 2 or 3 assets (ETH and ${stable.symbol}${chainId === 4663 ? ', optionally OMEGA' : ''}).`);
      if (!assets.some((a) => a.symbol === stable.symbol)) throw new AgentWalletError(`Rebalance needs ${stable.symbol} among the assets (values are measured in it).`);
      if (assets.some((a) => a.symbol === 'WETH')) throw new AgentWalletError('Use ETH, not WETH, in a rebalance.');
      if (new Set(assets.map((a) => a.symbol)).size !== assets.length) throw new AgentWalletError('An asset is listed twice.');
      const pct = i.targetPercent ?? [];
      if (pct.length !== assets.length || pct.some((x) => !Number.isFinite(x) || x < 0 || x > 100)) throw new AgentWalletError('targetPercent: one percentage per asset, each 0 to 100.');
      const targetBps = pct.map((x) => Math.round(x * 100));
      if (targetBps.reduce((a, b) => a + b, 0) !== 10_000) throw new AgentWalletError('targetPercent must add up to 100.');
      const band = i.bandPercent ?? 5;
      if (!Number.isFinite(band) || band < 0.5 || band > 50) throw new AgentWalletError('bandPercent must be from 0.5 to 50.');
      const minTrade = amountOf(i.minTrade ?? '1', stable.decimals, 'minTrade');
      const every = minutes(i.everyMinutes, 60, 'everyMinutes');
      const endAt = timeOf(i.endAt, 'endAt');
      params = { assets: assets.map((a) => a.symbol), targetBps, bandBps: Math.round(band * 100), everyMinutes: every, minTrade: minTrade.toString(), slippageBps: slip, ...(endAt !== undefined ? { endAt } : {}) } satisfies RebalanceParams;
      needCap.push(...assets);
      summary = `Keep ${assets.map((a, k) => `${a.symbol} ${pct[k]}%`).join(' / ')} within ±${band} points, checked every ${every} min`;
    } else {
      throw new AgentWalletError(`Unknown strategy kind ${String(i.kind)}: dca, limit or rebalance.`);
    }

    // The wallet must exist, come from the Omega factory, list this key, and cap what the strategy sells.
    const s = await readWallet(chainId, wallet);
    if (s.fromFactory !== true) return j({ ok: false, refused: 'not an Omega agent wallet', reason: `${wallet} was not created by the Omega agent wallet factory on chain ${chainId}.` });
    const ag = s.agents.find((a) => a.agent.toLowerCase() === agent.toLowerCase());
    if (!ag) return j({ ok: false, refused: 'not an agent', reason: `${agent} is not an agent of ${wallet}. The owner adds it with omega_agent_wallet_build (setAgent).` });
    if (!ag.active) return j({ ok: false, refused: 'agent inactive', reason: 'The wallet is paused or this agent key expired.' });
    const missing = needCap.filter((t) => !(capOf(s, t)?.perPeriod ?? 0n));
    if (missing.length) return j({ ok: false, refused: 'asset not capped', reason: `The owner has not set a cap for ${missing.map((t) => t.symbol).join(', ')}, so the agent cannot sell it. The owner can add one with omega_agent_wallet_build (setCap).` });

    const st = store.read();
    if (st.strategies.filter((x) => x.status === 'active').length >= MAX_ACTIVE) throw new AgentWalletError(`At most ${MAX_ACTIVE} active strategies.`);
    const strat: Strategy = { id: randomUUID().slice(0, 8), kind: i.kind, chainId, wallet, agent, status: 'active', createdAt: t0, params, nextRunAt: startAt, runs: 0, spent: '0', failures: 0, history: [] };
    store.update((x) => void x.strategies.push(strat));
    kick();
    return j({ ok: true, strategy: view(strat), summary, note: 'Runs while this MCP server runs (OMEGA_AGENT_SIGNER=1). Every run is checked against the wallet caps and simulated before it is signed; a run over a cap is skipped and recorded, never forced.' });
  }

  function view(s: Strategy) {
    const { pending, ...rest } = s;
    return j({
      ...rest,
      createdAt: iso(s.createdAt),
      nextRunAt: s.status === 'active' ? iso(s.nextRunAt) : null,
      endedAt: iso(s.endedAt),
      lastCheck: s.lastCheck ? { at: iso(s.lastCheck.at), note: s.lastCheck.note } : null,
      pending: pending ? { run: pending.run, hash: pending.hash, nonce: pending.nonce, signedAt: iso(pending.signedAt) } : null,
      history: s.history.slice(-10).map((h) => ({ ...h, at: iso(h.at) })),
    });
  }

  function list() {
    requireSigner();
    return j({ file: store.file, strategies: store.read().strategies.map((s) => ({ id: s.id, kind: s.kind, chainId: s.chainId, wallet: s.wallet, status: s.status, runs: s.runs, nextRunAt: s.status === 'active' ? iso(s.nextRunAt) : null, pending: !!s.pending, lastCheck: s.lastCheck?.note ?? null })), schedulerRunning: started });
  }

  function status(id: string) {
    requireSigner();
    const s = store.strategy(id);
    if (!s) throw new AgentWalletError(`No strategy ${id}.`);
    return j({ strategy: view(s), schedulerRunning: started });
  }

  function cancel(id: string) {
    requireSigner();
    const s = store.patch(id, (x) => {
      if (x.status === 'active') Object.assign(x, { status: 'cancelled', endedAt: now(), endReason: 'cancelled by the agent' });
    });
    if (!s) throw new AgentWalletError(`No strategy ${id}.`);
    return j({ ok: true, strategy: view(s), note: s.pending ? 'A transaction signed before the cancel is still being tracked; no new run will be signed.' : 'No new run will be signed.' });
  }

  // ---------------------------------------------------------------------------------------------- running
  function end(x: Strategy, status: Strategy['status'], reason: string) {
    x.status = status;
    x.endedAt = now();
    x.endReason = reason;
  }

  function nextAfter(x: Strategy, everyMin: number) {
    const n = x.nextRunAt + everyMin * MIN;
    return n > now() ? n : now() + everyMin * MIN;
  }

  function finishRun(id: string, rec: RunRecord, success: boolean, amountIn: bigint) {
    store.patch(id, (x) => {
      x.pending = undefined;
      x.history.push(rec);
      if (success) {
        x.runs += 1;
        x.spent = (BigInt(x.spent) + amountIn).toString();
        x.failures = 0;
      } else if (rec.result === 'reverted') {
        x.failures += 1;
        if (x.failures >= MAX_REVERTS) end(x, 'error', `${MAX_REVERTS} runs in a row reverted; stopped so no more gas is spent`);
      }
      if (x.status !== 'active') return;
      if (x.kind === 'dca') {
        const p = x.params as DcaParams;
        const spent = BigInt(x.spent);
        if (p.totalAmount && spent >= BigInt(p.totalAmount)) return end(x, 'done', 'total amount bought');
        if (p.maxRuns && x.runs >= p.maxRuns) return end(x, 'done', 'all runs done');
        if (success || rec.result === 'reverted') x.nextRunAt = nextAfter(x, p.everyMinutes);
        else x.nextRunAt = now(); // dropped: plan the run again right away
      } else if (x.kind === 'limit') {
        if (success) return end(x, 'done', 'filled');
        x.nextRunAt = now() + (x.params as LimitParams).checkEveryMinutes * MIN;
      } else {
        x.nextRunAt = success || rec.result === 'reverted' ? nextAfter(x, (x.params as RebalanceParams).everyMinutes) : now();
      }
    });
  }

  async function resolvePending(x: Strategy) {
    const p = x.pending!;
    if (now() < p.checkAt) return;
    const client = o.clientFor(x.chainId);
    const r = await resolveSigned(client, { hash: p.hash, agent: p.agent, nonce: p.nonce });
    const base = { run: p.run, at: now(), hash: p.hash, sell: p.sell, buy: p.buy, amountIn: p.amountIn, minOut: p.minOut };
    if (r.state === 'mined') {
      const ok = r.receipt.status === 'success';
      finishRun(x.id, { ...base, result: ok ? 'success' : 'reverted', gasUsed: r.receipt.gasUsed.toString() }, ok, BigInt(p.amountIn));
      return;
    }
    if (r.state === 'dead') {
      finishRun(x.id, { ...base, result: 'dropped', reason: 'the signed transaction was never mined (its nonce was used by another transaction); nothing moved' }, false, 0n);
      return;
    }
    if (r.state === 'unknown') {
      const b = await broadcastSigned(client, p.raw);
      if (!b.ok && b.nonceUsed) {
        finishRun(x.id, { ...base, result: 'dropped', reason: 'nonce already used; nothing moved' }, false, 0n);
        return;
      }
      if (!b.ok) throw new Error(`re-sending run ${p.run}: ${b.reason}`);
    }
    store.patch(x.id, (y) => {
      if (y.pending) y.pending.checkAt = now() + PENDING_RECHECK_MS;
    });
  }

  function check(id: string, note: string, next: number) {
    store.patch(id, (y) => {
      y.lastCheck = { at: now(), note };
      y.nextRunAt = next;
    });
  }

  async function plan(x: Strategy): Promise<{ calls: import('./agentWallet.ts').Call[]; sell: MarketToken; buy: MarketToken; amountIn: bigint; expectedOut: bigint; minOut: bigint } | { skip: string; next: number } | { end: Strategy['status']; reason: string }> {
    const m = o.market;
    const t = now();
    if (x.kind === 'dca') {
      const p = x.params as DcaParams;
      if (p.endAt && t >= p.endAt) return { end: 'done', reason: 'end time reached' };
      const sell = m.token(x.chainId, p.sell);
      const buy = m.token(x.chainId, p.buy);
      let amount = BigInt(p.amountPerRun);
      if (p.totalAmount) {
        const left = BigInt(p.totalAmount) - BigInt(x.spent);
        if (left <= 0n) return { end: 'done', reason: 'total amount bought' };
        if (left < amount) amount = left;
      }
      const b = await m.buildSwap(x.chainId, x.wallet, sell, buy, amount, p.slippageBps);
      return { calls: b.calls, sell, buy, amountIn: amount, expectedOut: b.expectedOut, minOut: b.minOut };
    }
    if (x.kind === 'limit') {
      const p = x.params as LimitParams;
      if (t >= p.expiresAt) return { end: 'expired', reason: 'expired before the price was reached' };
      const sell = m.token(x.chainId, p.sell);
      const buy = m.token(x.chainId, p.buy);
      const amount = BigInt(p.amount);
      const floor = limitFloor(amount, p.minPrice, sell.decimals, buy.decimals);
      const q = await m.quote(x.chainId, sell, buy, amount, p.slippageBps);
      if (q.expectedOut < floor) return { skip: `quote ${fmt(buy, q.expectedOut)} for ${fmt(sell, amount)}, below the limit ${fmt(buy, floor)}`, next: t + p.checkEveryMinutes * MIN };
      const b = await m.buildSwap(x.chainId, x.wallet, sell, buy, amount, p.slippageBps, floor);
      return { calls: b.calls, sell, buy, amountIn: amount, expectedOut: b.expectedOut, minOut: b.minOut };
    }
    const p = x.params as RebalanceParams;
    if (p.endAt && t >= p.endAt) return { end: 'done', reason: 'end time reached' };
    const stable = m.stable(x.chainId);
    const tokens = p.assets.map((a) => m.token(x.chainId, a));
    const balances = await Promise.all(tokens.map((tk) => m.balance(x.chainId, x.wallet, tk)));
    const values = await Promise.all(tokens.map(async (tk, k) => (tk.symbol === stable.symbol || balances[k] === 0n ? balances[k]! : (await m.quote(x.chainId, tk, stable, balances[k]!, p.slippageBps)).expectedOut)));
    const s = await readWallet(x.chainId, x.wallet);
    const pl = planRebalance({
      balances,
      values,
      targetBps: p.targetBps,
      bandBps: p.bandBps,
      minTrade: BigInt(p.minTrade),
      capLeft: (k) => {
        const c = capOf(s, tokens[k]!);
        if (!c) return 0n;
        const left = c.remainingPerTx < c.remainingInWindow ? c.remainingPerTx : c.remainingInWindow;
        return left < c.balance ? left : c.balance;
      },
    });
    const weights = tokens.map((tk, k) => `${tk.symbol} ${pl.weightsBps[k]! / 100}%`).join(' / ');
    if (!pl.trade) return { skip: `${weights}: ${pl.note}`, next: nextAfter(x, p.everyMinutes) };
    const sell = tokens[pl.trade.from]!;
    const buy = tokens[pl.trade.to]!;
    const b = await m.buildSwap(x.chainId, x.wallet, sell, buy, pl.trade.amount, p.slippageBps);
    return { calls: b.calls, sell, buy, amountIn: pl.trade.amount, expectedOut: b.expectedOut, minOut: b.minOut };
  }

  async function step(id: string) {
    const x = store.strategy(id);
    if (!x) return;
    if (x.pending) return resolvePending(x);
    if (x.status !== 'active' || now() < x.nextRunAt) return;
    const pl = await plan(x);
    if ('end' in pl) {
      store.patch(id, (y) => end(y, pl.end, pl.reason));
      return;
    }
    if ('skip' in pl) return check(id, pl.skip, pl.next);
    const client = o.clientFor(x.chainId);
    const fa = (a: string, v: bigint) => (a.toLowerCase() === assetOf(pl.sell).toLowerCase() ? fmt(pl.sell, v) : a.toLowerCase() === ETH_ASSET ? `${formatUnits(v, 18)} ETH` : `${v} (base units) of ${a}`);
    const signed = await signAgentBatch(client, { chainId: x.chainId, wallet: x.wallet, calls: pl.calls, factory: o.factoryFor(x.chainId), env, agent: x.agent }, fa);
    const run = x.runs + 1;
    if (!signed.ok) {
      store.patch(id, (y) => {
        y.history.push({ run, at: now(), result: 'refused', sell: pl.sell.symbol, buy: pl.buy.symbol, amountIn: pl.amountIn.toString(), reason: `${signed.refused}: ${signed.reason}` });
        y.lastCheck = { at: now(), note: `refused: ${signed.reason}` };
        y.nextRunAt = y.kind === 'limit' ? now() + (y.params as LimitParams).checkEveryMinutes * MIN : nextAfter(y, (y.params as DcaParams | RebalanceParams).everyMinutes);
      });
      return;
    }
    // Recorded BEFORE broadcast: a crash from here on can never lead to a second signature for this run.
    const still = store.patch(id, (y) => {
      if (y.status !== 'active' || y.pending) return;
      y.pending = { run, hash: signed.hash, raw: signed.raw, nonce: signed.nonce, agent: signed.agent, signedAt: now(), checkAt: 0, sell: pl.sell.symbol, buy: pl.buy.symbol, amountIn: pl.amountIn.toString(), expectedOut: pl.expectedOut.toString(), minOut: pl.minOut.toString() };
      y.lastCheck = { at: now(), note: `run ${run} signed: ${signed.hash}` };
    });
    if (!still?.pending || still.pending.hash !== signed.hash) return; // cancelled meanwhile: the bytes are dropped unsent
    const b = await broadcastSigned(client, signed.raw);
    if (!b.ok) {
      if (b.nonceUsed) return finishRun(id, { run, at: now(), result: 'dropped', hash: signed.hash, reason: 'nonce already used; nothing moved' }, false, 0n);
      throw new Error(`broadcast: ${b.reason}`);
    }
    const r = await waitMined(client, signed.hash, receiptTimeout);
    if (!r) return; // the next pass resolves it
    const ok = r.status === 'success';
    finishRun(id, { run, at: now(), result: ok ? 'success' : 'reverted', hash: signed.hash, sell: pl.sell.symbol, buy: pl.buy.symbol, amountIn: pl.amountIn.toString(), minOut: pl.minOut.toString(), gasUsed: r.gasUsed.toString() }, ok, pl.amountIn);
  }

  /** One pass over every strategy that is due or has a transaction to resolve. */
  async function runOnce(): Promise<void> {
    if (running) return;
    running = true;
    try {
      for (const x of store.read().strategies) {
        if (!x.pending && (x.status !== 'active' || now() < x.nextRunAt)) continue;
        try {
          await exclusive(() => step(x.id));
        } catch (e) {
          const msg = sanitizeError(e);
          store.patch(x.id, (y) => {
            y.failures += 1;
            y.lastError = msg;
            const back = Math.min(MAX_BACKOFF_MS, 5_000 * 2 ** Math.min(y.failures, 12));
            const at = now() + back + Math.floor(rnd() * Math.min(back, jitter));
            if (y.pending) y.pending.checkAt = at;
            else y.nextRunAt = at;
            y.lastCheck = { at: now(), note: `error, retrying at ${iso(at)}: ${msg}` };
          });
        }
      }
    } finally {
      running = false;
    }
  }

  function delay(): number {
    const st = store.read().strategies;
    const times = st.flatMap((x) => (x.pending ? [x.pending.checkAt] : x.status === 'active' ? [x.nextRunAt] : []));
    if (!times.length) return MIN;
    const d = Math.min(...times) - now();
    return Math.max(1_000, Math.min(MIN, d)) + Math.floor(rnd() * jitter);
  }

  function schedule(ms: number) {
    if (!started) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      timer = undefined;
      try {
        await runOnce();
      } catch {
        /* recorded per strategy */
      }
      schedule(delay());
    }, ms);
    timer.unref?.();
  }

  function kick() {
    if (started) schedule(1_000 + Math.floor(rnd() * 1_000));
  }

  /** Starts the scheduler (signer on, and this process holds the file lock). */
  function start(): { started: boolean; reason?: string } {
    if (started) return { started: true };
    if (!signerEnabled(env)) return { started: false, reason: 'signer off' };
    if (!store.tryLock()) return { started: false, reason: `another process runs the strategies in ${store.file}` };
    started = true;
    const release = () => store.unlock();
    process.once('exit', release);
    schedule(2_000 + Math.floor(rnd() * jitter));
    return { started: true };
  }

  function stop() {
    started = false;
    if (timer) clearTimeout(timer);
    timer = undefined;
    store.unlock();
  }

  return { create, list, status, cancel, runOnce, start, stop, exclusive, store };
}

export type StrategyEngine = ReturnType<typeof createStrategyEngine>;
