# Privacy add-on deploy (on top of the live core)

Status (2026-12-17): **deployed on Robinhood Chain 4663** from plan `0x2959e5ec…ddf077` (`contracts/deployments/4663/privacy.json`,
deployed 2026-12-17 21:00 UTC); `VerifyOmegaPrivacy` 77 / 77 PASS; registry admin accepted by the founder EOA
`0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c` (tx `0x71ac68d7…8f17d6`). Shielded swaps are live since 2026-12-18:
`enableRouter(SwapRouter02)` was sent on the legacy `OmegaSwapFeeAdapter` (`routerEnabled` true, checked on chain). No setup ceremony is needed: since
2026-12-16 the proofs are PLONK over the public Hermez Powers of Tau (`powersOfTau28_hez_final_15.ptau`, blake2b
`982372c8…69ae6e` as published in the snarkjs README). `snarkjs plonk setup` is deterministic, so anyone rebuilds the
same keys and verifiers with `contracts/circuits/scripts/build.sh`; `plan.mjs --privacy` does that rebuild itself and
refuses to plan if a byte differs. No Omega-generated secret is trusted. (`docs/ceremony.md` is kept for history.)

## What it deploys

One phase, `privacy`, from one deployer account, next to the core in `contracts/deployments/4663/omega.json`.
No core contract is changed and no core role is used.

| Step | Contract |
| --- | --- |
| 1–3 | `WithdrawVerifier`, `WithdrawPQVerifier`, `RagequitVerifier`: the PLONK verifiers in `src/privacy/generated` (checked on the fork: runtime code = repo code; each accepts a real proof and refuses a changed public signal) |
| 4–6 | Poseidon T2 / T3 / T4 |
| 7 | `PrivacyPoolRegistry` (+ `PrivacyPoolFactory`, `QuantumPrivacyPoolFactory` in its constructor): governed fees from the live `OmegaFeeConfig`, fee sink = live privacy `OmegaFeeSink` `0x2bd4…597a`, ML-DSA verifier = live core `MLDSA65Verifier` |
| 8–9 | `setAssetPolicy` for ETH (0.001–100 ETH minimums) and USDG (1–1,000,000) |
| 10–13 | pools `privacyPoolEth`, `privacyPoolUsdg` (classical), `quantumPoolEth`, `quantumPoolUsdg` (QuantumAuth: every spend also needs an ML-DSA-65 signature) |
| 14–17 | `ShieldedSwapAdapter` (through the live `OmegaSwapFeeAdapter`), `ShieldedSendAdapter`, `ShieldedBridgeAdapter`, `ShieldedBatchSwap`: no owner, no roles |
| 18 | `transferAdmin(founder)` on the registry |

Fees (all already in the live fee table, nothing for the fee owner to do): pool deposit `POOL_DEPOSIT` 25 bps,
shielded swap `SWAP_SHIELDED` 50 bps (30 bps by the core swap fee adapter + 20 bps surcharge), private send and
bridge-out `RELAY_MARGIN` 10 bps. Everything ends in the FeeCollector (live); the 40 / 50 / 10 split from there is live (since 2026-12-19).

Files: `contracts/script/deploy/OmegaPrivacyDeployBase.sol`, `DeployOmegaPrivacy.s.sol`, `VerifyOmegaPrivacy.s.sol`,
`plan-privacy.mjs` (`plan.mjs --privacy`), `contracts/deploy/privacy.config.json`. After signing, save the deployments
file from `/admin/deploy` as `contracts/deployments/4663/privacy.json`; `gen-deployments.mjs` merges it (it may fill
core keys that are zero, never overwrite a real one).

## Inputs the founder provides (before the plan)

1. The address of the **privacy operator** account (fresh wallet account). It goes into `privacy.aspPostman` and is
   immutable per pool. Its key is used only by the relayer service (`docs/relayer.md`).
2. A deployer: a fresh account that holds no role. Do not send other transactions from it between plan and
   signing (the plan is bound to its nonce).

## Commands (lead)

```sh
cd contracts
# set deployer + privacy.aspPostman in deploy/privacy.config.json, then:
node script/deploy/plan.mjs --privacy --config deploy/privacy.config.json --deployer <deployer> \
  --core-deployment deployments/4663/omega.json --out deployments/4663/plan-privacy.json
```

The founder signs the plan on `/admin/deploy` (18 steps, 45.46M gas ≈ 0.001 ETH at 0.02 gwei; founder runbook with
every step in order: `docs/privacy/go-live.md`), then:

1. **Founder:** `acceptAdmin()` on the registry from the privacy admin account, on the same page ("Multisig follow-up"
   → "Send from this wallet"; a Safe would use the batch file instead).
2. **Anyone:** `enableRouter(SwapRouter02)` on the core `OmegaSwapFeeAdapter` once its 2-day timelock has passed
   (ETA 1797528375, i.e. 2026-12-17). Done 2026-12-18: shielded swaps are live.
3. Start the relayer service with the operator key (`docs/relayer.md`); it publishes the ASP root.
4. `node packages/chain/scripts/gen-deployments.mjs` (also writes `packages/domain/src/addons.4663.ts`: the privacy
   products then say Live everywhere, and the web app's write gate opens for privacy transactions on 4663), keys
   manifest for the web app (`node apps/web/scripts/privacy-keys.mjs`, pin `VITE_PRIVACY_KEYS_SHA256`), rebuild.

Rehearsal of all of it on a fork (plan, signing on `/admin/deploy`, acceptAdmin, `VerifyOmegaPrivacy` on the saved
file, regenerated app, relayer, built-in wallet flows): `node apps/web/e2e/privacy-golive.mjs`.

## Proof on a fork

`contracts/script/privacy/fork-e2e.sh` runs `test/fork/PrivacyAddonFork.t.sol` on a fork of 4663 at
the current block, on top of the live core: the add-on is deployed with the same functions as the script (77 checks),
then deposits (ETH, USDG, quantum ETH), a private send to a receive code (and the receiver's withdrawal), a shielded
swap through the live Uniswap WETH/USDG pool, a bridge-out, a quantum-pool spend with a real ML-DSA-65 signature,
a ragequit and a relayed withdrawal, all with real PLONK proofs from `contracts/circuits/build`; then every fee is flushed
and the FeeCollector deltas must equal the computed amounts exactly.

Limit: anvil and forge have no ArbOS precompiles. The bridge-out runs against a recording stand-in at `0x64` that
checks the value and the L1 recipient handed to `ArbSys.withdrawEth`; the outbox side is Arbitrum's own.

## Proof system

| | |
| --- | --- |
| Scheme | PLONK (snarkjs 0.7.6), BN254 |
| Setup | universal: Hermez `powersOfTau28_hez_final_15.ptau` (public, 54 contributions + beacon); no circuit-specific phase |
| Proof | `uint256[24]` (snarkjs calldata order); public signals unchanged |
| Pools | refuse any public signal ≥ the BN254 scalar field (`InvalidPublicSignal`) before calling the verifier |
| Verifiers | the snarkjs PLONK template plus one generator step (`contracts/circuits/scripts/verifier-postprocess.js`): `verifyProof` returns false for any public signal ≥ r (red team RT5; the raw template reduces signals mod r). `plan.mjs --privacy` re-exports each verifier from the rebuilt zkey, applies the step and requires the committed body to match; keys/zkeys unchanged. Runtime codehashes (solc 0.8.28, optimizer 200, with metadata): `WithdrawVerifier` `0x29ae7370…5745ef41`, `WithdrawPQVerifier` `0x391b107e…6ec3e3b2`, `RagequitVerifier` `0x51481308…1ed92d8c` |
| Registry | requires a non-zero `OmegaFeeConfig` and fee sink (governed pools only): without one, any creator could pick the vetting-fee sink |
| fflonk | not used: the withdraw circuits (28,057 / 28,416 PLONK gates, domain 2^15) need `9·2^15 + 18` G1 powers, i.e. `powersOfTau28_hez_final_18.ptau`; only the 2^15 file is in the repo |
