/**
 * Screen glue for vault actions approved on the phone: live vault state for the linked vault, the live vault-withdrawal
 * fee, and a signer that uses the phone's device key from secure storage (session.ts signDigestLocally). The logic is in
 * src/lib/vaultPhone.ts, src/lib/vaultCreate.ts and src/lib/vaultWords.ts (unit- and fork-tested).
 */
import type { VaultDomain } from '@omega/crypto';
import { allowsNoDelay, vaultFactoriesFor, vaultFactoryFor, vaultWithdrawFee } from '@omega/security';
import { readClient, useLoad, type Loadable } from '../chain/reads';
import { digestSigner, readPhoneVaultState, type ActionSigner, type KeyProof, type PhoneVaultState } from '../lib/vaultPhone';
import { useApp } from '../state/store';
import { signDigestLocally } from './session';

/** Phone vault actions run on Robinhood Chain mainnet, where the vault factories are deployed. */
export const PHONE_VAULT_CHAIN = 4663;

/** The factory new vaults come from (vaultFactoryV2 once deployed, which allows recovery wait "None"). */
export function phoneVaultFactory(): `0x${string}` | undefined {
  return vaultFactoryFor(PHONE_VAULT_CHAIN, null);
}

/** Every Omega vault factory on the chain, newest first: a vault is genuine when any of them made it. */
export function phoneVaultFactories(): `0x${string}`[] {
  return vaultFactoriesFor(PHONE_VAULT_CHAIN, null);
}

/** True when a recovery wait of "None" is allowed for vaults of this factory. */
export const phoneAllowsNoDelay = (factory: string | null | undefined) => allowsNoDelay(factory);

/** The linked vault (address + this phone's key), or null when this phone has no vault yet. */
export function useLinkedVault(): { address: `0x${string}`; chainId: number; keyHash: `0x${string}`; label: string } | null {
  const v = useApp((s) => s.vault);
  if (!v?.address) return null;
  return { address: v.address.toLowerCase() as `0x${string}`, chainId: v.chainId ?? PHONE_VAULT_CHAIN, keyHash: v.deviceKeyHash.toLowerCase() as `0x${string}`, label: v.deviceLabel };
}

export function usePhoneVaultState(vault: `0x${string}` | null, keyHash?: `0x${string}`, tick = 0): [Loadable<PhoneVaultState | null>, () => void] {
  return useLoad(vault ? `phone-vault-${vault}-${keyHash ?? ''}-${tick}` : null, () => readPhoneVaultState(readClient(), vault!, { factories: phoneVaultFactories(), ...(keyHash ? { phoneKeyHash: keyHash } : {}) }));
}

export async function readVaultNow(vault: `0x${string}`, keyHash?: `0x${string}`): Promise<PhoneVaultState> {
  const factories = phoneVaultFactories();
  const st = await readPhoneVaultState(readClient(), vault, { factories, ...(keyHash ? { phoneKeyHash: keyHash } : {}) });
  if (!st) throw new Error('The vault was not found on Robinhood Chain.');
  if (factories.length && !st.isOmegaVault) throw new Error('This address is not an Omega vault.');
  return st;
}

/** The live VAULT_WITHDRAW rate and the payments fee address (never a guessed rate). */
export async function readVaultWithdrawFee(): Promise<{ bps: number; deployed: boolean; sink?: `0x${string}` }> {
  return vaultWithdrawFee(readClient());
}

/** Signs vault actions with this phone's device key (unlocked session + passphrase; biometrics if turned on). */
export function phoneSigner(domain: VaultDomain, passphrase: string): ActionSigner {
  return digestSigner(domain, (d) => signDigestLocally(d, passphrase));
}

/** Proof of possession of this phone's device key (role DEVICE) for a vault and a challenge (create). */
export async function phonePossession(digest: `0x${string}`, passphrase: string): Promise<KeyProof> {
  return signDigestLocally(digest, passphrase);
}
