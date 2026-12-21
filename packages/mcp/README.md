# @omegavaultrh/mcp

An [MCP](https://modelcontextprotocol.io) server that lets AI agents use OMEGA on Robinhood Chain: swap any token
through the Omega swap contract, bridge out with Across, send (publicly or to a stealth address), clean up approvals,
lock tokens on HoodLock, read Omega vaults, check tokens before buying them, and check any transaction before signing it.

It is **read-only and unsigned** by default. The tools return quotes, checks and unsigned transactions; the agent's own
wallet signs and sends them. OMEGA never holds keys.

**Spend caps for agents.** An Omega agent wallet is an on-chain account the agent operates within limits its owner set:
per-asset caps per transaction and per period, an allowlist of contracts and recipients, an expiry on the agent key and
an owner kill switch, all enforced by the contract (Robinhood Chain and Base). See
[docs/agents/agent-wallets.md](../../docs/agents/agent-wallets.md).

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
| `omega_analyze_transaction` | Decodes and simulates any transaction and flags drains, unlimited approvals, lookalike addresses and failures |
| `omega_balances` | ETH and token balances |
| `omega_hoodlock_locks` | HoodLock token locks an address owns |
| `omega_bridge_quote` | Across quote from Robinhood Chain to Ethereum, Base, Arbitrum and 11 more chains (ETH, WETH, USDG): what arrives, every fee including the Omega Across fee and the relayer fee floor, expected arrival |
| `omega_bridge_build` | Unsigned Across deposit through the Omega Across contract (exact approval first for WETH/USDG), every field checked against the request |
| `omega_send_build` | Unsigned ETH or token transfer after recipient checks: mistyped checksums, burn addresses, token contracts, contracts, look-alike (poisoned) addresses against the account's own history and `knownRecipients`; balance and gas checked |
| `omega_approvals_scan` | Who can spend an address's tokens: every approval, flagged when unlimited, to an unknown contract or to a non-contract |
| `omega_revoke_build` | Unsigned revokes (allowance to 0) for given token/spender pairs, each simulated |
| `omega_hoodlock_build` | Unsigned HoodLock lock (with exact approval and the Omega fee), extend or withdraw, with the terms and every pre-flight check |
| `omega_stealth_send_build` | Unsigned private send to a fresh stealth address (ERC-5564) from a meta-address or a registered account, announced so only the recipient finds it |
| `omega_vault_read` | An Omega vault's state: factory, balances, devices, recovery delay, pending recovery, withdrawal fee and how withdrawals are signed |
| `omega_agent_wallet_read` | An agent wallet's owner, agents and expiry, pause state, caps with what is left now, allowed calls, spenders and recipients (4663 or 8453) |
| `omega_agent_wallet_build` | Unsigned OWNER transactions: create a wallet (agent key, caps, recipients; default allowed calls are the Omega swap router, Across and send contracts), set or remove caps, add or revoke agents, pause, withdraw |

`omega_swap_build`, `omega_bridge_build` and `omega_send_build` take an optional `agentWallet`: the transaction is built
for the wallet (it pays and receives) and wrapped in one `execute` that `account`, the agent key, signs. It is checked
against the wallet's allowlist and remaining caps and simulated first, so an over-cap request is a clear refusal.

### Optional: the agent's own key

Off by default. With `OMEGA_AGENT_SIGNER=1` and `OMEGA_AGENT_PASSPHRASE` (12+ characters) two more tools appear:

| Tool | What it does |
| --- | --- |
| `omega_agent_key_create` | Generates the agent's key on this machine, encrypted at rest (keystore v3, scrypt, file mode 600, `~/.omega-agent/keystore` or `OMEGA_AGENT_KEYSTORE_DIR`). Returns only the address |
| `omega_agent_execute` | Signs and sends ONE `execute` transaction to an Omega agent wallet that lists the key as an active agent, after the policy, cap and simulation checks. Signs nothing else |

With the signer on, five more tools let the agent run strategies and pay for APIs from its agent wallet:

| Tool | What it does |
| --- | --- |
| `omega_strategy_create` | DCA, limit order or rebalance (ETH / USDC on Base, ETH / USDG / OMEGA on 4663) run by this server while it runs; every run is checked against the caps and simulated before it is signed, and recorded before it is sent so a restart never sends it twice |
| `omega_strategy_list` / `omega_strategy_status` / `omega_strategy_cancel` | Progress, the last runs with hashes and refusals; stop one |
| `omega_pay_request` | Fetches an https URL; on a 402 with x402 requirements (USDC on Base) pays an owner-allowlisted payee with a direct USDC transfer, within `maxAmount` and the caps, and retries with the transaction hash as proof. APIs that accept only signed authorizations (EIP-3009) will not accept it |

State: `~/.omega-agent/strategies.json` (or `OMEGA_AGENT_STRATEGY_FILE`), mode 600, no keys.

A stolen key file and passphrase give exactly the agent's on-chain rights: allowed calls, up to the remaining caps,
until the key expires or the owner revokes it or pauses the wallet. Set `OMEGA_AGENT_WALLET_FACTORY_<chainId>` only
before the factory is in the deployments file; `OMEGA_BASE_RPC_URL` picks the Base RPC.

## Rules the tools follow

- Tokens are identified by **address**. Symbols work only for ETH, WETH, USDG and OMEGA; anyone can copy a name.
  A mistyped checksum is refused.
- Every token that is not pinned gets the risk check first. Blocked tokens are refused; high-risk tokens need
  `acknowledgeRisk: true`, which an agent should only set after its user read the warnings.
- Approvals are for the exact amount, never unlimited, and only when the current allowance is too low.
- A built swap is valid for 10 minutes. Send its transactions in order from the account it was built for, unchanged.
- A result with `ok: false` is a refusal (a failed check, a short balance, a blocked recipient). Agents should report
  it, not work around it. Look-alike recipients need `acknowledgeWarnings: true` after the user checked the address.
- `omega_send_build` compares the recipient with the addresses the account sent to before (Blockscout's public API)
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
server offers only the read and unsigned-build tools: never `omega_agent_key_create` or `omega_agent_execute`, and it
holds no key. To run your own, embed `createOmegaMcpServer({ hosted: true })` behind an HTTP transport; the OMEGA
deployment is `services/mcp-http` in the repository.

## Tool definitions

`OMEGA_TOOL_DEFINITIONS` is the table the server registers from: each tool's name, title, description, zod input
shape, hints, `kind` (`read`, `build` or `sign`) and handler. `omegaToolDefinitions({ signer })` filters it and
`UNSIGNED_TOOL_NAMES` lists the tools that never sign. For agent frameworks (AI SDK, LangChain.js) use
[@omegavaultrh/agent-tools](https://www.npmjs.com/package/@omegavaultrh/agent-tools), built on this table.

## License

MIT. See [LICENSE](./LICENSE). Docs: [docs.omegavault.tech/developers/agents](https://docs.omegavault.tech/developers/agents).
