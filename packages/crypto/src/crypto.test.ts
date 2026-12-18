import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { hexToBytes } from '@noble/hashes/utils.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { keccak256, toBytes } from 'viem';
import {
  ContainerError, DEVICE_KDF_OWASP_FLOOR, OMGK_TOTAL_LEN, ROLE_DEVICE, ROLE_RECOVERY, fromBase64Url, keyHashOfSeed, needsMigration, openContainer,
  parseContainerHeader, rewrapContainer, sealContainer, toBase64Url, kdfMeetsPolicy,
} from './container.ts';
import {
  ACTION_TYPEHASH, AuthPayloadError, DOMAIN_TYPEHASH, POSSESSION_TYPEHASH, RECOVERY_TYPEHASH, buildVaultAction, describeVaultAction, domainSeparator,
  encodeVaultAuthPayload, selectorToExtra, structHash, validateVaultAction, vaultAuthDigest, vaultAuthDigestViaViem, type VaultAction,
} from './authPayload.ts';
import { buildAuthVectors } from './authVectors.ts';
import { deviceKeyHash, mldsaKeygen, verifyVaultDigest } from './mldsa.ts';
import {
  FrameAssembler, PAIRING_TYPEHASH, PairingError, PairingSessionStore, buildEnrollAction, createPairingOffer, createPairingResponse, decodePairingResponse,
  encodePairingOffer, encodePairingResponse, pairingChallengeHash, pairingSas, parsePairingOffer, toResponseFrames, verifyPairingResponse,
} from './pairing.ts';
import { createRecoveryKit, verifyRecoveryKit } from './backup.ts';
import { redact, redactString, redactingLogger } from './redact.ts';
import { createLocalVaultSigner, SignerError } from './signer.ts';

/** Fast params for tests only. */
const WEAK = { kdf: { kind: 'scrypt' as const, log2N: 10, r: 8, p: 1 }, allowWeakKdf: true };
const WEAK_ARGON = { kdf: { kind: 'argon2id' as const, mKiB: 64, t: 1, p: 1 }, allowWeakKdf: true };
const VAULT = '0x1000000000000000000000000000000000000001' as const;
const seed = new Uint8Array(32).fill(9);

describe('encrypted key container OMGK v1 (key-lifecycle §3)', () => {
  it('round trip with argon2id and scrypt; layout is byte-exact', () => {
    for (const opts of [WEAK, WEAK_ARGON]) {
      const c = sealContainer({ seed, passphrase: 'correct horse', role: ROLE_DEVICE, chainId: 46630, vault: VAULT, ...opts });
      expect(c.length).toBe(OMGK_TOTAL_LEN);
      expect(new TextDecoder().decode(c.subarray(0, 4))).toBe('OMGK');
      expect([c[4], c[5], c[6], c[7]]).toEqual([1, 1, 0x41, opts.kdf.kind === 'argon2id' ? 1 : 2]);
      const h = parseContainerHeader(c);
      expect(h.chainId).toBe(46630n);
      expect(h.vault).toBe(VAULT);
      expect(h.keyHash).toBe(deviceKeyHash(ml_dsa65.keygen(seed).publicKey));
      expect(openContainer(c, 'correct horse', { allowBelowPolicy: true, role: ROLE_DEVICE, chainId: 46630, vault: VAULT }).seed).toEqual(seed);
    }
  });
  it('NFKC passphrase normalization', () => {
    const c = sealContainer({ seed, passphrase: 'ｐａｓｓ', role: ROLE_DEVICE, chainId: 1, ...WEAK });
    expect(openContainer(c, 'pass', { allowBelowPolicy: true }).seed).toEqual(seed);
  });
  it('tampering with every header byte, the ciphertext, or the passphrase fails', () => {
    const c = sealContainer({ seed, passphrase: 'pw', role: ROLE_DEVICE, chainId: 46630, vault: VAULT, ...WEAK });
    expect(() => openContainer(c, 'wrong', { allowBelowPolicy: true })).toThrow(ContainerError);
    // KDF params (8..16) can be forced huge by tampering; cap the cost for the test by skipping kdfA high bytes only.
    for (let i = 0; i < OMGK_TOTAL_LEN; i++) {
      if (i >= 8 && i <= 11) continue; // scrypt log2N: covered below
      const t = c.slice();
      t[i]! ^= 0x01;
      expect(() => openContainer(t, 'pw', { allowBelowPolicy: true }), `byte ${i}`).toThrow();
    }
    const t = c.slice();
    t[11] = 11; // log2N 10 -> 11: valid but different KEK
    expect(() => openContainer(t, 'pw', { allowBelowPolicy: true })).toThrow(/wrong passphrase|corrupted/);
  });
  it('binding expectations and keyHash check', () => {
    const c = sealContainer({ seed, passphrase: 'pw', role: ROLE_DEVICE, chainId: 46630, vault: VAULT, ...WEAK });
    expect(() => openContainer(c, 'pw', { allowBelowPolicy: true, chainId: 4663 })).toThrow(/different chain/);
    expect(() => openContainer(c, 'pw', { allowBelowPolicy: true, vault: '0x1000000000000000000000000000000000000002' })).toThrow(/different vault/);
    expect(() => openContainer(c, 'pw', { allowBelowPolicy: true, role: ROLE_RECOVERY })).toThrow(/different role/);
    expect(() => openContainer(c, 'pw', { allowBelowPolicy: true, keyHash: `0x${'00'.repeat(32)}` })).toThrow(/different key/);
  });
  it('policy: weak KDF / short passphrase refused; recovery needs 256 MiB argon2id', () => {
    expect(() => sealContainer({ seed, passphrase: 'long enough pass', role: ROLE_DEVICE, chainId: 1, kdf: WEAK.kdf })).toThrow(/below the minimum/);
    expect(() => sealContainer({ seed, passphrase: 'short', role: ROLE_DEVICE, chainId: 1, kdf: { kind: 'scrypt', log2N: 17, r: 8, p: 1 } })).toThrow(/passphrase/);
    expect(kdfMeetsPolicy(ROLE_DEVICE, DEVICE_KDF_OWASP_FLOOR)).toBe(true);
    expect(kdfMeetsPolicy(ROLE_DEVICE, { kind: 'argon2id', mKiB: 19_455, t: 2, p: 1 })).toBe(false);
    expect(kdfMeetsPolicy(ROLE_RECOVERY, DEVICE_KDF_OWASP_FLOOR)).toBe(false);
    expect(() => parseContainerHeader(new Uint8Array(10))).toThrow(/165 bytes/);
    expect(fromBase64Url(toBase64Url(new Uint8Array([0, 255, 7])))).toEqual(new Uint8Array([0, 255, 7]));
  });
  it('re-wrap binds the created vault and refuses re-binding to another vault', () => {
    const c = sealContainer({ seed, passphrase: 'pw', role: ROLE_DEVICE, chainId: 46630, ...WEAK });
    expect(needsMigration(c).reasons).toContain('not yet bound to a vault address');
    const bound = rewrapContainer(c, 'pw', { vault: VAULT, allowWeakKdf: true });
    expect(parseContainerHeader(bound).vault).toBe(VAULT);
    expect(openContainer(bound, 'pw', { allowBelowPolicy: true }).seed).toEqual(seed);
    expect(() => rewrapContainer(bound, 'pw', { vault: '0x1000000000000000000000000000000000000002', allowWeakKdf: true })).toThrow(/another vault/);
    expect(() => rewrapContainer(bound, 'pw', {})).toThrow(/below the minimum/); // never re-seals under weak params by default
  });
});

describe('vault payloads (key-lifecycle §6, OmegaVaultTypes.sol)', () => {
  const kp = mldsaKeygen(new Uint8Array(32).fill(1));
  const dkh = deviceKeyHash(kp.publicKey);
  const domain = { chainId: 46630, vault: VAULT };
  const a = buildVaultAction('TRANSFER', { deviceKeyHash: dkh, recipient: '0x000000000000000000000000000000000000bEEF', amount: 5n, nonce: 0n, expiry: 2_000_000_000n });
  it('typehashes and the §6.5 spec vector match the document', () => {
    expect(DOMAIN_TYPEHASH).toBe('0x8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f');
    expect(ACTION_TYPEHASH).toBe('0xad7c52fbec6a4044c0a5e09ec90bccc52e3cc23a1e5126ef56e43ae24dbce07e');
    expect(POSSESSION_TYPEHASH).toBe('0x5c6c88ad300a3f0b250024542c1551b94add19681a42315988da7313dd5fef9c');
    expect(RECOVERY_TYPEHASH).toBe('0x34087744a069e94e49c893ff271efed8a16a0a23078dd3cbde6b0649465057e1');
    expect(PAIRING_TYPEHASH).toBe('0xa8c9724df7667b47e2d9c19d0b34da46b82e6dea2635b8900a48953a129349f9');
    const d = { chainId: 46630, vault: '0x00000000000000000000000000000000000A11cE' as const };
    const v = buildVaultAction('TRANSFER', { deviceKeyHash: `0x${'11'.repeat(32)}`, recipient: '0x2222222222222222222222222222222222222222', amount: 10n ** 18n, nonce: 7n, expiry: 1_900_000_000n });
    expect(domainSeparator(d)).toBe('0xeacba95f4690155a2f761990eea3bb63e239dbbdf277e4dbb6d8d27cc46beda7');
    expect(structHash(v)).toBe('0x3c5e948a2153c1d02e821bd2ec72dd8d74f88be10be17fd828a0c4c4042ec51b');
    expect(vaultAuthDigest(d, v)).toBe('0x19ef67fdb715460ee09376abee27ce8c6bfc439c019a57ef16d866f2b112bf24');
  });
  it('manual encoding matches viem EIP-712 hashTypedData', () => {
    expect(vaultAuthDigest(domain, a)).toBe(vaultAuthDigestViaViem(domain, a));
    expect((encodeVaultAuthPayload(a).length - 2) / 2).toBe(13 * 32);
  });
  it('binds every field; chain/vault replay differs', () => {
    const base = vaultAuthDigest(domain, a);
    expect(vaultAuthDigest({ ...domain, chainId: 4663 }, a)).not.toBe(base);
    expect(vaultAuthDigest({ ...domain, vault: '0x1000000000000000000000000000000000000002' }, a)).not.toBe(base);
    for (const [k, v] of Object.entries({ amount: 6n, nonce: 1n, expiry: 2_000_000_001n, maxFee: 1n, recipient: '0x000000000000000000000000000000000000beee', feeRecipient: '0x000000000000000000000000000000000000beee' }) as [keyof VaultAction, never][]) {
      expect(vaultAuthDigest(domain, { ...a, [k]: v })).not.toBe(base);
    }
  });
  it('canonical-form validation mirrors the contract', () => {
    expect(() => validateVaultAction({ ...a, target: '0x3000000000000000000000000000000000000003' })).toThrow(AuthPayloadError);
    expect(() => validateVaultAction({ ...a, actionType: 99 })).toThrow(/unknown action/);
    expect(() => validateVaultAction({ ...a, actionType: 0 })).toThrow(/unknown action/);
    expect(() => validateVaultAction({ ...a, expiry: 1n << 64n })).toThrow(/uint64/);
    expect(() => validateVaultAction(a, { domain: { ...domain, vault: '0x000000000000000000000000000000000000bEEF' } })).toThrow(/vault itself/);
    expect(() => validateVaultAction(a, { nowSeconds: 2_000_000_001n })).toThrow(/expired/);
    expect(() => validateVaultAction(a, { nowSeconds: 1_000_000_000n })).toThrow(/too far/);
    expect(() => buildVaultAction('EXECUTE', { deviceKeyHash: dkh, nonce: 0n, expiry: 10n })).toThrow(/required for EXECUTE/);
    expect(() => buildVaultAction('APPROVE', { deviceKeyHash: dkh, asset: VAULT, recipient: VAULT, amount: (1n << 256n) - 1n, nonce: 0n, expiry: 10n })).toThrow(/unlimited/);
    expect(() => selectorToExtra('0x1234')).toThrow();
    expect(describeVaultAction(domain, a)).toContain('TRANSFER on chain 46630');
  });
  it('TRANSFER_NFT (type 9): builder, canonical zeros, vault-address rules, description', () => {
    const NFT = '0x4000000000000000000000000000000000000004' as const;
    const BEEF = '0x000000000000000000000000000000000000bEEF' as const;
    const n = buildVaultAction('TRANSFER_NFT', { deviceKeyHash: dkh, asset: NFT, amount: 0n, recipient: BEEF, nonce: 3n, expiry: 2_000_000_000n }, { domain });
    expect(n).toMatchObject({ actionType: 9, asset: NFT, amount: 0n, recipient: BEEF, target: `0x${'0'.repeat(40)}`, dataHash: `0x${'0'.repeat(64)}`, extra: `0x${'0'.repeat(64)}` });
    expect(vaultAuthDigest(domain, n)).toBe(vaultAuthDigestViaViem(domain, n));
    // Same fields under TRANSFER (type 1) give a different digest: the type is bound.
    expect(vaultAuthDigest(domain, { ...n, actionType: 1 })).not.toBe(vaultAuthDigest(domain, n));
    expect(vaultAuthDigest(domain, { ...n, amount: 1n })).not.toBe(vaultAuthDigest(domain, n));
    expect(() => buildVaultAction('TRANSFER_NFT', { deviceKeyHash: dkh, recipient: BEEF, amount: 1n, nonce: 0n, expiry: 10n })).toThrow(/asset is required for TRANSFER_NFT/);
    expect(() => buildVaultAction('TRANSFER_NFT', { deviceKeyHash: dkh, asset: NFT, amount: 1n, nonce: 0n, expiry: 10n })).toThrow(/recipient is required/);
    expect(() => validateVaultAction({ ...n, recipient: VAULT }, { domain })).toThrow(/vault itself/);
    expect(() => validateVaultAction({ ...n, asset: VAULT }, { domain })).toThrow(/NFT token cannot be the vault/);
    expect(describeVaultAction(domain, n)).toContain(`send NFT ${NFT} token id 0 to ${BEEF}`);
  });
  it('TRANSFER_NFT canonicalization (randomized): any non-zero unused field is rejected, any tokenId is accepted', () => {
    const rnd = (bytes: number) => `0x${Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('')}` as `0x${string}`;
    const base = buildVaultAction('TRANSFER_NFT', { deviceKeyHash: dkh, asset: '0x4000000000000000000000000000000000000004', amount: 1n, recipient: '0x000000000000000000000000000000000000bEEF', nonce: 0n, expiry: 2_000_000_000n });
    for (let i = 0; i < 256; i++) {
      const id = BigInt(rnd(32));
      expect(() => validateVaultAction({ ...base, amount: id })).not.toThrow();
      let addr = rnd(20);
      if (/^0x0+$/.test(addr)) addr = '0x0000000000000000000000000000000000000001';
      let b32 = rnd(32);
      if (/^0x0+$/.test(b32)) b32 = `0x${'0'.repeat(63)}1`;
      expect(() => validateVaultAction({ ...base, target: addr })).toThrow(/target must be zero for TRANSFER_NFT/);
      expect(() => validateVaultAction({ ...base, dataHash: b32 })).toThrow(/dataHash must be zero for TRANSFER_NFT/);
      expect(() => validateVaultAction({ ...base, extra: b32 })).toThrow(/extra must be zero for TRANSFER_NFT/);
    }
  });
  it('shared vector file is current; valid cases verify; invalid cases are rejected', () => {
    const file = JSON.parse(readFileSync(new URL('../test-vectors/auth-payload.json', import.meta.url), 'utf8'));
    expect(file).toEqual(JSON.parse(JSON.stringify(buildAuthVectors())));
    const pk = hexToBytes(file.keys[0].publicKey.slice(2));
    const big = (x: Record<string, unknown>) => ({ ...x, amount: BigInt(x.amount as string), maxFee: BigInt(x.maxFee as string), nonce: BigInt(x.nonce as string), expiry: BigInt(x.expiry as string) }) as VaultAction;
    expect(file.valid.find((v: { name: string }) => v.name === 'spec_6_5').digest).toBe('0x19ef67fdb715460ee09376abee27ce8c6bfc439c019a57ef16d866f2b112bf24');
    for (const v of file.valid) {
      const act = big(v.action);
      expect(vaultAuthDigest(v.domain, act)).toBe(v.digest);
      expect(vaultAuthDigestViaViem(v.domain, act)).toBe(v.digest);
      expect(verifyVaultDigest(pk, toBytes(v.digest), hexToBytes(v.signature.slice(2)))).toBe(true);
    }
    for (const v of file.invalid) expect(() => validateVaultAction(big(v.action), v.domain ? { domain: v.domain } : {}), v.name).toThrow(v.reason.split(' (')[0]);
  });
});

describe('QR pairing (key-lifecycle §5)', () => {
  const a = mldsaKeygen();
  const b = mldsaKeygen();
  const aKh = deviceKeyHash(a.publicKey);
  const now = 1_800_000_000n;
  const supported = [46630, 4663, 31337];
  it('full flow: offer → response (frames) → verify → SAS match → ENROLL_DEVICE action', () => {
    const store = new PairingSessionStore();
    const offer = createPairingOffer({ chainId: 46630, vault: VAULT, approverKeyHash: aKh, nowSeconds: now });
    store.add(offer);
    const uri = encodePairingOffer(offer);
    expect(uri).toMatch(/^omega-pair:v1\?c=46630&v=0x[0-9a-f]{40}&s=[0-9a-f]{32}&ch=[0-9a-f]{64}&e=\d+&a=[0-9a-f]{16}$/);
    const parsed = parsePairingOffer(uri, { supportedChainIds: supported, nowSeconds: now + 5n });
    const onB = createPairingResponse(parsed, b, 'Pixel 8');
    const frames = toResponseFrames(encodePairingResponse(onB.response));
    expect(frames.length).toBe(Math.ceil((1 + 16 + 1952 + 3309 + 1 + 7) / 600));
    const asm = new FrameAssembler();
    let bytes: Uint8Array | null = null;
    for (const f of [...frames].reverse()) bytes = asm.add(f) ?? bytes;
    const onA = verifyPairingResponse(decodePairingResponse(bytes!), store, now + 10n);
    expect(onA.sas).toBe(onB.sas);
    expect(onA.sas).toMatch(/^\d{3} \d{3}$/);
    expect(onA.newDeviceKeyHash).toBe(onB.keyHash);
    const action = buildEnrollAction(onA, store, { approverKeyHash: aKh, nonce: 3n, nowSeconds: now + 20n });
    expect(action).toMatchObject({ actionType: 4, dataHash: onB.keyHash, extra: onB.challengeHash, expiry: offer.expiry });
    // single use
    expect(() => verifyPairingResponse(decodePairingResponse(bytes!), store, now + 30n)).toThrow(/already used/);
  });
  it('strict offer parsing', () => {
    const offer = createPairingOffer({ chainId: 46630, vault: VAULT, approverKeyHash: aKh, nowSeconds: now });
    const uri = encodePairingOffer(offer);
    const p = (u: string, t = now) => parsePairingOffer(u, { supportedChainIds: supported, nowSeconds: t });
    expect(() => p(uri.replace('v1', 'v2'))).toThrow(/version/);
    expect(() => p(uri.replace(/&a=[0-9a-f]+/, ''))).toThrow(/missing field a/);
    expect(() => p(uri.replace('c=46630', 'c=1'))).toThrow(PairingError);
    expect(() => p(uri, offer.expiry + 1n)).toThrow(/expired/);
    expect(() => p(uri, now - 400n)).toThrow(/too far/);
    expect(() => p(uri.replace(/v=0x[0-9a-f]{40}/, 'v=0xABC'))).toThrow(/malformed/);
    expect(() => p(`${uri}&c=1`)).toThrow(/malformed/);
  });
  it('substituted key, tampered label, expiry, unknown session are rejected; SAS changes with the key', () => {
    const store = new PairingSessionStore();
    const offer = createPairingOffer({ chainId: 46630, vault: VAULT, approverKeyHash: aKh, nowSeconds: now });
    store.add(offer);
    const r = createPairingResponse(offer, b, 'Pixel').response;
    const attacker = mldsaKeygen();
    expect(() => verifyPairingResponse({ ...r, publicKey: attacker.publicKey }, store, now)).toThrow(/possession/);
    expect(() => verifyPairingResponse({ ...r, label: 'Pixel 2' }, store, now)).toThrow(/possession/);
    const attackerR = createPairingResponse(offer, attacker, 'Pixel');
    expect(attackerR.sas).not.toBe(createPairingResponse(offer, b, 'Pixel').sas);
    expect(() => verifyPairingResponse(r, store, offer.expiry + 1n)).toThrow(/expired/);
    expect(() => verifyPairingResponse({ ...r, sessionId: `0x${'00'.repeat(16)}` }, store, now)).toThrow(/unknown/);
    expect(() => createPairingResponse(offer, b, 'x'.repeat(65))).toThrow(/64 bytes/);
    expect(() => createPairingResponse(offer, b, 'Pixel‮8')).toThrow(/bidi/);
  });
  it('vectors: challengeHash and SAS reproduce from the shared file', () => {
    const f = JSON.parse(readFileSync(new URL('../test-vectors/auth-payload.json', import.meta.url), 'utf8')).pairing;
    const ch = pairingChallengeHash({ ...f.offer, expiry: BigInt(f.offer.expiry) }, f.newDeviceKeyHash, f.label);
    expect(ch).toBe(f.challengeHash);
    expect(pairingSas(ch)).toBe(f.sas);
    expect(keccak256(toBytes('x'))).toMatch(/^0x/);
  });
});

describe('recovery kit and backup verification (key-lifecycle §8)', () => {
  it('verifies against the on-chain recoveryKeyHash without producing a signature', () => {
    const kit = createRecoveryKit({ passphrase: 'a long recovery passphrase', chainId: 46630, vault: VAULT, ...WEAK_ARGON });
    expect(parseContainerHeader(kit.container).role).toBe(ROLE_RECOVERY);
    expect(kit.warning).toContain('nobody');
    expect(verifyRecoveryKit(kit.container, 'a long recovery passphrase', kit.recoveryKeyHash)).toEqual({ ok: true, belowPolicy: true });
    expect(verifyRecoveryKit(kit.container, 'wrong', kit.recoveryKeyHash)).toEqual({ ok: false, reason: 'wrong_passphrase_or_corrupted' });
    expect(verifyRecoveryKit(kit.container, 'a long recovery passphrase', `0x${'22'.repeat(32)}`)).toEqual({ ok: false, reason: 'different_key' });
    const device = sealContainer({ seed, passphrase: 'pw', role: ROLE_DEVICE, chainId: 1, ...WEAK });
    expect(verifyRecoveryKit(device, 'pw', keyHashOfSeed(seed))).toEqual({ ok: false, reason: 'not_a_recovery_kit' });
    expect(verifyRecoveryKit(new Uint8Array(3), 'pw', kit.recoveryKeyHash)).toEqual({ ok: false, reason: 'malformed' });
    expect(() => createRecoveryKit({ passphrase: 'a long recovery passphrase', chainId: 1, kdf: { kind: 'argon2id', mKiB: 65_536, t: 3, p: 1 } })).toThrow(/below the minimum/);
  });
});

describe('local vault signer', () => {
  const kp = ml_dsa65.keygen(seed);
  const container = sealContainer({ seed, passphrase: 'pw', role: ROLE_DEVICE, chainId: 46630, vault: VAULT, ...WEAK });
  const binding = { role: ROLE_DEVICE, chainId: 46630, vault: VAULT } as const;
  const req = { payload: new Uint8Array([1]), digest: new Uint8Array(32).fill(3), summary: 'TRANSFER …' };
  it('signs after unlock, verifies locally, refuses when revoked/cancelled/wrong password/wrong key; logs nothing', async () => {
    const log = vi.spyOn(console, 'log');
    const err = vi.spyOn(console, 'error');
    const seen: string[] = [];
    const s = createLocalVaultSigner({ container, binding: { ...binding, allowBelowPolicy: true }, publicKey: kp.publicKey, requestUnlock: async (sum) => (seen.push(sum), 'pw') });
    const sig = await s.sign(req);
    expect(verifyVaultDigest(kp.publicKey, req.digest, sig)).toBe(true);
    expect(seen).toEqual(['TRANSFER …']);
    await expect(createLocalVaultSigner({ container, binding: { ...binding, allowBelowPolicy: true }, publicKey: kp.publicKey, requestUnlock: async () => null }).sign(req)).rejects.toMatchObject({ code: 'user_cancelled' });
    await expect(createLocalVaultSigner({ container, binding: { ...binding, allowBelowPolicy: true }, publicKey: kp.publicKey, requestUnlock: async () => 'bad' }).sign(req)).rejects.toMatchObject({ code: 'locked' });
    await expect(createLocalVaultSigner({ container, binding: { ...binding, allowBelowPolicy: true }, publicKey: kp.publicKey, requestUnlock: async () => 'pw', isRevoked: async () => true }).sign(req)).rejects.toBeInstanceOf(SignerError);
    await expect(createLocalVaultSigner({ container, binding: { ...binding, allowBelowPolicy: true }, publicKey: mldsaKeygen().publicKey, requestUnlock: async () => 'pw' }).sign(req)).rejects.toMatchObject({ code: 'locked' });
    expect(Object.keys(s)).not.toContain('secretKey');
    expect(log).not.toHaveBeenCalled();
    expect(err).not.toHaveBeenCalled();
  });
});

describe('redaction', () => {
  it('redacts sensitive keys, blobs, phrases and masks addresses', () => {
    const out = redact({
      privateKey: '0x' + 'ab'.repeat(32), password: 'hunter2', nested: { seed: new Uint8Array(32), note: 'n', ok: 1n },
      recipient: '0x1234567890abcdef1234567890abcdef12345678', sig: 'x', txHash: '0x' + 'cd'.repeat(32),
      msg: 'abandon ability able about above absent absorb abstract absurd abuse access accident', blob: '0x' + 'ef'.repeat(1952),
      err: new Error('failed with Bearer abcdefghijklmnop'),
    }) as Record<string, any>;
    expect(out.privateKey).toBe('[REDACTED]');
    expect(out.password).toBe('[REDACTED]');
    expect(out.nested).toEqual({ seed: '[REDACTED]', note: '[REDACTED]', ok: '1' });
    expect(out.recipient).toBe('0x1234…5678');
    expect(out.sig).toBe('[REDACTED]');
    expect(out.txHash).toBe('0x' + 'cd'.repeat(32));
    expect(out.msg).toBe('[REDACTED phrase]');
    expect(out.blob).toBe('[REDACTED hex 1952B]');
    expect(out.err.message).toBe('failed with Bearer [REDACTED]');
    expect(redactString(`backup: ${'ABCD-'.repeat(14)}EF`)).toBe('backup: [REDACTED backup code]');
    expect(redactString('scan omega-pair:v1?c=46630&v=0x1&s=ab now')).toBe('scan omega-pair:v1?[REDACTED] now');
    expect(redactString('https://rpc.x/?apikey=SECRET&a=1')).toBe('https://rpc.x/?apikey=[REDACTED]&a=1');
    const lines: unknown[] = [];
    redactingLogger((...a: unknown[]) => lines.push(...a))({ mnemonic: 'x' });
    expect(lines).toEqual([{ mnemonic: '[REDACTED]' }]);
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    expect(redact(circ)).toEqual({ self: '[circular]' });
  });
});
