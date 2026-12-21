---
title: Agent wallets
section: user
order: 22
summary: Give an AI agent its own wallet with spending limits you set, and manage it from the Agents page.
status: Live
---

# Agent wallets

An **agent wallet** is a small wallet on Robinhood Chain or Base that an AI agent can use, within limits you set. The
limits are enforced by the wallet's contract, not by the agent's software. You own the wallet; the agent only gets a
key that can act inside your limits until the date you pick.

Open **Agents** in the Omega web app to create and manage them. You sign everything in your own wallet.

## What you set

- **The agent's address.** The agent makes its own key on its machine (with the Omega MCP server:
  `omega_agent_key_create`) and gives you only the address. It never sees your wallet.
- **Limits per asset.** The most the agent may move in one transaction and per period (an hour, a day, a week or 30
  days). An asset without a limit can't be moved by the agent at all.
- **How long the key works.** 30 days by default. After that the agent can do nothing until you extend it.
- **Who it may pay.** Payments and bridges go only to the addresses you allow. Your own wallet is there by default.

The agent can swap only through Omega's swap contract, and swapped tokens always come back to the wallet. It can bridge
through Omega's Across contract and send through Omega's send contract, to the recipients you allowed. The usual Omega
fees apply to those swaps, bridges and sends; creating and managing the wallet has no Omega fee, only the network fee.

## What you can do at any time

- **Deposit** ETH or tokens from your wallet.
- **Withdraw** any amount to any address. This works even while the wallet is paused, and no limits apply to you.
- **Pause** the wallet: every agent stops until you unpause it.
- **Change a limit**, or remove it so the agent can no longer move that asset.
- **Add or remove an agent**, and extend a key's expiry.
- **Add or remove a recipient.**

The page shows the balance, the limits and what is left in the current period for each asset.

## What it does not protect against

If the agent is tricked or its key is stolen, it can still spend up to the limits, to the recipients you allowed,
until you pause the wallet, remove the agent or the key expires. Keep the limits small and the recipient list short.
The agent also needs a little ETH on its own key to pay network fees.

## For developers

How the agent uses the wallet, the MCP settings and the contract rules: [AI agents (MCP)](../developers/agents.md).
