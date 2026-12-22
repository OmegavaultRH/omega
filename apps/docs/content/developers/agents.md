---
title: AI agents (MCP)
section: developers
order: 2.5
summary: Let AI agents swap, check tokens and check transactions on Robinhood Chain through Omega, with an MCP server (local or hosted) or as tools for TypeScript agent frameworks. Read-only and unsigned.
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
:::unless release030OnNpm
> **Version 0.3.0: launching soon.** npm has `@omegavaultrh/mcp` 0.2.0. Requests above the caps of version 2 agent
> wallets (`omega_agent_wallet_proposals`, `omega_agent_proposal_build`, `omega_agent_proposal_status`,
> `omega_agent_propose`, `omega_agent_proposal_cancel`), [strategies](#strategies-dca-limit-orders-rebalancing) and
> [paid requests](#paying-for-apis-per-call-http-402) come with version 0.3.0, which is built and tested in the OMEGA
> repository but not on npm yet. Until then, run it from the repository: `node packages/mcp/src/bin.ts`.
:::
:::when release030OnNpm
> Version 0.3.0 is on npm: requests above the caps of version 2 agent wallets, strategies and paid requests.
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

## Hosted server (remote MCP)

:::unless mcpHosted
> **Status: Launching soon.** The hosted server is built and tested in the OMEGA repository (`services/mcp-http`) but
> is not deployed yet, so the URL below does not answer until it is. Until then, use the local server above.
:::
:::when mcpHosted
> **Status: Live.**
:::

For MCP clients that connect to remote servers, the same tools are served over MCP Streamable HTTP at:

```
https://mcp.omegavault.tech/mcp
```

Add it in any MCP client that supports remote servers as a server with transport "Streamable HTTP" (sometimes called
"HTTP") and that URL. No account, API key or authentication. A client configured with JSON usually takes:

```json
{
  "mcpServers": {
    "omega": { "type": "http", "url": "https://mcp.omegavault.tech/mcp" }
  }
}
```

The field names vary between clients; the transport and the URL are what matter. A client that only speaks stdio can
use the local server above instead.

What is different from the local server:

- **No signing tools, ever.** The hosted server offers the read and unsigned-build tools only (21 tools). It never
  offers `omega_agent_key_create`, `omega_agent_execute`, `omega_agent_propose` or `omega_agent_proposal_cancel`,
  nor the privacy tools that read a notes file, holds no key and never signs: keys and notes stay on the user's
  machine. For an agent key, run the local server with `OMEGA_AGENT_SIGNER=1`.
- **Stateless.** One JSON-RPC message per HTTP request, answered as JSON. No sessions, no server-sent event stream,
  no JSON-RPC batches.
- **Limits.** Request bodies up to 128 KiB; a per-client rate limit (a tool call costs more than listing tools;
  `429` with `Retry-After` past it); a bounded number of tool calls at once (`503` with `Retry-After`); 30 seconds
  per tool call.
- **Browsers.** Requests from web pages are refused unless their origin is allowlisted. MCP clients that are not web
  pages send no `Origin` and are not affected.
- **Privacy.** The server logs the route, the status, the duration, the JSON-RPC method and the tool name. It never
  logs request bodies, tool arguments, results, addresses, IP addresses or user agents.
- `GET https://mcp.omegavault.tech/health` answers `{"status":"ok", ...}` with no data.

## Tools

| Tool | What it does |
| --- | --- |
| `omega_overview` | Omega's contracts, live swap fees, $OMEGA and the pinned tokens. Agents call it first. |
| `omega_swap_quote` | Best route through the Omega swap contract (Uniswap v2, v3, v4 and Pons) with the Omega fee, the minimum received and the price impact |
| `omega_swap_build` | The unsigned transactions for that swap: an exact-amount approval when the allowance is too low, then the swap. Every check runs on the built transaction. |
| `omega_token_risk` | Whether a token can be sold, the owner's powers (mint, pause, blacklist, fees), upgradeable proxies and liquidity. Levels: low, medium, high, blocked. |
| `omega_token_info` | Name, symbol, decimals and a risk summary |
| `omega_analyze_transaction` | Decodes and simulates any transaction and flags drains, unlimited approvals, lookalike addresses and failed simulations. An agent wallet's `execute`, `propose`, `approveProposal` or `authorizePayment` is opened and every call inside is analyzed |
| `omega_balances` | ETH and token balances |
| `omega_hoodlock_locks` | HoodLock locks an address owns |
| `omega_bridge_quote` | Across quote from Robinhood Chain (to Ethereum, Base, Arbitrum and 11 more chains), from Ethereum (to Robinhood Chain and Base) or from Base (to Robinhood Chain and Ethereum), in ETH, WETH or the origin's dollar token (USDG, USDC): what arrives, every fee including the Omega Across fee and the relayer fee floor, expected arrival |
| `omega_bridge_build` | Unsigned Across deposit through the origin chain's Omega Across contract, or straight into the Across SpokePool where Omega has none (Base, no Omega fee): exact approval first for tokens, open fill, every field checked against the request |
| `omega_send_build` | Unsigned ETH or token transfer after recipient checks: mistyped checksums, burn addresses, token contracts, contracts, look-alike (poisoned) addresses against the account's own history and `knownRecipients`; balance and gas checked |
| `omega_approvals_scan` | Who can spend an address's tokens: every approval, flagged when unlimited, to an unknown contract or to a non-contract |
| `omega_revoke_build` | Unsigned revokes (allowance to 0) for given token/spender pairs, each simulated |
| `omega_hoodlock_build` | Unsigned HoodLock lock (with exact approval and the Omega fee), extend or withdraw, with the terms and every pre-flight check |
| `omega_stealth_send_build` | Unsigned private send to a fresh stealth address (ERC-5564) from a meta-address or a registered account, announced so only the recipient finds it |
| `omega_vault_read` | An Omega vault's state: factory, balances, devices, recovery delay, pending recovery, withdrawal fee and how withdrawals are signed |
| `omega_agent_wallet_read` | An agent wallet's owner, agents, caps and what is left now, allowed calls and recipients (both versions) |
| `omega_agent_wallet_build` | Unsigned owner transactions for an agent wallet: create, caps, agents, pause, recipients, withdraw, privacy notes (version 2), and an owner change in two steps (`transferOwnership`, then `acceptOwnership` from the new owner, such as a Safe or an Omega vault; never to an agent key) |
| `omega_agent_wallet_proposals` | Open requests an agent made above the caps of a version 2 agent wallet, each call in plain words |
| `omega_agent_proposal_build` | The owner's unsigned approve or reject of one of those requests, simulated first |
| `omega_agent_proposal_status` | One request's status (pending, executed, rejected, cancelled, expired) and its calls, by request hash or by the transaction that made it |

### Chains

Every tool that reads or builds on a chain takes `chainId`; without it the tool works on Robinhood Chain (4663).

| Chain | Tools |
| --- | --- |
| Robinhood Chain (4663) | all of them |
| Base (8453) | swap quote and build through the Omega swap router, send, token info and risk, balances, approvals scan, revoke, stealth send, analyze, bridge, agent wallets, strategies and paid requests, privacy notes and ragequit |
| Arbitrum One (42161) | swap quote and build through the Omega swap router, send, token info and risk, balances, approvals scan, revoke, stealth send, analyze, bridge, paid requests, agent wallets (v2 factory `0x245A…BA14`, the same as on Base), privacy notes, ragequit and withdrawal builds (since 2026-12-22) |
| Ethereum (1) | bridge (as the origin, through the Omega Across contract) and analyze |

OP Mainnet and Unichain open on their own once Omega's contracts for a feature are deployed there; until then a tool
answers which chains it works on. On Base and Arbitrum One the symbols are ETH, WETH and USDC.

Address history (the look-alike check of a send, the approvals scan) comes from the chain's explorer API, by default
Blockscout's keyless API. Blockscout currently refuses scripts on both Robinhood Chain and Base, so a send says the
history is unavailable (every other check still runs) and the approvals scan falls back to recent blocks, which needs
an RPC that allows event searches (Base's public RPC does not; set `OMEGA_BASE_RPC_URL`). With `OMEGA_ETHERSCAN_API_KEY` (Etherscan API v2: Base, Ethereum and the next chains) or
`OMEGA_EXPLORER_API_<chainId>` (any Etherscan-compatible API URL, on any chain) the history works; the key never
appears in a result.

### Privacy pool exits (local server only)

Three tools read the user's privacy notes from a file on the same machine: the notes export of the Omega app, or its
encrypted `.omgs` backup, opened with the passphrase in `OMEGA_PRIVACY_NOTES_PASSPHRASE` (never a tool argument). The
secrets in a note are used in memory to build the proof and are never returned, logged or sent anywhere. The hosted
server does not offer these tools.

| Tool | What it does |
| --- | --- |
| `omega_privacy_notes` | The notes without their secrets: pool, asset, amount, whether the deposit is on chain, spent, approved by the pool's approval service (ASP), and how it can leave the pool |
| `omega_privacy_ragequit_build` | The public exit (ragequit) of one note back to the account that deposited it, proved on this machine and simulated, unsigned. A deposit by an agent wallet is exited by its owner through `ownerExecute(pool, 0, ragequit)`, and the money goes back to the wallet |
| `omega_privacy_withdraw_build` | The private withdrawal of a whole note to any address once the ASP approved it: the relayer request (built, not sent) or the pool's `withdraw` transaction for a fresh account that pays the gas |

The proving keys come from `OMEGA_PRIVACY_KEYS_DIR` (a local copy) or `OMEGA_PRIVACY_KEYS_BASE` (https) and are checked
against pinned SHA-256 hashes before use. `OMEGA_PRIVACY_RELAYER_URL` (or `OMEGA_PRIVACY_RELAYER_URL_<chainId>`)
picks the relayer. A private withdrawal needs an approval root and a relayer on that chain: on Base only the ragequit
works today, and a withdrawal always takes the whole note.

## Safety rules

Agents are easy to trick, so the tools hold the same line as the Omega app:

- **Tokens by address.** Symbols name only ETH, WETH, USDG and OMEGA (ETH, WETH and USDC on Base). Any other token must be given by its address,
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

## Agent wallets with spend caps

An agent can hold its own key and operate an **Omega agent wallet**: an on-chain account whose limits are set by its
human owner and enforced by the contract (`OmegaAgentWallet`, made by `OmegaAgentWalletFactory`; no admin, no
upgrades, no fee). Details: `docs/agents/agent-wallets.md` in the repository.

- **Owner**: full control. Withdraws at any time, sets caps and allowlists, adds, revokes or expires agent keys,
  pauses the wallet.
- **Agent**: may only call `execute`, before its key expires and while the wallet is not paused. Each call must be on
  the allowlist (contract and function), swap output must come back to the wallet, and sends and bridges go only to
  allowlisted recipients.
- **Caps**: the wallet measures its ETH and capped-token balances before and after every batch and charges each
  decrease against a per-transaction cap and a per-period cap. Approvals made in a batch must be back to zero when it
  ends. Tokens without a cap cannot be moved by the agent at all.
- **Tools**: `omega_agent_wallet_read` (caps, what is left, agents), `omega_agent_wallet_build` (unsigned owner
  transactions), `omega_agent_wallet_proposals`, `omega_agent_proposal_status` and `omega_agent_proposal_build`
  (version 2, below). `omega_swap_build`, `omega_bridge_build` and `omega_send_build` take `agentWallet` and refuse a call
  that would break the caps before anything is signed.
- **The agent's own key** (opt-in, `OMEGA_AGENT_SIGNER=1`): `omega_agent_key_create` makes a key on the agent's
  machine, encrypted at rest (keystore v3, scrypt, passphrase from `OMEGA_AGENT_PASSPHRASE`), and returns only its
  address; `omega_agent_execute` signs and sends only `execute` calls to a wallet made by the factory, and on a version
  2 wallet `omega_agent_propose` and `omega_agent_proposal_cancel` send a request above the caps and withdraw it
  (below). The key never
  appears in any tool output. If the agent's machine is compromised, the loss is bounded by the caps, the key's expiry
  and the owner's pause.

### Set one up in the Omega app

The owner can do everything without code on the **Agents** page of the web app (`/agents`), on Robinhood Chain and
Base, signed in the owner's own wallet:

1. On the agent's machine, start the MCP server with the signer on and let the agent call `omega_agent_key_create`.
   It shows only the new key's address.
2. In the app, open **Agents**, pick the network and press **Create agent wallet**. Paste the agent's address, set the
   most it may move per transaction and per period for each asset (ETH and USDC on Base; ETH, WETH and USDG on Robinhood
   Chain), how many days the key works (30 by default) and who it may pay or bridge to (your own wallet by default).
   The preview says it in plain words and shows the wallet's address before you sign `createWallet`.
3. Deposit into the wallet from the same page. Withdraw, pause, change limits, add or remove agents and recipients
   there at any time; withdrawing also works while the wallet is paused.
4. Copy the MCP settings and the line that tells the agent its wallet address from **Connect agent**:

```json
{
  "mcpServers": {
    "omega": {
      "command": "npx",
      "args": ["-y", "@omegavaultrh/mcp"],
      "env": { "OMEGA_AGENT_SIGNER": "1", "OMEGA_AGENT_PASSPHRASE": "<a long passphrase, kept on the agent's machine>" }
    }
  }
}
```

The agent then passes `agentWallet` (and `chainId`) to `omega_swap_build`, `omega_bridge_build` or `omega_send_build`
and sends with `omega_agent_execute`. The agent's key also needs a little ETH of its own for network fees.

| Network | OmegaAgentWalletFactory |
| --- | --- |
| Robinhood Chain (4663) | `0xB388A3E05E052eaa1341B77E15a5cE6c83981515` |
| Base (8453) | `0x9B45cD136775A84525Dc3b8657cdfbFcE62e779f` |
| Arbitrum One (42161) | `0x71F38C389782BC5eFf04345e5342A9198b8cB841` (since 2026-12-22) |

OP Mainnet (10), Ethereum (1) and Unichain (130): the same factories are prepared and tested on copies of those chains
with their real USDC, but not deployed yet. The tools accept these chain ids and answer "not deployed on <name> yet"
until the factory is live there. RPCs for the MCP server: `OMEGA_ARBITRUM_RPC_URL`, `OMEGA_OPTIMISM_RPC_URL`,
`OMEGA_ETHEREUM_RPC_URL`, `OMEGA_UNICHAIN_RPC_URL`.

### Version 2 agent wallets

> **Status: Live** on Robinhood Chain, Base and Arbitrum One since 2026-12-22.

| Network | OmegaAgentWalletFactoryV2 |
| --- | --- |
| Robinhood Chain (4663) | `0x396d40bFE294d2be2002d31DC8C7bC285E4480E6` |
| Base (8453) | `0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14` |
| Arbitrum One (42161) | `0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14` (the same address, since 2026-12-22) |

New wallets created on these networks (in the app or with `omega_agent_wallet_build`, action `create`) are version 2.
Pass `version: 1` to create a version 1 wallet instead. On a network where only the version 1 factory is deployed, new
wallets are version 1.
Existing wallets keep working as they are; every tool reads both versions.

- **Rolling limits.** In any stretch of time as long as the period, the agent never moves more than the limit (version
  1 resets a fixed window, so up to twice the limit could leave around a reset). A spend stops counting about a twelfth
  of a period after the period ends. `omega_agent_wallet_read` shows what is counted now and when more frees up.
- **Requests above the limits.** When a swap, bridge or send built with `agentWallet` would go over a cap of a version
  2 wallet, the build is refused as before and also returns `proposal`: an unsigned `propose` transaction for the agent
  key that asks the owner to run exactly those calls once (it expires in 24 hours; at most 7 days). Nothing moves until
  the owner approves.
- **The agent sends its request.** With the signer on, `omega_agent_propose` takes that transaction (or the refused
  `execute` itself, with `expiresInHours`) and sends it with the agent key after the same checks as
  `omega_agent_execute`: a wallet made by the factory, the agent key active, the wallet not paused, every call allowed
  by the wallet's rules, the expiry within 7 days, and a simulation first. It refuses a batch that fits within the
  caps (send that with `omega_agent_execute`). It returns the request's hash and the transaction hash to give the
  owner, and keeps a record of its requests on the agent's machine (`proposals.json` next to the keystore, or
  `OMEGA_AGENT_PROPOSALS_FILE`). `omega_agent_proposal_status` says whether the owner approved it; approving runs the
  calls, so there is nothing left to send afterwards. `omega_agent_proposal_cancel` withdraws a request that is still
  open.
- **The owner decides.** `omega_agent_wallet_proposals` lists the open requests of a wallet (each call in plain words
  and what would leave the wallet); `omega_agent_proposal_build` returns the owner's unsigned `approveProposal` or
  `rejectProposal`, after checking that the request is still open and simulating it from the owner. Approving runs
  the exact calls once without the caps; every other rule of the wallet still applies. In the app, open requests show
  on the wallet's card on **Agents** with **Approve** and **Reject**; the Omega extension shows them on Home for the
  wallets the watched address owns.
- **More allowed calls.** Direct Across deposits (depositor the wallet, recipient an allowlisted address, no message, no exclusive relayer)
  and deposits into Omega privacy pools, but only with a one-time note the owner registered.
- **Privacy notes.** `omega_agent_wallet_build` action `setNotes` registers note precommitments (`notes`, decimal or
  hex; `allowed: false` takes unused ones back). On **Agents**, the wallet's **Privacy notes** tab makes the notes in
  the owner's own encrypted notes file (unlock it on the Privacy page first) and registers them in one step: the agent
  deposits with a note, and only the owner, who holds its secret, can withdraw that money, privately, from the Privacy
  page. The tab lists the notes made for the wallet with their state read on chain: waiting for the agent, used (on
  the Privacy page, **Check for money sent to me** adds the deposit to your notes), already in your notes, or no
  longer registered. **Take back selected** unregisters waiting notes; once the chain shows them gone and never
  deposited, they are removed from the notes file. A precommitment made elsewhere can also be pasted.
- **Paying for APIs.** Version 2 wallets pay x402 APIs with the standard signed payment (see "Paying for APIs per
  call" below), registered on chain and charged against the limits first.
- **Finding requests.** Requests are read from the wallet's `Proposed` events, searched from the wallet's creation
  block (and, for open ones, at most 7 days back) in ranges that adapt to what the RPC accepts. Base's public RPC
  refuses every log search. Then the request is read from the receipt of the transaction that made it: the MCP
  server uses the agent's own record and takes `txHashes` (`omega_agent_wallet_proposals`) or `txHash`
  (`omega_agent_proposal_status`, `omega_agent_proposal_build`); on **Agents** the list is marked partial and the
  owner can look a request up by the transaction hash the agent reports. Where Omega's index covers the network, the
  app asks it for the request transactions (and the owner's wallets) only when the search is refused, and checks each
  one on chain. With your own Base RPC (`OMEGA_BASE_RPC_URL` for the MCP server) the search works directly.

## Agent frameworks (TypeScript)

:::unless agentToolsOnNpm
> **Status: Launching soon.** `@omegavaultrh/agent-tools` is built and tested in the OMEGA repository
> (`packages/agent-tools`) but is not on npm yet.
:::
:::when agentToolsOnNpm
> **Status: Live.** `@omegavaultrh/agent-tools` is published on npm.
:::

`@omegavaultrh/agent-tools` gives TypeScript agents the same tools without an MCP client. The definitions (names,
descriptions, zod input schemas and handlers) come from `@omegavaultrh/mcp` itself, so the tools, their checks and
their refusals are the same everywhere.

```sh
npm install @omegavaultrh/agent-tools
```

**Any framework.** `createOmegaAgentTools()` returns each tool with `name`, `description`, `kind` (`read`, `build`,
`local` or `sign`; the local privacy tools only with `local: true`, the signing tools only with `signer: true`), `inputSchema` (zod), `jsonSchema` and `execute(input)`. `execute` validates the input first and throws
`OmegaAgentToolError` with a message that is safe to show; `runOmegaTool(tool, input)` returns the result or
`{ error }` instead of throwing. Put `OMEGA_AGENT_INSTRUCTIONS` in the system prompt.

**AI SDK** (`@omegavaultrh/agent-tools/ai-sdk`): a tool set in the shape the AI SDK's `tool()` returns, for AI SDK 5, 6
and 7.

```ts
import { generateText, stepCountIs } from 'ai';
import { createOmegaAiSdkTools, OMEGA_AGENT_INSTRUCTIONS } from '@omegavaultrh/agent-tools/ai-sdk';

const { text } = await generateText({
  model, // any AI SDK language model
  system: OMEGA_AGENT_INSTRUCTIONS,
  tools: createOmegaAiSdkTools(),
  stopWhen: stepCountIs(5),
  prompt: 'What would 0.01 ETH buy in USDG through Omega?',
});
```

**LangChain.js** (`@omegavaultrh/agent-tools/langchain`, needs `@langchain/core` 1.x): `DynamicStructuredTool`s that
return JSON strings.

```ts
import { createOmegaLangChainTools } from '@omegavaultrh/agent-tools/langchain';

const modelWithTools = chatModel.bindTools(createOmegaLangChainTools());
```

A refusal reaches the model as `{ "error": "..." }`, an answer it can explain to the user. The signing tools (agent key, execute, strategies, paid requests) are
left out unless you pass `signer: true` and the agent's machine has `OMEGA_AGENT_SIGNER=1`. Options: `rpcUrl`,
`baseRpcUrl`, and `only` to offer a subset of the tools.

## Strategies (DCA, limit orders, rebalancing)

:::unless release030OnNpm
> **Status: Launching soon.** Strategies come with `@omegavaultrh/mcp` 0.3.0, which is not on npm yet.
:::

With the agent's own key on (`OMEGA_AGENT_SIGNER=1`), the agent can leave a strategy running in its agent wallet
(Robinhood Chain or Base). The MCP server runs it while the server process runs; it signs nothing the agent could not
sign by hand, and every run goes through the same checks as `omega_agent_execute`: the wallet's policy, the caps that
are left and a simulation, then one `execute` through the Omega swap router.

| Tool | What it does |
| --- | --- |
| `omega_strategy_create` | Starts a strategy. `dca`: buy `buy` with `amountPerRun` of `sell` every `everyMinutes`, until `totalAmount`, `maxRuns` or `endAt`. `limit`: sell `amount` once the router quote gives at least `minPrice` of `buy` per 1 `sell`, until `expiresAt` (at most 30 days); the limit is the swap's minimum output, so it holds on chain. `rebalance`: keep ETH and the dollar token (USDC on Base, USDG on Robinhood Chain, plus $OMEGA there) at `targetPercent` within `bandPercent`, checked every `everyMinutes`; a trade is cut to the cap that is left. |
| `omega_strategy_list` | Every local strategy with its status, runs and next run |
| `omega_strategy_status` | One strategy: parameters, progress, the last runs with transaction hashes and refusals |
| `omega_strategy_cancel` | Stops a strategy; no new run is signed |

- **Inside the caps, always.** A run that would break a cap, call something the wallet does not allow or fail in
  simulation is recorded as refused and skipped; the strategy tries again at its next run. The wallet checks the caps
  again on chain.
- **Pinned tokens only.** Strategies trade ETH, WETH and the chain's dollar token, plus $OMEGA on Robinhood Chain. No
  other token can be named. The owner must cap every asset a strategy sells.
- **Each run at most once.** The signed transaction is written to the local state file before it is sent. After a
  crash, a restart or a slow receipt, the server first finds out what happened to it (mined, still pending, never sent,
  or replaced) and never signs a second transaction for the same run. Re-sending the same signed bytes cannot execute
  twice.
- **Local state.** `~/.omega-agent/strategies.json` next to the keystore (or `OMEGA_AGENT_STRATEGY_FILE`), file mode
  600. It holds parameters, progress and transaction hashes; no keys. One server process per file runs the strategies.
- **Timing.** Runs start with a small random delay; RPC errors back off up to 30 minutes; three reverted runs in a row
  stop a strategy. Runs missed while the server was not running are not caught up.

## Paying for APIs per call (HTTP 402)

:::unless release030OnNpm
> **Status: Launching soon.** `omega_pay_request` comes with `@omegavaultrh/mcp` 0.3.0, which is not on npm yet.
:::

`omega_pay_request` (also only with `OMEGA_AGENT_SIGNER=1`) fetches an https URL for the agent. When the server
answers **402 Payment Required** with payment requirements in the open x402 format (version 1 in the body, version 2
in the `PAYMENT-REQUIRED` header) asking for **USDC on Base** or **USDG on Robinhood Chain** (scheme `exact`), the tool
pays from the agent wallet and asks again with the payment (`X-PAYMENT` or `PAYMENT-SIGNATURE`), then returns the
response. Pass `chainId` (8453 or 4663) to pay only on one chain; by default it uses whichever the server offers and
the wallet can pay, the standard signed payment first.

- **Standard signed payment (version 2 wallets).** The agent first registers the exact payment on chain
  (`authorizePayment`: token, payee, amount, validity, nonce). The wallet charges it against its caps right away, like
  a transfer, and only accepts allowlisted payees. The agent then signs the payment with its key and sends the standard
  EIP-3009 authorization. The wallet confirms that signature (ERC-1271) only for payments it registered, so any x402
  server or facilitator can settle it with the token's own `transferWithAuthorization`, and nobody can change the payee
  or the amount. A registered payment is valid for at most an hour (and only until the current limit bucket ends);
  the owner or the agent can cancel it with `cancelPayment`, and pausing the wallet or revoking the agent stops it too.
- **Direct transfer (fallback).** A version 1 wallet, or a server that asks for transfer method `direct-transfer`, is
  paid with an on-chain transfer, and the transaction hash goes back as the proof. Only servers that check a transfer by
  its hash accept it (the Omega facilitator below does).
- **Only payees the owner allowlisted.** The payee must be on the wallet's recipient list; the agent cannot add it.
- **Two limits.** Never more than the `maxAmount` the agent passes for this call, and never more than the wallet's
  caps allow (checked before signing and again by the contract).
- **Never paid twice.** A payment or registered authorization the server did not accept is reused for the same
  request (a direct transfer within an hour, a signed payment while it is still valid).
- **Gas.** The agent key pays the gas of the registration or the transfer (about 150,000 to 160,000 gas), on the chain
  of the payment, so it needs a little ETH there.
- **Guarded fetching.** https only; private, loopback, link-local and other special addresses are refused, also when a
  name resolves to one; redirects only within the same site; responses are limited in size (256 KiB by default,
  1 MiB at most) and time (15 s by default, 30 s at most).

### Selling an API per call (seller middleware and the Omega facilitator)

:::unless release030OnNpm
> **Status: Launching soon.** `@omegavaultrh/x402-seller` is built and tested in the OMEGA repository
> (`packages/x402-seller`) but is not on npm yet; it comes with version 0.3.0.
:::
:::when release030OnNpm
> **Status: Live.** `@omegavaultrh/x402-seller` is published on npm.
:::

To charge for your own API, put the `@omegavaultrh/x402-seller` middleware in front of it. It
answers 402 with your price in USDC on Base or Arbitrum One and/or USDG on Robinhood Chain, checks the payment with a facilitator
before your handler runs, settles it after your handler succeeds, and adds the `PAYMENT-RESPONSE` header. If the
settlement fails, the paid response is not sent.

```sh
npm install @omegavaultrh/x402-seller
```

```ts
import { paywallFetch, acceptOmegaStablecoins } from '@omegavaultrh/x402-seller';

export default paywallFetch(
  { accepts: acceptOmegaStablecoins({ payTo: '0xYourAddress', price: '0.01' }) },
  async (req, payment) => Response.json({ data: 42, paidBy: payment.payer }),
);
```

`paywallNode` does the same for a plain Node `(req, res)` server. `usdcOnBase`, `usdgOnRobinhood` and `directTransfer`
build single options; `usdcOnArbitrum`, `usdcOnOptimism` and `usdcOnUnichain` build USDC options on Arbitrum One, OP Mainnet and Unichain, for a
facilitator that serves those chains. The Omega facilitator serves Arbitrum One since 2026-12-22; OP Mainnet and
Unichain when its operator turns them on.

Public facilitators do not serve Robinhood Chain, so Omega runs its own (`services/x402-facilitator`, at
`https://x402.omegavault.tech`). It has the standard `POST /verify`, `POST /settle` and `GET /supported` endpoints for
Base (8453), Robinhood Chain (4663) and Arbitrum One (42161):

- **Signed payments.** It checks the signature (a plain key, or ERC-1271 for contract wallets such as agent wallets),
  the payee, the exact amount, the time window, that the authorization was not used, and the balance. It then
  simulates the transfer and settles it with the token's `transferWithAuthorization`. A settlement only counts if the
  token's `Transfer` event shows up: USDG does not fail on a reused authorization, it just moves nothing.
- **Direct transfers.** It checks the transfer by its transaction hash and accepts each hash once (recorded on disk).
- **Settlement account.** The service pays the settlement gas from an account whose key the operator provides. It
  starts without that key only in verify-only mode, where direct transfers still settle.

## Fees

Every swap through the Omega swap contract pays the Omega fee shown in the quote: 0.30%, or 0.10% between
stablecoins, with a 1% ceiling fixed in the contract. Fees go to Omega's fee collector and are split by contract:
40% $LOCK buybacks, 50% to lockers, 10% to the team.

Bridges, stealth sends and HoodLock locks pay the same Omega fee as in the app, read live from Omega's fee table:
Across deposits go through the Omega Across contract (on Robinhood Chain and Ethereum; Base has none yet, so a deposit
from Base pays Across's fees only), stealth sends through the Omega send contract, and a lock pays
its fee as a separate exact transfer before the lock. Each build shows the fee before anything is signed.

## Tested

The tools are tested against the MCP protocol in `packages/mcp/src/mcp.test.ts`, the hosted server over HTTP with an MCP client and as red-team regressions (signing tools, body size, batches, rate limits, CORS and Origin, Host, log contents, timeouts) in `services/mcp-http/src`, and the framework adapters in `packages/agent-tools/src/agent-tools.test.ts`. On a local copy of Robinhood Chain,
an agent account bought $OMEGA with 0.01 ETH and sold 1,000 OMEGA for USDG with the transactions `omega_swap_build`
returned; both received at least the minimum the quote promised. On the same kind of local copy, an ETH send, a USDG
send, an approval revoke and an Across deposit to Base built by these tools all went through; the deposit emitted
Across's `FundsDeposited` event with the requested recipient, destination chain and output.

Strategies and paid requests are tested against a simulated chain in `packages/mcp/src/strategies.test.ts`
(scheduling, a run that is never sent twice across a crash and a restart, refusals over the caps, limit and rebalance
decisions, x402 parsing, refusals and address guards). On a local copy of Base, an agent wallet created through the
live Omega agent wallet factory ran two DCA runs (0.001 ETH to USDC each) through the live Omega swap router (about
310,000 to 345,000 gas per run) and then paid 0.01 USDC to a test API that answered 402, which checked the transfer
on chain and answered (about 104,000 gas).

The whole x402 path is tested end to end on local copies of Base and Robinhood Chain
(`packages/mcp/src/x402.fork.test.ts`). The test deploys the version 2 factory, and a version 2 agent wallet holding
the chain's live stablecoin (USDC on Base, USDG on Robinhood Chain) pays a paywalled test API through the seller
middleware and the Omega facilitator:

- the signed payment is registered (about 155,000 gas on Base, 150,000 on Robinhood Chain), verified, and settled by
  the facilitator with the token's own `transferWithAuthorization` (117,100 and 122,914 gas); the API answers, and the
  same signed payment sent again is refused;
- a direct transfer (119,556 and 122,527 gas) is accepted once by its hash, and its proof is refused the second time;
- a price above the wallet's per-payment limit is refused before anything is signed.

A longer suite runs the whole agent stack on local copies of Base and Robinhood Chain as a demanding user and as an
agent that tries to get around its limits (`packages/mcp/src/agentStress.fork.test.ts`, opt-in with `OMEGA_FORK=1`).
After every step it checks the wallet's balances and both limits to the unit against its own model of the rolling
window: spends up to the limit, a burst of parallel sends (exactly the limit leaves), DCA, limit and rebalance
strategies over simulated days, paid requests (including the facilitator going down: the request is paid once),
requests above the limits approved, rejected, expired and withdrawn, privacy pool deposits with owner notes, Across
deposits, payees and approvals the owner never allowed, token names written as instructions to the model, stuck and
dropped transactions, a flaky RPC, key rotation, pause and a change of owner to a contract. Every attempt to get
around a limit was refused before anything was signed, and the same call forced on chain reverted.
