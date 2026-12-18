import { describe, expect, it } from 'vitest';
import { hexToBytes, keccak256 } from 'viem';
import {
  buildCancelRecoveryAction,
  buildLpWithdrawAction,
  buildRecoveryRequest,
  createPairingAnswer,
  DEVICE_KDF_OWASP_FLOOR,
  deviceKeyHash,
  LP_COLLECT_ALL,
  lpTermsHash,
  mldsaKeygen,
  PairingApprover,
  parsePairingOffer,
  possessionDigest,
  recoveryDigest,
  signVaultDigest,
  vaultAuthDigest,
  type LpWithdrawTerms,
  type VaultAction,
} from '@omega/crypto';
import {
  buildCancelRecoveryTx,
  buildEnrollDeviceTx,
  buildFinalizeRecoveryTx,
  buildInitiateRecoveryTx,
  buildPositionDepositTx,
  buildTransferNftAction,
  buildTransferNftTx,
  buildWithdrawLiquidityTx,
  checkCancelRecoveryTx,
  checkEnrollDeviceTx,
  checkFinalizeRecoveryTx,
  checkInitiateRecoveryTx,
  checkPositionDepositTx,
  checkTransferNftTx,
  checkWithdrawLiquidityTx,
  minWithSlippage,
  screenVaultTx,
  vaultStepFeeText,
} from './vaultActions.ts';

const CHAIN = 4663;
const VAULT = '0x00000000000000000000000000000000000a11ce' as const;
const DOMAIN = { chainId: CHAIN, vault: VAULT };
const NPM = '0x73991a25c818bf1f1128deaab1492d45638de0d3' as const;
const WALLET = '0x000000000000000000000000000000000000e2e9' as const;
const NOW = 1_800_000_000n;
const A = mldsaKeygen(new Uint8Array(32).fill(1));
const AH = deviceKeyHash(A.publicKey);
const allOk = (c: { ok: boolean }[]) => c.every((x) => x.ok);
const sign = (kp: typeof A, d: `0x${string}`) => signVaultDigest(kp.secretKey, hexToBytes(d));

describe('ENROLL_DEVICE from a real pairing (link a second device)', () => {
  it('builds enrollDevice with the approver signature and the new device proof; checks catch substitution', () => {
    const approver = new PairingApprover({ chainId: CHAIN, vault: VAULT, approverKeyHash: AH });
    const { qr } = approver.start(NOW);
    const answer = createPairingAnswer(parsePairingOffer(qr, { supportedChainIds: [CHAIN], nowSeconds: NOW }), 'Laptop', { passphrase: 'device passphrase 2', kdf: DEVICE_KDF_OWASP_FLOOR });
    const v = approver.addText(answer.text, NOW);
    const action = approver.approve({ sasConfirmed: true, typedCode: answer.sas, nonce: 3n, nowSeconds: NOW });
    const proof = { publicKey: A.publicKey, signature: sign(A, vaultAuthDigest(DOMAIN, action)) };
    const tx = buildEnrollDeviceTx(CHAIN, VAULT, action, proof, { publicKey: v.response.publicKey, possessionSignature: v.response.possessionSignature });
    expect(tx.to).toBe(VAULT);
    expect(tx.value).toBe(0n);
    const expect_ = { newKeyHash: answer.keyHash, challengeHash: v.challengeHash, nonce: 3n, approverKeyHash: AH };
    expect(allOk(checkEnrollDeviceTx(tx, VAULT, expect_))).toBe(true);
    expect(allOk(checkEnrollDeviceTx(tx, VAULT, { ...expect_, nonce: 4n }))).toBe(false);
    expect(allOk(checkEnrollDeviceTx(tx, VAULT, { ...expect_, newKeyHash: AH }))).toBe(false);
    expect(allOk(checkEnrollDeviceTx({ ...tx, to: WALLET }, VAULT, expect_))).toBe(false);
    // The new device's proof of possession is bound to the vault and challenge hash.
    expect(possessionDigest(DOMAIN, 1, answer.keyHash, v.challengeHash)).toMatch(/^0x/);
    // A key that does not match the approved one is refused before any transaction exists.
    expect(() => buildEnrollDeviceTx(CHAIN, VAULT, action, proof, { publicKey: A.publicKey, possessionSignature: v.response.possessionSignature })).toThrow(/does not match/);
    // Only ENROLL_DEVICE goes through this builder.
    const cancel = buildCancelRecoveryAction({ deviceKeyHash: AH, pendingNewDeviceKeyHash: answer.keyHash, nonce: 1n, expiry: NOW + 100n });
    expect(() => buildEnrollDeviceTx(CHAIN, VAULT, cancel, proof, { publicKey: v.response.publicKey, possessionSignature: v.response.possessionSignature })).toThrow(/ENROLL_DEVICE/);
  }, 60_000);
});

describe('timelocked recovery transactions', () => {
  const R = mldsaKeygen(new Uint8Array(32).fill(2));
  const RH = deviceKeyHash(R.publicKey);
  const N = mldsaKeygen(new Uint8Array(32).fill(3));
  const NH = deviceKeyHash(N.publicKey);
  it('initiateRecovery: recovery key, new key, nonce and expiry are checked', () => {
    const req = buildRecoveryRequest({ newDeviceKeyHash: NH, recoveryNonce: 2n, nowSeconds: NOW });
    const tx = buildInitiateRecoveryTx(CHAIN, VAULT, req, { publicKey: R.publicKey, signature: sign(R, recoveryDigest(DOMAIN, RH, req)) }, { publicKey: N.publicKey, signature: sign(N, possessionDigest(DOMAIN, 1, NH, req.challengeHash)) });
    const e = { recoveryKeyHash: RH, newKeyHash: NH, recoveryNonce: 2n, chainNow: NOW };
    expect(allOk(checkInitiateRecoveryTx(tx, VAULT, e))).toBe(true);
    expect(allOk(checkInitiateRecoveryTx(tx, VAULT, { ...e, recoveryKeyHash: AH }))).toBe(false);
    expect(allOk(checkInitiateRecoveryTx(tx, VAULT, { ...e, recoveryNonce: 3n }))).toBe(false);
    expect(allOk(checkInitiateRecoveryTx(tx, VAULT, { ...e, chainNow: NOW + 2000n }))).toBe(false);
    expect(() => buildInitiateRecoveryTx(CHAIN, VAULT, req, { publicKey: R.publicKey, signature: new Uint8Array(3309) }, { publicKey: A.publicKey, signature: new Uint8Array(3309) })).toThrow(/does not match/);
  }, 30_000);
  it('cancelRecovery: exactly the pending key, signed by this device', () => {
    const a = buildCancelRecoveryAction({ deviceKeyHash: AH, pendingNewDeviceKeyHash: NH, nonce: 5n, expiry: NOW + 900n });
    const tx = buildCancelRecoveryTx(CHAIN, VAULT, a, { publicKey: A.publicKey, signature: sign(A, vaultAuthDigest(DOMAIN, a)) });
    expect(allOk(checkCancelRecoveryTx(tx, VAULT, { pendingKeyHash: NH, nonce: 5n, signerKeyHash: AH }))).toBe(true);
    expect(allOk(checkCancelRecoveryTx(tx, VAULT, { pendingKeyHash: RH, nonce: 5n, signerKeyHash: AH }))).toBe(false);
    expect(allOk(checkCancelRecoveryTx(tx, VAULT, { pendingKeyHash: NH, nonce: 5n, signerKeyHash: NH }))).toBe(false);
  });
  it('finalizeRecovery: only after the wait, no arguments, no value', () => {
    const tx = buildFinalizeRecoveryTx(CHAIN, VAULT);
    expect(tx.data).toBe(keccak256(new TextEncoder().encode('finalizeRecovery()')).slice(0, 10));
    const pending = { newDeviceKeyHash: NH, executeAfter: NOW + 10n };
    expect(allOk(checkFinalizeRecoveryTx(tx, VAULT, { pending, chainNow: NOW }))).toBe(false);
    expect(allOk(checkFinalizeRecoveryTx(tx, VAULT, { pending, chainNow: NOW + 10n }))).toBe(true);
    expect(allOk(checkFinalizeRecoveryTx(tx, VAULT, { pending: { ...pending, executeAfter: 0n }, chainNow: NOW + 10n }))).toBe(false);
  });
});

describe('protected liquidity transactions', () => {
  const terms: LpWithdrawTerms = { liquidity: 1000n, amount0Min: 990n, amount1Min: 0n, deadline: NOW + 900n, amount0Max: LP_COLLECT_ALL, amount1Max: LP_COLLECT_ALL, burn: true };
  it('position deposit: safeTransferFrom(wallet → vault) of exactly this id', () => {
    const tx = buildPositionDepositTx(CHAIN, NPM, WALLET, VAULT, 77n);
    const e = { npm: NPM, from: WALLET, vault: VAULT, tokenId: 77n, owner: WALLET };
    expect(allOk(checkPositionDepositTx(tx, e))).toBe(true);
    expect(allOk(checkPositionDepositTx(tx, { ...e, tokenId: 78n }))).toBe(false);
    expect(allOk(checkPositionDepositTx(tx, { ...e, owner: VAULT }))).toBe(false);
    expect(allOk(checkPositionDepositTx(buildPositionDepositTx(CHAIN, NPM, WALLET, WALLET.replace('e9', 'ea') as `0x${string}`, 77n), e))).toBe(false);
    expect(() => buildPositionDepositTx(CHAIN, NPM, VAULT, VAULT, 77n)).toThrow(/already/);
  });
  it('withdrawLiquidity: signed terms are decoded back; any changed term is caught', () => {
    const a = buildLpWithdrawAction({ deviceKeyHash: AH, positionManager: NPM, tokenId: 77n, recipient: VAULT, terms, nonce: 6n, expiry: NOW + 900n });
    const tx = buildWithdrawLiquidityTx(CHAIN, VAULT, a, { publicKey: A.publicKey, signature: sign(A, vaultAuthDigest(DOMAIN, a)) }, terms);
    const e = { npm: NPM, tokenId: 77n, recipient: VAULT, terms, nonce: 6n, signerKeyHash: AH };
    expect(allOk(checkWithdrawLiquidityTx(tx, VAULT, e))).toBe(true);
    expect(allOk(checkWithdrawLiquidityTx(tx, VAULT, { ...e, terms: { ...terms, amount0Min: 0n } }))).toBe(false);
    expect(allOk(checkWithdrawLiquidityTx(tx, VAULT, { ...e, recipient: WALLET }))).toBe(false);
    expect(allOk(checkWithdrawLiquidityTx(tx, VAULT, { ...e, tokenId: 1n }))).toBe(false);
    expect(() => buildWithdrawLiquidityTx(CHAIN, VAULT, a, { publicKey: A.publicKey, signature: new Uint8Array(3309) }, { ...terms, burn: false })).toThrow(/terms/);
    expect(lpTermsHash(terms)).toBe(a.dataHash);
  });
  it('TRANSFER_NFT: moves exactly this position to the address shown', () => {
    const a: VaultAction = buildTransferNftAction({ deviceKeyHash: AH, npm: NPM, tokenId: 77n, to: WALLET, vault: VAULT, chainId: CHAIN, nonce: 7n, expiry: NOW + 900n, nowSeconds: NOW });
    const tx = buildTransferNftTx(CHAIN, VAULT, a, { publicKey: A.publicKey, signature: sign(A, vaultAuthDigest(DOMAIN, a)) });
    expect(allOk(checkTransferNftTx(tx, VAULT, { npm: NPM, tokenId: 77n, to: WALLET, nonce: 7n, signerKeyHash: AH }))).toBe(true);
    expect(allOk(checkTransferNftTx(tx, VAULT, { npm: NPM, tokenId: 77n, to: VAULT, nonce: 7n, signerKeyHash: AH }))).toBe(false);
    expect(() => buildTransferNftAction({ deviceKeyHash: AH, npm: NPM, tokenId: 77n, to: VAULT, vault: VAULT, chainId: CHAIN, nonce: 7n, expiry: NOW + 900n, nowSeconds: NOW })).toThrow();
  });
  it('slippage floor and fee wording', () => {
    expect(minWithSlippage(10_000n, 50)).toBe(9_950n);
    expect(minWithSlippage(999n, 0)).toBe(999n);
    expect(() => minWithSlippage(1n, 6000)).toThrow();
    expect(vaultStepFeeText('lp_withdraw', 10)).toMatch(/None on this step.*0\.10%/);
    expect(vaultStepFeeText('enroll')).toMatch(/^None/);
    expect(vaultStepFeeText('recovery')).toMatch(/^None/);
  });
  it('screening runs the local analyzer on every vault step', () => {
    const r = screenVaultTx(WALLET, buildPositionDepositTx(CHAIN, NPM, WALLET, VAULT, 77n), { kind: 'transfer', token: NPM, recipient: VAULT });
    expect(r.verdict).toBeDefined();
    expect(Array.isArray(r.findings)).toBe(true);
  });
});
