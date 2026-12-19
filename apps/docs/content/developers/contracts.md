---
title: Contracts
section: developers
order: 4
summary: OMEGA contract addresses on Robinhood Chain, components, events, roles and upgrade policy.
status: Live
---

# Contracts

> **Official addresses.** OMEGA's core contracts were deployed on Robinhood Chain mainnet (4663) on 15 Dec 2026. The
> table below is the official list (the same as `contracts/deployments/4663/omega.json` and the API's `/v1/contracts`).
> Any other address claiming to be an OMEGA contract is not official. Nothing is deployed on the testnet (46630) or
> any other network. The privacy add-on was deployed on 17 Dec 2026 (`contracts/deployments/4663/privacy.json`).

Source: `contracts/` (Foundry, Solidity 0.8.28), `contracts/stylus/` (Rust, on hold), `contracts/circuits/` (circom).
This page summarizes; the NatSpec in each contract is authoritative.

## Deployment registry

The source code of every contract below on Robinhood Chain is verified on Sourcify and readable on the explorer:
see [Smart contracts on Robinhood Chain](smart-contracts.md) for the links and how to check it yourself.

Robinhood Chain mainnet (4663). Every admin role is held by the founder's wallet
`0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c` and can be moved to a multisig later; the deployer account holds no role.

| Contract | Address (4663) |
| --- | --- |
| `OmegaFeeConfig` (fee table) | `0x63380b032F05Cfe174beb0e70C843870C8F67aD2` |
| `FeeCollector` | `0x94A4c869f80da278305D91D6D46985E10A89CD82` |
| `RevenueRouter` (40 / 50 / 10) | `0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2` |
| `BuybackReserve` | `0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB` |
| `RewardDistributor` | `0x34205fC63e418e7a1C1E0561a3b048678e07bCBB` |
| `TeamTreasuryLedger` | `0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2` |
| `AssetRegistry` | `0xb1e0523d4Df8d48D58F9a3D6AA8D94ab9F135294` |
| `OmegaFeeSink` (bridges) | `0x187fd516686b65EdE81816F37dbA2091F4df2052` |
| `OmegaFeeSink` (payments: swaps, sends, HoodLock, vaults) | `0xb5f35AA91708c4F545b3510ADAeb8b334f443A69` |
| `OmegaFeeSink` (privacy) | `0x2bd40eDd918bD1fc46bf80C9eBC5a0aCB13e597a` |
| `OmegaAcrossFeeWrapper` | `0x4925669B7F9eF4B11FaB16e80d25d1768b10990B` |
| `OmegaCanonicalWithdrawFeeWrapper` (official bridge) | `0x904E810CA143dc14769256438B05E2D7364B98f2` |
| `OmegaTransferFeeRouter` (sends) | `0xF18d216AEF44a8694242787539A1e3BBFB1Ff30b` |
| `OmegaVaultFactory` | `0x7F9886a33174c28678Ada1AAc27CB648c80aa331` |
| `OmegaVaultFactory` (second, recovery delay "None" allowed; new vaults) | `0x5ba37E1e0f05ccb07811c94ee0A69e72845aC152` |
| `MLDSA65Verifier` | `0x51Fa24fa41d02C2d8E275a6C419953317CCF7a1E` |
| `OmegaSwapRouter` (any-token swaps, live since 16 Dec 2026) | `0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b` |
| `OmegaPonsV2Venue` (the swap router's Pons curve venue) | `0x97D011787039e203b92545da7418c44fD26641E7` |
| `OmegaUniversalSwapAdapter` (earlier swap adapter, optional) | `0xdD17F1512e0613557eC0df630fC0ecFc8C747250` |
| `OmegaPonsV2Venue` (the earlier adapter's Pons curve venue) | `0x1728A467904525084b0759793DAA34ccf7793D20` |
| `OmegaSwapFeeAdapter` (first, fixed-fee adapter) | `0x16cF8e2228a711B666BD7D82070cB2B9C6EA2076` |
| `PoolRegistry` | `0xe346E6D9726bc4F147a5AED06dF601b44b1688D4` |
| `BuybackExecutor` (`$LOCK` buyback, live since 19 Dec 2026) | `0xAa22377DF1B3d715721e63a7213876aC79917af6` |
| `BurnVerifier` (`$LOCK` burn) | `0x2289e5Ce0bDF0D4aACf1b0A577841ed8173aE401` |
| `OmegaV3BuybackAdapter` (`$LOCK` / WETH Uniswap v3 market) | `0xD8D1f3640F6eE1F0A6D5a4512f09a74dF00Eb40A` |
| `HoodLockEligibilityAdapter` (`$OMEGA` lockers, deployed 19 Dec 2026) | `0x7BEF6f9788d7A5C14b8C03c09d3B4dFEA30aCA05` |
| `PrivacyPoolRegistry` (privacy, live since 17 Dec 2026) | `0x45FEbFAE74530c2AC1bf13e59E1DD10dE5e22622` |
| `OmegaPrivacyPool` ETH | `0x1F9Fc585dafAD327484F8ce517f98cCDb23215E4` |
| `OmegaPrivacyPool` USDG | `0xE6a228015Ef3844C2cF3353433768b0Cf24C1e00` |
| `QuantumAuthPrivacyPool` ETH | `0x869C2c254A8A17535f39803ebe7D045515189A6b` |
| `QuantumAuthPrivacyPool` USDG | `0x660736bdc4AcEB5DB0681280237D42870cF24e7C` |
| `PrivacyPoolFactory` | `0x868dB3aDc9EC7fEf340e5be3c51399F5673d19b9` |
| `QuantumPrivacyPoolFactory` | `0xee79c1c27BFADE41c6d4d83d88511eea5635Db4f` |
| `ShieldedSendAdapter` (private sends) | `0x3e62A4619de5B8Db82f1B5482A6F852ec436Ba75` |
| `ShieldedBridgeAdapter` (private bridge-out) | `0x37D727F72d4E989B7Bc7d89fA6eF58da04435BCC` |
| `ShieldedSwapAdapter` (shielded swaps) | `0x672B81EECe0eC6dE9b9aa3C4fcE315b5Df141d92` |
| `ShieldedBatchSwap` (group swaps; not offered on Robinhood Chain, only one token pool) | `0xD9bDB45386E246532631F7ABA5fDf36837e029B9` |
| `WithdrawVerifier` (PLONK) | `0xd06aD18D987357eCC8B753C875a87FCDa1Cd6286` |
| `WithdrawPQVerifier` (PLONK) | `0xc77efcb4CADeE6a89f00c0673Cd309D9AF01ceF3` |
| `RagequitVerifier` (PLONK) | `0x9Ff0eB54F42f96FDbd0e3201c45f715AcD114993` |
| Poseidon hash contracts (1 / 2 / 3 inputs) | `0x33e298559b60eDF88259D787605Ed88447C1EA14` / `0x4B59d48d7748b7675E4bD74fb15A028AfEA34535` / `0xFB8ae64f56BFbCD6607456F148bca4310A5E06e1` |
| Omega bridge (cross-chain) | not deployed (launching soon) |
| `OmegaRelayFeeWrapper` (0.10% Omega fee on Relay transfers) | `0xE5f2e610B0ca97e57E775F850e01e74AeCAc4b87` |
| Ethereum: `OmegaL1FeeForwarder` | `0xb1e0523d4Df8d48D58F9a3D6AA8D94ab9F135294` |
| Ethereum: `OmegaFeeConfig` (BRIDGE_OFFICIAL, BRIDGE_ACROSS 0.10%) | `0x94A4c869f80da278305D91D6D46985E10A89CD82` |
| Ethereum: `OmegaL1BridgeFeeWrapper` | `0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB` |
| Ethereum: `OmegaAcrossFeeWrapper` | `0x34205fC63e418e7a1C1E0561a3b048678e07bCBB` |

## External dependency: HoodLock

| Contract | Network | Address | Notes |
| --- | --- | --- | --- |
| HoodLock `RobinhoodLocker` | Robinhood Chain 4663 | `0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f` | Not an OMEGA contract. OMEGA reads it and never modifies it. See [HoodLock integration](hoodlock-integration.md) |

## Economics (fees, 40/50/10, buyback, rewards)

Status: the fee collector, the 40/50/10 router and its three buckets are Live. The `$LOCK` buyback add-on (buyback
executor, burn verifier, `$LOCK` market adapter) was deployed and bound to the buyback reserve on 19 Dec 2026 (tx
`0x3bd405f503046af3c0e9869a7dfe6986a4afc0670267b8ff9b76a1065271e9ec`, block 141487963), so anyone can call
`RevenueRouter.settle(asset, keys)` for receipts older than one hour. Buybacks run when the keeper calls
`executeBuyback`. The HoodLock eligibility adapter for `$OMEGA` lockers is `0x7BEF6f9788d7A5C14b8C03c09d3B4dFEA30aCA05`
(deployed 19 Dec 2026, tx `0x53aaeb290dacf1a309141741f43519af66af3e5d882d7f203316db9a3b5c684e`, block 141493422; `contracts/deployments/4663/rewards.json`).

| Contract | Purpose | Roles | Key events |
| --- | --- | --- | --- |
| `AssetRegistry` | Which assets may be fee, buyback-input or reward-payout assets. Rejects unsupported token classes (fee-on-transfer, rebasing) | `ASSET_MANAGER_ROLE` | `AssetListed`, `AssetFlagsUpdated`, `AssetDelisted` |
| `FeeCollector` | One receipt per fee, keyed by product id + receipt id. Duplicates ignored. Stores no payer address | `PRODUCT_MANAGER_ROLE`, `PAUSER_ROLE`; per-product adapter | `FeeReceived`, `DuplicateReceiptIgnored`, `ReceiptRefunded`, `ReceiptSettled`, `IntakePaused` |
| `RevenueRouter` | Splits settled receipts 4000 / 5000 / 1000 bps. Permissionless after a refund delay | **None.** No admin, no setters, no upgrade | `SettlementExecuted` |
| `BuybackReserve` | Holds the 40% until a buyback | Bound executor only | `ReserveReleased` |
| `BuybackExecutor` | Buys `$LOCK` with bounded slippage, quote expiry, batch caps and a live liquidity check | `KEEPER_ROLE`, `MARKET_MANAGER_ROLE` | `BuybackAttempted`, `BuybackAttemptFailed`, `LockPurchased` |
| `BurnVerifier` | Destroys purchased `$LOCK` with one method fixed at deploy, and verifies it | Bound executor; burning is permissionless | `BurnQueued`, `LockBurned`, `LockSentToIrrecoverableAddress`, `BurnAttemptFailed` |
| `RewardDistributor` | The 50% bucket. Weekly UTC epochs, Merkle roots, pull claims | `ROOT_PUBLISHER_ROLE`, `ROOT_GUARDIAN_ROLE` (veto only), `POLICY_ADMIN_ROLE` | `EpochFunded`, `RootProposed`, `RootVetoed`, `Claimed`, `RetainedZeroEligible`, `UnclaimedExpired` |
| `TeamTreasuryLedger` | The 10% bucket. Destination changes are time-locked and disclosed | `TEAM_OPERATOR_ROLE` | `DestinationProposed`, `DestinationActivated`, `TeamWithdrawal` |
| `HoodLockEligibilityAdapter` | Read-only view: which `$OMEGA` locks are eligible right now | None (view only) | — |

Properties enforced by the contracts:

- **Conservation.** Each bucket's lifetime total is exactly `floor(C × bps / 10000)` of the cumulative settled amount
  `C`. Dust (0–2 base units) stays in the router and carries forward. Nothing is double-allocated.
- **Pause scope.** `FeeCollector` pause blocks only new intake. Refunds and settlement continue.
- **No sweep.** No function moves user principal or bucket funds to a team wallet. The reward bucket pays only
  claimants; retained funds can only be re-allocated to a current or future epoch of the same distributor.
- **Burn honesty.** A supply-reducing burn and a transfer to `0x…dEaD` are recorded as different events.
- **Reward roots are not trustless.** A root is computed off chain, proposed, and becomes active only after a
  challenge window during which a guardian can veto. An active root is immutable. Claim leaves bind chain id,
  distributor address, epoch, account, asset and amount.

Buyback and burn are live: `$LOCK` (`0xd5BF43f29BF7Aa5bb42Ae9e217b84B86EB7a4B94`) is bought on its Uniswap v3 LOCK/WETH
1% pool (`0x4562cA679DcCc38f2dd59d28B2eBFEC99f507AF2`) and burned through the burn verifier.

### Fee table (`OmegaFeeConfig`)

One on-chain table holds every Omega fee, in basis points. Current values: swap 30, stablecoin swap 10, private swap
50, private balance deposit 25, private send and bridge-out 10, Relay fast bridge 10, official bridge 10, Across 10,
stealth send 10, ordinary send 0, HoodLock lock 10, vault creation 0, vault withdrawal 10. Every fee is capped at
100 (1.00%). Increases wait 48 hours (bounds 24 hours to 14 days); decreases apply at once; the guardian can set
every fee to 0. The table is live and no change is queued. See [Fees](../user/fees.md).

## Vault and post-quantum verifier

Status: Live. The vault factory and the verifier are deployed (see the registry above). Vaults, linking a second
device, recovery and protected liquidity are live in the web app.

- **ML-DSA-65 verifier** (`contracts/src/vault/MLDSA65Verifier.sol`). Solidity/Yul, FIPS 204 pure mode with the
  fixed context `OMEGA/PQVAULT/v1`. `verify(pubkey, message, signature) → bool`, about 7.2M gas per call. Verify
  only, no storage, no owner, no keys. Wrong lengths return `false`.
- **Stylus verifier (on hold).** A Rust version for Arbitrum Stylus (`contracts/stylus/mldsa-verifier`, `fips204`
  crate) is built, but new Stylus activations are paused on Robinhood Chain, so the Solidity verifier is used.
- **Vault**. Executes an action only with a valid ML-DSA signature over a canonical payload binding chain
  id, vault, version, nonce, action, asset, amount, recipient, target, calldata hash, max fee and expiry. Nonce
  increments on use. Device enrollment, revocation and time-locked recovery are vault actions with the same rule.
- **Immutability goal.** No privileged admin can move vault funds. Any pause or migration path must be documented,
  narrow, and must not create seizure or recovery powers.

## Privacy pool

Status: Live since 17 Dec 2026 (deployment plan `0x2959e5ec154ef012d1460d099889b48a80fe44aa0441685aab13221ee4ddf077`,
`contracts/deployments/4663/privacy.json`, every address in the registry above). The registry admin role was accepted
by the founder's wallet `0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c`. Each pool's approval-service (ASP) postman is
fixed at `0x8768ca6621C2b196017722E570F5E6FD1B6249Cc`, run by the OMEGA relayer (`relay.omegavault.tech`). Private
withdrawals, private sends and private bridge-out are live. Shielded swaps are live since 18 Dec 2026
(`routerEnabled` for Uniswap SwapRouter02 on `OmegaSwapFeeAdapter` is true). Amounts are public in every
privacy action; what a pool hides is which deposit a withdrawal came from.

- Circuits in `contracts/circuits` (withdraw proof with Merkle membership, association-set root and a context
  binding recipient, relayer and fee; a variant commits a hash of a one-time ML-DSA authorization key).
- PLONK / BN254 with a universal setup (the public Hermez Powers of Tau): no project-specific setup ceremony, and anyone can rebuild the keys. **Not quantum-resistant.**
- Details: `docs/privacy-notes.md`, `docs/quantum-privacy-pools.md`.

## DEX

Status: Live. Omega swaps run through `OmegaSwapRouter` (`0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b`, deployed
16 Dec 2026, block 139810991, `contracts/deployments/4663/swaprouter.json`). Its venues were switched on when it was
deployed: Uniswap SwapRouter02, the v4 PoolManager, the v2 factory, the Pons v3 and Pons v2 graduated hooks, and its
own `OmegaPonsV2Venue` (`0x97D011787039e203b92545da7418c44fD26641E7`) for the Pons curve. A new venue waits a public
2-day period. It reads its fee from the fee table (0.30%, or 0.10% between stablecoins), takes it in ETH or USDG and
sends it to the payments `OmegaFeeSink` (`0xb5f35AA91708c4F545b3510ADAeb8b334f443A69`), which anyone can flush into the
FeeCollector. `swapToEth` pays out plain ETH.

`contracts/src/dex` also holds the earlier contracts: the first, fixed-fee `OmegaSwapFeeAdapter`, the earlier
any-token `OmegaUniversalSwapAdapter` (optional; the apps do not use it) and the pool registry.

## Upgradeability summary

| Component | Upgradeable? |
| --- | --- |
| RevenueRouter | No. No admin |
| Other economics contracts | No. No proxies; the split cannot change without deploying new code. Admin roles are limited to the functions listed above |
| Vault, verifier | Intended immutable or tightly scoped |
