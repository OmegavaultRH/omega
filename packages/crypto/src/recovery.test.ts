import { describe, expect, it } from 'vitest';
import { hexToBytes } from '@noble/hashes/utils.js';
import {
  buildCancelRecoveryAction,
  buildRecoveryRequest,
  createRecoveryKit,
  formatRecoveryCountdown,
  recoveryDigest,
  recoveryPhase,
  RecoveryError,
  signRecoveryRequest,
  validateVaultAction,
  VAULT_ACTIONS,
  verifyVaultDigest,
  deviceKeyHash,
  mldsaKeygen,
  sealContainer,
  ROLE_DEVICE,
} from './index.ts';

const VAULT = '0x00000000000000000000000000000000000a11ce' as const;
const DOMAIN = { chainId: 4663, vault: VAULT };
const NEW_KEY = deviceKeyHash(mldsaKeygen(new Uint8Array(32).fill(7)).publicKey);
const PASS = 'a long recovery passphrase for tests';

describe('timelocked recovery (key-lifecycle §6.3, §8)', () => {
  it('builds a canonical request with fresh randomness and a bounded lifetime', () => {
    const a = buildRecoveryRequest({ newDeviceKeyHash: NEW_KEY, recoveryNonce: 3n, nowSeconds: 1_800_000_000n });
    const b = buildRecoveryRequest({ newDeviceKeyHash: NEW_KEY, recoveryNonce: 3n, nowSeconds: 1_800_000_000n });
    expect(a.expiry).toBe(1_800_000_900n);
    expect(a.recoveryNonce).toBe(3n);
    expect(a.challengeHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a.challengeHash).not.toBe(b.challengeHash);
    expect(() => buildRecoveryRequest({ newDeviceKeyHash: `0x${'0'.repeat(64)}`, recoveryNonce: 0n, nowSeconds: 1n })).toThrow(RecoveryError);
    expect(() => buildRecoveryRequest({ newDeviceKeyHash: NEW_KEY, recoveryNonce: 0n, nowSeconds: 1n, ttlSeconds: 7200n })).toThrow(/lifetime/);
    expect(() => buildRecoveryRequest({ newDeviceKeyHash: NEW_KEY, recoveryNonce: 0n, nowSeconds: 1n, challengeHash: `0x${'0'.repeat(64)}` })).toThrow(/challenge/);
  });

  it('signs with the vault recovery kit only; the signature verifies over the exact recovery digest', () => {
    const kit = createRecoveryKit({ passphrase: PASS, chainId: 4663 });
    const req = buildRecoveryRequest({ newDeviceKeyHash: NEW_KEY, recoveryNonce: 0n, nowSeconds: 1_800_000_000n, challengeHash: `0x${'ab'.repeat(32)}` });
    const s = signRecoveryRequest(kit.container, PASS, DOMAIN, kit.recoveryKeyHash, req);
    expect(s.keyHash).toBe(kit.recoveryKeyHash);
    expect(s.publicKey.length).toBe(1952);
    expect(s.signature.length).toBe(3309);
    expect(s.digest).toBe(recoveryDigest(DOMAIN, kit.recoveryKeyHash, req));
    expect(verifyVaultDigest(s.publicKey, hexToBytes(s.digest.slice(2)), s.signature)).toBe(true);
    // Any other nonce, chain or vault gives another digest: the signature does not carry over.
    expect(verifyVaultDigest(s.publicKey, hexToBytes(recoveryDigest(DOMAIN, kit.recoveryKeyHash, { ...req, recoveryNonce: 1n }).slice(2)), s.signature)).toBe(false);
    expect(verifyVaultDigest(s.publicKey, hexToBytes(recoveryDigest({ ...DOMAIN, chainId: 1 }, kit.recoveryKeyHash, req).slice(2)), s.signature)).toBe(false);
    // Another vault's kit, a wrong passphrase, or a device key container are refused before anything is signed.
    expect(() => signRecoveryRequest(kit.container, PASS, DOMAIN, `0x${'22'.repeat(32)}`, req)).toThrow(/not the recovery key/);
    expect(() => signRecoveryRequest(kit.container, 'wrong passphrase!!', DOMAIN, kit.recoveryKeyHash, req)).toThrow(/wrong passphrase/);
    const seed = new Uint8Array(32).fill(9);
    const device = sealContainer({ seed, passphrase: PASS, role: ROLE_DEVICE, chainId: 4663 });
    expect(() => signRecoveryRequest(device, PASS, DOMAIN, kit.recoveryKeyHash, req)).toThrow(/role/);
    expect(() => signRecoveryRequest(kit.container, PASS, DOMAIN, kit.recoveryKeyHash, { ...req, newDeviceKeyHash: kit.recoveryKeyHash })).toThrow(/differ/);
  }, 60_000);

  it('CANCEL_RECOVERY is canonical: only dataHash = the pending key', () => {
    const a = buildCancelRecoveryAction({ deviceKeyHash: `0x${'11'.repeat(32)}`, pendingNewDeviceKeyHash: NEW_KEY, nonce: 4n, expiry: 1_800_000_900n });
    expect(a.actionType).toBe(VAULT_ACTIONS.CANCEL_RECOVERY);
    expect(a.dataHash).toBe(NEW_KEY.toLowerCase());
    expect(a.amount).toBe(0n);
    expect(a.extra).toBe(`0x${'0'.repeat(64)}`);
    expect(() => validateVaultAction(a)).not.toThrow();
    expect(() => buildCancelRecoveryAction({ deviceKeyHash: `0x${'11'.repeat(32)}`, pendingNewDeviceKeyHash: `0x${'0'.repeat(64)}`, nonce: 4n, expiry: 1n })).toThrow(/no pending/);
  });

  it('phase and countdown follow the chain clock', () => {
    expect(recoveryPhase({ newDeviceKeyHash: `0x${'0'.repeat(64)}`, executeAfter: 0n }, 100n)).toEqual({ kind: 'none' });
    expect(recoveryPhase({ newDeviceKeyHash: NEW_KEY, executeAfter: 1000n }, 400n)).toMatchObject({ kind: 'waiting', secondsLeft: 600n });
    expect(recoveryPhase({ newDeviceKeyHash: NEW_KEY, executeAfter: 1000n }, 1000n)).toMatchObject({ kind: 'ready' });
    expect(formatRecoveryCountdown(2n * 86_400n + 3n * 3600n + 4n * 60n + 5n)).toBe('2 d 03 h 04 m');
    expect(formatRecoveryCountdown(3n * 3600n + 61n)).toBe('3 h 01 m 01 s');
    expect(formatRecoveryCountdown(-5n)).toBe('0 m 00 s');
  });
});
