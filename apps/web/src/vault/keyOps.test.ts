import { beforeAll, describe, expect, it } from 'vitest';
import { hexToBytes, decodeFunctionData } from 'viem';
import { parseContainerHeader, possessionDigest, verifyVaultDigest, parsePairingOffer, buildVaultAction, vaultAuthDigest } from '@omega/crypto';
import { checkUnlock, createDeviceKey, createRecovery, signAction, signPossession, verifyRecovery } from './keyOps.ts';
import { buildCreateVaultTx, buildNativeDepositTx, fingerprint, newPairingOffer, recoveryDelaySeconds, VAULT_FACTORY_ABI, vaultPhase, type VaultRecord } from '../flows/vault.ts';
import { memoryBackend, saveDeviceKey, setKeyBackend, deviceKeysStore, reloadKeys } from './keyStore.ts';

const PASS = 'correct horse battery';
const RPASS = 'recovery passphrase long enough';
const VAULT = '0x00000000000000000000000000000000000a11ce' as const;

describe('vault key lifecycle (local)', () => {
  // Real KDF parameters (device Argon2id 64 MiB t3, recovery 256 MiB t4): slow by design, hence the 60 s budget.
  let dev: ReturnType<typeof createDeviceKey>;
  let rec: ReturnType<typeof createRecovery>;
  beforeAll(() => {
    dev = createDeviceKey(PASS, 31337);
    rec = createRecovery(RPASS, 31337);
  }, 60_000);

  it('device key: encrypted OMGK container (165 B) bound to role/chain, self-tested', () => {
    expect(dev.container.length).toBe(165);
    const h = parseContainerHeader(dev.container);
    expect(h).toMatchObject({ role: 1, chainId: 31337n, keyHash: dev.keyHash, kdf: { kind: 'argon2id', mKiB: 65_536, t: 3 } });
    expect(dev.publicKey.length).toBe(1952);
    expect(dev.selfTest).toBe(true);
    expect(checkUnlock(dev.container, PASS)).toEqual({ ok: true, keyHash: dev.keyHash });
    expect(checkUnlock(dev.container, 'wrong passphrase!')).toEqual({ ok: false });
  }, 60_000);

  it('refuses short passphrases (device ≥ 10, recovery ≥ 16)', () => {
    expect(() => createDeviceKey('short', 31337)).toThrow();
    expect(() => createRecovery('fifteen chars!!', 31337)).toThrow();
  }, 60_000);

  it('recovery kit is a separate key (role 2, 256 MiB Argon2id) and verifies without exposing it', () => {
    const h = parseContainerHeader(rec.container);
    expect(h).toMatchObject({ role: 2, kdf: { kind: 'argon2id', mKiB: 262_144, t: 4 } });
    expect(rec.recoveryKeyHash).not.toBe(dev.keyHash);
    expect(rec.warning).toMatch(/nobody, including OMEGA, can recover/);
    expect(verifyRecovery(rec.container, RPASS, rec.recoveryKeyHash)).toEqual({ ok: true });
    expect(verifyRecovery(rec.container, 'not the passphrase at all', rec.recoveryKeyHash)).toEqual({ ok: false, reason: 'wrong_passphrase_or_corrupted' });
    expect(verifyRecovery(rec.container, RPASS, dev.keyHash)).toEqual({ ok: false, reason: 'different_key' });
    expect(verifyRecovery(dev.container, PASS, dev.keyHash)).toEqual({ ok: false, reason: 'not_a_recovery_kit' });
    expect(verifyRecovery(new Uint8Array(10), RPASS, rec.recoveryKeyHash)).toEqual({ ok: false, reason: 'malformed' });
  }, 60_000);

  it('possession proofs for both keys verify against the vault domain and build createVault calldata', () => {
    const challenge = `0x${'ab'.repeat(32)}` as const;
    const domain = { chainId: 31337, vault: VAULT };
    const d = signPossession(dev.container, PASS, domain, 1, challenge);
    const r = signPossession(rec.container, RPASS, domain, 2, challenge);
    expect(verifyVaultDigest(d.publicKey, hexToBytes(possessionDigest(domain, 1, dev.keyHash, challenge)), d.signature)).toBe(true);
    expect(verifyVaultDigest(r.publicKey, hexToBytes(possessionDigest(domain, 2, rec.recoveryKeyHash, challenge)), r.signature)).toBe(true);
    expect(() => signPossession(dev.container, PASS, domain, 2, challenge)).toThrow();
    const tx = buildCreateVaultTx({ factory: '0x5FbDB2315678afecb367f032d93F642f64180aa3', chainId: 31337, device: d, recovery: r, challengeHash: challenge, recoveryDelay: recoveryDelaySeconds(7), userSalt: `0x${'01'.repeat(32)}` });
    expect(tx.to).toBe('0x5fbdb2315678afecb367f032d93f642f64180aa3');
    const decoded = decodeFunctionData({ abi: VAULT_FACTORY_ABI, data: tx.data });
    expect(decoded.functionName).toBe('createVault');
    expect((decoded.args[0] as { recoveryDelay: bigint }).recoveryDelay).toBe(604_800n);
  }, 60_000);

  it('device action signature binds the exact action digest', () => {
    const action = buildVaultAction('TRANSFER', { deviceKeyHash: dev.keyHash, recipient: '0x2222222222222222222222222222222222222222', amount: 1n, nonce: 0n, expiry: 2_000_000_000n });
    const s = signAction(dev.container, PASS, { chainId: 31337, vault: VAULT }, action);
    expect(s.digest).toBe(vaultAuthDigest({ chainId: 31337, vault: VAULT }, action));
    expect(verifyVaultDigest(s.publicKey, hexToBytes(s.digest), s.signature)).toBe(true);
  }, 60_000);

  it('pairing offer QR carries no secret and parses on the other device', () => {
    const p = newPairingOffer(31337, VAULT, dev.keyHash, 1_900_000_000_000);
    expect(p.uri).toMatch(/^omega-pair:v1\?c=31337&v=0x0{35}a11ce&s=[0-9a-f]{32}&ch=[0-9a-f]{64}&e=1900000300&a=[0-9a-f]{16}$/);
    expect(parsePairingOffer(p.uri, { supportedChainIds: [31337], nowSeconds: 1_900_000_000n }).vault).toBe(VAULT);
    expect(() => parsePairingOffer(p.uri, { supportedChainIds: [31337], nowSeconds: 1_900_000_400n })).toThrow(/expired/);
  }, 60_000);

  it('stores only the encrypted container and public data', async () => {
    setKeyBackend(memoryBackend());
    await saveDeviceKey({ keyHash: dev.keyHash, label: 'This browser', chainId: 31337, publicKey: dev.publicKey, container: dev.container, now: 1 });
    await reloadKeys();
    const k = deviceKeysStore.get().keys[0]!;
    expect(Object.keys(k).sort()).toEqual(['chainId', 'container', 'createdAt', 'keyHash', 'label', 'publicKey', 'role', 'vault']);
    expect(fingerprint(k.keyHash)).toMatch(/^0x[0-9a-f]{8}…[0-9a-f]{8}$/);
  }, 60_000);
});

describe('vault flow helpers', () => {
  it('recovery delay bounds and deposits', () => {
    expect(recoveryDelaySeconds(0)).toBe(0n); // "None" (owner 2026-12-17)
    expect(() => recoveryDelaySeconds(-1)).toThrow();
    expect(() => recoveryDelaySeconds(91)).toThrow();
    expect(buildNativeDepositTx(31337, VAULT, 5n)).toEqual({ chainId: 31337, to: VAULT, data: '0x', value: 5n });
    expect(() => buildNativeDepositTx(31337, VAULT, 0n)).toThrow();
  });

  it('phase follows the kit → verify → build → deploy order', () => {
    const v: VaultRecord = { id: 'v', label: 'x', chainId: 31337, deviceKeyHash: `0x${'1'.repeat(64)}`, recoveryKeyHash: `0x${'2'.repeat(64)}`, recoveryDelay: '604800', userSalt: `0x${'3'.repeat(64)}`, challengeHash: `0x${'4'.repeat(64)}`, factory: null, predicted: null, address: null, createJobId: null, kit: { createdAt: 1, downloaded: false, verifiedAt: null, verifiedAgainst: null }, createdAt: 1 };
    expect(vaultPhase(v)).toBe('needs_kit');
    expect(vaultPhase({ ...v, kit: { ...v.kit, downloaded: true } })).toBe('needs_verification');
    expect(vaultPhase({ ...v, kit: { ...v.kit, downloaded: true, verifiedAt: 2, verifiedAgainst: 'local_record' } })).toBe('ready_to_build');
    expect(vaultPhase({ ...v, address: '0x00000000000000000000000000000000000a11ce' })).toBe('deployed');
  });
});
