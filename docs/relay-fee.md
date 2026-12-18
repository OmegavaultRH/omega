# Omega fee on Relay routes (Relay fee wrapper add-on)

Status (2026-12-18): **Live.** `OmegaRelayFeeWrapper` `0xE5f2e610B0ca97e57E775F850e01e74AeCAc4b87`, tx `0x7885c3fb…8d0e`,
block 141350735, from `0x9E69…aB75` at nonce 89 (plan `0xa9f21368…956a69`). Runtime code matches the plan
(`0xc48c6f3f…b43d`); FEE_CONFIG, FEE_SINK (bridge sink `0x187f…2052`) and DEPOSITORY checked on chain. Relay routes from
Robinhood Chain now carry the 0.10% BRIDGE_FAST fee.

## 1. The problem

The Omega fee on fast bridges is the governed product `BRIDGE_FAST` (0.10 %, `OmegaFeeConfig`). Relay's own way to
charge an integrator fee (`appFees` in the quote) pays into an **off-chain balance** that only the recipient wallet can
claim, by signing (`POST /app-fees/{wallet}/claim`). `OmegaFeeConfig.feeRecipient` is immutable and is the bridge
`OmegaFeeSink`, a contract that cannot sign. A Relay app fee paid to it would be stuck forever, so the apps refuse it
(`apps/web/src/flows/fees.ts` `bridgeAppFee`).

## 2. What the live Relay depository does (evidence)

Relay depository on Robinhood Chain: `0x4cD00E387622C35bDDB9b4c962c136462338BC31`, pinned in
`packages/chain/src/relay.ts`.

- **Code:** about 8.6 KB of runtime code, not a proxy (EIP-1967 implementation slot empty). Its codehash, read on the
  live RPC on 2026-12-16, is `0xc8b9128d5bc2534ff2b2d7a45fd35a657ec345f5b9ad1d7a05b47b73d1ef4b07`. Its selectors are
  `depositNative(address,bytes32)`, `depositErc20(address,address,uint256,bytes32)`,
  `depositErc20(address,address,bytes32)`, `execute(((address,bytes,uint256,bool)[],uint256,uint256),bytes)`,
  `callRequests`, `allocator`, `setAllocator`, Solady `Ownable` (owner `0xF61A…775A`, allocator `0x63C1…6b56`) and
  `eip712Domain`.
- **The depositor is an argument, not msg.sender.** Relay's EVM reference says: "set to `address(0)` to credit
  `msg.sender`". On a local anvil fork of 4663, a synthetic account called `depositNative(U, id)` with a different
  account `U`. The emitted `RelayNativeDeposit(from, amount, id)` named **U**. With `depositor = 0` it named the caller.
  Relay's Oracle attests deposits from these events.
  - The same holds for ERC-20 (`test/fork/RelayFeeWrapperFork.t.sol`): `RelayErc20Deposit.from` = the user, even
    though the wrapper sent the transaction and its tokens were pulled.
- **Order binding:** the deposit carries only `(depositor, token, amount, orderId)`. Recipient, destination, output
  and refund address live in Relay's order. The app already checks the order against the request: the recipient, the
  destination, the output token and minimum, and that refunds go only to the depositor or the recipient.
- **Withdrawals and refunds** are allocator-signed `execute` calls. They pay whoever Relay's order and Hub say: for
  refunds, the order's refund recipient (checked = the user). Nothing is ever paid back to the contract that sent the
  deposit, so a wrapper never receives Relay refunds and cannot strand them.

**Verdict: feasible.** A wrapper can take the Omega fee on-chain and deposit for the user. Relay then credits and
refunds the user exactly as if they had deposited themselves.

## 3. Design: `OmegaRelayFeeWrapper`

File: `contracts/src/fees/OmegaRelayFeeWrapper.sol` (it builds on `OmegaFeeWrapperBase`, like the Across wrapper).
Interface: `contracts/src/fees/interfaces/IRelayDepository.sol`. Size: 4,791 B runtime.

- `depositNative(orderId, depositAmount, maxFeeBps, deadline)` (payable) and
  `depositErc20(token, depositAmount, orderId, maxFeeBps, deadline)`.
- **Product `BRIDGE_FAST`**, the existing fast-bridge product (10 bps, active in the live table), not `RELAY_MARGIN`.
  `RELAY_MARGIN` is the privacy relayer's margin, charged by the shielded send and bridge adapters.
  - No fee-owner action is needed, and no new product either.
- **The fee is on top of the exact deposit:** `fee = depositAmount × bps / 10 000` and `total = deposit + fee`.
  - The Relay order is quoted for an exact input amount. Taking the fee from a gross amount would let a rate change
    between quote and inclusion change the deposit, and break the match with the order.
  - Here the deposit never moves; only the capped fee can move.
- **Checks, in this order:**
  1. the deadline;
  2. `orderId ≠ 0` and `amount > 0`;
  3. the live rate is ≤ `maxFeeBps` (which the user signed) and ≤ 1 %.
- **ETH:** `msg.value` must be ≥ deposit + fee. Anything above the fee due is returned to the sender: this happens when
  the rate fell after signing. A sender that refuses ETH makes the call revert.
- **ERC-20:** the wrapper pulls exactly deposit + fee and refuses fee-on-transfer tokens (`InexactTransfer`). It
  approves the depository for exactly the deposit, deposits, then resets the approval to 0.
- The depositor is always `msg.sender`, so there is no parameter that could redirect the credit.
- The fee goes to the deployed bridge `OmegaFeeSink`, then the FeeCollector (the 40/50/10 split from there is
  Launching soon).
- **No owner, admin, pause, upgrade or sweep.** The depository is immutable, and the plan pins its codehash. The
  wrapper ends every call with its own balance unchanged and no allowance left. It is `nonReentrant`.
- **What stays trusted** is the same as a direct Relay deposit: Relay's solver fills, and Relay attests the order.

### Client side

- `packages/chain/src/relayFee.ts` has the following parts:
  - the ABI;
  - `relayFeeWrapperAddress(chainId)` (from the deployments key `relayFeeWrapper`);
  - `splitRelayAmount(gross, bps)`: the largest deposit whose deposit + fee fits in the user's amount;
  - `buildRelayDepositViaOmega(quote, wrapper, maxFeeBps, deadline)`. It refuses a quote that carries a Relay app fee.
    For ERC-20 it returns an exact approval of deposit + max fee to the wrapper;
  - `decodeRelayFeeWrapperCall`.
- `packages/security`:
  - `decode.ts` names the call a bridge deposit with `omegaFeeWrapper`, `omegaMaxFeeBps` and `relayOrderId`;
  - `partnerBridge.ts` `verifyPartnerDeposit` (Relay + `viaOmega`) checks each of these:
    - the Omega Relay contract is the target;
    - the exact order amount;
    - ETH value = deposit + max fee;
    - token;
    - fee cap;
    - deadline;
    - order id;
    - Relay order recipient, chain, output and minimum.
  - `verifyPartnerApproval` accepts only the wrapper as spender when it is used.
- **Web** (`apps/web/src/flows/fees.ts` `relayOmegaFee`, `partnerBridge.ts`):
  - **Only when** `omegaDeployment(4663, 'relayFeeWrapper')` exists **and** the live table charges `BRIDGE_FAST`, the
    flow does this:
    1. it splits the amount;
    2. it quotes Relay for the deposit with no app fee;
    3. it builds the wrapper call (never Relay's own deposit step);
    4. it shows "Includes the Omega fee (0.10 %), taken by the Omega Relay contract".
  - Otherwise nothing changes: the route deposits directly and shows "Omega fee: none yet".
- **Extension and mobile:** their reviews decode the call through `@omega/security`. Their Relay routes keep "no Omega
  fee" until the same switch is wired there after deployment.

## 4. Tests

- **Foundry unit and fuzz tests:** `contracts/test/fees/OmegaRelayFeeWrapper.t.sol`, 18 tests, fuzz 512 runs each.
  They cover these cases:
  - the user is credited;
  - the exact deposit;
  - the fee to the sink, and flushed to the collector;
  - excess ETH is returned;
  - underpayment, a rate above the signed cap, expiry, a zero id or amount, fee-on-transfer, and a short pull by the
    depository are each refused;
  - re-entry from the refund is blocked;
  - unsolicited ETH is refused.
- **Fork test against the LIVE depository and the LIVE core** (fee table `0x6338…7aD2`, bridge sink `0x187f…2052`):
  `contracts/test/fork/RelayFeeWrapperFork.t.sol`, opt-in `OMEGA_FORK=1`, 3/3 pass.
  - The ETH and WETH deposits are credited to the user in the depository's own events, with the exact amounts.
  - The fee lands in the live bridge sink.
  - No allowance is left.
- **vitest:**
  - `packages/chain/src/relayFee.test.ts` (7 tests);
  - `packages/chain/src/relayFeeGenDeployments.test.ts` (4 tests);
  - `packages/security/src/relayFeeWrapper.test.ts` (11 tests);
  - `apps/web/src/flows/relayFee.test.ts` (5 tests, the switch).

## 5. Deploy (add-on, like xchain; separate config, script and plan mode)

- **Config:** `contracts/deploy/relayfee.config.json`.
  - It pins the depository and its codehash.
  - Roles: `feeOwner` is the founder's wallet, and the script checks only that the deployer is different. The wrapper
    itself has no roles.
- **Scripts:** `script/deploy/OmegaRelayFeeDeployBase.sol`, `DeployOmegaRelayFee.s.sol` (one contract creation) and
  `VerifyOmegaRelayFee.s.sol` (9 checks).
- **Plan:** `node script/deploy/plan.mjs --relayfee --config deploy/relayfee.config.json --deployer <addr>
  --core-deployment deployments/4663/omega.json`. The code is in `plan-relayfee.mjs`; `plan.mjs` only gained the flag
  hook.
- **After deploying:** save `contracts/deployments/4663/relayfee.json`, then run
  `node packages/chain/scripts/gen-deployments.mjs`.
  - That merges only `relayFeeWrapper`, `relayFeeConfig`, `relayFeeSink` and `relayDepository`.
  - It refuses anything else, and fee config or sink copies that differ from the core.
- **Preview plan** (2026-12-16; synthetic deployer `0x5AfE…dE05`; LIVE core file; fork block 139060486):
  - 1 step, 1,122,190 gas;
  - verify 9 PASS / 13 reads in both runs;
  - 0 multisig actions;
  - fingerprint `0x7e25b3eba9995639a3e0ff5814957bac32373831ec4fcc4ae85470ec8f2a8ded`. This is a preview only: the
    deployer has no key. Regenerate with the real deployer.

## 6. Open point to check before switching it on

Relay's documentation does not say in words that a deposit sent by a contract on behalf of the `depositor` is filled
like a direct one. The contract and its events show it, and smart-wallet deposits work the same way, but it has not
been seen end to end. Before the apps are pointed at the wrapper, make one small real Relay bridge through it (founder,
own wallet, for example 0.001 ETH to Ethereum), check the fill, and only then rebuild the apps with the deployments
file.
