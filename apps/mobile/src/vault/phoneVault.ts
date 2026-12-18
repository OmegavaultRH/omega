/**
 * Screen glue for vault actions approved on the phone: live vault state for the linked vault, the live vault-withdrawal
 * fee, and a signer that uses the phone's device key from secure storage (session.ts signDigestLocally). The logic is in
 * src/lib/vaultPhone.ts (unit- and fork-tested).
 */
import { omegaDeployment, resolveOmegaFee } from '@omega/chain';
import type { VaultDomain } from '@omega/crypto';
import { readClient, useLoad, type Loadable } from '../chain/reads';
import { digestSigner, readPhoneVaultState, type ActionSigner, type PhoneVaultState } from '../lib/vaultPhone';
import { useApp } from '../state/store';
import { signDigestLocally } from './session';

/** Phone vault actions run on Robinhood Chain mainnet, where the vault factory is deployed. */
export const PHONE_VAULT_CHAIN = 4663;

export function phoneVaultFactory(): `0x${string}` | undefined {
  const a = omegaDeployment(PHONE_VAULT_CHAIN, 'vaultFactory');
  return a ? (a.toLowerCase() as `0x${string}`) : undefined;
}

/** The linked vault (address + this phone's key), or null when this phone has no vault yet. */
export function useLinkedVault(): { address: `0x${string}`; chainId: number; keyHash: `0x${string}`; label: string } | null {
  const v = useApp((s) => s.vault);
  if (!v?.address) return null;
  return { address: v.address.toLowerCase() as `0x${string}`, chainId: v.chainId ?? PHONE_VAULT_CHAIN, keyHash: v.deviceKeyHash.toLowerCase() as `0x${string}`, label: v.deviceLabel };
}

export function usePhoneVaultState(vault: `0x${string}` | null, keyHash?: `0x${string}`, tick = 0): [Loadable<PhoneVaultState | null>, () => void] {
  const factory = phoneVaultFactory();
  return useLoad(vault ? `phone-vault-${vault}-${keyHash ?? ''}-${tick}` : null, () => readPhoneVaultState(readClient(), vault!, { ...(factory ? { factory } : {}), ...(keyHash ? { phoneKeyHash: keyHash } : {}) }));
}

export async function readVaultNow(vault: `0x${string}`, keyHash?: `0x${string}`): Promise<PhoneVaultState> {
  const factory = phoneVaultFactory();
  const st = await readPhoneVaultState(readClient(), vault, { ...(factory ? { factory } : {}), ...(keyHash ? { phoneKeyHash: keyHash } : {}) });
  if (!st) throw new Error('The vault was not found on Robinhood Chain.');
  if (factory && !st.isOmegaVault) throw new Error('This address is not an Omega vault.');
  return st;
}

/** The live VAULT_WITHDRAW rate and the payments fee address (never a guessed rate). */
export async function readVaultWithdrawFee(): Promise<{ bps: number; deployed: boolean; sink?: `0x${string}` }> {
  const f = await resolveOmegaFee(readClient(), 'VAULT_WITHDRAW');
  return { bps: f.bps, deployed: f.deployed, ...(f.charger ? { sink: f.charger.toLowerCase() as `0x${string}` } : {}) };
}

/** Signs vault actions with this phone's device key (unlocked session + passphrase; biometrics if turned on). */
export function phoneSigner(domain: VaultDomain, passphrase: string): ActionSigner {
  return digestSigner(domain, (d) => signDigestLocally(d, passphrase));
}
