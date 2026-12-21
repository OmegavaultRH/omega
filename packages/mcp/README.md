# @omegavaultrh/mcp

An [MCP](https://modelcontextprotocol.io) server that lets AI agents use OMEGA on Robinhood Chain: swap any token
through the Omega swap contract, bridge out with Across, send (publicly or to a stealth address), clean up approvals,
lock tokens on HoodLock, read Omega vaults, check tokens before buying them, and check any transaction before signing it.

It is **read-only and unsigned**. The tools return quotes, checks and unsigned transactions; the agent's own wallet
signs and sends them. OMEGA never holds keys.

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

## License

MIT. See [LICENSE](./LICENSE). Docs: [docs.omegavault.tech/developers/agents](https://docs.omegavault.tech/developers/agents).
