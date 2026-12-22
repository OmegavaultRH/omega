# @omegavaultrh/mcp

An [MCP](https://modelcontextprotocol.io) server that lets AI agents use OMEGA on Robinhood Chain, Base and Arbitrum One: swap any
token through the Omega swap contract, bridge with Across, send (publicly or to a stealth address), clean up approvals,
lock tokens on HoodLock, read Omega vaults, check tokens before buying them, check any transaction before signing it,
and exit privacy-pool notes.

It is **read-only and unsigned** by default. The tools return quotes, checks and unsigned transactions; the agent's own
wallet signs and sends them. OMEGA never holds keys.

**Spend caps for agents.** An Omega agent wallet is an on-chain account the agent operates within limits its owner set:
per-asset caps per transaction and per period, an allowlist of contracts and recipients, an expiry on the agent key and
an owner kill switch, all enforced by the contract (Robinhood Chain, Base and Arbitrum One). Version 2 wallets add rolling limits,
requests above the caps that the owner approves, and x402 payments. See
[docs.omegavault.tech/developers/agents](https://docs.omegavault.tech/developers/agents#agent-wallets-with-spend-caps).

## Install

Any MCP client (desktop AI apps, code editors, agent frameworks):

```json
{
  "mcpServers": {
    "omega": { "command": "npx", "args": ["-y", "@omegavaultrh/mcp"] }
  }
}
```

Set `OMEGA_RPC_URL` to use your own Robinhood Chain RPC instead of the public one. Needs Node 20.19 or later.

## Tools

| Tool | What it does |
| --- | --- |
| `omega_overview` | Omega's contracts, live swap fees, $OMEGA, the pinned tokens. Call it first. |
| `omega_swap_quote` | Best route through the Omega swap contract (Uniswap v2, v3, v4 and Pons) with the Omega fee, minimum received and price impact |
| `omega_swap_build` | Unsigned transactions for that swap: an exact-amount approval when needed, then the swap, with every check run on the built transaction |
| `omega_token_risk` | Can it be sold, owner powers (mint, pause, blacklist, fees), upgradeable proxy, liquidity. Levels low, medium, high, blocked |
| `omega_token_info` | Name, symbol, decimals and a risk summary |
| `omega_analyze_transaction` | Decodes and simulates any transaction and flags drains, unlimited approvals, lookalike addresses and failures. Agent wallet `execute`, `propose`, `approveProposal` and `authorizePayment` are opened and every inner call is analyzed |
| `omega_balances` | ETH and token balances |
| `omega_hoodlock_locks` | HoodLock token locks an address owns |
| `omega_bridge_quote` | Across quote from Robinhood Chain (to Ethereum, Base, Arbitrum and 11 more chains), Ethereum (to Robinhood Chain, Base) or Base (to Robinhood Chain, Ethereum); ETH, WETH and the origin's dollar token (USDG, USDC): what arrives, every fee including the Omega Across fee and the relayer fee floor, expected arrival |
| `omega_bridge_build` | Unsigned Across deposit through the Omega Across contract of the origin chain, or the Across SpokePool where Omega has none (Base); exact approval first for tokens, open fill (no exclusive relayer), every field checked against the request |
| `omega_send_build` | Unsigned ETH or token transfer after recipient checks: mistyped checksums, burn addresses, token contracts, contracts, look-alike (poisoned) addresses against the account's own history and `knownRecipients`; balance and gas checked |
| `omega_approvals_scan` | Who can spend an address's tokens: every approval, flagged when unlimited, to an unknown contract or to a non-contract |
| `omega_revoke_build` | Unsigned revokes (allowance to 0) for given token/spender pairs, each simulated |
| `omega_hoodlock_build` | Unsigned HoodLock lock (with exact approval and the Omega fee), extend or withdraw, with the terms and every pre-flight check |
| `omega_stealth_send_build` | Unsigned private send to a fresh stealth address (ERC-5564) from a meta-address or a registered account, announced so only the recipient finds it |
| `omega_vault_read` | An Omega vault's state: factory, balances, devices, recovery delay, pending recovery, withdrawal fee and how withdrawals are signed |
| `omega_agent_wallet_read` | An agent wallet's owner, agents and expiry, pause state, caps with what is left now, allowed calls, spenders and recipients (4663 or 8453, both versions; 42161, 10, 1 and 130 once deployed there) |
| `omega_agent_wallet_build` | Unsigned OWNER transactions: create a wallet (agent key, caps, recipients; default allowed calls are the Omega swap router, Across and send contracts), set or remove caps, add or revoke agents, pause, withdraw, and privacy notes (version 2) |
| `omega_agent_wallet_proposals` | Open requests an agent made above the caps of a version 2 agent wallet, each call in plain words and what would leave |
| `omega_agent_proposal_build` | The OWNER's unsigned approve or reject of one of those requests, checked and simulated first |
| `omega_agent_proposal_status` | One request's status (pending, executed, rejected, cancelled, expired) and its calls, by request hash or transaction |

### Chains

Every tool that reads or builds on a chain takes `chainId` (default 4663, Robinhood Chain):

| Chain | Tools |
| --- | --- |
| Robinhood Chain (4663) | all |
| Base (8453) | swap quote and build (Omega swap router), send, token info and risk, balances, approvals scan, revoke, stealth send, analyze, bridge, agent wallets, strategies, privacy notes and ragequit |
| Ethereum (1) | bridge (origin, through the Omega Across contract), analyze |

The next chains open on their own once Omega's contracts for a feature are in that chain's deployments file
(`remoteFeatureDeployed`); until then a tool answers which chains it works on. Symbols on Base: ETH, WETH and USDC.

Address history (send look-alike checks, the approvals scan) comes from the chain's explorer API, by default the
keyless Blockscout API. Blockscout currently refuses scripts on both Robinhood Chain and Base (HTTP 403), so the tools
say the history is unavailable: sends still run every other check, and the approvals scan falls back to recent blocks,
which needs an RPC that allows `eth_getLogs` (Base's public RPC does not). Set `OMEGA_ETHERSCAN_API_KEY` (Etherscan API v2: Base, Ethereum and the next chains) or
`OMEGA_EXPLORER_API_<chainId>` (an Etherscan-compatible API URL, any chain) to get it; the key never appears in results.

`omega_swap_build`, `omega_bridge_build` and `omega_send_build` take an optional `agentWallet`: the transaction is built
for the wallet (it pays and receives) and wrapped in one `execute` that `account`, the agent key, signs. It is checked
against the wallet's allowlist and remaining caps and simulated first, so an over-cap request is a clear refusal. On a
version 2 wallet the refusal also carries `proposal`: an unsigned request the owner can approve. An agent wallet on Base
bridges out the same way, within its caps, to an allowlisted recipient.

### Privacy-pool exits (local)

Three tools read a notes file on this machine (the Omega app's notes export, or its encrypted `.omgs` backup opened
with `OMEGA_PRIVACY_NOTES_PASSPHRASE`). Nullifiers, secrets and keys stay in memory: never returned, logged or sent.
The hosted server never offers them.

| Tool | What it does |
| --- | --- |
| `omega_privacy_notes` | The notes without their secrets: pool, asset, amount, on chain or pending, spent, approved by the pool's approval service (ASP), and how each can leave |
| `omega_privacy_ragequit_build` | The public exit (ragequit) of one note to the account that deposited it, proved on this machine and simulated, unsigned. An agent wallet's deposit is exited by its owner through `ownerExecute(pool, 0, ragequit)` |
| `omega_privacy_withdraw_build` | The private withdrawal of a whole note to any address once the ASP approved it: the relayer request (not sent), or the `withdraw` transaction for a fresh account that pays the gas |

Proving keys: `OMEGA_PRIVACY_KEYS_DIR` (a local copy) or `OMEGA_PRIVACY_KEYS_BASE` (https), checked against pinned
SHA-256 hashes (`OMEGA_PRIVACY_KEYS_SHA256_<chainId>` overrides). Relayer: `OMEGA_PRIVACY_RELAYER_URL[_<chainId>]`.
Private withdrawals need an ASP root and a relayer on that chain; on Base only ragequit is available today.

### Optional: the agent's own key

Off by default. With `OMEGA_AGENT_SIGNER=1` and `OMEGA_AGENT_PASSPHRASE` (12+ characters) four more tools appear:

| Tool | What it does |
| --- | --- |
| `omega_agent_key_create` | Generates the agent's key on this machine, encrypted at rest (keystore v3, scrypt, file mode 600, `~/.omega-agent/keystore` or `OMEGA_AGENT_KEYSTORE_DIR`). Returns only the address |
| `omega_agent_execute` | Signs and sends ONE `execute` transaction to an Omega agent wallet that lists the key as an active agent, after the policy, cap and simulation checks. Signs nothing else |
| `omega_agent_propose` | Version 2 wallets: signs and sends ONE request above the caps (the `proposal` from a build) after the same checks; refused when the batch fits the caps. Requests are kept in `proposals.json` next to the keystore (or `OMEGA_AGENT_PROPOSALS_FILE`) |
| `omega_agent_proposal_cancel` | Version 2 wallets: withdraws a request this key made that is still open |

With the signer on, five more tools let the agent run strategies and pay for APIs from its agent wallet:

| Tool | What it does |
| --- | --- |
| `omega_strategy_create` | DCA, limit order or rebalance (ETH / USDC on Base, ETH / USDG / OMEGA on 4663) run by this server while it runs; every run is checked against the caps and simulated before it is signed, and recorded before it is sent so a restart never sends it twice |
| `omega_strategy_list` / `omega_strategy_status` / `omega_strategy_cancel` | Progress, the last runs with hashes and refusals; stop one |
| `omega_pay_request` | Fetches an https URL; on a 402 with x402 requirements (scheme `exact`, USDC on Base or Arbitrum One, USDG on Robinhood Chain) pays an owner-allowlisted payee from the agent wallet, within `maxAmount` and the caps, and asks again with the payment. Version 2 wallets send the standard signed payment (EIP-3009, registered on chain first and confirmed by the wallet with ERC-1271); version 1 wallets, or servers that ask for it, get a direct transfer with the transaction hash as proof |

State: `~/.omega-agent/strategies.json` (or `OMEGA_AGENT_STRATEGY_FILE`), mode 600, no keys.

To charge agents for your own API, put [@omegavaultrh/x402-seller](https://www.npmjs.com/package/@omegavaultrh/x402-seller)
in front of it.

A stolen key file and passphrase give exactly the agent's on-chain rights: allowed calls, up to the remaining caps,
until the key expires or the owner revokes it or pauses the wallet. Set `OMEGA_AGENT_WALLET_FACTORY_<chainId>` only
before the factory is in the deployments file; `OMEGA_BASE_RPC_URL` picks the Base RPC.

Arbitrum One (42161), OP Mainnet (10), Ethereum (1) and Unichain (130) are known to every agent tool (`chainId`) but open only once
Omega's agent wallet factory is in that chain's deployments file; until then the tools answer "Omega agent wallets are
not deployed on <name> (<id>) yet." Their RPCs: `OMEGA_ARBITRUM_RPC_URL`, `OMEGA_OPTIMISM_RPC_URL`,
`OMEGA_ETHEREUM_RPC_URL`, `OMEGA_UNICHAIN_RPC_URL` (default: public RPCs). `omega_pay_request` reads USDC options there as well.

## Rules the tools follow

- Tokens are identified by **address**. Symbols work only for ETH, WETH, USDG and OMEGA (ETH, WETH and USDC on Base);
  anyone can copy a name.
  A mistyped checksum is refused.
- Every token that is not pinned gets the risk check first. Blocked tokens are refused; high-risk tokens need
  `acknowledgeRisk: true`, which an agent should only set after its user read the warnings.
- Approvals are for the exact amount, never unlimited, and only when the current allowance is too low.
- A built swap is valid for 10 minutes. Send its transactions in order from the account it was built for, unchanged.
- A result with `ok: false` is a refusal (a failed check, a short balance, a blocked recipient). Agents should report
  it, not work around it. Look-alike recipients need `acknowledgeWarnings: true` after the user checked the address.
- `omega_send_build` compares the recipient with the addresses the account sent to before (the chain's explorer API)
  and with `knownRecipients`. When the explorer cannot be reached it says so, and only `knownRecipients` and Omega's
  known contracts are compared.
- Vault withdrawals are signed only on the user's device (ML-DSA-65 device key); `omega_vault_read` explains how but
  builds no vault signature.
- Every Omega swap pays the Omega fee shown in the quote (0.30%, 0.10% between stablecoins, 1% ceiling in the
  contract). Fees are split 40% $LOCK buybacks, 50% lockers, 10% team by contract.

## Example

```js
import { createTools } from '@omegavaultrh/mcp';

const omega = createTools();
const q = await omega.swapQuote({ tokenIn: 'ETH', tokenOut: 'OMEGA', amount: '0.01' });
const b = await omega.swapBuild({ account: '0xYourAgentWallet', tokenIn: 'ETH', tokenOut: 'OMEGA', amount: '0.01' });
// b.transactions: sign and send them in order with the agent's wallet
```

## Hosted server

The same tools are served over MCP Streamable HTTP at `https://mcp.omegavault.tech/mcp` (once deployed), for MCP
clients that connect to remote servers: add it as a remote server with that URL, no authentication. The hosted
server offers only the read and unsigned-build tools: never the signing tools (agent key, execute, requests,
strategies, paid requests) nor the local privacy tools, and it holds no key. To run your own, embed `createOmegaMcpServer({ hosted: true })` behind an HTTP transport; the OMEGA
deployment is `services/mcp-http` in the repository.

## Tool definitions

`OMEGA_TOOL_DEFINITIONS` is the table the server registers from: each tool's name, title, description, zod input
shape, hints, `kind` (`read`, `build`, `local` or `sign`) and handler. `omegaToolDefinitions({ signer, hosted, local })`
filters it, `UNSIGNED_TOOL_NAMES` lists the 21 read and build tools and `LOCAL_TOOL_NAMES` the 3 that read a local
file (33 tools in all). For agent frameworks (AI SDK, LangChain.js) use
[@omegavaultrh/agent-tools](https://www.npmjs.com/package/@omegavaultrh/agent-tools), built on this table.

## License

MIT. See [LICENSE](./LICENSE). Docs: [docs.omegavault.tech/developers/agents](https://docs.omegavault.tech/developers/agents).
