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
