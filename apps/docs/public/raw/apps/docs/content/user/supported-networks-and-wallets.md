---
title: Supported networks and wallets
section: user
order: 2
summary: Verified network facts for Robinhood Chain, Base and Arbitrum One, and how wallet support is decided.
status: Live
---

# Supported networks and wallets

We only list facts we have checked ourselves against a public node or official documentation.
Last verified: 2026-12-21.

## Networks

| Network | Chain id | What OMEGA does there today |
| --- | --- | --- |
| Robinhood Chain (mainnet) | 4663 (`0x1237`) | Live: reads, swaps through the Omega swap contract, bridges, HoodLock, vaults and stealth registration, signed by your own wallet. |
| Base | 8453 (`0x2105`) | Live in the web app: balances, receive, sends, swaps through the Omega swap contract on Base (Omega fee 0.30%) and quantum-resistant vaults (created in two steps), signed by your own wallet. Omega fees taken on Base are bridged to Robinhood Chain. Privacy pools for ETH and USDC are deployed on Base and open once the Base relayer runs ([Privacy and visibility](privacy-visibility.md)). `$OMEGA` stays on Robinhood Chain. |
| Arbitrum One | 42161 (`0xa4b1`) | Live in the web app since 22 Dec 2026: balances, receive, sends, swaps through the Omega swap contract on Arbitrum One (Omega fee 0.30%) and quantum-resistant vaults (created in one transaction), signed by your own wallet. Omega fees taken on Arbitrum One are bridged to Robinhood Chain. Agent wallets (`/agents`) since 22 Dec 2026; privacy pools are deployed and open in the web app once Omega's Arbitrum relayer runs, as on Base. `$OMEGA` stays on Robinhood Chain. |
| Robinhood Chain Testnet | 46630 (`0xb626`) | Canonical bridge and stealth registry. No Omega contracts deployed. |
| Local development chain (anvil) | 31337 | For development and tests only. Not a real network. |

| Network | Public RPC | Explorer |
| --- | --- | --- |
| Robinhood Chain | `https://rpc.mainnet.chain.robinhood.com` | https://robinhoodchain.blockscout.com |
| Base | `https://mainnet.base.org` | https://basescan.org |
| Arbitrum One | `https://arb1.arbitrum.io/rpc` | https://arbiscan.io |
| Robinhood Chain Testnet | `https://rpc.testnet.chain.robinhood.com` | https://explorer.testnet.chain.robinhood.com |

Public RPC endpoints are rate-limited. They can see your IP address and what you query.

Robinhood Chain is an Arbitrum Orbit chain. It settles to Ethereum.

:::details Technical detail
- ArbOS precompiles respond on both networks (`arbOSVersion()` = 116).
- Stylus (WASM contracts) is present, `ArbWasm.stylusVersion()` = 3, but new activations are paused on mainnet and
  testnet. OMEGA's vault verifier is therefore a Solidity contract.
- Gas is EIP-1559 style. Base fee observed around 0.02 gwei on mainnet.
- The `finalized` block tag works over RPC.
- Data availability: Ethereum blobs (per official docs).
- Full matrix with evidence: `docs/chain-support-matrix.md`.
:::

### How fast is "final"?

| Step | Typical time (from official docs) |
| --- | --- |
| Sequencer soft confirmation | under a second |
| Batch posted to Ethereum | minutes |
| Ethereum finality | about 13 minutes after posting |
| Withdrawal to Ethereum (canonical bridge) | about 6.4 days (the official docs round this to 7), then a claim on Ethereum |

OMEGA shows a transaction as **finalized** only after a finality check, not at soft confirmation.

### Base

- Choose **Base** with the network switch on the Overview, Send, Receive, Swap or Vaults page. Your address is the same as on
  Robinhood Chain; balances on each network are shown separately.
- Swaps on Base always go through the Omega swap contract on Base and pay the Omega fee shown (0.30%; 0.10% between
  stablecoins). There is no fee-free direct route on Base.
- Base fees include a small Ethereum data fee; OMEGA's network-fee estimate includes it.
- Vaults on Base are activated in two steps from your wallet. See [Vaults vs wallet balances](vaults-vs-wallet-balances.md#vaults-on-base).
- The Omega Wallet phone app does not offer Base yet. Base in the browser extension (balances, receive, sends and swaps
  through the Omega swap contract) is built and tested and arrives with a later extension release; version 0.1.4 does
  not have it. See [Browser extension](browser-extension.md#base).

### Arbitrum One

- Choose **Arbitrum One** with the network switch, as for Base. Your address is the same on every network.
- Swaps on Arbitrum One always go through the Omega swap contract there and pay the Omega fee shown (0.30%; 0.10%
  between stablecoins).
- Vaults on Arbitrum One are created in one transaction (Arbitrum One allows the gas this needs).
- Privacy pools on Arbitrum One are deployed (22 Dec 2026); the web app offers them once Omega's Arbitrum relayer runs, as on Base.
- In the browser extension, Arbitrum One follows Base: built and tested, and it arrives with a later extension release.

### Other networks

OMEGA's own features run on Robinhood Chain, and in the web app balances, sends, swaps and vaults also run on Base and
Arbitrum One (above).
Ethereum is used for canonical bridge deposits and claims. The partner
bridge Across can also deliver from Robinhood Chain to 13 more networks (Base, Arbitrum One, OP Mainnet, Polygon,
Unichain, Linea, World Chain, Ink, zkSync Era, BNB Chain, Avalanche, HyperEVM, Monad): see [Bridges](bridges.md) for
the assets on each. OMEGA does not offer its other features on those networks (apart from Base and Arbitrum One, above). New networks are added only through a
dedicated adapter with integration tests and review. We do not infer support from a brand name.

### Next networks: OP Mainnet, Unichain, Ethereum

Omega's contracts for OP Mainnet, Unichain and Ethereum are prepared and tested on copies of those networks, but not
deployed yet (Arbitrum One's core went live on 22 Dec 2026, above). Until they are, the app shows nothing new there. Once a network's contracts are
deployed, it offers what Base offers, feature by feature as each one is deployed:

- balances, receive and sends;
- swaps through the Omega swap contract on that network (Omega fee 0.30%; 0.10% between stablecoins), with the Omega
  fees bridged to Robinhood Chain;
- quantum-resistant vaults. On OP Mainnet, Unichain and Ethereum a vault takes two steps, as on Base, because those
  networks limit the gas of one transaction;
- privacy pools for ETH and USDC, once that network's relayer runs;
- agent wallets.

`$OMEGA` stays on Robinhood Chain.

## Wallets

**EIP-6963 injected wallets; specific wallets listed only after tested.**

- OMEGA discovers browser wallets that announce themselves with EIP-6963. It never overwrites
  `window.ethereum`.
- The OMEGA web app has its own built-in wallet (Live): open https://app.omegavault.tech, create or import one,
  nothing to install. Keys stay encrypted in your browser on this device and are never sent to OMEGA's servers.
- The OMEGA browser extension is Live for Chrome and Firefox, from the official GitHub release. See
  [Browser extension](browser-extension.md).
- No other wallet brand is listed as supported yet. A wallet is named here only after we test it end to end.
- WalletConnect (Reown) is Live in the web app since 18 Dec 2026: connect a phone wallet by scanning a QR code at
  https://app.omegavault.tech. Your wallet must accept Robinhood Chain (4663). OMEGA's own reads still use the official
  Robinhood Chain RPC. WalletConnect is in the web app only. The OMEGA phone app, [Omega Wallet](omega-wallet-app.md), is being prepared
  for the App Store and Google Play.
- OMEGA never asks you to type a seed phrase or private key into OMEGA to connect a wallet.

## Tokens and contracts we read

We have verified these Robinhood Chain contracts read-only. Listing them does not mean OMEGA supports every
action with them.

| Contract | Address |
| --- | --- |
| HoodLock RobinhoodLocker | `0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f` |
| WETH | `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` |
| USDG (6 decimals) | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` |
| Uniswap SwapRouter02 | `0xcaf681a66d020601342297493863e78c959e5cb2` |
| Uniswap v3 QuoterV2 | `0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7` |

The full list, with evidence for each entry, is in `docs/chain-support-matrix.md`.
