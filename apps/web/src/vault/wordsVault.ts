/**
 * A vault backed up by 24 words instead of a recovery kit file (owner 2026-12-17: "never download anything").
 *
 * Set-up, all in this browser:
 *   1. a fresh device key (random, ML-DSA-65), locked with the given password (the Omega Wallet password, or the
 *      vault passphrase for other wallets);
 *   2. the recovery key made from the 24 words (packages/crypto phraseVault.ts), in an isolated key session;
 *   3. the vault address, asked from the live factory (predictVault);
 *   4. both possession proofs for createVault, signed now and kept with the record (public data), so "Activate vault"
 *      later needs one click and no secret. On a chain with the staged factory (Base) the proofs sign a challenge bound
 *      to the connected wallet (the creator, who sends both submitProof steps); the app's digest is checked against the
 *      factory's own possessionDigest (eth_call) before anything is signed.
 * Nothing goes on chain here. The words are not stored by this module.
 */
import { fingerprint, predictVault, randomHex32, recoveryDelaySeconds, upsertVault, vaultCreationMode, vaultFactoryFor, type VaultRecord } from '../flows/vault.ts';
import { readStagedPossessionDigest, stagedChallengeHash, stagedPossessionDigest, type StagedVaultParams } from '@omega/chain';
import { readClient } from '../data/clients.ts';
import { keyClient } from './keyClient.ts';
import { replaceContainer, saveDeviceKey, containerBytes, deviceKeysStore, reloadKeys } from './keyStore.ts';
import { addVaultOwner, vaultsStore } from '../flows/vault.ts';
import { deviceLogStart, logRanges, readRecoveryState } from '../flows/vaultActions.ts';
import { isVaultPhrase } from '@omega/crypto';
import { parseAbi, parseAbiItem } from 'viem';

const ZERO32 = `0x${'0'.repeat(64)}`;
const VAULT_CREATED = parseAbiItem('event VaultCreated(address indexed vault, bytes32 indexed deviceKeyHash, bytes32 indexed recoveryKeyHash, uint64 recoveryDelay)');
const FACTORY_LIST = parseAbi(['function vaultCount() view returns (uint256)', 'function vaultAt(uint256) view returns (address)']);
const VAULT_RECOVERY_KEY = parseAbi(['function recoveryKeyHash() view returns (bytes32)']);
/** Most vaults read from a factory's own list when log search is refused. */
const LIST_SCAN_MAX = 400;

/** The newest vault of `factory` whose recovery key is `hash`, read from the factory's list (no log search). */
async function findInFactoryList(rc: ReturnType<typeof readClient>, factory: `0x${string}`, hash: string): Promise<`0x${string}` | null> {
  const n = await rc.client.readContract({ address: factory, abi: FACTORY_LIST, functionName: 'vaultCount' });
  const stop = n > BigInt(LIST_SCAN_MAX) ? n - BigInt(LIST_SCAN_MAX) : 0n;
  for (let k = n; k > stop; ) {
    const batch: bigint[] = [];
    for (let j = 0; j < 20 && k > stop; j++) batch.push(--k);
    const vaults = await Promise.all(batch.map((x) => rc.client.readContract({ address: factory, abi: FACTORY_LIST, functionName: 'vaultAt', args: [x] })));
    const keys = await Promise.all(vaults.map((v) => rc.client.readContract({ address: v, abi: VAULT_RECOVERY_KEY, functionName: 'recoveryKeyHash' }).catch(() => null)));
    const i = keys.findIndex((x) => x?.toLowerCase() === hash);
    if (i >= 0) return vaults[i]!.toLowerCase() as `0x${string}`;
  }
  return null;
}

const hex = (b: Uint8Array) => `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
export const fromHex = (h: string) => Uint8Array.from(h.slice(2).match(/../g)!.map((x) => parseInt(x, 16)));

export interface WordsVaultInput {
  mnemonic: string;
  password: string;
  chainId: number;
  label: string;
  days: number;
  backup: 'words' | 'wallet';
  /** The wallet that sees this vault. */
  owner: string;
  /** The factory to use (the devnet one comes from its manifest); default: the live one for the chain. */
  factory?: `0x${string}` | null;
  onStep?: (text: string) => void;
}

/** Sets up a words-backed vault in this browser and returns its record (not yet on chain). */
export async function setupWordsVault(i: WordsVaultInput): Promise<VaultRecord> {
  const factory = i.factory ?? vaultFactoryFor(i.chainId, null);
  if (!factory) throw new Error('Vaults are not available on this network yet.');
  i.onStep?.('Making this browser’s vault key…');
  const dk = await keyClient.createDeviceKey(i.password, i.chainId);
  if (!dk.selfTest) throw new Error('Device key self-test failed.');
  i.onStep?.('Making the quantum-safe backup key from your words…');
  const { keyHash: recoveryKeyHash } = await keyClient.phraseRecoveryKey(i.mnemonic, i.chainId);
  const recoveryDelay = recoveryDelaySeconds(i.days);
  const userSalt = randomHex32();
  const challengeHash = randomHex32();
  i.onStep?.('Working out your vault address…');
  const rc = readClient(i.chainId);
  const predicted = await predictVault(rc, factory, dk.keyHash, recoveryKeyHash, recoveryDelay, userSalt);
  const domain = { chainId: i.chainId, vault: predicted };
  // Staged creation (Base): both keys sign a challenge bound to the wallet that will send the two steps.
  const staged = vaultCreationMode(i.chainId) === 'staged';
  const creator = i.owner.toLowerCase() as `0x${string}`;
  let signed = challengeHash;
  if (staged) {
    signed = stagedChallengeHash(creator, challengeHash);
    const params: StagedVaultParams = { deviceKeyHash: dk.keyHash, recoveryKeyHash, challenge: challengeHash, recoveryDelay, userSalt };
    for (const role of [1, 2] as const) {
      const mine = stagedPossessionDigest({ chainId: i.chainId, vault: predicted, creator, params, role });
      const theirs = await readStagedPossessionDigest(rc, factory, creator, params, role);
      if (mine.toLowerCase() !== theirs.toLowerCase()) throw new Error('The vault factory expects a different message than this app would sign. Nothing was signed or saved.');
    }
  }
  i.onStep?.('Signing the vault set-up on this device…');
  await saveDeviceKey({ keyHash: dk.keyHash, label: `${i.label} · this browser`, chainId: i.chainId, publicKey: dk.publicKey, container: dk.container });
  const d = await keyClient.signPossession(dk.container, i.password, domain, 1, signed);
  const r = await keyClient.signPossessionPhrase(i.mnemonic, domain, signed);
  if (r.keyHash.toLowerCase() !== recoveryKeyHash.toLowerCase()) throw new Error('The backup key changed while signing. Nothing was saved.');
  const now = Date.now();
  const rec: VaultRecord = {
    id: `vault_${now.toString(36)}`,
    label: i.label,
    chainId: i.chainId,
    deviceKeyHash: dk.keyHash.toLowerCase(),
    recoveryKeyHash: recoveryKeyHash.toLowerCase(),
    recoveryDelay: recoveryDelay.toString(),
    userSalt,
    challengeHash,
    factory,
    predicted,
    address: null,
    createJobId: null,
    // The words take the kit's place: "verified" once three of them were typed back.
    kit: { createdAt: now, downloaded: true, verifiedAt: null, verifiedAgainst: null },
    createdAt: now,
    origin: 'created',
    backup: i.backup,
    owners: [i.owner.toLowerCase()],
    ...(staged ? { creator } : {}),
    proofs: { device: { publicKey: hex(d.publicKey), signature: hex(d.signature) }, recovery: { publicKey: hex(r.publicKey), signature: hex(r.signature) } },
  };
  upsertVault(rec);
  return rec;
}

/** The words were typed back correctly: the backup counts as checked. */
export function markWordsChecked(rec: Pick<VaultRecord, 'id' | 'kit'>, patch: (id: string, p: Partial<VaultRecord>) => void): void {
  patch(rec.id, { kit: { ...rec.kit, verifiedAt: Date.now(), verifiedAgainst: 'local_record' } });
}

export const wordsFingerprint = (rec: VaultRecord) => fingerprint(rec.recoveryKeyHash);

/**
 * The Omega Wallet password changed: re-lock the device keys of vaults that share it (backup "wallet"), so the same
 * password keeps opening both. A key that does not open with the old password is left alone.
 */
export async function resealWalletVaultKeys(oldPassword: string, newPassword: string): Promise<void> {
  const hashes = new Set(vaultsStore.get().filter((r) => r.backup === 'wallet').map((r) => r.deviceKeyHash));
  if (!hashes.size) return;
  await reloadKeys();
  for (const k of deviceKeysStore.get().keys) {
    if (!hashes.has(k.keyHash)) continue;
    try {
      const r = await keyClient.resealDevice(containerBytes(k), oldPassword, newPassword);
      if (r.keyHash.toLowerCase() === k.keyHash) await replaceContainer(k.keyHash, r.container);
    } catch {
      /* not locked with this password */
    }
  }
}

/**
 * "Import vault" (owner 2026-12-17): the 24 words of a vault made here show it for the connected wallet.
 * First this browser's own records (also vaults not yet on chain); then the factory's VaultCreated events, filtered by
 * the recovery key the words make. Nothing is signed or sent.
 */
export async function importWordsVault(i: { mnemonic: string; chainId: number; account: string; factory: `0x${string}` | null | undefined; factories?: readonly `0x${string}`[]; onStep?: (t: string) => void }): Promise<VaultRecord> {
  if (!isVaultPhrase(i.mnemonic)) throw new Error('Type the 24 words, in order, with a space between them.');
  i.onStep?.('Reading your words (separate session)…');
  const { keyHash } = await keyClient.phraseRecoveryKey(i.mnemonic, i.chainId);
  const hash = keyHash.toLowerCase();
  const local = vaultsStore.get().find((r) => r.chainId === i.chainId && (r.recoveryKeyHash === hash || r.rotation?.recoveryKeyHash === hash));
  if (local) {
    addVaultOwner(local.id, i.account);
    return vaultsStore.get().find((r) => r.id === local.id)!;
  }
  // Every factory on the chain (vaultFactoryV2 and the first one): a vault from either must be found.
  const factories = [...new Set([...(i.factories ?? []), ...(i.factory ? [i.factory] : [])].map((f) => f.toLowerCase() as `0x${string}`))];
  if (!factories.length) throw new Error('Vaults are not available on this network yet.');
  i.onStep?.('Looking for your vault on the network…');
  const rc = readClient(i.chainId);
  const head = await rc.client.getBlockNumber();
  for (const factory of factories) {
    const ranges = logRanges(deviceLogStart(i.chainId, factory, head), head).reverse();
    const hits: { vault: `0x${string}`; deviceKeyHash: string }[] = [];
    try {
      for (const [fromBlock, toBlock] of ranges) {
        const logs = await rc.client.getLogs({ address: factory, event: VAULT_CREATED, args: { recoveryKeyHash: hash as `0x${string}` }, fromBlock, toBlock });
        for (const l of logs) if (l.args.recoveryKeyHash?.toLowerCase() === hash && l.args.vault) hits.push({ vault: l.args.vault.toLowerCase() as `0x${string}`, deviceKeyHash: (l.args.deviceKeyHash ?? ZERO32).toLowerCase() });
        if (hits.length) break;
      }
    } catch (e) {
      // An RPC that refuses log searches (Base's public endpoint limits them): the staged factory also lists its
      // vaults (vaultCount / vaultAt), newest first, and each vault says its own recovery key.
      const found = await findInFactoryList(rc, factory, hash).catch(() => null);
      if (!found) throw e;
      hits.push({ vault: found, deviceKeyHash: ZERO32 });
    }
    for (const hit of hits) {
      const vault = hit.vault;
      const st = await readRecoveryState(rc, vault, factory);
      if (!st) continue;
      if (st.recoveryKeyHash.toLowerCase() !== hash) throw new Error('These words were replaced on this vault. Use the newest backup words.');
      const now = Date.now();
      const rec: VaultRecord = {
        id: `vault_import_${vault.slice(2, 12)}`,
        label: `Vault ${vault.slice(0, 6)}…${vault.slice(-4)}`,
        chainId: i.chainId,
        deviceKeyHash: hit.deviceKeyHash,
        recoveryKeyHash: hash,
        recoveryDelay: st.recoveryDelay.toString(),
        userSalt: ZERO32,
        challengeHash: ZERO32,
        factory: factory.toLowerCase(),
        predicted: null,
        address: vault,
        createJobId: null,
        kit: { createdAt: now, downloaded: true, verifiedAt: now, verifiedAgainst: 'onchain' },
        createdAt: now,
        backup: 'words',
        owners: [i.account.toLowerCase()],
      };
      upsertVault(rec);
      return rec;
    }
  }
  throw new Error('No vault was found for these 24 words. A vault that was never activated only exists in the browser where it was made.');
}
