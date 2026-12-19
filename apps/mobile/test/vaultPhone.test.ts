import { describe, expect, it } from 'vitest';
import { decodeFunctionData, keccak256 } from 'viem';
import { hexToBytes } from '@noble/hashes/utils.js';
import { mldsaKeygen, mldsaVerify, OMEGA_VAULT_CONTEXT, openContainer, recoveryDigest, ROLE_RECOVERY, toBase64Url, vaultAuthDigest, verifyVaultDigest, possessionDigest, wipe } from '@omega/crypto';
import { acceptOffer, PairingApprover, respondToOffer } from '../src/lib/pairingFlow';
import { createDeviceKey, createRecovery } from '../src/lib/vaultSetup';
import {
  allChecksPass,
  buildPhoneCancelRecoveryAction,
  buildPhoneCancelRecoveryTx,
  buildPhoneEnrollTx,
  buildPhoneFinalizeRecoveryTx,
  buildPhoneRevokeAction,
  buildPhoneRevokeTx,
  buildPhoneTransferTx,
  checkPhoneCancelRecoveryTx,
  checkPhoneEnrollTx,
  checkPhoneFinalizeRecoveryTx,
  checkPhoneRevokeTx,
  checkPhoneTransferTx,
  containerSigner,
  parseKitText,
  PHONE_VAULT_ABI,
  planPhoneWithdraw,
  planTotal,
  revokeBlocker,
  screenPhoneVaultTx,
  startPhoneRecovery,
  type PhoneVaultState,
} from '../src/lib/vaultPhone';

const VAULT = '0x00000000000000000000000000000000000c0ffe' as const;
const SINK = '0xb5f35aa91708c4f545b3510adaeb8b334f443a69' as const;
const TO = '0x000000000000000000000000000000000000e3f3' as const;
const FROM = '0x000000000000000000000000000000000000e3f2' as const;
const NOW = 1_900_000_000n;
const PASS = 'phone passphrase 22';
const domain = { chainId: 4663, vault: VAULT };
const phone = createDeviceKey({ passphrase: PASS, chainId: 4663 });
const sign = containerSigner(phone.container, PASS, domain);

function state(over: Partial<PhoneVaultState> = {}): PhoneVaultState {
  return { vault: VAULT, isOmegaVault: true, madeBy: null, nonce: 4n, recoveryNonce: 1n, recoveryKeyHash: `0x${'11'.repeat(32)}`, recoveryDelay: 2n * 86_400n, deviceEpoch: 0n, activeDeviceCount: 2, balance: 10n ** 18n, pending: { newDeviceKeyHash: `0x${'00'.repeat(32)}`, executeAfter: 0n }, phoneActive: true, chainNow: NOW, block: 1n, ...over };
}

describe('phone vault withdraw (TRANSFER + live Omega fee)', () => {
  it('takes the exact 10 bps fee OUT of the amount: net to the recipient, fee to the payments fee address (next nonce)', () => {
    const p = planPhoneWithdraw({ chainId: 4663, vault: VAULT, deviceKeyHash: phone.keyHash, asset: null, amount: 10n ** 17n, recipient: TO, nonce: 4n, expiry: NOW + 900n }, { bps: 10, deployed: true, sink: SINK });
    expect(p.actions).toHaveLength(2);
    expect(p.actions[0]!.amount).toBe(10n ** 17n - 10n ** 14n);
    expect(p.actions[0]!.recipient.toLowerCase()).toBe(TO);
    expect(p.actions[0]!.nonce).toBe(4n);
    expect(p.actions[1]!.amount).toBe(10n ** 14n);
    expect(planTotal(p)).toBe(10n ** 17n);
    expect(p.actions[1]!.recipient.toLowerCase()).toBe(SINK);
    expect(p.actions[1]!.nonce).toBe(5n);
    expect(p.omegaFee.text).toMatch(/0\.10%/);
    expect(p.lines.map((l) => l.label)).toEqual(['Omega fee', 'Signature 1', 'Signature 2']);
  });
  it('charges nothing (one signature) when the fee table is not live', () => {
    const p = planPhoneWithdraw({ chainId: 4663, vault: VAULT, deviceKeyHash: phone.keyHash, asset: null, amount: 10n ** 17n, recipient: TO, nonce: 0n, expiry: NOW + 900n }, { bps: 10, deployed: false });
    expect(p.actions).toHaveLength(1);
    expect(p.omegaFee.charged).toBe(false);
  });
  it('refuses 0 and sending to the vault itself', () => {
    expect(() => planPhoneWithdraw({ chainId: 4663, vault: VAULT, deviceKeyHash: phone.keyHash, asset: null, amount: 0n, recipient: TO, nonce: 0n, expiry: NOW + 900n }, { bps: 10, deployed: true, sink: SINK })).toThrow();
    expect(() => planPhoneWithdraw({ chainId: 4663, vault: VAULT, deviceKeyHash: phone.keyHash, asset: null, amount: 1n, recipient: VAULT, nonce: 0n, expiry: NOW + 900n }, { bps: 10, deployed: true, sink: SINK })).toThrow();
  });
  it('signs with the phone key (verifies against the action digest) and the built call passes every check', async () => {
    const [a] = planPhoneWithdraw({ chainId: 4663, vault: VAULT, deviceKeyHash: phone.keyHash, asset: null, amount: 10n ** 17n, recipient: TO, nonce: 4n, expiry: NOW + 900n }, { bps: 10, deployed: true, sink: SINK }).actions;
    const proof = await sign(a!);
    expect(keccak256(proof.publicKey)).toBe(phone.keyHash);
    expect(verifyVaultDigest(proof.publicKey, hexToBytes(vaultAuthDigest(domain, a!).slice(2)), proof.signature)).toBe(true);
    const tx = buildPhoneTransferTx(4663, VAULT, a!, proof);
    const checks = checkPhoneTransferTx(tx, VAULT, { amount: a!.amount, recipient: TO, asset: null, nonce: 4n, signerKeyHash: phone.keyHash });
    expect(allChecksPass(checks)).toBe(true);
    expect(screenPhoneVaultTx(FROM, tx).verdict).not.toBe('block');
    // A changed recipient in the calldata fails the review checks.
    const bad = { ...tx, data: tx.data.replace(TO.slice(2), 'f'.repeat(40)) as `0x${string}` };
    expect(allChecksPass(checkPhoneTransferTx(bad, VAULT, { amount: a!.amount, recipient: TO, asset: null, nonce: 4n, signerKeyHash: phone.keyHash }))).toBe(false);
    // Another vault address fails too.
    expect(allChecksPass(checkPhoneTransferTx({ ...tx, to: TO }, VAULT, { amount: a!.amount, recipient: TO, asset: null, nonce: 4n, signerKeyHash: phone.keyHash }))).toBe(false);
  });
  it('the signer refuses an action that names another key, and a wrong passphrase', async () => {
    const [a] = planPhoneWithdraw({ chainId: 4663, vault: VAULT, deviceKeyHash: `0x${'22'.repeat(32)}`, asset: null, amount: 1n, recipient: TO, nonce: 0n, expiry: NOW + 900n }, { bps: 0, deployed: true, sink: SINK }).actions;
    await expect(sign(a!)).rejects.toThrow(/not the one/);
    const [b] = planPhoneWithdraw({ chainId: 4663, vault: VAULT, deviceKeyHash: phone.keyHash, asset: null, amount: 1n, recipient: TO, nonce: 0n, expiry: NOW + 900n }, { bps: 0, deployed: true, sink: SINK }).actions;
    await expect(containerSigner(phone.container, 'wrong passphrase!', domain)(b!)).rejects.toThrow();
  });
});

describe('phone approves a new device (ENROLL_DEVICE)', () => {
  it('builds exactly the compared device, bound to the session; a swapped key fails', async () => {
    const approver = new PairingApprover({ chainId: 4663, vault: VAULT, approverKeyHash: phone.keyHash });
    const { qr } = approver.start(NOW);
    const b = respondToOffer(acceptOffer(qr, { nowSeconds: NOW + 1n }).offer, 'Laptop', { passphrase: 'laptop passphrase', kdf: { kind: 'argon2id', mKiB: 64, t: 1, p: 1 }, allowWeakKdf: true });
    const v = approver.addText(b.text, NOW + 2n);
    const action = approver.approve({ sasConfirmed: true, typedCode: b.sas, nonce: 4n, nowSeconds: NOW + 3n });
    const tx = buildPhoneEnrollTx(4663, VAULT, action, await sign(action), { publicKey: v.response.publicKey, possessionSignature: v.response.possessionSignature });
    const checks = checkPhoneEnrollTx(tx, VAULT, { newKeyHash: v.newDeviceKeyHash, challengeHash: v.challengeHash, nonce: 4n, signerKeyHash: phone.keyHash });
    expect(allChecksPass(checks)).toBe(true);
    expect(checkPhoneEnrollTx(tx, VAULT, { newKeyHash: `0x${'33'.repeat(32)}`, challengeHash: v.challengeHash, nonce: 4n, signerKeyHash: phone.keyHash }).find((c) => /compared/.test(c.label))!.ok).toBe(false);
    expect(() => approver.approve({ sasConfirmed: true, typedCode: '000 000', nonce: 4n, nowSeconds: NOW + 3n })).toThrow();
  });
});

describe('phone removes a device (REVOKE_DEVICE)', () => {
  it('blocks the last device and inactive keys before signing', () => {
    expect(revokeBlocker(state({ activeDeviceCount: 1 }), true)).toMatch(/only active device/);
    expect(revokeBlocker(state(), false)).toMatch(/not active/);
    expect(revokeBlocker(state(), true)).toBeNull();
  });
  it('removes exactly the key shown and moves no money', async () => {
    const target = `0x${'44'.repeat(32)}` as const;
    const a = buildPhoneRevokeAction({ deviceKeyHash: phone.keyHash, revokeKeyHash: target, nonce: 4n, expiry: NOW + 900n });
    const tx = buildPhoneRevokeTx(4663, VAULT, a, await sign(a));
    expect(decodeFunctionData({ abi: PHONE_VAULT_ABI, data: tx.data }).functionName).toBe('revokeDevice');
    expect(allChecksPass(checkPhoneRevokeTx(tx, VAULT, { revokeKeyHash: target, nonce: 4n, signerKeyHash: phone.keyHash }))).toBe(true);
    expect(allChecksPass(checkPhoneRevokeTx(tx, VAULT, { revokeKeyHash: `0x${'45'.repeat(32)}`, nonce: 4n, signerKeyHash: phone.keyHash }))).toBe(false);
    expect(allChecksPass(checkPhoneRevokeTx(tx, VAULT, { revokeKeyHash: target, nonce: 5n, signerKeyHash: phone.keyHash }))).toBe(false);
  });
});

describe('phone cancels a recovery (CANCEL_RECOVERY)', () => {
  it('cancels exactly the waiting recovery', async () => {
    const pendingKey = `0x${'55'.repeat(32)}` as const;
    const a = buildPhoneCancelRecoveryAction({ deviceKeyHash: phone.keyHash, pendingNewDeviceKeyHash: pendingKey, nonce: 4n, expiry: NOW + 900n });
    const tx = buildPhoneCancelRecoveryTx(4663, VAULT, a, await sign(a));
    expect(allChecksPass(checkPhoneCancelRecoveryTx(tx, VAULT, { pendingKeyHash: pendingKey, nonce: 4n, signerKeyHash: phone.keyHash }))).toBe(true);
    expect(allChecksPass(checkPhoneCancelRecoveryTx(tx, VAULT, { pendingKeyHash: `0x${'56'.repeat(32)}`, nonce: 4n, signerKeyHash: phone.keyHash }))).toBe(false);
    expect(() => buildPhoneCancelRecoveryAction({ deviceKeyHash: phone.keyHash, pendingNewDeviceKeyHash: `0x${'00'.repeat(32)}`, nonce: 4n, expiry: NOW + 900n })).toThrow();
  });
});

describe('recovery from the phone', () => {
  const kit = createRecovery({ passphrase: 'recovery passphrase long one', chainId: 4663 });
  const kitText = `omgk:${toBase64Url(kit.container)}`;

  it('reads the kit code and refuses other text', () => {
    expect(parseKitText(kitText)).toEqual(kit.container);
    expect(parseKitText(` ${kitText.slice(5)}\n`)).toEqual(kit.container);
    expect(() => parseKitText('omgk:abc')).toThrow(/recovery kit code/);
    expect(() => parseKitText(`omgk:${toBase64Url(new Uint8Array(165))}`)).toThrow(/recovery kit code/);
  });

  it('starts a recovery: new phone key, its proof, the kit signature for this vault and number; every check passes', () => {
    const st = state({ recoveryKeyHash: kit.recoveryKeyHash, recoveryNonce: 3n });
    const r = startPhoneRecovery({ chainId: 4663, state: st, kit: parseKitText(kitText), kitPassphrase: 'recovery passphrase long one', devicePassphrase: 'new phone passphrase' });
    expect(allChecksPass(r.checks)).toBe(true);
    expect(r.request.recoveryNonce).toBe(3n);
    expect(r.request.newDeviceKeyHash).toBe(r.device.keyHash);
    expect(r.request.expiry).toBe(NOW + 900n);
    const d = decodeFunctionData({ abi: PHONE_VAULT_ABI, data: r.tx.data });
    expect(d.functionName).toBe('initiateRecovery');
    const [req, rec, nd] = d.args as unknown as [{ challengeHash: `0x${string}` }, { pubkey: `0x${string}`; signature: `0x${string}` }, { pubkey: `0x${string}`; signature: `0x${string}` }];
    expect(keccak256(rec.pubkey)).toBe(kit.recoveryKeyHash);
    expect(verifyVaultDigest(hexToBytes(rec.pubkey.slice(2)), hexToBytes(recoveryDigest(domain, kit.recoveryKeyHash, r.request).slice(2)), hexToBytes(rec.signature.slice(2)))).toBe(true);
    expect(verifyVaultDigest(hexToBytes(nd.pubkey.slice(2)), hexToBytes(possessionDigest(domain, 1, r.device.keyHash, req.challengeHash).slice(2)), hexToBytes(nd.signature.slice(2)))).toBe(true);
    // The new phone key is sealed under its own passphrase.
    const { seed, header } = openContainer(r.device.container, 'new phone passphrase');
    expect(header.keyHash).toBe(r.device.keyHash);
    wipe(seed);
  });

  it('refuses a kit for another vault, a wrong kit passphrase, and a recovery already waiting', () => {
    expect(() => startPhoneRecovery({ chainId: 4663, state: state(), kit: kit.container, kitPassphrase: 'recovery passphrase long one', devicePassphrase: 'new phone passphrase' })).toThrow(/not the recovery key/);
    expect(() => startPhoneRecovery({ chainId: 4663, state: state({ recoveryKeyHash: kit.recoveryKeyHash }), kit: kit.container, kitPassphrase: 'wrong wrong wrong wrong', devicePassphrase: 'new phone passphrase' })).toThrow();
    expect(() => startPhoneRecovery({ chainId: 4663, state: state({ recoveryKeyHash: kit.recoveryKeyHash, pending: { newDeviceKeyHash: `0x${'66'.repeat(32)}`, executeAfter: NOW + 10n } }), kit: kit.container, kitPassphrase: 'recovery passphrase long one', devicePassphrase: 'new phone passphrase' })).toThrow(/already waiting/);
  });

  it('finish is only offered once the wait is over', () => {
    const tx = buildPhoneFinalizeRecoveryTx(4663, VAULT);
    const pending = { newDeviceKeyHash: `0x${'66'.repeat(32)}` as const, executeAfter: NOW + 100n };
    expect(allChecksPass(checkPhoneFinalizeRecoveryTx(tx, VAULT, { pending, chainNow: NOW }))).toBe(false);
    expect(allChecksPass(checkPhoneFinalizeRecoveryTx(tx, VAULT, { pending, chainNow: NOW + 100n }))).toBe(true);
  });

  it('the recovery key really is separate from the phone key (ML-DSA-65 context)', () => {
    const { seed } = openContainer(kit.container, 'recovery passphrase long one', { role: ROLE_RECOVERY });
    const kp = mldsaKeygen(seed);
    expect(keccak256(kp.publicKey)).not.toBe(phone.keyHash);
    expect(mldsaVerify(kp.publicKey, new Uint8Array(32), new Uint8Array(3309), OMEGA_VAULT_CONTEXT)).toBe(false);
    wipe(seed, kp.secretKey);
  });
});
