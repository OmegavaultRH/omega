/**
 * Where shielded actions can run.
 *  - Robinhood Chain (and any chain with a generated deployments file): the privacy ADD-ON's addresses come from
 *    @omega/chain omegaDeployment (keys privacyPoolRegistry, privacyPoolEth/Usdg, quantumPoolEth/Usdg, shielded*).
 *    Pool asset, kind, minimum and the current deposit fee are read on chain. Private actions are on only when the
 *    registry and at least one pool exist AND the proving keys are published (keys.ts). Proofs
 *    are made in this browser. Relayer and ASP: VITE_PRIVACY_RELAYER_URL (default https://relay.omegavault.tech;
 *    "off" = none) and VITE_PRIVACY_ASP_URL (default: the relayer). Without a reachable relayer, the user can send a
 *    withdrawal from their own wallet (self-relay, with a warning).
 *  - Local devnet: addresses come from /devnet.json (apps/web/e2e/devnet.mjs), with a local prover, an ASP stand-in that
 *    approves every deposit, and the local relayer (services/relayer).
 */
import { z } from 'zod';
import { getAddress, parseAbi, type Address } from 'viem';
import { canonicalBridgeDeployment, confirmPeriodSeconds, omegaDeployment, OMEGA_DEPLOYMENTS, stealthDeployment, UNISWAP_V3_DEPLOYMENTS, type ReadClient } from '@omega/chain';
import type { PrivacyKnownAddresses } from '@omega/security';
import { loadProvingKeys, IS_PRODUCTION_BUILD, KeysError, type ProvingKeys } from './keys.ts';

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const dec = z.string().regex(/^\d{1,78}$/);
const localUrl = z.string().regex(/^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/, 'local devnet services only');

export const DevnetPrivacySchema = z
  .object({
    registry: addr,
    fromBlock: dec,
    pools: z.array(z.object({ address: addr, asset: addr, symbol: z.string().max(12), decimals: z.number().int().min(0).max(36), minDeposit: dec, vettingFeeBps: z.number().int().min(0).max(10_000), label: z.string().max(60) }).strict()).min(1).max(16),
    adapters: z
      .object({
        send: addr.nullable(),
        swap: z.object({ address: addr, dexBacked: z.boolean(), note: z.string().max(300) }).strict().nullable(),
        bridge: addr.nullable(),
        batch: addr.nullable(),
      })
      .strict(),
    relayer: z.object({ url: localUrl, token: z.string().regex(/^[A-Za-z0-9._~+/=-]{16,512}$/) }).strict(),
    prover: z.object({ url: localUrl }).strict(),
    asp: z.object({ url: localUrl, policy: z.string().max(200) }).strict(),
  })
  .strict();
export type DevnetPrivacy = z.infer<typeof DevnetPrivacySchema>;

export interface PoolInfo {
  address: Address;
  asset: Address;
  symbol: string;
  decimals: number;
  minDeposit: bigint;
  /** Deposit fee in bps (devnet: the pool's fixed fee; live: the governed POOL_DEPOSIT rate read from the pool). */
  vettingFeeBps: number;
  label: string;
  /** classical = OmegaPrivacyPool; quantum = QuantumAuthPrivacyPool (one-time ML-DSA key per note). Default classical. */
  kind?: 'classical' | 'quantum';
}

export interface ShieldedNetwork {
  chainId: number;
  /** OMEGA pools + adapters exist on this chain (only the local devnet today). */
  deployed: boolean;
  notDeployedReason: string;
  pools: PoolInfo[];
  /** PrivacyPoolRegistry, when deployed. */
  registry?: Address | null;
  adapters: { send: Address | null; swap: { address: Address; dexBacked: boolean; note: string } | null; bridge: Address | null; batch: Address | null };
  /** token: devnet bearer token; null = public relayer (no token). */
  relayer: { url: string; token: string | null } | null;
  /** Devnet only: the local prover process. Live networks prove in this browser with `keys`. */
  prover: { url: string } | null;
  /** Pinned proving keys for in-browser proving (live networks). */
  keys: ProvingKeys | null;
  /** A live network (not the local devnet): real value, network gas, the user's wallet may self-relay. */
  live: boolean;
  asp: { url: string; policy: string } | null;
  fromBlock: bigint;
  /** SwapRouter02 for shielded swaps (OmegaSwapFeeAdapter allowlist) when Uniswap v3 is verified on this chain. */
  router: Address | null;
  /** Canonical-bridge timing for bridge-out (seconds), when the bridge is verified for this chain. */
  bridgeConfirmSeconds: number | null;
  /** Where ERC-5564 announcements are read: the singleton, or on the devnet the send adapter (no announcer there). */
  announcer: Address | null;
  stealthRegistry: Address | null;
}

export const NOT_DEPLOYED_REASON =
  'OMEGA privacy pools are coming soon to Robinhood Chain: they open after deployment. You can look at everything here, but nothing is proved or sent.';

export const NATIVE: Address = '0x0000000000000000000000000000000000000000';

export function shieldedNetwork(chainId: number, devnet?: DevnetPrivacy | null, live?: LivePrivacy | null): ShieldedNetwork {
  const bridge = canonicalBridgeDeployment(chainId);
  const stealth = stealthDeployment(chainId);
  const base: ShieldedNetwork = {
    chainId,
    deployed: false,
    notDeployedReason: NOT_DEPLOYED_REASON,
    pools: [],
    adapters: { send: null, swap: null, bridge: null, batch: null },
    relayer: null,
    prover: null,
    keys: null,
    live: chainId !== 31337,
    asp: null,
    fromBlock: 0n,
    router: UNISWAP_V3_DEPLOYMENTS[chainId] ? getAddress(UNISWAP_V3_DEPLOYMENTS[chainId]!.swapRouter02) : null,
    bridgeConfirmSeconds: bridge ? confirmPeriodSeconds(bridge) : null,
    announcer: stealth ? getAddress(stealth.announcer) : null,
    stealthRegistry: stealth ? getAddress(stealth.registry) : null,
  };
  if (chainId !== 31337) return live ? liveNetwork(base, live) : base;
  if (!devnet) return { ...base, notDeployedReason: 'The test network has no privacy pools set up yet (/devnet.json has no privacy section). Developers: run node apps/web/e2e/devnet.mjs.' };
  const a = devnet.adapters;
  return {
    ...base,
    deployed: true,
    notDeployedReason: '',
    registry: getAddress(devnet.registry),
    pools: devnet.pools.map((p) => ({ address: getAddress(p.address), asset: getAddress(p.asset), symbol: p.symbol, decimals: p.decimals, minDeposit: BigInt(p.minDeposit), vettingFeeBps: p.vettingFeeBps, label: p.label, kind: 'classical' as const })),
    adapters: { send: a.send ? getAddress(a.send) : null, swap: a.swap ? { ...a.swap, address: getAddress(a.swap.address) } : null, bridge: a.bridge ? getAddress(a.bridge) : null, batch: a.batch ? getAddress(a.batch) : null },
    relayer: devnet.relayer,
    prover: devnet.prover,
    live: false,
    asp: devnet.asp,
    fromBlock: BigInt(devnet.fromBlock),
    // No ERC-5564 announcer on anvil: the send adapter (constructed with announcer 0) emits the same event itself.
    announcer: a.send ? getAddress(a.send) : null,
  };
}

/**
 * Known OMEGA privacy addresses for the transaction analyzer (pools, registry, adapters, swap router). Undefined where
 * nothing is deployed, so privacy calls there are recognized by exact call shape only.
 */
export function privacyKnownAddresses(net: ShieldedNetwork): PrivacyKnownAddresses | undefined {
  if (!net.deployed) return undefined;
  const lc = (a: string) => a.toLowerCase() as `0x${string}`;
  const a = net.adapters;
  return {
    pools: net.pools.map((p) => ({ address: lc(p.address), asset: lc(p.asset), symbol: p.symbol, decimals: p.decimals })),
    ...(net.registry ? { registry: lc(net.registry) } : {}),
    adapters: { swap: a.swap ? lc(a.swap.address) : null, send: a.send ? lc(a.send) : null, bridge: a.bridge ? lc(a.bridge) : null, batch: a.batch ? lc(a.batch) : null },
    ...(net.router ? { routers: [lc(net.router)] } : {}),
  };
}

export function poolOf(net: ShieldedNetwork, pool: string): PoolInfo | undefined {
  return net.pools.find((p) => p.address.toLowerCase() === pool.toLowerCase());
}

/** Loads the privacy section of /devnet.json (local devnet only). */
export async function loadDevnetPrivacy(fetchFn: typeof fetch = fetch): Promise<DevnetPrivacy | null> {
  try {
    const r = await fetchFn('/devnet.json', { cache: 'no-store' });
    if (!r.ok) return null;
    const j = (await r.json()) as { privacy?: unknown };
    const p = DevnetPrivacySchema.safeParse(j?.privacy);
    return p.success ? p.data : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------ live networks

export const POOL_KEYS = ['privacyPoolEth', 'privacyPoolUsdg', 'quantumPoolEth', 'quantumPoolUsdg'] as const;
const env = (import.meta as { env?: Record<string, string | undefined> }).env ?? {};
export const DEFAULT_PRIVACY_RELAYER_URL = 'https://relay.omegavault.tech';

/**
 * A relayer / ASP base URL from build-time env. https only; http://127.0.0.1 / localhost only outside production
 * builds. '' / 'off' / 'none' = not configured. Returns null for anything else (never a guessed URL).
 */
export function serviceUrl(raw: string | undefined, fallback: string | null, production = IS_PRODUCTION_BUILD): string | null {
  const s = (raw ?? fallback ?? '').trim().replace(/\/+$/, '');
  if (!s || /^(off|none)$/i.test(s)) return null;
  if (/^https:\/\/[a-z0-9.-]+(:\d{2,5})?(\/[A-Za-z0-9._~/-]*)?$/i.test(s)) return s;
  if (!production && /^http:\/\/(127\.0\.0\.1|localhost):\d{2,5}$/.test(s)) return s;
  return null;
}

export const PRIVACY_RELAYER_URL = serviceUrl(env.VITE_PRIVACY_RELAYER_URL, DEFAULT_PRIVACY_RELAYER_URL);
export const PRIVACY_ASP_URL = serviceUrl(env.VITE_PRIVACY_ASP_URL, PRIVACY_RELAYER_URL);

export interface LivePrivacyStatic {
  registry: Address;
  pools: { key: (typeof POOL_KEYS)[number]; address: Address; kind: 'classical' | 'quantum' }[];
  adapters: { send: Address | null; swap: Address | null; bridge: Address | null; batch: Address | null };
  /** Earliest block of the core deployment: the add-on (and every pool event) comes after it. */
  fromBlock: bigint;
}

/** The privacy add-on's addresses on `chainId` from the generated deployments file, or null if not deployed. */
export function livePrivacyStatic(chainId: number): LivePrivacyStatic | null {
  if (chainId === 31337) return null;
  const registry = omegaDeployment(chainId, 'privacyPoolRegistry');
  const pools = POOL_KEYS.flatMap((key) => {
    const a = omegaDeployment(chainId, key);
    return a ? [{ key, address: getAddress(a), kind: key.startsWith('quantum') ? ('quantum' as const) : ('classical' as const) }] : [];
  });
  if (!registry || pools.length === 0) return null;
  const a = (k: string) => {
    const x = omegaDeployment(chainId, k);
    return x ? getAddress(x) : null;
  };
  const blocks = (OMEGA_DEPLOYMENTS[chainId]?.transactions ?? []).map((t) => t.block).filter((b) => Number.isSafeInteger(b) && b > 0);
  return { registry: getAddress(registry), pools, adapters: { send: a('shieldedSendAdapter'), swap: a('shieldedSwapAdapter'), bridge: a('shieldedBridgeAdapter'), batch: a('shieldedBatchSwap') }, fromBlock: BigInt(blocks.length ? Math.min(...blocks) : 0) };
}

export interface LivePrivacy {
  static: LivePrivacyStatic;
  /** Pools as read on chain (registered and active ones only). */
  pools: PoolInfo[];
  keys: ProvingKeys | null;
  /** Why the keys are missing (shown to the user). */
  keysError: string | null;
  relayerUrl: string | null;
  aspUrl: string | null;
}

const REGISTRY_ABI = [
  {
    type: 'function',
    name: 'getPool',
    stateMutability: 'view',
    inputs: [{ name: 'pool', type: 'address' }],
    outputs: [
      {
        type: 'tuple',
        components: [
          { name: 'kind', type: 'uint8' }, { name: 'creator', type: 'address' }, { name: 'asset', type: 'address' }, { name: 'verifier', type: 'address' }, { name: 'pqVerifier', type: 'address' },
          { name: 'aspPostman', type: 'address' }, { name: 'feeSink', type: 'address' }, { name: 'vettingFeeBps', type: 'uint16' }, { name: 'minDeposit', type: 'uint128' }, { name: 'createdAt', type: 'uint64' },
          { name: 'generation', type: 'uint32' }, { name: 'status', type: 'uint8' }, { name: 'successor', type: 'address' }, { name: 'configKey', type: 'bytes32' }, { name: 'deprecationReason', type: 'bytes32' },
        ],
      },
    ],
  },
] as const;
const POOL_FEE_ABI = parseAbi(['function depositFeeBps() view returns (uint256)']);
const ERC20_META_ABI = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);

/** Registry record + live deposit fee + token metadata for one pool. Throws if the registry does not know the pool. */
export async function readLivePool(rc: ReadClient, registry: Address, p: LivePrivacyStatic['pools'][number]): Promise<PoolInfo | null> {
  const rec = await rc.client.readContract({ address: registry, abi: REGISTRY_ABI, functionName: 'getPool', args: [p.address] });
  // Status: 0 None (not registered), 1 Active, 2 Full (deposits closed), 3+ deprecated / superseded.
  if (rec.status === 0) return null;
  const kind = rec.kind === 1 ? 'quantum' : 'classical';
  if (kind !== p.kind) throw new Error(`${p.key} is a ${kind} pool on chain, but its deployment key says ${p.kind}`);
  const asset = getAddress(rec.asset);
  const fee = await rc.client.readContract({ address: p.address, abi: POOL_FEE_ABI, functionName: 'depositFeeBps' });
  let symbol = 'ETH';
  let decimals = 18;
  if (asset !== NATIVE) {
    [symbol, decimals] = await Promise.all([rc.client.readContract({ address: asset, abi: ERC20_META_ABI, functionName: 'symbol' }), rc.client.readContract({ address: asset, abi: ERC20_META_ABI, functionName: 'decimals' })]);
    symbol = symbol.replace(/[^A-Za-z0-9.$-]/g, '').slice(0, 12) || 'TOKEN';
  }
  return { address: p.address, asset, symbol, decimals: Number(decimals), minDeposit: BigInt(rec.minDeposit), vettingFeeBps: Number(fee), label: kind === 'quantum' ? `${symbol} Quantum Privacy Pool` : `${symbol} privacy pool`, kind };
}

/** Everything the live network needs: pools read on chain, the pinned proving keys, the service URLs. */
export async function loadLivePrivacy(rc: ReadClient, chainId: number, o: { fetchFn?: typeof fetch; pin?: string; production?: boolean; relayerUrl?: string | null; aspUrl?: string | null } = {}): Promise<LivePrivacy | null> {
  const st = livePrivacyStatic(chainId);
  if (!st) return null;
  const pools = (await Promise.all(st.pools.map((p) => readLivePool(rc, st.registry, p)))).filter((p): p is PoolInfo => !!p);
  let keys: ProvingKeys | null = null;
  let keysError: string | null = null;
  try {
    keys = await loadProvingKeys({ chainId, ...(o.fetchFn ? { fetchFn: o.fetchFn } : {}), ...(o.pin !== undefined ? { pin: o.pin } : {}), ...(o.production !== undefined ? { production: o.production } : {}) });
  } catch (e) {
    keysError = e instanceof KeysError ? e.message : 'The proving keys could not be loaded.';
  }
  return { static: st, pools, keys, keysError, relayerUrl: o.relayerUrl !== undefined ? o.relayerUrl : PRIVACY_RELAYER_URL, aspUrl: o.aspUrl !== undefined ? o.aspUrl : PRIVACY_ASP_URL };
}

export const KEYS_MISSING_REASON = 'OMEGA privacy pools on this network open once the proving keys are published.';

function liveNetwork(base: ShieldedNetwork, live: LivePrivacy): ShieldedNetwork {
  const s = live.static;
  const ready = live.pools.length > 0 && !!live.keys;
  return {
    ...base,
    deployed: ready,
    notDeployedReason: ready ? '' : live.pools.length === 0 ? NOT_DEPLOYED_REASON : `${KEYS_MISSING_REASON}${live.keysError ? ` (${live.keysError})` : ''}`,
    registry: s.registry,
    pools: live.pools,
    adapters: { send: s.adapters.send, swap: s.adapters.swap ? { address: s.adapters.swap, dexBacked: true, note: 'Swaps through the Omega swap contract on Uniswap v3.' } : null, bridge: s.adapters.bridge, batch: s.adapters.batch },
    relayer: live.relayerUrl ? { url: live.relayerUrl, token: null } : null,
    prover: null,
    keys: live.keys,
    asp: live.aspUrl ? { url: live.aspUrl, policy: 'Published by the pool’s approval service (ASP).' } : null,
    fromBlock: s.fromBlock,
  };
}
