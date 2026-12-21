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

## Integration states

| Integration | State |
| --- | --- |
| Robinhood Chain (all current features) | Live, existing |
| Base ETH, USDC, WETH balances and receive (web) | Local (dev, e2e builds); fixture-tested |
| Base sends, signed in the user's wallet (web) | Local; fork-tested (ETH and USDC) |
| Base in extension, mobile, SDK | Unsupported |
| Production Base RPC | Blocked: needs a provider decision (cost, retention) |

## Next executable tasks, in order

1. Swaps on Base: the Omega swap router deployed on Base (founder signs), quotes from Base's Uniswap v3, the Omega fee
   to a Base fee collector, fork tests. Then the Robinhood Chain ↔ Base bridge both ways (Across), so `$OMEGA` can be
   bought from Base without a second token.
2. Vaults and privacy pools on Base: the same contracts deployed on Base (founder signs), proving keys unchanged,
   the relayer and association set for Base, fork tests; only after an independent review for mainnet funds.
3. Base activity (sent and received) and address-poisoning checks against it.
4. Base in the extension and the mobile app (same cells, same tests).
5. Fill the network scorecard with dated data, then the next network (BNB Chain or Ethereum) through the same steps.

## Operator actions (founder)

- Merge the Milestone A pull request when reviewed. It changes nothing in production builds.
- Before Base goes live: choose a production RPC provider for Base.
- npm: from January 2027 npm restricts tokens that bypass 2FA for direct publishing. The next SDK release needs npm's
  new flow (the `0.0.0-stage` versions on npm are npm's own placeholders from staged publishing, not Omega releases).
