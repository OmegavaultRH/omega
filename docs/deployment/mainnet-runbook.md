# Robinhood Chain mainnet (4663): deployment runbook

Status (2026-12-15): **core contracts DEPLOYED to mainnet 4663** by the founder from plan `0xe5ce27c7…6ea1e9` through
`/admin/deploy` (80 steps, deployer `0x9E69…aB75` now at nonce 80, every role with the founder EOA). Addresses:
`contracts/deployments/4663/omega.json`; bytecode matches the plan and `VerifyOmegaDeployment` gives 179 PASS / 0
FAIL. Since then: the OmegaSwapRouter add-on went live on 2026-12-16 (`contracts/deployments/4663/swaprouter.json`);
the privacy add-on (pools, Quantum Privacy Pools and the four shielded-action contracts) was deployed on 2026-12-17
(`privacy.json`, `docs/privacy/deploy-addon.md`; PLONK over the public Hermez Powers of Tau, no setup ceremony);
shielded swaps went live on 2026-12-18 after `enableRouter(SwapRouter02)`. Still deferred: buyback executor and burn
verifier ($LOCK, economics add-on ready to sign), eligibility adapter ($OMEGA, not launched), Pons
creator forwarder (not used). Earlier history (2026-12-14): the scripts below were dry-run on a local anvil fork of
chain 4663.

**Role holders.** The procedure below assumes every `roles.*` address is a Safe. The live 2026-12-15 deployment did
not use Safes: every role (admin, guardians, fee owner, fee guardian) is the founder's single wallet
`0xE5f3…c12c`. Where this runbook says "multisig", read "the configured role holder"; moving the roles to Safes is a
planned follow-up.

> ## Deployment inputs and notes (2026-12-18)
>
> The privacy add-on is deployed (2026-12-17). The buyback and rewards parts depend on item 3.
>
> 1. **PLONK setup (privacy pools).** The verifiers are snarkjs PLONK over the public Hermez
>    `powersOfTau28_hez_final_15.ptau` (universal setup, no project secret; `plonk setup` is deterministic, so anyone
>    rebuilds the same zkeys and verifiers). The verifier is immutable per registry. The deploy script refuses to
>    deploy privacy unless `privacy.setup.ptauBlake2b` is the published Hermez hash (`982372c8…969ae6e`),
>    `privacy.setup.zkeySha256` equals the pinned zkey hashes, the committed verifiers record both and bound every
>    public signal below r, and `fees.deploy` is true (the registry requires a non-zero `OmegaFeeConfig`). The template
>    ships with `deploy.privacy: false`. The privacy add-on (`docs/privacy/deploy-addon.md`) is the intended path.
> 2. **GPL-3.0 tooling.** The Poseidon bytecode and the PLONK verifiers are generated with GPL-3.0 tools
>    (circomlib, circomlibjs, snarkjs). Deploying them publishes that code.
> 3. **$LOCK and $OMEGA inputs.** $LOCK is known (HoodLock `LOCK`, burned to `0x…dEaD`; supported in code since
>    2026-12-17). The buyback add-on is deployed and bound (19 Dec 2026, `contracts/deployments/4663/economics.json`,
>    bind tx `0x3bd405f503046af3c0e9869a7dfe6986a4afc0670267b8ff9b76a1065271e9ec`), so `RevenueRouter.settle` is open
>    to anyone for receipts older than one hour. Before the bind it reverted (`ExecutorNotBound`) for every bucket.
>    Without the HoodLock eligibility adapter (Plan B), the HoodLock eligibility adapter is not deployed and rewards
>    cannot be computed. The reward-policy parameters are immutable once the RewardDistributor is deployed.
>
> Known behaviour: RT-DEX-08 (anyone who parks ETH in SwapRouter02 can make WETH-input swaps through the adapter
> revert; it fails closed, no funds are lost).

## 1. What gets deployed

| System | Contracts | Admin model |
| --- | --- | --- |
| Economics | AssetRegistry, FeeCollector, RevenueRouter, BuybackReserve, RewardDistributor, TeamTreasuryLedger | Roles → config multisigs. RevenueRouter has no admin. |
| Economics, deferred (needs $LOCK) | BurnVerifier, BuybackExecutor | Roles → config multisigs. `BuybackReserve.bindExecutor` is one admin-multisig transaction. |
| Economics, deferred (needs $OMEGA) | HoodLockEligibilityAdapter | None (read-only view over HoodLock) |
| Vaults | MLDSA65Verifier, OmegaVaultFactory | None (immutable, no owner) |
| DEX | OmegaSwapFeeAdapter (legacy, fixed fee), PoolRegistry | Roles → config multisigs |
| Fees (`fees.deploy`, needs economics) | OmegaFeeConfig, OmegaFeeSink ×2 (privacy, fast bridge; registered as FeeCollector products) | OmegaFeeConfig: owner `roles.feeOwner` (two-step), guardian `roles.feeGuardian` (zero / cancel only). Sinks: no owner. See `docs/economics/fees.md` |
| Fee wrappers (`fees.wrappers.deploy`, needs fees) | payments OmegaFeeSink (registered product `omega.product.payments.fees.v1`), OmegaAcrossFeeWrapper, OmegaCanonicalWithdrawFeeWrapper, OmegaTransferFeeRouter | None: no owner, no role, no pause, no sweep. Bound by immutables to OmegaFeeConfig, their sink, the Across SpokePool, the L2GatewayRouter / ArbSys and the ERC-5564 announcer. See `docs/economics/fees.md` §8 |
| Ethereum phase (separate, chain 1; `DeployOmegaEthereumFees.s.sol`, `deploy/ethereum.config.template.json`) | OmegaL1FeeForwarder, OmegaFeeConfig (Ethereum table: BRIDGE_OFFICIAL, BRIDGE_ACROSS), OmegaL1BridgeFeeWrapper, optional OmegaAcrossFeeWrapper | Ethereum OmegaFeeConfig: owner / guardian = Ethereum Safes from construction (no deployer role). Forwarder and wrappers: no owner. Run after the 4663 deployment (`fees.l2FeeSink` = its `bridgeFeeSink`); verify with `VerifyOmegaEthereumFees.s.sol` |
| Privacy (off by default) | WithdrawVerifier, Poseidon ×3, PrivacyPoolRegistry (+ its PrivacyPoolFactory) | `admin` / `guardian` set to config multisigs in the constructor |
| Shielded actions (off by default; needs privacy + DEX) | ShieldedSwapAdapter, ShieldedSendAdapter, ShieldedBridgeAdapter, ShieldedBatchSwap | None: no owner, no role, no pause, no sweep. Bound by immutables to the PrivacyPoolRegistry, the OmegaSwapFeeAdapter, WETH, the ERC-5564 announcer and the L2GatewayRouter / ArbSys |

Not deployed, on purpose: the Uniswap v4 hook and protected-liquidity router (a design tested only against a mock
PoolManager) and the Stylus verifier (Stylus activation is paused on 4663). The Quantum Privacy Pools are not
created by this script: the privacy add-on deploys them through their own factory (`quantumPoolFactory` in
`privacy.json`).

The shielded-action contracts (`docs/privacy/shielded-actions.md`) spend privacy-pool notes straight into a swap,
a send or a bridge-out. They are live on 4663 since the privacy add-on (2026-12-17), rely on the same PLONK verifiers as the pools, and
`ShieldedBatchSwap` holds escrowed intents between epochs by design. They are deployed only when
`deploy.privacy`, `deploy.dex` and `privacy.shieldedActions.deploy` are all `true`.

The HoodLock contracts are not modified and never written to. The scripts only read the locker
(`nextLockId()`, `locks(0)`) to check that the configured address answers.

## 2. Files

| Path | Purpose |
| --- | --- |
| `contracts/deploy/mainnet.config.template.json` | Config template. Copy it to `deploy/mainnet.config.json`. |
| `contracts/deploy/fork-dryrun.config.json` | Config used by the dry run. Synthetic `0x5afe…` role addresses, anvil dev account as deployer. Never use it for a real network. |
| `contracts/script/deploy/DeployOmegaMainnet.s.sol` | Main deploy script |
| `contracts/script/deploy/DeployOmegaDeferred.s.sol` | BurnVerifier + BuybackExecutor (once $LOCK is known), HoodLockEligibilityAdapter (once $OMEGA exists) |
| `contracts/script/deploy/VerifyOmegaDeployment.s.sol` | Read-only post-deploy verification, PASS/FAIL per check |
| `contracts/script/deploy/OmegaDeployBase.sol` | Shared config loading, external validation, checks |
| `contracts/script/deploy/DeployOmegaEthereumFees.s.sol`, `VerifyOmegaEthereumFees.s.sol` | Ethereum phase: official-bridge / Across fee wrappers, Ethereum fee table, fee forwarder (separate run on chain 1) |
| `contracts/deploy/ethereum.config.template.json`, `contracts/deploy/fork-dryrun.ethereum.config.json` | Ethereum-phase config template / dry-run config (synthetic roles) |
| `contracts/script/deploy/fork-dryrun.sh` | Full dry run on a local fork (one command); step 8 rehearses the Ethereum phase on a local fork of Ethereum (`L1_PORT`, default `PORT+100`; `OMEGA_SKIP_L1=1` skips it) |
| `contracts/script/deploy/gas-report.mjs` | Gas and cost table from broadcast files |
| `contracts/test/fork/MainnetDeployDryRun.t.sol` | Behaviour checks on the fork (swap, split, vault, privacy pool, shielded swap with a real proof and exit ragequit) |
| `contracts/test/privacy/scripts/shielded-prover.cjs` | Proof generator the fork test calls via `ffi` (local test zkeys, read only) |
| `infra/env/relayer.env.example`, `services/relayer/src/adapters.ts` | Relayer adapter allowlist from the deployment file (`RELAYER_DEPLOYMENT_FILE`) or `RELAYER_ACTION_ADAPTERS` |
| `contracts/deployments/fork-dryrun/` | Dry-run output: addresses, broadcast receipts, logs, gas table |

## 3. Config checklist

Fill `contracts/deploy/mainnet.config.json` from the template. Every address is read from this file and nothing in
the scripts is chain-specific.

- [ ] `deployer`: the address of your hardware wallet or keystore account. The script refuses to run if
      `msg.sender` is a different address.
- [ ] `roles.*`: 18 addresses (incl. `feeOwner`, `feeGuardian`), each a **Safe on 4663**. Safe v1.3.0 and v1.4.1 factories have code on 4663
      (checked read-only, e.g. SafeProxyFactory 1.4.1 `0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67`). The script
      refuses a zero address, the deployer's address, or (with `requireContractRoles: true`) an address without
      code. Use a different signer set for the guardians (`rootGuardian`, `buybackGuardian`, `routerGuardian`,
      `listingGuardian`, `privacyGuardian`) than for the managers they can veto.
- [ ] `requireContractRoles`: keep `true`.
- [ ] `external.*`: prefilled from `packages/chain/src/chains.ts`. The script checks for code at each one, checks
      the factory's tick spacings, checks that `SwapRouter02.factory()` and `WETH9()` match, checks WETH decimals,
      and checks that the HoodLock locker answers. `v4StateView` zero keeps the v4 venue of PoolRegistry disabled.
- [ ] `tokens.lock`, `tokens.lockBurnMethod`, `tokens.omega`: leave them at zero/empty until the token inputs are
      set. The dependent parts are then skipped, with a message.
- [ ] `economics.*`: the reward-policy values (`docs/reward-policy.md`) become **immutable**. Review
      `epochOrigin`, `epochLength`, `challengeWindow`, `unclaimedExpiry`, `settlementDelay`, `teamTimelock`.
      `erc20FeeAssets` lists WETH and USDG. `teamDestination` zero means no destination is proposed yet.
- [ ] `fees.*` (`docs/economics/fees.md`): `deploy: true` deploys the fee table with `starting` = the approved
      values (30 / 10 / 50 / 25 / 10 / 10 bps; each ≤ 100 or the script refuses). `roles.feeOwner` (the fee
      owner; a Safe is recommended) and `roles.feeGuardian` (a different signer set) are checked like every role. `stableTokens` = USDG.
      `bridgeFeeRecipient`: zero = the bridge OmegaFeeSink; set the fee owner's wallet before enabling Relay app fees (planned; not on today)
      (Relay credits an off-chain balance only the recipient wallet can claim). With fees deployed, the privacy
      registry is created in governed mode (pools read `POOL_DEPOSIT` live; `vettingFeeBps` must be 0 and the pool
      fee sink must be the privacy OmegaFeeSink) and the shielded adapters read `SWAP_SHIELDED` / `RELAY_MARGIN`.
- [ ] `dex.feeBps`: 30 is the starting value (the hard ceiling in code is 100). It is immutable (legacy adapter) and
      must be ≤ `fees.starting.SWAP_SHIELDED` (checked). `productName` determines the
      FeeCollector product id (`keccak256(productName)`).
- [ ] `deploy.privacy`: keep `false` until items 2 and 3 of "Not safe for real funds until" are closed.
- [ ] `privacy.shieldedActions.deploy`: keep `false` while `deploy.privacy` is `false`. When `true`, the script also
      needs `deploy.dex` (the swap adapter and the batch contract call the `OmegaSwapFeeAdapter`). The other keys:
  - `erc5564Announcer` (`packages/chain/src/stealth.ts`, `STEALTH_DEPLOYMENTS[4663].announcer`). Probed by one
    simulated `announce()` call from a synthetic caller, outside any broadcast block (never sent): it must emit
    exactly one standard `Announcement` event with the expected topics and data. Zero = the send adapter emits the
    event itself.
  - `l2GatewayRouter`, `l1GatewayRouter`, `l1Weth` (`packages/chain/src/canonicalBridge.ts`,
    `CANONICAL_BRIDGE_DEPLOYMENTS[4663]`). Probed read-only: `calculateL2TokenAddress(l1Weth) == external.weth`,
    `getGateway(l1Weth)` and `defaultGateway()` have code, `counterpartGateway() == l1GatewayRouter`. Zero
    `l2GatewayRouter` = ERC-20 bridge-out disabled (ETH only).
  - `requireArbSys`: keep `true`. The script then requires `ArbSys(0x64).arbChainID() == 4663` (the adapter calls
    `0x64` directly). Only the fork config sets it to `false`, because anvil has no ArbOS precompiles.
  - `batchSwap`, `batchEpochLength` (60 s to 1 day), `batchRefundDelay` (epoch length to 7 days): immutable.
- [ ] `output`: where the address file is written (`deployments/4663-mainnet.json`).
- [ ] Fund the deployer with about **0.005 ETH** on 4663. The measured need is about 0.001 ETH with privacy and shielded actions, 0.0005 ETH without (§7).

## 4. Rehearse first

### 4a. Dry run (what was run for this runbook)

```sh
cd contracts
script/deploy/fork-dryrun.sh          # starts anvil on 127.0.0.1:8645 (PORT=... to change), stops it at the end
```

The script refuses to start if `broadcast/DeployOmega*` or `cache/DeployOmega*` exists, because a fork run writes
to the same chain-4663 paths as a real run. Archive real deployment records first (§5, step 4).

### 4b. Rehearse your exact config on a fork, without any key

This runs your real `mainnet.config.json` (real Safes, real deployer address) on a local fork. anvil impersonates
your deployer address, so no key is used.

```sh
cd contracts
anvil --fork-url https://rpc.mainnet.chain.robinhood.com --port 8645 &   # note the PID; stop it with kill <PID>
DEPLOYER=0x...   # your deployer address
cast rpc anvil_impersonateAccount $DEPLOYER --rpc-url http://127.0.0.1:8645
cast rpc anvil_setBalance $DEPLOYER 0x11C37937E08000 --rpc-url http://127.0.0.1:8645   # 0.005 ETH, fork only
OMEGA_DEPLOY_CONFIG=deploy/mainnet.config.json forge script script/deploy/DeployOmegaMainnet.s.sol \
  --rpc-url http://127.0.0.1:8645 --sender $DEPLOYER --unlocked --broadcast --slow
OMEGA_DEPLOY_CONFIG=deploy/mainnet.config.json OMEGA_DEPLOYMENT=deployments/4663-mainnet.json \
  forge script script/deploy/VerifyOmegaDeployment.s.sol --rpc-url http://127.0.0.1:8645
# then delete the rehearsal output so it can't be mistaken for the real one:
rm -rf broadcast/DeployOmegaMainnet.s.sol cache/DeployOmegaMainnet.s.sol deployments/4663-mainnet.json
```

## 5. Mainnet deployment (you run this, with your own key)

Use a hardware wallet (`--ledger`) or an encrypted keystore (`--account`). **Never put a private key in an
environment variable, a file, a command line or a chat.** To create a keystore once: `cast wallet import
omega-deployer --interactive` (it prompts for the key and a password and stores it encrypted in `~/.foundry/keystores`).

```sh
cd contracts
export DEPLOYER=0x...                              # must equal "deployer" in deploy/mainnet.config.json
export OMEGA_DEPLOY_CONFIG=deploy/mainnet.config.json

# 1. Simulate against the live chain. Sends nothing; runs every validation and every post-deploy check in memory.
forge script script/deploy/DeployOmegaMainnet.s.sol --rpc-url rh_mainnet --sender $DEPLOYER

# 2. Broadcast. Pick ONE signer option.
forge script script/deploy/DeployOmegaMainnet.s.sol --rpc-url rh_mainnet --sender $DEPLOYER --broadcast --slow --ledger
#   Ledger with a non-default account: add  --mnemonic-derivation-paths "m/44'/60'/0'/0/0"  (adjust the index)
forge script script/deploy/DeployOmegaMainnet.s.sol --rpc-url rh_mainnet --sender $DEPLOYER --broadcast --slow --account omega-deployer

# 3. If the broadcast stops part-way (RPC error, nonce issue), do NOT start over. Resume the same run:
forge script script/deploy/DeployOmegaMainnet.s.sol --rpc-url rh_mainnet --sender $DEPLOYER --resume --slow --ledger

# 4. Archive the record (the dry-run script refuses to run while these paths exist):
mkdir -p deployments/mainnet && cp -r broadcast/DeployOmegaMainnet.s.sol deployments/mainnet/
```

What the script does, in order: it validates the config and the external contracts, deploys, binds the one-shot
links, lists the fee assets, registers the DEX product, proposes SwapRouter02 (this starts the 2-day timelock),
grants every role to the config multisigs, and makes the deployer renounce every role. It then **asserts that the
deployer holds no role in any contract**, runs all checks and writes `deployments/4663-mainnet.json`. forge
executes the whole script in simulation before it sends the first transaction, so a failed assertion or check means
nothing is broadcast. With privacy and shielded actions on, the main script sends 61 transactions (§7); 51 without them.

If privacy was deployed earlier without the shielded-action contracts, set `privacy.shieldedActions.deploy: true`
and run `DeployOmegaDeferred.s.sol`: it probes the same externals, deploys the four contracts on top of the
existing registry and fee adapter, checks that none of them answers an owner / role getter, and rewrites the
deployment file. No multisig action is needed.

**Ethereum phase (fee wrappers, after the 4663 run).** Copy `deploy/ethereum.config.template.json` to
`deploy/ethereum.config.json`, set the Ethereum Safes (`roles.feeOwner`, `roles.feeGuardian`) and `fees.l2FeeSink` =
`bridgeFeeSink` from `deployments/4663-mainnet.json`, then the same simulate / broadcast pattern against an Ethereum
RPC: `OMEGA_DEPLOY_CONFIG=deploy/ethereum.config.json forge script script/deploy/DeployOmegaEthereumFees.s.sol
--rpc-url <ethereum> --sender $DEPLOYER` (add `--broadcast --slow --ledger` to send), then
`VerifyOmegaEthereumFees.s.sol` read-only. 4 transactions, about 5.3M gas on Ethereum (§7). The `/fees` page must
manage this second fee table on chain 1.

Source verification on the explorer (Blockscout at `https://robinhoodchain.blockscout.com`) was not tested. If you
want it, try `--verify --verifier blockscout --verifier-url https://robinhoodchain.blockscout.com/api/` on the
broadcast command and check the result on the explorer.

### 5b. Alternative: sign every step in the browser (`/admin/deploy`)

No key on the command line: the founder signs each transaction in their own browser wallet (MetaMask / Rabby, a
hardware wallet behind them) on `https://app.omegavault.tech/admin/deploy` (not in the nav; linked from `/fees`).

1. Make the plan (local fork, no key, nothing broadcast to a real network):
   `cd contracts && node script/deploy/plan.mjs --config deploy/mainnet.config.json --deployer $DEPLOYER [--deferred-config <config with $LOCK/$OMEGA>]`.
   It forks 4663 on a free local port, impersonates the deployer at its current nonce, runs DeployOmegaMainnet,
   VerifyOmegaDeployment, DeployOmegaDeferred (twice, ~3 days apart in block time, to find time-dependent values)
   and writes `deployments/plans/plan-4663-….json`. Note the printed fingerprint.
   `node script/deploy/plan.mjs --verify-plan <plan.json>` re-derives it and prints SAME or the differences.
2. Open `/admin/deploy`, load the plan file, compare the fingerprint, connect the deployer account. The page checks
   chain 4663, account = deployer, on-chain nonce = start + steps done (nothing pending), balance.
3. "Sign step N" for each step. The page sends exactly the plan's data / value / nonce, reads the mined transaction
   back, checks the created address and the runtime code hash, and stops at the first mismatch. Progress survives a
   reload (localStorage, per plan fingerprint). If anything else is sent from the deployer meanwhile, make a new plan.
4. After the last step: "Run the checks" replays every read of VerifyOmegaDeployment on the live chain. Download the
   Safe batch (multisig follow-ups the scripts printed) and `omega.json`; save it as
   `contracts/deployments/4663/omega.json` and run `node packages/chain/scripts/gen-deployments.mjs` so the apps
   pick up the addresses (`packages/chain/src/deployments.4663.ts`).

## 6. Post-deploy verification (read-only)

```sh
OMEGA_DEPLOY_CONFIG=deploy/mainnet.config.json OMEGA_DEPLOYMENT=deployments/4663-mainnet.json \
  forge script script/deploy/VerifyOmegaDeployment.s.sol --rpc-url rh_mainnet
```

Never add `--broadcast`; there is nothing to send. It prints `PASS`/`FAIL` per check and exits non-zero on any
failure. It checks:

- code at every deployed address;
- the deployer holds none of the 15 role ids in any Roles contract, and is not admin, pending admin or guardian of
  the PrivacyPoolRegistry, and is not the team destination;
- each configured multisig holds its role; exactly one root guardian and one buyback guardian;
- every one-shot binding (collector → router, three buckets → router, burn verifier → executor, reserve → executor
  when bound) and the immutable wiring (registry, chain id, settlement delay, epoch parameters, v3 factory, WETH,
  $LOCK, product id, fee bps, verifier, Poseidon contracts);
- the fee assets are listed, the DEX product points at the adapter and is active, SwapRouter02 is proposed or enabled;
- the deployed MLDSA65Verifier accepts a real ML-DSA-65 signature (repo test vector) and rejects a one-bit change;
- Poseidon2([1, 2]) equals the circomlib reference value;
- shielded actions (when deployed): `POOL_REGISTRY` is the deployed PrivacyPoolRegistry for all four contracts,
  `FEE_ADAPTER` is the deployed OmegaSwapFeeAdapter (swap adapter and batch), `WETH`, `ANNOUNCER` and
  `GATEWAY_ROUTER` equal the config, `ARBSYS` is `0x64`, the batch epoch / refund delay equal the config; none of
  them answers `owner()`, `pendingOwner()`, `admin()`, `guardian()`, `DEFAULT_ADMIN_ROLE()`, `hasRole()` or
  `paused()`; each holds zero ETH, WETH and fee-asset balance and the batch contract has nothing escrowed (a fresh
  deployment: once batch intents exist, non-zero escrow is expected and that check fails by design); the
  announcer and gateway-router probes above pass; `ArbSys(0x64).arbChainID()` equals the chain id (printed as
  `SKIP` when `requireArbSys` is `false`).

Spot checks with `cast` (read-only):

```sh
D=deployments/4663-mainnet.json; R=rh_mainnet
cast call $(jq -r .feeCollector $D) "hasRole(bytes32,address)(bool)" 0x0000000000000000000000000000000000000000000000000000000000000000 $DEPLOYER --rpc-url $R   # false
cast call $(jq -r .feeCollector $D) "router()(address)" --rpc-url $R                                   # == revenueRouter
cast call $(jq -r .swapFeeAdapter $D) "routerEta(address)(uint64)" 0xcaf681a66d020601342297493863e78c959e5cb2 --rpc-url $R
cast call $(jq -r .buybackReserve $D) "executor()(address)" --rpc-url $R                               # 0x0 until $LOCK
```

### Multisig actions after deployment

| When | Who | Action |
| --- | --- | --- |
| ≥ 2 days after deploy | anyone | `OmegaSwapFeeAdapter.enableRouter(SwapRouter02)` (the timelock started during deployment) |
| when you choose | admin multisig | `TeamTreasuryLedger.proposeDestination(dest, disclosureHash)` if not set in config; anyone calls `activateDestination()` after the timelock |
| $LOCK set | you, then admin multisig | Fill `tokens.lock` + `tokens.lockBurnMethod`, run `DeployOmegaDeferred.s.sol` with the same signer flags. Then the admin multisig sends `BuybackReserve.bindExecutor(<BuybackExecutor>)` (the script prints the calldata; this is one-shot and irrevocable). After that, the market manager and guardian schedule markets, caps and keepers (2-day delay each). |
| $OMEGA launched | you | Fill `tokens.omega`, run `DeployOmegaDeferred.s.sol` |
| privacy deployed | privacy admin multisig | `PrivacyPoolRegistry.setAssetPolicy(asset, true, maxFeeBps, floor, ceiling)` before any pool can be created |
| shielded actions deployed | relayer operator | Allowlist the four contracts in the relayer: `RELAYER_DEPLOYMENT_FILE=<deployment JSON>` or `RELAYER_ACTION_ADAPTERS` (`infra/env/relayer.env.example`). The production relayer runs at `relay.omegavault.tech`. |
| shielded swaps | anyone, after the router timelock | The swap adapter needs SwapRouter02 enabled in the OmegaSwapFeeAdapter (first row). |
| fees deployed | fee owner | Fee changes: prepare them in the web app `/fees` (builds the Safe batch file, sends nothing). Lower = immediate; higher = queued 48 h, then anyone calls `applyFee(product)`. Emergency: guardian calls `zeroAll()`. Publish `OmegaFeeConfig` in `OMEGA_FEE_CONFIG_DEPLOYMENTS` (`packages/chain/src/fees.ts`) so the apps read it. |
| fees deployed | anyone, periodically | `pool.flushFees()` on each pool, then `OmegaFeeSink.flush(asset)` on the privacy and bridge sinks: turns accrued fees into FeeCollector receipts for the 40/50/10 split. |
| Relay app fees on (planned; Relay has no Omega fee today) | fee owner | Claim the Relay app-fee balance (`POST /app-fees/{wallet}/claim`), send it to the bridge OmegaFeeSink, call `flush`. |
| relayer with fees | relayer operator | `RELAYER_FEE_CONFIG=<OmegaFeeConfig>`: the quote shows the live `RELAY_MARGIN`; `relayFee` stays network cost only. |

```sh
OMEGA_DEPLOY_CONFIG=deploy/mainnet.config.json forge script script/deploy/DeployOmegaDeferred.s.sol \
  --rpc-url rh_mainnet --sender $DEPLOYER --broadcast --slow --ledger
```

## 7. Dry-run results (local anvil fork of 4663, 2026-12-14)

Final run: the fork was taken from the live chain at L2 block 138,156,619 (base fee 0.020196 gwei), with
`PORT=8646 script/deploy/fork-dryrun.sh`. The deployer was anvil dev account #0, and the role addresses were
synthetic `0x5afe…d001`–`…d010` with placeholder code standing in for Safes. The fork config deploys privacy and
the shielded-action contracts (`requireArbSys: false`, see §3). Full logs are in
`contracts/deployments/fork-dryrun/logs/`.

| Check | Result | Evidence |
| --- | --- | --- |
| Main deploy (61 txs, incl. privacy and 4 shielded-action contracts) | PASS | all receipts status 1; `ASSERTED: deployer holds no role in any deployed contract` (also asserts that no shielded contract answers an owner / role getter) |
| VerifyOmegaDeployment, $LOCK unknown | PASS 127 / FAIL 0 | `logs/2-verify.log`; 29 of the checks are shielded-action checks; `SKIP ArbSys(0x64) probe` (anvil has no ArbOS precompiles) |
| Deployer holds no role (fork test) | PASS | 105 role slots checked (135 after the deferred step) |
| Real Uniswap v3 swap via OmegaSwapFeeAdapter | PASS | 0.01 WETH through SwapRouter02 and the WETH/USDG 0.05% pool; the output equals QuoterV2 on the net amount; the 0.00003 WETH fee (30 bps) landed in the FeeCollector as one Received receipt; the adapter kept nothing |
| Settlement while $LOCK is unknown | PASS (expected revert) | `settle` reverts `ExecutorNotBound`, and the fee stays pending in the FeeCollector |
| DeployOmegaDeferred with a TEST-ONLY MockLOCK on the fork + multisig `bindExecutor` | PASS | deployer holds no role in BurnVerifier/BuybackExecutor; bind tx 47,501 gas |
| VerifyOmegaDeployment, buyback bound | PASS 145 / FAIL 0 | `logs/6-verify.log` |
| 40/50/10 split after settlement | PASS | fee 30,000,000,000,000 wei → reserve 12,000,000,000,000 / distributor 15,000,000,000,000 / team 3,000,000,000,000 (exact) |
| Vault creation, real ML-DSA-65 keys | PASS | vault at the predicted CREATE2 address, `isVault` true; 18,537,228 gas (two ML-DSA-65 verifications) |
| Vault creation with a possession proof from the wrong key | PASS (expected revert) | `InvalidSignature` |
| Privacy pool via registry | PASS | after the (impersonated) privacy admin sets the asset policy, anyone creates a native pool at the predicted address (3,931,579 gas); deposit of 0.1 ETH (994,934 gas) and ragequit return the full amount |
| QuantumAuth pool via registry | PASS | creation 4,294,574 gas; ragequit with a real ML-DSA-65 signature 7,415,351 gas; a 1-bit change is refused |
| Shielded contracts wiring (fork test) | PASS | registry / fee adapter / WETH / announcer / gateway router as configured; the real L2GatewayRouter maps L1 WETH to the configured WETH; an unregistered caller gets `UnknownPool` |
| **Shielded swap on the deployed system, real Groth16 proof (2026-12-14; superseded by PLONK on 2026-12-16)** | PASS | privacy admin enables WETH and USDG; anyone creates a WETH and a USDG pool through the deployed registry; deposit of 0.1 WETH (1,040,785 gas); ASP postman approves the label; a relayer spends the note into the deployed ShieldedSwapAdapter with a proof generated at test time (`shielded-prover.cjs`, local test zkeys): 0.0995 WETH after the 0.0005 WETH relay fee → deployed OmegaSwapFeeAdapter (0.0002985 WETH fee to the FeeCollector) → SwapRouter02 WETH/USDG 0.05% → **141.217051 USDG note** (2,068,165 gas for withdraw + swap + deposit). The adapter held nothing afterwards; the WETH pool was empty; replaying the proof reverts `NullifierSpent` |
| **Exit ragequit of the USDG note** | PASS | the USDG pool's ASP root was never set; a third party gets `NotExitOwner`; the exit owner receives the full 141.217051 USDG through `ShieldedSwapAdapter.exitRagequit` (265,765 gas); USDG pool and adapter empty afterwards |
| Guards | PASS | refused: zero deployer, role without code on the live chain, role == deployer, wrong `--sender`, $LOCK set without burn method, privacy with `allowSinglePartySetup: false` (gate replaced 2026-12-16 by the PLONK setup check: `privacy.setup` hashes, verifier field checks, `fees.deploy`) |
| Shielded-action guards (simulation on a separate local fork) | PASS | refused before any transaction: shielded actions without `deploy.privacy`, without `deploy.dex`, announcer that does not emit `Announcement` (`announce() reverted`), wrong `l1Weth` (`calculateL2TokenAddress(l1Weth) != weth`), `requireArbSys: true` on anvil (`ArbSys(0x64).arbChainID() != chain id`), batch epoch below 60 s |
| **Governed fees (2026-12-14 re-run, `PORT=8645`, fork block 138,197,273)** | PASS | Deploy adds OmegaFeeConfig + 2 OmegaFeeSinks (sinks registered as FeeCollector products, temporary product-manager role renounced); VerifyOmegaDeployment PASS 162 / FAIL 0 (180 after the deferred step). `test_dryrun_fees_tableTimelockAndFlow`: starting values 30/10/50/25/10/10 bps, timelock 48 h, owner = `roles.feeOwner`; a decrease applies at once, an increase reverts `NotYetDue` one second before its eta and applies at eta; 101 bps refused; a governed pool charges 0.25 % on a 1 ETH deposit, `flushFees` + `sink.flush` create a 0.0025 ETH FeeCollector receipt; guardian `zeroAll` brings the live pool fee to 0. Shielded swap re-run: 0.000198 WETH surcharge to the privacy sink + 0.000297 WETH legacy fee to the FeeCollector (0.50 % total), 0.25 % USDG output-pool deposit fee, exit ragequit of the net note |
| **Universal swap (any token), 2026-12-14 re-run, `PORT=8747`** | PASS | `dex.universal` deploys OmegaUniversalSwapAdapter (product `omega.product.dex.swap.universal.v1`, fee from OmegaFeeConfig SWAP_STANDARD/SWAP_STABLE, stable set = `fees.stableTokens`) and OmegaPonsV2Venue (no owner, no roles), and PROPOSES SwapRouter02 (v3), the v4 PoolManager, the Uniswap v2 factory, the Pons v2 and v3 hooks and the Pons venue (each enabled by anyone after 48 h). Verify PASS 188 / FAIL 0 (206 after the deferred step); deployer holds no admin / VENUE_MANAGER / VENUE_GUARDIAN role. `test_dryrun_universal_rolesAndTimelock`: router not usable before the timelock. `test_dryrun_universal_anyTokenSwap_feeToCollector`: after the timelock, 0.01 WETH → JEPA (a long-tail token, v3 0.01% pool) through the deployed adapter, 0.00003 WETH fee (30 bps) to the FeeCollector, adapter keeps nothing |
| Shielded contracts added later through DeployOmegaDeferred | PASS | main deploy with `privacy.shieldedActions.deploy: false` (logs `SKIPPED shielded-action contracts`), then DeployOmegaDeferred with `true` deploys the four contracts; VerifyOmegaDeployment PASS 127 / FAIL 0; a second Deferred run prints `nothing to deploy` |

### Gas and cost

L2 gas is from the fork receipts and was identical in every run. L1 data gas is the chain's own estimate from
`NodeInterface.gasEstimateL1Component` (read-only `eth_call` on the live RPC), because anvil does not model it.
That estimate moved a lot on 2026-12-14: in the run before the final one it was 3,193,600 gas for all 70
transactions (about 6% of the total); during the final run it dropped to 537,858 and then to 0 for most rows (a
read-only re-run of `gas-report.mjs` right after returned 0 for every row). The table therefore uses the **higher,
earlier** L1 figures as a conservative estimate. The price is the live base fee at the final run, 0.0205 gwei
(the chain's minimum is 0.02 gwei). Per-transaction rows are in `contracts/deployments/fork-dryrun/gas-report.md`.

| Part | Txs | L2 gas | Total gas (L2 + L1 data) | ETH at 0.0205 gwei |
| --- | ---: | ---: | ---: | ---: |
| Economics (6 contracts, bindings, asset listing, role handoff) | 36 | 9,485,570 | 10,125,561 | 0.000208 |
| Vaults (MLDSA65Verifier 2,674,064 + OmegaVaultFactory 4,603,493 L2) | 2 | 7,277,557 | 7,675,606 | 0.000157 |
| DEX (adapter, product, router proposal, PoolRegistry, roles) | 13 | 5,929,554 | 6,305,197 | 0.000129 |
| Privacy (WithdrawVerifier, WithdrawPQVerifier, 3 Poseidon, registry + its 2 factories) | 6 | 15,791,244 | 16,782,575 | 0.000344 |
| Shielded actions (4 contracts, see below) | 4 | 7,327,353 | 7,745,688 | 0.000159 |
| Universal swap (OmegaUniversalSwapAdapter 5,247,069 + 12 calls 697,658 + OmegaPonsV2Venue 1,059,609 L2; 2026-12-14 re-run, not in the totals below) | 14 | 7,004,336 | 7,004,336 (L1 estimate returned 0 in this run) | 0.000142 at 0.0203 gwei |
| Fee wrappers (payments OmegaFeeSink 564k + its FeeCollector registration, OmegaAcrossFeeWrapper 1,136,818, OmegaCanonicalWithdrawFeeWrapper 1,191,270, OmegaTransferFeeRouter 1,225,006 L2; 2026-12-15 re-run, not in the totals below) | 4 deploys + 1 call | about 4,120,000 | 3,581,355 for the 3 wrappers (L1 data 28,261) | 0.000072 for the 3 wrappers at 0.0200 gwei |
| **Main script total** | **61** | **45,811,278** | **48,634,627** | **0.000997** |
| Deferred buyback (BurnVerifier, BuybackExecutor, roles) | 9 | 6,122,710 | 6,492,961 | 0.000133 |
| **Everything** | **70** | **51,933,988** | **55,127,588** | **0.001130** |

Shielded-action contracts, one deployment transaction each (L2 gas + L1 data gas): ShieldedSwapAdapter
1,808,370 + 99,102; ShieldedSendAdapter 1,749,177 + 99,360; ShieldedBridgeAdapter 1,244,276 + 73,755;
ShieldedBatchSwap 2,525,530 + 146,118. No further transaction is needed for them (no roles to grant or renounce).

Ethereum phase (separate, chain 1; `DeployOmegaEthereumFees.s.sol`, measured on a local fork of Ethereum on
2026-12-15, no L1 data component on Ethereum): OmegaL1FeeForwarder 913,268, OmegaFeeConfig 1,919,780,
OmegaL1BridgeFeeWrapper 1,359,683, OmegaAcrossFeeWrapper 1,136,884 gas; 4 transactions, 5,329,615 gas, 0.00094 ETH at
the fork's 0.176 gwei base fee (budget 2x and re-price at the base fee of the day: Ethereum fees move far more than
4663's). Table: `contracts/deployments/fork-dryrun/gas-report-ethereum.md`.

(The 36 economics transactions include the 3 FeeCollector calls that register the DEX product.) Without privacy and
shielded actions (the template default), the main script is 51 transactions and 24,106,364 gas, about 0.00049 ETH.
Gas per user operation measured on the fork: swap through the adapter 564k, vault creation 18.5M (about 0.00038 ETH),
fee-wrapper calls on the fork (forge EVM, including the third party's own work): Across deposit through the wrapper
plus official-bridge withdrawal plus stealth send plus public send together 1.40M; Ethereum official-bridge ETH
deposit through the wrapper 186k, standard-gateway token deposit 678k, forwarder flush 295k; privacy pool creation 3.93M, privacy deposit 995k (ETH) / 1.04M (WETH), shielded swap (withdraw + swap + new note,
real proof) 2.07M (about 0.000042 ETH), exit ragequit 266k. Treat the L1 share as an estimate that moves with the
parent-chain fee.

## 8. Contract notes from the dry run

No contract bug was found, and no contract was changed. Observations:

- Without an executor, `BuybackReserve` refuses credits (red-team RT-03). `RevenueRouter.settle` pushes to all three
  buckets in one transaction, so settlement is blocked for the 50% and 10% buckets as well, not only the 40%.
  This is by design, but it means no rewards or team revenue can flow until $LOCK is decided.
- `PrivacyPoolRegistry` takes its admin in the constructor and transfers admin in two steps. The script therefore
  sets the multisig directly, and the asset policy is a post-deploy multisig action.
- SwapRouter02 held 0 ETH at the fork block. RT-DEX-08 still applies to WETH-input swaps.
- Shielded actions: no contract change was needed. The ArbSys precompile and the real L2 gateways' outbound path
  cannot run on anvil, so bridge-out was not exercised on the fork (only the gateway router's read-only routing);
  on the real chain the deploy and verify scripts require `ArbSys(0x64).arbChainID() == 4663`. The ERC-5564
  announcer has no view function, so its probe is a simulated `announce()` call that is never broadcast.
  `ShieldedBatchSwap` holds funds between epochs, so its "nothing escrowed" verification check is only meaningful
  right after deployment.


## Add-on: the Omega bridge (cross-chain endpoint)

This is a separate, later deploy that needs the core deployed first. It changes no core contract. Full steps are in
`docs/xchain.md` §5:

1. Generate the plan: `node script/deploy/plan.mjs --xchain --config deploy/xchain.config.json --deployer <fresh
   addr> --core-deployment deployments/4663/omega.json`. It is one contract creation, signed on `/admin/deploy`.
2. Fee owner: run the listed action `setFee(BRIDGE_XCHAIN, 10)`. After the fee timelock, anyone calls `applyFee`.
3. Ethereum: after `DeployOmegaEthereumFees`, deploy `OmegaXChainEndpointL1` with `deploy/xchain.ethereum.config.json`
   (`endpoint.initialPeer` = the 4663 endpoint).
4. 4663: `xchainOwner` calls `proposePeer(<Ethereum endpoint>)`. After 2 days anyone calls `activatePeer()`.
5. Save the add-on deployments file as `deployments/4663/xchain.json`, run `gen-deployments.mjs` and rebuild the apps.

Preview without the real core (synthetic deployers only, nothing written to `deployments/`):
`plan.mjs --xchain --config <scratch copy> --deployer <synthetic> --simulate-core <core config copy> --core-deployer
<other synthetic> --out <scratch path>`.
