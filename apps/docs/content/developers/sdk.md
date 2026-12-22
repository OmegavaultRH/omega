---
title: SDK
section: developers
order: 2
summary: The typed TypeScript SDK for building on Omega on Robinhood Chain. Six MIT packages under @omegavaultrh on npm.
status: {{status:sdkOnNpm}}
---

# SDK

:::unless sdkOnNpm
> **Status: Launching soon.** The six SDK packages are built, tested and packed in the OMEGA repository under their
> npm names, but they are **not on npm yet**, so `npm install` does not work until they are published. You can build
> and use them from the repository today: see [Use it before it is on npm](#use-it-before-it-is-on-npm).
:::
:::when sdkOnNpm
> **Status: Live.** The SDK packages are published on npm under the `@omegavaultrh` scope.
:::

The OMEGA SDK lets anyone build on Omega's technology on Robinhood Chain: read and plan withdrawals from
quantum-resistant vaults, read privacy pools and build shielded actions, quote swaps through the Omega swap contract
with its fee, tell the official $OMEGA from lookalikes, and check transactions before a user signs them. It uses the
Omega contract addresses verified on chain and never signs or sends anything by itself.

## Packages

| npm package | What it holds | Depends on |
| --- | --- | --- |
| `@omegavaultrh/sdk` | One typed client (`createOmegaSdk`) over everything below, Omega swap builder, stealth addresses, privacy-pool calldata | chain, security, crypto, domain |
| `@omegavaultrh/privacy` | Privacy pools: shielded action builders, pool reads, note maths, encrypted notes file, proving inputs, relayer client | sdk, chain, security, crypto, domain |
| `@omegavaultrh/security` | Transaction and typed-data decoding, findings, allowance scan, revoke builder, token risk, vault transaction builders and checks | chain, crypto, domain |
| `@omegavaultrh/chain` | Chain registry, read client, Omega contract addresses, Omega swap routing and fees, Uniswap, HoodLock, canonical bridge, Across, Relay | domain |
| `@omegavaultrh/crypto` | ML-DSA-65 vault keys, vault auth payload, pairing, sealed containers, stealth keys, Poseidon | none |
| `@omegavaultrh/domain` | Exact amounts, fee table, 40/50/10 revenue split, lifecycle, quotes, assets, errors, $OMEGA registry | none |

All six are ES modules with TypeScript declarations, need Node 20.19 or later (or a current browser bundler), and use
[viem](https://viem.sh) for chain access. They are released together with the same version number. In the OMEGA
repository they live in `packages/` under the workspace names `@omega/<name>`; the release step publishes them under
`@omegavaultrh/<name>`.

The packages for AI agents, [`@omegavaultrh/mcp`, `@omegavaultrh/agent-tools` and `@omegavaultrh/x402-seller`](agents.md),
are built on these and released with them under the same version number.

## Install

```sh
npm install @omegavaultrh/sdk
```

Install the lower-level packages too when you import from them directly, for example
`npm install @omegavaultrh/sdk @omegavaultrh/chain @omegavaultrh/security viem`.

```ts
import { createOmegaSdk } from '@omegavaultrh/sdk';

const sdk = createOmegaSdk({ chainId: 4663 }); // Robinhood Chain mainnet, public RPC
const caps = sdk.capabilities();               // features with their status labels
const total = await sdk.hoodlock.totalLocks();  // read-only call to the HoodLock locker
```

## Examples

The [`examples/`](https://github.com/OmegavaultRH/omega/tree/main/examples) folder of the repository has four programs
that run against Robinhood Chain mainnet. They only read and build; nothing is signed or sent.

| File | What it shows |
| --- | --- |
| `read-vault.mjs` | Find the newest Omega vault (or read one you pass) and print its on-chain state |
| `quote-omega-swap.mjs` | Quote ETH to USDG through the Omega swap contract with the live Omega fee |
| `check-omega-token.mjs` | Tell the official $OMEGA from a lookalike by its address |
| `plan-vault-withdrawal.mjs` | Build a vault withdrawal with the Omega fee and the digests a device key signs |

Each package README on npm also has a short example that runs as written.

:::unless sdkOnNpm
## Use it before it is on npm

```sh
git clone https://github.com/OmegavaultRH/omega && cd omega
pnpm install
pnpm build:sdk                         # builds the six packages and links them under their npm names
node examples/quote-omega-swap.mjs     # runs against Robinhood Chain mainnet
pnpm pack:sdk                          # npm tarballs in dist-npm/tarballs/ for your own project
```

In your own project, `npm install <path>/dist-npm/tarballs/*.tgz` installs all six.
:::

## Rules the SDK follows

- Amounts are `bigint` base units end to end. No JavaScript floats for value comparisons.
- No backend signing. No key export. Signing happens in the user's wallet or on the user's device.
- Every money-moving builder returns an unsigned, reviewable request. Nothing is auto-retried.
- Unsupported networks are detected and reported, never silently accepted.

## `@omegavaultrh/sdk`

| Export | What it does |
| --- | --- |
| `createOmegaSdk({ chainId, rpcUrl?, wallet?, vaultSigner?, api? })` | Main client. Groups: `chain`, `hoodlock`, `tokens`, `tx`, `security`, `vault`, `stealth`, `revenue` |
| `discoverCapabilities(chainId)` | Which features exist on a chain, with their Live / Launching soon / Coming soon label |
| `detectNetwork(chainId)` | Supported or not, with a typed reason instead of an exception |
| `omegaContracts(chainId)` | The Omega contract addresses deployed on a chain |
| `createRevenueApiClient({ baseUrl })` | Typed reader for the public API's revenue, epoch and buyback endpoints |
| `createStealthApi(readClient)` | Stealth address (ERC-5564) helpers |
| `buildOmegaSwapTx`, `omegaSwapFee`, `validateOmegaSwapQuote` | Any-token swap through the Omega swap contract (live) |
| `encodeShieldedSwap`, `encodeShieldedSendNote`, `encodeShieldedBridge` | Privacy-pool actions. Sends and bridge-out are live on chain (17 Dec 2026), shielded swaps since 18 Dec 2026 |

Every builder in `tx` returns an **unsigned** request (`to`, `data`, `value`, `description`) for the user's wallet
to review and sign: `quoteSwap` and `buildSwap` (Uniswap v3), `buildExactApproval`, `buildRevoke`,
`buildCanonicalWithdrawal` and `simulate`. For any-token routes through the Omega swap contract use
`quoteAnyTokenRoute` from `@omegavaultrh/chain`, as in `examples/quote-omega-swap.mjs`.

## `@omegavaultrh/domain`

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
| $OMEGA | `omegaToken`, `isOfficialOmega`, `omegaLookalike` (subpath `@omegavaultrh/domain/omegaToken`) |

```ts
import { parseUnits, splitRevenue } from '@omegavaultrh/domain';

const fee = parseUnits('1.5', 6);          // 1_500_000n (USDG has 6 decimals)
const { hoodlock, lockers, team, dust } = splitRevenue(fee);
// hoodlock 600_000n, lockers 750_000n, team 150_000n, dust 0n
```

## Privacy pools and proving keys

Privacy-pool proofs are made on the user's device (PLONK over the public Hermez Powers of Tau, so there is no setup
ceremony). The proving keys are large and are **not** inside `@omegavaultrh/privacy`. The package downloads them at run
time and refuses any file whose sha256 differs from a pinned value: your app pins the sha256 of the keys
`manifest.json`, and the manifest pins every file. The keys OMEGA serves for Robinhood Chain are at
`https://app.omegavault.tech/privacy/keys/`; the package README gives the current pin and a runnable example.

## Versioning

The packages follow semantic versioning and are released together. `0.x` means the API can still change between
minor versions. See [Versioning and releases](versioning-and-releases.md).

## Licensing

The SDK packages and the agent packages are published under the **MIT licence**, with a LICENSE file in each package, so you can use
them in your own apps, open source or commercial. The rest of the OMEGA repository is All Rights Reserved, except
where a file states its own licence: the Omega Solidity sources are published under the MIT licence, and third-party
code keeps its original licence. See the Licence section of the repository README.
