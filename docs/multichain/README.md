# Multichain

Omega as a wallet people open every day on more than one network, with Robinhood Chain as its home: the only place
for `$OMEGA`, vaults, privacy pools and the protocol economy. Other networks are added read-only first, through one
EVM engine, and nothing is moved, converted or routed through Robinhood Chain without the user asking.

Status (2026-12-21): **Milestone A in progress.** Base is available in local, development and e2e builds of the web
app as balances, receive and a send preview. Signing on Base is off. Production builds are unchanged.

| Document | What it holds |
| --- | --- |
| [baseline.md](baseline.md) | What runs today, with evidence, risk and the next test; baseline commands and failures |
| [capability-matrix.md](capability-matrix.md) | Every network x client x operation cell (generated from code) |
| [milestone-a.md](milestone-a.md) | The Base vertical slice: acceptance walkthrough A–F, how to run it, evidence, limits |
| [privacy-map.md](privacy-map.md) | Who receives what when a network is read, and what the user controls |
| [network-scorecard.md](network-scorecard.md) | The method for choosing the next networks, with the data still missing |
| [checkpoint.md](checkpoint.md) | Where the work stands and the next executable task |

## Source of truth

| What | File |
| --- | --- |
| Network identities (CAIP-2) and capability cells | `packages/domain/src/networks.ts` |
| Chain metadata (RPC, explorer, finality, evidence) | `packages/chain/src/chains.ts` (`BASE_MAINNET`, `WALLET_VIEW_CHAINS`) |
| Network view, balances per network, honest total | `apps/web/src/flows/multichain.ts` |
| Base send preview (fee, simulation, binding) | `apps/web/src/flows/basePreview.ts` |
| UI | `apps/web/src/components/Networks.tsx`, `apps/web/src/components/BaseSendPreview.tsx` |
| Content-Security-Policy (Base RPC only outside production) | `apps/web/csp.config.ts` (`WALLET_VIEW_RPCS`) |

## Rules this work keeps

- A cell changes only in a reviewed code change. Remote configuration cannot add a network, an endpoint, a contract
  or a signing right.
- Production shows only `reviewed_pilot` and `live` cells. Base is `local` until release gates G1 and G2 pass.
- The built-in wallets sign only on their own chain lists (`WALLET_SIGN_CHAINS` in the web app and the extension),
  and the app never asks an external wallet to switch to a read-only network. Tests hold both.
- Nothing old is shown as current: every network row has its own age, and a total says what it leaves out.
- Unsupported operations say where they are available. There is no silent fallback to a public action.
