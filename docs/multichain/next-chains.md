# Next chains: Arbitrum One, OP Mainnet, Unichain, Ethereum (then World Chain, Ink, Linea; BNB Chain and Polygon PoS blocked)

Updated 2026-12-22. Everything here was checked read-only against public RPCs and rehearsed on local anvil forks. No
transaction was signed or sent; nothing is live. The founder deploys each chain with the same signed flow as Base
(`/admin/deploy`).

## Readiness

| Chain | Readiness | Vault factory | Shielded bridge | Core plan | Privacy plan | Agent wallets v1 + v2 | Fork tests |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Arbitrum One (42161) | **Live 2026-12-22**: core, privacy pools, agent wallets | `single` (one transaction, as on Robinhood Chain) | Yes (ArbSys + canonical gateway) | 35 steps, 24.02M gas, 72/72 checks | 18 steps, 45.46M gas, 76/76 | 1 + 1 steps, 4.96M + 5.82M gas | 11/11 pass |
| OP Mainnet (10) | Ready to sign | `staged` (two transactions, as on Base) | No | 35 steps, 24.46M gas, 71/71 | 17 steps, 43.92M gas, 71/71 | 1 + 1 steps, 4.96M + 5.82M gas | 11/11 pass |
| Unichain (130) | Ready to sign (new 2026-12-22) | `staged` | No | 35 steps, 24.46M gas, 71/71 | 17 steps, 43.92M gas, 71/71 | 1 + 1 steps, 4.96M + 5.82M gas | 11/11 pass |
| Ethereum (1) | Ready to sign (lean phase first, see below) | `staged` | No | 35 steps, 24.46M gas, 71/71 | 17 steps, 43.92M gas, 71/71 | 1 + 1 steps, 4.96M + 5.82M gas | 11/11 pass |
| World Chain (480), Ink (57073) | Candidates: not prepared | would be `staged` | No | not made | not made | not made | not run |
| Linea (59144) | Candidate, lower: no canonical Uniswap | | No | not made | not made | not made | not run |
| BNB Chain (56) | Not ready: fee bridging blocked | would be `staged` | No | not made | not made | not made | not run |
| Polygon PoS (137) | Not ready: native-POL fees cannot be bridged | could be `single` | No | not made | not made | not made | not run |

Fork tests are the Base suites, chain-parametric (`OMEGA_REMOTE_CHAIN=base|arbitrum|optimism|ethereum|unichain`): swaps
through the Omega swap router on Uniswap v3, v4 and v2 with the exact 0.30% fee, the fee bridged to the Robinhood Chain
payments sink through the real Across SpokePool, vault creation and an ML-DSA-65 withdrawal with real signatures, and
privacy deposits, a relayed withdrawal, a QuantumAuth spend, a ragequit and a shielded swap, all with real PLONK proofs.
Base still passes 11/11. Agent wallets have their own fork test (`contracts/test/multichain/OmegaAgentWalletsRemoteFork.t.sol`,
[agent-wallets.md](../agents/agent-wallets.md)): creating a v1 wallet takes about 3.67M gas and a v2 wallet 5.29M on every
chain, under every cap.

## Arbitrum One: core, privacy pools and agent wallets live (2026-12-22)

The core is deployed and checked on chain (`contracts/deployments/42161/omega.json`, 72/73 checks pass after the last
step; the one warning is external token supply, which moves). The web app, the extension (dev builds until its next
release) and the MCP server offer Arbitrum One from its deployments file: balances, receive, sends, swaps through the
Omega swap router, vaults (one transaction), stealth sends (ERC-5564 / ERC-6538 singletons verified on chain) and Across
bridges from Arbitrum One. The Omega x402 facilitator settles USDC on Arbitrum One. The privacy add-on and both agent
wallet factories followed the same evening (records below); the app and the MCP server offer them from the same file.

| Contract | Address |
| --- | --- |
| AssetRegistry (fee asset list) | `0xb1e0523d4Df8d48D58F9a3D6AA8D94ab9F135294` |
| FeeCollector | `0x94A4c869f80da278305D91D6D46985E10A89CD82` |
| FeeConfig | `0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2` |
| Fee forwarder | `0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2` |
| OmegaSwapFeeAdapter | `0xC73d301dc36F443Ab58789F0BdA1fD91c155CDf9` |
| OmegaSwapRouter | `0x9875eB96892b579C0965026B3669DCa0e7312716` |
| MLDSA65Verifier | `0x18cCF3206be1892B6943A1e4cE6ccE3f1C37c804` |
| OmegaVaultFactory | `0xb5f35AA91708c4F545b3510ADAeb8b334f443A69` |
| Payments fee sink | `0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB` |
| Privacy fee sink | `0x34205fC63e418e7a1C1E0561a3b048678e07bCBB` |

**One extra transaction.** The deployer's transaction 23 repeated step 23 (the same `grantRole` of the router guardian
role, which had no further effect). Steps 24 to 35 were sent from a resume plan at transactions 24 to 35, so every
contract created after step 23 sits one transaction later than in the original plan: the swap router at
`0x9875…2716` (Base's ML-DSA verifier address), the ML-DSA verifier at `0x18cC…c804` (Base's vault factory address) and
the vault factory at `0xb5f3…3A69`. All three were replayed on a fork before signing, and the vault factory reads the
new verifier (`verifier()`). Consequences:

- A Base vault address is **not** the same vault on Arbitrum One: Arbitrum's vault factory has its own address, so a
  vault cannot be recreated there. Funds sent on Arbitrum One to a Base vault address stay where they are.
- **Agent wallet factories on Arbitrum One: v2 first.** After the privacy add-on the deployer is at transaction 54,
  which creates at `0x245A…BA14`, Base's **v2** factory address. Signing the v2 factory plan first puts a v2 factory
  (Arbitrum's configuration) at that address, the same kind of contract as on Base. The v1 factory then lands at transaction 55
  (`0x71F3…B841`), an address of its own. Signing v1 first would put a v1 factory at Base's v2 address: the same
  address, a different contract. Check the plan's expected address before signing.

### Privacy pools (`contracts/deployments/42161/privacy.json`)

18 steps from transaction 36, 77/77 checks pass after the last step. The registry admin role was accepted by the
founder wallet (`acceptAdmin`). Pools: ETH and USDC, classical and quantum-bound, 0.25% pool fee.

| Contract | Address |
| --- | --- |
| PrivacyPoolRegistry | `0xD120FD46D3E2FfD218f78836b59951cCd2fb39a1` |
| ETH pool | `0x9019C091cC20C63292Bbc1459A6e8d86100ef60C` |
| USDC pool | `0x1a473FDAB4fc715CC6CA31E0dc40D91235b73b90` |
| Quantum ETH pool | `0x47d4A97b3013F6A30e0A862Fe0e1C4FD9EE22621` |
| Quantum USDC pool | `0xCc00F37Da2cce6fe576F65A3E59f3a8654A1B37E` |
| ShieldedSwapAdapter | `0xdD17F1512e0613557eC0df630fC0ecFc8C747250` |
| ShieldedSendAdapter | `0x59eCFcab40bC9D49F619A66d876e7e1A67046d33` |
| ShieldedBridgeAdapter | `0xd1c476E932206300fc47b896f41645B117DebF20` |
| ShieldedBatchSwap | `0x63BDce26C0b5c8B1f1A2A1b4E944A89D69fA1f68` |
| WithdrawVerifier / WithdrawPQVerifier / RagequitVerifier | `0x7F98…a331` / `0x16cF…2076` / `0xf6D4…610A` |

As on Base: deposits and emergency exits (ragequit) work from your own wallet; the web app offers Arbitrum One's
pools in production once the build has an Arbitrum relayer (`VITE_PRIVACY_RELAYER_URL_42161`, liveWhen
`privacy_relayer_42161`), the same rule as Base. The proving keys are pinned (`manifest.42161.json`,
`VITE_PRIVACY_KEYS_SHA256_42161`). ShieldedBatchSwap's batch mode stays off. Shielded swaps need the Uniswap router
switched on: anyone may call `enableRouter` on Arbitrum's OmegaSwapFeeAdapter (`0xC73d…CDf9`) two days after it was
proposed (core step 20, 22 Dec 2026 19:09 UTC), so from 24 Dec 2026 19:09 UTC.

### Agent wallets (`contracts/deployments/42161/agentwalletv2.json`, `agentwallet.json`)

| Contract | Address | Transaction |
| --- | --- | --- |
| OmegaAgentWalletFactoryV2 | `0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14` (the same address as on Base) | 54, 6/6 checks |
| OmegaAgentWalletFactory (v1) | `0x71F38C389782BC5eFf04345e5342A9198b8cB841` | 55, 4/4 checks |

The web app (`/agents`, Mainnet environment), the MCP agent wallet tools and x402 payments from agent wallets (USDC on
Arbitrum One, EIP-3009 domain `USD Coin` v2) accept chain 42161. New wallets are v2 by default.

## Ranking of the next chains (2026-12-22)

Criteria, in order: the swap router needs deep Uniswap liquidity (it routes only through Uniswap v3, v4 and v2); fees
must reach Robinhood Chain through Across in the native token, WETH and USDC (`OmegaAcrossFeeForwarder`); x402 and
gasless payments need Circle's native USDC with EIP-3009; then gas cost for users (a staged vault is about 18.9M gas).

| Rank | Chain | Uniswap | Across to 4663 (ETH, WETH, USDC) | USDC with EIP-3009 | Gas price (2026-12-22) | Verdict |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Arbitrum One | v3, v4, v2; deepest L2 liquidity | All three | Yes (`USD Coin`, v2) | 0.020 gwei | Deploy first |
| 2 | OP Mainnet | v3, v4, v2 | All three | Yes (`USD Coin`, v2) | 0.001 gwei | Deploy |
| 3 | Unichain | v3, v4, v2; Uniswap's own chain, most of its v4 volume | All three | Yes (`USDC`, v2) | 0.0015 gwei | Deploy (prepared 2026-12-22) |
| 4 | Ethereum | v3, v4, v2; deepest overall | All three | Yes (`USD Coin`, v2) | 0.064 gwei (often 1 to 5 gwei) | Core first, privacy when gas is low |
| 5 | World Chain, Ink | v3 and v4 at Uniswap's addresses (code read on chain) | All three | Yes (`USDC`, v2) | about 0.0015 gwei | Next candidates; same shape as Unichain, smaller liquidity |
| 6 | Linea | no Uniswap v3 factory at the canonical address (2,109 bytes of other code there) | All three | Yes (`USDC`, v2) | 0.094 gwei | Needs another venue kind: not with today's swap router venues |
| - | BNB Chain, Polygon PoS | v3, v4, v2 | No route for the native token (see below) | BNB: no (Binance-Peg, 18 decimals) | | Blocked |

The Across routes were read from `https://app.across.to/api/available-routes?originChainId=<id>&destinationChainId=4663`
on 2026-12-22: Unichain, World Chain, Ink and Linea route ETH and WETH to WETH `0x0Bd7…AD73` and USDC to USDG
`0x5fc5…d168`, like Base. USDC `name()`/`version()` were read on each chain. Note for x402 and EIP-3009 signing: the
EIP-712 domain name is `USD Coin` on Base, Arbitrum One, OP Mainnet and Ethereum, but `USDC` on Unichain, World Chain,
Ink and Linea (`packages/chain/src/remoteChains.ts` records it per chain).

## Estimated cost (2026-12-22 gas prices, ETH at about $1,505)

Gas measured on the 2026-12-22 rehearsal forks: the core, the privacy add-on and both agent wallet factories.

| Chain | Gas price | Core | Privacy | Agent wallets v1 + v2 | Total gas | Total cost | Fund the deployer with |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Arbitrum One | 0.020 gwei | 24.02M | 45.46M | 10.77M | 80.25M | 0.0016 ETH (~$2.40) | 0.005 ETH |
| OP Mainnet | 0.001 gwei | 24.46M | 43.92M | 10.77M | 79.16M | 0.00008 ETH (~$0.12) | 0.002 ETH |
| Unichain | 0.0015 gwei | 24.46M | 43.92M | 10.77M | 79.16M | 0.00012 ETH (~$0.18) | 0.002 ETH |
| Ethereum | 0.064 gwei | 24.46M | 43.92M | 10.77M | 79.16M | 0.0051 ETH (~$7.60) | holds 0.016 ETH: enough below about 0.2 gwei |
| Ethereum at 1 gwei | | 0.0245 ETH | 0.0439 ETH | 0.0108 ETH | | 0.079 ETH | |

L2 costs include the L1 data fee (below 0.000002 ETH per plan on 2026-12-21). The funding amounts leave about three
times the measured cost (L2 gas prices move). The largest single step is 5.67M gas (core), 8.82M gas (privacy) and 5.82M
gas (agent wallet factory v2), under every chain's per-transaction cap.

**Ethereum, lean phase.** Gas on Ethereum can rise 20 to 100 times, so the plan is split in two phases:

1. The core: swaps, fees and vaults (35 steps, about 0.0016 ETH now), then the agent wallet factories (0.0007 ETH).
2. The privacy add-on, later, when gas is low (17 steps).

Users pay Ethereum gas too: creating a staged vault takes about 18.9M gas over two transactions, about 0.0012 ETH at
0.064 gwei but 0.095 ETH at 5 gwei. A QuantumAuth spend takes about 7.8M gas.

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

## Rehearsal (2026-12-22)

Run for every chain, in the order the founder signs, with the deployer's real nonce read from each chain on 2026-12-22
(Arbitrum One 0, OP Mainnet 0, Unichain 0, Ethereum 4; Base is at 54):

1. `plan.mjs --remote` against the live public RPC (its own fork, two runs three days apart, `VerifyOmegaRemote`; the
   per-transaction gas cap re-measured: Arbitrum One 32,053,805, OP Mainnet and Unichain 16,777,216);
2. the core deployed with `DeployOmegaRemote` on a persistent anvil fork at the plan's block, the deployer impersonated,
   then `VerifyOmegaRemote` on that fork;
3. `plan.mjs --privacy` on that fork (`--live-rpc` for Arbitrum's ArbSys check), then `DeployOmegaPrivacy` on it;
4. `plan.mjs --agentwallet` for `deploy/agentwallet.<chainId>.config.json`, then `DeployOmegaAgentWalletFactory`, then the
   same for `deploy/agentwalletv2.<chainId>.config.json`.

The plans are committed in `contracts/deployments/plans/rehearsal-2026-12-22/<chain>/` with `summary.json`. They are
rehearsal records: the founder makes fresh plans on the live chain at signing time (step 2 below), and their
fingerprints will differ (fork block and generation time are in the plan).

| Chain | Phase | Start nonce | Steps | Gas on the fork | Fingerprint (planHash) |
| --- | --- | --- | --- | --- | --- |
| Arbitrum One | core | 0 | 35 | 24,020,144 | `0x1fd05d70abd62d96b2a5d909841171bd578b549d2ef0297881943f575fa59d8b` |
| Arbitrum One | privacy | 35 | 18 | 45,458,285 | `0x0c621851f22d3a9323b0997d314d5cfe4894660500a26f75c05bc656d6df20dc` |
| Arbitrum One | agentwallet | 53 | 1 | 4,957,568 | `0x6b058cc0143f2608386e42fabb16f3df7b42920236095c4564b09655b62bba4e` |
| Arbitrum One | agentwalletv2 | 54 | 1 | 5,816,611 | `0x6920555669547836cf61ff2f3d145fd4e9dbeff0abc9165f2735e58d24c191c5` |
| OP Mainnet | core | 0 | 35 | 24,460,479 | `0xe5bebbc2aa0c8260b34ca4927b5d7dc4eeb80cc254a5980d12f7a60412462434` |
| OP Mainnet | privacy | 35 | 17 | 43,923,388 | `0x93ba39033664ed9c6656950a7b3645f272603358466608521c71e831007a0cc9` |
| OP Mainnet | agentwallet | 53 | 1 | 4,957,568 | `0xcdc41298c8d1a3ea4ebf60b1e7c506574bbbf7174554ee7710fbaa141cad5357` |
| OP Mainnet | agentwalletv2 | 54 | 1 | 5,816,611 | `0x0d24d5d6f3796f460e7549ef7930a7d652438a55f67cff7612ac6da2ceee3489` |
| Unichain | core | 0 | 35 | 24,458,156 | `0x3da1fa4e4fc1faace9db78c5e0638e24b7432a878613b40492071c90edc02e4c` |
| Unichain | privacy | 35 | 17 | 43,923,388 | `0xb9c6643e2760b4a6971216e5f04d2dc10bdc349f23cba166db4360db391147bd` |
| Unichain | agentwallet | 53 | 1 | 4,957,568 | `0xefd1cfe65fcdb375563fd4acdad8334081e6e1126a9c4cade3623be5bb1e261c` |
| Unichain | agentwalletv2 | 54 | 1 | 5,816,611 | `0xce3e3b73b154b764763eeaa56f576b9bc2bcc42d9fb1f9e2ec48d53c0ae5c933` |
| Ethereum | core (`remote-core`) | 4 | 35 | 24,461,613 | `0x7194a0b9f3c74e093ce867ba5d6eb2d3977d7ce110e7ba328cf0c0cbfb31c0a6` |
| Ethereum | privacy | 39 | 17 | 43,923,556 | `0x7ff75b56de9b0bc884a3c4fb7474413ecc8c048f04c7f6b6a80c68ad8abb20d0` |
| Ethereum | agentwallet | 56 | 1 | 4,957,568 | `0xb50de08204c8083c4edca28cbf0b48cfce2afd77d6675f9c439b043b90e7ae00` |
| Ethereum | agentwalletv2 | 57 | 1 | 5,816,611 | `0x38b4751632aaf7508b3697a2e4d3910f4c89afaafad7741c58e43d7886318678` |

On OP Mainnet and Unichain the rehearsal sends one 0-ETH self-transfer from the deployer at nonce 52, before the
agent wallet factories (founder step 5 below). See the next section for why.

## Same address, same contract: vaults and agent wallets across chains (SEC-V-01, SEC-E-01)

A vault and an agent wallet are each a contract on one chain. Their address is a CREATE2 address of the chain's
factory: for a vault it also commits to the ML-DSA verifier; for an agent wallet, to the owner, salt and policy. If the
factory (and for vaults the verifier) sits at the same address on two chains, the owner can create the identical account
on the second chain. Funds sent there by mistake are then reachable once the account is created. If not, they are
frozen. This is the case between Robinhood Chain and Base (SEC-V-01), where the nonces
were used for different contracts.

What the rehearsals show for the new chains (expected addresses in the plans, `summary.json` `factoryAddress`):

| Contract | Base | Arbitrum One | OP Mainnet | Unichain | Ethereum |
| --- | --- | --- | --- | --- | --- |
| Vault factory (nonce 27) | `0x18cC…c804` (staged) | `0xb5f3…3A69` (deployed at 28, see above) | `0x18cC…c804` | `0x18cC…c804` | `0x6338…7aD2` |
| ML-DSA verifier | `0x9875…2716` | `0x18cC…c804` (deployed at 27) | `0x9875…2716` | `0x9875…2716` | `0xC5Ab…6a5D` |
| Agent wallet factory v1 (nonce 53) | `0x9B45…779f` | `0x71F3…B841` (at 55, after v2) | `0x9B45…779f` | `0x9B45…779f` | `0xfaB1…b0ae` |
| Agent wallet factory v2 (nonce 54) | `0x245A…BA14` | `0x245A…BA14` (sign v2 first) | `0x245A…BA14` | `0x245A…BA14` | `0xe712…037E` |

The table shows the rehearsal plans; Arbitrum One's column shows what was deployed (the extra transaction above).

- Because the core starts at nonce 0 everywhere but Ethereum, a Base vault's address is the same vault address on
  OP Mainnet and Unichain (not on Arbitrum One, whose core used one extra transaction). `OmegaVaultFactory` derives the address byte for byte like the staged
  factory.
- Agent wallet factories: on Base, v1 was created at nonce 53. Arbitrum's privacy add-on has one more step (18), so its
  factories would have landed on 53 and 54 by themselves; after its extra transaction, sign v2 first (above). On OP Mainnet and Unichain (17 steps) they would land on 52 and 53. Then
  the address of Base's v1 factory would hold a **v2** factory: the same address, a different contract. One 0-ETH
  self-transfer at nonce 52 moves them to 53 and 54. Rehearsed on both forks.
- Ethereum starts at nonce 4, so every Ethereum address differs from the other chains. Nothing there can collide with a
  vault or agent wallet elsewhere, but nothing can be recreated either.
- **CREATE2 through a deterministic deployer** (for example the `0x4e59…956C` proxy) would make the factory addresses
  independent of nonces, Ethereum included. It needs:
  - new deploy scripts and plan steps (CREATE2 salts, a deployer contract check on each chain);
  - an `/admin/deploy` change.

  The contracts themselves do not change. It is the better long-term fix. For these chains the aligned nonces give the
  same result except on Ethereum, so it is left as a follow-up rather than blocking the deployment.
- **Client guard (implemented):** `checkOmegaAccountChain` (`packages/chain/src/crossChainGuard.ts`). If a recipient has
  no code on the destination chain but is a vault (`isVault`) or an agent wallet (`isWallet`) of an Omega factory on
  another chain, the web app's send check and the extension's send refuse it. They name the chain it exists on.
  Recreatable or not, the send is blocked.

Fork suites re-run on 2026-12-22 against the latest block of each public RPC: Arbitrum One, Ethereum, Unichain and Base 11/11 each. OP Mainnet 10/11 in the full run, where the public OP RPC answered HTTP 429 (rate limit) during the privacy test; that test passes on its own (`--match-test privacy`), so 11/11 with a keyed RPC or a local anvil fork as `OMEGA_FORK_RPC`.

## Unichain (prepared 2026-12-22)

Unichain is an OP Stack chain, set up like OP Mainnet: `contracts/deploy/unichain.config.json`,
`privacy.unichain.config.json`, `agentwallet.130.config.json`, `agentwalletv2.130.config.json`. Read on chain:

- Uniswap at Uniswap's own Unichain addresses (not the canonical ones of other chains): v3 SwapRouter02 `0x7385…FF9C`
  (`factory()` = `0x1F98…0003`, `WETH9()` = `0x4200…0006`), v4 PoolManager `0x1F98…0004`, v2 factory `0x1F98…0002`
  (the same code as on Base), QuoterV2 `0x385A…7658`; codehashes pinned in the config.
- Across SpokePool `0x09ae…EC64`: `chainId()` 130, `wrappedNativeToken()` = WETH, deposits not paused, buffers 21600 /
  3600. Routes to 4663 as on Base.
- USDC `0x078D…7AD6`: Circle's native USDC, 6 decimals, EIP-3009, EIP-712 name `USDC`, version `2`.
- ERC-5564 announcer `0x5564…5564` with the same code as on Base.
- Per-transaction gas cap 2^24 (EIP-7825): staged vaults.

On the fork: vault creation 7.57M + 11.32M gas, withdrawal 7.32M, QuantumAuth spend 7.76M.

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

## Founder steps, per chain (Arbitrum One, then OP Mainnet, then Unichain, then Ethereum)

1. Fund the deployer `0x9E698A48C9A6009559E235271683990D40F4aB75` on the chain: Arbitrum One 0.005 ETH, OP Mainnet
   0.002 ETH, Unichain 0.002 ETH; on Ethereum it holds 0.016 ETH, enough for the core and the agent wallet factories
   below about 0.2 gwei. Send funds *to* it only: on Arbitrum One, OP Mainnet and Unichain its nonce must still be 0 at
   signing (Ethereum: 4).
2. Make the core plan on the live chain (it re-measures the gas cap and the venue code; about 40 s):
   `node script/deploy/plan.mjs --remote --config deploy/<arbitrum|optimism|unichain|ethereum-core>.config.json --deployer 0x9E698A48C9A6009559E235271683990D40F4aB75 --core-deployment deployments/4663/omega.json --rpc <chain rpc>`
3. On `/admin/deploy`, load the plan, check the fingerprint, and sign the 35 steps in order. The page writes
   `contracts/deployments/<chainId>/omega.json` (Ethereum: `contracts/deployments/1/omega-core.json`).
   If the page stops because a transaction number was used by something else (a step sent twice, a stray transfer),
   nothing later is lost: `node script/deploy/plan.mjs --resume <plan.json> --done <steps done> --config deploy/<chain>.config.json --rpc <chain rpc>`
   makes a plan with only the remaining steps at the live count (the moved contract addresses recomputed, replayed and
   verified on a local fork); load it on the page and continue. Arbitrum One used it on 2026-12-22
   (`plan-remote-42161-0x9E698A48-resume-24.json`, steps 24 to 35 of the core plan). The page now refuses to send a
   step whose transaction number the account has already used.
4. Privacy (Ethereum: later, when gas is low): make the plan on the live chain and sign it (18 steps on Arbitrum One, 17
   elsewhere), then from the founder wallet call `acceptAdmin` on the new PrivacyPoolRegistry.
   `node script/deploy/plan.mjs --privacy --config deploy/privacy.<chain>.config.json --deployer 0x9E69… --core-deployment <the record of step 3> --rpc <chain rpc>`
5. Agent wallet factories. On OP Mainnet and Unichain, first send one 0-ETH transaction from the deployer to itself
   (it uses nonce 52). The factories then land on Base's addresses (v1 `0x9B45…779f` at 53, v2 `0x245A…BA14` at 54);
   check the plan's expected address before signing. Arbitrum One: sign the **v2** plan first (transaction 54, Base's v2
   address), then v1 (transaction 55); see "Arbitrum One: core live". Ethereum's addresses differ anyway. Then run `node script/deploy/plan.mjs --agentwallet --config deploy/agentwallet.<chainId>.config.json --deployer 0x9E69… --rpc <chain rpc>`,
   sign the one step; then the same with `deploy/agentwalletv2.<chainId>.config.json`. Each writes its record under
   `contracts/deployments/<chainId>/`.
6. Two days after step 3, anyone calls `enableRouter(SwapRouter02)` on the chain's OmegaSwapFeeAdapter, for shielded
   swaps.
7. Operations: a relayer and ASP instance for the chain (postman `0x8768…49Cc`, funded with the chain's ETH;
   `VITE_PRIVACY_RELAYER_URL_<chainId>` in the web build), and the fee flush and `settleAndBridge`, which no service runs
   yet (as on Base).
8. App wiring: put the records from steps 3 to 5 in the repo and run
   `node packages/chain/scripts/gen-deployments.mjs --chain <chainId>` (Ethereum: `--chain 1` merges `omega-core.json`
   next to the 2026-12-18 fee contracts). The clients offer a chain's swaps, vaults, privacy pools and agent wallets
   only when `remoteFeatureDeployed(chainId, feature)` holds for that deployments file
   (`packages/chain/src/remoteChains.ts`), so nothing shows before.

## App state

`packages/chain/src/remoteChains.ts` lists Base, Arbitrum One, OP Mainnet, Ethereum and Unichain with the values the
clients need (WETH, USDC and its EIP-712 domain, gas cap, data fee model, vault factory kind, Across SpokePool), and
`remoteFeatureDeployed(chainId, feature)` says whether a feature's contracts are in the chain's deployments file.
`deployments.42161.ts`, `deployments.10.ts` and `deployments.130.ts` are `null` until the founder deploys; Ethereum's
`deployments.1.ts` holds only the fee contracts of 2026-12-18, which do not count as the remote-chain core. Production
still offers Robinhood Chain and Base only ([capability-matrix.md](capability-matrix.md)).
