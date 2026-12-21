# Base swaps: plan

Swaps on Base with the Omega fee, following the founder's decisions of 2026-12-21: fees
are collected on Base and bridged to Robinhood Chain, where the 40/50/10 split runs; the founder wallet holds the
admin roles, as on Robinhood Chain; swaps go live when their fork tests pass.

## What exists (mapped 2026-12-21)

- `OmegaSwapRouter` (`contracts/src/dex/OmegaSwapRouter.sol`) takes its venues, WETH, stables and fee config as
  constructor arguments; nothing in it is Robinhood-specific except what the deploy config passes in. In sink mode it
  sends the fee to an `OmegaFeeSink`, whose `flush` calls `FeeCollector.collect`. Every swap also checks the
  FeeCollector product is active and not paused, and reads the fee rate live from `OmegaFeeConfig` (100 bps ceiling).
- Deployment: `contracts/script/deploy/plan.mjs --swaprouter` → `plan-swaprouter.mjs` → `DeployOmegaSwapRouter.s.sol`
  (`OmegaSwapRouterDeployBase.sol`), config `contracts/deploy/swaprouter.config.json` (4663 only). The founder signs
  the plan on `/admin/deploy`.
- Precedent for a non-Robinhood chain: the Ethereum fee add-on (`plan-ethereum.mjs`, `DeployOmegaEthereumFees.s.sol`,
  `OmegaL1FeeForwarder`), which bridges fees to Robinhood Chain over the canonical bridge.

## Steps

| # | Step | Done when |
| --- | --- | --- |
| 1 ✅ | **Base fee core**: AssetRegistry (chain 8453), FeeCollector, OmegaFeeConfig with SWAP_STANDARD and SWAP_STABLE (same rates as Robinhood), payments OmegaFeeSink; roles to the founder wallet | Done: part of `DeployOmegaBase` (step 6), fork-tested by `OmegaSwapRouterBaseFork.t.sol` and deployed on Base |
| 2 ✅ | **Base → Robinhood fee forwarder** (`contracts/src/fees/OmegaAcrossFeeForwarder.sol`, 2026-12-21): an ownerless contract that sends collected ETH/USDC to the Robinhood fee sink through the Across SpokePool on Base (Across fee floor, decoded and pinned like the app's Across deposits) | Done: `test/multichain/OmegaAcrossFeeForwarder.t.sol` (9 unit tests) and `OmegaAcrossFeeForwarderBaseFork.t.sol` (real Across SpokePool `0x09ae…EC64` and USDC on a Base fork: ETH fees arrive as WETH, USDC as USDG, recipient the Robinhood fee sink) |
| 3 ✅ | **Swap router on Base**: `swaprouter.base.config.json` (WETH `0x4200…0006`, USDC stable, Uniswap v3 SwapRouter02 `0x2626…e481`, verified 2026-12-21), Pons checks made optional (`_checkSwapRouter` and the Pons codehash check) | Done: `test/multichain/OmegaSwapRouterBaseFork.t.sol` (7 tests on a Base fork): the unchanged OmegaSwapRouter on Uniswap v3, v4 and v2 with the 0.30% fee to the Base sink, USDC→native ETH, a later venue waits 2 days, and one swap fee followed all the way to an Across deposit to the Robinhood Chain fee sink. The deploy script now allows a chain without Pons |
| 4 ✅ | **Deploy plan for 8453**: `plan.mjs` with `--rpc` for Base, `validatePlan` and `/admin/deploy` accept 8453 (Base label, add/switch network), `deployments.8453.ts` generated | Done: `DeployOmegaBase` / `VerifyOmegaBase` with `deploy/base.config.json`, `plan.mjs --base` (22 steps, 44 checks, ~12.9M gas), `/admin/deploy` accepts Base plans and names the network. E2E `admin_deploy_base_sign_all` signs all 22 steps in the browser on a local Base fork (reload and resume in the middle) and the 70 verification reads pass. `deployments.8453.ts` is generated after the real deployment |
| 5 ✅ | **App**: chain-parametric swap path (`anyToken.ts`, `swap.ts`, `Swap.tsx`, `uniswap.ts`, `tokenRouting.ts`, `packages/security/src/omegaRouterSwap.ts` pinned venues per chain), Swap page network switch, Base capability cell `swap` | Done: E2E `multichain_base_swap_fork` (quote, review, wallet, confirmed, fee in the sink), first on a fork deployment, now on the real deployed router (below) |
| 6 ✅ | **Founder deploys on Base** (signs the plan; a few dollars of gas) | Done 2026-12-21: 35 steps signed on `/admin/deploy`, `VerifyOmegaBase` 71/71 on chain (privacy add-on: 17 steps, `VerifyOmegaPrivacy` 71/71), `contracts/deployments/8453/omega.json`. Cells `discover`, `watch`, `receive`, `send`, `simulation`, `swap` flipped to `live` (web). Sourcify verification is still to be checked per contract |

Uniswap v3 on Base (from https://docs.uniswap.org/contracts/v3/reference/deployments/base-deployments, and checked on
chain 2026-12-21: `SwapRouter02.factory()` and `QuoterV2.factory()` equal the factory, `SwapRouter02.WETH9()` is the
WETH predeploy, the USDC/WETH 0.05% pool exists at `0xd0b53D9277642d899DF5C87A3966A349A798F224`):

| Contract | Address |
| --- | --- |
| UniswapV2Factory | `0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6` |
| UniswapV4 PoolManager | `0x498581fF718922c3f8e6A244956aF099B2652b2b` |
| UniswapV3Factory | `0x33128a8fC17869897dcE68Ed026d694621f6FDfD` |
| QuoterV2 | `0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a` |
| SwapRouter02 | `0x2626664c2603336E57B271c5C0b26F421741e481` |
| NonfungiblePositionManager | `0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1` |
| Permit2 | `0x000000000022D473030F116dDEE9F6B43aC78BA3` |
| WETH | `0x4200000000000000000000000000000000000006` |

### Deployed on Base (2026-12-21)

| Key (`deployments/8453/omega.json`) | Address |
| --- | --- |
| `swapRouter` (OmegaSwapRouter) | `0x8d8C7234DCbD26C1F80730FE79EDEF5A3ee946C3` |
| `feeConfig` (OmegaFeeConfig) | `0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2` |
| `feeCollector` | `0x94A4c869f80da278305D91D6D46985E10A89CD82` |
| `paymentsFeeSink` | `0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB` |
| `feeForwarder` (OmegaAcrossFeeForwarder → Robinhood Chain) | `0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2` |
| `assetRegistry` | `0xb1e0523d4Df8d48D58F9a3D6AA8D94ab9F135294` |

Live checks of the production web bundle (served locally, real Base RPC, read only, 2026-12-21): Swap → Base quoted
0.01 ETH → USDC through the router (about 15.03 USDC, Omega fee 0.00003 ETH, Uniswap v3 0.01% pool); the page read
the OP Stack data fee from the GasPriceOracle for its network-fee estimate; the swap transaction it built
(`swap` on the router, value 0.01 ETH) succeeds in `eth_call` from a funded Base address (gas about 350k). On an anvil
fork of Base, `multichain_base_swap_fork` swaps ETH → USDC and USDC → ETH through the real router in the browser and
reads exactly 0.30% arriving in the real payments sink.

### The fee forwarder (step 2)

It is the one-time-bound router of the Base FeeCollector, so it is the only way fee value leaves the Base core. It
releases receipts older than the refund window and deposits exactly that amount into Across, with this contract as
depositor (refunds come back to it) and the Robinhood Chain fee sink `0x187f…2052` as the fixed recipient. ETH arrives as
WETH and USDC as USDG. The caller brings the Across quote; the contract refuses an output below 99.5% of the input,
a fill deadline more than 6 hours out and a quote older than 30 minutes. It has no owner, no admin and no sweep.

### Deploying on Base (step 6, the founder)

1. `roles.admin` in `contracts/deploy/base.config.json` is the founder wallet `0xE5f3…c12c`.
2. Generate the plan:
   `node contracts/script/deploy/plan.mjs --base --config deploy/base.config.json --deployer 0x9E698A48C9A6009559E235271683990D40F4aB75 --core-deployment deployments/4663/omega.json --rpc https://mainnet.base.org`
   (run from `contracts/`). It prints the fingerprint.
3. Fund the deployer with a little ETH on Base (the plan shows the cost; about 24M gas).
4. Open `/admin/deploy`, load the plan, paste the fingerprint, switch the wallet to Base, sign the 35 steps, run the
   verification, save `contracts/deployments/8453/omega.json`. (Done 2026-12-21.)

The same plan also deploys what vaults and privacy pools need on Base (privacy fee sink, the extra fee products, the
shielded-swap fee adapter, MLDSA65Verifier, OmegaVaultFactory); the privacy pools follow as a second plan:
[base-vaults-privacy.md](base-vaults-privacy.md). Then the Robinhood Chain ↔ Base bridge in both directions (so
`$OMEGA` can be bought from Base).
