# Omega agent wallets (spend caps for AI agents)

An **Omega agent wallet** is a small on-chain account that an AI agent can operate within hard limits that its human
owner sets. The limits are enforced by the contract, not by the agent's software: a compromised agent, a stolen agent
key or a malicious prompt can spend at most what the caps allow before the key expires or the owner pulls the switch.

- Contracts: `contracts/src/agents/OmegaAgentWallet.sol`, `contracts/src/agents/OmegaAgentWalletFactory.sol`.
- Chains: chain-agnostic. Robinhood Chain (4663) first, Base (8453) with the same code. Every agent transaction stays
  far below Base's per-transaction gas cap of 2^24 (see "Gas").
- MCP: `@omegavaultrh/mcp` (`packages/mcp`) reads wallets, builds owner transactions, and wraps swaps, bridges and
  sends in `execute` when an `agentWallet` is given. An optional, operator-enabled signer lets the agent hold its own key.

## Roles

| Who | Can do |
| --- | --- |
| **Owner** (a person's wallet or a Safe) | Everything: withdraw any asset, change caps and allowlists, add / revoke agents, pause, run any call (`ownerExecute`, plain `call`, never `delegatecall`), hand the wallet to a new owner (two steps). |
| **Agent** (one or more plain keys, up to 8) | Only `execute(calls)`: a batch of up to 8 calls that pass the policy, while the agent's key has not expired and the wallet is not paused. |
| **Anyone** | Send ETH or tokens to the wallet. Create a wallet for an owner through the factory (it belongs to that owner). |

There is no admin, no upgrade, no proxy and no fee in either contract. The factory only creates wallets and remembers
which addresses it created (`isWallet`).

## The policy

### 1. Which calls an agent may make

Every call in a batch is checked before it runs:

- **Never the wallet itself** (an agent cannot change its own policy) and never `delegatecall` (the wallet has no
  delegatecall path at all).
- **ERC-20 `approve(spender, amount)`**: only on a token that has a cap, only to an allowlisted spender, with ETH
  value 0. After the whole batch, every allowance set in it must be **back to 0** (the spender used exactly what was
  approved). An agent can therefore never leave an approval behind that someone could pull from later.
- **ERC-20 `transfer(to, amount)`**: only on a token that has a cap, only to an allowlisted recipient.
- **Plain ETH** (empty calldata): only to an allowlisted recipient.
- **Anything else**: only an allowlisted `(target, selector)` rule. A rule can also pin an address inside the calldata:
  - `Self`: the address must be the wallet (swap recipients: output always comes back to the wallet);
  - `Recipient`: the wallet or an allowlisted recipient (bridge recipients, sends through the Omega send contract).
  The address is read from a top-level argument, or from a field of a tuple argument (static or dynamic), the same way
  the Solidity ABI decoder reads it; dirty upper bits are refused.
- Rules for the `approve` / `transfer` selectors cannot be added: those two are always handled as above.

Default rules the MCP proposes for a new wallet (from the deployment files in `packages/chain`):

| Chain | Target | Function | Pinned address |
| --- | --- | --- | --- |
| 4663 | Omega swap router `0x87fA…058b` | `swap(quote, sig)`, `swapToEth(quote)` | `quote.recipient` = wallet |
| 4663 | Omega Across contract `0x4925…990B` | `deposit(p, maxFeeBps, deadline)` | `p.recipient` = allowlisted recipient |
| 4663 | Omega send contract `0xF18d…f30b` | `send(asset, amount, to, …)` | `to` = allowlisted recipient |
| 8453 | Omega swap router `0x8d8C…46C3` | `swap`, `swapToEth` | `quote.recipient` = wallet |

Allowlisted spenders default to the same contracts. The owner's own address is the default recipient.

### 2. How much may leave

Caps are per asset (`address(0)` = ETH): a **per-transaction** cap and a **per-period** cap with a period from 1 hour to
365 days. Outflows are **measured, not guessed**: before the batch the wallet reads its ETH balance and the balance of
every capped token; after the batch it reads them again; every decrease is charged against the caps and the whole
batch reverts if a cap is exceeded. That covers ETH `value`, tokens pulled by a spender, tokens sent by a target the
wallet called, fee-on-transfer and anything else that makes the balance drop, without decoding any calldata. Incoming
funds in the same batch reduce the measured outflow (it is the net change of the wallet).

- An asset **without a cap cannot be moved by an agent at all**: approvals and transfers require a capped token, and the
  ETH cap defaults to 0. Tokens bought with capped funds (for example $OMEGA bought with ETH) stay in the wallet until
  the owner gives them a cap or withdraws them.
- Period window: the window starts at the first spend after the previous window ended and lasts `period` seconds; the
  amount spent in one window never exceeds `perPeriod`. Two adjacent windows can together spend up to `2 × perPeriod`
  within slightly more than one period (the same model as the Safe allowance module). Changing a cap keeps what was
  already spent in the current window; `resetWindow` is an explicit owner action.
- The owner sees `remaining(asset)` (per-transaction cap, amount left in the window, when the window resets).

### 3. Time and kill switch

- Each agent key has `validUntil` (unix seconds). After it the key can do nothing.
- `revokeAgent` removes a key immediately; `pause` stops every agent at once. Owner functions keep working while
  paused: the owner can always withdraw.

## What the caps do and do not protect against

Protected (each has a test in `contracts/test/agents`):

- the agent changing its own policy, calling the wallet, or pretending to be the owner;
- spending above the per-transaction or per-period cap, in one batch or across any sequence of batches (fuzz +
  invariant tests);
- draining via `approve` + `transferFrom` (approval to a non-allowlisted spender refused; leftover allowance refused);
- draining via a malicious or allowlisted target that pulls more than approved, re-enters `execute`, re-enters owner
  functions or sends ETH back to hide an outflow until after the measurement;
- ETH leaving as `value` to a contract call;
- swap output sent elsewhere (recipient pinned to the wallet);
- acting after expiry, after revoke, while paused;
- the owner being locked out (owner withdraws during pause, after revokes, with any policy).

Not protected (by design, documented for owners):

- **Bad prices within the cap.** An agent can make a poor trade (the slippage limit is in its calldata). The loss is
  bounded by the cap.
- **Allowances the owner created** with `ownerExecute`; those are outside the agent's batch and outside its caps.
- **Tokens the owner chose to cap that lie about balances.** Cap only tokens you trust.
- **Off-chain signatures.** The wallet does not implement ERC-1271, so it cannot sign permits or Permit2 messages;
  nothing can pull from it with a signature.

## Agents with their own key (optional MCP signer)

By default the MCP server is read-only and unsigned. An operator can enable a signer with `OMEGA_AGENT_SIGNER=1`:

- `omega_agent_key_create` generates a key on the agent's machine and stores it encrypted (Web3 Secret Storage v3,
  scrypt + AES-128-CTR, file mode 600) in `~/.omega-agent/keystore/` (or `OMEGA_AGENT_KEYSTORE_DIR`), with the passphrase
  from `OMEGA_AGENT_PASSPHRASE`. Only the address is ever returned; the key is never printed, logged or put in an error.
- The owner then creates an agent wallet for that address (`omega_agent_wallet_build`, unsigned owner transactions) and
  funds it.
- `omega_agent_execute` signs and sends **only** `execute` calls to an agent wallet that the factory created and that
  lists this key as an active agent, after checking the allowlist and remaining caps and after a successful
  simulation. Anything else is refused.

Threat model: whoever steals the key file and passphrase from the agent host gets exactly the agent's rights: calls the
policy allows, up to the remaining caps, until `validUntil`, and only until the owner revokes or pauses. The owner's
key never touches the agent host. Keep a small ETH balance on the agent key for gas only.

## Gas

All far below Base's per-transaction cap of 2^24 = 16,777,216:

| What | Gas | Where measured |
| --- | --- | --- |
| Deploy the factory (one creation, the plan's only step) | 4,957,568 | `plan.mjs --agentwallet` on forks of 4663 and 8453 |
| Create a wallet (one agent, 1-2 caps, default rules) | 3.7-3.9 M | `AgentWalletFork`, `OmegaAgentWalletTest.test_gas` |
| Agent `execute`: ETH -> $OMEGA through the live Omega swap router (Uniswap v4, Pons hook) | 405,817 (whole transaction) | MCP signer fork test (`packages/mcp/src/agentWallet.fork.test.ts`) |
| Agent `execute`: approve + token swap (mock venue) | ~160 k | `OmegaAgentWalletTest.test_gas` |

## Tests

- `contracts/test/agents/OmegaAgentWallet.t.sol`: unit and fuzz tests for every item in "Protected" above.
- `contracts/test/agents/OmegaAgentWalletInvariant.t.sol`: random agent actions (swaps, approvals of any size to any
  spender, transfers to anyone, calls to the wallet, a malicious puller) and time jumps; the caps per transaction and
  per window hold, no allowance outlives a batch, the policy never changes, the owner can always withdraw everything.
- `contracts/test/fork/AgentWalletFork.t.sol` (`OMEGA_FORK=1`): ETH -> $OMEGA through the live router within the cap,
  refused over the per-transaction and per-period caps and with another recipient, then the owner withdraws.
- `packages/mcp/src/agentWallet.test.ts`: keystore round trip and the Web3 Secret Storage test vector, file modes,
  signer off by default, refusals over the cap and outside the policy before signing, the key never in any output or
  error (fake RPC).
- `packages/mcp/src/agentWallet.fork.test.ts` (`OMEGA_FORK=1`, after `forge build`): agent key, owner creates the
  wallet, the MCP signer swaps within the cap on a 4663 fork and refuses over it.

## Deployed

| Chain | OmegaAgentWalletFactory | Transaction |
| --- | --- | --- |
| Robinhood Chain (4663) | `0xB388A3E05E052eaa1341B77E15a5cE6c83981515` | `0xc2f49b3f…29c76b`, block 143437179 |
| Base (8453) | `0x9B45cD136775A84525Dc3b8657cdfbFcE62e779f` | `0x224c0ae4…214124`, block 73389600 |

Deployed 2026-12-21 from `0x9E698A48C9A6009559E235271683990D40F4aB75` (nonce 90 on 4663, 53 on 8453). On both chains
all 4 plan checks passed and the runtime code matches the plan. Records: `contracts/deployments/<chainId>/agentwallet.json`.
The MCP server and the SDK read the address through `omegaDeployment(chainId, 'agentWalletFactory')`.

## Deploying the factory

One contract creation, no constructor arguments, no owner:

```
node script/deploy/plan.mjs --agentwallet --config deploy/agentwallet.4663.config.json --deployer <addr>
node script/deploy/plan.mjs --agentwallet --config deploy/agentwallet.8453.config.json --deployer <addr> --rpc https://mainnet.base.org
```

Sign the plan on `/admin/deploy`. The result goes to `contracts/deployments/<chain>/agentwallet.json`
(`agentWalletFactory`); then run `node packages/chain/scripts/gen-deployments.mjs` so the MCP picks it up.
