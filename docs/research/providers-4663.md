# Provider research for Robinhood Chain mainnet (4663), 2026-12-14

Scope: swap, bridge and private-route providers, WalletConnect, 0xbow and a second RPC for the indexer witness. Research only. No code was changed and nothing was signed or broadcast.

**Status update 2026-12-18 (the research below is the 2026-12-14 snapshot):** Across and Relay are integrated and Live
(Across from 4663 to 14 destinations, `packages/chain/src/across.ts`, with the 0.10% Omega fee through Omega's Across
wrapper; Relay with no Omega fee until the Relay fee wrapper is deployed). WalletConnect (Reown) is live in the web app
since 2026-12-18. The 0xbow question is superseded: Omega runs its own privacy pools on 4663 (live 2026-12-17), so
0xbow is not integrated.

## Method

- **Official source (D):** provider docs, provider APIs, or the provider's official GitHub deployment list. URLs are
  given per row.
- **On-chain (C):** read-only `eth_getCode`, `eth_getStorageAt` (EIP-1967 implementation slot) and `eth_call` against
  `https://rpc.mainnet.chain.robinhood.com`, using viem 2.58.13. Results are quoted exactly as returned on
  2026-12-14. A non-empty code result alone is not treated as proof. Each verified row also has a view call that
  returns a chain-specific value (chain id, eid, domain, onRamp, version string), or a byte diff against the same
  contract on Arbitrum One.
- **Byte diff:** where a contract has the same address on Arbitrum One (`https://arb1.arbitrum.io/rpc`), the two
  runtime codes were compared. "Immutables only" means the code has the same length and differs only in embedded
  constants: chain id `0x1237` (= 4663), WETH `0x0Bd7…AD73`, the Uniswap factory, and EIP-712 domain separators.
- **API probes:** unauthenticated GET or quote requests (`/quote`, `/suggested-fees`, `/prices`, `/routes`) using the
  dead address `0x…dEaD` as the user. A quote creates no order and no transaction.
- Status labels: **Verified** (D and C both hold), **Deployed, not officially listed** (C holds, D does not),
  **Announced, not verified** (D or press only), **Not available**.
- No API key is recorded in this file. The Hyperlane registry YAML for this chain contains a block-explorer key. It
  was deliberately left out here.

Reference block for RPC comparisons: official RPC `finalized` = **138,089,901** (`0x83b15ad`), hash
`0x98982658ce1bcbed6870eee61fe17e8e315e7e8fbda4a784458717e413cb38af`. Genesis+1 block hash
`0x9aa0490ae173e16a453c8afe2ad51b29fb30949537d0905919d259a43e0b4145`.

---

## 1. Bridges

| Name | Status | Addresses on 4663 → verification call → result | Official source | API / credentials / cost |
| --- | --- | --- | --- | --- |
| **Across** (intent, relayer fronts funds) | **Verified** | SpokePool `0xD29C85F15DF544bA632C9E25829fd29d767d7978` (EIP-1967 proxy, impl `0x1771c470d41b8c39338450c380bf2c080a2cedd8`). `chainId()` → `4663`. `wrappedNativeToken()` → `0x0Bd7D308…AD73` (WETH). `crossDomainAdmin()` → `0xc186fA914353c44b2E33eBE05f21846F1048bEda` (Across HubPool on Ethereum). `numberOfDeposits()` → `640962`. Also listed: SpokePoolPeriphery `0x4E9eF0a5fe749079Dd11e68AAd5d75FCcfaAf9Af`, SP1Helios `0x9b4A302A548c7e313c2b74C461db7b84d3074A84`. The HubPool uses `Universal_Adapter_4663` `0xbc5E82035e2C8d4B335Ccb751D6BF47e44Dec678` on L1. | GitHub `across-protocol/contracts` `broadcast/deployed-addresses.json` → `chains/4663` (same SpokePool); Robinhood docs `https://docs.robinhood.com/chain/bridging` (Across listed); API `https://app.across.to/api/available-routes?originChainId=4663` → 37 routes (USDG→USDC, WETH/ETH→Ethereum and 15 other chains) | Public API, no key needed. An integrator id is recommended (free, on request). Live `suggested-fees` for 0.1 WETH 4663→1: total relay fee ≈ 0.12% (capital 0.0905% + gas 0.0296%), LP fee 0, `estimatedFillTimeSec` 7. Max deposit ≈ 15.56 WETH. |
| **Relay** (intent, solver) | **Verified** | From `api.relay.link/chains`: erc20Router v3.2 `0x0729e2a4716d9f7dd17858d5d504426d228697f7` (code 7185 B, **byte-identical** to Arbitrum One). approvalProxy v3.2 `0x5567954cd026cebfe486062cb75848e0f1c12e58` (immutables only vs Arbitrum; `owner()` → `0x463cB782c8dd0a1887b77336DfF74D60F006F56E`). v3 router `0xb92fe925…ff4f` and v3 approvalProxy `0xccc88a9d…15be` have code. Deposit target returned by a live `/quote` (ETH 4663→1): `0x4cd00e387622c35bddb9b4c962c136462338bc31` (Relay depository; `owner()` → `0xF61A305199fa1135d76FFaB3752D42F55cBd775A`, `allocator()` → `0x63C1d3E9C646184529C5694630a01C00dF171b56`). `relayReceiver` is empty for this chain. | `https://api.relay.link/chains` (id 4663, `depositEnabled: true`, `tokenSupport: All`); `https://relay.link/bridge/robinhood`; Robinhood bridging docs | Public API, keyless with rate limits. Higher limits need an API key on request. Quote: 0.1 ETH → 0.09987 ETH, `timeEstimate` 4 s. Optional app fees. |
| **Chainlink CCIP** (DON + RMN; Transporter UI) | **Verified** | Router `0x06fC836cf9839B1cd891C440A0a45242DA6Ae1c9`: `typeAndVersion()` → `"Router 1.2.0"`, `getWrappedNative()` → WETH `0x0Bd7…AD73`, `isChainSupported(5009297550715157269 /*Ethereum*/)` → `true`, `getOnRamp(5009297550715157269)` → `0xE86CeddDAEfa1999AaE234C056B51877BFfBD73f`. That OnRamp's `typeAndVersion()` → `"OnRamp 2.0.0"`. TokenAdminRegistry `0x1912C3cFafE8A76A32a92861d815aC2837F237Ca` → `"TokenAdminRegistry 1.5.0"`. RMN `0xe8464c353210Cc398A45dB2454FBc5BCd25fFf20` → `"ARMProxy 1.0.0"`. LINK `0x492641F648a4986844848E0beFE66D14817bCE34`: `symbol()` → `"LINK"`. Chain selector `6180753054346818345`. | `https://docs.chain.link/ccip/directory/mainnet/chain/robinhood-mainnet`: 12 lanes (0G, Arbitrum One, Arc, Avalanche, Base, Bittensor EVM, BNB, Ethereum, HyperEVM, Monad, Polygon on OnRamp 2.0.0; Solana on 1.6.0), 21 tokens; Robinhood docs list Transporter `https://app.transporter.io/?to=robinhood` | No API key. Fees are paid on-chain in LINK, WETH or native ETH (`Router.getFee`). Only tokens registered in the directory can be moved. Delivery takes minutes (source finality). |
| **deBridge (DLN)** (intent / market maker) | **Verified** | DlnSource `0xeF4fB24aD0916217251F553c0596F8Edc630EB66` (proxy, impl `0x5cd55233…903d`): `getChainId()` → `4663`. DlnDestination `0xE7351Fd770A37282b91D153Ee690B63579D6dd7f` (impl `0x223e1c3c…7644`): `getChainId()` → `4663`. DeBridgeGate `0x43dE2d77BF8027e25dBD179B491e8d64f38398aA`: `getChainId()` → `4663`. CrosschainForwarder `0x663DC15D3C1aC63ff12E45Ab68FeA3F0a883C251` has code (proxy). | `https://dln.debridge.finance/v1.0/supported-chains-info` lists `{"chainId":4663,"chainName":"Robinhood"}`. Not listed on Robinhood's bridging page. | Public API, keyless. Live `create-tx` quote 0.1 ETH 4663→1: output 0.09921 ETH, `fixFee` = 0.001 ETH (flat, paid on 4663) plus a percentage fee. That is expensive for small amounts. |
| **LayerZero v2 endpoint** | **Verified (messaging layer only)** | EndpointV2 `0x6f475642a6e85809b1c36fa62763669b1b48dd5b`: `eid()` → `30416`. Endpoint v1 `0xb6319cc6c8c27a8f5daf0dd3df91ea35c4720dd7`: `getChainId()` → `416`. SendUln302 `0xc39161c7…2de7`: `version()` → `[3,0,2]`. Executor `0x4208d6e2…0a0b`: `endpoint()` → `0x6F475642…DD5B`. | `https://metadata.layerzero-api.com/v1/metadata/deployments` → `robinhood-mainnet` (`chainStatus: ACTIVE`, eid 30416). DVNs listed include LayerZero Labs, Nethermind, Horizen, Paxos, Canary, Blockaid. | Permissionless. Useful only through a specific OFT (for example a token issuer's own). Per-message fees are on-chain. |
| **Stargate** (LayerZero OFT/pools) | **Announced, not verified** | No Stargate pool or OFT for 4663 is in Stargate's official metadata, so there is nothing to call. The LayerZero metadata lists 0 tokens for `robinhood-mainnet`. | Robinhood bridging docs name "LayerZero OFT / Stargate" (`https://stargate.finance`). `https://mainnet.stargate-api.com/v1/metadata?version=v2` has **no** `robinhood` entry. Stargate's contract-docs URL returns 404. `stargate.finance/api` returns 403 to scripts. | Not usable today. |
| **Hyperlane** | **Verified (messaging layer only)** | Mailbox `0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7` (proxy, impl `0x3a464f74…775e`): `localDomain()` → `4663`, `VERSION()` → `3`, `nonce()` → `15711` messages dispatched. Also: IGP `0x3862A9B1aCd89245a59002C2a08658EC1d5690E3`, MerkleTreeHook `0xF16E63B42Df7f2676B373979120BBf7e6298F473`, ValidatorAnnounce `0x2D374F85AE2B80147CffEb34d294ce02d1afd4D8`. | `hyperlane-xyz/hyperlane-registry` `chains/robinhood/{metadata,addresses}.yaml` (deployer: Abacus Works, domainId 4663). Not on Robinhood's bridging page. | Permissionless. Token moves need a Warp Route per token. None was assessed here. |
| **LI.FI** (aggregator over bridges and DEXs) | **Verified** | Diamond for 4663, as LI.FI's API gives it: `0xB477751B76CF82d00a686A1232f5fCD772414Af3`. `facetAddresses()` → 20 facets. `owner()` → `0x6E9Beb6997dAE04122f1f8f8980f3dc8225443F3`. Permit2Proxy `0x60f93734a7555ab6dAa272afA0C5FedFc4062fba` (8037 B). **Warning:** LI.FI's usual diamond address `0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE` also has code on 4663, but it is 837 B and differs from Arbitrum's 5176 B. `facetAddresses()` reverts. It is not LI.FI's listed contract for this chain: never use it. | `https://li.quest/v1/chains` (id 4663, key `out`, `diamondAddress` above). `https://li.quest/v1/tools?chains=4663` → bridges: across, relaydepository, symbiosis, glacis, lifiIntents, paxos, smartDeposits, layerswap; exchanges: paraswap, 1inch, kyberswap, openocean, sushiswap, bitget, fly, nordstern, rialto, lifiIntentsDex, smartDeposits. Robinhood bridging docs list LI.FI. | Keyless with rate limits. A free API key raises limits. A live quote routed through `layerswap` and added a `feeCollection` step (integrator/LI.FI fee). That adds a party compared with calling Across or Relay directly. |
| **Socket / Bungee** | **Not available** | Socket Gateway at its usual address `0x3a23F943181408EAC424116Af7b7790c94Cb97a5`: `eth_getCode` → empty. | The Bungee public API returns `410 Gone` ("migrate to Socket V3"). No official page lists 4663. A third-party DApp-store listing is not evidence. | — |
| **Arbitrum canonical** | Handled elsewhere | See `packages/chain/src/canonicalBridge.ts` and `docs/chain-support-matrix.md`. | `https://docs.robinhood.com/chain/protocol-contracts` | Trustless. Withdrawal takes about 6.4 days plus an L1 claim. |
| **Robinhood's own bridge** | **None beyond canonical** | Robinhood's bridging page links the Arbitrum portal (`portal.arbitrum.io/bridge?destinationChain=robinhood-chain`). Its protocol-contracts page lists only the Orbit rollup and token-bridge contracts. No separate Robinhood bridge contract exists. | `https://docs.robinhood.com/chain/bridging`, `/protocol-contracts` | — |

## 2. Swap aggregators and DEXs

The Uniswap v3 and v4 rows in `docs/chain-support-matrix.md` already have D and C evidence. Re-checked today:
v4 PoolManager `0x8366a39c…0951` `owner()` → `0x2BAD8182C09F50c8318d769245beA52C32Be46CD`. StateView `0xf3334192…673b`
`poolManager()` → `0x8366a39C…0951`. Universal Router `0x88767899…0904` has code (24546 B). v3 Factory `owner()` →
`0x05C420bC4823e039AA4dA645eDde743486dAAA25`.

| Name | Status | Addresses → verification → result | Official source | API / credentials / cost |
| --- | --- | --- | --- | --- |
| **Uniswap v3 / v4** (direct) | **Verified** (already integrated: v3) | See above and the chain support matrix. | Robinhood docs; `developers.uniswap.org/docs/protocols/v3/deployments/v3-robinhood-chain-deployments` | None. On-chain only. |
| **KyberSwap Aggregator** | **Verified** | MetaAggregationRouterV2 `0x6131B5fae19EA4f9D964eAc0408E4408b66337b5` has code (13,724 B; Arbitrum's is 18,652 B, a different build). The live API returned `routerAddress` = this address. The quote for 0.001 ETH→USDG went through Uniswap v3 pool `0x52e65b17…71ca`, and the alternative it considered was a "metric-propamm" pool `0x0a76d9bf…f10b` (code 20,024 B). | `https://docs.kyberswap.com/getting-started/supported-exchanges-and-networks` (slug `robinhood`, id 4663). Live `GET aggregator-api.kyberswap.com/robinhood/api/v1/routes` → `code 0`. | Keyless. An `x-client-id` header is recommended. |
| **ParaSwap / Velora** | **Verified** | AugustusV6.2 `0x6a000f20005980200259b80c5102003040001068` (24,562 B; same length as Arbitrum, differs in **immutables only**: WETH and the Uniswap v3 factory). The live API returned `contractAddress` and `tokenTransferProxy` = this address. Best route: Uniswap v3 via SwapRouter02 `0xcaf681a6…5cb2`. | `GET api.paraswap.io/prices?network=4663` → `"network":4663`, `"version":"6.2"` | Keyless for quotes. The response shows `partnerFee 0.01` / `partner "anon"`, so set `partner` and fee parameters explicitly. |
| **CoW Protocol** (batch auction, solver-settled) | **Verified** | GPv2Settlement `0x9008D19f58AAbD9eD0D60971565AA8510560ab41`: `domainSeparator()` → `0x83b64803…e29c`. The code differs from Arbitrum **only** in that 32-byte domain separator. Vault relayer `0xC92E8bdf79f0507f65a392b0ab4667716BFE0110` is **byte-identical** to Arbitrum's. | `https://docs.cow.fi/cow-protocol/reference/contracts/core` lists "Robinhood" (explorer robin.etherscan.io). `api.cow.fi/robinhood/api/v1/version` → `v2.391.1`. `…/token/WETH/native_price` → `{"price":1.0}`. An unknown network slug returns 404, so the endpoint is real. | Keyless order book API. Solvers pay gas, and their fee is netted from the order. Off-chain signed orders (EIP-712). |
| **0x (Swap / Gasless / Cross-chain)** | **Verified** | AllowanceHolder (Cancun) `0x0000000000001fF3684f28c67538d4D072C22734`: **byte-identical** to Arbitrum's. Deployer/registry `0x00000000000004533Fe15556B1E086BB1A72cEae`: `ownerOf(2)` → current taker Settler `0x32ea82c2B03Cb072afD67Af9041822c9caA922a8` (24,111 B). | `https://docs.0x.org/docs/introduction/supported-chains`: "Robinhood \| 4663 \| ✅ \| ✅" (Swap, Gasless). The Cross-Chain API lists Across, Relay and OFT. Robinhood docs list 0x. | **API key required** (`dashboard.0x.org`; free tier, paid plans above it). The Settler address rotates: always read it from the registry or API, never hard-code it. |
| **1inch (Swap v6, Fusion, Fusion+)** | **Verified** | AggregationRouterV6 `0x111111125421cA6dc452d289314280a0f8842A65` has code (24,574 B on 4663 vs 24,294 B on Arbitrum, so a separate build). No chain-specific view was proven. | `https://help.1inch.com/en/articles/16799830-robinhood-chain-on-1inch-what-s-supported-today` (Swap API v6 and Fusion for standard ERC-20s; Fusion+ cross-chain; no cross-chain gasless); `business.1inch.com/chains/robinhood` | **API key required** (Business Portal). Integrator fees need a paid plan. |
| **Odos** | **Not available** | Router v2 `0xCf5540fF…2559` and v3 `0x0D05a7D3…0D05`: `eth_getCode` → empty. | No official listing found. `api.odos.xyz/info/chains` returned HTTP 530 at test time. | — |
| **Native DEXs / other** | Seen in routing, not assessed | SushiSwap, OpenOcean, Bitget, Fly, Nordstern and Rialto appear in LI.FI's exchange list for 4663. A "metric-propamm" pool appears in Kyber routes. None was verified individually. | `li.quest/v1/tools?chains=4663` | — |

## 3. Private and protected routes

### Sequencer facts and what they imply

- Official: "Robinhood Chain utilizes a first-come, first-served sequencing model … no transaction can bypass others
  by paying higher fees" (`https://docs.robinhood.com/chain/`). The docs do not mention Timeboost, MEV, a mempool or
  private transactions, and no Robinhood document says Timeboost is enabled.
- There is **no public mempool**. A transaction goes from the RPC endpoint it is submitted to, straight to the single
  sequencer. The sequencer orders it on arrival and publishes it on the sequencer feed within milliseconds.
- What this means for OMEGA:
  1. **Classic sandwiching** (insert before the victim by paying more gas) does not work through fees. Ordering is
     a **latency race**, not a fee auction.
  2. **The RPC endpoint you submit to is the privacy boundary.** It sees the signed transaction before the sequencer
     does. A malicious or compromised RPC operator with a lower-latency path could front-run. A "private RPC" product
     only matters as a choice of trusted operator, not as a way to avoid a mempool.
  3. **Back-running and arbitrage remain possible.** Anyone who reads the feed can react immediately after your
     transaction.
  4. **The sequencer is one centralized operator.** It can censor or delay. The forced-inclusion escape hatch is the
     L1 Delayed Inbox. Its delay window comes from `SequencerInbox.maxTimeVariation()` and was not read for this
     note.
  5. Practical protections: tight `amountOutMinimum` and deadline (already the DEX policy), submitting to the official
     RPC (operated by the same party as the sequencer), and intent or batch venues (CoW batch auctions, 1inch Fusion)
     where execution is solver-settled. OMEGA should **not** advertise "MEV protection".
- Third-party "MEV RPC" or sequencer-feed vendors (BlockRazor, rpcfast and others) exist but publish no Robinhood
  commitment. Not assessed.

| Name | Status | Evidence | Notes |
| --- | --- | --- | --- |
| **Private mempool / MEV-protected RPC** (Flashbots-style) | **Not available / not applicable** | No official offering. The FCFS model with no public mempool makes it moot (see above). | Use official RPC submission plus slippage limits. |
| **0xbow Privacy Pools v2** | **Deployed, not officially listed** | On 4663, all v2 core contracts from 0xbow's deployment page have code at the documented addresses: Entrypoint `0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3` (impl `0xce641ed0…39ed`), PoolVault `0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed` (impl `0x5f89cd5c…69c7`), Keystore `0x6E463391c79b7e1A88eF26E0B023f9A6C9938a71` (impl `0x7b915008…5f04`), ASPRegistry `0x259C0BEa1d783c202509BD3b2688d23b8AEf58B0` (impl `0x04699131…4ec7`), AccessRouter `0x40a6bC29…5160`, PrivacyPoolRelay `0x01a8Fa4d…A461`, RelaySwaps `0xd0395c08…60a8`. **Conflict:** `https://docs.privacypools.com/deployments` lists only Ethereum, BNB Chain, Citrea and Sepolia, and says RelaySwaps is on "mainnet and BNB Chain only". Bankless (2026-10-21, `bankless.com/read/news/privacy-pools-v2-goes-live-with-bigger-feature-suite`), citing the @0xprivacypools X post, says v2 is "live … across seven networks … and Robinhood Chain". The documented ASP host `api-v2.0xbow.io` returned 404 on every path tried. | Not integrated. There is a press claim of support, but official docs still omit 4663. ASP and relayer coverage of 4663, audits, ceremony keys and upgrade admin are still unconfirmed. Ask 0xbow directly. |
| **0xbow v1** | Not available | Entrypoint `0x6818809E…6b46`: no code. | — |
| **Railgun** | **Not available** | Railgun proxy `0xFA7093CDD9EE6932B4eb2c9e1cde7CE00B1FA4b9` and RelayAdapt `0x5aD95C53…97aA`: `eth_getCode` → empty. No official listing. | — |
| **Tornado Cash** | Not available | `0xA160cdAB…f291` (ETH 1 instance address): no code. | — |
| **Other "privacy" projects** (RAIL20, HoodedCash/HoodPrivate, Robin Hide) | **Announced, not verified** | Self-published READMEs or vendor marketing only. Implementations are private or unaudited. | Do not integrate. Never present them as private routes. |

## 4. WalletConnect / Reown

| Item | Status | Evidence |
| --- | --- | --- |
| Chain definition `eip155:4663` | **Available** | viem 2.58.13 (latest on npm, the version in this repo) exports `robinhood` (id 4663) from `viem/chains`. `@reown/appkit@2.0.0` `networks` does `export * from 'viem/chains'`, so `import { robinhood } from '@reown/appkit/networks'` works. Custom networks are also supported (`https://docs.reown.com/appkit/networks/custom-networks`). |
| viem default RPCs | **Caveat** | viem's `robinhood` lists `https://rpc.ordofi.network` as its second RPC. The host **does not resolve** (curl exit 6). Override `rpcUrls`, or pass `customRpcUrls` in AppKit. |
| WalletConnect protocol | Chain-agnostic for EVM | Pairing works for any `eip155:*` chain. The **wallet** must accept `eip155:4663` in the session namespaces, and wallet support varies. Robinhood's docs do not mention WalletConnect. |
| Requirement | **Project id** (founder) | Create one at `dashboard.reown.com`. The free tier needs an account and allow-listed origins for web, extension and mobile. Reown's hosted Blockchain API (`rpc.walletconnect.org`) coverage of 4663 was **not verified**: it needs a project id. OMEGA should keep its own RPC for 4663 anyway. |

## 5. Second RPC providers (indexer witness)

Test: `eth_chainId`; `eth_getBlockByNumber(0x83b15ad)` compared with the official hash; `finalized` tag;
`web3_clientVersion`; and `eth_getLogs` over 1,000 blocks on the Across SpokePool (official result: 5 logs).

| Provider | Endpoint (no key) | chainId | Hash @138,089,901 | `finalized` | Client | getLogs | Listed in Robinhood docs | Credentials / cost |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Official | `rpc.mainnet.chain.robinhood.com` | 0x1237 | reference | 138,089,901 | nitro v3.13.0-rc.9 | 5 logs | yes | Free, rate-limited, "not for production" |
| **Pinax** | `robinhood.rpc.pinax.network` | 0x1237 | **MATCH** | 138,089,901 | nitro v3.13.0 (release build) | **5 logs** (1,000 blocks OK) | yes | Keyless today. Production terms unknown. |
| **Daybreak** | `robinhood.daybreak-rpc.network` | 0x1237 | **MATCH** | 138,089,901 | nitro v3.11.2 (different version, so a separate node) | **5 logs** | no (chainlist only) | Keyless. Unknown operator terms. |
| **PublicNode (Allnodes)** | `robinhood-rpc.publicnode.com` | 0x1237 | **MATCH** | 138,089,901 | nitro "vlocal…-modified" (own build) | refused: "Archive requests require a personal token", even for recent ranges | no (chainlist) | A free personal token from allnodes.com/publicnode is needed for logs |
| **dRPC** | `robinhood.drpc.org` | 0x1237 | **MATCH** | 138,089,901 | "Geth/v10.0.0/drpc" (load balancer; the upstream is not disclosed and could include the official RPC) | free plan: max 100 blocks per call (a 100-block recent range worked: 3,507 logs) | testnet page only | Free tier; paid plans for larger ranges. Independence is **not provable**. |
| **Alchemy** | `robinhood-mainnet.g.alchemy.com/v2/{KEY}` | — | not tested (HTTP 401 without key) | — | — | — | **yes ("recommended")** | Account and key; free tier available |
| QuickNode, Chainstack, Blockdaemon, Validation Cloud, GlobalStake | per-account endpoints | — | not tested (need account) | — | — | — | yes | Account and key |
| OnFinality | `robinhood.api.onfinality.io/public` | 0x1237 | rate-limited (−32029) | — | — | — | no | Key for real use |
| BlockReq / BlockVectra | public URLs | 0x1237 | refused (public window is last 1,024 blocks / "state window") | BlockVectra: refused | — | — | no | Key |
| Ankr | `rpc.ankr.com/robinhood` | error −32052 "API key is not allowed to access blockchain" | — | — | — | — | no | Not available keyless |
| BlockPI, 1RPC, Tenderly | — | errors / unknown network | — | — | — | — | no | Not available |

The witness should be run by a different operator than the primary, and should support `finalized` and multi-page
`eth_getLogs`. Pinax and Daybreak meet both conditions today without a key. Pinax is also named in Robinhood's own
docs. PublicNode needs a free token for logs. dRPC is a proxy whose upstreams are unknown, so it is not a valid
independent witness.

---

## Recommendations: what OMEGA should integrate first

1. **Indexer witness, now:** set `INDEXER_WITNESS_RPC_URL` to **Pinax** (keyless, listed in Robinhood docs,
   matches hashes, full `getLogs`). Plan a move to **Alchemy** (docs-recommended; founder creates the key) as
   primary or witness for production. Keep the official RPC as one of the two. Do not use dRPC as the witness.
2. **First partner bridge: Across.** It has the strongest evidence: official GitHub deployment list plus chain id,
   WETH and HubPool reads plus 640k deposits. Its API is keyless, fills take about 7 s, fees are about 0.12% on 0.1
   ETH, and the SpokePool calldata (`depositV3`) is small and reviewable. **Second: Relay.** Its router is
   byte-identical to Arbitrum's and its API is keyless, but the deposit target comes from the API, so pin
   `0x4cd00e38…bc31` and alert on change. **Third: CCIP**, only for tokens listed in the CCIP directory (21 tokens; the token list was not reviewed here),
   reading the router and onRamp on-chain. **Defer** deBridge (high flat fee), LI.FI (extra fee step and moving
   facets), Hyperlane and LayerZero (need per-token routes). Stargate and Socket are not available.
3. **Swaps:** keep **Uniswap v3 direct**, and add **v4** through the verified Quoter and StateView. For a second
   price source with no credentials, **ParaSwap (Augustus v6.2)** and **KyberSwap** both return live 4663 routes.
   Use them for quote comparison first, and for execution only after a calldata review. **CoW** is the best fit for a
   "protected" swap mode (batch auction, solver-paid gas, keyless API). Note the cached-domain-separator caveat in
   CoW's docs. 0x and 1inch need founder API keys.
4. **Privacy:** nothing to integrate from 0xbow: its official docs still omit 4663 even though the code
   is deployed and the press claims a launch. Ask 0xbow to confirm, and get ASP and relayer coverage for 4663, audits
   and the upgrade admin. Railgun and Tornado are absent. Never label a bridge or RPC as "private".
5. **WalletConnect:** the founder creates a Reown project id. Engineering uses
   `robinhood` from `@reown/appkit/networks` with `rpcUrls` overridden, because viem's `rpc.ordofi.network` is dead.

### Summary of findings
- Providers: Across, Relay, CCIP, deBridge, KyberSwap, ParaSwap, CoW, 0x, 1inch and LI.FI are verified on 4663.
  Stargate, Socket and Odos are not. Credentials are needed only for 0x, 1inch and Alchemy (optional for the rest).
- 0xbow: the Bankless/X claim (2026-10-21) and the full v2 contract set on 4663, set against the official docs
  omission.
- Independent RPC witness: candidate witnesses verified (Pinax, Daybreak; PublicNode with
  token).
