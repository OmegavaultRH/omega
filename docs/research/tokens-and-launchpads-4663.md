# Tokens, launchpads and token risk on Robinhood Chain mainnet (4663), 2026-12-14

Scope: let OMEGA users swap any token on 4663, including tokens that have just launched on **Pons**, and warn them
about risky tokens. Research only. No code was changed and nothing was signed or broadcast. All on-chain checks are
read-only `eth_getCode`, `eth_getStorageAt`, `eth_call`, `eth_simulateV1` and `eth_getLogs`, using viem 2.58.13 against
`https://rpc.mainnet.chain.robinhood.com` (official) or `https://robinhood.rpc.pinax.network` (Pinax). Every simulated
trade used the synthetic address `0x…0c0de1` with an overridden ETH balance. Event counts are totals only. No user
address is recorded.

Method and status labels follow `docs/research/providers-4663.md`: **Verified** = official source (D) and on-chain
check (C) agree; **Deployed, third-party listed** = C holds and the address comes only from an indexer's docs
(Mobula, Bitquery); **Listed, inactive** = code exists but no recent activity.

Reference: block ≈ **138,190,000** (2026-12-14 ~22:15 UTC). Measured block rate: **9.25 blocks/s** (1,000,000 blocks
in 30h 01m), so in this note **24h ≈ 800,000 blocks** and **7d ≈ 5,600,000 blocks**.

---

## 1. Pons ("pons" is correct; also written "Pons Family", "PONS")

### 1.1 What it is

| Item | Finding | Source |
| --- | --- | --- |
| Product | Permissionless memecoin launchpad on Robinhood Chain, run by **Pons Labs LLC** (docs hosted at `pons-labs-llc.mintlify.site`). No official link with Robinhood Markets. | `https://docs.ponsfamily.com/introduction`; Decrypt explainer |
| App | `https://ponsfamily.com` (redirects to `/launchpad`) | HTTP 200 on 2026-12-14 |
| Docs | `https://docs.ponsfamily.com` (index: `/llms.txt`, 40 pages, including full developer docs for v1, v2 and v3) | fetched 2026-12-14 |
| API | **None.** The docs and Bitquery both state that Pons publishes no API. Integrators read the factory, curves and hook directly. | `docs.bitquery.io/docs/blockchain/robinhood/pons-api/` |
| Audit | **None published.** Pons's own risk page says "No audit report has been published. Treat the contracts as unaudited." | `/protocol/risks.md` |
| Token | PONS `0x39dBED3a2bd333467115dE45665cC57F813C4571` (a v1 token; PONS/WETH Uniswap v3 1% pool `0x10CC6BD38112cAc182db90B6a71d8Bb5939526bA`) | `/developers/contracts.md` + C |

Pons has had **three generations**, and **two are launching today**. An integration must handle all of them:

| Generation | How a token trades before "graduation" | Graduation | Launching? (C: launch events, last 24h / 7d) |
| --- | --- | --- | --- |
| **v1** (Jul–Aug 2026; 3 factories) | No curve. Whole supply is put into a single-sided **Uniswap v3** position (WETH pair, 1% fee, tick spacing 200), locked in a Pons locker. | A **label only**: `graduationStatus(token)` compares the locked position's WETH value to 4.2 ETH. Nothing moves. It can turn false again. | Legacy and v1 factories off since 2026-08-12 (0 / 0). The v1 proxy factory is documented as launching (1,144 launches) but emitted **0 / 0** `TokenLaunched` logs. |
| **v2** (since 2026-08) | A **bonding-curve contract per token** (constant product with a 1.68 ETH virtual reserve). | When the curve sells out (4.2 ETH raised for ETH launches; per-asset thresholds, e.g. 8,090 USDG): (1) sweep, (2) a **Uniswap v4** pool with the Pons hook, LP fee 0, tick spacing 200, full-range position **permanently locked**. | **344 / 2,869** launches; **3 / 22** graduations (`PoolGraduated`) |
| **v3** (newest) | No curve. Each launch creates its own **Uniswap v4** pool with the Pons v3 hook. The whole supply goes in as one single-sided position from the opening price upward, permanently locked. Tradeable on v4 from the first block. | None ("v3 eliminates the bonding curve and graduation process entirely") | **556 / 2,081** launches (`TokenLaunchedInstant`) |

Note: the docs' v2 contracts page still says "All new launches land here", while the v3 pages say v3 is live. On
chain, **both v2 and v3 factories are launching** (v3 more). Pons's market share figures in the press
(">50%", "58%") are unverified and are not repeated here.

### 1.2 Contracts (all on 4663)

Verification call for every row: `eth_getCode` (size in bytes), `eth_getStorageAt(EIP-1967 impl slot)`, `owner()`.
Owner `0x263e…19Dd` is the 2-of-3 Safe that the Pons admin-powers page names.

| Role | Address | C result | D |
| --- | --- | --- | --- |
| **v3 launch factory** (proxy, use this) | `0x134216dE473810945cD63d6c874e7a5c42E64ced` | 130 B proxy → impl `0xeac1ebbac47a044efcfd82bd337c0e23ad59d7a0` (matches docs); `owner()` → `0x263ed295dAFaE1d9AAdD6E56c4B6F9f38eE019Dd`; `defaultHook()` → `0xB496…65Cc`; `launchFee()` → 0.0005 ETH; `getLaunchConfig(0)` → supply 1e27, poolFee 0, tickSpacing 200, openingTick −202,000, enabled | `/v3/contracts.md`. Upgrades are timelocked: 8 h delay, 3-day execution window. |
| v3 meme hook | `0xB496109611aAFb4F4B3792fff19F7bc80e5D65Cc` | 26,019 B; `poolManager()` → v4 PoolManager; `factory()` → v3 factory; `owner()` → Safe. Address permission bits: beforeInitialize, afterAddLiquidity, afterRemoveLiquidity, beforeSwap, afterSwap, beforeSwapReturnDelta, afterSwapReturnDelta | `/v3/contracts.md` |
| v3 launch locker | `0xa147624fD91Da5586ED01506ddF598888e7a4631` | 1,607 B; `owner()` → Safe | same |
| v3 fee escrow | `0xBb7CfC31ce0f041D8C63C6A21d8C1076e29EE95C` | 4,599 B, not a proxy. Selectors from the bytecode: `credit(address)` payable (no caller check; the v3 meme hook calls it during sweeps), `creditToken(recipient, token, amount)`, `balanceOf`, `balanceOfToken(account, token)`, `claim()`, `claim(uint256)`, `claimTo(address,uint256)`, `claimToken…`, `claimTokenTo…`. Pays only `msg.sender`'s own credit, using a full-gas value call. | bytecode, 2026-12-15 |
| v3 other (deployer, graduation executor, buyback vault, sweep relay, TWAP guard) | `0x28d1…f199`, `0xF444…c03e`, `0x18CD…E980`, `0x6a01…Ca13`, `0x5197…f1fe` | not individually checked | same |
| **v2 launch factory** | `0x7eD598BcEf8bd9Edd8C97A195c6d13f40801EC7e` | 24,177 B, not a proxy. `owner()` **reverts** (docs say the Safe owns it). `launchFee()` → 0.0005 ETH; `launchConfigCount()` → 1; `maxCreatorTaxBps()` → 1000; `canLaunch(0x…c0de1)` → `true`; `getLaunchFeePolicy(token)` → `(0x31eA…2CDB, 3000, 5000, 100, 300)` (exactly as documented) | `/developers/contracts.md`; Bitquery says the name is `PonsV2LaunchFactory` (verified source on Blockscout) |
| v2 meme hook | `0xE5e702641Ea86F4ae6cC3cDaeD2B886f976Be044` | 15,167 B; `owner()` → Safe; `factory()` → v2 factory. Permission bits: beforeInitialize, afterSwap, afterSwapReturnDelta | same |
| v2 launch locker | `0x267444D099b10fB5Ed7c3Cc7B7c767AdcA574952` | 1,969 B; `owner()` → Safe | same |
| v2 launch-and-buy router | `0xe33E9E479dF8802cb0866d5d05258bEc4cF62948` | 4,416 B; `owner()` → Safe | same |
| v2 buyback vault / fee escrow / deployer / graduation executor / guard | `0x42df…219c`, `0xd3AF…Ac9e`, `0x3711…1A42`, `0xC781…9046`, `0xf569…6C6C` | 4,602 / 1,932 / 20,906 / 4,402 / 2,896 B | same |
| Older v2 stacks (launches off) | archived factory `0x7E1EAbd52Ae29598e6483F72dCf1a70b14284dB8`, legacy factory `0xD3C2280f23d813BE8F9A6B5452753efFF7799fd7` | 22,757 B (`owner()` → single wallet `0x0815…baAa`), 23,578 B (`owner()` → single wallet `0xFdDE…CC36`); 0 launches in 7 d | same. Their tokens still trade through their own hooks `0x8e99…a044`, `0x8E39…2044`. |
| v1 factory / legacy factory | `0xA5aAb3F0c6EeadF30Ef1D3Eb997108E976351feB` / `0x0c37a24F5D23A486FA692d1500881d698B1F77a4` | 24,353 B / 24,192 B, `owner()` → Safe; 0 launches in 7 d | `/developers/v1-tokens.md` (266,221 and 1,895 launches) |
| v1 proxy factory | `0xF4fC0CD27fC8EcF17E55eE4c3f7201897dF3eb75` | 130 B proxy → impl `0x02081d3dec43f816b145672cfc65029948d396ae`; `owner()` → single wallet `0xda4bCee76B29EFEc9697Fcf663601c2042043968` (upgradeable by one key) | same |
| v1 locker | `0x736D76699C26D0d966744cAe304C000d471f7F35` | 5,426 B; `owner()` → Safe | same |

Mobula's integration page still calls `0xA5aA…1feB` the "active factory". That is out of date: it has launched
nothing in 7 days, and Pons's own docs say it has been off since 2026-08-12.

### 1.3 Trading on a v2 curve (before graduation): functions, fees, slippage, events

Resolve the curve with `getLaunchedToken(token)` on the factory that launched it. The struct is
`(token, curve, deployer, creatorFeeRecipient, pairToken, graduationThreshold, poolFee, tickSpacing, creatorTaxBps,
buybackEnabled, phase, sweptQuote, sweptTokens, sweptAt, exists)`. `exists = false` means "try the other stacks".
`phase`: 0 curve, 1 swept, 2 v4 pool live, 3 rescued.

Curve ABI (docs `/developers/trading.md`, confirmed by calls below):

```
function buy(uint256 quoteIn, uint256 minTokensOut, address recipient) payable returns (uint256 tokensOut)
function sell(uint256 tokensIn, uint256 minQuoteOut, address recipient) returns (uint256 quoteOut)
function getReserves() view returns (uint256 quoteReserve, uint256 tokenReserve)   // includes virtual reserve
function sellableTokens() view returns (uint256)
function feeBps() view returns (uint256)            // 100 = 1%
function creatorTaxBps() view returns (uint256)     // 0..1000, fixed at launch
function currentSnipeTaxBps(address recipient) view returns (uint256)  // keyed on RECIPIENT; absent on archived stack
function readyToGraduate() view returns (bool)
function realQuoteReserve() view returns (uint256)
function graduationThreshold() view returns (uint256)
event CurveBuy(address indexed buyer, address indexed recipient, uint256 quoteIn, uint256 tokensOut, uint256 fee, uint256 tax)   // 0xec36bf57…
event CurveSell(address indexed seller, address indexed recipient, uint256 tokensIn, uint256 quoteOut, uint256 fee, uint256 tax) // 0x8113d738…
```

- ETH launch: `buy` with `msg.value == quoteIn`. ERC-20 pair: approve the curve, send no value. Selling: approve the
  curve for the launch token.
- **No quote function.** Pricing is plain constant product with fees outside the curve step. Buy: fees
  (1% + creator tax + snipe tax) come off the input. Sell: fees come off the output.
- Slippage: `minTokensOut` / `minQuoteOut`. A buy larger than what is left fills partially and refunds the rest
  (`CurveBuyRefunded`). `minTokensOut` therefore bounds the rate, not the quantity.
- Snipe tax: in the first 3 s of a launch, buys are taxed up to 99% total, then 6.18% at 1 s, 0.19% at 2 s, 0 from 3 s.
  The tax is keyed on the recipient. Sells are never snipe-taxed.
- When `readyToGraduate()` is true, `sell` reverts with `CurveGraduated` even before the pool exists. Gate the UI
  on `readyToGraduate()` and `phase`, not on `graduated`.
- Fees: 1% trading fee, plus an optional creator tax of at most 10% (fixed at launch). Launch fee 0.0005 ETH.

**Verified by simulation (official RPC, 2026-12-14)** on a v2 ETH launch about 11,400 blocks old (phase 0, creator
tax 0, snipe tax 0):

| Check | Call | Result |
| --- | --- | --- |
| Curve state | `getReserves()`, `sellableTokens()`, `reservedTokens()`, `graduationThreshold()` | `(1.680000000000001366 ETH, 999,999,999.99 tokens)`; sellable 714,285,714.29; reserved 285,714,285.71; threshold 4.2 ETH. Matches the documented 5/7 vs 2/7 split. |
| Token | `totalSupply()`, `owner()` | 1,000,000,000e18; `owner()` reverts (no owner, as documented: "v2 tokens are plain ERC-20 with no owner") |
| Buy quote vs chain | local formula vs `eth_call` `buy(0.001 ETH, 0, 0x…c0de1)` with a balance override | **588,938,661,146,109,376,981,774** both: **exact match** |
| Round trip | `eth_simulateV1`: buy → `approve(curve, max)` → `sell(tokensOut, 0, 0x…c0de1)` → `balanceOf` | all 4 calls `status 0x1`; `sell` returned **980,100,000,000,000 wei**, identical to the local sell formula. Round-trip cost **1.99%** (= 1% + 1%) |
| Buy logs | `traceTransfers: true` | ETH pseudo-transfer (`0xeeee…`), token `Transfer`, `CurveBuy` (`0xec36bf57`) |

So a third-party front-end **can** trade the curve: `buy`/`sell` are public, any recipient works, there is no
allowlist (`canLaunch(random)` is also `true`), and quoting is reproducible exactly. There is **no referral or
integrator-fee parameter** in the curve, the hook or the router. An OMEGA fee would have to be a separate, disclosed
transfer. (Bottom.fun, below, is the only launchpad seen with a `referrer` field.)

### 1.4 After graduation (v2) and v3 pools: Uniswap v4

- Pool key: `currency0/1` = sorted (`pairToken`, token), native ETH = `0x0` (always currency0); `fee = 0`;
  `tickSpacing = 200`; `hooks` = the hook of the token's own stack (v2 `0xE5e7…e044`; v3: read `hookOf(token)` on the
  v3 factory, today `0xB496…65Cc`). LP fee is 0. The hook takes 1% + creator tax through return deltas.
- **Quote through the v4 Quoter**, not from `slot0`, because only the Quoter includes the hook's cut.
- C, graduated v2 pool (an ANT-paired launch, phase 2): pool id `0x2db27e1f…1e32`, `StateView.getLiquidity` →
  1.2858e23. `quoteExactInputSingle` for 1 ANT returned **975,253,482,294,734,356,960,394** tokens on **both** v4
  Quoters: `0xe202BB8dd524eE9C5E679e5B5809f7A373a982Ef` (listed in Pons docs) and `0x8dc178ef…8f94` (listed in
  `docs/chain-support-matrix.md`). Both return `poolManager()` = `0x8366…0951`. **Two Quoter addresses exist.** Pin
  the one already in the chain-support matrix, and note that Pons documents the other.
- C, latest v3 launch (ETH pair): hook `launches(poolId)` → registered, `memecoinIsCurrency0 = false`, hookFeeBps 100,
  creatorTaxBps 0; liquidity **4.1100e22** (matches the docs' `L = supply × sqrt(price)` = 4.110e22). A 0.001 ETH buy
  quoted **585,720,832,536,824,900,426,058** tokens on both Quoters. `currentSnipeTaxBps(poolId, true)` → 0.
- v3 specifics: buys in the first 3 s pay the snipe tax (read `currentSnipeTaxBps(poolId, zeroForOne)` on the hook).
  Exact-output or exact-quote-in swaps that cannot fill completely **revert** rather than partially fill. Anyone may
  add liquidity (there is no `beforeAddLiquidity` gate). User swaps have no price-impact limit.
- Liquidity: v2 graduated and v3 positions sit in lockers that have **no release function**. They are not burned but
  are permanently locked in a contract. The docs state that the owner cannot withdraw them.
- After graduation, trades are `Swap` events on the PoolManager, filtered by pool id. The hook emits
  `HookFeeCollected` once per fee-paying swap.

### 1.5 Activity (C, counts only)

| Metric | 24h | 7d |
| --- | --- | --- |
| v2 `TokenLaunched` (factory `0x7eD5…`) | 344 | 2,869 |
| v2 `LaunchSwept` / `PoolGraduated` | 3 / 3 | 22 / 22 |
| v3 `TokenLaunchedInstant` (factory `0x1342…`, topic `0x842c5bda…f331`) | 556 | 2,081 |
| v1 factories `TokenLaunched` (all three) | 0 | 0 |
| `CurveBuy` / `CurveSell` (topic only, any emitter; Pinax) | 9,150 buys from 484 curves / 8,052 sells from 709 curves | — |
| v2 hook `HookFeeCollected` (≈ graduated-pool swaps) | 20,576 | — |
| v3 hook `HookFeeCollected` (≈ v3 pool swaps) | 68,711 | — |
| PONS v1 `graduationStatus(PONS)` on the legacy factory | `(363.25 ETH, 4.2 ETH, true)` | — |

The graduation rate is low: 22 of 2,869 v2 launches graduated in 7 days (≈0.8%). Most Pons tokens never leave the
curve. Pons warns that "an unrelated fork of these contracts … emits identical events", so the topic-only curve counts
are an upper bound. Production indexing must always filter by factory address and resolve curves from
`TokenLaunched`.

---

## 2. Other launchpads and DEXs on 4663

Addresses come from Mobula's launchpad almanac (`docs.mobula.io/almanac/robinhood-launchpads/*`) and Bitquery's
Robinhood docs. These are third-party indexer docs, not the projects' own. C = `eth_getCode` size, EIP-1967 slot,
and **logs emitted by that exact contract in the last 24h** (Pinax). Several launchpads emit trade events from
per-token contracts, so "0 factory logs" does not always mean "dead".

### 2.1 Launchpads

| Launchpad | Model (pre-graduation → after) | Key contract(s) | C: code / proxy / logs 24h | Status |
| --- | --- | --- | --- | --- |
| **Pons v3 / v2** | see §1 | `0x1342…4ced` / `0x7eD5…EC7e` | see §1 (1,132 / 440 factory logs) | **Verified**, most active |
| **Flap.sh** | bonding curve (per-token, with optional token tax) → DEX | router proxy `0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09` | 2,840 B proxy → impl `0x4136…18c6` / **1,904** | Deployed, third-party listed; very active. **Has per-token taxes**, so FoT checks are mandatory. |
| **Doppler Airlock** (Long.xyz, Bankr and other front-ends) | Uniswap v4 with a Doppler hook (dynamic fee) | Airlock `0xeb7c034704ef8dcd2d32324c1545f62fb4ad0862`; launcher `0x22e99278308b393ea1260859b181ad7e78f5eeed`; hook `0x4e3468951d49f2eea976ed0d6e75ffcb44a9a544` (`airlock()` → Airlock) | 5,695 B / **525**; hook: 509 v4 pools initialized in 24h | Deployed, third-party listed; very active |
| **pools.trade** (Uniswap Labs' own launchpad, Liquidity Launcher) | **plain Uniswap v4 pool from block one** (no hook; fee 2500 or as configured), or "Crowd" CCA auction → v4 | LiquidityLauncher `0x0000FffFBE8efE702c8703aE3477FF5dE3d319C0`; original `0x00004c4c…63e4d9`; UERC20 factory `0x000000e2…ad49b`; CCA factory `0x00000000…61963F8` | 4,127 B / 5; UERC20 2; CCA 2 | Verified by Uniswap blog (`blog.uniswap.org/pools-trade-a-new-way-to-launch-on-robinhood-chain`) + C; low current activity |
| **trench.today** | custom curve (factory = curve engine) | proxy `0x77dc6f6361b7b99456fc3761ce5b7dda80d83f9d` → impl `0xe6a3…7a43` | 758 B / 38 | Deployed, third-party listed |
| **Clanker** | instant Uniswap pool (100B supply) | `0xd3f2cc1731b7fd17f28798835c2e02f0a1839a94` | 12,070 B / 10 | Deployed, third-party listed |
| **Virtuals** | agent tokens | `0xd4ccbfa37e2f35611b3042e4096ad7a3459bd007` | proxy → `0x66fc…539d` / 9 | Deployed, third-party listed |
| Unidentified v4 launchpad hook | v4 with hook gating add/remove liquidity and `beforeSwap` | hook `0x2c668601193e4a081dd82604785e436aff6a2acc`, `factory()` → `0xC739229Dc490EE67f3472604f4ADdd57178489C6` | 23,315 B; 166 v4 pools in 24h | **Unknown operator.** Treat as unverified. |
| hood.fun | own curve (`Trade` events) → Uniswap v3 | launchpad `0x5fcc1df0dc020cf454e742e9a8ae2554c37a452c` | 20,518 B / 0 | Listed, inactive today |
| Bags.fm | per-token AMM (beacon proxies) | factory `0xe8cc4431adf8b5a847c113ef0c6af9043219cb37` (proxy) | 130 B / 0 | Listed, quiet |
| Klik | v4 + dynamic fee hook | factory `0x16cF6788…40dd7`, hook `0x745d7176…59583f3e0cc` | 22,343 B / 0 | Listed, inactive |
| Ape.store | single-sided Uniswap v3 | `0x6e4910ea5a04376032f6564da9a9e4e88b7a87c1` | 12,528 B / 0 | Listed, inactive |
| Bottom.fun | v4 hook curve (`CurveSwap` has a `referrer` field) | factory `0x1bed2687…12b18`, hook `0xd23c94bd…68cc` | 5,725 B / 0 | Listed, inactive |
| Bow.fun | v3 (Uniswap or PancakeSwap v3) | `0xc70e510e…eab79` | 16,318 B / 0 | Listed, inactive |
| DYOR.fun | v3 + accounting | proxy `0x80b42aed…32bf4` | 130 B / 0 | Listed, inactive |
| Printr | multi-chain curve | proxy `0xb7772629…43172` | 273 B / 0 | Listed, inactive |
| NoxaFun | v3 (stopped new launches on 2026-07-11 per press) | `0xd9ec2db5…6fccb` | 22,811 B / 0 | Inactive |
| RealFun | locked single-sided v3 1% | `0xa3A71925…fc5e8` | 19,098 B / 0 | Listed, inactive |
| RobinFun | own curve → pair | `0xd861cb5d…35e4d` | 25,062 B / 0 | Listed, inactive |
| LaunchHood | — | `0x62b33a03…61bcf` | 15,739 B / 0 | Listed, inactive |

Pre-graduation venues fall into three classes, and OMEGA needs one adapter per class:
(1) **plain Uniswap v3/v4 pools from launch** (Pons v1 and v3, pools.trade, Doppler, Clanker, Ape.store, RealFun):
the normal DEX path works if the router supports v4 hooks. (2) **Launchpad-owned curves** (Pons v2, Flap.sh,
trench.today, hood.fun, RobinFun, Printr, Bags): need a launchpad-specific adapter. (3) **v4 hook curves**
(Bottom.fun, Klik, unidentified hook): swappable through v4, but the hook decides fees and permissions.

### 2.2 DEXs / AMMs where tokens trade

| DEX | Contract | C | Activity / listing |
| --- | --- | --- | --- |
| **Uniswap v3** | Factory `0x1f7d7550b1b028f7571e69a784071f0205fd2efa` | D + C (chain-support matrix) | `PoolCreated`: **161 in 24h** (fee 100: 117, 500: 17, 3000: 3, 10000: 24), **1,096 in 7d**. Not counted all-time: Pinax free tier rate-limited and timed out (504/429). Pons v1 alone created ≈269k v3 pools (266,221 + 1,895 + 1,144 per Pons docs). |
| **Uniswap v4** | PoolManager `0x8366a39cc670b4001a1121b8f6a443a643e40951` | D + C | `Initialize`: **2,628 in 24h**, **17,011 in 7d**. 24h by hook: Pons v3 hook 557; Doppler hook 509; no hook 389 (fee 100/ts 1) and 210 (fee 10000/ts 200); unidentified hook `0x2c66…` 166. **Hookless pools with fees of 75–88%** (fee field 750000–883690) appear about 200 times a day: trap pools. |
| **Uniswap v2** | Factory `0x8bcEaA40B9AcdfAedF85AdF4FF01F5Ad6517937f` | C: 13,859 B; `allPairsLength()` → **165,173**; `feeTo()` set | Named in the Uniswap governance protocol-fee temp check (`gov.uniswap.org/t/temp-check-protocol-fee-expansion-robinhood-chain/26168`); GeckoTerminal `uniswap-v2-robinhood`. **Not in `docs/chain-support-matrix.md` yet.** |
| Ramses v3 | Factory `0xe0c4ceb92d08ca985bb70fe0a22feb121a9854a8` | 3,423 B / 3,180 logs in 24h | Bitquery, GeckoTerminal (`ramses-v3`, `ramses-dlmm`, `ramses-legacy`) |
| Aero Slipstream | CLFactory `0xc63d7338c178e805c544b8f897066bd3bbcbe136` | 9,547 B / 0 factory logs in 24h | Bitquery, GeckoTerminal |
| PancakeSwap v3 | Factory `0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865` | 3,859 B / 3 | Mobula (Bow.fun), GeckoTerminal |
| Others (GeckoTerminal dex ids for `robinhood`) | sushiswap v2/v3, curve, ekubo-v3, metric (prop AMM), up-v3, giga v2/v3, robinswap, swaphood v2/v3, orvex v2/v4, alandale, topaz, pancakeswap infinity, rubicon, synthra, brownfi, … (54 dex ids in total) | not checked | Route through aggregators (KyberSwap, ParaSwap, see providers note) rather than adding each one directly |

---

## 3. Token discovery sources

| Source | Endpoint (all tested 2026-12-14) | Keyless? | CORS (`Origin` test) | What it gives | Notes |
| --- | --- | --- | --- | --- | --- |
| **On-chain events** | v3 `PoolCreated` `0x783cca1c…7118`; v4 `Initialize` `0xdd466e67…6438`; Pons v2 `TokenLaunched` `0x8d4aad49…9607`; Pons v3 `TokenLaunchedInstant` `0x842c5bda…f331`; v2 `PairCreated` | yes | n/a (RPC) | Authoritative new pools | Official RPC: `eth_getLogs` capped at **10,000 logs per response** ("logs matched by query exceeds limit of 10000"), no block-range cap seen (5M blocks OK when filtered by address); **HTTP 429** under bursts. Pinax: no 10k cap but 10 MB+ responses, **504** on dense ranges and **429 "Free tier rate limit exceeded. Get a free API key"**. Use an indexer, not the wallet client. |
| **Robinhood assets API** (official) | `GET https://api.robinhood.com/rhj/assets` | yes | **no** `Access-Control-Allow-Origin` header | **216** stock/ETF tokens, every one with a 4663 `contractAddress`, `currentMultiplier`, `status`, trading sessions and `logoUrl` on `cdn.robinhood.com/ncw_assets/logos/<address>.png` | Best source for stock tokens and their logos. Linked from `docs.robinhood.com/chain/stock-tokens/`. The docs' contracts page renders the list "live from an on-chain registry" (registry address not extracted). Call it from the backend. |
| **Robinhood docs token list** | `docs.robinhood.com/chain/contracts` | — | — | Static rows: WETH, USDG only | No token-list JSON is published. |
| **Uniswap default list** | `https://tokens.uniswap.org` | yes | (static) | **206** tokens with chainId 4663 (mostly stock tokens, cbBTC, a few memes) | Curated. Good as an allowlist seed. |
| **CoinGecko token list** | `https://tokens.coingecko.com/robinhood/all.json` | yes | **`*`** | **1,489** tokens (Uniswap token-list format with `logoURI` on `assets.coingecko.com`) | Platform id `robinhood`, `chain_identifier 4663` in `/api/v3/asset_platforms` (also ACAO `*`). Inclusion ≠ safe. |
| **GeckoTerminal** | `https://api.geckoterminal.com/api/v2/networks/robinhood/...` (`/new_pools`, `/dexes`, `/tokens/{a}`, `/tokens/{a}/info`, `/dexes/pons-v2/pools`) | yes (public tier; we got **429** after a burst of 4 calls) | **`*`** | 54 dex ids, including `pons-v2` (curves, e.g. pool `0x7b13…c908` is a Pons curve: `getReserves()` answered, `readyToGraduate()` false), `pons-v2-dex`, `pons-v3`, `pons-dot-family`, `uniswap-pools-trade`, `long-xyz`, `clanker-robinhood`. Token `/info` returns `image_url`, `gt_score`, **`is_honeypot`**, holder distribution | Good for discovery and trending, and it already indexes Pons curves. Rate limit is tight, so cache server-side. |
| **DexScreener** | `https://api.dexscreener.com/token-pairs/v1/robinhood/{token}`, `/tokens/v1/robinhood/{addrs}`, `/latest/dex/search` | yes | **`*`** | Pairs across uniswap v2/v3/v4, metric, ramses, aero, up, giga, robinswap, topaz, nami, alandale; `info.imageUrl` (`cdn.dexscreener.com`) | Documented limit 60 rpm for profile endpoints (others not stated). |
| **Blockscout** | `https://robinhoodchain.blockscout.com/api/v2/tokens`, `/api?module=…` | **not usable from scripts here**: every path returned **HTTP 403 with a Cloudflare "Just a moment…" challenge** | not determinable | Token list, verified sources, holders | Not a dependable machine API from servers. May work in a browser. Do not depend on it. |
| **GoPlus token security** | `https://api.gopluslabs.io/api/v1/token_security/4663?contract_addresses=…` | yes (keyless tier) | no ACAO header seen | `is_honeypot`, `buy_tax`, `sell_tax`, `is_mintable`, `owner_address`, `is_proxy`, `is_open_source`, `holder_count`, `lp_holder_count` (PONS: all clean, 108,595 holders) | `supported_chains` lists `{"name":"Robinhood","id":"4663"}`. Third-party opinion: use as a secondary signal. |
| honeypot.is | `api.honeypot.is/v2/IsHoneypot?chainID=4663` | — | — | `{"code":400,"error":"Invalid chain"}` | Not available |
| Bitquery / Mobula | GraphQL / REST | **key required** | — | Full launch, trade and graduation history | Paid. Not needed if OMEGA indexes events itself. |

**Logos, safely:** prefer, in order, (1) `cdn.robinhood.com/ncw_assets/logos/<address>.png` for stock tokens (official),
(2) curated lists (Uniswap list, CoinGecko `logoURI`), (3) GeckoTerminal/DexScreener image URLs. **Never** load a
launchpad token's self-declared logo (`getTokenInfo().tokenLogo` on Pons; observed values are arbitrary `https://`
URLs, e.g. a `gmgn` host, or `ipfs://`) directly in the client. Fetch it server-side through an image proxy that
checks content type and size, re-encodes to PNG/WebP, strips SVG, and caches by address. A raw remote URL leaks the
user's IP to whoever controls it, and a token can change it at any time. Names and symbols are not unique: always
show the address. Pons's own risk page warns about impersonation.

> Implemented 2026-12-16 as described: see `docs/token-logos.md` (verified list in `packages/tokens`, creator-logo
> proxy `/v1/token-logo` in `services/api`).

---

## 4. Token risk signals feasible on 4663

### 4.1 RPC capabilities (tested 2026-12-14)

| Method | Official RPC (nitro v3.13.0-rc.9) | Pinax (nitro v3.13.0) |
| --- | --- | --- |
| `eth_call` with state override (`code`) | **yes** (returned 0x2a from injected code) | **yes** |
| `eth_call` state override (`balance`) | **yes** | **yes** |
| `eth_call` state override (`stateDiff`) | **yes** (slot read back 7) | **yes** |
| `eth_simulateV1` (multi-call, `stateOverrides`, `traceTransfers`) | **yes** (used for the round trips below) | **yes** |
| `debug_traceCall` (callTracer, with `stateOverrides`) | **no** (−32601 "does not exist/is not available") | **yes** (Arbitrum-style output with `beforeEVMTransfers`/`afterEVMTransfers`) |
| `debug_traceTransaction` | **no** | **yes** |
| `eth_createAccessList` | **no** | **yes** |
| `trace_call` (parity) | no | no |
| `eth_getLogs` limits | ≤ 10,000 logs per call; 429 under load | no 10k cap; 10 MB+ bodies, 504 on dense ranges; free-tier 429 asks for an API key |

Conclusion: **every honeypot and fee-on-transfer check below can run on the official RPC** with `eth_simulateV1`.
Call-level tracing (which contract blocked a transfer) needs Pinax `debug_traceCall`, or Alchemy (not tested, needs a
key).

### 4.2 Checks, with a worked example on 4663

| Signal | How (read-only) | Verified example |
| --- | --- | --- |
| **Can sell (honeypot)** | `eth_simulateV1` with a synthetic sender and a balance override: buy → `approve` → sell on the same venue. Flag if any call fails or the round-trip loss is more than the venue's fees plus price impact plus a margin. | PONS via SwapRouter02 `exactInputSingle` (WETH→PONS 1% pool, 0.001 ETH), transfer half, approve, sell half: all 6 calls `0x1`; round-trip loss **1.99%** (2 × 1% pool fee). Pons v2 curve: buy → approve → sell all `0x1`, loss 1.99% (§1.3). |
| **Fee-on-transfer / buy tax** | In the same simulation compare (a) the router's quoted `amountOut` with `balanceOf` after the buy, and (b) the amount sent with the amount received in a transfer to a second synthetic address. | PONS: quoted 10.0956… = balance (no buy tax); sent 5.04780… = received (no transfer tax). |
| **Sell tax** | Compare the simulated sell output with a Quoter / formula quote that excludes token-level taxes. | Pons curve: simulated sell = formula exactly. |
| **Owner / mint / pause / blacklist / fee setters** | (1) `owner()` and `getOwner()` calls; (2) scan runtime bytecode for PUSH4 selectors: `mint(address,uint256)` 40c10f19, `pause()` 8456cb59, `blacklist(address)` f9f92be4, `isBlacklisted` fe575a87, `setFee` 69fe0e2d, `setMaxTxAmount` ec28438a, `excludeFromFee` 437823ec, `upgradeTo` 3659cfe6, `upgradeToAndCall` 4f1ef286. Treat it as a heuristic (selectors can be hidden). | PONS: no hits, no owner. USDG implementation `0x6818…6f8f`: `mint`, `owner`, `upgradeTo`, `upgradeToAndCall` (an issuer-controlled stablecoin, as expected). |
| **Proxy / upgradeable** | EIP-1967 implementation slot `0x3608…2bbc`, beacon slot `0xa3f0…3d50`, admin slot; minimal-proxy (EIP-1167) prefix; then scan the **implementation's** bytecode. | USDG: EIP-1967 → `0x6818…6f8f`. TSLA stock token `0x322F…2b2D`: 283-byte **beacon proxy**, beacon `0xe10b6f6b275de231345c20d14ab812db62151b00`. Pons v3 factory and v1 proxy factory: EIP-1967 proxies. |
| **Liquidity depth** | v3: `slot0` + `liquidity` and the quote at 1% / 5% size; v4: `StateView.getSlot0/getLiquidity(poolId)` + v4 Quoter at several sizes; v2: `getReserves`. Show price impact, not TVL. | Pons v3 pool L = 4.11e22 → 0.70 ETH moves the price 2× (docs table). Graduated v2 pool L = 1.29e23. |
| **Liquidity age** | Block of `PoolCreated` / `Initialize` / `TokenLaunched` / `PoolGraduated`. Warn under ~24h. | Indexer field |
| **Abnormal pool fee** | v4 `Initialize.fee`: flag a static fee above 1% (10000), and flag dynamic fees (`0x800000`) unless the hook is known. | ≈200 hookless v4 pools per day with fees of **75–88%** (§2.2) |
| **Unknown hook** | Decode the hook address permission bits (lowest 14 bits). Warn on an unknown hook with `beforeSwap`/`beforeSwapReturnDelta`/`before*Liquidity` (it can charge fees, block or alter trades). Allowlist known hooks (Pons v2/v3, Doppler) with their own fee reads. | Pons v3 hook has `beforeSwapReturnDelta`; Pons v2 only `afterSwap(+ReturnDelta)`; unidentified hook `0x2c66…` has before-swap and before-liquidity rights |
| **LP locked or burnt** | v2-style LP (ERC-20): share of `totalSupply` held by `0x…dEaD`/`0x0` and by lockers: **HoodLock** `locksByToken(lp)` → `getLock(id)` (`unlockTime`, `withdrawn`). v3/v4 positions are NFTs. Check the position owner against known permanent lockers (Pons v1 `0x736D…7F35`/`0x31ca…54B5`/`0x10F2…1Cf5`, Pons v2 `0x2674…4952`, Pons v3 `0xa147…4631`). | HoodLock RobinhoodLocker `0xd0f7d8c6…c32f`: `totalLocks()` → **843**; 843 `Locked` events over **552 distinct tokens**, of which only **1** is a v2 LP token (§4.3). HoodLock locks ERC-20 balances, so it can lock Uniswap v2 LP (165k pairs exist) but **not** v3/v4 NFT positions. |
| **Launchpad state** | Pons: `phase`, `readyToGraduate()`, `creatorTaxBps`, `currentSnipeTaxBps(recipient)`, and `pendingCreatorFeeRecipient`. A large creator tax or an active snipe tax should block or warn. | §1.3 |
| **Holder concentration** | Needs an indexer (Transfer replay) or GoPlus/GeckoTerminal holder fields. | GeckoTerminal PONS: top-10 hold 84% (includes pools/lockers, so label as "incl. pools") |
| **Impersonation** | Same symbol/name as a curated-list token but a different address → hard warning. | Pons docs: names and tickers are not unique |

### 4.3 HoodLock LP check result

HoodLock RobinhoodLocker `0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f` (official RPC, Multicall3
`0xcA11…CA11`):

| Call | Result |
| --- | --- |
| `totalLocks()` | **843** |
| `Locked(uint256 indexed id, address indexed owner, address indexed token, uint256 amount, uint256 unlockTime)` logs, all time | **843** events, **552 distinct tokens** |
| Locks with `unlockTime` still in the future | **295** |
| Locked tokens that answer both `factory()` and `token0()` (v2-style LP) | **1**, from Uniswap v2 factory `0x8bcE…937f` |

So HoodLock today is used almost entirely for **token supply locks** (team or creator tokens), not LP locks. For
OMEGA it is a useful **supply-lock** signal ("X% of supply locked until <date>", via `locksByToken(token)` →
`getLock(id)`), and an LP-lock signal only for the rare v2 pair whose LP is locked there. Most liquidity on 4663 sits
in v3/v4 NFT positions. For those, the lock signal is "position owned by a known permanent locker" (Pons lockers) or
"no lock".

---

## 5. Recommendation for OMEGA

### (a) Any graduated token (anything with an AMM pool)

1. **Discovery:** run OMEGA's own indexer on `PoolCreated` (v3), `Initialize` (v4), `PairCreated` (v2) and the Pons
   factory events, keyed to block and log index. Back it with the CoinGecko token list, the Uniswap default list and
   the official Robinhood assets API (stock tokens + logos). Use GeckoTerminal/DexScreener (CORS `*`) only for
   trending, volume and images, and cache them server-side.
2. **Routing:** keep **Uniswap v3 direct**. Add **v4** through the existing Quoter `0x8dc1…8f94` (equivalent to
   Pons's `0xe202…82Ef`) with **hook allowlisting**: no hook, Pons v2 `0xE5e7…e044`, Pons v3 (read `hookOf(token)`),
   Doppler `0x4e34…a544`. Add **Uniswap v2** (`0x8bcE…937f`, add it to the chain-support matrix after D+C review).
   For everything else (Ramses, Aero, Pancake, metric …) use quote comparison through KyberSwap/ParaSwap first.
3. **Before every swap of a non-allowlisted token:** run the `eth_simulateV1` round trip (buy → transfer to a 2nd
   synthetic address → approve → sell) on the official RPC. Block on failure. Show the measured buy, transfer and sell
   tax. It costs one RPC call and needs no key.
4. Quote v4 hooked pools **only via the Quoter**, never `slot0`, and pass hook-aware `amountOutMinimum` and a deadline.

### (b) Tokens still on a launchpad curve

1. **Pons first**: it is the largest single launchpad (≈900 launches in 24h across v2 and v3, against ≈509 Doppler v4 pools and 166 from the unidentified hook; Flap.sh launch counts were not isolated). Pons v3 tokens and Pons v1 tokens are already ordinary
   Uniswap v4/v3 pools, so path (a) covers them on day one if v4 is enabled with the Pons v3 hook allowlisted.
2. **Pons v2 curve adapter** (`PonsV2CurveAdapter`): resolve with `getLaunchedToken` across the 3 v2 factories; quote
   with the documented 4-read formula (it matched chain results exactly); trade with `buy(quoteIn, minOut, recipient)`
   and `sell(tokensIn, minOut, recipient)`, with the recipient = the user; read `currentSnipeTaxBps(user)` and refuse
   buys while it is above 0; handle partial fill and refund; switch to the v4 route when `phase == 2`; show
   "graduating" for phases 1 and 3 and when `readyToGraduate()` is true (sells revert). No allowlist and no
   integrator fee exist. Any OMEGA fee must be a separate, disclosed transfer.
3. **Defer other curve launchpads** (Flap.sh, trench.today) until their official docs are reviewed. Today their
   addresses come only from indexers. Flap.sh supports token taxes, so it would need the full FoT simulation.
   pools.trade, Doppler and Clanker need no curve adapter (plain v4/v3).
4. Label every curve token clearly: "On Pons bonding curve. Not yet on Uniswap. Unaudited launchpad. 1% fee + creator
   tax X%."

### (c) Risk warnings (tiered)

- **Block:** simulation fails (cannot sell or transfer), measured tax > 10%, active snipe tax, v4 pool fee > 10% or an
  unknown hook with before-swap rights, symbol impersonating a curated token.
- **Strong warning:** token is upgradeable or has owner `mint`/`pause`/`blacklist`/fee-setter selectors and no
  renounce; liquidity < ~5 ETH equivalent or price impact > 5% for the entered size; pool age < 24h; v2 LP not
  burnt or locked (dead-address share, HoodLock `unlockTime`), or a v3/v4 position not held by a known permanent
  locker; launchpad unaudited (Pons states this itself).
- **Positive info:** HoodLock supply locks for the token (`locksByToken`, amount and `unlockTime`). 295 of 843 HoodLock
  locks are still active.
- **Info:** creator tax, GoPlus/GeckoTerminal `is_honeypot` and scores (secondary), holder concentration, launchpad
  name, graduation progress.
- Never present "graduated", "locked LP" or an indexer score as "safe". Pons itself says graduation "is not a sign of
  quality".

### Open items / BLOCKERS deltas suggested (not applied)

- Two v4 Quoter addresses (`0x8dc1…8f94` in our matrix, `0xe202…82Ef` in Pons docs). Both return the same quotes
  today. Confirm which one Uniswap's official 4663 deployment page lists.
- Uniswap v2 factory `0x8bcE…937f` (165,173 pairs) is missing from `docs/chain-support-matrix.md`.
- Blockscout API is behind a Cloudflare challenge for scripts, so contract-verification status (Pons contracts are
  said to be verified there) could not be re-checked programmatically.
- Pons v2 factory `owner()` reverts, although the docs say the Safe owns it. Find the actual admin getter before
  relying on the docs.
- Pinax free tier now rate-limits heavy `eth_getLogs`. The indexer witness (G-R1) may need a Pinax API key.

## Sources

- Pons docs: `https://docs.ponsfamily.com/llms.txt` and pages `/developers/{contracts,trading,reading-state,uniswap-v4,
  events,launching,v1-tokens}`, `/protocol/{bonding-curve,snipe-protection,admin-powers,risks}`,
  `/v3/{overview,contracts,trading,pool-and-liquidity,opening-window,fees,reading-state,events,launching,migrating-from-v2}`
- Bitquery: `https://docs.bitquery.io/docs/blockchain/robinhood/{pons-api,pools-trade-api,flap-sh-api,trench-today-api,
  bags-fm-api,robinhood-aero-api,robinhood-ramses-api,robinhood-meme-coin-launches}/`
- Mobula almanac: `https://docs.mobula.io/almanac/robinhood-launchpads/{pons,hoodfun,robinfun,apestore,bottomfun,bowfun,
  dyorfun,klik,launchproof,longxyz,printr,noxafun,realfun}.md`
- Press: Decrypt "What Is Pons?" (`decrypt.co/383730`); crypto.news "Pons announces V2 with Uniswap V4" (2026-07-23);
  Uniswap blog pools.trade (2026-08-05); Uniswap governance temp check, Robinhood Chain protocol fee
- APIs: `api.robinhood.com/rhj/assets`, `docs.robinhood.com/chain/stock-tokens/`, `tokens.uniswap.org`,
  `tokens.coingecko.com/robinhood/all.json`, `api.geckoterminal.com/api/v2/networks/robinhood/*`,
  `api.dexscreener.com/*` (`docs.dexscreener.com/api/reference`), `api.gopluslabs.io/api/v1/*`
- Scripts used (scratch, not committed): viem read-only calls; synthetic sender `0x…0c0de1`/`0x…0c0de2`.
