/**
 * Pool and adapter allowlists from a deployment JSON (RELAYER_DEPLOYMENT_FILE) plus env overrides.
 *
 * Accepted shapes: a flat `{ key: address }` file, or the `{ format, chainId, contracts: { key: address }, transactions }`
 * shape of contracts/deployments/<chainId>/omega.json. The privacy add-on writes flat address keys:
 *   - pools, one key per pool: `privacyPool<Name>` (classical OmegaPrivacyPool, e.g. privacyPoolEth) and
 *     `quantumPool<Name>` (QuantumAuthPrivacyPool, e.g. quantumPoolUsdg on Robinhood Chain, quantumPoolUsdc on Base). `privacyPoolRegistry`, `privacyPoolFactory`
 *     and `quantumPoolFactory` are not pools.
 *   - adapters: shieldedSwapAdapter, shieldedSendAdapter, shieldedBridgeAdapter, shieldedBatchSwap (adapters.ts).
 * An optional `privacyPools: [{ address, asset?, kind: "classical" | "quantum", minDeposit? }]` array is also read.
 * Zero addresses mean "not deployed" and are skipped.
 */
import { getAddress, isAddress } from 'viem';
import { actionAdaptersFromDeployment, contractsOf } from './adapters.ts';

export type PoolKind = 'classical' | 'quantum';
export interface PoolEntry {
  address: `0x${string}`;
  kind: PoolKind;
  /** deployment key or 'env' */
  source: string;
}

const ZERO = '0x0000000000000000000000000000000000000000';
const NOT_POOLS = new Set(['privacyPoolRegistry', 'privacyPoolFactory', 'quantumPoolFactory']);
const POOL_KEY = /^(privacyPool|quantumPool)[A-Z][A-Za-z0-9]*$/;

function asAddr(v: unknown, where: string): `0x${string}` | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || !isAddress(v, { strict: false })) throw new Error(`${where} is not an address`);
  return v.toLowerCase() === ZERO ? null : getAddress(v);
}

/** Pools named in a deployment JSON (keys and the optional privacyPools array), de-duplicated. */
export function poolsFromDeployment(deployment: unknown): PoolEntry[] {
  const c = contractsOf(deployment);
  const out: PoolEntry[] = [];
  for (const [k, v] of Object.entries(c)) {
    if (NOT_POOLS.has(k) || !POOL_KEY.test(k)) continue;
    const a = asAddr(v, `deployment.${k}`);
    if (a) out.push({ address: a, kind: k.startsWith('quantum') ? 'quantum' : 'classical', source: k });
  }
  const top = deployment as { privacyPools?: unknown; contracts?: { privacyPools?: unknown } };
  const arr = top.privacyPools ?? top.contracts?.privacyPools;
  if (arr !== undefined) {
    if (!Array.isArray(arr)) throw new Error('deployment.privacyPools is not an array');
    arr.forEach((p, i) => {
      const e = p as { address?: unknown; kind?: unknown };
      const a = asAddr(e?.address, `deployment.privacyPools[${i}].address`);
      if (e?.kind !== 'classical' && e?.kind !== 'quantum') throw new Error(`deployment.privacyPools[${i}].kind must be "classical" or "quantum"`);
      if (a) out.push({ address: a, kind: e.kind, source: `privacyPools[${i}]` });
    });
  }
  return dedupe(out);
}

function dedupe(list: PoolEntry[]): PoolEntry[] {
  const seen = new Map<string, PoolEntry>();
  for (const p of list) if (!seen.has(p.address.toLowerCase())) seen.set(p.address.toLowerCase(), p);
  return [...seen.values()];
}

export function parseAddressList(raw: string | undefined, name: string): `0x${string}`[] {
  const list = (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.map((a) => {
    if (!isAddress(a, { strict: false })) throw new Error(`${name}: ${a} is not an address`);
    return getAddress(a);
  });
}

export interface ResolvedAllowlists {
  /** Pools the relay submits withdrawals to (classical only: see `relayable`). */
  relayPools: `0x${string}`[];
  /** Every official pool: the ASP watches these and accepts them as the source of adapter-created deposits. */
  officialPools: PoolEntry[];
  adapters: `0x${string}`[];
  /** ShieldedSwapAdapter(s): deployment `shieldedSwapAdapter` + RELAYER_SWAP_ADAPTERS (also added to `adapters`). */
  swapAdapters: `0x${string}`[];
  batchSwap: `0x${string}` | null;
  /** Lowest block in the deployment's `transactions` (a safe ASP backfill start), if present. */
  deploymentStartBlock: bigint | null;
}

/**
 * Union of env and deployment file.
 *   RELAYER_POOL_ALLOWLIST     extra classical pools (comma-separated)
 *   RELAYER_QUANTUM_POOLS      extra quantum pools (ASP only)
 *   RELAYER_ACTION_ADAPTERS    extra adapters
 *   RELAYER_BATCH_SWAP         ShieldedBatchSwap override (else deployment.shieldedBatchSwap)
 * Quantum pools are watched by the ASP but NOT relayed: QuantumAuthPrivacyPool.withdraw takes an extra ML-DSA key and
 * signature and 7 public signals; those withdrawals are submitted by the user (self-submission).
 */
export function resolveAllowlists(env: Record<string, string | undefined>, deployment?: unknown): ResolvedAllowlists {
  const fromFile = deployment === undefined ? [] : poolsFromDeployment(deployment);
  const fromEnv: PoolEntry[] = [
    ...parseAddressList(env.RELAYER_POOL_ALLOWLIST, 'RELAYER_POOL_ALLOWLIST').map((a) => ({ address: a, kind: 'classical' as const, source: 'env' })),
    ...parseAddressList(env.RELAYER_QUANTUM_POOLS, 'RELAYER_QUANTUM_POOLS').map((a) => ({ address: a, kind: 'quantum' as const, source: 'env' })),
  ];
  const officialPools = dedupe([...fromEnv, ...fromFile]);
  const adapterSet = new Map<string, `0x${string}`>();
  for (const a of [...parseAddressList(env.RELAYER_ACTION_ADAPTERS, 'RELAYER_ACTION_ADAPTERS'), ...(deployment === undefined ? [] : actionAdaptersFromDeployment(deployment))]) {
    adapterSet.set(a.toLowerCase(), a as `0x${string}`);
  }
  const batchEnv = parseAddressList(env.RELAYER_BATCH_SWAP, 'RELAYER_BATCH_SWAP')[0];
  const batchFile = deployment === undefined ? null : asAddr(contractsOf(deployment).shieldedBatchSwap, 'deployment.shieldedBatchSwap');
  const batchSwap = batchEnv ?? batchFile;
  if (batchSwap) adapterSet.set(batchSwap.toLowerCase(), batchSwap);
  const swapSet = new Map<string, `0x${string}`>();
  const swapFile = deployment === undefined ? null : asAddr(contractsOf(deployment).shieldedSwapAdapter, 'deployment.shieldedSwapAdapter');
  for (const a of [...parseAddressList(env.RELAYER_SWAP_ADAPTERS, 'RELAYER_SWAP_ADAPTERS'), ...(swapFile ? [swapFile] : [])]) {
    swapSet.set(a.toLowerCase(), a);
    adapterSet.set(a.toLowerCase(), a);
  }
  let deploymentStartBlock: bigint | null = null;
  const txs = (deployment as { transactions?: unknown } | undefined)?.transactions;
  if (Array.isArray(txs)) {
    for (const t of txs) {
      const b = (t as { block?: unknown })?.block;
      if (typeof b === 'number' && Number.isSafeInteger(b) && b >= 0 && (deploymentStartBlock === null || BigInt(b) < deploymentStartBlock)) deploymentStartBlock = BigInt(b);
    }
  }
  return {
    relayPools: officialPools.filter((p) => p.kind === 'classical').map((p) => p.address),
    officialPools,
    adapters: [...adapterSet.values()],
    swapAdapters: [...swapSet.values()],
    batchSwap,
    deploymentStartBlock,
  };
}
