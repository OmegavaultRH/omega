# Next chains: Arbitrum One, OP Mainnet, Ethereum (then BNB Chain, Polygon PoS)

Updated 2026-12-21. Everything here was checked read-only against public RPCs and rehearsed on local anvil forks. No
transaction was signed or sent; nothing is live. The founder deploys each chain with the same signed flow as Base
(`/admin/deploy`).

## Readiness

| Chain | Readiness | Vault factory | Shielded bridge | Core plan | Privacy plan | Fork tests |
| --- | --- | --- | --- | --- | --- | --- |
| Arbitrum One (42161) | Ready to sign | `single` (OmegaVaultFactory, one transaction, as on Robinhood Chain) | Yes (ArbSys + canonical gateway) | 35 steps, 24.02M gas, 72/72 checks | 18 steps, 45.46M gas, 76/76 checks | 11/11 pass |
| OP Mainnet (10) | Ready to sign | `staged` (two transactions, as on Base) | No | 35 steps, 24.46M gas, 71/71 | 17 steps, 43.92M gas, 71/71 | 11/11 pass |
| Ethereum (1) | Ready to sign (lean phase first, see below) | `staged` | No | 35 steps, 24.46M gas, 71/71 | 17 steps, 43.92M gas, 71/71 | 11/11 pass |
| BNB Chain (56) | Not ready: fee bridging blocked | would be `staged` | No | not made | not made | not run |
| Polygon PoS (137) | Not ready: native-POL fees cannot be bridged | could be `single` | No | not made | not made | not run |

Fork tests are the existing Base suites, now chain-parametric (`OMEGA_REMOTE_CHAIN`): swaps through the Omega swap router
on Uniswap v3, v4 and v2 with the exact 0.30% fee, the fee bridged to the Robinhood Chain payments sink through the real
Across SpokePool, vault creation and an ML-DSA-65 withdrawal with real signatures, and privacy deposits, a relayed
withdrawal, a QuantumAuth spend, a ragequit and a shielded swap, all with real PLONK proofs. Base still passes 11/11.

## Estimated cost (gas price of 2026-12-21, ETH at about $1,505 from the Chainlink ETH/USD feed)

| Chain | Gas price | Core | Privacy add-on | Total |
| --- | --- | --- | --- | --- |
| Arbitrum One | 0.020 gwei | 0.00048 ETH (~$0.73) | 0.00091 ETH (~$1.37) | ~0.0014 ETH (~$2.10) |
| OP Mainnet | 0.001 gwei | 0.000027 ETH (~$0.04) | 0.000047 ETH (~$0.07) | ~0.00007 ETH (~$0.11) |
| Ethereum | 0.056 gwei | 0.0014 ETH (~$2.07) | 0.0026 ETH (~$3.85) | ~0.0039 ETH (~$5.90) |
| Ethereum at 1 gwei | | 0.0245 ETH | 0.0439 ETH | 0.068 ETH |
| Ethereum at 5 gwei | | 0.122 ETH | 0.220 ETH | 0.342 ETH |

L2 costs include the L1 data fee (Arbitrum `NodeInterface.gasEstimateL1Component`, OP `GasPriceOracle.getL1FeeUpperBound`),
which was below 0.000002 ETH per plan. The largest single step is 5.67M gas (core) and 8.82M gas (privacy), under every
chain's per-transaction cap.

**Ethereum, lean phase.** At today's 0.056 gwei, the full deployment costs about $6. Gas on Ethereum can rise 20 to 100
times, so the plan is split in two phases:

1. The core: swaps, fees and vaults (35 steps, 0.0014 ETH now). The deployer already holds 0.016 ETH on Ethereum.
2. The privacy add-on, later, when gas is low (17 steps).

The deployer's 0.016 ETH covers both phases at today's price. Users pay Ethereum gas too: creating a staged vault takes
about 18.9M gas over two transactions, about 0.0011 ETH at 0.06 gwei but 0.095 ETH at 5 gwei. A QuantumAuth spend takes
about 7.8M gas.

## What was checked on chain (2026-12-21)

All of it is recorded, with sources, in the `_comment` fields of the configs: `contracts/deploy/arbitrum.config.json`,
`optimism.config.json` and `ethereum-core.config.json`, plus each chain's `privacy.<chain>.config.json`.

- **Uniswap.** v3 SwapRouter02, v4 PoolManager and v2 factory, at the addresses on the Uniswap deployment pages. Each
  codehash was read on chain and pinned; the script refuses a venue whose code changed. The v2 factories have the same
  code as on Base. QuoterV2 is used by the tests only. Hookless ETH/USDC v4 pools (0.05%) have liquidity on all three
  chains.
- **Tokens.** WETH and Circle's native USDC (6 decimals) on each chain; symbol and decimals were read on chain.
- **Across SpokePool.** Arbitrum `0xe35e…5f2A`, OP `0x6f26…0281`, Ethereum `0x5c7B…35C5`. On each: `chainId()` equals the
  chain, `wrappedNativeToken()` equals the config's WETH, deposits are not paused, `fillDeadlineBuffer` is 21600 and
  `depositQuoteTimeBuffer` is 3600. Across `/available-routes` from each chain to 4663: ETH and WETH arrive as WETH
  `0x0Bd7…AD73`, USDC as USDG `0x5fc5…d168` (the routes in the configs).
- **ERC-5564 announcer.** `0x5564…5564` on all five chains, with the same code as on Base.
- **Per-transaction gas cap**, measured with `eth_estimateGas` on CREATEs that burn a fixed amount of gas (also
  re-measured by the plan generator; see below):

  | Chain | Cap |
  | --- | --- |
  | Arbitrum One | about 32M (computation gas only; the L1 data part is charged on top) |
  | OP Mainnet, Ethereum, BNB Chain, Base | 2^24 = 16,777,216 (EIP-7825) |
  | Polygon PoS | 2^25 = 33,554,432 |

  A one-transaction vault creation needs about 18.6M gas: 18.78M was measured on the Arbitrum fork.
- **ArbSys.** On Arbitrum One, `arbChainID()` returns 42161. The canonical gateway checks out:
  - L2GatewayRouter `0x5288…F933`, whose `counterpartGateway()` is L1GatewayRouter `0x72Ce…31ef`;
  - `calculateL2TokenAddress(L1 WETH)` returns Arbitrum WETH;
  - the WETH gateway has code.

  The other chains have no ArbSys.
- **Deployer `0x9E69…aB75` nonce.** Arbitrum 0, OP 0, Ethereum 4 (nonces 0 to 3 are the Ethereum fee contracts),
  BNB 0, Polygon 0. At nonce 0 the core gets **the same addresses as the Base core**: AssetRegistry `0xb1e0…F294`, swap
  router `0x8d8C…46C3`, payments sink `0x4B0D…78EB`, and so on. Keep the deployer's nonce at 0 on Arbitrum and OP until
  the core is signed; sending funds *to* it is fine. On Arbitrum the vault factory slot holds `OmegaVaultFactory`
  (ABI `createVault`), not the staged factory. The app reads the key (`vaultFactory` or `vaultFactoryStaged`), not the
  address.

## How the Base deployment was generalised

- `contracts/script/deploy/OmegaRemoteDeployBase.sol` holds the remote-chain phase. Every chain-specific value comes
  from the config. New, optional keys:
  - `chain.name`, `chain.slug`, `chain.txGasCap`, `chain.arbSys`;
  - `chain.coreRecord` (Ethereum: `deployments/1/omega-core.json`, because `deployments/1/omega.json` already holds
    the fee contracts);
  - `vaults.factory` (`staged` or `single`; `single` needs a cap of at least 24M).

  `DeployOmegaBase` and `VerifyOmegaBase` are now thin wrappers. `DeployOmegaRemote` and `VerifyOmegaRemote` are the
  same phase for the other chains.
- `plan.mjs --remote` (`plan-remote.mjs`) works like `--base`, plus live probes:
  - it measures the per-transaction gas cap on the live RPC and refuses a config that differs by more than 2%;
  - every step must stay under the cap;
  - `single` vaults need a cap of at least 24M;
  - `chain.arbSys` must match the live `arbChainID()`;
  - the probe results go into `generation.chainProbe`.

  Phase ids:
  - `remote`;
  - `remote-core` on Ethereum, whose deployments file is `omega-core.json` (`ADDON_DEPLOYMENT_FILES`);
  - Base keeps `base`.
- `plan-privacy.mjs` handles any remote chain:
  - names in labels;
  - the per-chain gas cap on every step;
  - a live ArbSys check before a bridge adapter is deployed;
  - `--live-rpc` for rehearsals against a local fork.

  Foundry emulates ArbSys on forks of 42161 without `arbChainID()`. Where the fork cannot answer it, the fork run uses
  `requireArbSys=false`; the plan records this, and the live precompile is checked against the real RPC.
- **The Base plans are unchanged.** The Base core plan and the Base privacy plan were regenerated at Base block
  73,170,000 before and after the change. Steps (data, to, value, nonce, addresses, runtime code, gas, labels),
  verification reads, notes, labels and the deployments file are identical. The only differences are
  `build.scriptsHash` (the deploy sources changed), and through it `planHash`, plus the generation time.

## Rehearsal (2026-12-21)

For each chain, the rehearsal:

1. ran `plan.mjs --remote` against the live RPC (two runs about three days apart on its own fork, then
   `VerifyOmegaRemote`);
2. deployed the core with `DeployOmegaRemote` on a persistent anvil fork, impersonating the deployer;
3. generated `plan.mjs --privacy` against that fork (`--live-rpc` for Arbitrum's ArbSys check);
4. ran the fork suites:

   ```
   OMEGA_FORK=1 OMEGA_REMOTE_CHAIN=<base|arbitrum|optimism|ethereum> OMEGA_FORK_RPC=<rpc> \
     forge test --match-path 'test/multichain/*Fork.t.sol' --ffi --gas-limit 4000000000 --disable-block-gas-limit -vv
   ```

Measured on the forks:

| | Arbitrum One | OP Mainnet | Ethereum |
| --- | --- | --- | --- |
| Vault creation | 18.78M (one transaction) | 7.57M + 11.32M | 7.57M + 11.32M |
| Vault withdrawal | 7.32M | 7.32M | 7.32M |
| QuantumAuth spend | 7.77M | 7.76M | 7.77M |

On every chain, the privacy fees reached the Across deposit to the Robinhood Chain payments sink.

One test fix: on Ethereum, a test-deployer CREATE address already holds 1 wei of dust. The forwarder test now compares
balances before and after.

## BNB Chain and Polygon PoS (evaluation)

Both have every Uniswap venue (v3, v4, v2, codehashes read), the ERC-5564 announcer and an Across SpokePool that is not
paused:

| | BNB Chain | Polygon PoS |
| --- | --- | --- |
| SpokePool | `0x4e8E…d505`, wrapped native WBNB | `0x9295…F096`, wrapped native WPOL |
| Gas cap | 2^24 | 2^25 |

The blocker is fee bridging. `OmegaAcrossFeeForwarder` bridges fees in the native token, its wrapped form and the
stablecoin. Across routes to Robinhood Chain (2026-12-21):

- **BNB Chain:** only bridged ETH (`0x2170…33F8`) arrives as WETH. There is no route for BNB, WBNB or USDC, and USDC on
  BNB Chain is the Binance-Peg token with 18 decimals.
- **Polygon:** WETH (`0x7ceB…f619`) arrives as WETH, and USDC (native, 6 decimals) as USDG. There is no route for POL or
  WPOL.

Swap fees on native-token swaps are taken in the wrapped native token, which could not leave the chain. Before either
chain, choose one of:

- a fee-conversion step (swap collected BNB/WBNB, or POL/WPOL, into the bridgeable WETH or USDC before
  `settleAndBridge`): new contract work, with its own tests and fork rehearsal;
- fees taken only in bridgeable tokens on that chain.

BNB Chain also needs privacy pools for an 18-decimal USDC (new floors and ceilings). Note that `https://polygon-rpc.com`
answered `401 API key disabled` on 2026-12-21; `https://polygon-bor-rpc.publicnode.com` was used.

## Founder steps, per chain (Arbitrum One first, then OP Mainnet, then Ethereum)

1. Fund the deployer `0x9E698A48C9A6009559E235271683990D40F4aB75` on the chain:
   - Arbitrum: at least 0.005 ETH;
   - OP: at least 0.002 ETH;
   - Ethereum: it holds 0.016 ETH, enough at today's gas.

   Send funds *to* it only; on Arbitrum and OP, its nonce must still be 0 at signing.
2. Make the core plan (it re-measures the gas cap and the venue code; about 30 s):
   `node script/deploy/plan.mjs --remote --config deploy/<arbitrum|optimism|ethereum-core>.config.json --deployer 0x9E698A48C9A6009559E235271683990D40F4aB75 --core-deployment deployments/4663/omega.json --rpc <chain rpc>`
3. Load the plan on `/admin/deploy`, which accepts chains 42161 and 10 now, and sign the 35 steps. The page writes:
   - `contracts/deployments/42161/omega.json` or `contracts/deployments/10/omega.json`;
   - on Ethereum, `contracts/deployments/1/omega-core.json`.
4. Make the privacy plan on the live chain and sign it (18 steps on Arbitrum, 17 elsewhere):
   `node script/deploy/plan.mjs --privacy --config deploy/privacy.<chain>.config.json --deployer 0x9E69… --core-deployment <the record of step 3> --rpc <chain rpc>`.
   Then, from the founder wallet, call `acceptAdmin` on the new PrivacyPoolRegistry.
   - On Ethereum, this is the second, later phase.
5. Two days after step 3, anyone calls `enableRouter(SwapRouter02)` on the chain's OmegaSwapFeeAdapter, for shielded
   swaps.
6. Operations:
   - a relayer and ASP instance for the chain (postman `0x8768…49Cc`, funded with the chain's ETH);
   - the fee flush and `settleAndBridge`, which no service runs yet (as on Base).
7. App wiring, after the deployments land:
   - `gen-deployments` for 42161 and 10;
   - on Ethereum, merge `omega-core.json` into `deployments.1.ts`;
   - then wire swaps, vaults and privacy per chain and move the cells from `local` / `planned` to `live`, one reviewed
     change each.

## App state

Local builds show Arbitrum One, OP Mainnet and Ethereum as read-only networks: balances, watch and receive are
`local`. Send, swap, vaults and privacy are `planned`. Production still offers Robinhood Chain and Base only
([capability-matrix.md](capability-matrix.md)).
