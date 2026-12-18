/**
 * Vault actions approved FROM THE PHONE (docs/key-lifecycle.md §5, §6, §8). Pure logic: no React Native imports, so the
 * unit tests and the fork test (test/vaultPhone.fork.test.ts) run exactly what the screens run.
 *
 * The phone's device key (ML-DSA-65, sealed in secure storage) signs the vault action; the phone's built-in wallet sends
 * the call and pays only the network fee (auth.fee = 0, maxFee = 0, value = 0). Every builder has a decode-back check list
 * the review shows; any failed check blocks signing. Calldata is identical to the website (apps/web/src/flows/vault.ts
 * buildVaultTransferTx and flows/vaultActions.ts), so the same contract paths are used:
 *  - withdraw: TRANSFER of the amount, then (when charged) a second TRANSFER of the live VAULT_WITHDRAW fee to Omega's
 *    payments fee address (next nonce, sent after the first is confirmed);
 *  - approve a new device: ENROLL_DEVICE from the shared PairingApprover;
 *  - remove a device: REVOKE_DEVICE (the contract refuses to remove the last active device);
 *  - cancel a recovery someone started: CANCEL_RECOVERY;
 *  - recovery from the phone: a new phone key + the recovery kit start initiateRecovery; finalizeRecovery after the wait.
 */
import { decodeFunctionData, encodeFunctionData, getAddress, keccak256, parseAbi, type Hex } from 'viem';
import { hexToBytes } from '@noble/hashes/utils.js';
import {
  buildCancelRecoveryAction,
  buildRecoveryRequest,
  buildVaultAction,
  fromBase64Url,
  mldsaKeygen,
  openContainer,
  possessionDigest,
  ROLE_DEVICE,
  signRecoveryRequest,
  signVaultDigest,
  validateVaultAction,
  vaultAuthDigest,
  verifyVaultDigest,
  wipe,
  VAULT_ACTIONS,
  ZERO32,
  type KdfParams,
  type RecoveryRequest,
  type VaultAction,
  type VaultDomain,
} from '@omega/crypto';
import { omegaFeeLine, type OmegaFeeLine, type ReadClient } from '@omega/chain';
import { analyzeTransaction, type AnalysisReport } from '@omega/security';
import type { Material } from '@omega/domain';
import { createDeviceKey } from './vaultSetup';

export interface BuiltTx {
  chainId: number;
  to: `0x${string}`;
  data: Hex;
  value: bigint;
}

export interface VaultCheck {
  label: string;
  ok: boolean;
  detail: string;
}

export interface KeyProof {
  publicKey: Uint8Array;
  signature: Uint8Array;
}

const ACTION = '(uint8 actionType, bytes32 deviceKeyHash, address asset, uint256 amount, address recipient, address target, bytes32 dataHash, bytes32 extra, uint256 maxFee, address feeRecipient, uint256 nonce, uint64 expiry)';
const AUTH = '(bytes pubkey, bytes signature, uint256 fee)';
const PROOF = '(bytes pubkey, bytes signature)';

export const PHONE_VAULT_ABI = parseAbi([
  `function transfer(${ACTION} a, ${AUTH} auth)`,
  `function enrollDevice(${ACTION} a, ${AUTH} auth, ${PROOF} newDevice)`,
  `function revokeDevice(${ACTION} a, ${AUTH} auth)`,
  `function cancelRecovery(${ACTION} a, ${AUTH} auth)`,
  `function initiateRecovery((bytes32 newDeviceKeyHash, bytes32 challengeHash, uint256 recoveryNonce, uint64 expiry) r, ${PROOF} recovery, ${PROOF} newDevice)`,
  'function finalizeRecovery()',
]);

export const PHONE_VAULT_READ_ABI = parseAbi([
  'function nonce() view returns (uint256)',
  'function recoveryNonce() view returns (uint256)',
  'function recoveryKeyHash() view returns (bytes32)',
  'function recoveryDelay() view returns (uint64)',
  'function deviceEpoch() view returns (uint64)',
  'function activeDeviceCount() view returns (uint32)',
  'function pendingRecovery() view returns (bytes32 newDeviceKeyHash, uint64 executeAfter)',
  'function isDeviceActive(bytes32 keyHash) view returns (bool)',
]);
const FACTORY_READ_ABI = parseAbi(['function isVault(address) view returns (bool)']);

const ZERO_ADDR = '0x0000000000000000000000000000000000000000' as const;
const toHex = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
const lc = (a: string) => a.toLowerCase() as `0x${string}`;
const same = (x?: string | null, y?: string | null) => !!x && !!y && x.toLowerCase() === y.toLowerCase();
export const fpKey = (h: string) => `${h.slice(0, 10)}…${h.slice(-8)}`;

// ---- state ------------------------------------------------------------------------------------------------------------

export interface PhoneVaultState {
  vault: `0x${string}`;
  isOmegaVault: boolean;
  nonce: bigint;
  recoveryNonce: bigint;
  recoveryKeyHash: `0x${string}`;
  recoveryDelay: bigint;
  deviceEpoch: bigint;
  activeDeviceCount: number;
  balance: bigint;
  pending: { newDeviceKeyHash: `0x${string}`; executeAfter: bigint };
  /** Whether the phone's key is active on the vault (only when a key hash was given). */
  phoneActive: boolean | null;
  chainNow: bigint;
  block: bigint;
}

/** Everything the phone vault screens need, read at one block. null when there is no contract at the address. */
export async function readPhoneVaultState(rc: ReadClient, vault: `0x${string}`, opts: { factory?: `0x${string}`; phoneKeyHash?: `0x${string}` } = {}): Promise<PhoneVaultState | null> {
  const b = await rc.client.getBlock();
  const blockNumber = b.number;
  const address = getAddress(vault);
  const code = await rc.client.getCode({ address, blockNumber });
  if (!code || code === '0x') return null;
  const r = (functionName: 'nonce' | 'recoveryNonce' | 'recoveryKeyHash' | 'recoveryDelay' | 'deviceEpoch' | 'activeDeviceCount' | 'pendingRecovery') => rc.client.readContract({ address, abi: PHONE_VAULT_READ_ABI, functionName, blockNumber });
  const [nonce, rn, rk, delay, epoch, count, pending, balance, isVault, active] = await Promise.all([
    r('nonce'),
    r('recoveryNonce'),
    r('recoveryKeyHash'),
    r('recoveryDelay'),
    r('deviceEpoch'),
    r('activeDeviceCount'),
    r('pendingRecovery'),
    rc.client.getBalance({ address, blockNumber }),
    opts.factory ? rc.client.readContract({ address: getAddress(opts.factory), abi: FACTORY_READ_ABI, functionName: 'isVault', args: [address], blockNumber }) : Promise.resolve(false),
    opts.phoneKeyHash ? rc.client.readContract({ address, abi: PHONE_VAULT_READ_ABI, functionName: 'isDeviceActive', args: [opts.phoneKeyHash], blockNumber }) : Promise.resolve(null),
  ]);
  const [pk, after] = pending as readonly [Hex, bigint];
  return {
    vault: lc(vault),
    isOmegaVault: isVault as boolean,
    nonce: nonce as bigint,
    recoveryNonce: rn as bigint,
    recoveryKeyHash: lc(rk as string),
    recoveryDelay: BigInt(delay as bigint),
    deviceEpoch: BigInt(epoch as bigint),
    activeDeviceCount: Number(count),
    balance,
    pending: { newDeviceKeyHash: lc(pk), executeAfter: BigInt(after) },
    phoneActive: active as boolean | null,
    chainNow: b.timestamp,
    block: blockNumber,
  };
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

/** Adapter for session.ts signDigestLocally (the screens): digest of the exact action, signed by the phone's key. */
export function digestSigner(domain: VaultDomain, signDigest: (digest: `0x${string}`) => Promise<KeyProof>): ActionSigner {
  return (action) => signDigest(vaultAuthDigest(domain, action));
}

// ---- encoding helpers ---------------------------------------------------------------------------------------------------

function actionArg(a: VaultAction) {
  return { actionType: a.actionType, deviceKeyHash: a.deviceKeyHash, asset: getAddress(a.asset), amount: a.amount, recipient: getAddress(a.recipient), target: getAddress(a.target), dataHash: a.dataHash, extra: a.extra, maxFee: a.maxFee, feeRecipient: getAddress(a.feeRecipient), nonce: a.nonce, expiry: a.expiry };
}
const authArg = (p: KeyProof) => ({ pubkey: toHex(p.publicKey), signature: toHex(p.signature), fee: 0n });
const proofArg = (p: KeyProof) => ({ pubkey: toHex(p.publicKey), signature: toHex(p.signature) });
type DecodedAction = ReturnType<typeof actionArg>;

function decode(tx: BuiltTx): { functionName: string; args: readonly unknown[] } | null {
  try {
    const d = decodeFunctionData({ abi: PHONE_VAULT_ABI, data: tx.data });
    return { functionName: d.functionName, args: (d.args ?? []) as readonly unknown[] };
  } catch {
    return null;
  }
}

function commonChecks(tx: BuiltTx, vault: `0x${string}`, a: DecodedAction | undefined, auth: { pubkey: Hex; fee: bigint } | undefined, expect: { nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  return [
    { label: 'Calls your vault', ok: same(tx.to, vault), detail: tx.to },
    { label: 'Signed by this phone’s device key', ok: !!a && !!auth && same(a.deviceKeyHash, expect.signerKeyHash) && same(keccak256(auth.pubkey), expect.signerKeyHash), detail: a ? fpKey(a.deviceKeyHash) : 'not decoded' },
    { label: 'Uses the next vault number (nonce)', ok: !!a && a.nonce === expect.nonce, detail: `${a?.nonce ?? '?'}` },
    { label: 'The sender takes nothing from the vault', ok: !!a && !!auth && a.maxFee === 0n && auth.fee === 0n && tx.value === 0n, detail: `max ${a?.maxFee ?? '?'} · fee ${auth?.fee ?? '?'} · value ${tx.value}` },
  ];
}

function sendActionTx(fn: 'transfer' | 'revokeDevice' | 'cancelRecovery', chainId: number, vault: `0x${string}`, action: VaultAction, proof: KeyProof): BuiltTx {
  validateVaultAction(action);
  const data = encodeFunctionData({ abi: PHONE_VAULT_ABI, functionName: fn, args: [actionArg(action), authArg(proof)] });
  return { chainId, to: lc(vault), data, value: 0n };
}

// ---- withdraw (TRANSFER + Omega fee) ------------------------------------------------------------------------------------

export interface PhoneWithdrawInput {
  chainId: number;
  vault: `0x${string}`;
  deviceKeyHash: Hex;
  /** null = native ETH. */
  asset: `0x${string}` | null;
  amount: bigint;
  recipient: `0x${string}`;
  nonce: bigint;
  expiry: bigint;
}

export interface PhoneWithdrawPlan {
  actions: VaultAction[];
  omegaFee: OmegaFeeLine;
  lines: { label: string; value: string }[];
}

function transferAction(i: PhoneWithdrawInput, amount: bigint, recipient: `0x${string}`, nonce: bigint): VaultAction {
  return { actionType: VAULT_ACTIONS.TRANSFER, deviceKeyHash: i.deviceKeyHash, asset: (i.asset ? getAddress(i.asset) : ZERO_ADDR) as Hex, amount, recipient: getAddress(recipient) as Hex, target: ZERO_ADDR, dataHash: ZERO32, extra: ZERO32, maxFee: 0n, feeRecipient: ZERO_ADDR, nonce, expiry: i.expiry };
}

/** Same plan as the website: the withdrawal, then the live VAULT_WITHDRAW fee to Omega's payments fee address. */
export function planPhoneWithdraw(i: PhoneWithdrawInput, fee: { bps: number; deployed: boolean; sink?: `0x${string}` }, format: (v: bigint) => string = (v) => `${v} base units`): PhoneWithdrawPlan {
  if (i.amount <= 0n) throw new Error('Type an amount above 0.');
  if (same(i.recipient, i.vault)) throw new Error('The vault cannot send to itself.');
  const line = omegaFeeLine({ product: 'VAULT_WITHDRAW', amount: i.amount, bps: fee.bps, deployed: fee.deployed && !!fee.sink, format });
  const actions = [transferAction(i, i.amount, i.recipient, i.nonce)];
  if (line.charged && fee.sink) actions.push(transferAction(i, line.fee, fee.sink, i.nonce + 1n));
  for (const a of actions) validateVaultAction(a);
  return {
    actions,
    omegaFee: line,
    lines: [
      { label: 'Omega fee', value: line.text },
      { label: 'Signature 1', value: `Withdraw ${format(i.amount)} to ${getAddress(i.recipient)}` },
      ...(actions.length > 1 ? [{ label: 'Signature 2', value: `Omega fee ${format(line.fee)} to Omega's fee address ${getAddress(fee.sink!)}, sent right after` }] : []),
    ],
  };
}

export function buildPhoneTransferTx(chainId: number, vault: `0x${string}`, action: VaultAction, proof: KeyProof): BuiltTx {
  if (action.actionType !== VAULT_ACTIONS.TRANSFER) throw new Error('only TRANSFER actions are sent here');
  return sendActionTx('transfer', chainId, vault, action, proof);
}

export function checkPhoneTransferTx(tx: BuiltTx, vault: `0x${string}`, expect: { amount: bigint; recipient: `0x${string}`; asset: `0x${string}` | null; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'transfer';
  const a = ok ? (d!.args[0] as DecodedAction) : undefined;
  const auth = ok ? (d!.args[1] as { pubkey: Hex; fee: bigint }) : undefined;
  return [
    ...commonChecks(tx, vault, a, auth, expect),
    { label: 'Sends exactly the amount shown', ok: !!a && a.actionType === VAULT_ACTIONS.TRANSFER && a.amount === expect.amount, detail: `${a?.amount ?? '?'} base units` },
    { label: 'Goes to the address shown', ok: !!a && same(a.recipient, expect.recipient), detail: a?.recipient ?? 'not decoded' },
    { label: 'Same asset', ok: !!a && same(a.asset, expect.asset ?? ZERO_ADDR), detail: a?.asset ?? 'not decoded' },
  ];
}

// ---- ENROLL_DEVICE (approve a new device from the phone) ---------------------------------------------------------------

export function buildPhoneEnrollTx(chainId: number, vault: `0x${string}`, action: VaultAction, approver: KeyProof, newDevice: { publicKey: Uint8Array; possessionSignature: Uint8Array }): BuiltTx {
  validateVaultAction(action);
  if (action.actionType !== VAULT_ACTIONS.ENROLL_DEVICE) throw new Error('only ENROLL_DEVICE actions are sent here');
  if (!same(keccak256(newDevice.publicKey), action.dataHash)) throw new Error('the new device key does not match the approved key');
  const data = encodeFunctionData({ abi: PHONE_VAULT_ABI, functionName: 'enrollDevice', args: [actionArg(action), authArg(approver), { pubkey: toHex(newDevice.publicKey), signature: toHex(newDevice.possessionSignature) }] });
  return { chainId, to: lc(vault), data, value: 0n };
}

export function checkPhoneEnrollTx(tx: BuiltTx, vault: `0x${string}`, expect: { newKeyHash: Hex; challengeHash: Hex; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'enrollDevice';
  const a = ok ? (d!.args[0] as DecodedAction) : undefined;
  const auth = ok ? (d!.args[1] as { pubkey: Hex; fee: bigint }) : undefined;
  const nd = ok ? (d!.args[2] as { pubkey: Hex }) : undefined;
  return [
    ...commonChecks(tx, vault, a, auth, expect),
    { label: 'Adds exactly the device whose code you compared', ok: !!a && !!nd && a.actionType === VAULT_ACTIONS.ENROLL_DEVICE && same(a.dataHash, expect.newKeyHash) && same(keccak256(nd.pubkey), expect.newKeyHash), detail: fpKey(expect.newKeyHash) },
    { label: 'Bound to this linking session', ok: !!a && same(a.extra, expect.challengeHash), detail: `${expect.challengeHash.slice(0, 10)}…` },
  ];
}

// ---- REVOKE_DEVICE --------------------------------------------------------------------------------------------------------

export function buildPhoneRevokeAction(i: { deviceKeyHash: Hex; revokeKeyHash: Hex; nonce: bigint; expiry: bigint }): VaultAction {
  return buildVaultAction('REVOKE_DEVICE', { deviceKeyHash: i.deviceKeyHash, dataHash: lc(i.revokeKeyHash), nonce: i.nonce, expiry: i.expiry });
}

/** Refuses before signing what the contract would refuse: the last active device, or a key that is not active. */
export function revokeBlocker(state: Pick<PhoneVaultState, 'activeDeviceCount'>, targetActive: boolean): string | null {
  if (!targetActive) return 'This key is not active on the vault, so there is nothing to remove.';
  if (state.activeDeviceCount <= 1) return 'This is the vault’s only active device. Add another device first, or use your recovery kit.';
  return null;
}

export function buildPhoneRevokeTx(chainId: number, vault: `0x${string}`, action: VaultAction, proof: KeyProof): BuiltTx {
  if (action.actionType !== VAULT_ACTIONS.REVOKE_DEVICE) throw new Error('only REVOKE_DEVICE actions are sent here');
  return sendActionTx('revokeDevice', chainId, vault, action, proof);
}

export function checkPhoneRevokeTx(tx: BuiltTx, vault: `0x${string}`, expect: { revokeKeyHash: Hex; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'revokeDevice';
  const a = ok ? (d!.args[0] as DecodedAction) : undefined;
  const auth = ok ? (d!.args[1] as { pubkey: Hex; fee: bigint }) : undefined;
  return [
    ...commonChecks(tx, vault, a, auth, expect),
    { label: 'Removes exactly the device shown', ok: !!a && a.actionType === VAULT_ACTIONS.REVOKE_DEVICE && same(a.dataHash, expect.revokeKeyHash), detail: fpKey(expect.revokeKeyHash) },
    { label: 'Moves no money', ok: !!a && a.amount === 0n && same(a.asset, ZERO_ADDR) && same(a.recipient, ZERO_ADDR), detail: a ? `${a.amount}` : 'not decoded' },
  ];
}

// ---- CANCEL_RECOVERY ------------------------------------------------------------------------------------------------------

export function buildPhoneCancelRecoveryAction(i: { deviceKeyHash: Hex; pendingNewDeviceKeyHash: Hex; nonce: bigint; expiry: bigint }): VaultAction {
  return buildCancelRecoveryAction(i);
}

export function buildPhoneCancelRecoveryTx(chainId: number, vault: `0x${string}`, action: VaultAction, proof: KeyProof): BuiltTx {
  if (action.actionType !== VAULT_ACTIONS.CANCEL_RECOVERY) throw new Error('only CANCEL_RECOVERY actions are sent here');
  return sendActionTx('cancelRecovery', chainId, vault, action, proof);
}

export function checkPhoneCancelRecoveryTx(tx: BuiltTx, vault: `0x${string}`, expect: { pendingKeyHash: Hex; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'cancelRecovery';
  const a = ok ? (d!.args[0] as DecodedAction) : undefined;
  const auth = ok ? (d!.args[1] as { pubkey: Hex; fee: bigint }) : undefined;
  return [...commonChecks(tx, vault, a, auth, expect), { label: 'Cancels exactly the waiting recovery', ok: !!a && a.actionType === VAULT_ACTIONS.CANCEL_RECOVERY && same(a.dataHash, expect.pendingKeyHash), detail: fpKey(expect.pendingKeyHash) }];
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

/**
 * Starts a recovery on the phone: a fresh phone device key (its own CSPRNG draw), its proof of possession over a fresh
 * challenge, and the kit's signature over OmegaVaultRecovery for the vault's current recovery number. The kit is opened
 * only inside signRecoveryRequest and wiped. Throws on a kit for another vault or a recovery already waiting.
 */
export function startPhoneRecovery(i: { chainId: number; state: PhoneVaultState; kit: Uint8Array; kitPassphrase: string; devicePassphrase: string; deviceKdf?: KdfParams; allowWeakKdf?: boolean }): PhoneRecoveryStart {
  const st = i.state;
  if (st.pending.executeAfter !== 0n) throw new Error('A recovery for this vault is already waiting. Wait for it, or cancel it from a device you still have.');
  const domain = { chainId: i.chainId, vault: st.vault };
  const dk = createDeviceKey({ passphrase: i.devicePassphrase, chainId: i.chainId, ...(i.deviceKdf ? { kdf: i.deviceKdf } : {}), ...(i.allowWeakKdf ? { allowWeakKdf: true } : {}) });
  const request = buildRecoveryRequest({ newDeviceKeyHash: dk.keyHash, recoveryNonce: st.recoveryNonce, nowSeconds: st.chainNow });
  // Proof of possession by the new phone key (role 1).
  const { seed } = openContainer(dk.container, i.devicePassphrase, { role: ROLE_DEVICE, ...(i.allowWeakKdf ? { allowBelowPolicy: true } : {}) });
  let sk: Uint8Array | undefined;
  let pop: Uint8Array;
  try {
    const kp = mldsaKeygen(seed);
    sk = kp.secretKey;
    const d = hexToBytes(possessionDigest(domain, 1, dk.keyHash, request.challengeHash).slice(2));
    pop = signVaultDigest(sk, d);
    if (!verifyVaultDigest(kp.publicKey, d, pop)) throw new Error('local verification failed');
  } finally {
    wipe(seed, sk);
  }
  const rs = signRecoveryRequest(i.kit, i.kitPassphrase, domain, st.recoveryKeyHash, request);
  const tx = buildPhoneInitiateRecoveryTx(i.chainId, st.vault, request, rs, { publicKey: dk.publicKey, signature: pop });
  const checks = checkPhoneInitiateRecoveryTx(tx, st.vault, { recoveryKeyHash: st.recoveryKeyHash, newKeyHash: dk.keyHash, recoveryNonce: st.recoveryNonce, chainNow: st.chainNow });
  return { tx, checks, request, device: { container: dk.container, keyHash: dk.keyHash, publicKey: dk.publicKey } };
}

export function buildPhoneInitiateRecoveryTx(chainId: number, vault: `0x${string}`, request: RecoveryRequest, recovery: KeyProof, newDevice: KeyProof): BuiltTx {
  if (!same(keccak256(newDevice.publicKey), request.newDeviceKeyHash)) throw new Error('the new device key does not match the request');
  const data = encodeFunctionData({ abi: PHONE_VAULT_ABI, functionName: 'initiateRecovery', args: [{ newDeviceKeyHash: request.newDeviceKeyHash, challengeHash: request.challengeHash, recoveryNonce: request.recoveryNonce, expiry: request.expiry }, proofArg(recovery), proofArg(newDevice)] });
  return { chainId, to: lc(vault), data, value: 0n };
}

export function checkPhoneInitiateRecoveryTx(tx: BuiltTx, vault: `0x${string}`, expect: { recoveryKeyHash: Hex; newKeyHash: Hex; recoveryNonce: bigint; chainNow: bigint }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'initiateRecovery';
  const r = ok ? (d!.args[0] as { newDeviceKeyHash: Hex; recoveryNonce: bigint; expiry: bigint }) : undefined;
  const rec = ok ? (d!.args[1] as { pubkey: Hex }) : undefined;
  const nd = ok ? (d!.args[2] as { pubkey: Hex }) : undefined;
  return [
    { label: 'Calls your vault', ok: same(tx.to, vault), detail: tx.to },
    { label: 'Signed by this vault’s recovery key', ok: !!rec && same(keccak256(rec.pubkey), expect.recoveryKeyHash), detail: fpKey(expect.recoveryKeyHash) },
    { label: 'Hands the vault to the new key made on this phone', ok: !!r && !!nd && same(r.newDeviceKeyHash, expect.newKeyHash) && same(keccak256(nd.pubkey), expect.newKeyHash), detail: fpKey(expect.newKeyHash) },
    { label: 'Uses the vault’s current recovery number', ok: !!r && r.recoveryNonce === expect.recoveryNonce, detail: `${r?.recoveryNonce ?? '?'}` },
    { label: 'Expires within 1 hour', ok: !!r && r.expiry > expect.chainNow && r.expiry <= expect.chainNow + 3600n, detail: `${r?.expiry ?? '?'}` },
    { label: 'Sends no money', ok: tx.value === 0n, detail: `${tx.value}` },
  ];
}

export function buildPhoneFinalizeRecoveryTx(chainId: number, vault: `0x${string}`): BuiltTx {
  return { chainId, to: lc(vault), data: encodeFunctionData({ abi: PHONE_VAULT_ABI, functionName: 'finalizeRecovery' }), value: 0n };
}

export function checkPhoneFinalizeRecoveryTx(tx: BuiltTx, vault: `0x${string}`, state: Pick<PhoneVaultState, 'pending' | 'chainNow'>): VaultCheck[] {
  const d = decode(tx);
  return [
    { label: 'Calls your vault', ok: same(tx.to, vault), detail: tx.to },
    { label: 'Only finishes the recovery (no other call)', ok: d?.functionName === 'finalizeRecovery' && tx.data.length === 10, detail: tx.data },
    { label: 'The waiting time is over', ok: state.pending.executeAfter !== 0n && state.chainNow >= state.pending.executeAfter, detail: `${state.pending.executeAfter}` },
    { label: 'Sends no money', ok: tx.value === 0n, detail: `${tx.value}` },
  ];
}

// ---- review material and screening ---------------------------------------------------------------------------------------

export function phoneTxMaterial(from: `0x${string}`, tx: BuiltTx, recipient?: `0x${string}`): Material {
  return { chainId: tx.chainId, from: lc(from), to: tx.to, assetId: `${tx.chainId}:native`, amountRaw: tx.value.toString(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data), ...(recipient ? { recipient: lc(recipient) } : {}) } as Material;
}

/** The local transaction analyzer (the same screening every Omega review runs). Nothing leaves the phone. */
export function screenPhoneVaultTx(from: `0x${string}`, tx: BuiltTx, now = Date.now()): AnalysisReport {
  return analyzeTransaction({ from, to: tx.to, data: tx.data, value: tx.value }, { chainId: tx.chainId, now, intent: { kind: 'other', recipient: tx.to } } as Parameters<typeof analyzeTransaction>[1]);
}

export const allChecksPass = (checks: readonly VaultCheck[]) => checks.length > 0 && checks.every((c) => c.ok);

/** Plain-language vault fee text for steps that move no money out (same wording as the website). */
export const PHONE_NO_FEE: Record<'enroll' | 'revoke' | 'recovery', string> = {
  enroll: 'None (adding a device has no Omega fee)',
  revoke: 'None (removing a device has no Omega fee)',
  recovery: 'None (recovery has no Omega fee)',
};
