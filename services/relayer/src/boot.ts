/**
 * Configuration + wiring for `node src/main.ts` (and tests). Reads env, refuses to start on any unsafe setting,
 * returns the HTTP server and background workers. Exact variable names: services/relayer/README.md and
 * infra/railway/env/relayer.env.example.
 */
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { getAddress, isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';
import { anvilChain, liveChain, liveClient, type RelayerChain } from './chain.ts';
import { createRelayer, RelayError, LOCAL_CHAIN_ID, type GasFeeConfig, type PoolAsset, type Relayer, type TokenScope } from './relayer.ts';
import { createServer, DEFAULT_LIVE_CORS_ORIGINS, parseCorsOrigins } from './server.ts';
import { createLogger, registerSecret, type Logger } from './log.ts';
import { memoryStore, sqliteStore } from './store.ts';
import { resolveAllowlists, parseAddressList } from './deployments.ts';
import { createWallet, isWellKnownDevAddress, loadSignerKey, type Wallet, type WalletRpc } from './wallet.ts';
import { createBalanceMonitor, webhookSender, type BalanceMonitor, type BalanceTarget } from './balance.ts';
import { createAsp, viemAspChain, type Asp } from './asp.ts';
import { memoryAspStore, sqliteAspStore } from './aspstore.ts';

export class StartRefused extends Error {
  readonly reason: string;
  /** Public values (addresses, chain ids) safe to print unmasked. */
  readonly details: Record<string, string>;
  constructor(reason: string, message: string, details: Record<string, string> = {}) {
    super(message);
    this.name = 'StartRefused';
    this.reason = reason;
    this.details = details;
  }
}

const Tokens = z.array(
  z.object({ hash: z.string().regex(/^[0-9a-fA-F]{64}$/), pools: z.array(z.string()), action: z.literal('withdraw'), actions: z.boolean().optional(), expiresAt: z.number().int() }),
);

type Env = Record<string, string | undefined>;
const flag = (v: string | undefined) => v === 'true' || v === '1';
function int(env: Env, k: string, d: number, min = 0): number {
  const v = env[k];
  if (v === undefined || v === '') return d;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min) throw new StartRefused('bad_env', `${k} must be an integer >= ${min}`);
  return n;
}
function wei(env: Env, k: string, d: bigint): bigint {
  const v = env[k];
  if (v === undefined || v === '') return d;
  if (!/^\d{1,40}$/.test(v)) throw new StartRefused('bad_env', `${k} must be a decimal wei amount`);
  return BigInt(v);
}
function addrEnv(env: Env, k: string): `0x${string}` {
  const v = env[k];
  if (!v || !isAddress(v, { strict: false })) throw new StartRefused('bad_env', `${k} must be an address`);
  return getAddress(v);
}

/**
 * RELAYER_MIN_FEES: JSON object { "<relayed pool address>" | "<deployment key>": "<min fee, pool asset base units>" }.
 * Every key must be a relayed pool, named by address or by its deployments-file key (e.g. `privacyPoolEth`, so the
 * value can be set before the add-on is deployed), and every value a whole number > 0.
 */
export function parseMinFees(raw: string | undefined, relayPools: readonly string[], byKey: Readonly<Record<string, string>> = {}): Record<string, bigint> {
  if (raw === undefined || raw.trim() === '') return {};
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    throw new StartRefused('bad_env', 'RELAYER_MIN_FEES must be a JSON object {"<pool>":"<fee>"}');
  }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new StartRefused('bad_env', 'RELAYER_MIN_FEES must be a JSON object {"<pool>":"<fee>"}');
  const pools = new Set(relayPools.map((p) => p.toLowerCase()));
  const out: Record<string, bigint> = {};
  for (const [key, v] of Object.entries(o)) {
    const k = Object.hasOwn(byKey, key) ? byKey[key]! : key;
    if (!isAddress(k, { strict: false }) || !pools.has(k.toLowerCase())) throw new StartRefused('bad_env', `RELAYER_MIN_FEES: ${key.slice(0, 42)} is not a relayed pool`);
    if (typeof v !== 'string' || !/^\d{1,40}$/.test(v) || BigInt(v) === 0n) throw new StartRefused('bad_env', `RELAYER_MIN_FEES: the fee for ${getAddress(k)} must be a decimal string > 0`);
    if (Object.hasOwn(out, k.toLowerCase())) throw new StartRefused('bad_env', `RELAYER_MIN_FEES: ${getAddress(k)} is given twice`);
    out[k.toLowerCase()] = BigInt(v);
  }
  return out;
}

/**
 * RELAYER_POOL_ASSETS: JSON { "<relayed pool>": "eth" | "usd:<decimals>" } — the asset each pool's relay fee is paid in,
 * for the gas-indexed minimum fee. Deployment keys `privacyPoolEth` (eth), `privacyPoolUsdg` (usd:6, Robinhood Chain) and
 * `privacyPoolUsdc` (usd:6, Base) are known.
 */
export function parsePoolAssets(raw: string | undefined, relayPools: readonly string[]): Record<string, PoolAsset> {
  if (raw === undefined || raw.trim() === '') return {};
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    throw new StartRefused('bad_env', 'RELAYER_POOL_ASSETS must be a JSON object {"<pool>":"eth"|"usd:<decimals>"}');
  }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new StartRefused('bad_env', 'RELAYER_POOL_ASSETS must be a JSON object {"<pool>":"eth"|"usd:<decimals>"}');
  const pools = new Set(relayPools.map((p) => p.toLowerCase()));
  const out: Record<string, PoolAsset> = {};
  for (const [k, v] of Object.entries(o)) {
    if (!isAddress(k, { strict: false }) || !pools.has(k.toLowerCase())) throw new StartRefused('bad_env', `RELAYER_POOL_ASSETS: ${k.slice(0, 42)} is not a relayed pool`);
    const m = typeof v === 'string' ? /^(eth|usd:(\d{1,2}))$/.exec(v) : null;
    if (!m || (m[2] !== undefined && Number(m[2]) > 36)) throw new StartRefused('bad_env', `RELAYER_POOL_ASSETS: the asset of ${getAddress(k)} must be "eth" or "usd:<decimals>"`);
    out[k.toLowerCase()] = m[2] === undefined ? { kind: 'eth' } : { kind: 'usd', decimals: Number(m[2]) };
  }
  return out;
}

/** RELAYER_ETH_USD_PRICE: USD per ETH, decimal (up to 6 places) → micro-USD. */
export function parseUsdPrice(raw: string | undefined): bigint | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const m = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(raw.trim());
  if (!m) throw new StartRefused('bad_env', 'RELAYER_ETH_USD_PRICE must be a decimal USD price, e.g. 4500');
  const v = BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
  if (v === 0n) throw new StartRefused('bad_env', 'RELAYER_ETH_USD_PRICE must be > 0');
  return v;
}

const KNOWN_POOL_ASSETS: Record<string, PoolAsset> = { privacyPoolEth: { kind: 'eth' }, privacyPoolUsdg: { kind: 'usd', decimals: 6 }, privacyPoolUsdc: { kind: 'usd', decimals: 6 } };

/**
 * Per-transaction gas limits of live chains. Base refuses any transaction above 2^24 gas (EIP-7825, checked with
 * eth_estimateGas on 2026-12-21); a relayer cap above it would let a job be signed that the chain cannot include.
 */
export const CHAIN_TX_GAS_CAP: Readonly<Record<number, number>> = { 8453: 16_777_216 };
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Defaults (documented in README / env example). */
export const DEFAULTS = {
  maxGasPriceWei: 1_000_000_000n, // 1 gwei: ~50x the usual ~0.02 gwei on Robinhood Chain
  maxSpendPerHourWei: 5_000_000_000_000_000n, // 0.005 ETH per hour
  maxGasPerTx: 5_000_000,
  balanceWarnWei: 5_000_000_000_000_000n, // 0.005 ETH
  balanceMinWei: 500_000_000_000_000n, // 0.0005 ETH
  aspDelayS: 300,
  aspPublishIntervalS: 60,
  aspPollS: 15,
  aspConfirmations: 2,
  aspLogRange: 50_000,
  feeMarginPct: 120,
  actionFeePct: 300,
  quoteGasWithdraw: 600_000,
  quoteGasAction: 1_500_000,
  minActionDeadlineS: 120,
  maxRevertsPerHour: 2,
  reconcileS: 30,
} as const;

/**
 * Live mode refuses the published anvil / hardhat dev keys (red team L4). Only a local test chain may use them, and
 * only with RELAYER_ALLOW_DEV_KEYS=true and a loopback RELAYER_RPC_URL.
 */
function refuseDevKey(env: Env, rpcUrl: string, address: `0x${string}`, name: string) {
  if (!isWellKnownDevAddress(address)) return;
  if (flag(env.RELAYER_ALLOW_DEV_KEYS) && LOOPBACK.has(new URL(rpcUrl).hostname)) return;
  throw new StartRefused('dev_key', `${name} is a public anvil/hardhat dev key; live mode needs a private key`, { address });
}

export interface Booted {
  server: Server;
  relayer: Relayer;
  asp: Asp | null;
  balance: BalanceMonitor | null;
  signer: `0x${string}` | null;
  postman: `0x${string}` | null;
  stop(): void;
}

export interface BootDeps {
  log?: Logger;
  /** Override the RPC client (tests). */
  walletRpc?: WalletRpc;
  fetchImpl?: typeof fetch;
}

export async function boot(env: Env, deps: BootDeps = {}): Promise<Booted> {
  const mode = env.RELAYER_MODE ?? 'anvil';
  if (mode !== 'anvil' && mode !== 'live') throw new StartRefused('bad_env', 'RELAYER_MODE must be anvil or live');
  const log = deps.log ?? createLogger(undefined, mode === 'live' ? 'live' : 'local-prototype');
  registerSecret(env.RELAYER_ALERT_WEBHOOK_URL);
  const rpcUrl = env.RELAYER_RPC_URL ?? 'http://127.0.0.1:8545';
  registerSecret(rpcUrl.includes('?') || /\/[A-Za-z0-9_-]{20,}/.test(new URL(rpcUrl).pathname) ? rpcUrl : undefined); // keyed RPC URLs

  const deployment = env.RELAYER_DEPLOYMENT_FILE ? (JSON.parse(readFileSync(env.RELAYER_DEPLOYMENT_FILE, 'utf8')) as unknown) : undefined;
  const lists = resolveAllowlists(env, deployment);
  if (lists.relayPools.length === 0) throw new StartRefused('no_pools', 'no classical pool: set RELAYER_POOL_ALLOWLIST or RELAYER_DEPLOYMENT_FILE');
  log('allowlists', { pools: lists.relayPools.length, officialPools: lists.officialPools.length, adapters: lists.adapters.length });

  const publicJobs = flag(env.RELAYER_PUBLIC_JOBS);
  const tokens: TokenScope[] = env.RELAYER_AUTH_TOKEN_HASHES ? Tokens.parse(JSON.parse(env.RELAYER_AUTH_TOKEN_HASHES)) : [];
  if (!publicJobs && tokens.length === 0) throw new StartRefused('bad_env', 'set RELAYER_AUTH_TOKEN_HASHES or RELAYER_PUBLIC_JOBS=true');
  const processor = addrEnv(env, 'RELAYER_PROCESSOR');
  const minFee = wei(env, 'RELAYER_MIN_FEE', 0n);
  const minFees = parseMinFees(env.RELAYER_MIN_FEES, lists.relayPools, Object.fromEntries(lists.officialPools.filter((p) => p.source !== 'env').map((p) => [p.source, p.address])));
  const feeRecipient = addrEnv(env, 'RELAYER_FEE_RECIPIENT');

  // Red team M3: behind the Railway edge every client shares the edge's socket address, so without the header the edge
  // overwrites, the per-IP job limits and revert budgets of a public live relay are one global bucket.
  const ipHeader = env.RELAYER_CLIENT_IP_HEADER;
  if (ipHeader !== undefined && ipHeader !== '' && !/^[a-z0-9-]{1,64}$/i.test(ipHeader)) throw new StartRefused('bad_env', 'RELAYER_CLIENT_IP_HEADER must be a header name');
  if (mode === 'live' && publicJobs && !ipHeader) {
    throw new StartRefused('client_ip_header_required', 'public live mode needs RELAYER_CLIENT_IP_HEADER (a header the edge overwrites, e.g. x-real-ip; see infra/railway/README.md)');
  }

  // Red team M2: gas-indexed minimum fee. Every relayed pool needs a fee asset, USD pools an ETH/USD price.
  const poolAssets: Record<string, PoolAsset> = {};
  for (const p of lists.officialPools) {
    const known = KNOWN_POOL_ASSETS[p.source];
    if (known) poolAssets[p.address.toLowerCase()] = known;
  }
  Object.assign(poolAssets, parsePoolAssets(env.RELAYER_POOL_ASSETS, lists.relayPools));
  const ethUsdMicro = parseUsdPrice(env.RELAYER_ETH_USD_PRICE);
  if (mode === 'live') {
    const unknown = lists.relayPools.filter((p) => !poolAssets[p.toLowerCase()]).map((p) => getAddress(p));
    if (unknown.length) throw new StartRefused('pool_asset_unknown', 'live mode needs the fee asset of every relayed pool: set RELAYER_POOL_ASSETS', { pools: unknown.join(',') });
    if (!ethUsdMicro && lists.relayPools.some((p) => poolAssets[p.toLowerCase()]!.kind === 'usd')) {
      throw new StartRefused('eth_usd_price_required', 'live mode with a USD pool needs RELAYER_ETH_USD_PRICE (set it at or above the market price)');
    }
  }

  // Red team RT3-REL-01: a public live relay pays gas for anyone. With no fee (the shipped RELAYER_MIN_FEE=0) a caller
  // can split one deposit into many tiny withdrawals and drain the signer (and with it the shared ASP postman). One
  // global number is wrong too: the pools hold different assets (wei vs USDG units). Every relayed pool needs its own
  // fee > 0 in RELAYER_MIN_FEES.
  if (mode === 'live' && publicJobs) {
    const missing = lists.relayPools.filter((p) => !((minFees[p.toLowerCase()] ?? 0n) > 0n)).map((p) => getAddress(p));
    if (missing.length) throw new StartRefused('fee_required', 'public live mode needs RELAYER_MIN_FEES with a fee > 0 for every relayed pool, in that pool asset\'s base units', { pools: missing.join(',') });
  }

  // ---------------------------------------------------------------- chain + signer
  let chain: RelayerChain;
  let signer: Wallet | null = null;
  let postmanWallet: Wallet | null = null;
  let chainId = LOCAL_CHAIN_ID;
  const live = mode === 'live';
  const client = live || flag(env.RELAYER_ASP) ? liveClient(rpcUrl) : null;
  const rpc = (deps.walletRpc ?? client) as WalletRpc;
  const walletOpts = () => ({
    chainId,
    maxGasPriceWei: wei(env, 'RELAYER_MAX_GAS_PRICE_WEI', DEFAULTS.maxGasPriceWei),
    maxSpendPerHourWei: wei(env, 'RELAYER_MAX_SPEND_PER_HOUR_WEI', DEFAULTS.maxSpendPerHourWei),
    maxGasPerTx: BigInt(int(env, 'RELAYER_MAX_GAS_PER_TX', DEFAULTS.maxGasPerTx, 21_000)),
    receiptTimeoutMs: int(env, 'RELAYER_RECEIPT_TIMEOUT_MS', 60_000, 1_000),
  });

  if (live) {
    chainId = int(env, 'RELAYER_CHAIN_ID', 0, 1);
    if (chainId === 0) throw new StartRefused('bad_env', 'RELAYER_CHAIN_ID is required in live mode');
    if (chainId === LOCAL_CHAIN_ID) throw new StartRefused('bad_env', 'live mode refuses 31337; use RELAYER_MODE=anvil');
    const cap = CHAIN_TX_GAS_CAP[chainId];
    if (cap !== undefined && walletOpts().maxGasPerTx > BigInt(cap)) {
      throw new StartRefused('gas_cap_above_chain_limit', `RELAYER_MAX_GAS_PER_TX is above chain ${chainId}'s per-transaction limit of ${cap} gas`, { chainId: String(chainId), limit: String(cap) });
    }
    const key = loadSignerKey(env, 'RELAYER_SIGNER_KEY');
    const account = privateKeyToAccount(key);
    refuseDevKey(env, rpcUrl, account.address, 'RELAYER_SIGNER_KEY');
    if (account.address !== processor) {
      throw new StartRefused('signer_mismatch', 'the address of RELAYER_SIGNER_KEY is not RELAYER_PROCESSOR', { signerAddress: account.address, processor });
    }
    const rpcChain = await rpc.getChainId();
    if (rpcChain !== chainId) throw new StartRefused('rpc_chain_mismatch', 'RPC eth_chainId is not RELAYER_CHAIN_ID', { rpcChainId: String(rpcChain), chainId: String(chainId) });
    signer = createWallet(rpc, account, walletOpts());
    chain = liveChain(client!, signer);
  } else {
    if (env.RELAYER_SIGNER_KEY) {
      delete env.RELAYER_SIGNER_KEY;
      throw new StartRefused('bad_env', 'RELAYER_SIGNER_KEY is only used in RELAYER_MODE=live');
    }
    chain = anvilChain(rpcUrl);
    if ((await chain.chainId()) !== LOCAL_CHAIN_ID || !(await chain.isAnvil())) throw new StartRefused('rpc_refused', 'RPC is not local anvil 31337');
  }

  // ---------------------------------------------------------------- ASP postman wallet
  const aspOn = flag(env.RELAYER_ASP);
  if (aspOn) {
    // Red team M1: by default the postman has its own key and balance, so job traffic (or a revert-griefing attacker)
    // can never drain what root publication needs. Sharing the signer is an explicit opt-in.
    const share = flag(env.RELAYER_ASP_SHARE_SIGNER);
    if (env.RELAYER_ASP_KEY) {
      const k = loadSignerKey(env, 'RELAYER_ASP_KEY');
      const acct = privateKeyToAccount(k);
      if (live) refuseDevKey(env, rpcUrl, acct.address, 'RELAYER_ASP_KEY');
      if (signer && acct.address === signer.address && !share) {
        throw new StartRefused('asp_key_shared', 'RELAYER_ASP_KEY is the relay signer key: use a separate postman key, or set RELAYER_ASP_SHARE_SIGNER=true', { address: acct.address });
      }
      // Same key as the signer (opt-in): share ONE wallet (one nonce counter, separate spend budgets).
      postmanWallet = signer && acct.address === signer.address ? signer : createWallet(rpc, acct, walletOpts());
    } else if (signer) {
      if (!share) throw new StartRefused('asp_key_required', 'RELAYER_ASP=true in live mode needs RELAYER_ASP_KEY (a separate postman key), or RELAYER_ASP_SHARE_SIGNER=true');
      postmanWallet = signer;
    } else {
      throw new StartRefused('bad_env', 'RELAYER_ASP=true in anvil mode needs RELAYER_ASP_KEY (an anvil dev key)');
    }
  } else if (env.RELAYER_ASP_KEY) {
    delete env.RELAYER_ASP_KEY;
  }

  // ---------------------------------------------------------------- balances
  const targets: BalanceTarget[] = [];
  if (signer) targets.push({ role: 'signer', address: signer.address, read: () => signer!.balance() });
  if (postmanWallet) targets.push({ role: 'postman', address: postmanWallet.address, read: () => postmanWallet!.balance() });
  const balance = targets.length
    ? createBalanceMonitor(
        targets,
        { warnWei: wei(env, 'RELAYER_BALANCE_WARN_WEI', DEFAULTS.balanceWarnWei), minWei: wei(env, 'RELAYER_BALANCE_MIN_WEI', DEFAULTS.balanceMinWei) },
        log,
        env.RELAYER_ALERT_WEBHOOK_URL ? { alert: webhookSender(env.RELAYER_ALERT_WEBHOOK_URL, deps.fetchImpl) } : {},
      )
    : null;
  if (balance) await balance.check();

  // ---------------------------------------------------------------- relayer
  function gasFee(): GasFeeConfig {
    return {
      maxGasPriceWei: walletOpts().maxGasPriceWei,
      marginPct: int(env, 'RELAYER_FEE_MARGIN_PCT', DEFAULTS.feeMarginPct, 100),
      poolAssets,
      ...(ethUsdMicro ? { ethUsdMicro } : {}),
      quoteGas: { withdraw: BigInt(int(env, 'RELAYER_QUOTE_GAS_WITHDRAW', DEFAULTS.quoteGasWithdraw, 21_000)), action: BigInt(int(env, 'RELAYER_QUOTE_GAS_ACTION', DEFAULTS.quoteGasAction, 21_000)) },
    };
  }
  const relayer = createRelayer(
    {
      poolAllowlist: lists.relayPools,
      processor,
      feeRecipient,
      minFee,
      minFees,
      tokens,
      actionAdapters: lists.adapters,
      mode,
      chainId,
      publicJobs,
      swapAdapters: lists.swapAdapters,
      minActionDeadlineS: int(env, 'RELAYER_MIN_ACTION_DEADLINE_S', DEFAULTS.minActionDeadlineS),
      actionFeePct: int(env, 'RELAYER_ACTION_FEE_PCT', DEFAULTS.actionFeePct, 100),
      maxRevertsPerHour: int(env, 'RELAYER_MAX_REVERTS_PER_HOUR', DEFAULTS.maxRevertsPerHour, 1),
      ...(live ? { gasFee: gasFee() } : {}),
      ...(env.RELAYER_FEE_CONFIG ? { feeConfig: env.RELAYER_FEE_CONFIG } : {}),
      ...(balance && signer
        ? { jobGate: () => (balance.status('signer') === 'empty' ? new RelayError(503, 'relay_balance_low', 'the relay is out of gas money and accepts no new jobs until it is topped up; you can submit the proof yourself', 300) : null) }
        : {}),
    },
    chain,
    env.RELAYER_DB_PATH ? sqliteStore(env.RELAYER_DB_PATH) : memoryStore(),
    log,
  );

  // ---------------------------------------------------------------- ASP
  let asp: Asp | null = null;
  if (aspOn) {
    const start = env.RELAYER_ASP_START_BLOCK ? BigInt(int(env, 'RELAYER_ASP_START_BLOCK', 0)) : lists.deploymentStartBlock;
    if (start === null) throw new StartRefused('bad_env', 'RELAYER_ASP_START_BLOCK is required (or a deployment file with transactions[].block)');
    asp = createAsp(
      {
        pools: lists.officialPools.map((p) => p.address),
        adapters: lists.adapters.filter((a) => a.toLowerCase() !== lists.batchSwap?.toLowerCase()),
        batchSwap: lists.batchSwap,
        denylist: parseAddressList(env.RELAYER_ASP_DENYLIST, 'RELAYER_ASP_DENYLIST'),
        delayS: int(env, 'RELAYER_ASP_DELAY_S', DEFAULTS.aspDelayS),
        startBlock: start,
        confirmations: int(env, 'RELAYER_ASP_CONFIRMATIONS', DEFAULTS.aspConfirmations),
        logRange: int(env, 'RELAYER_ASP_LOG_RANGE', DEFAULTS.aspLogRange, 1),
        publishIntervalS: int(env, 'RELAYER_ASP_PUBLISH_INTERVAL_S', DEFAULTS.aspPublishIntervalS),
        postmanAddress: postmanWallet!.address,
        ...(balance ? { canPublish: () => balance.status('postman') !== 'empty' } : {}),
      },
      viemAspChain(client!, postmanWallet),
      env.RELAYER_DB_PATH ? sqliteAspStore(env.RELAYER_DB_PATH) : memoryAspStore(),
      log,
    );
  }

  // ---------------------------------------------------------------- HTTP
  const perMin = int(env, 'RELAYER_RATE_LIMIT_PER_MIN', 30, 1);
  const corsRaw = env.RELAYER_CORS_ORIGINS ?? (live ? DEFAULT_LIVE_CORS_ORIGINS.join(',') : undefined);
  const server = createServer(relayer, log, {
    tokenRateLimitPerMin: perMin,
    ipRateLimitPerMin: perMin * 2,
    actionRateLimitPerMin: int(env, 'RELAYER_ACTION_RATE_LIMIT_PER_MIN', 10, 1),
    publicJobRateLimitPerMin: int(env, 'RELAYER_PUBLIC_JOB_RATE_LIMIT_PER_MIN', 6, 1),
    corsOrigins: parseCorsOrigins(corsRaw, live),
    ...(ipHeader ? { clientIpHeader: ipHeader } : {}),
    health: () => {
      const balances = balance?.reports() ?? [];
      const a = asp?.health() ?? null;
      return {
        degraded: balances.some((b) => b.status === 'empty' || b.status === 'low') || (a !== null && a.lastError !== null),
        // Public: role, address and ok / low / empty only. Exact wei and the hourly spend stay in the logs
        // (operators read them there); they told an attacker how much gas griefing was left (pentest 2026-12-18, LOW-1).
        balances: balances.map((b) => ({ role: b.role, address: b.address, status: b.status })),
        asp: a,
      };
    },
    ...(asp ? { asp } : {}),
  });

  // ---------------------------------------------------------------- workers
  const timers: ReturnType<typeof setInterval>[] = [];
  if (balance) {
    const t = setInterval(() => void balance.check(), int(env, 'RELAYER_BALANCE_POLL_S', 60, 1) * 1000);
    t.unref?.();
    timers.push(t);
  }
  if (asp) asp.start(int(env, 'RELAYER_ASP_POLL_S', DEFAULTS.aspPollS, 1) * 1000);
  if (live) {
    // Jobs whose receipt timed out: settle them to confirmed / reverted (M1).
    const t = setInterval(() => void relayer.reconcilePending().catch(() => undefined), int(env, 'RELAYER_RECONCILE_S', DEFAULTS.reconcileS, 1) * 1000);
    t.unref?.();
    timers.push(t);
  }

  log('configured', { mode, chainId, publicJobs, asp: aspOn, signer: signer !== null, postmanSharesSigner: postmanWallet !== null && postmanWallet === signer });
  return {
    server,
    relayer,
    asp,
    balance,
    signer: signer?.address ?? null,
    postman: postmanWallet?.address ?? null,
    stop() {
      for (const t of timers) clearInterval(t);
      asp?.stop();
      server.close();
    },
  };
}
