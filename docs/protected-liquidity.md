# Protected liquidity — definition, mechanics, accounting

Status: 2026-12-14, updated 2026-12-17. Vault-held v3 positions are Live (the vault contracts are deployed on 4663 since
2026-12-15; see the app status below). The v4 hook proof of concept is EXPERIMENTAL / LOCAL ONLY and not deployed.
Decision context:
`docs/adr/ADR-003-dex.md` §4 (Phases 2 and 3).

**App status (2026-12-15):** Live on the website against the deployed vault contracts on 4663: move a v3 position NFT into
the vault (wallet `safeTransferFrom`), then LP_WITHDRAW (full exit / partial / collect) or TRANSFER_NFT with the device key,
terms shown first, decoded checks + local analyzer in the review. Proven on a fresh fork in `apps/web/e2e/exec-vault-lifecycle.mjs`
(`exec_vault_lp`). Proceeds always go to the vault in the app. v4 positions are not supported in the app.

## 1. Definition

> **Protected liquidity**: an LP position whose position NFT (Uniswap v3 NonfungiblePositionManager or v4
> PositionManager), or whose v4 position slot in an Omega-hooked pool, is **held by the user's Omega vault**. Every
> withdrawal, fee collection or transfer of the position therefore requires a **post-quantum (ML-DSA-65) device
> authorization**, or the vault's timelocked recovery path.

"Protected" refers to **who can move the position**. Nothing else.

### 1.1 What it is NOT

Protected liquidity does **not** protect against:

| Not protected | Why |
| --- | --- |
| Impermanent loss / divergence loss | An AMM property. A vault does not change pool math. |
| Price manipulation, sandwiching, JIT liquidity | Market behaviour on a public pool |
| Bugs or admin actions in Uniswap, the PoolManager, PositionManager or a hook | Third-party or Omega code risk, disclosed separately |
| Token failures (depeg, pause, blacklist, rebase) | Token risk |
| Out-of-range positions earning no fees | Concentrated-liquidity property |
| A compromised device key | The attacker can sign. Mitigation: revoke the device and use the recovery timelock (`docs/key-lifecycle.md`). |
| Loss of all device keys and the recovery key | The position is then unrecoverable. The vault has no admin backdoor by design. |
| Quantum attacks on the chain itself | ECDSA user transactions, sequencer and bridge (`docs/quantum-privacy-pools.md` §2) |
| Privacy | Positions, ranges, amounts and the vault address are public. Nothing is hidden. |

Copy rule: never "insured", "guaranteed", "safe yield", "IL-protected" or "quantum-proof". Approved label:
**"Protected: withdrawals need your vault device signature."**

## 2. Mechanics

### 2.1 Phase 2 — vault-held position NFTs (no new pool code)

1. The vault approves the exact token amounts to the PositionManager (`OmegaVault.approve`, APPROVE action, exact
   amount, never unlimited).
2. The vault mints the position with `recipient = vault`, via `EXECUTE` on an allowlisted target + selector:
   - v3 NonfungiblePositionManager `0x73991a25C818Bf1f1128dEAaB1492D45638DE0D3`: `mint` `0x88316456`,
     `increaseLiquidity` `0x219f5d17` (selectors from `cast sig`). `decreaseLiquidity` and `collect` are not
     reachable through EXECUTE any more (step 3);
   - v4 PositionManager `0x58da…a7`: `modifyLiquidities(bytes,uint256)` `0xdd46508f`. This is one selector for
     all actions. The encoded actions, including `TAKE` recipients, are covered by the signed `dataHash`, so the
     device signs the exact recipient.
3. Withdrawal (v3, since 2026-12-14) is the dedicated vault action **LP_WITHDRAW** (type 10,
   `OmegaVault.withdrawLiquidity`). One ML-DSA-65 device signature binds the position manager, tokenId, the collect
   recipient (the vault, or an explicit address the device signs for), and the terms hash of `liquidity`,
   `amount0Min`, `amount1Min`, `deadline` (≤ the authorization expiry), `amount0Max`, `amount1Max` and `burn`.
   The vault calls `decreaseLiquidity` → `collect` → `burn` with exactly those values, atomically, and refuses
   recipient 0 or recipient = position manager (the v3 NPM keeps such tokens in itself, where anyone can take them
   with `sweepToken`). A relayer may submit and take at most the signed `maxFee`; it cannot change any term.
   `decreaseLiquidity` `0x0c49ccbe`, `collect` `0xfc6f7865` and `burn(uint256)` `0x42966c68` are on the EXECUTE
   denylist, so they cannot be run as opaque calldata. v4 withdrawal stays `modifyLiquidities` via a PQ-signed
   `EXECUTE` (the signature binds `keccak256(data)`, including TAKE recipients) until a v4 decoder exists.
   Spec: `docs/key-lifecycle.md` §6.1; decision record: ADR-003 §9.

**Vault ERC-721 support (2026-12-14).** The vault can now hold and send position NFTs. Built and tested locally on
2026-12-14; deployed with the vault contracts on 4663 on 2026-12-15. Not independently reviewed.
- `OmegaVault.onERC721Received` accepts positions sent with `safeTransferFrom` or `_safeMint`, including a
  mint inside an allowlisted EXECUTE. It returns the selector and emits `NftReceived`. It changes no other
  state and never trusts `operator` or `from`. Indexers must confirm custody with `ownerOf`.
- A position leaves only through action type 9 `TRANSFER_NFT` (token, tokenId, to). It is ML-DSA-65 device-signed like
  every other action and calls `safeTransferFrom(vault, to, tokenId)` (spec: `docs/key-lifecycle.md` §6.1).
- EXECUTE denylist: `transferFrom` `0x23b872dd` (shared by ERC-20 and ERC-721) stays forbidden. ERC-721
  `safeTransferFrom` `0x42842e0e` / `0xb88d4fde` and `multicall(bytes[])` `0xac9650d8` are now forbidden too.
  Both position managers self-delegatecall in `multicall`, so allowing it would let a wrapped transfer
  out. The v3 `mint`/`increaseLiquidity` selectors and v4 `modifyLiquidities` are unaffected; v3
  `decreaseLiquidity`/`collect`/`burn` moved to LP_WITHDRAW (step 3).
- Settled (red-team VR-02): the APPROVE action (type 2) is ERC-20 only. The vault
  refuses a token that reports ERC-721 or ERC-1155 through a gas-bounded ERC-165 probe, and reverts unless
  `allowance(vault, spender) == amount` afterwards, which also catches ERC-404-style hybrids that read a small
  amount as a token id. A plain ERC-721 without `allowance()` was already refused. The vault now accepts both
  `_mint` and `_safeMint`.

**Fork evidence (2026-12-14, local anvil fork of 4663, nothing broadcast).** `contracts/test/fork/ProtectedLiquidityFork.t.sol`
(5 tests, `OMEGA_FORK_RPC=http://127.0.0.1:<port> forge test --match-path test/fork/ProtectedLiquidityFork.t.sol --ffi`):
a real WETH/USDG 0.05 % position is minted on the real v3 NPM and moved into a vault built with the real
`MLDSA65Verifier`. Only the vault can touch it; decrease + collect works with a valid ML-DSA-65 signature (about
7.63M gas) and every tampered action field or term, a bit-flipped signature and the recovery key are refused;
real swap fees are collected to an explicit recipient; a full exit burns the NFT; moving the position out needs a
TRANSFER_NFT signature. The v4 PositionManager is not fork-tested.

### 2.2 Phase 3 — protected pools (v4 hook PoC)

`contracts/src/dex/v4/OmegaProtectedLPHook.sol` + `OmegaProtectedLiquidityRouter.sol`:
- In a pool whose key names the hook, `beforeAddLiquidity` / `beforeRemoveLiquidity` require that the caller is
  the immutable Omega router **and** that the position salt encodes an address registered in
  `OmegaVaultFactory.isVault`.
- The router always uses `salt = msg.sender` and pays withdrawals only to `msg.sender`. Only the owning vault can
  touch a position, and the vault needs a device signature for each call.
- The hook has no admin, no fee and no upgrade path. Swaps are unrestricted.
- **Tested only against Omega's own `MockPoolManager`** (hook bits, callbacks, flash accounting; no prices, ticks
  or fee growth). v4-core is not installed. See ADR-003 §7 for what must change before any real use.

Local evidence: `forge test --match-path test/dex/OmegaProtectedLPHook.t.sol` gives 13 passing tests. They use the
real OmegaVault + OmegaVaultFactory with the vault track's test-only mock PQ verifier and cover: add and remove via
PQ-signed EXECUTE; a forged signature, tampered calldata and a revoked device are all refused; a non-vault cannot
add; another unlocker cannot touch the position; another vault cannot remove someone else's position; slippage and
deadline limits; callbacks accepted only from the PoolManager; malformed salt; and hook address permission bits.

## 3. Separation of value

Every number shown for a protected position belongs to exactly one row below, so values are never mixed and never
double counted.

| Component | Where it lives | Owner | Omega earnings? | How it is shown |
| --- | --- | --- | --- | --- |
| **User principal** (tokens deposited as liquidity, current redeemable amounts) | In the pool, credited to the position (NFT held by the vault) | User | **No** | "Position value (redeemable now)", computed from pool state at a stated block. Never called "TVL earned". |
| **LP fee accrual** (swap fees owed to the position) | Pool / position, until `collect` | User | **No** | "Uncollected fees", from `tokensOwed` / fee growth at a stated block. Collected fees are shown per collect tx. |
| **Creator share** (only if a creator-fee policy is approved; today `MAX_CREATOR_FEE_BPS = 0`) | Paid from the pool's LP fee accrual under the approved policy, to the creator's address recorded in `PoolRegistry` | Pool creator | **No**, and never carved from 40/50/10 | "Creator share: X% of LP fees (policy …)" with the terms hash. Shown as "none" while the policy is unapproved. |
| **Provider costs** (Uniswap LP fee paid by swappers, PoolManager protocol fee if switched on, gas, relayer fee) | Third parties / network | Third parties | **No** (pass-through) | Itemized per action, labelled "network" or "provider". |
| **Omega earnings** (an explicitly quoted Omega service fee, e.g. the swap adapter fee, or a future LP service fee) | FeeCollector receipt, then RevenueRouter 40/50/10 | Omega's allocation | **Yes**, and only this row | "Omega service fee", amount and bps, linked to the receipt id. |

Rules:
- No Omega fee is taken silently from LP principal or LP fees. An Omega LP service fee, if one is ever proposed,
  needs its own adapter, quote, disclosure, product id and founder approval.
- Position values come from chain state with a block number. No APR, APY or projected yield is shown (product requirements
  §13.4). Historical fee income is shown only as observed collects.
- Impermanent loss is shown as "value now vs value if held", using the same block's prices and labelled as an
  estimate that depends on the price source.

## 4. Lifecycle and states (for the UI spec)

`Not protected` (NFT in an EOA) → `Protected` (NFT or slot held by the vault) → `Withdrawal pending signature` →
`Withdrawn` (tokens in the vault). Also shown: `Out of range`; `Pool hook unreviewed` (v4 custom hook not
verified in PoolRegistry); `Token risk flag`.

## 5. Gates

Phase 2 (v3) uses the vault NFT integration and LP_WITHDRAW (§2.1; implemented and fork-tested on 4663 on
2026-12-14). v4 positions additionally need a decoded
withdrawal action and their own fork test. Phase 3 additionally
needs ADR-003 gate G-5.
