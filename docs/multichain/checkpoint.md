# Checkpoint

Updated 2026-12-21. Read this first to resume.

## Done

- Milestone A (PR #96): Base read-only views, the capability matrix, and the acceptance walkthrough A–F passing in
  Chromium ([milestone-a.md](milestone-a.md)).
- Base sends (branch `multichain/base-tokens-send`): Base tokens (ETH, USDC from Circle's list, WETH predeploy), the
  same send form, checks and wallet step as Robinhood Chain, the OP Stack data fee in every Base fee estimate, the
  built-in web wallet signing on 8453, and external wallets switched to Base when a Base send needs it. Evidence:
  `multichain_base_send_fork` sends 0.1 ETH and 12.5 USDC on a local anvil fork of Base and reads the recipient's
  balances on chain.
- Base deployment (2026-12-21, signed by the founder on `/admin/deploy`): the Base core (35 steps, `VerifyOmegaBase`
  71/71 on chain) and the privacy add-on (17 steps, `VerifyOmegaPrivacy` 71/71), in `contracts/deployments/8453/` and
  `packages/chain/src/deployments.8453.ts`. Swap router `0x8d8C7234DCbD26C1F80730FE79EDEF5A3ee946C3`, payments fee sink
  `0x4B0DDB35Fd1C1b4c9Aca3F2892bDbFCa886078EB`, fee forwarder (Across → Robinhood Chain)
  `0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2`.
- Base live in the production web app (branch `base/live-swaps`): balances, watch, receive, sends, pre-sign checks and
  swaps (through the Omega swap router, Omega fee 0.30% / 0.10% between stablecoins). The capability cells are `live`,
  the production CSP and host header allow `https://mainnet.base.org`, and the privacy policy lists it. Evidence:
  - the production bundle, served locally, quoted 0.01 ETH → USDC on real Base through the real router (about
    15.03 USDC, Omega fee 0.00003 ETH, route Uniswap v3 0.01%); the swap transaction the page built, simulated with
    `eth_call` from a funded Base address, succeeds (gas estimate about 350k; data fee read from the GasPriceOracle
    by the page itself). Nothing was signed or sent;
  - `multichain_base_swap_fork` now runs against the REAL deployed contracts on an anvil fork of Base (ETH → USDC and
    USDC → ETH through the real router, exactly 0.30% to the real payments sink, router left empty). The old
    deploy-on-the-fork rehearsal stays available with `OMEGA_E2E_BASE_FRESH_DEPLOY=1`.

- Vaults on Base in the web app (branch `base/vaults`): the Vaults page network switch, two-step activation through
  the deployed `OmegaVaultFactoryStaged` (resume after closing the page, cancel), deposits, ML-DSA-65 withdrawals with
  the 0.10% fee to the Base payments sink, recovery with the 24 words; the write gate admits only the staged factory's
  `submitProof` / `cancelStage` and the vault's own functions with an explicit gas limit below 2^24. Cells
  `vault_deposit`, `protected_withdrawal`, `recovery` are `live` for the web app. Evidence: the app's possession
  digest equals the deployed factory's (`OMEGA_LIVE=1 pnpm vitest run packages/chain/src/stagedVault.live.test.ts`,
  read-only); `multichain_base_vault_fork` on an anvil fork of Base with the real contracts (step 1 7.46M gas, step 2
  11.20M, withdrawals about 7.3M each, initiateRecovery 14.69M, all below 16,777,216). Details:
  [base-vaults-privacy.md](base-vaults-privacy.md#vaults-on-base-in-the-web-app).
- Base privacy pools in the app (branch `base/privacy`): pool keys per chain (USDC on Base), a relayer + ASP per
  chain (`VITE_PRIVACY_RELAYER_URL_8453`, Railway service `relayer-base` at `relay-base.omegavault.tech`, not created
  yet), a proving-key manifest bound to 8453, the privacy page's Robinhood Chain / Base switch and the shielded swap
  shown as "opens on <date>" until the Base router is on. The Base `private_*` cells are `local` and turn `live` in a
  build with the Base relayer URL. Evidence: `node apps/web/e2e/base-privacy-fork.mjs` against the REAL Base pools on
  an anvil fork (results in [base-vaults-privacy.md](base-vaults-privacy.md) "Tests").
- Next chains prepared (branch `multichain/next-chains`, [next-chains.md](next-chains.md)): the Base deployment
  generalised into one remote-chain phase (`DeployOmegaRemote`, `plan.mjs --remote`; Base plans re-derive unchanged),
  verified configs for Arbitrum One, OP Mainnet and Ethereum (core + privacy), plans rehearsed on forks of each and the
  Base fork suites passing on all three (11/11 each). Local builds show the three networks read-only. Nothing deployed.
  BNB Chain and Polygon PoS evaluated: blocked on fee bridging (no Across route to 4663 for their native tokens).

## Integration states

| Integration | State |
| --- | --- |
| Robinhood Chain (all current features) | Live, existing |
| Base ETH, USDC, WETH balances, watch and receive (web) | Live |
| Base sends, signed in the user's wallet (web) | Live; fork-tested (ETH and USDC) |
| Base swaps through the Omega swap router (web) | Live; real router fork-tested and quoted on Base |
| Base contracts (core, privacy pools, staged vault factory) | Deployed and verified on chain (71 + 71 checks) |
| Base vaults in the app (web) | Live; real factory fork-tested (create in two steps, deposit, withdraw with fee, recovery) |
| Base privacy pools in the app | Wired and fork-tested; cells `local` until the Base relayer runs and `VITE_PRIVACY_RELAYER_URL_8453` is set (then `live`). The privacy tools page stays hidden in production web builds (owner decision 2026-12-17) |
| Bridging from Base | Unsupported (Robinhood Chain → Base is offered) |
| Base in extension, mobile, SDK | Unsupported |
| Production Base RPC | The public endpoint `https://mainnet.base.org` (rate limited, best effort; see below) |

## Next executable tasks, in order

1. Production Base RPC: a dedicated provider (or a second endpoint as fallback) instead of the public
   `https://mainnet.base.org`. In local runs of the production bundle, 2 of 5 Base swap quotes did not arrive within
   two minutes (the others in 3 to 13 s), most likely the public endpoint's rate limit; Base's own docs call it
   unsuitable for production apps. Change `BASE_MAINNET.rpcUrls`
   (`packages/chain/src/chains.ts`) and `BASE_RPCS` (`apps/web/csp.config.ts`) together, regenerate the host header,
   update the privacy policy entry.
2. Base vault reads on the public Base RPC: the vault's device list and "Import vault" search `eth_getLogs`, which the
   public endpoint limits (Import falls back to the factory's own vault list; the device list does not yet). A
   dedicated Base RPC (task 1) settles both.
3. Privacy pools on Base: done in the app; the founder runs the Base relayer (below).
4. The bridge from Base to Robinhood Chain (Across), so `$OMEGA` can be bought from Base without a second token.
5. Base activity (sent and received) and address-poisoning checks against it; token approvals on Base
   (`approval_management`, planned).
6. Base in the extension and the mobile app (same cells, same tests; their CSP and network lists too).
7. Deploy Arbitrum One, then OP Mainnet, then Ethereum (lean phase first), founder steps in
   [next-chains.md](next-chains.md); then wire each chain into the app as Base was.
8. BNB Chain / Polygon PoS: a fee-conversion step (or fees only in bridgeable tokens) before their plans.

## Operator actions (founder)

- Base privacy relayer: create the Railway service `relayer-base` (`infra/railway/README.md` "Relayer on Base"), fund
  the relay signer `0xd1dB…2964` and the privacy operator `0x8768…49Cc` on Base, set their keys and a keyed Base RPC
  as secrets, add the DNS record for `relay-base.omegavault.tech`, then set `VITE_PRIVACY_RELAYER_URL_8453` on Vercel and
  redeploy the web app. Decide whether the privacy tools page comes back in the web app (`PRIVACY_TOOLS_OPEN`).
- `enableRouter(0x2626…e481)` on the Base OmegaSwapFeeAdapter after 23 Dec 2026, 02:45 UTC (anyone may call it) to
  open shielded swaps on Base.

- Merge `base/live-swaps` when reviewed and deploy the web app: that is what turns Base on in production (the
  host header in `infra/vercel/omega-app/vercel.json` already allows the Base RPC).
- Merge `base/vaults` and deploy the web app: that turns vaults on Base on in production.
- Choose a production RPC provider for Base (cost, data retention).
- Base fees wait in the Base sinks and FeeCollector until someone flushes the sinks and calls `settleAndBridge` on
  the fee forwarder (anyone can, with an Across quote). `services/base-fee-keeper` does this on a schedule. Run it
  with a small hot wallet that holds a little Base ETH for gas ([runbook](../runbooks/base-fee-keeper.md)).
- npm: from January 2027 npm restricts tokens that bypass 2FA for direct publishing. The next SDK release needs npm's
  new flow (the `0.0.0-stage` versions on npm are npm's own placeholders from staged publishing, not Omega releases).
