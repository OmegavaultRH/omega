/**
 * Vault actions approved FROM THE PHONE (docs/key-lifecycle.md §5, §6, §8). Pure logic: no React Native imports, so the
 * unit tests and the fork test (test/vaultPhone.fork.test.ts) run exactly what the screens run.
 *
 * The builders and decode-back checks are the shared ones in @omega/security (vaultCore.ts, vaultActions.ts), the same
 * code the web app and the extension run, so all three build identical calldata. This file only adds what is specific
 * to the phone: the phone's device-key signer, the "signed by this phone" check on every call, the vault state read
 * with the phone's key status, and recovery started from this phone (with the 24 backup words, or the kit of an older
 * vault).
 *
 *  - withdraw: planVaultWithdraw. The amount typed is what leaves the vault; the Omega fee comes out of it, as a second
 *    TRANSFER to Omega's payments fee address at the next nonce (sent after the first is confirmed). Max works;
 *  - approve a new device: ENROLL_DEVICE from the shared PairingApprover;
 *  - remove a device: REVOKE_DEVICE (the contract refuses to remove the last active device);
 *  - cancel a recovery someone started: CANCEL_RECOVERY;
 *  - new backup words: ROTATE_RECOVERY;
 *  - recovery from the phone: a new phone key + the 24 words (or the kit) start initiateRecovery; finalizeRecovery after
 *    the wait.
 */
import { decodeFunctionData, getAddress, keccak256, parseAbiItem, type Hex } from 'viem';
import { hexToBytes } from '@noble/hashes/utils.js';
import {
  buildCancelRecoveryAction,
  buildRecoveryRequest,
  fromBase64Url,
  mldsaKeygen,
  openContainer,
  possessionDigest,
  ROLE_DEVICE,
  signRecoveryRequest,
  signRecoveryWithPhrase,
  signVaultDigest,
  vaultAuthDigest,
  verifyVaultDigest,
  wipe,
  type KdfParams,
  type RecoveryRequest,
  type VaultAction,
  type VaultDomain,
} from '@omega/crypto';
import type { ReadClient } from '@omega/chain';
import {
  buildCancelRecoveryTx,
  buildEnrollDeviceTx,
  buildFinalizeRecoveryTx,
  buildInitiateRecoveryTx,
  buildRevokeDeviceAction,
  buildRevokeDeviceTx,
  buildRotateRecoveryAction,
  buildRotateRecoveryTx,
  buildVaultTransferTx,
  checkCancelRecoveryTx,
  checkEnrollDeviceTx,
  checkFinalizeRecoveryTx,
  checkInitiateRecoveryTx,
  checkRevokeDeviceTx,
  checkRotateRecoveryTx,
  checkVaultTransferTx,
  deviceLogStart,
  fingerprint,
  logRanges,
  planVaultWithdraw,
  readRecoveryState,
  screenVaultTx,
  txMaterial,
  VAULT_ADMIN_ABI,
  VAULT_READ_ABI,
  VAULT_TRANSFER_ABI,
  vaultStepFeeText,
  type RecoveryState,
  type VaultBuiltTx,
  type VaultCheck,
  type VaultWithdrawPlan,
} from '@omega/security';
import type { Material } from '@omega/domain';
import type { AnalysisReport } from '@omega/security';
import { createDeviceKey } from './vaultSetup';

export type BuiltTx = VaultBuiltTx;
export type { VaultCheck };

export interface KeyProof {
  publicKey: Uint8Array;
  signature: Uint8Array;
}

/** Every vault call the phone sends (shared ABIs: transfer plus the admin calls). */
export const PHONE_VAULT_ABI = [...VAULT_TRANSFER_ABI, ...VAULT_ADMIN_ABI] as const;
export const PHONE_VAULT_READ_ABI = VAULT_READ_ABI;

const lc = (a: string) => a.toLowerCase() as `0x${string}`;
const same = (x?: string | null, y?: string | null) => !!x && !!y && x.toLowerCase() === y.toLowerCase();
export const fpKey = fingerprint;
/** Shared check labels name "this browser"; on the phone the key is this phone's. */
const onPhone = (checks: VaultCheck[]): VaultCheck[] => checks.map((c) => ({ ...c, label: c.label.replace(/this browser/g, 'this phone').replace(/your device key/g, 'this phone’s device key') }));

// ---- state ------------------------------------------------------------------------------------------------------------

export interface PhoneVaultState extends RecoveryState {
  balance: bigint;
  /** Whether the phone's key is active on the vault (only when a key hash was given). */
  phoneActive: boolean | null;
}

/**
 * Everything the phone vault screens need, read at one block. null when there is no contract at the address.
 * `factories`: every Omega vault factory on the chain (vaultFactoriesFor); the vault is genuine when ANY of them made it.
 */
export async function readPhoneVaultState(rc: ReadClient, vault: `0x${string}`, opts: { factories?: readonly `0x${string}`[]; phoneKeyHash?: `0x${string}` } = {}): Promise<PhoneVaultState | null> {
  const st = await readRecoveryState(rc, vault, opts.factories ?? []);
  if (!st) return null;
  const address = st.vault;
  const [balance, active] = await Promise.all([
    rc.client.getBalance({ address, blockNumber: st.block }),
    opts.phoneKeyHash ? rc.client.readContract({ address, abi: VAULT_READ_ABI, functionName: 'isDeviceActive', args: [opts.phoneKeyHash], blockNumber: st.block }) : Promise.resolve(null),
  ]);
  return { ...st, balance, phoneActive: active as boolean | null };
}

// ---- signing with the phone's device key ------------------------------------------------------------------------------

export type ActionSigner = (action: VaultAction) => Promise<KeyProof>;

/**
 * A signer over a sealed device-key container (the phone's key from secure storage, or a test key). The container is
 * opened for each signature, the key is re-derived, the signature is verified locally, and every secret buffer is wiped.
 * Refuses an action whose signer is not this key.
 */
export function containerSigner(container: Uint8Array, passphrase: string, domain: VaultDomain): ActionSigner {
  return async (action) => {
    const { seed, header } = openContainer(container, passphrase, { role: ROLE_DEVICE });
    let sk: Uint8Array | undefined;
    try {
      if (!same(header.keyHash, action.deviceKeyHash)) throw new Error('This key is not the one the action names.');
      const kp = mldsaKeygen(seed);
      sk = kp.secretKey;
      const d = hexToBytes(vaultAuthDigest(domain, action).slice(2));
      const signature = signVaultDigest(sk, d);
      if (!verifyVaultDigest(kp.publicKey, d, signature)) throw new Error('local verification failed');
      return { publicKey: kp.publicKey, signature };
    } finally {
      wipe(seed, sk);
    }
  };
}

/** Proof of possession (role DEVICE) of a sealed device key, over a challenge for a vault (create, recovery). */
export function containerPossession(container: Uint8Array, passphrase: string, domain: VaultDomain, challengeHash: Hex, opts: { allowBelowPolicy?: boolean } = {}): KeyProof & { keyHash: `0x${string}` } {
  const { seed, header } = openContainer(container, passphrase, { role: ROLE_DEVICE, ...(opts.allowBelowPolicy ? { allowBelowPolicy: true } : {}) });
  let sk: Uint8Array | undefined;
  try {
    const kp = mldsaKeygen(seed);
    sk = kp.secretKey;
    const d = hexToBytes(possessionDigest(domain, 1, header.keyHash, challengeHash).slice(2));
    const signature = signVaultDigest(sk, d);
    if (!verifyVaultDigest(kp.publicKey, d, signature)) throw new Error('local verification failed');
    return { publicKey: kp.publicKey, signature, keyHash: lc(header.keyHash) };
  } finally {
    wipe(seed, sk);
  }
}

/** Adapter for session.ts signDigestLocally (the screens): digest of the exact action, signed by the phone's key. */
export function digestSigner(domain: VaultDomain, signDigest: (digest: `0x${string}`) => Promise<KeyProof>): ActionSigner {
  return (action) => signDigest(vaultAuthDigest(domain, action));
}

/** The phone-specific check on top of the shared ones: the call carries this phone's key and signature. */
function signerCheck(tx: BuiltTx, signerKeyHash: Hex): VaultCheck {
  let a: { deviceKeyHash: Hex } | undefined;
  let auth: { pubkey: Hex } | undefined;
  try {
    const d = decodeFunctionData({ abi: PHONE_VAULT_ABI, data: tx.data });
    a = (d.args as readonly unknown[] | undefined)?.[0] as { deviceKeyHash: Hex } | undefined;
    auth = (d.args as readonly unknown[] | undefined)?.[1] as { pubkey: Hex } | undefined;
  } catch {
    /* not decoded: the check fails */
  }
  const ok = !!a?.deviceKeyHash && !!auth?.pubkey && same(a.deviceKeyHash, signerKeyHash) && same(keccak256(auth.pubkey), signerKeyHash);
  return { label: 'Signed by this phone’s device key', ok, detail: a?.deviceKeyHash ? fpKey(a.deviceKeyHash) : 'not decoded' };
}

// ---- withdraw (TRANSFER, the Omega fee out of the amount) -------------------------------------------------------------

export interface PhoneWithdrawInput {
  chainId: number;
  vault: `0x${string}`;
  deviceKeyHash: Hex;
  /** null = native ETH. */
  asset: `0x${string}` | null;
  /** What leaves the vault in total (the Omega fee comes out of it). */
  amount: bigint;
  recipient: `0x${string}`;
  nonce: bigint;
  expiry: bigint;
}

export type PhoneWithdrawPlan = VaultWithdrawPlan;

/**
 * Same plan as the website and the extension (planVaultWithdraw): the recipient gets the amount minus the live
 * VAULT_WITHDRAW fee, and the fee goes to Omega's payments fee address at the next nonce. The two always add up to the
 * amount typed, so Max (the whole vault balance) works.
 */
export function planPhoneWithdraw(i: PhoneWithdrawInput, fee: { bps: number; deployed: boolean; sink?: `0x${string}` }, format: (v: bigint) => string = (v) => `${v} base units`): PhoneWithdrawPlan {
  if (i.amount <= 0n) throw new Error('Type an amount above 0.');
  if (same(i.recipient, i.vault)) throw new Error('The vault cannot send to itself.');
  return planVaultWithdraw({ chainId: i.chainId, deviceKeyHash: i.deviceKeyHash, asset: i.asset, amount: i.amount, recipient: i.recipient, nonce: i.nonce, expiry: i.expiry }, fee, format);
}

/** Total that leaves the vault for a plan (always the amount typed). */
export const planTotal = (p: Pick<PhoneWithdrawPlan, 'actions'>) => p.actions.reduce((a, x) => a + x.amount, 0n);

export function buildPhoneTransferTx(chainId: number, vault: `0x${string}`, action: VaultAction, proof: KeyProof): BuiltTx {
  return buildVaultTransferTx(chainId, vault, action, proof);
}

export function checkPhoneTransferTx(tx: BuiltTx, vault: `0x${string}`, expect: { amount: bigint; recipient: `0x${string}`; asset: `0x${string}` | null; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  return [...checkVaultTransferTx(tx, vault, expect), signerCheck(tx, expect.signerKeyHash)];
}

// ---- ENROLL_DEVICE (approve a new device from the phone) ---------------------------------------------------------------

export function buildPhoneEnrollTx(chainId: number, vault: `0x${string}`, action: VaultAction, approver: KeyProof, newDevice: { publicKey: Uint8Array; possessionSignature: Uint8Array }): BuiltTx {
  return buildEnrollDeviceTx(chainId, vault, action, approver, newDevice);
}

export function checkPhoneEnrollTx(tx: BuiltTx, vault: `0x${string}`, expect: { newKeyHash: Hex; challengeHash: Hex; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  return onPhone(checkEnrollDeviceTx(tx, vault, { newKeyHash: expect.newKeyHash, challengeHash: expect.challengeHash, nonce: expect.nonce, approverKeyHash: expect.signerKeyHash }));
}

// ---- REVOKE_DEVICE --------------------------------------------------------------------------------------------------------

export function buildPhoneRevokeAction(i: { deviceKeyHash: Hex; revokeKeyHash: Hex; nonce: bigint; expiry: bigint }): VaultAction {
  return buildRevokeDeviceAction(i);
}

/** Refuses before signing what the contract would refuse: the last active device, or a key that is not active. */
export function revokeBlocker(state: Pick<PhoneVaultState, 'activeDeviceCount'>, targetActive: boolean): string | null {
  if (!targetActive) return 'This key is not active on the vault, so there is nothing to remove.';
  if (state.activeDeviceCount <= 1) return 'This is the vault’s only active device. Add another device first, or use your backup words to recover.';
  return null;
}

export function buildPhoneRevokeTx(chainId: number, vault: `0x${string}`, action: VaultAction, proof: KeyProof): BuiltTx {
  return buildRevokeDeviceTx(chainId, vault, action, proof);
}

export function checkPhoneRevokeTx(tx: BuiltTx, vault: `0x${string}`, expect: { revokeKeyHash: Hex; nonce: bigint; signerKeyHash: Hex; activeDeviceCount?: number }): VaultCheck[] {
  const checks = onPhone(checkRevokeDeviceTx(tx, vault, { ...expect, activeDeviceCount: expect.activeDeviceCount ?? 2 }));
  // The device count is only known when the caller read it; without it that check is left out (revokeBlocker ran).
  return expect.activeDeviceCount === undefined ? checks.filter((c) => !/keeps working/.test(c.label)) : checks;
}

// ---- CANCEL_RECOVERY ------------------------------------------------------------------------------------------------------

export function buildPhoneCancelRecoveryAction(i: { deviceKeyHash: Hex; pendingNewDeviceKeyHash: Hex; nonce: bigint; expiry: bigint }): VaultAction {
  return buildCancelRecoveryAction(i);
}

export function buildPhoneCancelRecoveryTx(chainId: number, vault: `0x${string}`, action: VaultAction, proof: KeyProof): BuiltTx {
  return buildCancelRecoveryTx(chainId, vault, action, proof);
}

export function checkPhoneCancelRecoveryTx(tx: BuiltTx, vault: `0x${string}`, expect: { pendingKeyHash: Hex; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  return onPhone(checkCancelRecoveryTx(tx, vault, expect));
}

// ---- ROTATE_RECOVERY (new backup words) -----------------------------------------------------------------------------------

export function buildPhoneRotateAction(i: { deviceKeyHash: Hex; newRecoveryKeyHash: Hex; delaySeconds: bigint; challengeHash: Hex; nonce: bigint; expiry: bigint }): VaultAction {
  return buildRotateRecoveryAction(i);
}

export function buildPhoneRotateTx(chainId: number, vault: `0x${string}`, action: VaultAction, approver: KeyProof, newRecovery: KeyProof): BuiltTx {
  return buildRotateRecoveryTx(chainId, vault, action, approver, newRecovery);
}

export function checkPhoneRotateTx(tx: BuiltTx, vault: `0x${string}`, expect: { newRecoveryKeyHash: Hex; oldRecoveryKeyHash: Hex; delaySeconds: bigint; challengeHash: Hex; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  return onPhone(checkRotateRecoveryTx(tx, vault, expect)).map((c) => ({ ...c, label: c.label.replace('the new kit you just checked', 'the new words you just checked').replace('The new kit is not the old one', 'The new words are not the old backup').replace('Bound to this kit check', 'Bound to this set-up') }));
}

// ---- recovery from the phone ----------------------------------------------------------------------------------------------

/** Reads a recovery kit from pasted text: the `omgk:` code the kit screen shows (base64url), or bare base64url. */
export function parseKitText(text: string): Uint8Array {
  const t = text.trim().replace(/^omgk:/i, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9_-]{40,400}$/.test(t)) throw new Error('This isn’t an Omega recovery kit code. Paste the whole “omgk:” text.');
  const bytes = fromBase64Url(t);
  if (bytes.length !== 165 || String.fromCharCode(...bytes.slice(0, 4)) !== 'OMGK') throw new Error('This isn’t an Omega recovery kit code. Paste the whole “omgk:” text.');
  return bytes;
}

export interface PhoneRecoveryStart {
  tx: BuiltTx;
  checks: VaultCheck[];
  request: RecoveryRequest;
  /** The phone's NEW device key (sealed): store it once the review is accepted. */
  device: { container: Uint8Array; keyHash: `0x${string}`; publicKey: Uint8Array };
}

/** What signs the recovery request: the 24 backup words (newer vaults), or the kit and its passphrase (older vaults). */
export type RecoveryBackup = { words: string } | { kit: Uint8Array; kitPassphrase: string };

/**
 * Starts a recovery on the phone: a fresh phone device key (its own CSPRNG draw), its proof of possession over a fresh
 * challenge, and the backup's signature over OmegaVaultRecovery for the vault's current recovery number. The words or the
 * kit are used only inside the signing call; the derived secret key is wiped there. Throws on a backup for another vault
 * or a recovery already waiting.
 */
export function startPhoneRecovery(i: { chainId: number; state: Pick<RecoveryState, 'vault' | 'recoveryKeyHash' | 'recoveryNonce' | 'pending' | 'chainNow'>; devicePassphrase: string; deviceKdf?: KdfParams; allowWeakKdf?: boolean } & RecoveryBackup): PhoneRecoveryStart {
  const st = i.state;
  if (st.pending.executeAfter !== 0n) throw new Error('A recovery for this vault is already waiting. Wait for it, or cancel it from a device you still have.');
  const domain = { chainId: i.chainId, vault: st.vault };
  const dk = createDeviceKey({ passphrase: i.devicePassphrase, chainId: i.chainId, ...(i.deviceKdf ? { kdf: i.deviceKdf } : {}), ...(i.allowWeakKdf ? { allowWeakKdf: true } : {}) });
  const request = buildRecoveryRequest({ newDeviceKeyHash: dk.keyHash, recoveryNonce: st.recoveryNonce, nowSeconds: st.chainNow });
  const pop = containerPossession(dk.container, i.devicePassphrase, domain, request.challengeHash, { allowBelowPolicy: !!i.allowWeakKdf });
  // The request names only the key just made on this phone (never another device's key).
  if (!same(request.newDeviceKeyHash, dk.keyHash)) throw new Error('The recovery must name this phone’s new key.');
  const rs = 'words' in i ? signRecoveryWithPhrase(i.words, domain, st.recoveryKeyHash, request) : signRecoveryRequest(i.kit, i.kitPassphrase, domain, st.recoveryKeyHash, request);
  const tx = buildInitiateRecoveryTx(i.chainId, st.vault, request, rs, pop);
  const checks = onPhone(checkInitiateRecoveryTx(tx, st.vault, { recoveryKeyHash: st.recoveryKeyHash, newKeyHash: dk.keyHash, recoveryNonce: st.recoveryNonce, chainNow: st.chainNow })).map((c) => ({ ...c, label: c.label.replace('the new key made in this phone', 'the new key made on this phone') }));
  return { tx, checks, request, device: { container: dk.container, keyHash: dk.keyHash, publicKey: dk.publicKey } };
}

const VAULT_CREATED = parseAbiItem('event VaultCreated(address indexed vault, bytes32 indexed deviceKeyHash, bytes32 indexed recoveryKeyHash, uint64 recoveryDelay)');

/**
 * The vault the backup words were made for, from the factories' VaultCreated events (newest first), as in the
 * extension. Null when none. The caller still reads the vault and compares its CURRENT recovery key (words may have
 * been replaced since).
 */
export async function findVaultByRecoveryKey(rc: ReadClient, chainId: number, factories: readonly `0x${string}`[], hash: Hex): Promise<`0x${string}` | null> {
  const head = await rc.client.getBlockNumber();
  for (const factory of factories) {
    for (const [fromBlock, toBlock] of logRanges(deviceLogStart(chainId, factory, head), head).reverse()) {
      const logs = await rc.client.getLogs({ address: getAddress(factory), event: VAULT_CREATED, args: { recoveryKeyHash: hash }, fromBlock, toBlock });
      const hit = [...logs].reverse().find((l) => same(l.args.recoveryKeyHash, hash) && !!l.args.vault);
      if (hit) return lc(hit.args.vault!);
    }
  }
  return null;
}

export function buildPhoneFinalizeRecoveryTx(chainId: number, vault: `0x${string}`): BuiltTx {
  return buildFinalizeRecoveryTx(chainId, vault);
}

export function checkPhoneFinalizeRecoveryTx(tx: BuiltTx, vault: `0x${string}`, state: Pick<PhoneVaultState, 'pending' | 'chainNow'>): VaultCheck[] {
  return checkFinalizeRecoveryTx(tx, vault, state);
}

// ---- review material and screening ---------------------------------------------------------------------------------------

export function phoneTxMaterial(from: `0x${string}`, tx: BuiltTx, recipient?: `0x${string}`): Material {
  return txMaterial(from, tx, recipient ? { recipient: lc(recipient) } : {});
}

/** The local transaction analyzer (the same screening every Omega review runs). Nothing leaves the phone. */
export function screenPhoneVaultTx(from: `0x${string}`, tx: BuiltTx, now = Date.now()): AnalysisReport {
  return screenVaultTx(from, tx, { kind: 'other', recipient: tx.to } as Parameters<typeof screenVaultTx>[2], now);
}

export const allChecksPass = (checks: readonly VaultCheck[]) => checks.length > 0 && checks.every((c) => c.ok);

/** Plain-language vault fee text for steps that move no money out (same wording as the website and the extension). */
export const PHONE_NO_FEE: Record<'enroll' | 'revoke' | 'recovery' | 'rotate', string> = {
  enroll: vaultStepFeeText('enroll'),
  revoke: vaultStepFeeText('revoke'),
  recovery: vaultStepFeeText('recovery'),
  rotate: vaultStepFeeText('rotate'),
};
