/** Environment configuration (zod-validated). See infra/env/indexer.env.example. */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Hex } from 'viem';
import { HOODLOCK_DEPLOYMENTS, OMEGA_DEPLOYMENTS, DeploymentsFileSchema, ZERO_ADDRESS, type DeploymentsFile } from '@omega/chain';
import { ECONOMICS_CONTRACTS } from './decode.ts';
import type { SourceConfig } from './indexer.ts';
import type { EconomicsContractName } from './abi/economics.ts';
import type { Db } from './db.ts';
import { queryEvents } from './store.ts';

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((s) => s.toLowerCase() as Hex);
const uint = z.coerce.bigint().refine((v) => v >= 0n, 'must be >= 0');

export const EconomicsDeployment = z.object({
  chainId: z.number().int(),
  startBlock: uint.default(0n),
  contracts: z.partialRecord(z.enum(ECONOMICS_CONTRACTS as [EconomicsContractName, ...EconomicsContractName[]]), addr),
  /** Present only for local anvil deployments. */
  mocks: z.record(z.string(), addr).optional(),
});
export type EconomicsDeployment = z.output<typeof EconomicsDeployment>;

export const IndexerEnv = z.object({
  OMEGA_DB_PATH: z.string().default('./data/omega.sqlite'),
  INDEXER_CHAIN_ID: z.coerce.number().int().default(4663),
  INDEXER_RPC_URL: z.string().url().optional(),
  /** Independent second provider for cross-checking headers and logs (G-R1). Must be a different host. */
  INDEXER_WITNESS_RPC_URL: z.string().url().optional(),
  INDEXER_WITNESS_LOGS: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  INDEXER_MAX_RPS: z.coerce.number().positive().max(50).default(4),
  INDEXER_PAGE_SIZE: uint.default(100_000n),
  INDEXER_MIN_PAGE_SIZE: uint.default(100n),
  INDEXER_MAX_PAGE_SIZE: uint.default(5_000_000n),
  INDEXER_START_BLOCK: uint.optional(),
  INDEXER_TO_BLOCK: uint.optional(),
  INDEXER_CUTOFF: z.enum(['finalized', 'latest']).default('finalized'),
  INDEXER_CONFIRMATIONS: uint.default(0n),
  INDEXER_REORG_WINDOW: uint.default(128n),
  INDEXER_MAX_PAGES: z.coerce.number().int().positive().default(500),
  INDEXER_HOODLOCK_ADDRESS: addr.optional(),
  INDEXER_ECONOMICS_CONFIG: z.string().optional(),
  /**
   * Omega contracts to index. 'auto' (default): the generated deployments loader (@omega/chain OMEGA_DEPLOYMENTS,
   * from contracts/deployments/<chainId>/omega.json); nothing is indexed for a chain without a deployment. 'off':
   * HoodLock only. Any other value: path to an `omega-deployments/1` JSON file (local anvil rehearsals, tests).
   */
  INDEXER_OMEGA_DEPLOYMENTS: z.string().default('auto'),
  /** Index every vault created by the deployed OmegaVaultFactory (one getLogs address per vault). */
  INDEXER_INDEX_VAULTS: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  INDEXER_POLL_MS: z.coerce.number().int().min(1000).default(15_000),
});
export type IndexerEnv = z.output<typeof IndexerEnv>;

export function loadEnv(env: NodeJS.ProcessEnv = process.env): IndexerEnv {
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ''));
  return IndexerEnv.parse(clean);
}

export function loadEconomicsDeployment(path: string): EconomicsDeployment {
  return EconomicsDeployment.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function hoodlockSource(chainId: number, address: Hex, startBlock: bigint): SourceConfig {
  return { id: `${chainId}:hoodlock:${address.toLowerCase()}`, chainId, address, contract: 'RobinhoodLocker', kind: 'hoodlock', startBlock, external: true };
}

export function economicsSources(d: EconomicsDeployment): SourceConfig[] {
  return Object.entries(d.contracts).map(([name, address]) => ({
    id: `${d.chainId}:${name}:${address!.toLowerCase()}`,
    chainId: d.chainId,
    address: address as Hex,
    contract: name as EconomicsContractName,
    kind: 'economics' as const,
    startBlock: d.startBlock,
  }));
}

/**
 * Deployment key (as OmegaDeployBase._writeDeployment names it) → indexed contract. Keys not listed (verifiers,
 * Poseidon libraries, privacy pools, venues) emit nothing the public API reads and are not indexed.
 */
export const DEPLOYMENT_KEY_CONTRACTS: Readonly<Record<string, EconomicsContractName>> = {
  assetRegistry: 'AssetRegistry',
  feeCollector: 'FeeCollector',
  revenueRouter: 'RevenueRouter',
  buybackReserve: 'BuybackReserve',
  buybackExecutor: 'BuybackExecutor',
  burnVerifier: 'BurnVerifier',
  rewardDistributor: 'RewardDistributor',
  teamTreasuryLedger: 'TeamTreasuryLedger',
  feeConfig: 'OmegaFeeConfig',
  paymentsFeeSink: 'OmegaFeeSink',
  privacyFeeSink: 'OmegaFeeSink',
  bridgeFeeSink: 'OmegaFeeSink',
  universalSwapAdapter: 'OmegaUniversalSwapAdapter',
  // Swap router add-on (contracts/src/dex/OmegaSwapRouter.sol): same UniversalSwapExecuted event as the adapter.
  // Its fee sink (swapRouterFeeSink) is the core payments sink, already indexed above.
  swapRouter: 'OmegaUniversalSwapAdapter',
  swapFeeAdapter: 'OmegaSwapFeeAdapter',
  acrossFeeWrapper: 'OmegaAcrossFeeWrapper',
  relayFeeWrapper: 'OmegaRelayFeeWrapper',
  canonicalWithdrawFeeWrapper: 'OmegaCanonicalWithdrawFeeWrapper',
  transferFeeRouter: 'OmegaTransferFeeRouter',
  vaultFactory: 'OmegaVaultFactory',
  // Second factory (PR #57, recovery delay "None"): both are indexed, their vaults are discovered the same way.
  vaultFactoryV2: 'OmegaVaultFactory',
};

const isZero = (a: string) => a.toLowerCase() === ZERO_ADDRESS;

/** First block of a deployment (lowest deployment transaction block), or 0 when the file has no transactions. */
export function deploymentStartBlock(f: DeploymentsFile): bigint {
  const blocks = f.transactions.map((t) => t.block);
  return blocks.length ? BigInt(Math.min(...blocks)) : 0n;
}

/** Sources for every indexed Omega contract in a deployments file (zero addresses skipped). */
export function omegaSources(f: DeploymentsFile): SourceConfig[] {
  const start = deploymentStartBlock(f);
  const out: SourceConfig[] = [];
  for (const [key, address] of Object.entries(f.contracts)) {
    const contract = DEPLOYMENT_KEY_CONTRACTS[key];
    if (!contract || isZero(address)) continue;
    const a = address.toLowerCase() as Hex;
    out.push({ id: `${f.chainId}:${contract}:${a}`, chainId: f.chainId, address: a, contract, kind: 'economics', startBlock: start });
  }
  return out;
}

/** The economics subset of a deployments file in the EconomicsDeployment shape (settlement reconcile). */
export function economicsDeploymentFrom(f: DeploymentsFile): EconomicsDeployment {
  const contracts: EconomicsDeployment['contracts'] = {};
  for (const [key, address] of Object.entries(f.contracts)) {
    const c = DEPLOYMENT_KEY_CONTRACTS[key];
    if (!c || isZero(address) || !['AssetRegistry', 'FeeCollector', 'RevenueRouter', 'BuybackReserve', 'BuybackExecutor', 'BurnVerifier', 'RewardDistributor', 'TeamTreasuryLedger'].includes(c)) continue;
    contracts[c] = address.toLowerCase() as Hex;
  }
  return { chainId: f.chainId, startBlock: deploymentStartBlock(f), contracts };
}

export function loadDeploymentsFile(path: string): DeploymentsFile {
  return DeploymentsFileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/** The deployments file the env selects for `chainId`, or null (not deployed / 'off'). */
export function omegaDeploymentFor(e: Pick<IndexerEnv, 'INDEXER_OMEGA_DEPLOYMENTS'>, chainId: number): DeploymentsFile | null {
  const v = e.INDEXER_OMEGA_DEPLOYMENTS;
  if (v === 'off') return null;
  if (v === 'auto') return OMEGA_DEPLOYMENTS[chainId] ?? null;
  const f = loadDeploymentsFile(v);
  if (f.chainId !== chainId) throw new Error(`deployments file is for chain ${f.chainId}, indexer is ${chainId}`);
  return f;
}

/**
 * One source per vault the indexed OmegaVaultFactory created (VaultCreated), starting at its creation block. The CLI
 * calls this before every run, so a vault created in run N is backfilled from its creation block in run N+1.
 */
export function vaultSources(db: Db, chainId: number, factories: readonly string[]): SourceConfig[] {
  const out: SourceConfig[] = [];
  for (const f of factories) {
    for (const e of queryEvents<{ vault: string }>(db, { chainId, contract: 'OmegaVaultFactory', names: ['VaultCreated'], address: f.toLowerCase() })) {
      const a = e.args.vault.toLowerCase() as Hex;
      out.push({ id: `${chainId}:OmegaVault:${a}`, chainId, address: a, contract: 'OmegaVault', kind: 'economics', startBlock: e.blockNumber });
    }
  }
  return out;
}

const dedupe = (xs: SourceConfig[]) => [...new Map(xs.map((s) => [s.id, s])).values()];

/** Static sources from env plus vaults discovered in `db` (when vault indexing is on). */
export function sourcesForRun(e: IndexerEnv, db: Db | null): SourceConfig[] {
  const base = sourcesFromEnv(e);
  if (!db || !e.INDEXER_INDEX_VAULTS) return base;
  const factories = base.filter((s) => s.contract === 'OmegaVaultFactory').map((s) => s.address);
  return dedupe([...base, ...vaultSources(db, e.INDEXER_CHAIN_ID, factories)]);
}

export function sourcesFromEnv(e: IndexerEnv): SourceConfig[] {
  const out: SourceConfig[] = [];
  const hl = e.INDEXER_HOODLOCK_ADDRESS ?? HOODLOCK_DEPLOYMENTS[e.INDEXER_CHAIN_ID]?.address;
  if (hl) out.push(hoodlockSource(e.INDEXER_CHAIN_ID, hl as Hex, e.INDEXER_START_BLOCK ?? 0n));
  if (e.INDEXER_ECONOMICS_CONFIG) {
    const d = loadEconomicsDeployment(e.INDEXER_ECONOMICS_CONFIG);
    if (d.chainId !== e.INDEXER_CHAIN_ID) throw new Error(`economics config is for chain ${d.chainId}, indexer is ${e.INDEXER_CHAIN_ID}`);
    out.push(...economicsSources(d));
  }
  const dep = omegaDeploymentFor(e, e.INDEXER_CHAIN_ID);
  if (dep) out.push(...omegaSources(dep));
  return dedupe(out);
}
