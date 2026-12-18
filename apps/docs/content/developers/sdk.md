---
title: SDK
section: developers
order: 2
summary: The typed TypeScript SDK. Built in the repository with the live contract addresses; not on npm yet.
status: Launching soon
---

# SDK

> **Status: Launching soon.** `@omega/sdk` is built and tested in the OMEGA repository, but it is **not published**
> to npm or any other registry yet. It already uses the deployed Robinhood Chain contract addresses. Until it is
> published you cannot `npm install` it. The examples below show the API as it exists in the repository today.

## Packages

| Package | Role |
| --- | --- |
| `@omega/domain` | Exact amounts, revenue split, fee table, lifecycle, quotes, assets, holdings, errors, missions, feature registry |
| `@omega/chain` | Chain registry, read client, EIP-6963 discovery, HoodLock, Uniswap, canonical bridge, Across and Relay adapters |
| `@omega/crypto` | ML-DSA, key container, auth payload, pairing, backup verification, stealth keys, redaction |
| `@omega/security` | Transaction and typed-data decoding, findings, allowance scan, revoke builder, token risk |
| `@omega/sdk` | Typed facade over the above |

All five packages are private (version `0.1.0`) until the SDK is published.

## Rules the SDK follows

- Amounts are `bigint` base units end to end. No JavaScript floats for value comparisons.
- No backend signing. No key export. Signing happens in the user's wallet or on the user's device.
- Every money-moving builder returns an unsigned, reviewable request. Nothing is auto-retried.
- Unsupported networks are detected and reported, never silently accepted.

## `@omega/sdk`

| Export | What it does |
| --- | --- |
| `createOmegaSdk({ chainId, rpcUrl?, wallet?, vaultSigner?, api? })` | Main client. Groups: `chain`, `hoodlock`, `tokens`, `tx`, `security`, `vault`, `stealth`, `revenue` |
| `discoverCapabilities(chainId)` | Which features exist on a chain, with their Live / Launching soon / Coming soon label |
| `detectNetwork(chainId)` | Supported or not, with a typed reason instead of an exception |
| `createRevenueApiClient({ baseUrl })` | Typed reader for the public API's revenue, epoch and buyback endpoints |
| `createStealthApi(readClient)` | Stealth address (ERC-5564) helpers |
| `buildOmegaSwapTx`, `omegaSwapFee`, `validateOmegaSwapQuote` | Any-token swap through the Omega swap contract (live) |
| `encodeShieldedSwap`, `encodeShieldedSendNote`, `encodeShieldedBridge` | Privacy-pool actions. Sends and bridge-out are live on chain (17 Dec 2026), shielded swaps since 18 Dec 2026. The SDK itself is not on npm yet |

Every builder in `tx` returns an **unsigned** request (`to`, `data`, `value`, `description`) for the user's wallet
to review and sign: `quoteSwap` and `buildSwap` (Uniswap v3), `buildExactApproval`, `buildRevoke`,
`buildCanonicalWithdrawal` and `simulate`.

```ts
import { createOmegaSdk } from '@omega/sdk';

const sdk = createOmegaSdk({ chainId: 4663 }); // Robinhood Chain mainnet, public RPC
const caps = sdk.capabilities();               // features with their status labels
const total = await sdk.hoodlock.totalLocks();  // read-only call to the HoodLock locker
```

## `@omega/domain`

| Area | Exports (selection) |
| --- | --- |
| Amounts | `parseUnits`, `formatUnits`, `formatAmount`, `makeAmount`, `parseAmount`, `compareAmounts`, `addAmounts`, `subAmounts`, `applyBps`, `maxWithGasReserve`, `rescale`, `amountToJSON` / `amountFromJSON` |
| Revenue | `splitRevenue`, `splitWithLedger`, `splitSequence`, `HOODLOCK_BPS` (4000), `LOCKERS_BPS` (5000), `TEAM_BPS` (1000) |
| Fees | `FEE_SCHEDULE`, `FEE_CAP_BPS` (100), `formatFeeBps` |
| Lifecycle | `TX_STATES`, `SINGLE_CHAIN_STATES`, `BRIDGE_STATES`, `TERMINAL_STATES`, `POST_SUBMISSION_STATES`, `JOB_KINDS`, `MaterialSchema` |
| Quotes | `QuoteSchema`, `parseQuote`, `isQuoteFresh`, `quoteSecondsRemaining`, `PRIVACY_MODES` |
| Assets | `AssetSchema`, `assetId`, `assetIdOf`, `parseAssetId`, `assetUsability`, `NATIVE` |
| Holdings | `BALANCE_BUCKETS`, `aggregateHoldings`, `DoubleCountError` |
| Errors | `ERROR_CODES`, `ERROR_SPECS`, `OmegaError` |
| Feature registry | `FEATURES`, `AVAILABILITY_LABELS`, `MATURITY_LEVELS`, `BLOCKER_IDS` |
| Missions | `MISSIONS`, `startMission`, `completeStep`, `missionStatus`, `dismissMission` |

```ts
import { parseUnits, splitRevenue } from '@omega/domain';

const fee = parseUnits('1.5', 6);          // 1_500_000n (USDG has 6 decimals)
const { hoodlock, lockers, team, dust } = splitRevenue(fee);
// hoodlock 600_000n, lockers 750_000n, team 150_000n, dust 0n
```

## Licensing

Copyright © 2026 OMEGA. All rights reserved, except where a file states its own licence: the Omega Solidity sources
are published under the MIT licence, and third-party code keeps its original licence. See the Licence section of the
repository README.
