# Canonical bridge (Arbitrum Orbit) — verified addresses and formulas

- Date: 2026-12-14. Feature state: Live (maturity `local_implementation`, `packages/domain/src/maturity.ts`
  entries `public-bridge` and `public-bridge-deposits`).
- Code: `packages/chain/src/canonicalBridge.ts` (registry, builders, readers), `apps/web/src/flows/bridge.ts`,
  `apps/web/src/pages/Bridge.tsx`, `apps/extension/src/ui/screens/Flows.tsx` (Bridge screen).
- Tests: `packages/chain/src/canonicalBridge.test.ts` (synthetic fixtures),
  `packages/chain/src/canonicalBridge.live.test.ts` (read-only, `OMEGA_LIVE=1`).
- Nothing in this work signed, sent or broadcast a transaction. Every check below is `eth_call`, `eth_getCode`,
  `eth_getLogs`, `eth_getBlockBy*` or `eth_getTransactionReceipt`.

## 1. Sources

| Source | What it gave |
| --- | --- |
| https://docs.robinhood.com/chain/protocol-contracts (fetched 2026-12-14) | Every address in §2: core (Rollup, SequencerInbox), messaging (Delayed Inbox, Bridge, Outbox), token bridge (L1/L2 routers and gateways, WETH) for mainnet and testnet |
| https://docs.robinhood.com/chain/bridging | Deposit ~10 min via retryable tickets; manual redeem within 7 days if the L2 leg fails; withdrawal = initiate on L2, ~7 day challenge, claim on L1 |
| On-chain reads (§3) | Every address relationship, the gas token, the challenge period and the retryable lifetime |

RPCs used: `https://ethereum-rpc.publicnode.com` (chain 1), `https://ethereum-sepolia-rpc.publicnode.com`
(11155111), `https://rpc.mainnet.chain.robinhood.com` (4663), `https://rpc.testnet.chain.robinhood.com` (46630).

## 2. Addresses (all D + C: in the docs and confirmed on-chain)

### Robinhood Chain 4663 ↔ Ethereum 1

| Contract | Chain | Address |
| --- | --- | --- |
| Rollup (BoLD) | 1 | `0x23A19d23e89166adedbDcB432518AB01e4272D94` |
| Sequencer Inbox | 1 | `0xBd0D173EEb87D57A09521c24388a12789F33ba96` |
| Delayed Inbox | 1 | `0x1A07cc4BD17E0118BdB54D70990D2158AbAD7a2D` |
| Bridge | 1 | `0xDf8755334ce7A73cCF6b581C02eA649AE3E864b3` |
| Outbox | 1 | `0xf0ce991ea4A0d2400A4AB49b20ae333f6Dce3DE9` |
| L1 Gateway Router | 1 | `0x6a2E3a1e16FC29f27Ce61429746D558d656975bB` |
| L1 ERC20 Gateway | 1 | `0x85001CC4867C5e1C22dA4B79BB8852B9e2a06da0` |
| L1 Arb-Custom Gateway | 1 | `0x9368EAEbFe6E063C69dcF8126711A6997E0eCeE1` |
| L1 WETH Gateway | 1 | `0xF7e12b9614b509C747ab4423bC4ACF923759Cf1B` |
| L1 WETH | 1 | `0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2` |
| L2 Gateway Router | 4663 | `0x1E324B9316138CA9a73F960213621AD1aaf01B89` |
| L2 ERC20 Gateway | 4663 | `0xfd9b17206278C16DdaacF6AC8f05dBf97EdCb31e` |
| L2 Arb-Custom Gateway | 4663 | `0x912285144fC0f6e89d3Ed16F5Ab72f87A1878959` |
| L2 WETH Gateway | 4663 | `0x1D187C3E2dA52D72BC9C41e3AbA0fdFa6a7bF055` |
| L2 WETH | 4663 | `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` |
| ArbSys / ArbRetryableTx / NodeInterface | 4663 | `0x…64` / `0x…6E` / `0x…C8` (precompiles) |

### Robinhood Chain Testnet 46630 ↔ Sepolia 11155111

| Contract | Chain | Address |
| --- | --- | --- |
| Rollup (BoLD) | 11155111 | `0xdc5F8E399DBd8a9F5F87AeC4C23Beb12431b386D` |
| Sequencer Inbox | 11155111 | `0xA0D9dB3DC9791D54b5183C1C1866eFe1eCA7D414` |
| Delayed Inbox | 11155111 | `0xF2939afA86F6f933A3CE17fCAB007907B6b0B7a4` |
| Bridge | 11155111 | `0x96295BDad104eaD97cC08797b3dC68efF59CcF30` |
| Outbox | 11155111 | `0x8D180Caf588f3Da027BEf1F42a106Da93F90b166` |
| L1 Gateway Router | 11155111 | `0xF6F11aAEE80875776C264d93B37B34cE437382D1` |
| L1 ERC20 / Custom / WETH Gateway | 11155111 | `0x52C2976cbDEf48BcC51d07d3c523769F76ECBd09` / `0xFB4aa8024F70B00121723A9C923BaD0Dd2dFaf8F` / `0x8f8A6799F2b1978c6586318543c73D8Fb12f218f` |
| L1 WETH | 11155111 | `0x7b79995e5f793A07Bc00c21412e50Ecae098E7f9` |
| L2 Gateway Router | 46630 | `0x77bF00A6A90c600f214b34BAFBB7918c0cF113A8` |
| L2 ERC20 / Custom / WETH Gateway | 46630 | `0x8689aFB9086734e12beA6b5DF541a1da252Ea32a` / `0xE4EE9C15e2cA44136796342e31b67d953E67a70b` / `0x5A8F55202A625D12FFCb76F857FE4563bC8Ce413` |
| L2 WETH | 46630 | `0x7943e237c7F95DA44E0301572D358911207852Fa` |

Not used and not recorded in the registry: CoreProxyAdmin / L1 Proxy Admin (`0x1232813B…90FD`, upgrade admin of the
Bridge, Inbox and Outbox proxies — confirmed via the EIP-1967 admin slot), L2 Proxy Admin, L1 Multicall.

## 3. Verification calls (re-run by `verifyCanonicalBridgeDeployment`; 52/52 checks pass on each network)

| Check | Result (mainnet / testnet) |
| --- | --- |
| `eth_chainId` | 1 / 11155111 on L1; 4663 / 46630 on L2 |
| `eth_getCode` on every address in §2 | non-empty everywhere (Rollup 5172 B, proxies 2201–2202 B) |
| `Rollup.chainId()` | 4663 / 46630 |
| `Rollup.bridge()`, `.inbox()`, `.outbox()`, `.sequencerInbox()` | equal the Bridge, Delayed Inbox, Outbox, Sequencer Inbox above |
| `Rollup.latestConfirmed()` returns `bytes32`; `latestNodeCreated()` reverts | BoLD rollup (assertions, not nodes) |
| `Rollup.confirmPeriodBlocks()` | **45,818** Ethereum blocks (≈ 6.4 days at 12 s) / **20** Sepolia blocks |
| `Bridge.rollup()` | the Rollup |
| `Bridge.allowedDelayedInboxes(Inbox)` / `Bridge.allowedOutboxes(Outbox)` | true / true |
| `Bridge.nativeToken()` | reverts (selector `0xe1758bd8` absent) → ETH bridge, **ETH is the gas token** (not a custom-gas-token `ERC20Bridge`) |
| `Inbox.bridge()`, `Outbox.bridge()`, `SequencerInbox.bridge()` | the Bridge; `Outbox.rollup()` = Rollup |
| `Inbox.paused()` / `allowListEnabled()` (mainnet) | false / false |
| `L1GatewayRouter.counterpartGateway()` ↔ `L2GatewayRouter.counterpartGateway()` | point at each other |
| `L1GatewayRouter.inbox()`, `.defaultGateway()` | Delayed Inbox; L1 ERC20 Gateway |
| `L1GatewayRouter.getGateway(L1 WETH)`, `.calculateL2TokenAddress(L1 WETH)` | L1 WETH Gateway; L2 WETH |
| each L1 gateway `.counterpartGateway()`, `.router()`, `.inbox()` | its L2 gateway; L1 router; Delayed Inbox |
| each L2 gateway `.counterpartGateway()`, `.router()` | its L1 gateway; L2 router |
| WETH gateways `.l1Weth()`, `.l2Weth()` | the WETH pair above |
| `ArbSys.arbChainID()` | 4663 / 46630 |
| `ArbRetryableTx.getLifetime()` | 604,800 s (7 days) |

Nothing was left unverified among the addresses the code uses. A deployment that does not pass these checks must
be removed from `CANONICAL_BRIDGE_DEPLOYMENTS`; the UI then shows the canonical bridge as unavailable.

## 4. Formulas, and how each was checked against real traffic (read-only)

| Formula | Check (live test, 2026-12-14) |
| --- | --- |
| ETH deposit L2 tx hash = `keccak256(0x64 ‖ rlp[chainId, pad32(msgNum), aliased sender, to, value])` (sender as in `Bridge.MessageDelivered`) | computed hashes of 2 recent mainnet `depositEth` messages have successful receipts on 4663 |
| Retryable ticket id = `keccak256(0x69 ‖ rlp[chainId, pad32(msgNum), from, l1BaseFee, deposit, maxFeePerGas, gasLimit, to, l2CallValue, callValueRefund, maxSubmissionCost, excessFeeRefund, data])` | computed ids of 3 recent mainnet retryables exist on 4663 and are `redeemed`; 3 more were found among L2 `TicketCreated` events |
| Latest confirmed send state = newest `Outbox.SendRootUpdated(outputRoot, l2BlockHash)` → L2 block `sendCount` | mainnet: L2 block 132,951,860, sendCount 4,162; testnet: sendCount 295,356 |
| Claim = `NodeInterface.constructOutboxProof(sendCount, index)` → `Outbox.executeTransaction(proof, index, caller, destination, arbBlockNum, ethBlockNum, timestamp, callvalue, data)` | rebuilt claims for mainnet indices 4156–4161: unclaimed ones simulate **success** with `eth_call`; claimed ones revert **`AlreadySpent`**, which the Outbox raises only after the proof folded to a known root |

Before offering a claim, the code also checks locally that the proof leaf equals the item hash from the event and
that the proof folds to the returned root, and on L1 that `Outbox.roots(root)` is non-zero.

## 5. Choices and limits

- Deposits of ETH use `Inbox.depositEth()`, which always credits the sender's own address. If the sender has code
  on L1 (smart account or EIP-7702 delegation) the credit goes to the **aliased** address; the UI refuses that case.
- ERC-20 deposits go through `L1GatewayRouter.outboundTransfer` with `data = abi.encode(maxSubmissionCost, "")`.
  The router's gateway for the token must be one of the three verified gateways, or nothing is built. The exact L2
  calldata comes from `gateway.getOutboundCalldata`; the submission fee from `Inbox.calculateRetryableSubmissionFee`
  at the current L1 base fee; the L2 gas limit from `NodeInterface.estimateRetryableTicket` (via `eth_estimateGas`).
  Buffers follow the Arbitrum SDK defaults (submission +300 %, L2 fee per gas +500 %) plus +20 % gas; unused fees are
  refunded on L2 to the recipient. The approval is for exactly the amount.
- Retryable state: `redeemed` when the scheduled (or a later) redeem succeeded; `redeem_needed` when no successful
  redeem exists and `ArbRetryableTx.getTimeout` still answers (the UI builds `redeem(ticketId)`); `expired_or_unknown`
  when the ticket is gone and no successful redeem was found within 2,000,000 L2 blocks of creation.
- The claim ETA is an estimate (`ethBlockNum + confirmPeriodBlocks`, 12 s per block). Claim readiness itself is read
  from the confirmed send count, never from a timer.
- Every read comes from one public RPC per chain. A wrong or stale provider can show a wrong status; it cannot make
  the wallet sign something the review did not show.
- No transaction has been sent through these flows. Maturity stays `local_implementation`.
