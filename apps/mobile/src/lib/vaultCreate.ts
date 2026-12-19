/**
 * Creating a vault from the phone, as in the web app and the extension (shared builders in @omega/security vaultCore.ts).
 * PURE: no React Native imports.
 *
 *  1. Set-up (`prepareVaultCreate`): the vault address is worked out from the factory (predictVault), then this phone's
 *     device key and the 24 backup words each sign a proof of possession over the same fresh challenge. Both proofs
 *     and the inputs are public data and are kept on the phone, so nothing secret is needed again;
 *  2. Activation (`activationReview`): the createVault call is built from the kept set-up, read back (right factory, no
 *     money, this phone's key, the backup's recovery key, the address shown) and test-run against the live factory.
 *     The phone's built-in wallet sends it and pays only the network fee. "Activate vault" is one tap, any time later.
 */
import { bytesToHex, getAddress, hexToBytes, keccak256, type Hex } from 'viem';
import type { ReadClient } from '@omega/chain';
import { allowsNoDelay, buildCreateVaultTx, delayText, fingerprint, predictVault, randomHex32, type VaultBuiltTx, type VaultCheck } from '@omega/security';

const lc = (a: string) => a.toLowerCase() as `0x${string}`;

export type VaultBackup = 'wallet' | 'words' | 'kit';
export const backupName = (b: VaultBackup | undefined) => (b === 'wallet' ? 'your wallet’s 24 words' : b === 'words' ? 'your 24 backup words' : 'your recovery kit');

/** The kept set-up (same fields as the extension's saved create record). Lower-case hex throughout. */
export interface VaultCreateRecord {
  factory: `0x${string}`;
  recoveryKeyHash: `0x${string}`;
  /** Seconds, as a decimal string. */
  recoveryDelay: string;
  userSalt: `0x${string}`;
  challengeHash: `0x${string}`;
  proofs: { device: { publicKey: `0x${string}`; signature: `0x${string}` }; recovery: { publicKey: `0x${string}`; signature: `0x${string}` } };
}

type Proof = { publicKey: Uint8Array; signature: Uint8Array };
type Domain = { chainId: number; vault: `0x${string}` };

export interface PrepareVaultCreateInput {
  rc: ReadClient;
  chainId: number;
  factory: `0x${string}`;
  deviceKeyHash: `0x${string}`;
  delaySeconds: bigint;
  /** The recovery key hash the backup words make on this chain (read before signing). */
  recoveryKeyHash: `0x${string}`;
  /** This phone's device key: proof of possession (role DEVICE) over the challenge for the predicted vault. */
  signDevice(domain: Domain, challengeHash: Hex): Promise<Proof>;
  /** The backup words: proof of possession (role RECOVERY) over the same challenge. */
  signRecovery(domain: Domain, challengeHash: Hex): Promise<Proof & { keyHash: `0x${string}` }>;
  /** For tests: fixed salt and challenge. */
  random?: () => Hex;
}

export async function prepareVaultCreate(i: PrepareVaultCreateInput): Promise<{ predicted: `0x${string}`; create: VaultCreateRecord }> {
  if (i.delaySeconds === 0n && !allowsNoDelay(i.factory)) throw new Error('This vault contract needs a recovery wait of at least 2 days.');
  if (lc(i.deviceKeyHash) === lc(i.recoveryKeyHash)) throw new Error('The device key and the backup key must differ.');
  const rand = i.random ?? randomHex32;
  const userSalt = lc(rand());
  const challengeHash = lc(rand());
  const predicted = await predictVault(i.rc, i.factory, i.deviceKeyHash, i.recoveryKeyHash, i.delaySeconds, userSalt);
  const d: Domain = { chainId: i.chainId, vault: predicted };
  const dev = await i.signDevice(d, challengeHash);
  if (lc(keccak256(dev.publicKey)) !== lc(i.deviceKeyHash)) throw new Error('The phone signed with another key. Nothing was saved.');
  const rec = await i.signRecovery(d, challengeHash);
  if (lc(rec.keyHash) !== lc(i.recoveryKeyHash) || lc(keccak256(rec.publicKey)) !== lc(i.recoveryKeyHash)) throw new Error('The backup key changed while signing. Nothing was saved.');
  return {
    predicted,
    create: {
      factory: lc(i.factory),
      recoveryKeyHash: lc(i.recoveryKeyHash),
      recoveryDelay: i.delaySeconds.toString(),
      userSalt,
      challengeHash,
      proofs: {
        device: { publicKey: bytesToHex(dev.publicKey), signature: bytesToHex(dev.signature) },
        recovery: { publicKey: bytesToHex(rec.publicKey), signature: bytesToHex(rec.signature) },
      },
    },
  };
}

export interface ActivationInput {
  chainId: number;
  /** The built-in wallet that sends it (pays the network fee only). */
  sender: `0x${string}`;
  predicted: `0x${string}`;
  deviceKeyHash: `0x${string}`;
  create: VaultCreateRecord;
  backup: VaultBackup | undefined;
}

/** The createVault call from the kept set-up, its read-back checks, and the review lines. Throws if the factory would refuse it. */
export async function activationReview(rc: ReadClient, i: ActivationInput, opts: { simulate?: boolean } = {}): Promise<{ tx: VaultBuiltTx; checks: VaultCheck[]; summary: { label: string; value: string }[] }> {
  const c = i.create;
  const factory = lc(c.factory);
  const device = { publicKey: hexToBytes(c.proofs.device.publicKey), signature: hexToBytes(c.proofs.device.signature) };
  const recovery = { publicKey: hexToBytes(c.proofs.recovery.publicKey), signature: hexToBytes(c.proofs.recovery.signature) };
  const delay = BigInt(c.recoveryDelay);
  const tx = buildCreateVaultTx({ factory, chainId: i.chainId, device, recovery, challengeHash: c.challengeHash, recoveryDelay: delay, userSalt: c.userSalt });
  const predicted = await predictVault(rc, factory, i.deviceKeyHash, c.recoveryKeyHash, delay, c.userSalt);
  if (opts.simulate !== false) {
    await rc.client.call({ account: getAddress(i.sender), to: getAddress(tx.to), data: tx.data }).catch((e: unknown) => {
      throw new Error(`The vault factory would refuse this creation (${e instanceof Error ? e.message.split('\n')[0] : String(e)}).`);
    });
  }
  const checks: VaultCheck[] = [
    { label: 'Calls the Omega vault factory', ok: tx.to === factory, detail: tx.to },
    { label: 'Sends no money', ok: tx.value === 0n, detail: `${tx.value} wei` },
    { label: 'Device key is this phone’s key', ok: lc(keccak256(device.publicKey)) === lc(i.deviceKeyHash), detail: fingerprint(i.deviceKeyHash) },
    { label: `Recovery key comes from ${backupName(i.backup)}`, ok: lc(keccak256(recovery.publicKey)) === lc(c.recoveryKeyHash), detail: fingerprint(c.recoveryKeyHash) },
    { label: 'Creates the vault at the address shown', ok: predicted === lc(i.predicted), detail: predicted },
  ];
  const summary = [
    { label: 'Creates', value: `your vault at ${getAddress(i.predicted)}` },
    { label: 'Controlled by', value: `this phone’s key ${fingerprint(i.deviceKeyHash)}` },
    { label: 'Brought back by', value: `${backupName(i.backup)} (${fingerprint(c.recoveryKeyHash)})` },
    { label: 'Recovery wait', value: delayText(delay) },
    { label: 'Money moved', value: 'None (network fee only)' },
  ];
  return { tx, checks, summary };
}
