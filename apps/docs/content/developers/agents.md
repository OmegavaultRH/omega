---
title: AI agents (MCP)
section: developers
order: 2.5
summary: Let AI agents swap, check tokens and check transactions on Robinhood Chain through Omega, with an MCP server. Read-only and unsigned.
status: {{status:mcpOnNpm}}
---

# AI agents (MCP)

:::unless mcpOnNpm
> **Status: Launching soon.** The MCP server is built and tested in the OMEGA repository (`packages/mcp`) but is
> **not on npm yet**, so the `npx` command below does not work until it is published. Until then, run it from the
> repository: `node packages/mcp/src/bin.ts`.
:::
:::when mcpOnNpm
> **Status: Live.** `@omegavaultrh/mcp` is published on npm.
:::

`@omegavaultrh/mcp` is an [MCP](https://modelcontextprotocol.io) server. It gives an AI agent (any MCP client) Omega's swap routing, Across bridging, checked sends and stealth sends, approval cleanup, HoodLock locks,
vault reads, token risk checks and transaction checks on Robinhood Chain, as tools it can call.

It is **read-only and unsigned**. The tools return quotes, checks and unsigned transactions. The agent's own wallet
signs and sends them; Omega never holds keys and never signs.

## Install

```json
{
  "mcpServers": {
    "omega": { "command": "npx", "args": ["-y", "@omegavaultrh/mcp"] }
  }
}
```

Set `OMEGA_RPC_URL` to use your own Robinhood Chain
RPC instead of the public one. Needs Node 20.19 or later.

## Tools

| Tool | What it does |
| --- | --- |
| `omega_overview` | Omega's contracts, live swap fees, $OMEGA and the pinned tokens. Agents call it first. |
| `omega_swap_quote` | Best route through the Omega swap contract (Uniswap v2, v3, v4 and Pons) with the Omega fee, the minimum received and the price impact |
| `omega_swap_build` | The unsigned transactions for that swap: an exact-amount approval when the allowance is too low, then the swap. Every check runs on the built transaction. |
| `omega_token_risk` | Whether a token can be sold, the owner's powers (mint, pause, blacklist, fees), upgradeable proxies and liquidity. Levels: low, medium, high, blocked. |
| `omega_token_info` | Name, symbol, decimals and a risk summary |
| `omega_analyze_transaction` | Decodes and simulates any transaction and flags drains, unlimited approvals, lookalike addresses and failed simulations |
| `omega_balances` | ETH and token balances |
| `omega_hoodlock_locks` | HoodLock locks an address owns |
| `omega_bridge_quote` | Across quote from Robinhood Chain to Ethereum, Base, Arbitrum and 11 more chains (ETH, WETH, USDG): what arrives, every fee including the Omega Across fee and the relayer fee floor, expected arrival |
| `omega_bridge_build` | Unsigned Across deposit through the Omega Across contract (exact approval first for WETH/USDG), every field checked against the request |
| `omega_send_build` | Unsigned ETH or token transfer after recipient checks: mistyped checksums, burn addresses, token contracts, contracts, look-alike (poisoned) addresses against the account's own history and `knownRecipients`; balance and gas checked |
| `omega_approvals_scan` | Who can spend an address's tokens: every approval, flagged when unlimited, to an unknown contract or to a non-contract |
| `omega_revoke_build` | Unsigned revokes (allowance to 0) for given token/spender pairs, each simulated |
| `omega_hoodlock_build` | Unsigned HoodLock lock (with exact approval and the Omega fee), extend or withdraw, with the terms and every pre-flight check |
| `omega_stealth_send_build` | Unsigned private send to a fresh stealth address (ERC-5564) from a meta-address or a registered account, announced so only the recipient finds it |
| `omega_vault_read` | An Omega vault's state: factory, balances, devices, recovery delay, pending recovery, withdrawal fee and how withdrawals are signed |

## Safety rules

Agents are easy to trick, so the tools hold the same line as the Omega app:

- **Tokens by address.** Symbols name only ETH, WETH, USDG and OMEGA. Any other token must be given by its address,
  because anyone can deploy a token with a copied name. A mistyped checksum is refused.
- **Risk check before buying.** Every token that is not pinned is checked first. Blocked tokens are refused. High-risk
  tokens need `acknowledgeRisk: true`, which an agent should set only after its user has read the warnings.
- **Exact approvals.** Approvals are for the exact amount of the swap, never unlimited.
- **Checked before signing.** `omega_swap_build` decodes the transaction it built and checks the contract, the
  recipient, the amounts, the fee rate and every venue on the route. Anything else should go through
  `omega_analyze_transaction` first.
- **Short-lived.** A built swap is valid for 10 minutes; build it again after that.
- **Checked recipients.** `omega_send_build` refuses burn addresses and token contracts, flags contracts, and compares
  the recipient with the addresses the account sent to before and with `knownRecipients`, so a look-alike
  (address-poisoning) address is caught. A look-alike needs `acknowledgeWarnings: true` after the user checked it.
- **Refusals are answers.** A result with `ok: false` names the failed check, short balance or blocked recipient.
- **Vault keys stay on the device.** `omega_vault_read` reads a vault and explains how to withdraw; the withdrawal
  itself is signed with the device key in the Omega app or extension, never by an agent.

## Fees

Every swap through the Omega swap contract pays the Omega fee shown in the quote: 0.30%, or 0.10% between
stablecoins, with a 1% ceiling fixed in the contract. Fees go to Omega's fee collector and are split by contract:
40% $LOCK buybacks, 50% to lockers, 10% to the team.

Bridges, stealth sends and HoodLock locks pay the same Omega fee as in the app, read live from Omega's fee table:
Across deposits go through the Omega Across contract, stealth sends through the Omega send contract, and a lock pays
its fee as a separate exact transfer before the lock. Each build shows the fee before anything is signed.

## Tested

The tools are tested against the MCP protocol in `packages/mcp/src/mcp.test.ts`. On a local copy of Robinhood Chain,
an agent account bought $OMEGA with 0.01 ETH and sold 1,000 OMEGA for USDG with the transactions `omega_swap_build`
returned; both received at least the minimum the quote promised. On the same kind of local copy, an ETH send, a USDG
send, an approval revoke and an Across deposit to Base built by these tools all went through; the deposit emitted
Across's `FundsDeposited` event with the requested recipient, destination chain and output.
