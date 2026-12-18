/**
 * Vault flow logic: create (local ML-DSA-65 device key + separate recovery key), recovery kit verification,
 * vault creation transaction, deposits, device list and QR pairing offers (docs/key-lifecycle.md).
 *
 * Submission (writeGate): the local devnet (31337) in the Local devnet environment, and Robinhood Chain mainnet (4663),
 * where the vault factory is deployed (2026-12-15), with the user's own wallet after the live acknowledgement. On
 * testnet the contracts are not deployed; transactions are built and reviewed only.
 */
import { decodeFunctionData, encodeFunctionData, getAddress, keccak256, parseAbi, type Hex } from 'viem';
import { z } from 'zod';
import {
  createPairingOffer,
  encodePairingOffer,
  MAX_RECOVERY_DELAY,
  MIN_RECOVERY_DELAY,
  PAIRING_SESSION_SECONDS,
  validateVaultAction,
  VAULT_ACTIONS,
  ZERO32,
  type PairingOffer,
  type VaultAction,
} from '@omega/crypto';
import { directFeeSink, omegaDeployment, omegaFeeLine, resolveOmegaFee, type OmegaFeeLine, type ReadClient } from '@omega/chain';
import type { Material } from '@omega/domain';
import { createStore } from '../lib/store.ts';
import { load, save } from '../lib/persist.ts';
import type { BuiltTx } from './swap.ts';

export const VAULT_FACTORY_ABI = parseAbi([
  'function createVault(((bytes pubkey, bytes signature) device, (bytes pubkey, bytes signature) recovery, bytes32 challengeHash, uint64 recoveryDelay, bytes32 userSalt) p) returns (address vault)',
  'function predictVault(bytes32 deviceKeyHash, bytes32 recoveryKeyHash, uint64 recoveryDelay, bytes32 userSalt) view returns (address)',
  'function isVault(address) view returns (bool)',
  'function verifier() view returns (address)',
  'function vaultCount() view returns (uint256)',
]);

export const VAULT_ABI = parseAbi([
  'function nonce() view returns (uint256)',
  'function isDeviceActive(bytes32 keyHash) view returns (bool)',
  'function deviceInfo(bytes32 keyHash) view returns (uint8 status, uint64 epoch)',
  'function recoveryKeyHash() view returns (bytes32)',
  'function recoveryDelay() view returns (uint64)',
  'function activeDeviceCount() view returns (uint32)',
  'function factory() view returns (address)',
]);

const ACTION_TUPLE =
  '(uint8 actionType, bytes32 deviceKeyHash, address asset, uint256 amount, address recipient, address target, bytes32 dataHash, bytes32 extra, uint256 maxFee, address feeRecipient, uint256 nonce, uint64 expiry)';
/** OmegaVault.transfer(Action, Auth): a device-signed TRANSFER, sent by any wallet (it only pays the network fee). */
export const VAULT_TRANSFER_ABI = parseAbi([`function transfer(${ACTION_TUPLE} a, (bytes pubkey, bytes signature, uint256 fee) auth)`]);

export const RECOVERY_DELAY_PRESETS_DAYS = [0, 2, 7, 14, 30] as const;

/** Factories deployed before "None" was allowed: their vaults refuse a delay under 2 days. */
const TWO_DAY_FACTORIES = new Set(['0x7f9886a33174c28678ada1aac27cb648c80aa331']);
/** True when vaults from this factory accept no waiting time. */
export const allowsNoDelay = (factory: string | null | undefined): boolean => !!factory && !TWO_DAY_FACTORIES.has(factory.toLowerCase());

/** "None", "1 day", "7 days". */
export function delayText(seconds: bigint | number | string): string {
  const d = Number(seconds) / 86_400;
  return d === 0 ? 'None' : d === 1 ? '1 day' : `${d} days`;
}

export function recoveryDelaySeconds(days: number): bigint {
  const s = BigInt(Math.round(days * 86_400));
  if (s < MIN_RECOVERY_DELAY || s > MAX_RECOVERY_DELAY) throw new Error('recovery delay must be between 0 and 90 days');
  return s;
}

// ---- local devnet manifest ----
export const DevnetManifestSchema = z
  .object({
    chainId: z.literal(31337),
    factory: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    verifier: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    verifierKind: z.enum(['MLDSA65Verifier', 'MockVerifier_TESTONLY']),
    deployedAt: z.string(),
    note: z.string().optional(),
    /** Privacy stack (validated separately by privacy/config.ts DevnetPrivacySchema). */
    privacy: z.unknown().optional(),
    testToken: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  })
  .strict();
export type DevnetManifest = z.infer<typeof DevnetManifestSchema>;

/** Written by apps/web/e2e/devnet.mjs into public/devnet.json. Absent → vault creation can't be submitted. */
export async function loadDevnetManifest(fetchFn: typeof fetch = fetch): Promise<DevnetManifest | null> {
  try {
    const r = await fetchFn('/devnet.json', { cache: 'no-store' });
    if (!r.ok) return null;
    const p = DevnetManifestSchema.safeParse(await r.json());
    return p.success ? p.data : null;
  } catch {
    return null;
  }
}

// ---- vault registry (public data only) ----
export const VaultRecordSchema = z
  .object({
    id: z.string(),
    label: z.string().max(64),
    chainId: z.number().int(),
    deviceKeyHash: z.string().regex(/^0x[0-9a-f]{64}$/),
    recoveryKeyHash: z.string().regex(/^0x[0-9a-f]{64}$/),
    recoveryDelay: z.string().regex(/^\d+$/),
    userSalt: z.string().regex(/^0x[0-9a-f]{64}$/),
    challengeHash: z.string().regex(/^0x[0-9a-f]{64}$/),
    factory: z.string().regex(/^0x[0-9a-f]{40}$/).nullable(),
    predicted: z.string().regex(/^0x[0-9a-f]{40}$/).nullable(),
    address: z.string().regex(/^0x[0-9a-f]{40}$/).nullable(),
    createJobId: z.string().nullable(),
    kit: z.object({ createdAt: z.number().int(), downloaded: z.boolean(), verifiedAt: z.number().int().nullable(), verifiedAgainst: z.enum(['local_record', 'onchain']).nullable() }).strict(),
    createdAt: z.number().int(),
    /** How this browser got its key for the vault: made the vault, linked by QR pairing, or recovered with the kit. */
    origin: z.enum(['created', 'linked', 'recovered']).optional(),
    /**
     * How the recovery key is backed up: a kit file (older vaults), its own 24 words, or the 24 words of this browser's
     * Omega Wallet (one phrase for wallet and vault). Missing = kit.
     */
    backup: z.enum(['kit', 'words', 'wallet']).optional(),
    /**
     * Wallets that see this vault (lowercase addresses; owner 2026-12-17: a vault shows only for the wallet that made
     * or imported it). Missing = older record, shown to any connected wallet. Empty = disconnected from every wallet:
     * kept (with its key) so "Import vault" with the 24 words brings it back.
     */
    owners: z.array(z.string().regex(/^0x[0-9a-f]{40}$/)).max(20).optional(),
    /**
     * createVault's two possession proofs, signed when the vault was set up (public data: keys and signatures, no
     * secret). They let "Activate vault" send the creation with one click, without the password or the words.
     */
    proofs: z
      .object({
        device: z.object({ publicKey: z.string().regex(/^0x[0-9a-f]{3904}$/), signature: z.string().regex(/^0x[0-9a-f]{6618}$/) }).strict(),
        recovery: z.object({ publicKey: z.string().regex(/^0x[0-9a-f]{3904}$/), signature: z.string().regex(/^0x[0-9a-f]{6618}$/) }).strict(),
      })
      .strict()
      .optional(),
    /** A recovery-kit replacement sent from this browser and not yet seen on chain (promoted once the vault shows it). */
    rotation: z.object({ recoveryKeyHash: z.string().regex(/^0x[0-9a-f]{64}$/), recoveryDelay: z.string().regex(/^\d+$/), sentAt: z.number().int() }).strict().optional(),
  })
  .strict();
export type VaultRecord = z.infer<typeof VaultRecordSchema>;

export const vaultsStore = createStore<VaultRecord[]>(load('vaults', z.array(VaultRecordSchema), []));
vaultsStore.subscribe(() => save('vaults', vaultsStore.get()));

export function upsertVault(v: VaultRecord): void {
  vaultsStore.set((all) => [VaultRecordSchema.parse(v), ...all.filter((x) => x.id !== v.id)]);
}
/** True when this connected wallet should see the vault. */
export function vaultVisibleTo(v: VaultRecord, account: string | null | undefined): boolean {
  if (!account) return false;
  return v.owners === undefined || v.owners.includes(account.toLowerCase());
}
/** Shows the vault for this wallet too. */
export function addVaultOwner(id: string, account: string): void {
  const a = account.toLowerCase();
  vaultsStore.set((all) => all.map((x) => (x.id === id ? VaultRecordSchema.parse({ ...x, owners: [...new Set([...(x.owners ?? []), a])] }) : x)));
}
/** Hides the vault from this wallet ("Disconnect vault"). The record and key stay, for "Import vault". */
export function removeVaultOwner(id: string, account: string): void {
  const a = account.toLowerCase();
  vaultsStore.set((all) => all.map((x) => (x.id === id ? VaultRecordSchema.parse({ ...x, owners: (x.owners ?? []).filter((o) => o !== a) }) : x)));
}

export function patchVault(id: string, patch: Partial<VaultRecord>): void {
  vaultsStore.set((all) => all.map((x) => (x.id === id ? VaultRecordSchema.parse({ ...x, ...patch }) : x)));
}

export type VaultPhase = 'needs_kit' | 'needs_verification' | 'ready_to_build' | 'built' | 'deployed';

export function vaultPhase(v: VaultRecord): VaultPhase {
  if (v.address) return 'deployed';
  // A words-backed vault has nothing to download; its proofs were signed at set-up, so it goes straight to Activate.
  if (v.backup === 'words' || v.backup === 'wallet') return v.createJobId ? 'built' : 'ready_to_build';
  if (!v.kit.downloaded) return 'needs_kit';
  if (!v.kit.verifiedAt) return 'needs_verification';
  if (v.createJobId) return 'built';
  return 'ready_to_build';
}

// ---- transactions ----
export interface CreateVaultInput {
  factory: `0x${string}`;
  chainId: number;
  device: { publicKey: Uint8Array; signature: Uint8Array };
  recovery: { publicKey: Uint8Array; signature: Uint8Array };
  challengeHash: Hex;
  recoveryDelay: bigint;
  userSalt: Hex;
}

const toHex = (b: Uint8Array): Hex => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;

export function buildCreateVaultTx(i: CreateVaultInput): BuiltTx {
  if (i.device.publicKey.length !== 1952 || i.recovery.publicKey.length !== 1952) throw new Error('ML-DSA-65 public keys are 1,952 bytes');
  if (i.device.signature.length !== 3309 || i.recovery.signature.length !== 3309) throw new Error('ML-DSA-65 signatures are 3,309 bytes');
  if (/^0x0{64}$/.test(i.challengeHash)) throw new Error('challengeHash must be non-zero');
  const data = encodeFunctionData({
    abi: VAULT_FACTORY_ABI,
    functionName: 'createVault',
    args: [{ device: { pubkey: toHex(i.device.publicKey), signature: toHex(i.device.signature) }, recovery: { pubkey: toHex(i.recovery.publicKey), signature: toHex(i.recovery.signature) }, challengeHash: i.challengeHash, recoveryDelay: i.recoveryDelay, userSalt: i.userSalt }],
  });
  return { chainId: i.chainId, to: getAddress(i.factory).toLowerCase() as `0x${string}`, data, value: 0n };
}

export async function predictVault(rc: ReadClient, factory: `0x${string}`, deviceKeyHash: Hex, recoveryKeyHash: Hex, recoveryDelay: bigint, userSalt: Hex): Promise<`0x${string}`> {
  const a = await rc.client.readContract({ address: getAddress(factory), abi: VAULT_FACTORY_ABI, functionName: 'predictVault', args: [deviceKeyHash, recoveryKeyHash, recoveryDelay, userSalt] });
  return a.toLowerCase() as `0x${string}`;
}

/** Native deposit = plain transfer to the vault (its receive() records Deposited). Grants no authority. */
export function buildNativeDepositTx(chainId: number, vault: `0x${string}`, amount: bigint): BuiltTx {
  if (amount <= 0n) throw new Error('deposit amount must be positive');
  return { chainId, to: vault.toLowerCase() as `0x${string}`, data: '0x', value: amount };
}

export function txMaterial(from: `0x${string}`, tx: BuiltTx, extra: Partial<Material> = {}): Material {
  return { chainId: tx.chainId, from: from.toLowerCase() as `0x${string}`, to: tx.to, assetId: `${tx.chainId}:native`, amountRaw: tx.value.toString(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data), ...extra };
}

export interface OnchainVaultState {
  address: `0x${string}`;
  nonce: bigint;
  recoveryKeyHash: `0x${string}`;
  recoveryDelay: bigint;
  activeDeviceCount: number;
  balance: bigint;
  devices: { keyHash: `0x${string}`; active: boolean }[];
  block: bigint;
}

export async function readVault(rc: ReadClient, vault: `0x${string}`, keyHashes: readonly `0x${string}`[]): Promise<OnchainVaultState | null> {
  const block = await rc.client.getBlockNumber({ cacheTime: 0 }); // never a cached head: a balance read right after a send must see it
  const code = await rc.client.getCode({ address: getAddress(vault), blockNumber: block });
  if (!code || code === '0x') return null;
  const r = <T>(functionName: 'nonce' | 'recoveryKeyHash' | 'recoveryDelay' | 'activeDeviceCount') => rc.client.readContract({ address: getAddress(vault), abi: VAULT_ABI, functionName, blockNumber: block }) as Promise<T>;
  const [nonce, rk, delay, count, balance] = await Promise.all([r<bigint>('nonce'), r<Hex>('recoveryKeyHash'), r<bigint>('recoveryDelay'), r<number>('activeDeviceCount'), rc.client.getBalance({ address: getAddress(vault), blockNumber: block })]);
  const devices = await Promise.all(keyHashes.map(async (k) => ({ keyHash: k, active: await rc.client.readContract({ address: getAddress(vault), abi: VAULT_ABI, functionName: 'isDeviceActive', args: [k], blockNumber: block }) })));
  return { address: vault, nonce, recoveryKeyHash: rk.toLowerCase() as `0x${string}`, recoveryDelay: delay, activeDeviceCount: Number(count), balance, devices, block };
}

// ---- pairing ----
export interface PairingDisplay {
  offer: PairingOffer;
  uri: string;
  expiresAt: number;
}

export function newPairingOffer(chainId: number, vault: `0x${string}`, approverKeyHash: Hex, nowMs = Date.now()): PairingDisplay {
  const offer = createPairingOffer({ chainId, vault, approverKeyHash, nowSeconds: BigInt(Math.floor(nowMs / 1000)) });
  return { offer, uri: encodePairingOffer(offer), expiresAt: Number(offer.expiry) * 1000 };
}

export const PAIRING_SECONDS = PAIRING_SESSION_SECONDS;

/** Key fingerprint for display (§7): first and last 4 bytes. */
export function fingerprint(h: string): string {
  return `${h.slice(0, 10)}…${h.slice(-8)}`;
}

export function randomHex32(): Hex {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return toHex(b);
}

/**
 * Salted SHA-256 of a passphrase, kept only between the two create-vault steps so the recovery passphrase can be
 * refused if it equals the device passphrase without keeping the device passphrase itself. Not a KDF and never
 * stored or sent; it is dropped when the recovery kit is made.
 */
export async function saltedDigest(salt: Uint8Array, passphrase: string): Promise<string> {
  const data = new Uint8Array([...salt, ...new TextEncoder().encode(passphrase.normalize('NFKC'))]);
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- Omega fees on vaults (docs/economics/fees.md) ----
// The vault contracts are unchanged: fees are client-layer and visible.
//   VAULT_CREATE (starts at 0): a share of the first funding, as a separate plain transfer. Creating a vault moves no
//     money here (the factory call carries none), so there is nothing to charge at creation.
//   VAULT_WITHDRAW: a second device-signed TRANSFER action of the same asset to Omega's payments fee address, shown
//     and signed in the same review as the withdrawal and submitted right after it (next nonce).
// Before the fee address is deployed / the fee table is live, nothing is charged and the review says so.

const ZERO_ADDR = '0x0000000000000000000000000000000000000000' as const;

export interface VaultWithdrawInput {
  chainId: number;
  deviceKeyHash: Hex;
  /** null = native ETH. */
  asset: `0x${string}` | null;
  amount: bigint;
  recipient: `0x${string}`;
  /** vault.nonce() now; the fee action uses nonce + 1. */
  nonce: bigint;
  expiry: bigint;
  maxFee?: bigint;
  feeRecipient?: `0x${string}`;
}

export interface VaultWithdrawPlan {
  /** The actions to sign in this review, in submission order. */
  actions: VaultAction[];
  omegaFee: OmegaFeeLine;
  /** Review lines: the Omega fee row and what each signature does. */
  lines: { label: string; value: string }[];
}

function transferAction(i: VaultWithdrawInput, amount: bigint, recipient: `0x${string}`, nonce: bigint): VaultAction {
  return { actionType: VAULT_ACTIONS.TRANSFER, deviceKeyHash: i.deviceKeyHash, asset: (i.asset ? getAddress(i.asset) : ZERO_ADDR) as Hex, amount, recipient: getAddress(recipient) as Hex, target: ZERO_ADDR, dataHash: ZERO32, extra: ZERO32, maxFee: i.maxFee ?? 0n, feeRecipient: (i.feeRecipient ? getAddress(i.feeRecipient) : ZERO_ADDR) as Hex, nonce, expiry: i.expiry };
}

/**
 * A vault withdrawal with the Omega fee: the withdrawal of `amount` to the recipient, then (when charged) a second
 * TRANSFER of the fee to Omega's payments fee address. Both are device-signed in the same review.
 */
export function planVaultWithdraw(i: VaultWithdrawInput, fee: { bps: number; deployed: boolean; sink?: `0x${string}` }, format: (v: bigint) => string = (v) => `${v} base units`): VaultWithdrawPlan {
  // Owner 2026-12-18: the amount typed is what leaves the vault; the Omega fee comes out of it (Max works).
  const line = omegaFeeLine({ product: 'VAULT_WITHDRAW', amount: i.amount, bps: fee.bps, deployed: fee.deployed && !!fee.sink, format });
  const charged = line.charged && !!fee.sink && line.fee > 0n;
  const net = charged ? i.amount - line.fee : i.amount;
  if (net <= 0n) throw new Error('This amount is too small to withdraw after the Omega fee.');
  const actions = [transferAction(i, net, i.recipient, i.nonce)];
  if (charged) actions.push(transferAction(i, line.fee, fee.sink!, i.nonce + 1n));
  for (const a of actions) validateVaultAction(a);
  const lines = [
    { label: 'Omega fee', value: line.text },
    { label: 'Signature 1', value: `Withdraw ${format(net)} to ${getAddress(i.recipient)}` },
    ...(actions.length > 1 ? [{ label: 'Signature 2', value: `Omega fee ${format(line.fee)} to Omega's fee address ${getAddress(fee.sink!)}, sent right after` }] : []),
  ];
  return { actions, omegaFee: line, lines };
}

/**
 * Where a multi-step vault review stands, from each step's job state (in order). Each signed action uses the vault
 * nonce after the one before it, so step i+1 is offered only once step i is INCLUDED on chain (confirming or
 * finalized). Sending it earlier would be checked against the old vault nonce: the wallet's gas estimate fails
 * (BadNonce) and the request is refused. A step that failed on chain after being sent stops the review: nothing
 * after it is sent. The last step only has to be sent.
 */
export type VaultStepsGate =
  | { kind: 'review'; index: number }
  | { kind: 'waiting'; index: number }
  | { kind: 'stopped'; index: number }
  | { kind: 'done' };

export function vaultStepsGate(steps: readonly { state: string | undefined; txHash?: string | undefined }[]): VaultStepsGate {
  for (const [i, s] of steps.entries()) {
    if (s.state === 'confirming' || s.state === 'finalized') continue;
    const last = i === steps.length - 1;
    if (s.state === 'submitted') return last ? { kind: 'done' } : { kind: 'waiting', index: i };
    if (s.txHash && (s.state === 'failed' || s.state === 'dropped' || s.state === 'replaced')) return { kind: 'stopped', index: i };
    return { kind: 'review', index: i };
  }
  return { kind: 'done' };
}

/** Omega fee line for vault creation (VAULT_CREATE): a share of the first funding; the factory call moves no money. */
export function vaultCreateFeeText(chainId: number, firstFunding: bigint, bps: number, deployed: boolean, format?: (v: bigint) => string): string {
  if (firstFunding === 0n) return bps === 0 ? 'None (0.00%)' : `None now (no money moves when the vault is created; ${(bps / 100).toFixed(2)}% of the first deposit once live)`;
  return omegaFeeLine({ product: 'VAULT_CREATE', amount: firstFunding, bps, deployed: deployed && !!directFeeSink(chainId, 'VAULT_CREATE'), ...(format ? { format } : {}) }).text;
}

// ---- vault factory per chain ----
/**
 * The OmegaVaultFactory to use: the local devnet manifest on 31337, else the deployed factory from the deployments file
 * (undefined until the contracts are deployed on that chain; never a guessed address).
 */
export function vaultFactoryFor(chainId: number, manifest: Pick<DevnetManifest, 'factory'> | null): `0x${string}` | undefined {
  if (chainId === 31337) return manifest ? (manifest.factory.toLowerCase() as `0x${string}`) : undefined;
  // New vaults come from the newest factory (vaultFactoryV2: recovery delay "None" allowed) once it is deployed.
  const a = omegaDeployment(chainId, 'vaultFactoryV2') ?? omegaDeployment(chainId, 'vaultFactory');
  return a ? (a.toLowerCase() as `0x${string}`) : undefined;
}

/**
 * Every factory whose vaults are Omega vaults on this chain, newest first. A vault is genuine when ANY of them says
 * isVault: vaults made by the first factory stay valid after vaultFactoryV2 is deployed (pairing, recovery, import).
 */
export function vaultFactoriesFor(chainId: number, manifest: Pick<DevnetManifest, 'factory'> | null): `0x${string}`[] {
  if (chainId === 31337) return manifest ? [manifest.factory.toLowerCase() as `0x${string}`] : [];
  return (['vaultFactoryV2', 'vaultFactory'] as const).map((k) => omegaDeployment(chainId, k)).filter((a): a is `0x${string}` => !!a).map((a) => a.toLowerCase() as `0x${string}`);
}

// ---- withdrawal (device-signed TRANSFER, sent by the connected wallet) ----

/** The VAULT_WITHDRAW fee for a chain: live rate and the payments fee address once deployed, else "None yet". */
export async function vaultWithdrawFee(rc: ReadClient, nowMs = Date.now()): Promise<{ bps: number; deployed: boolean; sink?: `0x${string}` }> {
  const f = await resolveOmegaFee(rc, 'VAULT_WITHDRAW', nowMs);
  return { bps: f.bps, deployed: f.deployed, ...(f.charger ? { sink: f.charger.toLowerCase() as `0x${string}` } : {}) };
}

/** Calldata for vault.transfer(action, auth). The submitting wallet takes no fee from the vault (auth.fee = 0). */
export function buildVaultTransferTx(chainId: number, vault: `0x${string}`, action: VaultAction, proof: { publicKey: Uint8Array; signature: Uint8Array }): BuiltTx {
  validateVaultAction(action);
  if (action.actionType !== VAULT_ACTIONS.TRANSFER) throw new Error('only TRANSFER actions are sent here');
  const data = encodeFunctionData({
    abi: VAULT_TRANSFER_ABI,
    functionName: 'transfer',
    args: [
      { actionType: action.actionType, deviceKeyHash: action.deviceKeyHash, asset: getAddress(action.asset), amount: action.amount, recipient: getAddress(action.recipient), target: getAddress(action.target), dataHash: action.dataHash, extra: action.extra, maxFee: action.maxFee, feeRecipient: getAddress(action.feeRecipient), nonce: action.nonce, expiry: action.expiry },
      { pubkey: toHex(proof.publicKey), signature: toHex(proof.signature), fee: 0n },
    ],
  });
  return { chainId, to: vault.toLowerCase() as `0x${string}`, data, value: 0n };
}

export interface VaultCheck {
  label: string;
  ok: boolean;
  detail: string;
}

/** Read the built transaction back and compare it with what the review shows (any mismatch blocks signing). */
export function checkVaultTransferTx(tx: BuiltTx, vault: `0x${string}`, expect: { amount: bigint; recipient: `0x${string}`; nonce: bigint; asset: `0x${string}` | null }): VaultCheck[] {
  type Decoded = { amount: bigint; recipient: string; nonce: bigint; asset: string; maxFee: bigint; actionType: number };
  const decode = (): { a: Decoded; fee: bigint } | null => {
    try {
      const d = decodeFunctionData({ abi: VAULT_TRANSFER_ABI, data: tx.data });
      return { a: d.args[0] as unknown as Decoded, fee: (d.args[1] as { fee: bigint }).fee };
    } catch {
      return null;
    }
  };
  const r = decode();
  const a = r?.a ?? null;
  const fee = r?.fee ?? null;
  const same = (x?: string, y?: string) => !!x && !!y && x.toLowerCase() === y.toLowerCase();
  return [
    { label: 'Calls your vault', ok: same(tx.to, vault), detail: tx.to },
    { label: 'Sends exactly the amount shown', ok: !!a && a.actionType === VAULT_ACTIONS.TRANSFER && a.amount === expect.amount, detail: `${a?.amount ?? '?'} base units` },
    { label: 'Goes to the address shown', ok: !!a && same(a.recipient, expect.recipient), detail: a?.recipient ?? 'not decoded' },
    { label: 'Same asset', ok: !!a && same(a.asset, expect.asset ?? ZERO_ADDR), detail: a?.asset ?? 'not decoded' },
    { label: 'Uses the next vault nonce', ok: !!a && a.nonce === expect.nonce, detail: `${a?.nonce ?? '?'}` },
    { label: 'The sender takes nothing from the vault', ok: !!a && a.maxFee === 0n && fee === 0n && tx.value === 0n, detail: `max ${a?.maxFee ?? '?'} · fee ${fee ?? '?'} · value ${tx.value}` },
  ];
}

// ---- creation outcome (red team RT3-L-06) ----
/**
 * Anyone can copy a pending createVault and send it first (front-run). The vault address depends only on the keys,
 * delay and salt, so the copy creates exactly the user's vault, and the user's own transaction then reverts. A revert is
 * therefore not "no vault": the outcome is decided by the factory (`isVault(predicted)`) and the vault's keys.
 *  - 'created': the vault exists with this device key and recovery key (the user's transaction, or it is still pending);
 *  - 'created_by_someone_else': as above, but the user's own create transaction failed (someone sent the same creation
 *    first). The vault is the user's and fully usable;
 *  - 'not_created': no Omega vault at the predicted address (or it does not hold these keys).
 */
export type VaultCreationOutcome = 'created' | 'created_by_someone_else' | 'not_created';

export async function resolveVaultCreation(
  rc: ReadClient,
  i: { factory: `0x${string}`; predicted: `0x${string}`; deviceKeyHash: Hex; recoveryKeyHash: Hex; createJobState?: string | undefined },
): Promise<VaultCreationOutcome> {
  const address = getAddress(i.predicted);
  const isVault = await rc.client.readContract({ address: getAddress(i.factory), abi: VAULT_FACTORY_ABI, functionName: 'isVault', args: [address] });
  if (!isVault) return 'not_created';
  const [rk, active] = await Promise.all([
    rc.client.readContract({ address, abi: VAULT_ABI, functionName: 'recoveryKeyHash' }),
    rc.client.readContract({ address, abi: VAULT_ABI, functionName: 'isDeviceActive', args: [i.deviceKeyHash] }),
  ]);
  if (rk.toLowerCase() !== i.recoveryKeyHash.toLowerCase() || !active) return 'not_created';
  return i.createJobState === 'failed' ? 'created_by_someone_else' : 'created';
}
