---
title: Changelog
section: changelog
order: 1
summary: Notable changes to OMEGA software, contracts and documentation.
status: Live
---

# Changelog

Dates are UTC. The website, web app (with its built-in wallet), docs and public API are live. OMEGA's core contracts are
deployed on Robinhood Chain mainnet (15 Dec 2026). The SDK is published on npm as `@omegavaultrh/*`.

## Unreleased

Nothing yet.

### 2026-12-22: Packages 0.4.0 on npm

- All nine `@omegavaultrh` packages move to 0.4.0 together, with Arbitrum One (42161) next to Robinhood Chain and Base:
  the MCP server's swap, send, balance, token, approval, stealth, bridge, agent wallet and privacy tools take
  `chainId` 42161; `omega_pay_request` pays x402 APIs in USDC on Arbitrum One from an agent wallet; `@omegavaultrh/chain`
  and `@omegavaultrh/sdk` carry the Arbitrum One deployments (core, privacy pools, agent wallet factories).

### 2026-12-22: Arbitrum One live

- Omega's core contracts are deployed on Arbitrum One (42161) and checked on chain: the fee table, the fee collector,
  the swap fee adapter, the Omega swap router, the quantum-safe signature checker (ML-DSA-65) and the vault factory.
- The web app offers Arbitrum One: balances, receive, sends, swaps through the Omega swap router (0.30%; 0.10% between
  stablecoins) and quantum-resistant vaults created in one transaction. Fees are bridged to Robinhood Chain.
- The MCP server's tools take `chainId` 42161: swaps, sends, token checks, balances, approvals, revokes, stealth sends,
  analysis and Across bridges from Arbitrum One. The Omega x402 facilitator settles USDC payments on Arbitrum One.
- The browser extension has Arbitrum One built and tested; it arrives with a later extension release.
- Privacy pools on Arbitrum One: ETH and USDC pools, classical and quantum-bound (registry
  `0xD120FD46D3E2FfD218f78836b59951cCd2fb39a1`). Deposits and emergency exits from your own wallet and through the MCP
  server; the web app opens them in production once Omega's Arbitrum relayer runs, as on Base.
- Agent wallets on Arbitrum One: the v2 factory at `0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14`, the same address as on
  Base, and the v1 factory at `0x71F38C389782BC5eFf04345e5342A9198b8cB841`. The web app (`/agents`), the MCP agent wallet
  tools and x402 payments in USDC from agent wallets accept Arbitrum One.

### 2026-12-22: Packages 0.3.0 on npm

- All nine `@omegavaultrh` packages move to 0.3.0 together: the SDK (`domain`, `crypto`, `chain`, `security`, `sdk`,
  `privacy`), the MCP server (`mcp`), the [agent framework tools](developers/agents.md#agent-frameworks-typescript)
  (`agent-tools`) and the new [x402 seller middleware](developers/agents.md#selling-an-api-per-call-seller-middleware-and-the-omega-facilitator)
  (`x402-seller`).
- [AI agents (MCP)](developers/agents.md): 33 tools (21 read and unsigned-build tools, 3 local privacy tools, 9 more
  with the agent's own key). Swaps, sends, balances, token checks, approvals, revokes and stealth sends take a `chainId`
  (Robinhood Chain and Base); bridges leave Ethereum, Base and Robinhood Chain; the transaction check opens agent wallet
  calls; privacy pool deposits can be taken out again (`omega_privacy_notes`, `omega_privacy_ragequit_build`,
  `omega_privacy_withdraw_build`).
  Version 2 agent wallets: rolling limits, requests above the caps that the owner approves or rejects
  (`omega_agent_wallet_proposals`, `omega_agent_proposal_build`, `omega_agent_proposal_status`, `omega_agent_propose`,
  `omega_agent_proposal_cancel`) and privacy notes. [Strategies](developers/agents.md#strategies-dca-limit-orders-rebalancing)
  (DCA, limit orders, rebalancing) run inside the wallet's caps. `omega_pay_request` pays x402 APIs in USDC on Base or
  USDG on Robinhood Chain from the agent wallet.
- `@omegavaultrh/chain` and `@omegavaultrh/sdk`: version 2 agent wallet reads and builders, request lookups that adapt
  to what the RPC accepts, and the agent wallet index on the public API client.
- `@omegavaultrh/x402-seller`: answer HTTP 402 with a price in USDC on Base or USDG on Robinhood Chain, verify the
  payment with a facilitator before the handler runs and settle it after. Fetch and Node `http` adapters, no
  dependencies.
- The release script publishes all nine packages in one run.

### 2026-12-21: Agent wallets, Omega on Base

- [AI agents (MCP)](developers/agents.md): `@omegavaultrh/mcp` 0.2.0. Agents can hold their own key and operate an
  Omega agent wallet with on-chain spend caps set by their owner (per transaction and per period, allowlisted
  contracts and recipients, key expiry, pause). 20 tools.
- Base: Omega's contracts are deployed and verified on Base. In the web app: balances, sends, swaps through the Omega
  swap contract and quantum-resistant vaults (created in two steps). Omega fees on Base are bridged to Robinhood Chain
  for the 40/50/10 split.

### 2026-12-21: Vaults on Base

- Quantum-resistant vaults also work on Base in the web app: the same vault, keys, 24-word backup, withdrawals (Omega
  fee 0.10%) and recovery as on Robinhood Chain. Activation takes two steps from your wallet, because Base limits the
  work of one transaction. See [Vaults on Base](user/vaults-vs-wallet-balances.md#vaults-on-base).

### 2026-12-21: Base in the web app

- The web app works on [Base](user/supported-networks-and-wallets.md#base) (chain 8453) as well as Robinhood Chain:
  balances, receive, sends and swaps, signed by your own wallet. Swaps on Base go through the Omega swap contract on
  Base and pay the Omega fee (0.30%); those fees are bridged to Robinhood Chain and split there like every other Omega
  fee. Privacy pools and `$OMEGA` stay on Robinhood Chain (vaults on Base: above). The extension and the phone app do not offer Base yet.

### 2026-12-21: Omega for AI agents

- [AI agents (MCP)](developers/agents.md): `@omegavaultrh/mcp` on npm gives AI agents (any MCP client)
  16 read-only tools for Robinhood Chain: swap quotes and swaps of any token through the Omega swap contract, bridging
  with Across, sends, stealth sends, HoodLock, approval scans and revokes, token risk checks, transaction checks and
  vault reads. The tools return unsigned transactions; the agent's own wallet signs. Install with
  `npx -y @omegavaultrh/mcp`.
- `llms.txt` at the docs root for agents.

### 2026-12-20: Bridging from Robinhood Chain with Across always pays out; SDK on npm

- Across transfers from Robinhood Chain now pay at least 0.05% to the relayer (about 0.0005 ETH per 1 ETH), so a
  relayer always picks them up. Some Across quotes from Robinhood Chain were below 0.02%, and relayers left those
  unpaid until they were refunded hours later. The extra goes to the relayer, not to Omega, and the route shows it.
  Web app, browser extension 0.1.4 and SDK 0.1.1.
- The web app's bridge popup says "Taking longer than usual" after 2 minutes without a payout, with the time a refund
  would start.
- The [Omega SDK](developers/sdk.md) is on npm: six MIT packages under `@omegavaultrh`.

### 2026-12-20: Browser extension guide, `$OMEGA` in the extension

- New guide: [Browser extension](user/browser-extension.md). Install OMEGA for Chrome or Firefox from the official
  GitHub release, check the files against `SHA256SUMS`, rebuild it byte for byte, and see every permission it asks for.
- New page: [Omega Wallet app](user/omega-wallet-app.md), OMEGA's phone wallet, being prepared for the App Store and
  Google Play.
- The extension shows the official `$OMEGA` by its address, with its verified logo, in your balances and the token
  picker. The Rewards screen shows `$OMEGA` as Live with the full official address and links to Pons and the explorer.
  Any other token that calls itself OMEGA gets a warning wherever it is picked, swapped or approved.

### 2026-12-19: 40/50/10 split and `$LOCK` buyback live

- The `$LOCK` buyback add-on is deployed on Robinhood Chain: `BuybackExecutor` (`0xAa22…6af6`), `BurnVerifier`
  (`0x2289…E401`) and the `$LOCK` / WETH market adapter (`0xD8D1…B40A`), and the buyback reserve is bound to the
  executor. Anyone can now settle a fee receipt once it is an hour old, which splits it 40% buyback reserve / 50% reward
  distributor / 10% team ledger. Buybacks buy `$LOCK` on its Uniswap v3 LOCK/WETH pool and burn it. Weekly rewards for
  `$OMEGA` lockers are still launching soon.

### 2026-12-18: Omega fees on Ethereum deposits

- Omega's fee contracts are deployed on Ethereum (no admin beyond the fee owner's governed table). Deposits from
  Ethereum into Robinhood Chain with the official bridge or Across carry a 0.10% Omega fee, shown before you approve;
  the fee is forwarded to Omega's bridge fee contract on Robinhood Chain. USDC over Across from Ethereum has no fee for now.

### 2026-12-18: Omega fee on Relay

- The Omega Relay contract is deployed (`0xE5f2…4b87`, no owner). Relay transfers from Robinhood Chain go through it
  and carry a 0.10% Omega fee, shown before you approve; the rest goes to Relay unchanged.

### 2026-12-18: vault recovery delay "None"

- A second vault factory is deployed on Robinhood Chain (`0x5ba3…c152`, no owner, same ML-DSA-65 verifier). New vaults
  come from it and may choose **no waiting time** for recovery: whoever holds the 24 words can then take over the vault
  at once, with no time for a device to cancel. 2 days or more stays the recommended setting. Vaults from the first
  factory keep their 2-day minimum and work as before.

### 2026-12-18: shielded swaps, WalletConnect, Across to 14 networks

- **Shielded swaps** are live: a privacy-pool note is spent straight into a swap on Robinhood Chain and the output
  goes into a new note. Omega fee 0.50%. Tokens, amounts, route and time stay public. See [Swaps](user/swaps.md).
- **WalletConnect** (Reown) is live in the web app: connect a phone wallet by QR code at
  [app.omegavault.tech](https://app.omegavault.tech). It is not in the phone app, which is coming soon. Browser
  wallets (EIP-6963) keep working. See [Supported networks and wallets](user/supported-networks-and-wallets.md).
- **Across** now goes from Robinhood Chain to 14 destinations: Ethereum, Base, Arbitrum One, OP Mainnet, Polygon,
  Unichain, Linea, World Chain, Ink, zkSync Era, BNB Chain, Avalanche, HyperEVM and Monad. Assets depend on the
  destination; USDG arrives as native USDC. The 0.10% Omega fee applies, shown before you sign. See
  [Bridges](user/bridges.md).
- Launching soon: Omega fees on the
  Ethereum side of bridge deposits and claims.

### 2026-12-17: privacy pools are live

- OMEGA privacy pools for ETH and USDG, and Quantum Privacy Pools (each spend also needs a post-quantum ML-DSA-65
  signature), are live on Robinhood Chain (deployment plan `0x2959e5ec…ddf077`, `contracts/deployments/4663/privacy.json`).
  See [Privacy and visibility](user/privacy-visibility.md) and [Contracts](developers/contracts.md).
- **Private sends** (to a receive code or a stealth address) and **private bridge-out** (from a pool straight into the
  official withdrawal to Ethereum) are live.
- The **OMEGA relayer** is live at `relay.omegavault.tech`. It can send a withdrawal or private action for you and
  runs the pools' approval service (ASP). You can always send from your own wallet instead.
- Proofs are PLONK on BN254 over the public Hermez Powers of Tau: no setup ceremony, no Omega setup secret, and anyone
  can rebuild the verifiers from the repository.
- **Shielded swaps** are live since 18 Dec 2026 (the swap route was switched on and checked on chain).
- Amounts are public in every privacy action. What a pool hides is which deposit a withdrawal came from.
- Privacy fees from the fee table apply now: 0.25% on pool deposits, 0.10% on private sends and private bridge-out.

### 2026-12-16: Omega swaps are live

- Swaps now run through the Omega swap contract (`OmegaSwapRouter`, `0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b`) on
  Robinhood Chain, for any token: Uniswap v2, v3 and v4 and Pons. See [Swaps](user/swaps.md).
- Omega fee: 0.30%, or 0.10% between stablecoins, taken in ETH or USDG and shown before you sign. Swaps to ETH pay
  plain ETH.
- A new trading venue waits a public 2-day period. The earlier swap adapter stays deployed but is optional.

### 2026-12-16: the wallet moves into the web app

- The wallet now lives in the browser: open [app.omegavault.tech](https://app.omegavault.tech) to create or import a
  wallet, with nothing to install. Keys are encrypted in your browser and never sent to OMEGA's servers.
- The browser extension download is withdrawn from the website while the extension is in review for the Chrome Web
  Store. The extension is now labelled Coming soon. Old links to omegavault.tech/extension now point to the web app.
- The privacy policy now describes the web app's built-in wallet.

### 2026-12-16: remove a device, replace the recovery kit

- Vaults on the website now list every device key the vault ever had (read from the vault itself) and let an
  active device **remove** another device, or itself, as long as one stays active. See
  [Device pairing](user/device-pairing.md).
- **Replace the recovery kit**: make a new kit, open it once to prove it works, and approve the change with a
  device. The old kit stops working and a waiting recovery is cancelled. See [Recovery](user/recovery.md).
- Neither step has an Omega fee. Your wallet only pays the network fee.
- Swap reviews (website, extension, phone) compare each pool's price with its 30-minute average and warn when the
  price just moved against you. See [Swaps](user/swaps.md).

### 2026-12-15 (later): core contracts live on Robinhood Chain

- OMEGA's core contracts are deployed on Robinhood Chain mainnet (4663): fee table, fee collector, 40/50/10 revenue
  split with its buyback reserve, reward distributor and team ledger, vault factory with the ML-DSA-65 verifier, the
  official-bridge, Across and send fee contracts, the any-token swap contract with its Pons venue, and the pool
  registry. Official addresses: [Contracts](developers/contracts.md).
- Live now: vaults (create, deposit, withdraw) and the fee table. The 40/50/10 split contract is deployed, but
  fees wait in the FeeCollector until the `$LOCK` buyback contract is connected. Omega fees apply to
  official-bridge withdrawals, Across, HoodLock locks, sends through Omega and vault withdrawals (0.10% each).
- The any-token swap contract waits a public 2-day period. (Replaced on 16 Dec by the Omega swap router, now live:
  see above.)
- Not deployed yet: `$LOCK` buyback and burn, the `$OMEGA` eligibility contract, privacy pools and Omega's own bridge.

### 2026-12-15

- Fee table starting values published (swap 0.30%, cap 1.00%).
- Vaults use the Solidity ML-DSA-65 verifier (about 7.2M gas per check), because new Stylus activations are paused
  on Robinhood Chain.
- Canonical bridge, Across and Relay live, signed in your own wallet. HoodLock lock, extend and withdraw live.
- Public API at `https://api.omegavault.tech/v1` with fee table, activity, HoodLock statistics and CSV/JSON exports.

### 2026-12-14

- Repository created. Robinhood Chain facts verified read-only: mainnet chain id 4663, testnet 46630, Arbitrum
  Orbit with Stylus present (new activations later found paused).
- HoodLock `RobinhoodLocker` on 4663 verified read-only as the external dependency for reward eligibility.
- `@omega/domain`: exact amounts, 40/50/10 split with dust carry, transaction lifecycle, error taxonomy, feature
  maturity registry. Local unit tests.
- Economics contracts (fee intake, 40/50/10 router, buyback reserve and executor, burn verifier, reward
  distributor, team ledger, HoodLock eligibility adapter) in local development. Not deployed.
- ML-DSA-65 Stylus verifier in local development. Not deployed (later put on hold, see 2026-12-15).
- Documentation portal content: user docs, developer docs, legal pages, status page.

## Format

Each release entry will list: version, date, channel (local, testnet, production), changed components, contract
deployments with addresses and verification links, breaking changes, and security fixes.
