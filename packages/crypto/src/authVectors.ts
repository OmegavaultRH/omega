/**
 * Deterministic auth-payload test vectors (shared with contracts/src/vault). TEST KEYS ONLY.
 * Each case lists the domain, action fields, the abi-encoded payload, domain separator, struct hash, digest,
 * and a deterministic ML-DSA-65 signature (ctx "OMEGA/PQVAULT/v1") with its public key, so the Solidity vault and
 * the Stylus verifier can check the full path. `invalid` cases must be rejected by the vault's canonical-form
 * checks (non-zero unused fields, etc.).
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { encodeAbiParameters, keccak256, toBytes, type Hex } from 'viem';
import {
  ACTION_TYPE, ACTION_TYPEHASH, DOMAIN_TYPE, FORBIDDEN_EXECUTE_SELECTORS, DOMAIN_TYPEHASH, VAULT_ACTIONS, VAULT_DOMAIN_NAME, VAULT_DOMAIN_VERSION,
  LP_COLLECT_ALL, LP_WITHDRAW_TYPE, LP_WITHDRAW_TYPEHASH, buildLpWithdrawAction, lpTermsHash, type LpWithdrawTerms,
  buildVaultAction, domainSeparator, possessionDigest, recoveryDigest, selectorToExtra, POSSESSION_TYPE, POSSESSION_TYPEHASH, RECOVERY_TYPE, RECOVERY_TYPEHASH, encodeVaultAuthPayload, structHash, vaultAuthDigest, type VaultAction, type VaultDomain,
} from './authPayload.ts';
import { deviceKeyHash, mldsaKeygen, signVaultDigest } from './mldsa.ts';
import { encodePairingOffer, pairingChallengeHash, pairingSas, PAIRING_TYPEHASH } from './pairing.ts';

const te = new TextEncoder();
const seedOf = (s: string) => sha256(te.encode(s));
const hex = (b: Uint8Array) => `0x${bytesToHex(b)}`;
const ser = (a: VaultAction) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));
const serTerms = (t: LpWithdrawTerms) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, typeof v === 'bigint' ? v.toString() : v]));
/** hashStruct without the canonical-terms checks, for the non-canonical-terms vectors the vault must refuse. */
const rawTermsHash = (t: LpWithdrawTerms): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint128' }, { type: 'uint128' }, { type: 'bool' }],
      [LP_WITHDRAW_TYPEHASH, t.liquidity, t.amount0Min, t.amount1Min, t.deadline, t.amount0Max, t.amount1Max, t.burn],
    ),
  );
/** Uniswap v3 NonfungiblePositionManager on Robinhood Chain 4663 (packages/chain). Any address works for digests. */
const NPM = '0x73991a25c818bf1f1128deaab1492d45638de0d3' as const;

export function buildAuthVectors() {
  const key = mldsaKeygen(seedOf('OMEGA-authpayload-TEST-ONLY-device-0'));
  const newKey = mldsaKeygen(seedOf('OMEGA-authpayload-TEST-ONLY-device-1'));
  const dkh = deviceKeyHash(key.publicKey);
  const domains: VaultDomain[] = [
    { chainId: 46630, vault: '0x1000000000000000000000000000000000000001' },
    { chainId: 31337, vault: '0x5FbDB2315678afecb367f032d93F642f64180aa3' },
  ];
  const d0 = domains[0]!;
  const calldata = '0x6057361d0000000000000000000000000000000000000000000000000000000000000001' as const; // store(uint256), an allowlistable selector
  const newKh = deviceKeyHash(newKey.publicKey);
  const challengeHash = keccak256(toBytes('OMEGA-authpayload-TEST-ONLY-challenge'));
  const E = 1_800_000_000n;
  const lpFull: LpWithdrawTerms = { liquidity: 123_456_789n, amount0Min: 1_000n, amount1Min: 2_000n, deadline: E - 60n, amount0Max: LP_COLLECT_ALL, amount1Max: LP_COLLECT_ALL, burn: true };
  const lpFees: LpWithdrawTerms = { liquidity: 0n, amount0Min: 0n, amount1Min: 0n, deadline: 0n, amount0Max: LP_COLLECT_ALL, amount1Max: 5_000n, burn: false };
  const lpBurn: LpWithdrawTerms = { liquidity: 0n, amount0Min: 0n, amount1Min: 0n, deadline: 0n, amount0Max: 0n, amount1Max: 0n, burn: true };
  const lpTerms: Record<string, LpWithdrawTerms> = { lp_withdraw_full_exit_to_vault: lpFull, lp_collect_fees_to_recipient_with_fee: lpFees, lp_burn_only: lpBurn };
  const cases: { name: string; domain: VaultDomain; action: VaultAction }[] = [
    // docs/key-lifecycle.md §6.5 — the contract test test_digestVector_matchesSpec checks the same numbers.
    { name: 'spec_6_5', domain: { chainId: 46630, vault: '0x00000000000000000000000000000000000A11cE' }, action: buildVaultAction('TRANSFER', { deviceKeyHash: `0x${'11'.repeat(32)}`, recipient: '0x2222222222222222222222222222222222222222', amount: 10n ** 18n, nonce: 7n, expiry: 1_900_000_000n }) },
    { name: 'transfer_native', domain: d0, action: buildVaultAction('TRANSFER', { deviceKeyHash: dkh, recipient: '0x000000000000000000000000000000000000bEEF', amount: 10n ** 18n, nonce: 0n, expiry: E }) },
    { name: 'transfer_erc20_with_fee', domain: d0, action: buildVaultAction('TRANSFER', { deviceKeyHash: dkh, asset: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', recipient: '0x000000000000000000000000000000000000bEEF', amount: 1_234_567n, maxFee: 1_000n, feeRecipient: '0x2000000000000000000000000000000000000002', nonce: 1n, expiry: E }) },
    { name: 'approve_exact', domain: d0, action: buildVaultAction('APPROVE', { deviceKeyHash: dkh, asset: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', recipient: '0xcaf681a66d020601342297493863e78c959e5cb2', amount: 5_000_000n, nonce: 2n, expiry: E }) },
    { name: 'approve_revoke', domain: d0, action: buildVaultAction('APPROVE', { deviceKeyHash: dkh, asset: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', recipient: '0xcaf681a66d020601342297493863e78c959e5cb2', amount: 0n, nonce: 3n, expiry: E }) },
    { name: 'execute', domain: d0, action: buildVaultAction('EXECUTE', { deviceKeyHash: dkh, target: '0x3000000000000000000000000000000000000003', dataHash: keccak256(calldata), nonce: 4n, expiry: E }) },
    { name: 'enroll_device', domain: d0, action: buildVaultAction('ENROLL_DEVICE', { deviceKeyHash: dkh, dataHash: newKh, extra: challengeHash, nonce: 5n, expiry: E }) },
    { name: 'revoke_device', domain: d0, action: buildVaultAction('REVOKE_DEVICE', { deviceKeyHash: dkh, dataHash: newKh, nonce: 6n, expiry: E }) },
    { name: 'set_call_permission', domain: d0, action: buildVaultAction('SET_CALL_PERMISSION', { deviceKeyHash: dkh, target: '0x3000000000000000000000000000000000000003', amount: 1n, extra: selectorToExtra('0x6057361d'), nonce: 7n, expiry: E }) },
    { name: 'cancel_recovery', domain: d0, action: buildVaultAction('CANCEL_RECOVERY', { deviceKeyHash: dkh, dataHash: newKh, nonce: 8n, expiry: E }) },
    { name: 'rotate_recovery', domain: d0, action: buildVaultAction('ROTATE_RECOVERY', { deviceKeyHash: dkh, amount: 7n * 86_400n, dataHash: newKh, extra: challengeHash, nonce: 9n, expiry: E }) },
    { name: 'transfer_other_chain_same_fields', domain: domains[1]!, action: buildVaultAction('TRANSFER', { deviceKeyHash: dkh, recipient: '0x000000000000000000000000000000000000bEEF', amount: 10n ** 18n, nonce: 0n, expiry: E }) },
    { name: 'transfer_nft', domain: d0, action: buildVaultAction('TRANSFER_NFT', { deviceKeyHash: dkh, asset: '0x4000000000000000000000000000000000000004', amount: 123_456n, recipient: '0x000000000000000000000000000000000000bEEF', nonce: 10n, expiry: E }) },
    { name: 'transfer_nft_token_id_zero_with_fee', domain: d0, action: buildVaultAction('TRANSFER_NFT', { deviceKeyHash: dkh, asset: '0x4000000000000000000000000000000000000004', amount: 0n, recipient: '0x000000000000000000000000000000000000bEEF', maxFee: 1_000n, feeRecipient: '0x2000000000000000000000000000000000000002', nonce: 11n, expiry: E }) },
    { name: 'transfer_nft_max_token_id', domain: d0, action: buildVaultAction('TRANSFER_NFT', { deviceKeyHash: dkh, asset: '0xffffffffffffffffffffffffffffffffffffffff', amount: (1n << 256n) - 1n, recipient: '0xfffffffffffffffffffffffffffffffffffffffe', nonce: 12n, expiry: E }) },
    // LP_WITHDRAW (type 10): Uniswap v3 position exit; dataHash = lpTermsHash(lpTerms) (the entry carries lpTerms).
    { name: 'lp_withdraw_full_exit_to_vault', domain: d0, action: buildLpWithdrawAction({ deviceKeyHash: dkh, positionManager: NPM, tokenId: 4_242n, recipient: d0.vault, terms: lpFull, nonce: 13n, expiry: E }, { domain: d0 }) },
    { name: 'lp_collect_fees_to_recipient_with_fee', domain: d0, action: buildLpWithdrawAction({ deviceKeyHash: dkh, positionManager: NPM, tokenId: 4_242n, recipient: '0x000000000000000000000000000000000000bEEF', terms: lpFees, nonce: 14n, expiry: E, maxFee: 1_000n, feeRecipient: '0x2000000000000000000000000000000000000002' }, { domain: d0 }) },
    { name: 'lp_burn_only', domain: d0, action: buildLpWithdrawAction({ deviceKeyHash: dkh, positionManager: NPM, tokenId: 0n, recipient: d0.vault, terms: lpBurn, nonce: 15n, expiry: E }, { domain: d0 }) },
    { name: 'max_values', domain: d0, action: buildVaultAction('TRANSFER', { deviceKeyHash: dkh, asset: '0xffffffffffffffffffffffffffffffffffffffff', recipient: '0xffffffffffffffffffffffffffffffffffffffff', amount: (1n << 256n) - 1n, maxFee: (1n << 256n) - 1n, feeRecipient: '0xffffffffffffffffffffffffffffffffffffffff', nonce: (1n << 256n) - 1n, expiry: (1n << 64n) - 1n }) },
  ];
  const nft = cases.find((c) => c.name === 'transfer_nft')!;
  const lp = cases.find((c) => c.name === 'lp_withdraw_full_exit_to_vault')!;
  const lpInvalidTerms: { name: string; reason: string; terms: LpWithdrawTerms }[] = [
    { name: 'lp_terms_mins_without_liquidity', reason: 'amount mins and deadline must be zero when no liquidity is removed', terms: { ...lpFees, amount0Min: 1n } },
    { name: 'lp_terms_deadline_without_liquidity', reason: 'amount mins and deadline must be zero when no liquidity is removed', terms: { ...lpFees, deadline: E - 60n } },
    { name: 'lp_terms_liquidity_without_deadline', reason: 'deadline is required when removing liquidity', terms: { ...lpFull, deadline: 0n } },
    { name: 'lp_terms_deadline_after_expiry', reason: 'deadline must not be later than the authorization expiry', terms: { ...lpFull, deadline: E + 1n } },
    { name: 'lp_terms_nothing_to_do', reason: 'LP_WITHDRAW does nothing', terms: { ...lpBurn, burn: false } },
  ];
  const pairingOffer = { chainId: 46630, vault: '0x1000000000000000000000000000000000000001' as const, sessionId: `0x${'ab'.repeat(16)}` as const, challenge: `0x${'cd'.repeat(32)}` as const, expiry: 1_800_000_300n };
  const pairingLabel = 'Test phone';
  const pairingCh = pairingChallengeHash(pairingOffer, newKh, pairingLabel);
  const recReq = { newDeviceKeyHash: newKh, challengeHash, recoveryNonce: 0n, expiry: E };
  const extras = {
    possession: [1, 2].map((role) => ({ domain: d0, role, keyHash: newKh, challengeHash, digest: possessionDigest(d0, role as 1 | 2, newKh, challengeHash) })),
    recovery: { domain: d0, recoveryKeyHash: dkh, request: { ...recReq, recoveryNonce: '0', expiry: E.toString() }, digest: recoveryDigest(d0, dkh, recReq) },
    pairing: { pairingTypehash: PAIRING_TYPEHASH, offer: { ...pairingOffer, expiry: pairingOffer.expiry.toString() }, newDeviceKeyHash: newKh, label: pairingLabel, challengeHash: pairingCh, sas: pairingSas(pairingCh), offerUri: encodePairingOffer({ ...pairingOffer, approverKeyPrefix: dkh.slice(2, 18) }) },
  };
  const zero = `0x${'0'.repeat(64)}` as const;
  return {
    version: 1,
    warning: 'TEST KEYS ONLY. Seeds are sha256 of public strings.',
    spec: {
      domainType: DOMAIN_TYPE, domainTypehash: DOMAIN_TYPEHASH, name: VAULT_DOMAIN_NAME, nameHash: keccak256(toBytes(VAULT_DOMAIN_NAME)),
      version: VAULT_DOMAIN_VERSION, versionHash: keccak256(toBytes(VAULT_DOMAIN_VERSION)),
      actionType: ACTION_TYPE, actionTypehash: ACTION_TYPEHASH, actionTypes: VAULT_ACTIONS,
      possessionType: POSSESSION_TYPE, possessionTypehash: POSSESSION_TYPEHASH, recoveryType: RECOVERY_TYPE, recoveryTypehash: RECOVERY_TYPEHASH,
      source: 'docs/key-lifecycle.md §5–§6, contracts/src/vault/OmegaVaultTypes.sol',
      digest: 'keccak256(0x1901 || domainSeparator || keccak256(payload)); payload = abi.encode(ACTION_TYPEHASH, fields...)',
      mldsa: { parameterSet: 'ML-DSA-65', interface: 'pure (external), deterministic for these vectors', contextUtf8: 'OMEGA/PQVAULT/v1', message: '32-byte digest' },
      deviceKeyHash: 'keccak256(publicKey)',
      forbiddenExecuteSelectors: FORBIDDEN_EXECUTE_SELECTORS,
      lpWithdrawType: LP_WITHDRAW_TYPE, lpWithdrawTypehash: LP_WITHDRAW_TYPEHASH,
    },
    keys: [
      { seedPreimage: 'OMEGA-authpayload-TEST-ONLY-device-0', publicKey: hex(key.publicKey), deviceKeyHash: dkh },
      { seedPreimage: 'OMEGA-authpayload-TEST-ONLY-device-1', publicKey: hex(newKey.publicKey), deviceKeyHash: deviceKeyHash(newKey.publicKey) },
    ],
    valid: cases.map(({ name, domain, action }) => {
      const digest = vaultAuthDigest(domain, action);
      return {
        name, domain, action: ser(action),
        payload: encodeVaultAuthPayload(action), domainSeparator: domainSeparator(domain), structHash: structHash(action), digest,
        signature: hex(signVaultDigest(key.secretKey, toBytes(digest), { deterministic: true })),
        signerKeyIndex: 0,
        ...(lpTerms[name] ? { lpTerms: serTerms(lpTerms[name]!), lpTermsHash: lpTermsHash(lpTerms[name]!) } : {}),
      };
    }),
    ...extras,
    invalid: [
      { name: 'transfer_with_target_set', reason: 'target must be zero for TRANSFER', action: { ...ser(cases[1]!.action), target: '0x3000000000000000000000000000000000000003' } },
      { name: 'execute_with_recipient_set', reason: 'recipient must be zero for EXECUTE', action: { ...ser(cases[5]!.action), recipient: '0x000000000000000000000000000000000000bEEF' } },
      { name: 'zero_device_key_hash', reason: 'deviceKeyHash required', action: { ...ser(cases[0]!.action), deviceKeyHash: zero } },
      { name: 'approve_unlimited', reason: 'unlimited approvals are refused', action: { ...ser(cases[3]!.action), amount: ((1n << 256n) - 1n).toString() } },
      { name: 'enroll_without_challenge', reason: 'extra is required for ENROLL_DEVICE', action: { ...ser(cases[6]!.action), extra: zero } },
      { name: 'set_call_permission_amount_2', reason: 'amount must be 0 (disallow) or 1 (allow)', action: { ...ser(cases[8]!.action), amount: '2' } },
      { name: 'set_call_permission_forbidden_selector', reason: 'selector cannot be allowlisted', action: { ...ser(cases[8]!.action), extra: selectorToExtra('0x959b8c3f') } },
      { name: 'set_call_permission_zero_selector', reason: 'extra is required for SET_CALL_PERMISSION', action: { ...ser(cases[8]!.action), extra: zero } },
      { name: 'set_call_permission_unaligned_selector', reason: 'extra must be a left-aligned bytes4 selector', action: { ...ser(cases[8]!.action), extra: `0x${'0'.repeat(56)}a9059cbb` } },
      { name: 'rotate_recovery_delay_too_long', reason: 'recovery delay must be 0–90 days', action: { ...ser(cases[10]!.action), amount: '7862400' } },
      { name: 'transfer_zero_recipient', reason: 'recipient is required for TRANSFER', action: { ...ser(cases[1]!.action), recipient: '0x0000000000000000000000000000000000000000' } },
      { name: 'unknown_action_type', reason: 'unknown action type', action: { ...ser(cases[0]!.action), actionType: 99 } },
      // TRANSFER_NFT (type 9). Entries with a `domain` need it for the vault-address rules.
      { name: 'transfer_nft_zero_token', reason: 'asset is required for TRANSFER_NFT', action: { ...ser(nft.action), asset: '0x0000000000000000000000000000000000000000' } },
      { name: 'transfer_nft_zero_recipient', reason: 'recipient is required for TRANSFER_NFT', action: { ...ser(nft.action), recipient: '0x0000000000000000000000000000000000000000' } },
      { name: 'transfer_nft_with_target_set', reason: 'target must be zero for TRANSFER_NFT', action: { ...ser(nft.action), target: '0x3000000000000000000000000000000000000003' } },
      { name: 'transfer_nft_with_data_hash_set', reason: 'dataHash must be zero for TRANSFER_NFT', action: { ...ser(nft.action), dataHash: `0x${'0'.repeat(63)}1` } },
      { name: 'transfer_nft_with_extra_set', reason: 'extra must be zero for TRANSFER_NFT', action: { ...ser(nft.action), extra: selectorToExtra('0x42842e0e') } },
      { name: 'transfer_nft_recipient_is_vault', reason: 'recipient cannot be the vault itself', domain: nft.domain, action: { ...ser(nft.action), recipient: nft.domain.vault } },
      { name: 'transfer_nft_token_is_vault', reason: 'NFT token cannot be the vault itself', domain: nft.domain, action: { ...ser(nft.action), asset: nft.domain.vault } },
      // LP_WITHDRAW (type 10); each carries the base lpTerms so the vault test can submit them.
      { name: 'lp_withdraw_zero_position_manager', reason: 'asset is required for LP_WITHDRAW', lpTerms: serTerms(lpFull), action: { ...ser(lp.action), asset: '0x0000000000000000000000000000000000000000' } },
      { name: 'lp_withdraw_zero_recipient', reason: 'recipient is required for LP_WITHDRAW', lpTerms: serTerms(lpFull), action: { ...ser(lp.action), recipient: '0x0000000000000000000000000000000000000000' } },
      { name: 'lp_withdraw_recipient_is_position_manager', reason: 'recipient cannot be the position manager', lpTerms: serTerms(lpFull), action: { ...ser(lp.action), recipient: NPM } },
      { name: 'lp_withdraw_with_target_set', reason: 'target must be zero for LP_WITHDRAW', lpTerms: serTerms(lpFull), action: { ...ser(lp.action), target: '0x3000000000000000000000000000000000000003' } },
      { name: 'lp_withdraw_with_extra_set', reason: 'extra must be zero for LP_WITHDRAW', lpTerms: serTerms(lpFull), action: { ...ser(lp.action), extra: selectorToExtra('0x0c49ccbe') } },
      { name: 'lp_withdraw_zero_terms_hash', reason: 'dataHash is required for LP_WITHDRAW', lpTerms: serTerms(lpFull), action: { ...ser(lp.action), dataHash: zero } },
      { name: 'lp_withdraw_position_manager_is_vault', reason: 'position manager cannot be the vault itself', domain: lp.domain, lpTerms: serTerms(lpFull), action: { ...ser(lp.action), asset: lp.domain.vault } },
    ],
    /** Non-canonical LP terms: the client refuses them (validateLpTerms) and so does the vault (NonCanonical). */
    lpInvalidTerms: lpInvalidTerms.map(({ name, reason, terms }) => ({
      name, reason, domain: lp.domain, terms: serTerms(terms),
      action: { ...ser(lp.action), dataHash: rawTermsHash(terms) },
    })),
  };
}
