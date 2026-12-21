# Milestone A: Base beside Robinhood Chain (web app)

The web app is the most mature client (live on app.omegavault.tech, the largest test suite, the built-in wallet and
WalletConnect), so the first network beyond Robinhood Chain goes there. Scope: read-only Base, a send preview with a
simulation, no signing.

## What a user can do (local, development and e2e builds)

- Switch the home screen between **Robinhood Chain**, **Base** and **All networks**. The choice is saved.
- See ETH per network, each with its own age, and one total that says when it leaves a network out or includes an
  older balance.
- Receive on Base: the exact network (Base, chain 8453), the address and QR code, and a warning that the same-looking
  address does not mean an exchange supports Base.
- Preview an ETH transfer on Base: recipient (checksum, zero address and own-address checks), the maximum fee (Base
  execution fee plus the Ethereum data fee from the OP Stack GasPriceOracle), the network, the balance after and a
  simulation (`eth_estimateGas` and `eth_call` at a block). "Sign and send" is off and says why.
- Open Vaults on the Base view: a plain note says vaults are on Robinhood Chain only. No other action is offered.

Production builds at the time showed none of this (Base cells were `local`). Since 2026-12-21 these Base cells are
`live` and the production CSP allows the Base RPC ([checkpoint.md](checkpoint.md)).

## Acceptance walkthrough

Run: `cd apps/web && node e2e/run.mjs --only multichain_base` (builds the app, serves it, runs Chromium). Both
networks are synthetic fixtures served by page routes (`apps/web/e2e/multichain.mjs`); no request reaches a public RPC,
and any send method fails the test.

| Step | What the test checks | Result 2026-12-21 |
| --- | --- | --- |
| Robinhood regression | The default view reads Robinhood Chain only and sends no request to Base | Pass |
| A | All networks: Robinhood 2.0 ETH, Base 0.5 ETH, labeled rows, total 2.5 ETH marked current | Pass |
| B | Receive on Base shows chain 8453 and the warning; the preview shows network, recipient, amount, fee, balance after and a passed simulation; signing is off with its reason | Pass |
| C | Changing the account during a preview makes it unusable ("Out of date"); a new preview uses the new account's balance; switching the network removes the Base preview; request ids drop late answers | Pass |
| D | Base RPC lost: Base keeps its last balance, struck through with its time, and a Retry; the total leaves Base out and says so; Robinhood stays current. RPC back: Retry reconciles to 2.5 ETH | Pass |
| E | Vaults on the Base view: "available on Robinhood Chain only", no deposit, send or create button | Pass |
| F | Reload: the network choice is kept; no new key, vault, words or seed storage appears | Pass |
| Phone | 390 px: no sideways scroll on the all-networks view; the Base preview renders | Pass |

Screenshots (desktop 1440 px and phone 390 px) are written to `apps/web/shots/multichain-*.png` by the same run.

## Other checks run

| Command | Result |
| --- | --- |
| `pnpm exec vitest run` (whole repo) | 2077 passed, 19 skipped |
| `pnpm -r --filter "./packages/*" --filter ./apps/web --filter ./apps/extension exec tsc --noEmit -p .` | clean |
| `cd apps/mobile && npx tsc --noEmit -p .` | clean |
| `node e2e/run.mjs --only connect_overview,vault_create_verify,security_lookalike,keyboard_only,reduced_motion,multichain_base` | pass |
| One read-only preview against the real Base RPC (temporary test, removed) | gas 21,000, data fee read from the oracle, simulation passed |

Baseline failures, identical on `main` without this change (not caused by it): `swap_review_rejected`,
`send_one_click_rejected` (the synthetic e2e account now holds a real 0.000842 ETH on mainnet, so the "not enough"
path the test expects no longer happens) and `plain_errors` (expects a local Omega API on :3500).

## Security and privacy notes

- **No new signing right.** Base is not in `CHAINS` (the support matrix), so `checkNetwork(8453, 'write')` fails, the
  built-in wallets' `WALLET_SIGN_CHAINS` do not contain it, and `switchNetwork(8453)` is refused for external wallets.
  Tests: `packages/chain/src/chain.test.ts`, `packages/chain/src/eip.test.ts`,
  `apps/web/src/wallet/builtin/provider.test.ts`.
- **Pinned chain identity.** Every read goes through the chain-checked transport: an endpoint that answers with another
  chain id is refused (tested with a fake RPC claiming chain 1).
- **Opt-in data flow.** The Base RPC receives the address only after the user picks Base or All networks
  ([privacy-map.md](privacy-map.md)).
- **Public RPC.** `https://mainnet.base.org` is, in Base's own words, "free, rate limited, and best effort" and "not
  suitable for production apps". A production release needs a provider choice (cost, retention, fallback).

## Not done in this milestone

- Base token balances (ERC-20) and Base activity history. The network table is ETH only.
- Address-poisoning detection against the user's past recipients on Base (needs Base history).
- Signing on Base (gate G2: disposable signing tests with immutable review binding).
- Base in the extension, the mobile app and the SDK (cells say `unsupported`).
