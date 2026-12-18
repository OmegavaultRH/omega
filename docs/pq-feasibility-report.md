# Post-quantum vault — feasibility report

> Update 2026-12-18: this report is the 2026-12-14 feasibility study, kept as written apart from status words. Since
> then the pure-Solidity route of §8 shipped: `MLDSA65Verifier` and the vault factory were deployed on Robinhood Chain
> 4663 on 2026-12-15 (`contracts/deployments/4663/omega.json`) and quantum-resistant vaults are Live. Stylus
> activations are still paused on 4663, so the Stylus route (§2–§5) stays on hold.

- Date: 2026-12-14. Author: contracts / PQ track. Scope: local work only. Nothing was deployed or
  broadcast; no funded key was used. All chain data comes from read-only `eth_call`.
- Decision record: `docs/adr/ADR-001-pq-vault.md`.
  Client spec: `docs/key-lifecycle.md`.

## 1. Summary

| Question | Answer | Evidence |
| --- | --- | --- |
| Can ML-DSA-65 be verified in a Stylus program? | **Yes, locally.** Builds to wasm, passes NIST ACVP + cross-implementation vectors natively, and returns correct results when the real wasm is executed in a stubbed host. | §2, §3 |
| Does it fit Stylus limits? | **Yes.** 14,465 B compressed (< 24 KiB), 4 memory pages, no float/SIMD ops. | §3 |
| What does verify cost? | **~88.3k gas of wasm opcode ink (estimate)**; ~350k–380k gas for a full native TRANSFER incl. calldata (estimate). | §4 |
| Can it be activated on Robinhood Chain today? | **No.** `ArbWasm.activationGas()` = 2^64−1 on 4663 and 46630; `cargo stylus check` reports activations paused; activation simulation of a 63-byte control program also reverts. | §5 |
| Is there an ML-DSA precompile? | **No evidence of one.** | §5 |
| Vault logic | **Works locally**: 90 Foundry tests (incl. 4 fuzz × 512 runs) with a test-only mock verifier. | §6 |
| Is there a route that works today without Stylus? | **Locally yes:** own pure-Solidity ML-DSA-65 verifier, all ACVP/noble vectors pass, ~7.18M gas per verify, 12,208 B. (Deployed 2026-12-15.) | §8 |
| Real-funds readiness | **No.** Blocked on activation, on-chain gas measurement and independent review. | §7 |

## 2. What actually runs locally

| Item | Command | Result |
| --- | --- | --- |
| Rust verifier tests | `cd contracts/stylus/mldsa-verifier && cargo test --release --features stylus-test` | **12 passed, 0 failed** (2 TestVM contract tests + 10 vector/property tests). Also passes in debug (overflow checks on). |
| NIST ACVP sigVer ML-DSA-65 external/pure | part of the above | 15/15 match (3 valid, 12 invalid: modified message / c̃ / z / hint) |
| noble ↔ fips204 cross-implementation | part of the above | 29/29 vectors; 4/4 keygen-from-seed public keys **and** deterministic signatures byte-identical |
| Negative inputs | part of the above | every single-bit flip in c̃ (384 cases), 400 random-length garbage inputs, 200 random signatures on a valid key, wrong ctx, oversize message — all `false`, no panic |
| wasm build | `cargo build --release --target wasm32-unknown-unknown --lib` | 39,963 B |
| ABI export | `cargo stylus export-abi` | `abi/IMlDsaVerifier.sol` (selector `verify(bytes,bytes,bytes)` = `0xde8f50a1`) |
| Real wasm in stubbed host | `node bench/ink-estimate.mjs <wasm>` | correct true/false for 6 vectors through the Stylus ABI entrypoint (`user_entrypoint`) |
| Read-only activation check | `cargo stylus check --endpoint <rpc> --wasm-file …` | **fails on 46630, 4663 and Arbitrum One: "Stylus activations appear to be paused on this chain (activation gas charge is 18446744073709551615)"** |
| Foundry vault suite | `cd contracts && forge test --match-path "test/vault/*"` | **90 passed, 0 failed** (4 suites) |
| Full Foundry suite | `cd contracts && forge test` | 286 passed, 0 failed (20 suites, all tracks) |

## 3. Stylus verifier measurements

| Metric | Value | How |
| --- | --- | --- |
| Uncompressed wasm | 39,963 B (cargo) / 36,989 B (after cargo-stylus processing) | `wc -c`; `cargo stylus check --verbose` |
| Compressed contract size | **14,465 B** (limit 24,576 B) | `cargo stylus check` |
| Initial memory | 4 pages (192 KiB stack + data) | wasm memory section; default rustc stack (1 MiB) would be 17 pages |
| Minimum stack | 120 KiB < need ≤ 128 KiB | rebuilt with `-zstack-size` = 96/104/112/120/128/192 KiB; ≤ 120 KiB traps (out-of-bounds), 128 KiB works |
| Disallowed ops | none (no floats, SIMD, atomics, bulk-table ops) | `tools/ink-meter` panics on any op the nitro pricer rejects; it did not |
| Host imports | `read_args`, `write_result`, `storage_flush_cache`, `pay_for_memory_grow`, `msg_reentrant`, `msg_value` | `WebAssembly.Module.imports` |
| Executed wasm ops (valid sig, 32-B msg) | 5,743,788 | instrumented run |
| Opcode ink (valid / invalid z / truncated) | 882,868,055 / 882,617,258 / 1,936,053 | instrumented run, nitro `pricing_v1` |
| Opcode gas at `inkPrice` 10,000 | **≈ 88,286 / 88,261 / 193** | ink ÷ 10,000 (inkPrice read from chain) |
| 1,024-byte message | 893,262,193 ink ≈ 89,326 gas | instrumented run |
| Native verify (Apple M5, release) | ~105 µs valid, ~112 µs invalid | `cargo run --release --features stylus-test --example bench_native` |

Ink method (`contracts/stylus/tools/ink-meter`): every wasm operator is prefixed with code that adds its
price from OffchainLabs/nitro `crates/prover/src/programs/meter.rs::pricing_v1` (fetched 2026-12-14,
sha256 `9f03aa2f…4705`) to an exported counter; the instrumented module runs in Node with stubbed host
functions. **Not modelled:** program init gas (`ArbWasm.minInitGas()` = 8,832 uncached / 352 cached
units, plus `initCostScalar` × module init cost), memory-page pricing (2 free pages, `pageGas` 1,000),
host-I/O ink (reading ~5.5 KB of args), the EVM CALL into the program and possible nitro pricing
changes after the fetched revision. This is an estimate, **not a chain measurement**.

## 4. End-to-end gas estimate for one native TRANSFER (Stylus route)

| Component | Gas | Source |
| --- | --- | --- |
| Intrinsic | 21,000 | EVM |
| Calldata (5,860 B ABI payload, key + sig non-zero) | ~87,500 | `GasProbe.t.sol` (16/4 rule) |
| Vault logic excl. verifier (nonce, checks, digest, copies, value transfer to a fresh account) | 127,558 | `GasProbe.t.sol`, measured with mock |
| Vault → adapter → program calls (cold access, re-encoding 5.3 KB) | ~15,000–25,000 | estimate |
| ML-DSA-65 verify opcodes | ~88,300 | §3 estimate |
| Program init + memory + host I/O | ~12,000–30,000 | estimate from ArbWasm params |
| **Total** | **~350,000–380,000** | estimate |
| Parent-chain data fee | 0 today | `ArbGasInfo.getPricesInWei()` → `perL1CalldataByte = 0` on both chains; may change |
| At observed 0.02 gwei (mainnet) | ~7.5 × 10⁻⁶ ETH | arithmetic |

ENROLL and vault creation verify two signatures (~+100k each); creation also deploys a 13.8 KB vault
(measured median `createVault` 3.05M gas with mock verifier, dominated by code deposit).
Comparison (not reproduced): ZKNox experimental pure-Solidity ML-DSA-65 reports 885,906 execution +
538,132 calldata gas for the verify alone (expanded-key format), i.e. roughly 1.6M+ per action.

## 5. Chain facts (read-only, 2026-12-14)

```
cast call 0x…71 "activationGas()(uint64)"   → 18446744073709551615  (4663, 46630, and Arbitrum One)
cast call 0x…71 "stylusVersion()(uint16)"   → 3
cast call 0x…71 "inkPrice()(uint32)"        → 10000
cast call 0x…71 "pageLimit/freePages/pageGas" → 128 / 2 / 1000
cast call 0x…71 "minInitGas()(uint64,uint64)" → 8832, 352;  initCostScalar → 100;  expiryDays → 365
cast call 0x…64 "arbOSVersion()"            → 116
cast call 0x…6C "getGasAccountingParams()"  → 7,000,000 /s, 32,000,000, 32,000,000 (max tx gas)
cast call 0x…6C "getPricesInWei()"          → perL1CalldataByte 0 (both chains)
cast call 0x…71 "activateProgram(address)" with --override-code (our wasm, and a 63-byte minimal module)
                                            → execution reverted, data 0x  (both)
```

- **Stylus activation is unavailable.** `cargo-stylus` 0.10.10 treats `activationGas > 30M` as a
  chain-owner pause. The same value on Arbitrum One suggests an ecosystem-wide ArbOS setting rather than
  a Robinhood-specific choice, but we cannot confirm intent or duration. Already-activated programs keep
  running until expiry; re-activation/keep-alive also needs working activation.
- **Precompile probe:** `eth_call` with a valid ML-DSA-65 (pk‖msg‖sig) payload to 0x01–0x18 and
  0x100–0x104, 0x110, 0x120: 0x01–0x11 behave like the standard Ethereum precompiles (hashes or input
  errors); 0x12–0x18 and 0x100+ return empty output, indistinguishable from an empty account. No ML-DSA
  precompile behaviour observed (absence of evidence, not proof).
- **Docker:** CLI installed (29.5.3) but the daemon is not running, so no `nitro-devnode`. Pulling the
  image would also strain the ~29 GB free disk. On-chain gas for verify is therefore **not measured**.

## 6. Solidity vault — what is verified locally

`contracts/src/vault`: `IPQVerifier`, `StylusMLDSAVerifier` (adapter), `OmegaVaultTypes` (payloads),
`OmegaSafeERC20`, `OmegaVault`, `OmegaVaultFactory`. Runtime sizes: vault 13,125 B, factory 16,363 B,
adapter 1,026 B (all < 24,576 B).

Tests (`contracts/test/vault`, 90): replay (same/future nonce, adjusted nonce), cross-chain replay via
`vm.chainId`, wrong vault, expiry (and inclusive bound), malformed key/signature lengths, bit-flipped
signature, key/hash mismatch, unknown device, non-canonical fields, classical-only attempts (withdraw,
enroll, recovery, no admin surface), enrollment (PoP wrong challenge / wrong key / role confusion /
other vault, duplicates, recovery key as device, replayed pairing), revocation (pre-signed payload dies,
competing payload at same nonce, no re-enroll, last device, self-revoke), recovery (timelock, cancel by
any device, request replay, cancel binding, classical cannot cancel, wrong key/sig, expired, already
pending, new-device PoP, rotation clears pending), reentrancy (token, native recipient, deposit), tokens
(false-return, no-return/USDT, no code, fee-on-transfer), approvals (exact, revoke, unlimited refused,
native/self refused), execute allowlist bypasses (other selector, other target, calldata swap, short
calldata, forbidden selectors, self/verifier/EOA targets, non-canonical selector encoding, disallow,
revert bubbling), fees (submitter, bound recipient, cap), factory (registry, counterfactual deposit,
front-run, bad PoPs, malformed inputs, constructor bounds), adapter (true/false, exact ABI, length
short-circuit, revert/short/non-canonical return, unactivated program, no code), EIP-712 digest vector
cross-checked with `cast`, and fuzz (single-field mutation, conservation incl. fee, expiry, random
signatures). The mock verifier (`MockVerifier_TESTONLY`) is a keccak keyed MAC, **not** a signature
scheme; real ML-DSA is only exercised in Rust.

## 7. Blockers and the production path

| # | Blocker | Needed to clear |
| --- | --- | --- |
| PQ-1 | Stylus activation unavailable on Robinhood Chain (activationGas = 2^64−1) | Chain operator confirmation / change; or a reviewed pure-Solidity ML-DSA-65 verifier; or a precompile |
| PQ-2 | Verify gas not measured on a real Stylus node | Testnet activation (needs PQ-1 + approval + funded testnet key) or a running nitro devnode (Docker daemon + disk) |
| PQ-3 | No independent review | Review of fips204 (or alternative), the Stylus wrapper, vault + factory, client signer and key storage |
| PQ-4 | Verifier liveness | Keep-alive policy (`codehashKeepalive`), monitoring, documented frozen-funds behaviour |
| PQ-5 | Deployment approval | Explicit founder approval; deployment runbook; never mainnet first |

Production path (release gates, in order): (1) chain feasibility confirmed (PQ-1); (2) testnet
activation + gas measurement with the same ACVP/noble vectors on chain; (3) client implementation of
`docs/key-lifecycle.md` with cross-vectors; (4) independent security review of all of the above, findings
fixed or documented; (5) capped testnet run; (6) explicit launch approval. (As of 2026-12-14. The mainnet
launch went through the pure-Solidity route of §8; see the update at the top.)

## 8. Pure-Solidity verifier (Stylus activation paused)

Added 2026-12-14. Because Stylus activation is paused (§5), we built a plain-EVM ML-DSA-65 verifier
that runs on Robinhood Chain today. **Status on 2026-12-14: own implementation, written from FIPS 204 / FIPS 202, not deployed. Deployed on
Robinhood Chain 4663 on 2026-12-15.**
It narrows who can authorize vault spending; it does not protect the rest of the vault or the chain against a quantum attacker.

### 8.1 What was built

| Item | Where |
| --- | --- |
| `MLDSA65Verifier` (implements `IPQVerifier`; drop-in for `StylusMLDSAVerifier`; same selector `0xde8f50a1`) | `contracts/src/vault/MLDSA65Verifier.sol` |
| FIPS 204 `ML-DSA.Verify` core (pkDecode, sigDecode with strict HintBitUnpack, ExpandA, SampleInBall, UseHint, w1Encode, mu, c̃ check, ‖z‖∞ < γ1−β) | `contracts/src/vault/mldsa/MLDSA65.sol` |
| 4-way Keccak-f[1600] in Yul (four independent 64-bit instances per 256-bit word), SHAKE128/256 sponges | `contracts/src/vault/mldsa/MLDSAKeccak.sol` (generated) |
| NTT / inverse NTT (radix-4, two layers per pass), zetas table | `contracts/src/vault/mldsa/MLDSANTT.sol` (generated) |
| Generator (self-checks its Keccak model against Python `hashlib` before emitting) | `contracts/test/vault/scripts/gen_mldsa_tables.py` |
| Vector conversion, SHAKE known answers, E2E fixture generator | `contracts/test/vault/scripts/convert_vectors.py`, `gen-e2e-fixture.mjs` |

Semantics are the same as the Stylus program. Exact lengths (pk 1,952 B, sig 3,309 B), message ≤ 1,024 B,
fixed ctx `OMEGA/PQVAULT/v1`, `pure` function, no storage, no owner. Any malformed input **returns
false and never reverts** (except out-of-gas), as `IPQVerifier` requires. Unlike the Stylus adapter, it
has no "verifier unavailable" state. Design choices:
- Reduction uses the EVM `MULMOD` opcode, which reduces exactly mod q. Montgomery or Barrett would only add work here.
- Additions are lazy, with documented bounds.
- The sequential SHAKE256 jobs (SampleInBall seed, tr, mu) run in the spare fourth sub-lane of the ExpandA permutations.
- A is never stored: each coefficient is multiply-accumulated into A·ẑ as it is sampled.

### 8.2 Tests (`contracts/test/vault/MLDSA65Verifier.t.sol`, 30 tests, all pass)

| Check | Result |
| --- | --- |
| NIST ACVP ML-DSA-65 sigVer, external/pure, arbitrary ctx (test-only harness over the same library) | **15/15** (3 valid, 12 invalid) |
| Same ACVP inputs through the production entry (OMEGA ctx) | 15/15 rejected |
| @noble/post-quantum 0.8.0 cross-implementation vectors | **29/29** (5 valid + 24 negatives), plus 4/4 deterministic-signature keys |
| SHAKE128/SHAKE256 vs Python `hashlib` (26 lengths 0–1,952 B, 400-byte outputs, each run in a different sub-lane with noise in the others; plus the production SHAKE256 path) | 26/26 |
| Strict hint decoding: count > ω, decreasing counts, duplicate index, decreasing indices, non-zero padding, all-0xff; well-formed but wrong extra hint | all false |
| ‖z‖∞ boundary (u = 196 / 197 / 1,048,379 / 1,048,380) | exact |
| Every single-bit flip of c̃ (384 cases) | all false |
| Fuzz (no reverts, all false): sig bit flips (128 runs), pk bit flips (64), changed message (64), random sig on a valid key (64), random exact-length key+sig with well-formed hints (32), arbitrary-length inputs (256) | pass |
| **End-to-end:** real ML-DSA-65 signature (noble, test key) authorizes `OmegaVault.transfer` through the real verifier (no mock). EIP-712 digest computed independently in JS matches the vault. Replay, tampered signature, changed amount, and signature for another nonce are all rejected. | 7/7 |

### 8.3 Measured gas and size (Foundry, cancun, optimizer 200 runs, `gasleft` deltas)

| Metric | Value |
| --- | --- |
| `verify` valid, 32-byte digest (incl. external call) | **7,176,700 gas** |
| `verify` valid, 1,024-byte message | 7,158,756 |
| `verify` with c̃ bit flipped (full pipeline) | 7,125,094 |
| Early rejects: malformed hint / ‖z‖ out of range / wrong length | 50,982 / 308,456 / 41,503 |
| ABI calldata of `verify(pk, digest32, sig)` | 5,508 B ≈ 85,308 calldata gas (16/4 rule) |
| `OmegaVault.transfer` with the real verifier, execution gas | **7,447,538** (calldata 5,860 B) |
| `MLDSA65Verifier` runtime size | **12,208 B** (limit 24,576; no linked libraries needed) |

Approximate component costs (profiled): Keccak-f[1600] about 63k gas per permutation, 52 permutations
per verify (45 for ExpandA plus background jobs, 7 for c̃′), so about 3.3M. Forward NTT about 94k gas
(12 per verify) and inverse NTT about 99k (6 per verify), so about 1.7M. ExpandA rejection sampling plus
multiply-accumulate is about 1.0M. UseHint/w1Encode is about 0.28M.

**Cost at 0.02 gwei** (L1 data fee currently 0):
- One verify: about 1.44 × 10⁻⁴ ETH.
- One native TRANSFER (execution, intrinsic and calldata, about 7.56M gas): about 1.5 × 10⁻⁴ ETH.
- Vault creation (2 verifies + about 3.05M deploy, about 17.4M gas, estimated, not measured with the real verifier): about 3.5 × 10⁻⁴ ETH.

All of these are below the 32M per-transaction cap. ENROLL (2 verifies, about 14.5M) fits too.

### 8.4 Deviations and caveats

- **Gas is about 7.2M, not the 1–2M we hoped for.** Most of it is the standard 1,952-byte public key format:
  ExpandA (30 SHAKE128 streams) and tr = H(pk) run on every call. Published sub-1M numbers for other
  Solidity verifiers (ZKNox experimental, ~886k reported, not reproduced) take a pre-expanded public key in
  calldata, which is not a FIPS 204 key and would not be a drop-in replacement. Further work could still
  save gas: hand-tuned Keccak, packed NTT, or an optional expanded-key path bound to keccak(pk).
- The legacy optimizer's constant optimizer (optimizer_runs = 200) turned hot 32-byte literals into CODECOPY
  sequences. Masks are therefore kept in memory. Changing foundry.toml was out of scope.
- The library uses a fixed memory region [0x100, 0x1c800) and must be called from an external entry
  point. This is documented in `MLDSA65.sol`.
- ACVP vectors use contexts other than OMEGA's. They are checked through a test-only harness that calls the
  same library with an arbitrary ctx. The production entry point fixes ctx and the 1,024-byte bound.
- Further work: formal or differential fuzzing against fips204/noble beyond the vector sets;
  on-chain gas measurement; the factory-creation path with real PoP signatures (E2E covers `transfer` only).

Run: `cd contracts && forge test --match-path test/vault/MLDSA65Verifier.t.sol -vv`.
