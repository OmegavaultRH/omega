# Chain & provider support matrix — v1 (2026-12-14, updated 2026-12-18)

Every entry has two kinds of evidence: **D** = listed in official docs, **C** = bytecode/call verified by us read-only
against the public RPC. Nothing here is "supported by Omega" until it has an adapter, integration tests and review.

## Networks

| Network | Chain id | RPC (public, rate-limited) | Explorer | Finality model | Omega status |
| --- | --- | --- | --- | --- | --- |
| Robinhood Chain | 4663 | `https://rpc.mainnet.chain.robinhood.com` | https://robinhoodchain.blockscout.com | Arbitrum Orbit: sequencer soft-confirm (sub-second) → batch posted to Ethereum (minutes) → Ethereum finality (~13 min after posting). `finalized` block tag works over RPC (C). Withdrawals to L1: about 6.4 days (docs: 7) + L1 claim. | Live: reads, swaps through the Omega swap contract, bridges, HoodLock and stealth, signed in the user's wallet. Omega core contracts deployed 2026-12-15 (vaults, fee table, fee collector, bridge and send fee contracts; the 40/50/10 split contracts are deployed but the split is Launching soon, starting with the $LOCK buyback contracts); Omega swap router live 2026-12-16; Omega privacy pools, private sends, private bridge-out and relayer live 2026-12-17; shielded swaps live 2026-12-18 |
| Robinhood Chain Testnet | 46630 | `https://rpc.testnet.chain.robinhood.com` | https://explorer.testnet.chain.robinhood.com | same | Canonical bridge and stealth registry checks. No Omega contracts |
| Local anvil | 31337 | `http://127.0.0.1:8545` | — | instant | Local tests |

Capabilities (C): ArbOS precompiles respond (`arbOSVersion()`=116); Stylus present (`ArbWasm.stylusVersion()`=3) but **activations paused** (`activationGas()`=2^64−1) on both
networks; max gas per tx 32M; EIP-1559-style gas (base ~0.02 gwei mainnet). Data availability: Ethereum blobs (D).
Production RPC: docs recommend Alchemy and others — requires keys.

Sources: https://docs.robinhood.com/chain/connecting · https://docs.robinhood.com/chain/transaction-finality ·
https://docs.robinhood.com/chain/protocol-contracts · https://docs.robinhood.com/chain/bridging

## Ecosystem contracts on 4663

| Contract | Address | Evidence | Used by |
| --- | --- | --- | --- |
| HoodLock RobinhoodLocker | `0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f` | C (842 locks, fee 0.005 ETH); source in HoodLock repo | rewards eligibility, lock flows |
| WETH | `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` | D + C (SwapRouter02.WETH9) | swaps |
| USDG (6 decimals, proxy) | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` | C (`symbol`, `decimals`) | swaps, fee asset candidate |
| Uniswap v3 Factory | `0x1f7d7550b1b028f7571e69a784071f0205fd2efa` | D + C | swap adapter |
| Uniswap v3 QuoterV2 | `0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7` | D + C | quotes |
| Uniswap SwapRouter02 | `0xcaf681a66d020601342297493863e78c959e5cb2` | D + C (`factory()` matches) | swap execution |
| Uniswap v3 NonfungiblePositionManager | `0x73991a25c818bf1f1128deaab1492d45638de0d3` | D + C (`factory()` and `WETH9()` match; mint/decrease/collect/burn exercised on a local fork) | LP positions, protected liquidity (LP_WITHDRAW) |
| Uniswap v4 PoolManager | `0x8366a39cc670b4001a1121b8f6a443a643e40951` | D + C | v4 routes |
| Uniswap v4 PositionManager | `0x58daec3116aae6d93017baaea7749052e8a04fa7` | D | LP positions |
| Uniswap v4 Quoter | `0x8dc178efb8111bb0973dd9d722ebeff267c98f94` | D + C | quotes |
| Uniswap v4 StateView | `0xf3334192d15450cdd385c8b70e03f9a6bd9e673b` | D + C | pool state |
| Universal Router | `0x8876789976decbfcbbbe364623c63652db8c0904` | D + C | (not used; prefer SwapRouter02 for reviewable calldata) |
| Permit2 | `0x000000000022D473030F116dDEE9F6B43aC78BA3` | D + C | approval analysis |
| L2 Gateway Router | `0x1E324B9316138CA9a73F960213621AD1aaf01B89` | D + C | canonical bridge adapter |
| L2 WETH Gateway | `0x1D187C3E2dA52D72BC9C41e3AbA0fdFa6a7bF055` | D + C | canonical bridge |
| L2 Multicall | `0x2cAC2D899eCC914d704FeaAE33ac1bF36277DaD1` | D | batched reads |
| Arbitrum precompiles | `0x…64` ArbSys, `0x…6E` ArbRetryableTx, `0x…71` ArbWasm, `0x…C8` NodeInterface | D + C | finality, withdrawals, Stylus |

Ethereum L1 side of the canonical bridge (D + C, 2026-12-14): Delayed Inbox `0x1A07cc4BD17E0118BdB54D70990D2158AbAD7a2D`, Bridge
`0xDf8755334ce7A73cCF6b581C02eA649AE3E864b3`, Outbox `0xf0ce991ea4A0d2400A4AB49b20ae333f6Dce3DE9`, L1 Gateway Router
`0x6a2E3a1e16FC29f27Ce61429746D558d656975bB`, Rollup `0x23A19d23e89166adedbDcB432518AB01e4272D94` (BoLD,
`confirmPeriodBlocks` = 45,818 ≈ 6.4 days; ETH gas token). Gateways, testnet (Sepolia) addresses and every verification
call: `docs/research/canonical-bridge-addresses.md`.

## Bridges

| Route | Trust model | Timing (D) | Omega status |
| --- | --- | --- | --- |
| Arbitrum canonical bridge (ETH ↔ Robinhood Chain) | Rollup: inherits Ethereum security + fraud proofs; deposits via retryable tickets (manual redeem within 7 days if L2 leg fails) | deposit ~10 min, withdrawal ~6.4 days (docs: ~7) + L1 claim | Live: deposits (ETH, ERC-20), retryable tracking + redeem, withdrawal, outbox claim; signed in the user's wallet (`packages/chain/src/canonicalBridge.ts`) |
| Across, Relay | Intent/relayer networks: relayer fronts funds, settlement later | seconds | Live: quoted side by side with the canonical bridge; Across SpokePool `0xD29C85F15DF544bA632C9E25829fd29d767d7978`, Relay depository `0x4cd00e387622c35bddb9b4c962c136462338bc31` pinned; each deposit decoded and checked before signing (`packages/chain/src/across.ts`, `relay.ts`). Across goes through `OmegaAcrossFeeWrapper` with the live 0.10% Omega fee; Relay has no Omega fee for now (the Relay fee wrapper is Launching soon). Across destinations from Robinhood Chain (14): Ethereum, Base, Arbitrum One, OP Mainnet, Polygon, Unichain, Linea, World Chain, Ink, zkSync Era, BNB Chain, Avalanche, HyperEVM, Monad. Assets depend on the chain: ETH/WETH arrive as WETH or ETH where the chain has canonical WETH, USDG arrives as native USDC where the chain has it (Avalanche, HyperEVM, Monad: USDG → USDC only; BNB Chain, zkSync Era: ETH/WETH only); source `PARTNER_DESTINATIONS` in `packages/chain/src/across.ts` |
| Chainlink CCIP / Transporter | Message-verification network (DON + RMN) | minutes | Contracts verified on 4663 (C); not integrated |
| Stargate (LayerZero OFT) | Message-verification network (DVNs) | — | Not deployed for Robinhood Chain (no pool or OFT in Stargate's metadata) |
| LI.FI, 0x | Aggregators over the above | varies | Not integrated |
| Private bridge-out (Omega) | Spends an Omega privacy-pool note into the canonical withdrawal (`ShieldedBridgeAdapter` `0x37D727F72d4E989B7Bc7d89fA6eF58da04435BCC`) | ~6.4 days + L1 claim | Live 2026-12-17: the bridge message names the adapter, not the user's account; the Ethereum recipient, amount and timing stay public. Inbound stays a public deposit; nothing is private on both sides. |

## Privacy protocols on 4663

| Protocol | Evidence on 4663 | Omega status |
| --- | --- | --- |
| 0xbow Privacy Pools v2 — Entrypoint `0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3`, PoolVault `0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed` (+ Keystore, ASPRegistry) | C: EIP-1967 proxies with code; implementations `0xce641ed0…39ed` / `0x5f89cd5c…69c7` identical to Arbitrum One deployments (re-verified by lead 2026-12-14). NOT listed on 0xbow's official deployments page for 4663. | Not integrated: superseded by Omega's own privacy pools (deployed 2026-12-17) |
| 0xbow v1, Railgun, Tornado, Aztec | No code at published addresses | Not available |
| Omega privacy pools (ETH, USDG, quantum-auth ETH and USDG) | Deployed 2026-12-17, plan `0x2959e5ec…ddf077` (`contracts/deployments/4663/privacy.json`); PLONK on BN254 over the public Hermez ptau, no ceremony | Live: deposits, withdrawals, private sends, private bridge-out, relayer `relay.omegavault.tech`. Shielded swaps live since 2026-12-18. Amounts public |
