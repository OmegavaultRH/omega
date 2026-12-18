# Privacy pools: go-live runbook (founder)

**Status: Done 2026-12-17.** Steps 1–7 and 9 are done: the add-on is deployed (plan `0x2959e5ec…ddf077`,
`contracts/deployments/4663/privacy.json`), `VerifyOmegaPrivacy` 77 / 77, the founder accepted the registry admin role
(tx `0x71ac68d7…8f17d6`) and the relayer runs at `https://relay.omegavault.tech` with the ASP on. **Step 8 was
done 2026-12-18:** `routerEnabled(SwapRouter02)` on the legacy `OmegaSwapFeeAdapter` is true; shielded swaps are live.

What this does: puts the Omega privacy pools (ETH and USDG, classical and Quantum), private sends, shielded swaps and
private bridge-out live on Robinhood Chain (4663), next to the core that is already deployed. You sign everything in
your own wallet. Nobody else holds a key. Background: `docs/privacy/deploy-addon.md`, relay details: `docs/relayer.md`.

The whole sequence was rehearsed end to end on a local fork of 4663 with throwaway keys
(`node apps/web/e2e/privacy-golive.mjs`, 30/30 checks on 2026-12-17): plan → 18 steps signed on `/admin/deploy` from `0x887e…e539` → acceptAdmin
from `0xE5f3…c12c` on the same page → `VerifyOmegaPrivacy` → regenerated app → relayer → deposit, ASP root,
private withdrawal through the relayer, private send, shielded swap, bridge-out, exit, and the Quantum
pool (deposit, withdrawal, exit), with every fee reaching the FeeCollector.

## Your accounts

| Role | Address | Needs ETH on Robinhood Chain | Used for |
| --- | --- | --- | --- |
| Add-on deployer | `0x887e7671Bc6eFF92fC48B96E36cc80E06f4be539` | **0.005 ETH** | the 18 deploy steps (send nothing else from it until done: the plan is bound to its nonce 0) |
| Privacy admin (your main wallet) | `0xE5f3eDA348f1B7e75242C7232083307cA81Ac12c` | **0.0005 ETH** | one `acceptAdmin()` |
| Privacy operator (ASP postman) | `0x8768ca6621C2b196017722E570F5E6FD1B6249Cc` | **0.01 ETH** | publishes the association-set root; key goes only into Railway as `RELAYER_ASP_KEY` |
| Relay signer (processor) | `0xd1dB3Eef813b4D7C6c901C8CB7eBe4B0D5ba2964` | **0.02 ETH** | sends private withdrawals for users; key goes only into Railway as `RELAYER_SIGNER_KEY` |

Gas, measured on the fork: the 18 steps use **45,458,261 gas** in total (largest step: the pool registry, 8.8M; each
pool 4.1–4.4M). At the current Robinhood Chain gas price (about 0.0204 gwei, no separate L1 data fee on this chain)
that is **about 0.00093 ETH**. 0.005 ETH leaves room for the wallet's gas margin and a 5× price rise. `acceptAdmin` is
27,897 gas (< 0.000001 ETH). On the fork the 18 steps cost 0.000927 ETH at 0.0204 gwei, paid from a deployer funded
with exactly 0.005 ETH.

## Steps, in order

1. **Operator account: done.** Its address `0x8768…49Cc` is in `contracts/deploy/privacy.config.json`
   (`privacy.aspPostman`). Every pool stores it forever, so it must not change after step 2.
2. **Lead: make the plan** (no key, nothing sent; local fork only):

   ```sh
   cd contracts
   node script/deploy/plan.mjs --privacy --config deploy/privacy.config.json \
     --deployer 0x887e7671Bc6eFF92fC48B96E36cc80E06f4be539 \
     --core-deployment deployments/4663/omega.json --out deployments/4663/plan-privacy.json
   ```

   It rebuilds the PLONK keys from the public Hermez ptau and refuses to plan if any byte differs, runs everything
   twice on a fork, and prints a **fingerprint** (`0x…`). Make the plan shortly before you sign: it records the chain
   state at that moment.
3. **Fund** the four accounts above (amounts in the table).
4. **Sign the 18 steps** at `https://app.omegavault.tech/admin/deploy` (link "Deploy contracts" on `/fees`), connected
   with `0x887e…e539` on Robinhood Chain: load `plan-privacy.json`, paste the fingerprint the lead sends you (must match
   exactly), press "Sign" for each step and approve in your wallet. The page checks chain, account, nonce and balance
   first, re-checks every created address and its code, and stops at the first difference. If you close the page,
   reload the same plan: it resumes.
5. **Check the result** on the same page: "Run the checks" (198 reads, 77 checks; "All checks pass").
6. **Accept the admin role** from `0xE5f3…c12c`: switch your wallet to that account (same page, or any browser with the
   plan loaded), section "Multisig follow-up" → "Send from this wallet". Until then the deployer stays admin of the
   registry's policy for new pools only; nobody can touch an existing pool either way.
7. **Save the deployments file** from the page ("Download privacy.json") and give it to the lead. It goes to
   `contracts/deployments/4663/privacy.json` (never over `omega.json`).
8. **Shielded swaps (done 2026-12-18):** switch on the Uniswap v3 router for Omega swaps on `/admin/activate`
   (`enableRouter`, the legacy swap adapter; open since 17 Dec 2026 17:26 UTC; any account may send it). Before that the
   app showed shielded swaps as Launching soon; withdrawals, sends and bridge-out already worked.
9. **Relayer on Railway** (done 2026-12-17: service `relayer`, live at `https://relay.omegavault.tech`; the lead ran the commands in
   `infra/railway/README.md` "Relayer"). It needs **two separate accounts**, both yours: the relay signer and the
   operator. Non-secret variables, exactly:

   | Variable | Value |
   | --- | --- |
   | `RELAYER_MODE` | `live` |
   | `RELAYER_CHAIN_ID` | `4663` |
   | `RELAYER_RPC_URL` | `https://rpc.mainnet.chain.robinhood.com` |
   | `RELAYER_PROCESSOR` | `0xd1dB3Eef813b4D7C6c901C8CB7eBe4B0D5ba2964` |
   | `RELAYER_FEE_RECIPIENT` | `0xd1dB3Eef813b4D7C6c901C8CB7eBe4B0D5ba2964` |
   | `RELAYER_MIN_FEES` | `{"privacyPoolEth":"30000000000000","privacyPoolUsdg":"100000"}` (0.00003 ETH, 0.10 USDG) |
   | `RELAYER_FEE_CONFIG` | `0x63380b032F05Cfe174beb0e70C843870C8F67aD2` |
   | `RELAYER_ETH_USD_PRICE` | `2000` (Uniswap WETH/USDG pool on 4663: 1,476.77 on 2026-12-17, rounded up; raise it if ETH trades above it) |
   | `RELAYER_FEE_MARGIN_PCT` | `120` |
   | `RELAYER_ACTION_FEE_PCT` | `300` |
   | `RELAYER_PUBLIC_JOBS` | `true` |
   | `RELAYER_PUBLIC_JOB_RATE_LIMIT_PER_MIN` | `6` |
   | `RELAYER_RATE_LIMIT_PER_MIN` | `30` |
   | `RELAYER_ACTION_RATE_LIMIT_PER_MIN` | `10` |
   | `RELAYER_CORS_ORIGINS` | `https://app.omegavault.tech` |
   | `RELAYER_CLIENT_IP_HEADER` | `x-real-ip` |
   | `RELAYER_MAX_GAS_PRICE_WEI` | `1000000000` |
   | `RELAYER_MAX_SPEND_PER_HOUR_WEI` | `5000000000000000` |
   | `RELAYER_MAX_GAS_PER_TX` | `5000000` |
   | `RELAYER_RECEIPT_TIMEOUT_MS` | `60000` |
   | `RELAYER_MIN_ACTION_DEADLINE_S` | `120` |
   | `RELAYER_MAX_REVERTS_PER_HOUR` | `2` |
   | `RELAYER_RECONCILE_S` | `30` |
   | `RELAYER_BALANCE_WARN_WEI` | `5000000000000000` |
   | `RELAYER_BALANCE_MIN_WEI` | `500000000000000` |
   | `RELAYER_BALANCE_POLL_S` | `60` |
   | `RELAYER_ASP` | `true` |
   | `RELAYER_ASP_DELAY_S` | `300` |
   | `RELAYER_ASP_CONFIRMATIONS` | `2` |
   | `RELAYER_ASP_LOG_RANGE` | `50000` |
   | `RELAYER_ASP_POLL_S` | `15` |
   | `RELAYER_ASP_PUBLISH_INTERVAL_S` | `60` |

   `RELAYER_DEPLOYMENT_FILE` is not set: `start.sh` uses the staged `contracts/deployments/4663/privacy.json` (pools,
   adapters, and the ASP's first block from its transactions). The volume is mounted at `/data`; one replica.

   **Secrets: you set them yourself**, from your own computer, never in a chat or a file:

   ```sh
   # copy the RELAY SIGNER's private key (0xd1dB…2964) in your wallet, then:
   pbpaste | railway variable set --service relayer --stdin RELAYER_SIGNER_KEY -p "$RAILWAY_PROJECT_ID" -e production
   # copy the OPERATOR's private key (0x8768…49Cc), then:
   pbpaste | railway variable set --service relayer --stdin RELAYER_ASP_KEY -p "$RAILWAY_PROJECT_ID" -e production
   pbcopy < /dev/null
   ```

   The relay refuses to start if `RELAYER_SIGNER_KEY` is not the key of `RELAYER_PROCESSOR`, if the two keys are the
   same, or without `RELAYER_ASP_KEY`.
10. **Lead: regenerate and deploy.** With `privacy.json` in place:

    ```sh
    node packages/chain/scripts/gen-deployments.mjs     # merges privacy.json; writes deployments.4663.ts and addons.4663.ts
    node apps/web/scripts/privacy-keys.mjs              # publishes the proving keys, prints VITE_PRIVACY_KEYS_SHA256
    ```

    Then deploy the relayer (`infra/railway/stage.sh relayer` → `railway up`, README), set `VITE_PRIVACY_KEYS_SHA256`
    for the web build and redeploy the web app, website and extension. The privacy products switch from Coming soon to
    Live by themselves: `addons.4663.ts` says `privacy: true` only when `privacy.json` has the registry and its pools.
11. **Verify:**
    - `cd contracts && OMEGA_DEPLOY_CONFIG=deploy/privacy.config.json OMEGA_DEPLOYMENT=deployments/4663/privacy.json
      forge script script/deploy/VerifyOmegaPrivacy.s.sol --rpc-url https://rpc.mainnet.chain.robinhood.com` →
      `checks failed 0`.
    - `curl -s https://relay.omegavault.tech/v1/health` → `"mode":"live"`, `"chainId":4663`, both accounts `"ok"`.
    - In the app, Privacy: deposit a small amount (e.g. 0.002 ETH), wait for "approved" (about 5 minutes: the operator
      publishes after `RELAYER_ASP_DELAY_S`), withdraw part of it through the relayer to a fresh address.

## Notes

- Quantum pool withdrawals are sent from the user's own wallet (they carry an ML-DSA-65 signature the relay does not
  send); exits from any pool are always sent from the depositor's wallet.
- Group swaps (`ShieldedBatchSwap`) are deployed but not offered on Robinhood Chain yet: they swap one token for
  another between two token pools (ETH pools take no part), and the add-on creates one token pool (USDG). The app says
  so on the Group swap tab. Shielded swaps (ETH ⇄ USDG) cover the same need.
- Private bridge-out uses ArbOS's `ArbSys.withdrawEth`; the claim on Ethereum follows the canonical bridge (about
  6.4 days).
