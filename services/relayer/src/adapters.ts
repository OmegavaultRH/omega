/**
 * Shielded-action adapter allowlist from a deployment file (flat, or the `{ contracts: {...} }` shape of
 * contracts/deployments/<chainId>/omega.json).
 *
 * The deploy scripts (contracts/script/deploy/DeployOmegaMainnet.s.sol, OmegaDeployBase.sol) write the
 * shielded-action contracts into the deployment JSON under these keys. The relay only submits a withdrawal with
 * non-empty `data` when its recipient is one of the allowlisted adapters (relayer.ts), so the allowlist is exactly
 * the deployed adapters: `RELAYER_ACTION_ADAPTERS` (comma-separated) and/or `RELAYER_DEPLOYMENT_FILE`.
 */
import { getAddress, isAddress } from 'viem';

/** Deployment-JSON keys of every contract that implements `onShieldedWithdraw` (docs/privacy/shielded-actions.md). */
export const SHIELDED_ADAPTER_KEYS = [
  'shieldedSwapAdapter',
  'shieldedSendAdapter',
  'shieldedBridgeAdapter',
  'shieldedBatchSwap',
] as const;

const ZERO = '0x0000000000000000000000000000000000000000';

/** The address map of a deployment JSON: `deployment.contracts` when present (omega.json shape), else the object itself. */
export function contractsOf(deployment: unknown): Record<string, unknown> {
  if (typeof deployment !== 'object' || deployment === null) throw new Error('deployment file is not a JSON object');
  const c = (deployment as { contracts?: unknown }).contracts;
  if (c !== undefined) {
    if (typeof c !== 'object' || c === null) throw new Error('deployment.contracts is not a JSON object');
    return c as Record<string, unknown>;
  }
  return deployment as Record<string, unknown>;
}

/** Non-zero adapter addresses found in a parsed deployment JSON (missing keys and zero = not deployed). */
export function actionAdaptersFromDeployment(deployment: unknown): string[] {
  if (typeof deployment !== 'object' || deployment === null) throw new Error('deployment file is not a JSON object');
  const d = contractsOf(deployment);
  const out: string[] = [];
  for (const k of SHIELDED_ADAPTER_KEYS) {
    const v = d[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string' || !isAddress(v, { strict: false })) throw new Error(`deployment.${k} is not an address`);
    if (v.toLowerCase() === ZERO) continue;
    out.push(getAddress(v));
  }
  return out;
}

/** Union of the env list and the deployment file's adapters, checksummed and de-duplicated. */
export function resolveActionAdapters(envList: string | undefined, deployment?: unknown): string[] {
  const fromEnv = (envList ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const a of fromEnv) if (!isAddress(a, { strict: false })) throw new Error(`RELAYER_ACTION_ADAPTERS: ${a} is not an address`);
  const all = [...fromEnv, ...(deployment === undefined ? [] : actionAdaptersFromDeployment(deployment))];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const a of all) {
    const c = getAddress(a);
    if (c.toLowerCase() === ZERO || seen.has(c.toLowerCase())) continue;
    seen.add(c.toLowerCase());
    out.push(c);
  }
  return out;
}
