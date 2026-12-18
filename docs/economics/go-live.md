# Economics go-live: 40/50/10 split, $LOCK buyback and burn, weekly rewards

Robinhood Chain mainnet (4663). Every step is signed by the founder in their own wallet. Nothing here needs a
private key on a server.

Status (2026-12-19): Plan A is done. The 40/50/10 split and the $LOCK buyback and burn are live; the buyback reserve was
bound to the executor on 19 Dec 2026 (tx `0x3bd405f503046af3c0e9869a7dfe6986a4afc0670267b8ff9b76a1065271e9ec`, block
141487963; addresses in `contracts/deployments/4663/economics.json`). Plan B (weekly rewards for $OMEGA lockers) is
done too: $OMEGA is `0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4`, and the HoodLock eligibility adapter
`0x7BEF6f9788d7A5C14b8C03c09d3B4dFEA30aCA05` was deployed on 19 Dec 2026 (tx
`0x53aaeb290dacf1a309141741f43519af66af3e5d882d7f203316db9a3b5c684e`, block 141493422; `contracts/deployments/4663/rewards.json`).

| What turns on | Needs | Signed from | State |
| --- | --- | --- | --- |
| 40/50/10 split + $LOCK buyback and burn | Plan A (`economics`), 6 steps | `0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c` (roles.admin, the BuybackReserve admin) | Done 2026-12-19 (bind tx `0x3bd405f503046af3c0e9869a7dfe6986a4afc0670267b8ff9b76a1065271e9ec`) |
| Weekly rewards for $OMEGA lockers | $OMEGA launched on Pons, then Plan B (`rewards`), 1 step | `0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c` (`rewards.config.json` `deployer`) | Done 2026-12-19 (block 141493422) |

Fixed facts (read on chain 2026-12-17):

- $LOCK = HoodLock `LOCK`, `0xd5BF43f29BF7Aa5bb42Ae9e217b84B86EB7a4B94`, 18 decimals, supply 1,000,000,000.
  It has no `burn()` function, so purchased $LOCK goes to `0x000000000000000000000000000000000000dEaD`
  (recorded on chain as an irrecoverable transfer, not a supply reduction). Its launch limits (max wallet / max tx)
  are over.
- $LOCK market: the token's own `liquidityPool()`, the canonical Uniswap v3 $LOCK / WETH 1% pool
  `0x4562cA679DcCc38f2dd59d28B2eBFEC99f507AF2` (no v2 pair, no other v3 fee tier). USDG fees route
  USDG → WETH (Uniswap v3 0.01% pool) → $LOCK.
- Price protection: every buyback must deliver at least the 30-minute time-weighted price of the pool(s), net of pool
  fees, minus 1% (`maxSlippageBps` 100). A price pushed in the same block cannot pass: the attempt reverts or fails and
  the funds stay reserved. One buyback spends at most 0.05 ETH / 0.05 WETH / 75 USDG (batch caps). Lowering a cap,
  pausing and revoking are instant (guardian); raising a cap or loosening slippage waits 2 days.
- Price history: a Uniswap v3 pool stores at most one observation per second, and the $LOCK pool kept only 1,000 for a
  1,800-second average, so anyone could overwrite it in ~17 minutes of dust swaps and stall every buyback (RT6-E-01).
  The plan's first step grows it to 1,920 observations (Uniswap's own `increaseObservationCardinalityNext`, anyone may
  call it; ~20.5M gas, paid once). Routed markets only go through WETH or a listed buyback input (RT6-E-02).

## Plan A — split + buyback (done 2026-12-19)

Config: `contracts/deploy/economics.config.json` (the core config `deploy/mainnet.config.json` is not touched).

1. Fund `0xE5f3…c12c` with at least **0.002 ETH** on Robinhood Chain (the plan needs about 0.0006 ETH at today's gas price; the rest is margin and buyback gas).
2. Make the plan (local fork, no key, nothing sent), from `contracts/`:

   ```
   node script/deploy/plan.mjs --economics --config deploy/economics.config.json \
     --deployer 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c --core-deployment deployments/4663/omega.json
   ```

   It prints the fingerprint line and writes `deployments/plans/plan-economics-4663-0xE5f3eDA3-<nonce>.json`.
   The upstream RPC keeps about 12 minutes of state: make the plan right before signing.
3. Open `/admin/deploy`, load the plan, compare the fingerprint, connect `0xE5f3…c12c`, sign the steps in order:
   1. Store up to 1,920 price observations in the $LOCK / WETH pool (Uniswap `increaseObservationCardinalityNext`;
      skipped by the script if the pool already holds enough)
   2. Create the burn checker (BurnVerifier, $LOCK, dead-address method)
   3. Create the $LOCK market adapter (OmegaV3BuybackAdapter: ETH, WETH, USDG routes)
   4. Create the buyback executor (BuybackExecutor: guardian, market manager, keeper = `0xE5f3…c12c`; markets and caps)
   5. Connect the burn checker to the buyback executor (one time)
   6. Connect the buyback reserve to the buyback executor (one time). From this transaction on, the 40/50/10 split runs.

   The page shows "DANGER roles.… is your deployer wallet": expected here. This plan is sent by the reserve admin on
   purpose; the same wallet already holds those roles in the core deployment. The plan also warns that the guardian is
   the market manager (the 2-day delay then has no independent veto) and that the keeper is the admin wallet: both are
   true with this config; a separate guardian (Safe) and a dedicated keeper wallet remove them.
4. On the last step the page offers `economics.json`. Save it as `contracts/deployments/4663/economics.json`, then run
   `node packages/chain/scripts/gen-deployments.mjs`, `pnpm -r typecheck`, `pnpm vitest run` and redeploy the apps.
   "40/50/10 revenue split" and "$LOCK buyback and burn" switch to Live everywhere.
5. Fees already waiting in the FeeCollector: anyone may call `RevenueRouter.settle(asset, keys)` for receipts older
   than 1 hour (the transparency page lists them).
6. Buybacks: run `node services/settlement/src/cli.ts buyback` (reads chain only). For each asset it prints a bounded
   proposal and the unsigned `executeBuyback` calldata; the keeper (`0xE5f3…c12c`) sends it to the BuybackExecutor.
   Anyone may then call `BurnVerifier.burn(purchaseId)`.
   A dedicated keeper wallet is better than the founder wallet: `scheduleKeeperGrant(<keeper>)` from roles.admin, then
   `executeKeeperGrant(<keeper>)` after 2 days.

## Plan B — weekly rewards (after the $OMEGA launch)

The reward distributor is deployed and enforces the `docs/reward-policy.md` defaults (weeks from Monday 00:00 UTC,
2-day check period, no claim expiry). The only missing input is the $OMEGA address.

1. Launch $OMEGA on Pons.
2. Paste the address in `packages/domain/src/omegaToken.ts` (`OMEGA_TOKEN[4663]`) and in
   `contracts/deploy/rewards.config.json` (`tokens.omega`). The script refuses anything but 18 decimals and a Pons
   supply (more than 0, at most 1,000,000,000: burns before the plan are fine).
3. Plan and sign (one step, about 0.001 ETH) from the wallet in `rewards.config.json` `deployer`
   (`0xE5f3…c12c`; the script refuses any other sender, so change that field first to use another wallet):

   ```
   node script/deploy/plan.mjs --rewards --config deploy/rewards.config.json \
     --deployer 0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c --core-deployment deployments/4663/omega.json
   ```

4. Save `rewards.json` as `contracts/deployments/4663/rewards.json`, run `gen-deployments.mjs`, typecheck, test,
   redeploy. With Plan A live, "Weekly locker rewards" switches to Live.
5. Approve the reward policy (`docs/reward-policy.md`): settlement refuses to run live until it is
   approved. Then, on the settlement host, set `SETTLEMENT_OMEGA_TOKEN=<address>` and `SETTLEMENT_LIVE_GATED=false`. Each week after
   Monday 01:00 UTC, `node services/settlement/src/cli.ts run` writes the snapshot; the root publisher
   (`0xE5f3…c12c`) sends `RewardDistributor.proposeRoot(epoch, root, totalEligibleWeight, snapshotHash)`; claims open
   2 days later (anyone may submit a claim, funds go to the locker). Lockers claim on the Rewards page ("Claim weekly
   rewards"): each claim is checked against the distributor on chain before it is offered.

## Fork rehearsal (2026-12-17)

Run on anvil forks of 4663 (founder impersonated, no key), all passing:

- `node script/deploy/plan.mjs --economics …` (fork block 140464783, after the RT6 review): 6 steps, both runs
  identical, verification 34 PASS / 47 reads, fingerprint printed.
- `OMEGA_FORK=1 forge test --match-contract EconomicsGoLiveFork` (5 tests): deploy like the plan; ETH / WETH / USDG
  fees → FeeCollector → exact 40/50/10; buybacks on the real pools (0.05 ETH → 728,400 $LOCK); burns to 0x…dEaD;
  a 3 ETH same-block price push is refused (reverts below the TWAP floor, or fails and the funds stay reserved);
  synthetic Pons-like $OMEGA locked on the real HoodLock locker → eligibility contract → root → claim.
- `node services/settlement/e2e/golive.fork.e2e.ts` (17 checks): the same with the settlement service: indexing,
  reconciliation 0 discrepancies before and after, buyback planner proposals sent by the keeper, epoch snapshot
  for two lockers (weights 3:1), root, both claims.

Gas (measured on the fork; Robinhood Chain gas price 0.02 gwei on 2026-12-17):

| Step | Gas |
| --- | --- |
| A1 $LOCK pool: 1,000 → 1,920 observations | 20,487,876 |
| A2 BurnVerifier | 1,230,702 |
| A3 OmegaV3BuybackAdapter | 1,391,411 |
| A4 BuybackExecutor | 5,451,507 |
| A5 BurnVerifier.bindExecutor | 47,427 |
| A6 BuybackReserve.bindExecutor | 47,501 |
| **Plan A total** | **28,656,424 (≈ 0.0006 ETH at 0.02 gwei; fund 0.002 ETH)** |
| B1 HoodLockEligibilityAdapter | ≈ 600,000 (fund 0.001 ETH) |
| `settle` per asset (anyone) | ≈ 470,000 |
| `executeBuyback` (keeper) | ≈ 530,000 |
| `burn` (anyone) | ≈ 180,000 |
| `proposeRoot` (weekly) | 121,185 |
| `claim` (per locker) | ≈ 93,000 |

Operating note: ETH, WETH and USDG all buy on the same $LOCK pool, so the planner proposes one buyback per run; run
it again after 30 minutes (each purchase moves the price; the 30-minute average must catch up). The planner reads the
last purchase on chain and skips until its market's TWAP window has passed, and asks for 0.25% above the TWAP floor so
the floor's own drift while you sign does not revert the transaction (RT6-E-03).

## Remaining founder inputs

- $OMEGA address (Pons launch) — the only input for weekly rewards.
- Optional: a dedicated keeper wallet (2-day grant), and moving roles to a Safe.
