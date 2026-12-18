# ADR-002 — Privacy pools: integrate 0xbow Privacy Pools; Omega pools meanwhile

- Status: **Accepted** for the Omega pools, which are live on Robinhood Chain 4663 since 2026-12-17
  (`contracts/deployments/4663/privacy.json`). 0xbow integration is **Superseded** (2026-12-17): Omega runs its own
  pools; §6 is kept as the record of what integration would have required.
- Owner: privacy protocol track
- Feature state: `Live` (Omega pools, Quantum Privacy Pools, private sends, private bridge-out since 2026-12-17;
  shielded swaps since 2026-12-18), 0xbow integration not pursued
- Related: `docs/quantum-privacy-pools.md`, `docs/privacy-notes.md`,
  `contracts/src/privacy/`, `contracts/circuits/`

## 1. Context

product requirements §12 asks for shielded-pool functionality on Robinhood Chain (4663, Arbitrum Orbit, Stylus v3). We must not
invent proof systems, circuits or primitives. We must prefer reviewed protocols that are actually deployed, and we
must label any unreleased build clearly. Only reviewed association-set (compliance) mechanisms may be offered, and never as
regulatory approval.

## 2. What is deployed on Robinhood Chain (checked 2026-12-14, read-only)

The Blockscout API (`robinhoodchain.blockscout.com/api/...`) sat behind a Cloudflare challenge for scripted clients, so
I could not search it by name. I checked candidates instead with `eth_getCode` / `eth_getStorageAt` on
`https://rpc.mainnet.chain.robinhood.com` (chain id `0x1237` confirmed, block ≈ 137,467,468).

| Candidate | Address and where it comes from | Result on 4663 |
| --- | --- | --- |
| 0xbow Privacy Pools **v2** Entrypoint | `0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3`, from docs.privacypools.com/deployments (lists Ethereum, BNB, Citrea, Sepolia) | **Code present.** 141-byte EIP-1967 proxy. Implementation slot = `0xce641ed02c54b074be5d04ce345d1cedeaaf39ed` (6,893 B). |
| 0xbow v2 PoolVault | `0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed` (same docs page) | **Code present.** Proxy, impl `0x5f89cd5c3610c2ad870b1b33126d209fecdb69c7` (16,710 B). Holds 0.020114607589959050 ETH. |
| 0xbow v2 Keystore | `0x6E463391c79b7e1A88eF26E0B023f9A6C9938a71` | Code present. Proxy, impl `0x7b915008…5f04`. |
| 0xbow v2 ASPRegistry | `0x259C0BEa1d783c202509BD3b2688d23b8AEf58B0` | Code present. Proxy, impl `0x04699131…4ec7`. |
| 0xbow v2 AccessRouter / PrivacyPoolRelay | `0x40a6bC29…5160` / `0x01a8Fa4d…A461` | Code present (1,346 B / 6,697 B). |
| 0xbow Privacy Pools **v1** Entrypoint (Ethereum) | `0x6818809eefce719e480a7526d76bd3e561526b46`, from the repo's `docs/deployments.md` | **No code.** |
| Railgun proxy (Ethereum / Arbitrum address) | `0xFA7093CDD9EE6932B4eb2c9e1cde7CE00B1FA4b9`, from railgun-community/deployments | **No code.** |
| Tornado Cash, Aztec, Semaphore | none: no published address for 4663 | Not found. Absence is unproven, because the explorer could not be searched. |

Same-code check: the four v2 proxies resolve to **identical implementation addresses and identical runtime-code
keccak hashes** on Robinhood Chain and on Arbitrum One. Entrypoint impl codehash prefix `0x6742d907e6e72663`; PoolVault
`0x50aeafdff3dce3e7`. Command: `cast storage <proxy> 0x3608…2bbc` + `cast code | cast keccak` on both RPCs.

What this does and does not show:
- It shows that the same contracts sit at 0xbow's published deterministic v2 addresses on 4663. L2BEAT's privacy
  page also lists "Robinhood Chain" among the v2 chains (third-party source).
- It does **not** show that 0xbow officially supports 4663. The official deployments page (last updated 2026-09-22)
  does not list it.
- It does not show that an ASP is operating there, that a relayer serves the chain, which pools and assets exist, or
  who controls the proxy admin.
- An `eth_getLogs` attempt over a 100k-block window returned no logs. The PoolVault holds a small ETH balance.
  I draw **no usage conclusion** from either observation.

## 3. Options compared

Facts were gathered on 2026-12-14 from the public sources linked below. "UNVERIFIED" means a source was found but
not confirmed.

| | 0xbow Privacy Pools (v1 public design; v2 deployed) | Tornado Cash classic / Nova | Railgun | Aztec | Zcash Sapling / Orchard (concepts) | Semaphore v4 |
| --- | --- | --- | --- | --- | --- | --- |
| Construction | Single-asset pools, arbitrary amounts. Partial withdrawal creates a change note. Association-set (ASP) membership proof. Depositor **ragequit**. | Classic: fixed denominations. Nova: 2-in/2-out UTXO, arbitrary amounts, shielded transfers. | Multi-asset UTXO shielded balance, private transfers, "relay adapt" for DeFi calls. | Private L2 / rollup with private state and contracts (not a pool on our chain). | UTXO notes in a global tree. Value commitments and binding signatures. | Anonymous group membership and signalling (no value). |
| Note / commitment | `Poseidon(value, label, Poseidon(nullifier, secret))`. `label = keccak(scope, nonce)` mod r. | Classic: Pedersen(nullifier‖secret). Nova: Poseidon(amount, pubkey, blinding). | Poseidon(npk, token, value) | Protocol-specific (Poseidon2 / Pedersen family) | Sapling: Windowed Pedersen commitments. Orchard: Sinsemilla. | Poseidon identity commitment |
| Nullifier | `Poseidon(nullifier)` | Pedersen / Poseidon of nullifier (+ path for Nova) | Poseidon(nullifying key, leaf index) | Protocol-specific | PRF of nullifier key and note position | Poseidon(scope, secret) |
| Proof system | Groth16 (circom / snarkjs) | Groth16 | Groth16 | UltraHonk / PLONKish (Barretenberg) | Sapling: Groth16 on BLS12-381. Orchard: Halo 2, no trusted setup. | Groth16 |
| Trusted setup | Phase 1: PPoT #80. Public phase 2 ended Mar 2025 (514 contributions Withdraw, 513 Ragequit). v2 ceremony UNVERIFIED. | 2020 ceremony, 1,114 contributions on PPoT | PPoT + phase 2 (details UNVERIFIED) | Universal SRS (Ignition) | Sapling: MPC (Powers of Tau). Orchard: none. | PSE phase 2, 400+ participants (Jul 2024) |
| On-chain verify cost | ~200–300k gas (Groth16, few public inputs) | ~300k (classic) | Higher (several proofs / large calldata) | n/a (L2) | n/a (not EVM) | ~200–300k |
| Anonymity-set limits | Set = deposits whose label is in the ASP root; amount and timing correlation. | Classic: per-denomination pools. Nova: small set. | Per chain; larger historically | Own network | Large on Zcash, n/a here | Group size |
| Scanning | Depositor recovers notes from a deterministic seed by scanning `Deposited` events. No note encryption needed (no in-pool transfer). | Classic: user keeps note string. Nova: encrypted outputs. | Encrypted note ciphertexts, viewing keys | Encrypted logs, tagging | Trial decryption with incoming viewing key | n/a |
| Relayers | Relayer fee bound in `context`, relay contract | Relayer network | Broadcaster network | Sequencer / provers | n/a | n/a |
| Compliance capability | **ASP association sets** (reviewed design). Ragequit for non-approved deposits. | None built in | "Private Proofs of Innocence" | Opt-in disclosure | Viewing keys | n/a |
| License | **Apache-2.0** (repo, contracts, circuits). Circuits also use circomlib (GPL-3.0). | Classic GPL-3.0 (archived). Nova MIT/ISC per files (archived). | **UNLICENSED** (no reuse grant) | Apache-2.0 | MIT / Apache-2.0 (Rust crates) | MIT |
| Review history | v1: Oxorio circuits (2025-02-21), Oxorio contracts (2025-03-18), Oxorio Entrypoint upgrade (2025-05-20), Auditware (date UNVERIFIED). **v2 audits UNVERIFIED.** | ABDK (classic). Nova: Zeropool review. | ABDK 2021, Zokyo 2021–2023, Hacken 2021 (PDFs not opened) | Barretenberg reviews. Alpha V5 had a critical proving-system flaw disclosed 2026-07-27. | Extensive (ECC, NCC, …) | PSE audit v4, Veridise v3 |
| On 4663 | **v2 bytecode present (§2), support unconfirmed** | Not found | Not found | No (separate network) | No | Not found |
| Legal notes | — | OFAC delisted Tornado Cash on 2025-03-21. Other legal matters were not assessed. | — | — | — | — |

Sources: github.com/0xbow-io/privacy-pools-core (LICENSE, /audit, docs/deployments.md, State.sol, PrivacyPool.sol),
docs.privacypools.com/deployments, l2beat.com/privacy/projects/privacy-pools-v2, ethbeat.org/zk-catalog,
github.com/Railgun-Privacy/contract, github.com/railgun-community/deployments, docs.railgun.org, github.com/tornadocash/*,
ofac.treasury.gov/recent-actions/20250321, github.com/semaphore-protocol/semaphore, ceremony.pse.dev,
github.com/AztecProtocol/aztec-packages, aztec.network/blog, zips.z.cash/zip-0224, github.com/zcash/zcash_note_encryption.
Gas figures in the table are order-of-magnitude, except Omega's own measured numbers in §5.

## 4. Decision

1. **Integrate, don't build: target 0xbow Privacy Pools.** It is the only candidate that combines a reviewed public
   design, a permissive license, a real compliance mechanism (ASP plus ragequit) and contracts that are present on
   Robinhood Chain. Omega will act as a **client / front-end** and, at most, as a relayer. Omega will not be a pool
   operator or ASP unless a separate decision says otherwise.
2. **Integration is blocked until §6 is satisfied.** The UI state stays `Design` / `Blocked`, with the reason shown.
   No user funds go to the 4663 v2 deployment through Omega before then.
3. **Meanwhile: a clearly labeled Omega implementation** (`OmegaPrivacyPool`, `contracts/src/privacy/`) that follows the
   public v1 design. Its purpose is to build and test the client lifecycle (note derivation, deposit, scan, prove,
   relay, ragequit), measure costs, and give the threat model concrete code. Originally scoped to local testing, it
   became the production path and is live on 4663 since 2026-12-17 (see Status).
4. **Rejected alternatives:**
   - **Railgun.** UNLICENSED and not deployed on 4663.
   - **Tornado.** Archived; fixed denominations; no compliance path; on 4663 it would be a fresh unreviewed deployment.
   - **Aztec.** A separate network, not a pool on 4663, and a recent critical proving flaw.
   - **Zcash.** Not EVM. Its concepts are borrowed for the note and viewing-key design (`docs/privacy-notes.md`).
   - **Semaphore.** Membership only; no value transfer.
   - **New research construction.** Out of scope and against the no-new-primitives rule.

## 5. The Omega implementation (what exists)

| Item | Value |
| --- | --- |
| Design | 0xbow v1 shape. `precommitment = Poseidon(nullifier, secret)`, `commitment = Poseidon(value, label, precommitment)`, `nullifierHash = Poseidon(nullifier)`. On-chain `label = keccak(SCOPE, ++nonce) mod r`, `SCOPE = keccak(pool, chainid, asset) mod r`. Partial withdrawal with change note. ASP root membership of the label. Depositor ragequit. |
| Deliberate deviations from 0xbow | (a) Fixed-depth-20 Tornado-style incremental tree instead of LeanIMT. (b) Ragequit reveals the note preimage on-chain instead of using a ragequit proof; this is acceptable because ragequit is already a public, depositor-linked exit. (c) Context = `keccak(domain, chainid, pool, scope, processor, recipient, feeRecipient, relayFee, keccak(data)) mod r` (domain V1 since shielded actions, `docs/privacy/shielded-actions.md`), so chain id, pool address and any action data are bound explicitly. (d) Relay fee is an absolute amount, not bps. (e) No upgradeability and no owner. Fee bps is immutable and capped at 1 %. |
| Circuits | `contracts/circuits/src/withdraw.circom`, written here from circomlib Poseidon / Num2Bits / IsEqual / IsZero only. Revision 1: `label != 0` and an optional `skipChange` for full withdrawals. **23,855 constraints** (classic), **24,031** (PQ-SA variant); depth 20 for both trees. |
| Setup | Since 2026-12-16: PLONK over the public Hermez `powersOfTau28_hez_final_15.ptau` (universal; deterministic `snarkjs plonk setup`, no circuit-specific phase, no ceremony). Until then: a local single-party Groth16 test setup. |
| Proving | snarkjs 0.7.6 `plonk.fullProve` (wasm witness), proof `uint256[24]`: about 15 s per withdraw proof (Node, or browser with 4 threads). Groth16 before 2026-12-16: 0.93–1.27 s. |
| Gas (forge traces, local EVM) | PLONK `verifyProof` ≈ **265k** (Groth16 before 2026-12-16: 222,157). `withdraw` **1.09–1.14 M**, dominated by 20 Poseidon(2) calls at ~29k each for the change-note insert; a full withdrawal with `skipChange` ≈ 354k (no insert). `deposit` ≈ 923k in-test (first deposit 1.017 M). `ragequit` **169,532**. Withdraw calldata 580 bytes with Groth16; a PLONK proof adds 512 bytes (24 words instead of 8). |
| Hashing on-chain | circomlibjs `poseidonContract` bytecode (see `generated/PoseidonBytecode.sol`). A cheaper Poseidon (e.g. a Stylus implementation or a reviewed Yul version) would cut deposit and withdraw cost by roughly 3–5×. It would need its own review, so the circomlibjs bytecode is used. |
| Licences | Omega pool sources MIT. Generated verifiers and Poseidon bytecode come from GPL-3.0 tools (snarkjs template, circomlibjs). Circuits include circomlib (GPL-3.0). 0xbow's own contracts are Apache-2.0. |

### 5.1 Permissionless pool registry (R-124)

`contracts/src/privacy/PrivacyPoolRegistry.sol` + `PrivacyPoolFactory.sol`. Anyone can create an `OmegaPrivacyPool`
for an asset that passes policy: enabled in the registry's per-asset policy and, when configured, listed in the
economics `AssetRegistry` (read-only) as Native / StandardERC20. Parameters are bounded per asset (minimum deposit
floor and ceiling, vetting-fee cap ≤ 1 %, non-zero ASP postman, fee sink with code). The address is a deterministic
CREATE2 address (salt = config key + generation). Duplicates of an Active config are refused; a new generation is
allowed once the old pool is Full (deposits closed, red team RT-10) or Deprecated, and is linked as its successor. A
guardian can only change registry records. Pools have no owner and never read the registry, so no registry role can
move funds or block withdrawals or ragequit (invariant tests in `test/privacy/PrivacyPoolRegistry.t.sol`).

**Quantum-auth pools in the registry (A7, 2026-12-14).** `createQuantumAuthPool(config)` creates a
`QuantumAuthPrivacyPool` under the same asset policy and bounds, through a second CREATE2 factory
(`QuantumPrivacyPoolFactory`, callable only by the registry) so the registry runtime stays at 10.7 KB (initcode
37.8 KB). Each `PoolRecord` and the `PoolCreated` event carry the pool kind (`Classical` / `QuantumAuth`) and the PQ
verifier. The kind is part of `configKey` (= keccak256(kind, asset, fee, fee sink, postman, minimum deposit)), so a
classical and a quantum pool with the same parameters are different configs with different addresses. `markFull`,
`deprecate` and `supersede` work for both kinds; a successor must have the same asset **and** the same kind, so users
are never pointed from a PQ-authorized pool to one without PQ authorization (or the reverse). The registry fixes the
two quantum verifiers at construction (`PQ_WITHDRAW_VERIFIER`, the PLONK verifier for the 7-signal PQ circuit, and
`PQ_AUTH_VERIFIER`, the ML-DSA-65 verifier; the deploy script reuses the vault's `MLDSA65Verifier`). Sharing the
ML-DSA verifier (and its fixed context "OMEGA/PQVAULT/v1") with the vault does not let one signature serve both:
pool messages are ABI encodings of at least 256 bytes that start with a pool domain tag and bind chain id, pool and
scope, while the vault only ever verifies 32-byte EIP-712 digests, so no message can be valid in both places. Quantum pools have no owner
and never read the registry; the invariant suite now creates, fills, deprecates and supersedes both kinds and checks
that no registry role or factory ever holds or moves pool funds and that every note of either kind can still exit.
The fork dry run (`test/fork/MainnetDeployDryRun.t.sol`) creates a quantum pool through the deployed registry and
ragequits a note with a real ML-DSA-65 signature.

The registry exists to test permissionless, policy-gated pool
creation and the RT-10 successor flow against Omega's own pools; the setup question is closed since 2026-12-16 (PLONK over
the public Hermez ptau, no ceremony).

## 6. Gates before any real-funds integration with 0xbow on 4663

1. 0xbow confirms in writing, or in official docs, that 4663 is a supported deployment, and lists the pool addresses
   per asset.
2. The v2 security review reports are located and read. Unresolved findings are recorded.
3. The v2 trusted-setup transcript is verified: verification keys in the deployed verifiers match the ceremony output.
4. The proxy admin, upgrade timelock and fee-setting powers are identified. L2BEAT reports admin-settable vetting
   fees of up to 99.99 % on v2; Omega's UI must show this.
5. An ASP operates for 4663, and its policy is published. Relayer availability is confirmed.
6. Omega's integration (client proving, relayer if any, scanning) passes an independent review; an internal review
   does not count.
7. A founder decision covers legal and compliance assessment for the jurisdictions served.

## 7. Consequences

- The UI said "Privacy pools: Coming soon" until the add-on was deployed and says "Live" (Omega pools) since
  2026-12-17; 0xbow stays "bytecode present, support not confirmed" (integration). It never makes a privacy claim
  without the visibility table from the threat model: amounts, tokens and timing are public.
- The client lifecycle code is written against the 0xbow v1 note format, so moving to the real protocol mostly means
  swapping the contract adapter and the circuit artifacts.
- Earlier test verifier keys were disposable. Rebuilding the circuits regenerates the verifiers, and fixtures must
  be regenerated with them.

## Addendum 2026-12-16: PLONK instead of Groth16

Founder decision: no project-specific trusted setup. The three circuits now use snarkjs PLONK over the public Hermez
`powersOfTau28_hez_final_15.ptau` (universal setup; blake2b checked against the snarkjs README). The setup is
deterministic: anyone rebuilds the keys and verifiers (`contracts/circuits/scripts/build.sh`), and `plan.mjs --privacy`
does so before planning. Costs: `verifyProof` ≈ 265k gas (was 222k), proof 24 words (768 bytes), Node proving
14.7 s per withdraw proof (was ~1 s), browser 15.2 s with 4 threads, withdraw zkey 76 MB (was 11 MB). fflonk would need
`powersOfTau28_hez_final_18.ptau` (9·2^15 + 18 G1 powers) and was not used. The pools refuse public signals ≥ r,
because the snarkjs PLONK verifier does not range-check them.
