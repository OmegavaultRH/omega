/**
 * Omega contract addresses per chain, from the generated `deployments.<chainId>.ts` files (written by
 * `packages/chain/scripts/gen-deployments.mjs` from `contracts/deployments/<chainId>/omega.json`, which the founder
 * downloads from `/admin/deploy` after the last step). Empty until a real deployment exists: never a guessed address.
 *
 * Keys are the deploy scripts' names (contracts/script/deploy/OmegaDeployBase.sol `_writeDeployment`), e.g.
 * `feeConfig`, `universalSwapAdapter`, `vaultFactory`, `privacyPoolRegistry`.
 */
import type { Address } from 'viem';
import { DEPLOYMENTS_1 } from './deployments.1.ts';
import { DEPLOYMENTS_4663 } from './deployments.4663.ts';
import { DEPLOYMENTS_8453 } from './deployments.8453.ts';
import { DEPLOYMENTS_42161 } from './deployments.42161.ts';
import { DEPLOYMENTS_10 } from './deployments.10.ts';
import { DEPLOYMENTS_130 } from './deployments.130.ts';
import { DeploymentsFileSchema, ZERO_ADDRESS, type DeploymentsFile } from './deployPlan.ts';

function checked(f: DeploymentsFile | null, chainId: number): DeploymentsFile | null {
  if (!f) return null;
  const p = DeploymentsFileSchema.safeParse(f);
  if (!p.success || p.data.chainId !== chainId) throw new Error(`deployments.${chainId}.ts does not match the deployments schema`);
  return p.data;
}

const GENERATED: readonly (readonly [number, DeploymentsFile | null])[] = [
  [4663, DEPLOYMENTS_4663],
  // Ethereum: the Omega fee contracts for deposits into Robinhood Chain (official bridge, Across), 2026-12-18.
  [1, DEPLOYMENTS_1],
  // Base: the fee core, Across fee forwarder and OmegaSwapRouter (DeployOmegaBase). null until deployed.
  [8453, DEPLOYMENTS_8453],
  // Arbitrum One, OP Mainnet and Unichain: the same remote-chain phase as Base (DeployOmegaRemote, docs/multichain/next-chains.md).
  // null until the founder deploys; every client checks omegaDeployment(chainId, key) before it offers anything there.
  [42161, DEPLOYMENTS_42161],
  [10, DEPLOYMENTS_10],
  [130, DEPLOYMENTS_130],
];

export const OMEGA_DEPLOYMENTS: Readonly<Record<number, DeploymentsFile>> = (() => {
  const out: Record<number, DeploymentsFile> = {};
  for (const [id, f] of GENERATED) {
    const c = checked(f, id);
    if (c) out[id] = c;
  }
  return out;
})();

/** Deployed address of one Omega contract on a chain, or undefined (not deployed / zero). */
export function omegaDeployment(chainId: number, key: string): Address | undefined {
  const a = OMEGA_DEPLOYMENTS[chainId]?.contracts[key] as Address | undefined;
  return a && a.toLowerCase() !== ZERO_ADDRESS ? a : undefined;
}

/** chainId → address for one contract key, across every chain with a deployment (for the per-feature registries). */
export function omegaDeploymentMap(key: string): Readonly<Record<number, Address>> {
  const out: Record<number, Address> = {};
  for (const id of Object.keys(OMEGA_DEPLOYMENTS).map(Number)) {
    const a = omegaDeployment(id, key);
    if (a) out[id] = a;
  }
  return out;
}

/**
 * Privacy pool deployment keys per chain (the privacy add-on's `privacy.json`, merged into the deployments file). The
 * pool token differs per chain: USDG on Robinhood Chain, Circle's USDC on Base. A chain without an entry (local
 * devnet, test forks) accepts every known key. Read by @omega/privacy (live pools), the web app's write gate, the
 * relayer (known fee assets) and gen-deployments.mjs.
 */
export const PRIVACY_POOL_KEYS_ALL = ['privacyPoolEth', 'privacyPoolUsdg', 'privacyPoolUsdc', 'quantumPoolEth', 'quantumPoolUsdg', 'quantumPoolUsdc'] as const;
export type PrivacyPoolKey = (typeof PRIVACY_POOL_KEYS_ALL)[number];
const PRIVACY_POOL_KEYS_BY_CHAIN: Readonly<Record<number, readonly PrivacyPoolKey[]>> = {
  4663: ['privacyPoolEth', 'privacyPoolUsdg', 'quantumPoolEth', 'quantumPoolUsdg'],
  8453: ['privacyPoolEth', 'privacyPoolUsdc', 'quantumPoolEth', 'quantumPoolUsdc'],
  // The next chains pool ETH and Circle's native USDC, like Base (contracts/deploy/privacy.<chain>.config.json).
  42161: ['privacyPoolEth', 'privacyPoolUsdc', 'quantumPoolEth', 'quantumPoolUsdc'],
  10: ['privacyPoolEth', 'privacyPoolUsdc', 'quantumPoolEth', 'quantumPoolUsdc'],
  1: ['privacyPoolEth', 'privacyPoolUsdc', 'quantumPoolEth', 'quantumPoolUsdc'],
  130: ['privacyPoolEth', 'privacyPoolUsdc', 'quantumPoolEth', 'quantumPoolUsdc'],
};
export function privacyPoolKeys(chainId: number): readonly PrivacyPoolKey[] {
  return PRIVACY_POOL_KEYS_BY_CHAIN[chainId] ?? PRIVACY_POOL_KEYS_ALL;
}
export const privacyPoolKind = (key: PrivacyPoolKey): 'classical' | 'quantum' => (key.startsWith('quantum') ? 'quantum' : 'classical');

/** The privacy add-on is in this chain's deployments file: the registry and at least one of the chain's pools. */
export function privacyAddonDeployed(chainId: number): boolean {
  return !!omegaDeployment(chainId, 'privacyPoolRegistry') && privacyPoolKeys(chainId).some((k) => !!omegaDeployment(chainId, k));
}
