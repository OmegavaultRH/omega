# Network scorecard

How the next networks are chosen. Scores are filled only from dated, linked data; a missing number is written as
missing, never estimated. Security blockers override any score.

## Method (100 points)

| Criterion | Points | Data to collect (30- and 90-day trends) |
| --- | ---: | --- |
| Observed user demand | 25 | Opt-in requests, support requests, watch-only lookups per network (Omega's own, consented, aggregated) |
| Wallet and spot activity | 20 | Active addresses (bots and incentive farms discounted), DEX spot volume, stablecoin transfer count |
| Reachable liquidity and route quality | 15 | Across/Relay routes from Robinhood Chain, quote spreads, fill rates |
| Security and integration readiness | 15 | Official RPC and finality docs, reorg history, OP/Arbitrum stack maturity, simulation support |
| Incremental engineering effort | 10 | Same EVM engine? Native signing needed? Fee model differences |
| Ongoing unit economics | 10 | RPC cost per active user, fee reliability, withdrawal usability |
| Distribution partners | 5 | Named, real integrations only |

Address counts are never added up into a unique-user estimate.

## Current working order (to be scored)

| Wave | Networks | State |
| --- | --- | --- |
| Home | Robinhood Chain | Live |
| Wave 1 | Base (first), BNB Chain, Ethereum, Arbitrum One, Polygon PoS | Base: Milestone A slice (local). Others: not started |
| Wave 2 (evaluate) | Avalanche C-Chain, OP Mainnet, HyperEVM (not HyperCore), Monad, Abstract, Linea | Not started |
| Parallel track | Solana (own signing and transaction engine) | Not started |
| Later | Bitcoin, TRON, Sui, TON, XRP Ledger (native only, no wrapped substitutes) | Not started |

Facts already in the repo that feed the scores:

- Across from Robinhood Chain reaches 14 destinations, Base, BNB Chain, Ethereum, Arbitrum, Polygon, HyperEVM and Monad
  among them (`PARTNER_DESTINATIONS` in `packages/chain/src/across.ts`).
- Base: chain id 8453, public RPC rate-limited and not for production, OP Stack data fee on every transaction
  (verified 2026-12-20; [milestone-a.md](milestone-a.md)).

- Checked on chain 2026-12-21 ([next-chains.md](next-chains.md)): per-transaction gas cap 2^24 on Base, OP Mainnet,
  Ethereum and BNB Chain, about 32M on Arbitrum One, 2^25 on Polygon PoS; Uniswap v3 / v4 / v2, the ERC-5564 announcer
  and an Across SpokePool on all five; Across routes to Robinhood Chain for ETH, WETH and USDC from Arbitrum, OP and
  Ethereum, only bridged ETH from BNB Chain, and WETH / USDC (no POL) from Polygon.

## Missing data (next research task)

Every activity, liquidity and cost number above. Sources to read and date: https://defillama.com/chains,
https://defillama.com/dexs/chains, each network's official docs, Across and Relay route data, and Omega's own opt-in
counts once a network view ships.
