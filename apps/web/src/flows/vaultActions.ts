/**
 * Vault actions beyond plain withdrawals (docs/key-lifecycle.md §5, §6, §8; docs/protected-liquidity.md):
 *  - ENROLL_DEVICE (type 4): link a second device after QR pairing; signed by an existing device key.
 *  - Timelocked recovery: initiateRecovery (recovery kit + new device proof), CANCEL_RECOVERY (type 7, signed by any
 *    active device), finalizeRecovery (anyone, after the delay).
 *  - Protected liquidity: move a Uniswap v3 position NFT into the vault (safeTransferFrom from the wallet), LP_WITHDRAW
 *    (type 10: remove liquidity / collect / burn on exact signed terms) and TRANSFER_NFT (type 9: move the position out).
 *
 * Every builder has a matching check that decodes the built calldata again and compares it with what the review shows;
 * any mismatch blocks signing in TxFlow. The connected wallet only pays the network fee: auth.fee is always 0, maxFee 0.
 */
import { decodeFunctionData, encodeFunctionData, getAddress, keccak256, parseAbi, type Hex } from 'viem';
import { OMEGA_DEPLOYMENTS } from '@omega/chain';
import {
  buildVaultAction,
  MAX_RECOVERY_DELAY,
  MIN_RECOVERY_DELAY,
  lpTermsHash,
  validateLpTerms,
  validateVaultAction,
  VAULT_ACTIONS,
  type LpWithdrawTerms,
  type RecoveryRequest,
  type VaultAction,
} from '@omega/crypto';
import { analyzeTransaction, type AnalysisReport } from '@omega/security';
import type { ReadClient } from '@omega/chain';
import type { BuiltTx } from './swap.ts';

const ACTION = '(uint8 actionType, bytes32 deviceKeyHash, address asset, uint256 amount, address recipient, address target, bytes32 dataHash, bytes32 extra, uint256 maxFee, address feeRecipient, uint256 nonce, uint64 expiry)';
const AUTH = '(bytes pubkey, bytes signature, uint256 fee)';
const PROOF = '(bytes pubkey, bytes signature)';

export const VAULT_ADMIN_ABI = parseAbi([
  `function enrollDevice(${ACTION} a, ${AUTH} auth, ${PROOF} newDevice)`,
  `function cancelRecovery(${ACTION} a, ${AUTH} auth)`,
  `function initiateRecovery((bytes32 newDeviceKeyHash, bytes32 challengeHash, uint256 recoveryNonce, uint64 expiry) r, ${PROOF} recovery, ${PROOF} newDevice)`,
  'function finalizeRecovery()',
  `function withdrawLiquidity(${ACTION} a, ${AUTH} auth, (uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline, uint128 amount0Max, uint128 amount1Max, bool burn) p) returns (uint256 amount0, uint256 amount1)`,
  `function transferNft(${ACTION} a, ${AUTH} auth)`,
  `function revokeDevice(${ACTION} a, ${AUTH} auth)`,
  `function rotateRecovery(${ACTION} a, ${AUTH} auth, ${PROOF} newRecovery)`,
]);

/** Device events of an OmegaVault (the constructor emits DeviceEnrolled for the first device). */
export const VAULT_DEVICE_EVENTS = parseAbi([
  'event DeviceEnrolled(bytes32 indexed keyHash, bytes32 challengeHash, uint64 epoch)',
  'event DeviceRevoked(bytes32 indexed keyHash)',
  'event RecoveryKeyRotated(bytes32 indexed newRecoveryKeyHash, uint64 newDelay)',
]);

export const VAULT_READ_ABI = parseAbi([
  'function nonce() view returns (uint256)',
  'function recoveryNonce() view returns (uint256)',
  'function recoveryKeyHash() view returns (bytes32)',
  'function recoveryDelay() view returns (uint64)',
  'function deviceEpoch() view returns (uint64)',
  'function activeDeviceCount() view returns (uint32)',
  'function pendingRecovery() view returns (bytes32 newDeviceKeyHash, uint64 executeAfter)',
  'function isDeviceActive(bytes32 keyHash) view returns (bool)',
  'function factory() view returns (address)',
  'function deviceInfo(bytes32 keyHash) view returns (uint8 status, uint64 epoch)',
]);

export const FACTORY_READ_ABI = parseAbi(['function isVault(address) view returns (bool)']);

export const NPM_ABI = parseAbi([
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
  'function safeTransferFrom(address from, address to, uint256 tokenId)',
  'function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline) params) payable returns (uint256 amount0, uint256 amount1)',
]);

const ZERO_ADDR = '0x0000000000000000000000000000000000000000' as const;
const toHex = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
const lc = (a: string) => a.toLowerCase() as `0x${string}`;
const same = (x?: string | null, y?: string | null) => !!x && !!y && x.toLowerCase() === y.toLowerCase();

export interface VaultCheck {
  label: string;
  ok: boolean;
  detail: string;
}

export interface KeyProof {
  publicKey: Uint8Array;
  signature: Uint8Array;
}

function actionArg(a: VaultAction) {
  return { actionType: a.actionType, deviceKeyHash: a.deviceKeyHash, asset: getAddress(a.asset), amount: a.amount, recipient: getAddress(a.recipient), target: getAddress(a.target), dataHash: a.dataHash, extra: a.extra, maxFee: a.maxFee, feeRecipient: getAddress(a.feeRecipient), nonce: a.nonce, expiry: a.expiry };
}
const authArg = (p: KeyProof) => ({ pubkey: toHex(p.publicKey), signature: toHex(p.signature), fee: 0n });
const proofArg = (p: KeyProof) => ({ pubkey: toHex(p.publicKey), signature: toHex(p.signature) });

type DecodedAction = ReturnType<typeof actionArg>;
function decode(tx: BuiltTx): { functionName: string; args: readonly unknown[] } | null {
  try {
    const d = decodeFunctionData({ abi: VAULT_ADMIN_ABI, data: tx.data });
    return { functionName: d.functionName, args: (d.args ?? []) as readonly unknown[] };
  } catch {
    return null;
  }
}

/** Checks every vault-action call shares: the target, nothing paid by the vault to the sender, the signer, the nonce. */
function commonChecks(tx: BuiltTx, vault: `0x${string}`, a: DecodedAction | undefined, auth: { pubkey: Hex; fee: bigint } | undefined, expect: { nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  return [
    { label: 'Calls your vault', ok: same(tx.to, vault), detail: tx.to },
    { label: 'Signed by your device key', ok: !!a && !!auth && same(a.deviceKeyHash, expect.signerKeyHash) && same(keccak256(auth.pubkey), expect.signerKeyHash), detail: a ? `${a.deviceKeyHash.slice(0, 10)}…` : 'not decoded' },
    { label: 'Uses the next vault nonce', ok: !!a && a.nonce === expect.nonce, detail: `${a?.nonce ?? '?'}` },
    { label: 'The sender takes nothing from the vault', ok: !!a && !!auth && a.maxFee === 0n && auth.fee === 0n && tx.value === 0n, detail: `max ${a?.maxFee ?? '?'} · fee ${auth?.fee ?? '?'} · value ${tx.value}` },
  ];
}

// ---- ENROLL_DEVICE ---------------------------------------------------------------------------------------------

export function buildEnrollDeviceTx(chainId: number, vault: `0x${string}`, action: VaultAction, approver: KeyProof, newDevice: { publicKey: Uint8Array; possessionSignature: Uint8Array }): BuiltTx {
  validateVaultAction(action);
  if (action.actionType !== VAULT_ACTIONS.ENROLL_DEVICE) throw new Error('only ENROLL_DEVICE actions are sent here');
  if (!same(keccak256(newDevice.publicKey), action.dataHash)) throw new Error('the new device key does not match the approved key');
  const data = encodeFunctionData({ abi: VAULT_ADMIN_ABI, functionName: 'enrollDevice', args: [actionArg(action), authArg(approver), { pubkey: toHex(newDevice.publicKey), signature: toHex(newDevice.possessionSignature) }] });
  return { chainId, to: lc(vault), data, value: 0n };
}

export function checkEnrollDeviceTx(tx: BuiltTx, vault: `0x${string}`, expect: { newKeyHash: Hex; challengeHash: Hex; nonce: bigint; approverKeyHash: Hex }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'enrollDevice';
  const a = ok ? (d!.args[0] as DecodedAction) : undefined;
  const auth = ok ? (d!.args[1] as { pubkey: Hex; fee: bigint }) : undefined;
  const nd = ok ? (d!.args[2] as { pubkey: Hex }) : undefined;
  return [
    ...commonChecks(tx, vault, a, auth, { nonce: expect.nonce, signerKeyHash: expect.approverKeyHash }),
    { label: 'Adds exactly the device whose code you compared', ok: !!a && !!nd && a.actionType === VAULT_ACTIONS.ENROLL_DEVICE && same(a.dataHash, expect.newKeyHash) && same(keccak256(nd.pubkey), expect.newKeyHash), detail: `${expect.newKeyHash.slice(0, 10)}…${expect.newKeyHash.slice(-8)}` },
    { label: 'Bound to this linking session', ok: !!a && same(a.extra, expect.challengeHash), detail: `${expect.challengeHash.slice(0, 10)}…` },
  ];
}

// ---- recovery ------------------------------------------------------------------------------------------------------

export interface RecoveryState {
  vault: `0x${string}`;
  isOmegaVault: boolean;
  /** The factory (of those asked) that made this vault; null when none did. */
  madeBy: `0x${string}` | null;
  nonce: bigint;
  recoveryNonce: bigint;
  recoveryKeyHash: `0x${string}`;
  recoveryDelay: bigint;
  deviceEpoch: bigint;
  activeDeviceCount: number;
  pending: { newDeviceKeyHash: `0x${string}`; executeAfter: bigint };
  /** Block timestamp of the block read (the vault's own clock). */
  chainNow: bigint;
  block: bigint;
}

/** Reads everything the recovery screens need, at one block. Returns null when there is no contract at the address. */
export async function readRecoveryState(rc: ReadClient, vault: `0x${string}`, factory?: `0x${string}` | readonly `0x${string}`[]): Promise<RecoveryState | null> {
  const factories = factory === undefined ? [] : typeof factory === 'string' ? [factory] : [...factory];
  const b = await rc.client.getBlock();
  const blockNumber = b.number;
  const address = getAddress(vault);
  const code = await rc.client.getCode({ address, blockNumber });
  if (!code || code === '0x') return null;
  const r = (functionName: 'nonce' | 'recoveryNonce' | 'recoveryKeyHash' | 'recoveryDelay' | 'deviceEpoch' | 'activeDeviceCount' | 'pendingRecovery') => rc.client.readContract({ address, abi: VAULT_READ_ABI, functionName, blockNumber });
  const [nonce, rn, rk, delay, epoch, count, pending, isVault] = await Promise.all([
    r('nonce'),
    r('recoveryNonce'),
    r('recoveryKeyHash'),
    r('recoveryDelay'),
    r('deviceEpoch'),
    r('activeDeviceCount'),
    r('pendingRecovery'),
    // Genuine when any known factory made it (the first factory's vaults stay valid next to vaultFactoryV2).
    Promise.all(factories.map((f) => rc.client.readContract({ address: getAddress(f), abi: FACTORY_READ_ABI, functionName: 'isVault', args: [address], blockNumber }))).then((xs) => factories.find((_, j) => xs[j]) ?? null),
  ]);
  const [pk, after] = pending as readonly [Hex, bigint];
  return {
    vault: lc(vault),
    isOmegaVault: isVault !== null,
    madeBy: isVault === null ? null : (isVault.toLowerCase() as `0x${string}`),
    nonce: nonce as bigint,
    recoveryNonce: rn as bigint,
    recoveryKeyHash: lc(rk as string),
    recoveryDelay: BigInt(delay as bigint),
    deviceEpoch: BigInt(epoch as bigint),
    activeDeviceCount: Number(count),
    pending: { newDeviceKeyHash: lc(pk), executeAfter: BigInt(after) },
    chainNow: b.timestamp,
    block: blockNumber,
  };
}

export async function isDeviceActiveOnChain(rc: ReadClient, vault: `0x${string}`, keyHash: Hex): Promise<boolean> {
  return rc.client.readContract({ address: getAddress(vault), abi: VAULT_READ_ABI, functionName: 'isDeviceActive', args: [keyHash] });
}

export function buildInitiateRecoveryTx(chainId: number, vault: `0x${string}`, request: RecoveryRequest, recovery: KeyProof, newDevice: KeyProof): BuiltTx {
  if (!same(keccak256(newDevice.publicKey), request.newDeviceKeyHash)) throw new Error('the new device key does not match the request');
  const data = encodeFunctionData({
    abi: VAULT_ADMIN_ABI,
    functionName: 'initiateRecovery',
    args: [{ newDeviceKeyHash: request.newDeviceKeyHash, challengeHash: request.challengeHash, recoveryNonce: request.recoveryNonce, expiry: request.expiry }, proofArg(recovery), proofArg(newDevice)],
  });
  return { chainId, to: lc(vault), data, value: 0n };
}

export function checkInitiateRecoveryTx(tx: BuiltTx, vault: `0x${string}`, expect: { recoveryKeyHash: Hex; newKeyHash: Hex; recoveryNonce: bigint; chainNow: bigint }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'initiateRecovery';
  const r = ok ? (d!.args[0] as { newDeviceKeyHash: Hex; challengeHash: Hex; recoveryNonce: bigint; expiry: bigint }) : undefined;
  const rec = ok ? (d!.args[1] as { pubkey: Hex }) : undefined;
  const nd = ok ? (d!.args[2] as { pubkey: Hex }) : undefined;
  return [
    { label: 'Calls your vault', ok: same(tx.to, vault), detail: tx.to },
    { label: 'Signed by this vault’s recovery key', ok: !!rec && same(keccak256(rec.pubkey), expect.recoveryKeyHash), detail: `${expect.recoveryKeyHash.slice(0, 10)}…` },
    { label: 'Hands the vault to the new key made in this browser', ok: !!r && !!nd && same(r.newDeviceKeyHash, expect.newKeyHash) && same(keccak256(nd.pubkey), expect.newKeyHash), detail: `${expect.newKeyHash.slice(0, 10)}…${expect.newKeyHash.slice(-8)}` },
    { label: 'Uses the vault’s current recovery number', ok: !!r && r.recoveryNonce === expect.recoveryNonce, detail: `${r?.recoveryNonce ?? '?'}` },
    { label: 'Expires within 1 hour', ok: !!r && r.expiry > expect.chainNow && r.expiry <= expect.chainNow + 3600n, detail: `${r?.expiry ?? '?'}` },
    { label: 'Sends no money', ok: tx.value === 0n, detail: `${tx.value}` },
  ];
}

export function buildCancelRecoveryTx(chainId: number, vault: `0x${string}`, action: VaultAction, approver: KeyProof): BuiltTx {
  validateVaultAction(action);
  if (action.actionType !== VAULT_ACTIONS.CANCEL_RECOVERY) throw new Error('only CANCEL_RECOVERY actions are sent here');
  const data = encodeFunctionData({ abi: VAULT_ADMIN_ABI, functionName: 'cancelRecovery', args: [actionArg(action), authArg(approver)] });
  return { chainId, to: lc(vault), data, value: 0n };
}

export function checkCancelRecoveryTx(tx: BuiltTx, vault: `0x${string}`, expect: { pendingKeyHash: Hex; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'cancelRecovery';
  const a = ok ? (d!.args[0] as DecodedAction) : undefined;
  const auth = ok ? (d!.args[1] as { pubkey: Hex; fee: bigint }) : undefined;
  return [
    ...commonChecks(tx, vault, a, auth, { nonce: expect.nonce, signerKeyHash: expect.signerKeyHash }),
    { label: 'Cancels exactly the pending recovery', ok: !!a && a.actionType === VAULT_ACTIONS.CANCEL_RECOVERY && same(a.dataHash, expect.pendingKeyHash), detail: `${expect.pendingKeyHash.slice(0, 10)}…` },
  ];
}

export function buildFinalizeRecoveryTx(chainId: number, vault: `0x${string}`): BuiltTx {
  return { chainId, to: lc(vault), data: encodeFunctionData({ abi: VAULT_ADMIN_ABI, functionName: 'finalizeRecovery' }), value: 0n };
}

export function checkFinalizeRecoveryTx(tx: BuiltTx, vault: `0x${string}`, state: Pick<RecoveryState, 'pending' | 'chainNow'>): VaultCheck[] {
  const d = decode(tx);
  return [
    { label: 'Calls your vault', ok: same(tx.to, vault), detail: tx.to },
    { label: 'Only finishes the recovery (no other call)', ok: d?.functionName === 'finalizeRecovery' && tx.data.length === 10, detail: tx.data },
    { label: 'The waiting time is over', ok: state.pending.executeAfter !== 0n && state.chainNow >= state.pending.executeAfter, detail: `${state.pending.executeAfter}` },
    { label: 'Sends no money', ok: tx.value === 0n, detail: `${tx.value}` },
  ];
}

// ---- devices: list, REVOKE_DEVICE ----------------------------------------------------------------------------------

export type DeviceStatus = 'active' | 'removed' | 'replaced_by_recovery';

export interface VaultDevice {
  keyHash: `0x${string}`;
  /** Block of the DeviceEnrolled event. */
  addedAtBlock: bigint;
  epoch: bigint;
  status: DeviceStatus;
}

export interface VaultDevices {
  devices: VaultDevice[];
  activeDeviceCount: number;
  nonce: bigint;
  deviceEpoch: bigint;
  chainNow: bigint;
  block: bigint;
}

/** getLogs on the public 4663 RPC accepts at most 10,000,000 blocks per request; stay well below. */
export const LOG_RANGE = 5_000_000n;

/**
 * First block to search for a vault's device events: the block that created the vault factory (from the deployments
 * file), so the search never starts before any Omega vault could exist. Falls back to `head − LOG_RANGE` when unknown.
 */
export function deviceLogStart(chainId: number, factory: `0x${string}` | undefined, head: bigint): bigint {
  const f = OMEGA_DEPLOYMENTS[chainId];
  const tx = factory ? f?.transactions.find((t) => same(t.contractAddress, factory)) : undefined;
  if (tx) return BigInt(tx.block);
  // A factory deployed by an add-on (vaultFactoryV2) is not in the core transactions: start at the first factory's
  // block, a safe lower bound for every vault on the chain.
  const first = factory && f?.contracts.vaultFactory ? f.transactions.find((t) => same(t.contractAddress, f.contracts.vaultFactory as `0x${string}`)) : undefined;
  if (first) return BigInt(first.block);
  if (chainId === 31337) return 0n;
  return head > LOG_RANGE ? head - LOG_RANGE : 0n;
}

/** Splits [from, to] into getLogs-sized ranges. */
export function logRanges(from: bigint, to: bigint, size = LOG_RANGE): [bigint, bigint][] {
  if (size <= 0n) throw new Error('range size must be positive');
  const out: [bigint, bigint][] = [];
  for (let a = from; a <= to; a += size) out.push([a, a + size - 1n < to ? a + size - 1n : to]);
  return out;
}

/**
 * Every device key a vault ever had, from its own events (the vault has no list view), with the status read from the
 * contract at one block: `active` (isDeviceActive), `removed` (REVOKE_DEVICE) or `replaced_by_recovery` (an older
 * epoch after a finished recovery). Nothing is trusted from the logs alone: the status always comes from deviceInfo.
 */
export async function readVaultDevices(rc: ReadClient, vault: `0x${string}`, fromBlock: bigint): Promise<VaultDevices> {
  const b = await rc.client.getBlock({ blockTag: 'latest' });
  const head = b.number;
  const address = getAddress(vault);
  const seen = new Map<string, { block: bigint }>();
  for (const [from, to] of logRanges(fromBlock > head ? head : fromBlock, head)) {
    const logs = await rc.client.getLogs({ address, event: VAULT_DEVICE_EVENTS[0], fromBlock: from, toBlock: to });
    for (const l of logs) {
      const k = (l.args.keyHash as string | undefined)?.toLowerCase();
      if (k && !seen.has(k)) seen.set(k, { block: l.blockNumber ?? 0n });
    }
  }
  const r = (functionName: 'activeDeviceCount' | 'nonce' | 'deviceEpoch') => rc.client.readContract({ address, abi: VAULT_READ_ABI, functionName, blockNumber: head });
  const [count, nonce, epoch] = await Promise.all([r('activeDeviceCount'), r('nonce'), r('deviceEpoch')]);
  const devices = await Promise.all(
    [...seen.entries()].map(async ([k, v]) => {
      const [status, ep] = await rc.client.readContract({ address, abi: VAULT_READ_ABI, functionName: 'deviceInfo', args: [k as Hex], blockNumber: head });
      const active = status === 1 && BigInt(ep) === BigInt(epoch as bigint);
      const st: DeviceStatus = active ? 'active' : status === 2 ? 'removed' : 'replaced_by_recovery';
      return { keyHash: k as `0x${string}`, addedAtBlock: v.block, epoch: BigInt(ep), status: st };
    }),
  );
  devices.sort((x, y) => (x.status === y.status ? Number(x.addedAtBlock - y.addedAtBlock) : x.status === 'active' ? -1 : y.status === 'active' ? 1 : 0));
  return { devices, activeDeviceCount: Number(count), nonce: nonce as bigint, deviceEpoch: BigInt(epoch as bigint), chainNow: b.timestamp, block: head };
}

/** Why a device cannot be removed right now, or null when it can. Mirrors the vault's own checks. */
export function revokeBlocker(target: Pick<VaultDevice, 'status'> | undefined, activeDeviceCount: number, signerActive: boolean): string | null {
  if (!signerActive) return 'This browser’s key is not active on the vault, so it cannot approve this.';
  if (!target || target.status !== 'active') return 'This device is not active on the vault.';
  if (activeDeviceCount <= 1) return 'This is the vault’s only device. Add another device first, or use recovery to replace it.';
  return null;
}

export function buildRevokeDeviceAction(i: { deviceKeyHash: Hex; revokeKeyHash: Hex; nonce: bigint; expiry: bigint }): VaultAction {
  return buildVaultAction('REVOKE_DEVICE', { deviceKeyHash: i.deviceKeyHash, dataHash: lc(i.revokeKeyHash), nonce: i.nonce, expiry: i.expiry });
}

export function buildRevokeDeviceTx(chainId: number, vault: `0x${string}`, action: VaultAction, approver: KeyProof): BuiltTx {
  validateVaultAction(action);
  if (action.actionType !== VAULT_ACTIONS.REVOKE_DEVICE) throw new Error('only REVOKE_DEVICE actions are sent here');
  const data = encodeFunctionData({ abi: VAULT_ADMIN_ABI, functionName: 'revokeDevice', args: [actionArg(action), authArg(approver)] });
  return { chainId, to: lc(vault), data, value: 0n };
}

export function checkRevokeDeviceTx(tx: BuiltTx, vault: `0x${string}`, expect: { revokeKeyHash: Hex; nonce: bigint; signerKeyHash: Hex; activeDeviceCount: number }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'revokeDevice';
  const a = ok ? (d!.args[0] as DecodedAction) : undefined;
  const auth = ok ? (d!.args[1] as { pubkey: Hex; fee: bigint }) : undefined;
  return [
    ...commonChecks(tx, vault, a, auth, { nonce: expect.nonce, signerKeyHash: expect.signerKeyHash }),
    { label: 'Removes exactly the device you picked', ok: !!a && a.actionType === VAULT_ACTIONS.REVOKE_DEVICE && same(a.dataHash, expect.revokeKeyHash), detail: `${expect.revokeKeyHash.slice(0, 10)}…${expect.revokeKeyHash.slice(-8)}` },
    { label: 'At least one other device keeps working', ok: expect.activeDeviceCount >= 2, detail: `${expect.activeDeviceCount} active now` },
    { label: 'Moves nothing else (no asset, amount or call)', ok: !!a && /^0x0{40}$/i.test(a.asset) && a.amount === 0n && /^0x0{40}$/i.test(a.recipient) && /^0x0{40}$/i.test(a.target) && /^0x0{64}$/i.test(a.extra), detail: 'asset, amount, recipient, target, extra all zero' },
  ];
}

// ---- ROTATE_RECOVERY: replace the recovery kit ---------------------------------------------------------------------

export function buildRotateRecoveryAction(i: { deviceKeyHash: Hex; newRecoveryKeyHash: Hex; delaySeconds: bigint; challengeHash: Hex; nonce: bigint; expiry: bigint }): VaultAction {
  if (i.delaySeconds < MIN_RECOVERY_DELAY || i.delaySeconds > MAX_RECOVERY_DELAY) throw new Error('recovery delay must be between 0 and 90 days');
  return buildVaultAction('ROTATE_RECOVERY', { deviceKeyHash: i.deviceKeyHash, amount: i.delaySeconds, dataHash: lc(i.newRecoveryKeyHash), extra: lc(i.challengeHash), nonce: i.nonce, expiry: i.expiry });
}

export function buildRotateRecoveryTx(chainId: number, vault: `0x${string}`, action: VaultAction, approver: KeyProof, newRecovery: KeyProof): BuiltTx {
  validateVaultAction(action);
  if (action.actionType !== VAULT_ACTIONS.ROTATE_RECOVERY) throw new Error('only ROTATE_RECOVERY actions are sent here');
  if (!same(keccak256(newRecovery.publicKey), action.dataHash)) throw new Error('the new recovery key does not match the approved key');
  const data = encodeFunctionData({ abi: VAULT_ADMIN_ABI, functionName: 'rotateRecovery', args: [actionArg(action), authArg(approver), proofArg(newRecovery)] });
  return { chainId, to: lc(vault), data, value: 0n };
}

export function checkRotateRecoveryTx(tx: BuiltTx, vault: `0x${string}`, expect: { newRecoveryKeyHash: Hex; oldRecoveryKeyHash: Hex; delaySeconds: bigint; challengeHash: Hex; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'rotateRecovery';
  const a = ok ? (d!.args[0] as DecodedAction) : undefined;
  const auth = ok ? (d!.args[1] as { pubkey: Hex; fee: bigint }) : undefined;
  const nr = ok ? (d!.args[2] as { pubkey: Hex }) : undefined;
  const days = Number(expect.delaySeconds) / 86_400;
  return [
    ...commonChecks(tx, vault, a, auth, { nonce: expect.nonce, signerKeyHash: expect.signerKeyHash }),
    { label: 'Sets exactly the new kit you just checked', ok: !!a && !!nr && a.actionType === VAULT_ACTIONS.ROTATE_RECOVERY && same(a.dataHash, expect.newRecoveryKeyHash) && same(keccak256(nr.pubkey), expect.newRecoveryKeyHash), detail: `${expect.newRecoveryKeyHash.slice(0, 10)}…${expect.newRecoveryKeyHash.slice(-8)}` },
    { label: 'The new kit is not the old one', ok: !same(expect.newRecoveryKeyHash, expect.oldRecoveryKeyHash), detail: `old ${expect.oldRecoveryKeyHash.slice(0, 10)}…` },
    { label: 'Waiting time as chosen (0–90 days)', ok: !!a && a.amount === expect.delaySeconds && a.amount >= MIN_RECOVERY_DELAY && a.amount <= MAX_RECOVERY_DELAY, detail: days === 0 ? 'None' : `${days} days` },
    { label: 'Bound to this kit check', ok: !!a && same(a.extra, expect.challengeHash), detail: `${expect.challengeHash.slice(0, 10)}…` },
  ];
}

// ---- protected liquidity -----------------------------------------------------------------------------------------

export interface PositionInfo {
  tokenId: bigint;
  owner: `0x${string}`;
  token0: `0x${string}`;
  token1: `0x${string}`;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
  block: bigint;
}

/** Reads owner and position data of a v3 position NFT at one block. Throws when the id does not exist (burned). */
export async function readPosition(rc: ReadClient, npm: `0x${string}`, tokenId: bigint): Promise<PositionInfo> {
  // Fresh block number (no client cache): the owner changes right after the move into the vault is confirmed.
  const block = await rc.client.getBlockNumber({ cacheTime: 0 });
  const address = getAddress(npm);
  const [owner, p] = await Promise.all([
    rc.client.readContract({ address, abi: NPM_ABI, functionName: 'ownerOf', args: [tokenId], blockNumber: block }),
    rc.client.readContract({ address, abi: NPM_ABI, functionName: 'positions', args: [tokenId], blockNumber: block }),
  ]);
  const [, , token0, token1, fee, tickLower, tickUpper, liquidity, , , owed0, owed1] = p;
  return { tokenId, owner: lc(owner), token0: lc(token0), token1: lc(token1), fee: Number(fee), tickLower: Number(tickLower), tickUpper: Number(tickUpper), liquidity, tokensOwed0: owed0, tokensOwed1: owed1, block };
}

/** Wallet → vault: the position NFT moves with safeTransferFrom (the vault's onERC721Received accepts it). */
export function buildPositionDepositTx(chainId: number, npm: `0x${string}`, from: `0x${string}`, vault: `0x${string}`, tokenId: bigint): BuiltTx {
  if (same(from, vault)) throw new Error('the position is already in the vault');
  const data = encodeFunctionData({ abi: NPM_ABI, functionName: 'safeTransferFrom', args: [getAddress(from), getAddress(vault), tokenId] });
  return { chainId, to: lc(npm), data, value: 0n };
}

export function checkPositionDepositTx(tx: BuiltTx, expect: { npm: `0x${string}`; from: `0x${string}`; vault: `0x${string}`; tokenId: bigint; owner: `0x${string}` }): VaultCheck[] {
  let args: readonly unknown[] | null = null;
  try {
    const d = decodeFunctionData({ abi: NPM_ABI, data: tx.data });
    if (d.functionName === 'safeTransferFrom') args = d.args as readonly unknown[];
  } catch {}
  return [
    { label: 'Calls the Uniswap v3 position manager', ok: same(tx.to, expect.npm), detail: tx.to },
    { label: 'Your wallet owns this position now', ok: same(expect.owner, expect.from), detail: expect.owner },
    { label: 'Moves exactly this position', ok: !!args && args[2] === expect.tokenId, detail: `#${expect.tokenId}` },
    { label: 'Into your vault, nowhere else', ok: !!args && same(args[0] as string, expect.from) && same(args[1] as string, expect.vault), detail: expect.vault },
    { label: 'Sends no money', ok: tx.value === 0n, detail: `${tx.value}` },
  ];
}

/**
 * Expected token amounts from removing `liquidity` now: decreaseLiquidity simulated with eth_call AS the vault (the
 * owner), at the latest block. Nothing is sent. Returns null when the simulation fails.
 */
export async function simulateDecrease(rc: ReadClient, npm: `0x${string}`, vault: `0x${string}`, tokenId: bigint, liquidity: bigint, deadline: bigint): Promise<{ amount0: bigint; amount1: bigint } | null> {
  try {
    const { result } = await rc.client.simulateContract({ address: getAddress(npm), abi: NPM_ABI, functionName: 'decreaseLiquidity', args: [{ tokenId, liquidity, amount0Min: 0n, amount1Min: 0n, deadline }], account: getAddress(vault) });
    return { amount0: result[0], amount1: result[1] };
  } catch {
    return null;
  }
}

/** Slippage floor: expected × (10 000 − bps) / 10 000, rounded down. */
export function minWithSlippage(expected: bigint, bps: number): bigint {
  if (!Number.isInteger(bps) || bps < 0 || bps > 5000) throw new Error('slippage must be between 0 and 50%');
  return (expected * BigInt(10_000 - bps)) / 10_000n;
}

export function buildWithdrawLiquidityTx(chainId: number, vault: `0x${string}`, action: VaultAction, approver: KeyProof, terms: LpWithdrawTerms): BuiltTx {
  validateVaultAction(action);
  validateLpTerms(terms, action.expiry);
  if (action.actionType !== VAULT_ACTIONS.LP_WITHDRAW) throw new Error('only LP_WITHDRAW actions are sent here');
  if (!same(lpTermsHash(terms), action.dataHash)) throw new Error('terms do not match the signed action');
  const data = encodeFunctionData({ abi: VAULT_ADMIN_ABI, functionName: 'withdrawLiquidity', args: [actionArg(action), authArg(approver), terms] });
  return { chainId, to: lc(vault), data, value: 0n };
}

export function checkWithdrawLiquidityTx(tx: BuiltTx, vault: `0x${string}`, expect: { npm: `0x${string}`; tokenId: bigint; recipient: `0x${string}`; terms: LpWithdrawTerms; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'withdrawLiquidity';
  const a = ok ? (d!.args[0] as DecodedAction) : undefined;
  const auth = ok ? (d!.args[1] as { pubkey: Hex; fee: bigint }) : undefined;
  const t = ok ? (d!.args[2] as LpWithdrawTerms) : undefined;
  const termsSame = !!t && (['liquidity', 'amount0Min', 'amount1Min', 'deadline', 'amount0Max', 'amount1Max'] as const).every((k) => t[k] === expect.terms[k]) && t.burn === expect.terms.burn;
  return [
    ...commonChecks(tx, vault, a, auth, { nonce: expect.nonce, signerKeyHash: expect.signerKeyHash }),
    { label: 'Exactly this position at the Uniswap v3 position manager', ok: !!a && a.actionType === VAULT_ACTIONS.LP_WITHDRAW && same(a.asset, expect.npm) && a.amount === expect.tokenId, detail: `#${expect.tokenId}` },
    { label: 'Money goes where the review says', ok: !!a && same(a.recipient, expect.recipient), detail: a?.recipient ?? 'not decoded' },
    { label: 'Terms match the review (amounts, minimums, deadline, burn)', ok: termsSame, detail: t ? `liquidity ${t.liquidity}, min ${t.amount0Min}/${t.amount1Min}, burn ${t.burn}` : 'not decoded' },
    { label: 'The signature covers exactly these terms', ok: !!a && !!t && termsSame && same(a.dataHash, lpTermsHash(t)), detail: a ? `${a.dataHash.slice(0, 10)}…` : 'not decoded' },
  ];
}

export function buildTransferNftAction(i: { deviceKeyHash: Hex; npm: `0x${string}`; tokenId: bigint; to: `0x${string}`; vault: `0x${string}`; chainId: number; nonce: bigint; expiry: bigint; nowSeconds: bigint }): VaultAction {
  return buildVaultAction('TRANSFER_NFT', { deviceKeyHash: i.deviceKeyHash, asset: lc(i.npm), amount: i.tokenId, recipient: getAddress(i.to) as Hex, nonce: i.nonce, expiry: i.expiry }, { domain: { chainId: i.chainId, vault: i.vault }, nowSeconds: i.nowSeconds });
}

export function buildTransferNftTx(chainId: number, vault: `0x${string}`, action: VaultAction, approver: KeyProof): BuiltTx {
  validateVaultAction(action);
  if (action.actionType !== VAULT_ACTIONS.TRANSFER_NFT) throw new Error('only TRANSFER_NFT actions are sent here');
  const data = encodeFunctionData({ abi: VAULT_ADMIN_ABI, functionName: 'transferNft', args: [actionArg(action), authArg(approver)] });
  return { chainId, to: lc(vault), data, value: 0n };
}

export function checkTransferNftTx(tx: BuiltTx, vault: `0x${string}`, expect: { npm: `0x${string}`; tokenId: bigint; to: `0x${string}`; nonce: bigint; signerKeyHash: Hex }): VaultCheck[] {
  const d = decode(tx);
  const ok = d?.functionName === 'transferNft';
  const a = ok ? (d!.args[0] as DecodedAction) : undefined;
  const auth = ok ? (d!.args[1] as { pubkey: Hex; fee: bigint }) : undefined;
  return [
    ...commonChecks(tx, vault, a, auth, { nonce: expect.nonce, signerKeyHash: expect.signerKeyHash }),
    { label: 'Moves exactly this position', ok: !!a && a.actionType === VAULT_ACTIONS.TRANSFER_NFT && same(a.asset, expect.npm) && a.amount === expect.tokenId, detail: `#${expect.tokenId}` },
    { label: 'To the address shown', ok: !!a && same(a.recipient, expect.to), detail: a?.recipient ?? 'not decoded' },
  ];
}

// ---- screening and fees ------------------------------------------------------------------------------------------

/** The local transaction analyzer (the same screening every Omega review runs). Nothing leaves the device. */
export function screenVaultTx(from: `0x${string}`, tx: BuiltTx, intent: Parameters<typeof analyzeTransaction>[1]['intent'], now = Date.now()): AnalysisReport {
  return analyzeTransaction({ from, to: tx.to, data: tx.data, value: tx.value }, { chainId: tx.chainId, now, ...(intent ? { intent } : {}) } as Parameters<typeof analyzeTransaction>[1]);
}

/**
 * Omega fee wording for vault steps that move no money out of the vault. Adding a device, recovery and protected
 * liquidity steps carry no Omega fee (docs/economics/fees.md); the live vault-withdrawal rate is named so the user knows
 * what taking the money out later costs.
 */
export function vaultStepFeeText(step: 'enroll' | 'revoke' | 'rotate' | 'recovery' | 'lp_withdraw' | 'lp_deposit' | 'nft_move', withdrawBps?: number): string {
  const later = withdrawBps !== undefined ? ` Taking money out of the vault later costs the vault withdrawal fee (${(withdrawBps / 100).toFixed(2)}%, read live).` : '';
  switch (step) {
    case 'enroll':
      return 'None (adding a device has no Omega fee)';
    case 'revoke':
      return 'None (removing a device has no Omega fee)';
    case 'rotate':
      return 'None (new backup words have no Omega fee)';
    case 'recovery':
      return 'None (recovery has no Omega fee)';
    case 'lp_deposit':
      return 'None (moving your position into your vault has no Omega fee)';
    case 'lp_withdraw':
      return `None on this step: the tokens stay in your vault.${later}`;
    case 'nft_move':
      return 'None (moving a position NFT has no Omega fee)';
  }
}

export { ZERO_ADDR };
