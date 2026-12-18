# OMEGA PQ vault — key lifecycle specification (v1)

- Date: 2026-12-14. Status: **specification** of the vault key lifecycle, implemented by the vault contracts deployed
  on Robinhood Chain 4663 since 2026-12-15 (`contracts/deployments/4663/omega.json`).
- Implementer: core-packages track (`packages/crypto`). Contract side: `contracts/src/vault`.
- App status (2026-12-15): §5 pairing (web vault device A; web, extension and phone as device B), §8 recovery (start /
  cancel / finish) and LP_WITHDRAW are built in apps/web on the deployed 4663 contracts and proven by
  `apps/web/e2e/exec-vault-lifecycle.mjs`. Shared helpers: `PairingApprover`, `createPairingAnswer` (pairing.ts),
  `buildRecoveryRequest`, `signRecoveryRequest`, `buildCancelRecoveryAction`, `recoveryPhase` (recovery.ts).
- Normative words MUST / MUST NOT / SHOULD as in RFC 2119.
- Related: `docs/adr/ADR-001-pq-vault.md`.

## 1. Primitives (exact)

| Purpose | Primitive | Library (allowed deps) |
| --- | --- | --- |
| Signatures | ML-DSA-65, FIPS 204, **pure** mode (`ML-DSA.Sign`, not HashML-DSA), context `ctx` below | `@noble/post-quantum` `ml_dsa65` (0.8.0 pinned) |
| Hash for payloads / key ids | Keccak-256 (Ethereum variant, not SHA3-256) | `@noble/hashes/sha3` `keccak_256` |
| Password KDF | Argon2id (default) or scrypt (fallback) | `@noble/hashes/argon2` `argon2id`, `@noble/hashes/scrypt` |
| Key wrapping AEAD | XChaCha20-Poly1305 | `@noble/ciphers/chacha` `xchacha20poly1305` |
| Randomness | OS CSPRNG only: `crypto.getRandomValues` (web/extension/RN polyfill backed by OS) | — |

Constants:

```
CTX               = ASCII "OMEGA/PQVAULT/v1"  = 0x4f4d4547412f50515641554c542f7631 (16 bytes)
PK_LEN            = 1952   SIG_LEN = 3309   SEED_LEN = 32   (ML-DSA-65)
keyHash(pk)       = keccak256(pk)   // 32 bytes; the on-chain identity of a key
```

Signing call (noble 0.8 argument order is message first):

```ts
const sig = ml_dsa65.sign(digest32, secretKey, { context: CTX });           // hedged (random) — production
ml_dsa65.verify(sig, digest32, publicKey, { context: CTX });                   // must be true before submit
// Tests only: { context: CTX, extraEntropy: false } gives deterministic signatures that match
// fips204 byte-for-byte (contracts/stylus/mldsa-verifier/tests/vectors.rs).
```

The message signed is ALWAYS a 32-byte digest from §6. Never sign arbitrary bytes, never sign a digest
the user has not seen decoded (§7).

## 2. Key generation

1. `seed = crypto.getRandomValues(new Uint8Array(32))`. MUST NOT use `Math.random`, timestamps, user
   input, or a seed derived from a classical wallet key/mnemonic. Keys are **independent per device**.
2. `{publicKey, secretKey} = ml_dsa65.keygen(seed)` (FIPS 204 `ML-DSA.KeyGen_internal(ξ = seed)`).
3. Persist **only the 32-byte seed**, encrypted (§3). Re-derive `secretKey` on unlock. Zero (`fill(0)`)
   `seed`/`secretKey` buffers after use (best effort in JS; document that GC copies may survive).
4. Key roles: `DEVICE = 1` (one per device/app install), `RECOVERY = 2` (one per vault, generated in a
   separate session — see §8). A seed MUST NOT be reused across roles, vaults, or devices.
5. Self-test after keygen: sign a random 32-byte value, verify it, discard.

## 3. Encrypted key container (`OMGK` v1)

Binary layout (all integers big-endian). Total = 165 bytes for a 32-byte seed (117-byte header + 32-byte ciphertext + 16-byte tag). Corrected 2026-12-14; an earlier revision said 176.

| Offset | Size | Field | Value |
| --- | --- | --- | --- |
| 0 | 4 | magic | ASCII `OMGK` |
| 4 | 1 | version | `0x01` |
| 5 | 1 | role | `0x01` device, `0x02` recovery |
| 6 | 1 | paramSet | `0x41` (65 = ML-DSA-65) |
| 7 | 1 | kdfId | `0x01` Argon2id, `0x02` scrypt |
| 8 | 4 | kdfA | Argon2id: memory KiB (`m`); scrypt: log2 N |
| 12 | 4 | kdfB | Argon2id: iterations (`t`); scrypt: r |
| 16 | 1 | kdfC | parallelism `p` (Argon2id and scrypt) |
| 17 | 16 | salt | CSPRNG |
| 33 | 24 | nonce | CSPRNG (XChaCha20 extended nonce) |
| 57 | 8 | chainId | e.g. 46630 |
| 65 | 20 | vault | vault address (zero before the vault exists; re-wrap after creation) |
| 85 | 32 | keyHash | `keccak256(publicKey)` |
| 117 | 48 | ciphertext‖tag | `xchacha20poly1305(kek, nonce, aad = bytes[0..117)).encrypt(seed)` |

- `kek = argon2id(utf8(passphrase.normalize('NFKC')), salt, {m, t, p, dkLen: 32})`.
- Parameters (minimums; clients MAY go higher, never lower):
  - DEVICE: Argon2id `m = 65536` KiB (64 MiB), `t = 3`, `p = 1`. Low-memory mobile fallback: scrypt
    `logN = 17, r = 8, p = 1` (128 MiB) or Argon2id `m = 19456, t = 2, p = 1` (OWASP floor), recorded
    in the header so unlock uses what was written.
  - RECOVERY: Argon2id `m = 262144` KiB (256 MiB), `t = 4`, `p = 1` (slow on purpose; offline use).
- The header is the AEAD associated data: changing role, params, chain, vault or keyHash makes
  decryption fail. After decrypting, the client MUST re-derive the public key and check
  `keccak256(pk) == keyHash`.
- Passphrase policy: device ≥ 10 chars (or platform PIN with hardware-backed wrapping on mobile, where
  the OMGK blob is additionally wrapped by a non-exportable Keychain/Keystore key); recovery ≥ 16 chars
  or a generated 8-word phrase from a 7776-word list shown once.
- Storage: extension `chrome.storage.local` (blob only), web IndexedDB, mobile app sandbox file +
  Keychain/Keystore wrap. MUST NOT sync to any cloud, MUST NOT log, MUST NOT include in crash reports,
  analytics, support exports or screenshots. Plaintext seed never touches disk.

## 4. Unlock, session, authorization

- Unlock: user enters passphrase → derive KEK → decrypt seed → keygen → check keyHash → hold `secretKey`
  in memory of the signing context only (extension: offscreen/background worker, never the content
  script or page; mobile: native module).
- Session: auto-lock after 5 min idle and 30 min absolute (configurable shorter, not longer); lock on
  extension suspend, app background, screen lock, or explicit lock. Lock zeroes buffers.
- Each signature needs: unlocked session **and** an explicit user confirmation of the decoded action
  (§7). No "sign all" / blind signing.
- Before signing, the client MUST read `nonce()`, `isDeviceActive(keyHash)`, `chainId`, and set
  `expiry` ≤ now + 15 min (default). After signing it MUST verify the signature locally.

## 5. QR pairing protocol (add device B, approved by existing device A)

Goals: B's key is generated on B and never leaves it; A approves the *exact* key; the session is short-
lived, single-use, bound to vault + chain + B's key + session; both screens show the same context.

```
A (existing, unlocked)                                     B (new device)
1. sessionId = rand(16), challenge = rand(32), expiry = now+300s
   show QR-OFFER ------------------------------------------>  2. parse, show: vault, chain name,
                                                                 "pairing expires in m:ss"
                                                              3. keygen (§2) → pkB, keyHashB
                                                                 label = user-chosen (≤64 B UTF-8)
                                                                 challengeHash = §5.2
                                                                 popSig = sign(possessionDigest(
                                                                   ROLE_DEVICE, keyHashB, challengeHash))
                                                                 SAS = §5.3; show SAS + label
   <------------------------- RESPONSE (animated QR or relay) 4.
5. check sessionId known, unused, now ≤ expiry
   check keccak256(pkB) == keyHashB, verify popSig locally
   recompute challengeHash, SAS; show SAS + label + vault + chain
6. user confirms SAS matches on both screens and approves
7. sign ENROLL_DEVICE action: dataHash = keyHashB, extra = challengeHash,
   expiry = min(expiry, now + 15 min); mark sessionId used
8. submit enrollDevice(action, auth, {pkB, popSig}) (any gas payer)
9. B polls isDeviceActive(keyHashB) == true → re-wrap OMGK with vault address, done
```

### 5.1 QR-OFFER (A → B), UTF-8 URI, one static QR

```
omega-pair:v1?c=<chainId decimal>&v=<vault, 0x + 40 lowercase hex>&s=<sessionId 32 hex>&ch=<challenge 64 hex>&e=<expiry unix decimal>&a=<first 8 bytes of A keyHash, 16 hex>
```

B MUST reject a QR-OFFER with any missing field, a version other than `v1`, a chainId not in its supported list, `e` in the past or more
than 600 s in the future, and malformed hex.

### 5.2 challengeHash (opaque to the contract; bound into B's possession proof and A's action)

```
PAIRING_TYPEHASH = keccak256("OmegaPairing(uint256 chainId,address vault,bytes16 sessionId,bytes32 challenge,bytes32 newDeviceKeyHash,bytes32 deviceLabelHash,uint64 expiry)")
                 = 0xa8c9724df7667b47e2d9c19d0b34da46b82e6dea2635b8900a48953a129349f9
deviceLabelHash  = keccak256(utf8(label))
challengeHash    = keccak256(abi.encode(PAIRING_TYPEHASH, chainId, vault, sessionId, challenge,
                                        newDeviceKeyHash, deviceLabelHash, expiry))
```
(`abi.encode`: each field left-padded to 32 bytes; `bytes16 sessionId` is right-padded, as Solidity.)

### 5.3 Short authentication string (SAS)

`SAS = uint32_be(keccak256(utf8("OMEGA/SAS/v1") ‖ challengeHash)[0..4]) mod 1_000_000`, shown as 6
digits `123 456`. Purpose: the RESPONSE travels over an untrusted channel; SAS equality proves A received
the key B generated (a substituted key changes `challengeHash` and therefore the SAS).

### 5.4 RESPONSE (B → A)

Binary blob, then transport-framed:

```
0x01 (version) ‖ sessionId (16) ‖ pkB (1952) ‖ popSig (3309) ‖ labelLen (1, ≤64) ‖ label (UTF-8)
```

Transport options (both untrusted, integrity comes from §5.2/§5.3): (a) animated QR frames
`omega-pairresp:v1/<i>/<n>/<base64url chunk ≤ 600 B>`, (b) OMEGA relay mailbox keyed by
`keccak256(sessionId ‖ challenge)`, deleted after first read or expiry. The relay sees only public data.

### 5.5 Anti-replay and expiry

- `sessionId`/`challenge` are single-use; A stores used sessionIds until `expiry` + 1 h.
- A refuses responses after `expiry`; the on-chain action expiry is ≤ session expiry.
- On chain: the vault nonce is consumed; a key hash can be enrolled only once (revoked hashes never
  again); the possession proof is bound to vault + chain (EIP-712 domain) and `challengeHash`.

## 6. On-chain payloads (byte-exact)

All struct hashing is EIP-712: `keccak256(abi.encode(TYPEHASH, field1, …))` with every field a 32-byte
word (uint8/uint64 zero-left-padded, address zero-left-padded, bytes32 as-is).

```
DOMAIN_TYPEHASH = keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
                = 0x8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f
nameHash        = keccak256("OMEGA PQ Vault") = 0x751b92e4949173f89483c5711f2d1d96f3e2522a2154d5c68fccde3f50832825
versionHash     = keccak256("1")              = 0xc89efdaa54c0f20c7adf612882df0950f5a951637e0307cdcb4c672f298b8bc6
domainSeparator = keccak256(abi.encode(DOMAIN_TYPEHASH, nameHash, versionHash, chainId, vault))
digest(struct)  = keccak256(0x19 ‖ 0x01 ‖ domainSeparator ‖ structHash)       // 66 bytes hashed
```

### 6.1 OmegaVaultAction (device-signed)

```
ACTION_TYPEHASH = keccak256("OmegaVaultAction(uint8 actionType,bytes32 deviceKeyHash,address asset,uint256 amount,address recipient,address target,bytes32 dataHash,bytes32 extra,uint256 maxFee,address feeRecipient,uint256 nonce,uint64 expiry)")
                = 0xad7c52fbec6a4044c0a5e09ec90bccc52e3cc23a1e5126ef56e43ae24dbce07e
```

| actionType | Name | asset | amount | recipient | target | dataHash | extra |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | TRANSFER | token or 0 (native) | amount | recipient (≠0, ≠vault) | 0 | 0 | 0 |
| 2 | APPROVE | ERC-20 token (≠0; refused if it reports ERC-721/1155 via ERC-165) | exact allowance, `< 2^256−1`; 0 revokes; afterwards `allowance(vault, spender)` must equal it | spender | 0 | 0 | 0 |
| 3 | EXECUTE | 0 | native value | 0 | allowlisted target | keccak256(calldata) | 0 |
| 4 | ENROLL_DEVICE | 0 | 0 | 0 | 0 | new keyHash | challengeHash (≠0) |
| 5 | REVOKE_DEVICE | 0 | 0 | 0 | 0 | keyHash to revoke | 0 |
| 6 | SET_CALL_PERMISSION | 0 | 1 allow / 0 disallow | 0 | target | 0 | `bytes4 selector` left-aligned, rest 0 |
| 7 | CANCEL_RECOVERY | 0 | 0 | 0 | 0 | pending newDeviceKeyHash | 0 |
| 8 | ROTATE_RECOVERY | 0 | new delay seconds (2–90 days) | 0 | 0 | new recovery keyHash | challengeHash (≠0) |
| 9 | TRANSFER_NFT | ERC-721 token (≠0, ≠vault, has code) | tokenId (any value, 0 allowed) | to (≠0, ≠vault) | 0 | 0 | 0 |
| 10 | LP_WITHDRAW | Uniswap v3 NonfungiblePositionManager (≠0, ≠vault, has code) | tokenId | collect recipient (≠0, ≠asset; the vault itself is allowed) | 0 | `lpTermsHash(terms)` | 0 |

Type 9 was appended on 2026-12-14. Types 1–8 keep their numbers, and the typehash is unchanged. TRANSFER_NFT
calls `token.safeTransferFrom(vault, to, tokenId)`. A contract recipient must return the
`onERC721Received` selector, otherwise the whole action reverts and the nonce is not consumed. ERC-721 moves
cannot go through EXECUTE: `transferFrom` 0x23b872dd (shared with ERC-20), both `safeTransferFrom` overloads
(0x42842e0e, 0xb88d4fde) and `multicall(bytes[])` 0xac9650d8 are on the denylist. The vault's
`onERC721Received` only returns the selector and emits `NftReceived`. It grants nothing and records nothing.

Type 10 LP_WITHDRAW was appended on 2026-12-14 (protected liquidity, docs/protected-liquidity.md). It is
submitted to `withdrawLiquidity(action, auth, terms)` with the terms struct

```
OmegaLpWithdraw(uint128 liquidity,uint256 amount0Min,uint256 amount1Min,uint256 deadline,uint128 amount0Max,uint128 amount1Max,bool burn)
LP_WITHDRAW_TYPEHASH = keccak256(<that string>)
lpTermsHash(terms)   = keccak256(abi.encode(LP_WITHDRAW_TYPEHASH, liquidity, amount0Min, amount1Min, deadline, amount0Max, amount1Max, burn))
```

and the vault requires `action.dataHash == lpTermsHash(terms)` (else `TermsMismatch`), so every term is covered by the
same ML-DSA-65 signature, nonce, expiry and chain/vault domain. Canonical terms: `liquidity = 0` ⇒ both minimums
and `deadline` are 0; `liquidity > 0` ⇒ `0 < deadline ≤ expiry`; `amount0Max = amount1Max = 0` means no collect; at
least one of decrease / collect / burn. The vault then calls, in this order, `decreaseLiquidity(tokenId, liquidity,
amount0Min, amount1Min, deadline)` (if liquidity > 0), `collect(tokenId, recipient, amount0Max, amount1Max)` (if a cap
is set) and `burn(tokenId)` (if burn). Recipient 0 and recipient = the position manager are refused: the v3 NPM
keeps such tokens in itself, where anyone can take them with `sweepToken`. `decreaseLiquidity` 0x0c49ccbe,
`collect` 0xfc6f7865 and `burn(uint256)` 0x42966c68 are on the EXECUTE denylist, so the vault never runs them as
opaque calldata (41 entries in total since red-team RT2-V-01 added the Robinhood Chain no-approval exits and ERC-6909 / ERC-223 primitives). Client: `buildLpWithdrawAction`, `lpTermsHash`, `validateLpTerms`,
`describeLpWithdraw` in packages/crypto; shared vectors `valid[].lpTerms` and `lpInvalidTerms`.

Red-team additions (2026-12-14): the denylist also covers the ERC-1155
transfers (0xf242432a, 0x2eb2c2d6), ERC-777 `send` / `operatorSend` / `authorizeOperator`, ERC-677/1363
`transferAndCall` / `transferFromAndCall` / `approveAndCall`, `increaseApproval`, the SwapRouter02
`multicall(uint256|bytes32, bytes[])` overloads, Permit2 `permit` (single and batch) and the zero selector. The
client mirror is `FORBIDDEN_EXECUTE_SELECTORS` in packages/crypto (same entries, 31 since LP_WITHDRAW, checked
against the contract by a parity test). APPROVE is ERC-20 only: the vault refuses a token that reports ERC-721 or ERC-1155 through a
30,000-gas ERC-165 probe and reverts unless `allowance(vault, spender) == amount` after the approve. A key that is
added (factory, ENROLL_DEVICE, ROTATE_RECOVERY, initiateRecovery) must not be a degenerate ML-DSA-65 key: at least
768 of its 1,536 t1 coefficients must lie in [64, 959] (`OmegaPQKeyCheck`; client: `isAcceptableMldsa65PublicKey`).

Common fields: `deviceKeyHash` = signer's keyHash; `maxFee` = max native wei the submitter may take;
`feeRecipient` = fee receiver (0 = whoever submits); `nonce` = `vault.nonce()`; `expiry` unix seconds
(inclusive). Fields not listed for a type MUST be zero (the contract rejects non-canonical payloads).
Submission: `transfer|approve|revokeDevice|setCallPermission|cancelRecovery|transferNft(action, Auth{pubkey,
signature, fee})`, `execute(action, auth, calldata)`, `enrollDevice(action, auth, KeyProof{pkB, popSig})`,
`rotateRecovery(action, auth, KeyProof{pkR, popSig})`.

### 6.2 OmegaKeyPossession (proof of possession)

```
POSSESSION_TYPEHASH = keccak256("OmegaKeyPossession(uint8 role,bytes32 keyHash,bytes32 challengeHash)")
                    = 0x5c6c88ad300a3f0b250024542c1551b94add19681a42315988da7313dd5fef9c
```
Signed by the key being proven. `role` 1 device / 2 recovery. At vault creation the domain's
`verifyingContract` is the **predicted** vault address (`factory.predictVault(deviceKeyHash,
recoveryKeyHash, recoveryDelay, userSalt)`), and both proofs use the same client-chosen random
`challengeHash`.

### 6.3 OmegaVaultRecovery (recovery-key-signed)

```
RECOVERY_TYPEHASH = keccak256("OmegaVaultRecovery(bytes32 recoveryKeyHash,bytes32 newDeviceKeyHash,bytes32 challengeHash,uint256 recoveryNonce,uint64 expiry)")
                  = 0x34087744a069e94e49c893ff271efed8a16a0a23078dd3cbde6b0649465057e1
```
`recoveryNonce = vault.recoveryNonce()`. Submitted with `initiateRecovery(request, KeyProof{pkRecovery,
sig}, KeyProof{pkNewDevice, popSig})` where `popSig` is the new device's ROLE_DEVICE possession proof over
the same `challengeHash`.

### 6.4 ML-DSA message

`message = digest` (32 bytes), `ctx = CTX`. The verifier rejects any other key/signature length and
messages longer than 1024 bytes.

### 6.5 Test vector (checked by `test_digestVector_matchesSpec`)

```
chainId = 46630, vault = 0x00000000000000000000000000000000000A11cE
action  = { actionType: 1, deviceKeyHash: 0x11…11 (32 bytes of 0x11), asset: 0x0, amount: 1e18,
            recipient: 0x2222222222222222222222222222222222222222, target: 0x0, dataHash: 0, extra: 0,
            maxFee: 0, feeRecipient: 0x0, nonce: 7, expiry: 1900000000 }
domainSeparator = 0xeacba95f4690155a2f761990eea3bb63e239dbbdf277e4dbb6d8d27cc46beda7
structHash      = 0x3c5e948a2153c1d02e821bd2ec72dd8d74f88be10be17fd828a0c4c4042ec51b
digest          = 0x19ef67fdb715460ee09376abee27ce8c6bfc439c019a57ef16d866f2b112bf24
```
ML-DSA vectors (keys from public seeds, TEST ONLY): `contracts/stylus/mldsa-verifier/vectors/noble-mldsa65.json`
(`keys[i].seed → pk`, deterministic `detSig` over `msg` with CTX). `packages/crypto` SHOULD run them.

## 7. What the signing screen must show (decoded, never raw hex only)

Chain name + id, vault address (checksummed, with user label), action name, asset symbol **and** address,
amount in base units and formatted, recipient/spender/target (checksummed + known label), for EXECUTE the
decoded function if ABI known else "unknown function 0x…", fee cap and fee recipient, expiry countdown,
nonce, signer device label. For TRANSFER_NFT: collection name **and** contract address, token id in decimal
(for a Uniswap position also the pool, range and liquidity if the client can read them), recipient, and
"this moves the position out of the vault". For ENROLL: new device label + SAS + keyHash fingerprint (first/last 4 bytes).
For REVOKE: device label + fingerprint, and "pending payloads signed by this device will stop working".

## 8. Recovery key

- Generated in a separate session (ideally on a second device or offline), from its own CSPRNG draw.
  MUST NOT be derivable from any device key or a wallet mnemonic. MUST NOT be stored next to device keys.
- Backup = OMGK container with role 2 and recovery KDF params, exported as a file and/or printed
  QR, plus a passphrase written separately. Show the loss-of-access warning: "If you lose every device
  and this kit, nobody — including OMEGA — can recover the vault."
- **Verify backup without exposing it:** user imports the kit + passphrase in a locked-down screen →
  client decrypts in memory → derives pk → compares `keccak256(pk)` with on-chain `recoveryKeyHash()` →
  shows match/mismatch → zeroes memory. Nothing is sent anywhere; no signature is produced.
- Recovery flow (all devices lost): new device generates key (§2) → recovery kit unlocked → sign
  `OmegaVaultRecovery` + new device PoP → submit `initiateRecovery` → wait `recoveryDelay` → anyone calls
  `finalizeRecovery()` → all old devices inactive, new device active. Afterwards rotate the recovery key
  (ROTATE_RECOVERY) if the kit may have been exposed during use.

## 9. Lifecycle scenarios (normative behaviour + required end-to-end tests)

| Scenario | Steps | Expected |
| --- | --- | --- |
| Add device | §5 | B active; A unchanged; nonce +1 |
| Device rotation (same phone, new key) | phone pairs with itself (A = old key, B = new key) → ENROLL → REVOKE old (signed by new) | old key revoked; can't be re-enrolled |
| Lost device, another device available | other device signs REVOKE_DEVICE for lost key | lost key's pending payloads die (status checked at execution) |
| Device compromise suspected | same as lost; also review allowlist + allowances (APPROVE 0) | — |
| Last device lost | recovery §8 | after delay: only new device active |
| Recovery key stolen | any device CANCEL_RECOVERY during delay, then ROTATE_RECOVERY | attacker's request cancelled; old recovery key useless |
| Revocation ordering | REVOKE consumes the nonce; payloads from the revoked key at any nonce fail | contract tests `test_revoke_*` |
| Replay / expiry | resubmission, old nonce, past expiry, other chain/vault | rejected (contract tests) |
| Classical wallet compromised | attacker submits txs | cannot move funds or change devices (contract tests `test_classicalOwner*`) |
| Verifier unavailable | any action | reverts `VerifierCallFailed`; funds remain; show "verifier unavailable" not "bad signature" |

Client tests that `packages/crypto` MUST add: container round-trip + tamper (every header byte) → fail;
wrong passphrase → fail; KDF params below minimum → refuse; keyHash mismatch → refuse; deterministic
vector equality with fips204 (§6.5 JSON); challengeHash/SAS vectors; expired/reused session rejected;
no secret in logs (spy on console); lock zeroes buffers.

## 10. Agility

Version bytes exist in `OMGK` (version, paramSet), QR (`v1`), RESPONSE (`0x01`), CTX (`/v1`), and the
EIP-712 domain version (`"1"`). A new parameter set (e.g. ML-DSA-87) or scheme means a new verifier, a new
vault version, new CTX and domain version, and a user-signed migration (TRANSFER to the new vault). No
silent downgrade: clients MUST refuse to sign for a vault whose verifier/paramSet they don't recognise.
