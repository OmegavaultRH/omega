# OMEGA shared packages

TypeScript source packages used by web, the MV3 extension, Expo/React Native and services. They are consumed as
source (`exports: { ".": "./src/index.ts" }`) and there is no build step. None of them use Node-only APIs at
runtime. `packages/design` belongs to the design track and is not covered here.

```
pnpm -r typecheck                 # tsc -p . in every package
pnpm vitest run packages          # unit tests (live tests skipped)
OMEGA_LIVE=1 pnpm vitest run packages/chain/src/live.integration.test.ts   # read-only mainnet RPC
node packages/sdk/examples/hoodlock-integration.ts                         # runnable read-only examples
```

Rules that hold in every package:
- Amounts are `bigint` base units end to end. Floats are used only for timestamps, indices and display.
- Nothing signs or broadcasts on its own. Builders return calldata. Sending needs a wallet session, a chain with
  approved writes, and a user action.
- "No known risk found" is the best security verdict. It is never shown as "safe". The simulation never makes up
  asset changes.
- Feature state: users only ever see the availability labels Live, Launching soon and Coming soon, from the
  `FEATURES` registry in `@omega/domain` (`maturity.ts`). The maturity level is internal and never shown as a label.

Dependency graph: `domain` ← `chain` ← `security` ← `sdk`; `crypto` has no workspace dependencies; `sdk` depends on all of them.

## @omega/domain

Pure models with no I/O.

| Module | Exports |
| --- | --- |
| `amount.ts` | `parseUnits(text, decimals, locale)` (strict: en/de/sv separators, no exponent/sign/hex), `formatUnits`, `formatUnitsParts`, `formatAmount`, `makeAmount`, `parseAmount`, compare/add/sub/`applyBps`/`min`/`max`, `maxWithGasReserve`, `gasReserveFor`, `rescale`, `UINT256_MAX`, `AmountError` |
| `revenue.ts` | 40/50/10 split identical to `RevenueRouter.sol` (cumulative floor per asset; dust 0..2 held): `splitOf`, `splitRevenue(raw, carry)`, `ZERO_CARRY`, `DustLedger`, `splitWithLedger`, `splitSequence` |
| `revenue-vectors.ts` | `buildRevenueVectors()`: the source of `test-vectors/revenue-split.json` (regenerate with `node packages/domain/scripts/gen-revenue-vectors.ts`) |
| `lifecycle.ts` | Transaction/bridge job state machine: `createJob`, `transition` (pure), `isQuoteExpired`, review invalidation through `materialDigest`, idempotency keys, `prepareUserRetry` (only when the user starts it; nothing retries automatically), `serializeJob`/`deserializeJob`, `JobSchema` |
| `quote.ts` | `QuoteSchema` (§13.1, strict refinements), `parseQuote`, `isQuoteFresh`, `quoteSecondsRemaining` |
| `asset.ts` | `AssetSchema` with verification status, `assetId`/`parseAssetId`, `assetUsability` |
| `account.ts` | `aggregateHoldings` (throws `DoubleCountError`; liabilities and derived values are excluded from owned value) |
| `maturity.ts` | `FEATURES` registry, `getFeature`, `realFundsAllowed`, `validateRegistry` (banned wording and real evidence paths; tests check every path exists) |
| `missions.ts`, `errors.ts`, `i18n.ts` | Missions; error taxonomy with `classifyError`; `en` catalog with `translate` |

## @omega/chain

viem-based reads and calldata builders.

| Module | Exports |
| --- | --- |
| `chains.ts` | Support matrix v`1.0.0`: Robinhood Chain 4663 (`status: read_only`: Omega never sends transactions itself; the user's wallet signs), testnet 46630, anvil 31337; `getChain`, `requireChain`, `checkNetwork`, `toViemChain`, explorer URL helpers |
| `read.ts` | `createReadClient`, `getNativeBalance`, `estimateFees`, `simulateCall` (eth_call only; `assetChanges: null`), `probeFinality`, `finalizedCutoff`, `txFinality` |
| `hoodlock.ts` | `createHoodLockAdapter` (getLock, totalLocks, fee, admin, feeCollector, getOwnedLocks with stale/duplicate filter, locksByToken), `readHoodLockEvents` (paged, finalized cutoff), `decodeHoodLockLog`, `replayHoodLockEvents` |
| `erc20.ts` | `readErc20Metadata` (bytes32 fallback, sanitised), `readErc20Balance`, `readErc20Allowance` |
| `eip.ts` | `discoverWallets` (EIP-6963, conflict-aware), `createWalletSession` (EIP-1193; epoch-bound sessions; re-checks the chain before sending; `switchNetwork` only for chains in the registry) |
| `uniswap.ts` | `quoteUniswapV3ExactIn` (QuoterV2 via eth_call across 100/500/3000/10000 at a pinned block, returning a §13.1 Quote), `buildExactInputSingleTx` (SwapRouter02; recipient = user; refuses a zero minimum), `buildExactApprovalTx` (exact amount only) |
| `bridge.ts` | `BridgeAdapter` interface, `createCanonicalBridgeAdapter` (ArbSys `withdrawEth` / gateway `outboundTransfer` calldata), `earliestClaimTime` (7 days), `canonicalWithdrawalEvents`, `PARTNER_BRIDGES` (Across, Relay) |
| `across.ts`, `relay.ts` | Partner bridges (Live): Across deposits through Omega's Across fee wrapper to 14 destinations (`PARTNER_DESTINATIONS`, `bridgeAssetsTo`), Relay deposits checked against the pinned depository |
| `provider.ts` | `OmegaChainProvider`, `VaultSigner` interface, `createChainProvider` |

## @omega/crypto

Implements `docs/key-lifecycle.md` v1 and `contracts/src/vault/OmegaVaultTypes.sol`. Built on `@noble/*` (`@noble/post-quantum` for ML-DSA-65).

| Module | Exports |
| --- | --- |
| `random.ts` | `randomBytes` (Web Crypto only; throws when it is missing; never falls back to Math.random), `wipe`, `constantTimeEqual` |
| `mldsa.ts` | ML-DSA-65 (FIPS 204 pure): `mldsaKeygen`, `mldsaSign` (hedged by default), `mldsaVerify`, `deviceKeyHash = keccak256(pk)`, `signVaultDigest`/`verifyVaultDigest` (ctx `OMEGA/PQVAULT/v1`) |
| `container.ts` | `OMGK` v1, 165 bytes: Argon2id/scrypt + XChaCha20-Poly1305 with the whole header as AAD; stores the seed only. `sealContainer`, `openContainer` (checks binding and `keccak256(pk) == keyHash`), `rewrapContainer`, `needsMigration`, `kdfMeetsPolicy`, role defaults |
| `authPayload.ts` | `OmegaVaultAction` (8 action types), `OmegaKeyPossession`, `OmegaVaultRecovery`: `buildVaultAction`, `validateVaultAction` (mirrors the contract's canonical-form checks), `encodeVaultAuthPayload`, `vaultAuthDigest`, `possessionDigest`, `recoveryDigest`, `describeVaultAction`, `selectorToExtra` |
| `pairing.ts` | §5 QR pairing: `createPairingOffer`/`encodePairingOffer`/`parsePairingOffer`, `pairingChallengeHash`, `pairingSas`, `createPairingResponse`, `encode`/`decodePairingResponse`, `toResponseFrames` + `FrameAssembler` (animated QR), `PairingSessionStore` (single use), `verifyPairingResponse`, `buildEnrollAction` |
| `backup.ts` | `createRecoveryKit` (role-2 OMGK, 256 MiB Argon2id), `verifyRecoveryKit` (offline check against the on-chain `recoveryKeyHash`) |
| `signer.ts` | `createLocalVaultSigner`: unlock → open container → re-derive key → sign → verify locally → wipe. Never signs remotely. |
| `redact.ts` | `redact`, `redactString`, `maskAddress`, `redactingLogger` |

Vectors: `test-vectors/auth-payload.json` (regenerate with `node packages/crypto/scripts/gen-auth-vectors.ts`; it includes the §6.5 spec vector and possession, recovery and pairing vectors), plus NIST ACVP and noble ML-DSA-65 vectors.

## @omega/security

| Module | Exports |
| --- | --- |
| `decode.ts` | `decodeCalldata` (ERC-20/721/1155, permit, Permit2 incl. `permitBatch`/`transferFrom`/`lockdown`, Uniswap routers, Universal Router `execute`, nested multicall up to depth 4), `flattenCalls`, `decodeTypedData`, `isUnlimited`, `canonicalForm` |
| `universalRouter.ts` | Universal Router command-stream decoder (`decodeUniversalRouterPlan`, `describePlan`, command ids cited from Uniswap source; real 4663 fixtures in `fixtures/ur-4663.json`) |
| `analyze.ts` | `analyzeTransaction`, `analyzeTypedData`: findings with category, severity, basis, confidence and safe actions; `VERDICT_TEXT`, `NO_KNOWN_RISK_CAVEAT` |
| `simulation.ts` | `envelopeSimulation` (not_run, stale, reverted and rpc_error are first-class results), `simulationsDisagree` |
| `poisoning.ts` | `findLookalikes`, `isKnownAddress` |
| `allowances.ts` | `scanAllowances` (Approval logs, 25k-block pages with adaptive halving, state read at a pinned block), `hintsStillCanonical`, `buildRevokeTx` |
| `auditLog.ts` | `AuditLog`: redacted and hash-chained |

## @omega/sdk

Launching soon: works from this repo with the live 4663 addresses; npm release coming soon.

`createOmegaSdk({ chainId, rpcUrl?, wallet?, vaultSigner?, api? })` exposes `chain`, `hoodlock`, `tokens`, `tx` (quoteSwap, buildSwap, buildExactApproval, buildRevoke, buildCanonicalWithdrawal, simulate, sendWithWallet with the write gate), `security`, `vault` (buildAuthorization, sign with the local signer only), `revenue` (OpenAPI-shaped client; raises `not_deployed` until there is a base URL; `previewSplit`) and `wallet`. Also `discoverCapabilities`, `detectNetwork`, `createRevenueApiClient`.

Examples (read-only, mainnet RPC): `examples/hoodlock-integration.ts`, `dapp-integration.ts`, `wallet-integration.ts`, `public-revenue-client.ts`.
