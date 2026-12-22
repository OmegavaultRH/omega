---
title: Smart contracts on Robinhood Chain
section: developers
order: 5
summary: Every OMEGA contract on Robinhood Chain with its address, verified source code and how to check it yourself.
status: Live
---

# Smart contracts on Robinhood Chain

Every OMEGA contract on Robinhood Chain mainnet (chain id 4663) has its Solidity source code published and verified
on [Sourcify](https://sourcify.dev), the open source verification service. The Robinhood Chain explorer
(Blockscout) reads Sourcify, so the **Contract** tab of each address below shows the code, the compiler settings and
the ABI.

"Exact match" means Sourcify compiled the published source itself and got the same bytecode as the code on chain,
including the metadata hash. That hash covers every source file and every compiler setting, so not even a comment
differs from what was deployed. "Partial match" would mean the bytecode is the same but the metadata hash is not.

The addresses are the same as in [Contracts](contracts.md) and in `contracts/deployments/4663/*.json`. Any other
address that claims to be an OMEGA contract is not official.

## Build settings

All contracts are built with Foundry from `contracts/` in the
[public repository](https://github.com/OmegavaultRH/omega): Solidity 0.8.28, optimizer on with 200 runs, EVM
version `cancun`, no `via_ir` (see `contracts/foundry.toml`). Each contract is compiled from the file named in its
row, as of the current `main` branch, except the first vault factory (see the note under Vault).

## Vault

| Contract | Address | Code | Source | Status |
| --- | --- | --- | --- | --- |
| Vault factory (first) · `OmegaVaultFactory` | `0x7F9886a33174c28678Ada1AAc27CB648c80aa331` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x7F9886a33174c28678Ada1AAc27CB648c80aa331?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x7F9886a33174c28678Ada1AAc27CB648c80aa331) | [vault/OmegaVaultFactory.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/vault/OmegaVaultFactory.sol) | Verified (exact match) |
| Vault factory (second, used for new vaults) · `OmegaVaultFactory` | `0x5ba37E1e0f05ccb07811c94ee0A69e72845aC152` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x5ba37E1e0f05ccb07811c94ee0A69e72845aC152?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x5ba37E1e0f05ccb07811c94ee0A69e72845aC152) | [vault/OmegaVaultFactory.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/vault/OmegaVaultFactory.sol) | Verified (exact match) |
| ML-DSA-65 signature verifier · `MLDSA65Verifier` | `0x51Fa24fa41d02C2d8E275a6C419953317CCF7a1E` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x51Fa24fa41d02C2d8E275a6C419953317CCF7a1E?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x51Fa24fa41d02C2d8E275a6C419953317CCF7a1E) | [vault/MLDSA65Verifier.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/vault/MLDSA65Verifier.sol) | Verified (exact match) |

The first vault factory was deployed on 15 Dec 2026, before the recovery delay option "None" was added to
`OmegaVault.sol` (the factory contains the vault code it deploys). It is verified against the source as it was at
that deployment, and Sourcify shows that exact source. The second vault factory is built from the current source.

## Fees

| Contract | Address | Code | Source | Status |
| --- | --- | --- | --- | --- |
| Fee table · `OmegaFeeConfig` | `0x63380b032F05Cfe174beb0e70C843870C8F67aD2` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x63380b032F05Cfe174beb0e70C843870C8F67aD2?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x63380b032F05Cfe174beb0e70C843870C8F67aD2) | [economics/OmegaFeeConfig.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/OmegaFeeConfig.sol) | Verified (exact match) |
| Fee collector · `FeeCollector` | `0x94A4c869f80da278305D91D6D46985E10A89CD82` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x94A4c869f80da278305D91D6D46985E10A89CD82?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x94A4c869f80da278305D91D6D46985E10A89CD82) | [economics/FeeCollector.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/FeeCollector.sol) | Verified (exact match) |
| Fee asset list · `AssetRegistry` | `0xb1e0523d4Df8d48D58F9a3D6AA8D94ab9F135294` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xb1e0523d4Df8d48D58F9a3D6AA8D94ab9F135294?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xb1e0523d4Df8d48D58F9a3D6AA8D94ab9F135294) | [economics/AssetRegistry.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/AssetRegistry.sol) | Verified (exact match) |
| Fee sink (payments: swaps, sends, HoodLock, vaults) · `OmegaFeeSink` | `0xb5f35AA91708c4F545b3510ADAeb8b334f443A69` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xb5f35AA91708c4F545b3510ADAeb8b334f443A69?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xb5f35AA91708c4F545b3510ADAeb8b334f443A69) | [economics/OmegaFeeSink.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/OmegaFeeSink.sol) | Verified (exact match) |
| Fee sink (bridges) · `OmegaFeeSink` | `0x187fd516686b65EdE81816F37dbA2091F4df2052` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x187fd516686b65EdE81816F37dbA2091F4df2052?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x187fd516686b65EdE81816F37dbA2091F4df2052) | [economics/OmegaFeeSink.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/OmegaFeeSink.sol) | Verified (exact match) |
| Fee sink (privacy) · `OmegaFeeSink` | `0x2bd40eDd918bD1fc46bf80C9eBC5a0aCB13e597a` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x2bd40eDd918bD1fc46bf80C9eBC5a0aCB13e597a?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x2bd40eDd918bD1fc46bf80C9eBC5a0aCB13e597a) | [economics/OmegaFeeSink.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/OmegaFeeSink.sol) | Verified (exact match) |
| Send fee router · `OmegaTransferFeeRouter` | `0xF18d216AEF44a8694242787539A1e3BBFB1Ff30b` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xF18d216AEF44a8694242787539A1e3BBFB1Ff30b?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xF18d216AEF44a8694242787539A1e3BBFB1Ff30b) | [fees/OmegaTransferFeeRouter.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/fees/OmegaTransferFeeRouter.sol) | Verified (exact match) |

## Swap

| Contract | Address | Code | Source | Status |
| --- | --- | --- | --- | --- |
| Swap router · `OmegaSwapRouter` | `0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b) | [dex/OmegaSwapRouter.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/dex/OmegaSwapRouter.sol) | Verified (exact match) |
| Pons curve venue (swap router) · `OmegaPonsV2Venue` | `0x97D011787039e203b92545da7418c44fD26641E7` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x97D011787039e203b92545da7418c44fD26641E7?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x97D011787039e203b92545da7418c44fD26641E7) | [dex/venues/OmegaPonsV2Venue.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/dex/venues/OmegaPonsV2Venue.sol) | Verified (exact match) |
| Any-token swap adapter (earlier, optional) · `OmegaUniversalSwapAdapter` | `0xdD17F1512e0613557eC0df630fC0ecFc8C747250` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xdD17F1512e0613557eC0df630fC0ecFc8C747250?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xdD17F1512e0613557eC0df630fC0ecFc8C747250) | [dex/OmegaUniversalSwapAdapter.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/dex/OmegaUniversalSwapAdapter.sol) | Verified (exact match) |
| Pons curve venue (earlier adapter) · `OmegaPonsV2Venue` | `0x1728A467904525084b0759793DAA34ccf7793D20` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x1728A467904525084b0759793DAA34ccf7793D20?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x1728A467904525084b0759793DAA34ccf7793D20) | [dex/venues/OmegaPonsV2Venue.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/dex/venues/OmegaPonsV2Venue.sol) | Verified (exact match) |
| Swap fee adapter (first, fixed fee) · `OmegaSwapFeeAdapter` | `0x16cF8e2228a711B666BD7D82070cB2B9C6EA2076` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x16cF8e2228a711B666BD7D82070cB2B9C6EA2076?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x16cF8e2228a711B666BD7D82070cB2B9C6EA2076) | [dex/OmegaSwapFeeAdapter.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/dex/OmegaSwapFeeAdapter.sol) | Verified (exact match) |
| Pool registry · `PoolRegistry` | `0xe346E6D9726bc4F147a5AED06dF601b44b1688D4` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xe346E6D9726bc4F147a5AED06dF601b44b1688D4?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xe346E6D9726bc4F147a5AED06dF601b44b1688D4) | [dex/PoolRegistry.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/dex/PoolRegistry.sol) | Verified (exact match) |

## Bridge fees

| Contract | Address | Code | Source | Status |
| --- | --- | --- | --- | --- |
| Official bridge fee wrapper · `OmegaCanonicalWithdrawFeeWrapper` | `0x904E810CA143dc14769256438B05E2D7364B98f2` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x904E810CA143dc14769256438B05E2D7364B98f2?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x904E810CA143dc14769256438B05E2D7364B98f2) | [fees/OmegaCanonicalWithdrawFeeWrapper.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/fees/OmegaCanonicalWithdrawFeeWrapper.sol) | Verified (exact match) |
| Across fee wrapper · `OmegaAcrossFeeWrapper` | `0x4925669B7F9eF4B11FaB16e80d25d1768b10990B` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x4925669B7F9eF4B11FaB16e80d25d1768b10990B?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x4925669B7F9eF4B11FaB16e80d25d1768b10990B) | [fees/OmegaAcrossFeeWrapper.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/fees/OmegaAcrossFeeWrapper.sol) | Verified (exact match) |
| Relay fee wrapper · `OmegaRelayFeeWrapper` | `0xE5f2e610B0ca97e57E775F850e01e74AeCAc4b87` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xE5f2e610B0ca97e57E775F850e01e74AeCAc4b87?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xE5f2e610B0ca97e57E775F850e01e74AeCAc4b87) | [fees/OmegaRelayFeeWrapper.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/fees/OmegaRelayFeeWrapper.sol) | Verified (exact match) |

## Privacy

| Contract | Address | Code | Source | Status |
| --- | --- | --- | --- | --- |
| Privacy pool registry · `PrivacyPoolRegistry` | `0x45FEbFAE74530c2AC1bf13e59E1DD10dE5e22622` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x45FEbFAE74530c2AC1bf13e59E1DD10dE5e22622?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x45FEbFAE74530c2AC1bf13e59E1DD10dE5e22622) | [privacy/PrivacyPoolRegistry.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/PrivacyPoolRegistry.sol) | Verified (exact match) |
| Privacy pool factory · `PrivacyPoolFactory` | `0x868dB3aDc9EC7fEf340e5be3c51399F5673d19b9` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x868dB3aDc9EC7fEf340e5be3c51399F5673d19b9?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x868dB3aDc9EC7fEf340e5be3c51399F5673d19b9) | [privacy/PrivacyPoolFactory.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/PrivacyPoolFactory.sol) | Verified (exact match) |
| Quantum-bound privacy pool factory · `QuantumPrivacyPoolFactory` | `0xee79c1c27BFADE41c6d4d83d88511eea5635Db4f` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xee79c1c27BFADE41c6d4d83d88511eea5635Db4f?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xee79c1c27BFADE41c6d4d83d88511eea5635Db4f) | [privacy/QuantumPrivacyPoolFactory.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/QuantumPrivacyPoolFactory.sol) | Verified (exact match) |
| Privacy pool, ETH · `OmegaPrivacyPool` | `0x1F9Fc585dafAD327484F8ce517f98cCDb23215E4` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x1F9Fc585dafAD327484F8ce517f98cCDb23215E4?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x1F9Fc585dafAD327484F8ce517f98cCDb23215E4) | [privacy/OmegaPrivacyPool.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/OmegaPrivacyPool.sol) | Verified (exact match) |
| Privacy pool, USDG · `OmegaPrivacyPool` | `0xE6a228015Ef3844C2cF3353433768b0Cf24C1e00` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xE6a228015Ef3844C2cF3353433768b0Cf24C1e00?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xE6a228015Ef3844C2cF3353433768b0Cf24C1e00) | [privacy/OmegaPrivacyPool.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/OmegaPrivacyPool.sol) | Verified (exact match) |
| Quantum-bound privacy pool, ETH · `QuantumAuthPrivacyPool` | `0x869C2c254A8A17535f39803ebe7D045515189A6b` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x869C2c254A8A17535f39803ebe7D045515189A6b?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x869C2c254A8A17535f39803ebe7D045515189A6b) | [privacy/QuantumAuthPrivacyPool.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/QuantumAuthPrivacyPool.sol) | Verified (exact match) |
| Quantum-bound privacy pool, USDG · `QuantumAuthPrivacyPool` | `0x660736bdc4AcEB5DB0681280237D42870cF24e7C` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x660736bdc4AcEB5DB0681280237D42870cF24e7C?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x660736bdc4AcEB5DB0681280237D42870cF24e7C) | [privacy/QuantumAuthPrivacyPool.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/QuantumAuthPrivacyPool.sol) | Verified (exact match) |
| Private send adapter · `ShieldedSendAdapter` | `0x3e62A4619de5B8Db82f1B5482A6F852ec436Ba75` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x3e62A4619de5B8Db82f1B5482A6F852ec436Ba75?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x3e62A4619de5B8Db82f1B5482A6F852ec436Ba75) | [privacy/actions/ShieldedSendAdapter.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/actions/ShieldedSendAdapter.sol) | Verified (exact match) |
| Private bridge-out adapter · `ShieldedBridgeAdapter` | `0x37D727F72d4E989B7Bc7d89fA6eF58da04435BCC` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x37D727F72d4E989B7Bc7d89fA6eF58da04435BCC?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x37D727F72d4E989B7Bc7d89fA6eF58da04435BCC) | [privacy/actions/ShieldedBridgeAdapter.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/actions/ShieldedBridgeAdapter.sol) | Verified (exact match) |
| Private swap adapter · `ShieldedSwapAdapter` | `0x672B81EECe0eC6dE9b9aa3C4fcE315b5Df141d92` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x672B81EECe0eC6dE9b9aa3C4fcE315b5Df141d92?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x672B81EECe0eC6dE9b9aa3C4fcE315b5Df141d92) | [privacy/actions/ShieldedSwapAdapter.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/actions/ShieldedSwapAdapter.sol) | Verified (exact match) |
| Private batch swap · `ShieldedBatchSwap` | `0xD9bDB45386E246532631F7ABA5fDf36837e029B9` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xD9bDB45386E246532631F7ABA5fDf36837e029B9?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xD9bDB45386E246532631F7ABA5fDf36837e029B9) | [privacy/actions/ShieldedBatchSwap.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/actions/ShieldedBatchSwap.sol) | Verified (exact match) |
| Withdrawal proof verifier (PLONK) · `WithdrawVerifier` | `0xd06aD18D987357eCC8B753C875a87FCDa1Cd6286` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xd06aD18D987357eCC8B753C875a87FCDa1Cd6286?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xd06aD18D987357eCC8B753C875a87FCDa1Cd6286) | [privacy/generated/WithdrawVerifier.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/generated/WithdrawVerifier.sol) | Verified (exact match) |
| Quantum-bound withdrawal proof verifier (PLONK) · `WithdrawPQVerifier` | `0xc77efcb4CADeE6a89f00c0673Cd309D9AF01ceF3` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xc77efcb4CADeE6a89f00c0673Cd309D9AF01ceF3?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xc77efcb4CADeE6a89f00c0673Cd309D9AF01ceF3) | [privacy/generated/WithdrawPQVerifier.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/generated/WithdrawPQVerifier.sol) | Verified (exact match) |
| Emergency-exit proof verifier (PLONK) · `RagequitVerifier` | `0x9Ff0eB54F42f96FDbd0e3201c45f715AcD114993` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x9Ff0eB54F42f96FDbd0e3201c45f715AcD114993?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x9Ff0eB54F42f96FDbd0e3201c45f715AcD114993) | [privacy/generated/RagequitVerifier.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/generated/RagequitVerifier.sol) | Verified (exact match) |
| Poseidon hash, 1 input | `0x33e298559b60eDF88259D787605Ed88447C1EA14` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x33e298559b60eDF88259D787605Ed88447C1EA14?tab=contract) | [privacy/generated/PoseidonBytecode.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/generated/PoseidonBytecode.sol) | Not verifiable (no Solidity source, see below) |
| Poseidon hash, 2 inputs | `0x4B59d48d7748b7675E4bD74fb15A028AfEA34535` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x4B59d48d7748b7675E4bD74fb15A028AfEA34535?tab=contract) | [privacy/generated/PoseidonBytecode.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/generated/PoseidonBytecode.sol) | Not verifiable (no Solidity source, see below) |
| Poseidon hash, 3 inputs | `0xFB8ae64f56BFbCD6607456F148bca4310A5E06e1` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xFB8ae64f56BFbCD6607456F148bca4310A5E06e1?tab=contract) | [privacy/generated/PoseidonBytecode.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/privacy/generated/PoseidonBytecode.sol) | Not verifiable (no Solidity source, see below) |

The three Poseidon hash contracts are not compiled from Solidity. They are raw EVM bytecode generated by
circomlibjs (`poseidonContract.createCode(n)`, the same constants as circomlib's `poseidon.circom`), so there is no
source code or compiler metadata for Sourcify to match. The bytecode is in `contracts/src/privacy/generated/PoseidonBytecode.sol`
(`POSEIDON_1`, `POSEIDON_2`, `POSEIDON_3`): the code on chain is that bytecode without its 12-byte constructor
prefix, which `node contracts/script/verify-sourcify.mjs --status` checks. The generator is
`contracts/circuits/scripts/export-solidity.js`.

## Economics and rewards

| Contract | Address | Code | Source | Status |
| --- | --- | --- | --- | --- |
| Revenue splitter (40 / 50 / 10) · `RevenueRouter` | `0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2) | [economics/RevenueRouter.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/RevenueRouter.sol) | Verified (exact match) |
| Buyback reserve · `BuybackReserve` | `0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB) | [economics/BuybackReserve.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/BuybackReserve.sol) | Verified (exact match) |
| Buyback executor · `BuybackExecutor` | `0xAa22377DF1B3d715721e63a7213876aC79917af6` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xAa22377DF1B3d715721e63a7213876aC79917af6?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xAa22377DF1B3d715721e63a7213876aC79917af6) | [economics/BuybackExecutor.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/BuybackExecutor.sol) | Verified (exact match) |
| Burn verifier · `BurnVerifier` | `0x2289e5Ce0bDF0D4aACf1b0A577841ed8173aE401` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x2289e5Ce0bDF0D4aACf1b0A577841ed8173aE401?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x2289e5Ce0bDF0D4aACf1b0A577841ed8173aE401) | [economics/BurnVerifier.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/BurnVerifier.sol) | Verified (exact match) |
| $LOCK market adapter · `OmegaV3BuybackAdapter` | `0xD8D1f3640F6eE1F0A6D5a4512f09a74dF00Eb40A` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xD8D1f3640F6eE1F0A6D5a4512f09a74dF00Eb40A?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xD8D1f3640F6eE1F0A6D5a4512f09a74dF00Eb40A) | [economics/OmegaV3BuybackAdapter.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/OmegaV3BuybackAdapter.sol) | Verified (exact match) |
| Reward distributor · `RewardDistributor` | `0x34205fC63e418e7a1C1E0561a3b048678e07bCBB` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x34205fC63e418e7a1C1E0561a3b048678e07bCBB?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x34205fC63e418e7a1C1E0561a3b048678e07bCBB) | [economics/RewardDistributor.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/RewardDistributor.sol) | Verified (exact match) |
| Team treasury ledger · `TeamTreasuryLedger` | `0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2) | [economics/TeamTreasuryLedger.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/TeamTreasuryLedger.sol) | Verified (exact match) |
| HoodLock eligibility reader · `HoodLockEligibilityAdapter` | `0x7BEF6f9788d7A5C14b8C03c09d3B4dFEA30aCA05` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x7BEF6f9788d7A5C14b8C03c09d3B4dFEA30aCA05?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x7BEF6f9788d7A5C14b8C03c09d3B4dFEA30aCA05) | [economics/HoodLockEligibilityAdapter.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/economics/HoodLockEligibilityAdapter.sol) | Verified (exact match) |

## AI agents

| Contract | Address | Code | Source | Status |
| --- | --- | --- | --- | --- |
| Agent wallet factory (agent accounts with owner-set spend caps) · `OmegaAgentWalletFactory` | `0xB388A3E05E052eaa1341B77E15a5cE6c83981515` | [Blockscout](https://robinhoodchain.blockscout.com/address/0xB388A3E05E052eaa1341B77E15a5cE6c83981515?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0xB388A3E05E052eaa1341B77E15a5cE6c83981515) | [agents/OmegaAgentWalletFactory.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/agents/OmegaAgentWalletFactory.sol) | Verified (exact match) |
| Agent wallet factory v2 (rolling spend limits, owner-approved requests, signed x402 payments) · `OmegaAgentWalletFactoryV2` | `0x396d40bFE294d2be2002d31DC8C7bC285E4480E6` | [Blockscout](https://robinhoodchain.blockscout.com/address/0x396d40bFE294d2be2002d31DC8C7bC285E4480E6?tab=contract) · [Sourcify](https://repo.sourcify.dev/4663/0x396d40bFE294d2be2002d31DC8C7bC285E4480E6) | [agents/OmegaAgentWalletFactoryV2.sol](https://github.com/OmegavaultRH/omega/blob/main/contracts/src/agents/OmegaAgentWalletFactoryV2.sol) | Verified (exact match) |

The v2 factory keeps the agent wallet's creation code in a small data contract it created itself, `0x48A12bD99Ce46dC8eEe096649b03eD889ff6f5d5` (its `walletCode()`). That account holds a zero byte followed by the compiled `OmegaAgentWalletV2` creation code, as data that is never run, so there is nothing for Sourcify to match: you can check it by comparing its code with `0x00` plus `type(OmegaAgentWalletV2).creationCode` from the verified source.

## Third-party contracts OMEGA uses

These are not OMEGA contracts. OMEGA calls them or holds their tokens; their source is published, or not, by
their own teams.

| Contract | Address |
| --- | --- |
| Relay depository (Relay protocol) | `0x4cD00E387622C35bDDB9b4c962C136462338BC31` |
| WETH | `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` |
| USDG token | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` |
| Uniswap SwapRouter02 | `0xCaf681a66D020601342297493863E78C959E5cb2` |
| ERC-5564 stealth address announcer | `0x55649E01B5Df198D18D95b5cc5051630cfD45564` |
| Arbitrum L2 gateway router (official bridge) | `0x1E324B9316138CA9a73F960213621AD1aaf01B89` |
| ArbSys precompile | `0x0000000000000000000000000000000000000064` |

The HoodLock `RobinhoodLocker` is listed in [Contracts](contracts.md#external-dependency-hoodlock).

## Check it yourself

1. Open an address on [Blockscout](https://robinhoodchain.blockscout.com) or
   [Sourcify](https://repo.sourcify.dev) and read the source in the Contract tab.
2. Rebuild it: clone the repository, run `forge build` in `contracts/` and compare the runtime bytecode of the
   contract with `cast code <address> --rpc-url https://rpc.mainnet.chain.robinhood.com`. Only the immutable values
   set by the constructor differ, and Sourcify fills those in from the creation transaction.
3. Run `node contracts/script/verify-sourcify.mjs --status` to print the Sourcify status of every address. Without
   `--status` it rebuilds, checks the bytecode against the chain and submits any contract that is not verified yet.
4. `node contracts/script/check-contract-sources.mjs` checks that this page, the deployment records and
   `contracts/script/verify/sources.4663.json` list the same addresses.
