import { describe, expect, it } from 'vitest';
import { hexToBytes } from 'viem';
import { buildRecoveryRequest, PairingApprover, parseContainerHeader, recoveryDigest, verifyVaultDigest } from '@omega/crypto';
import { answerPairing, createDeviceKey, createRecovery, runKeyOp, signRecovery } from './keyOps.ts';

const VAULT = '0x00000000000000000000000000000000000a11ce' as const;
const NOW = Math.floor(Date.now() / 1000);

describe('key worker: pairing answer (new device) and recovery signature', () => {
  it('answerPairing makes a fresh key bound to the vault and an answer the vault device accepts', () => {
    const approver = new PairingApprover({ chainId: 4663, vault: VAULT, approverKeyHash: `0x${'5e'.repeat(32)}` });
    const { qr } = approver.start(BigInt(NOW));
    const a = answerPairing(qr, 'Laptop', 'device passphrase 2', NOW);
    expect(a.vault).toBe(VAULT);
    expect(a.chainId).toBe(4663);
    const h = parseContainerHeader(a.container);
    expect(h).toMatchObject({ role: 1, chainId: 4663n, vault: VAULT, keyHash: a.keyHash, kdf: { kind: 'argon2id', mKiB: 65_536 } });
    const v = approver.addText(a.text, BigInt(NOW));
    expect(v.sas).toBe(a.sas);
    expect(v.newDeviceKeyHash).toBe(a.keyHash);
    // Same path through the worker dispatcher; an unsupported chain or an expired offer is refused.
    expect(() => runKeyOp({ op: 'answerPairing', offer: qr.replace('c=4663', 'c=1'), label: 'x', passphrase: 'device passphrase 2', nowSeconds: NOW })).toThrow(/not supported/);
    expect(() => answerPairing(qr, 'Laptop', 'device passphrase 2', NOW + 10_000)).toThrow(/expired/);
    expect(() => answerPairing(qr, 'Laptop', 'short', NOW)).toThrow(/10 characters/);
  }, 300_000);

  it('signRecovery signs the recovery digest with the kit, only for the vault’s registered recovery key', () => {
    const kit = createRecovery('recovery passphrase long enough', 4663);
    const dev = createDeviceKey('new device passphrase', 4663);
    const req = buildRecoveryRequest({ newDeviceKeyHash: dev.keyHash, recoveryNonce: 0n, nowSeconds: BigInt(NOW) });
    const s = signRecovery(kit.container, 'recovery passphrase long enough', { chainId: 4663, vault: VAULT }, kit.recoveryKeyHash, req);
    expect(s.keyHash).toBe(kit.recoveryKeyHash);
    expect(s.digest).toBe(recoveryDigest({ chainId: 4663, vault: VAULT }, kit.recoveryKeyHash, req));
    expect(verifyVaultDigest(s.publicKey, hexToBytes(s.digest), s.signature)).toBe(true);
    expect(() => signRecovery(kit.container, 'recovery passphrase long enough', { chainId: 4663, vault: VAULT }, dev.keyHash, req)).toThrow(/not the recovery key/);
    expect(() => signRecovery(dev.container, 'new device passphrase', { chainId: 4663, vault: VAULT }, kit.recoveryKeyHash, req)).toThrow(/role/);
  }, 600_000);
});
