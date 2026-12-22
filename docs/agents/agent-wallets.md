# Omega agent wallets (spend caps for AI agents)

An **Omega agent wallet** is a small on-chain account that an AI agent can operate within hard limits that its human
owner sets. The limits are enforced by the contract, not by the agent's software: a compromised agent, a stolen agent
key or a malicious prompt can spend at most what the caps allow before the key expires or the owner pulls the switch.

- Contracts: `contracts/src/agents/OmegaAgentWallet.sol`, `contracts/src/agents/OmegaAgentWalletFactory.sol` (v1,
  deployed). Version 2 (`OmegaAgentWalletV2.sol`, `OmegaAgentWalletFactoryV2.sol`) is deployed next to v1 and adds a
  rolling spend limit, owner approval above the caps, direct Across deposits and privacy-pool deposits: see
  "Version 2" below. v1 wallets keep working unchanged.
- Chains: chain-agnostic. Robinhood Chain (4663) first, Base (8453) with the same code. Arbitrum One (42161), OP
  Mainnet (10) and Ethereum (1) are prepared and fork-tested, and open once the factories are in their deployments
  files (see "Next chains"). Every agent transaction stays far below the per-transaction gas cap of 2^24 (see "Gas").
- MCP: `@omegavaultrh/mcp` (`packages/mcp`) reads wallets, builds owner transactions, and wraps swaps, bridges and
  sends in `execute` when an `agentWallet` is given. An optional, operator-enabled signer lets the agent hold its own key.
- Web app: the **Agents** page (`apps/web/src/pages/Agents.tsx`, `/agents`) is the owner's side: list, create, deposit,
  withdraw, pause, limits, agents, recipients and the MCP settings for the agent, signed in the owner's own wallet.
- Shared code: `packages/chain/src/agentWallet.ts` (ABIs, default rules, reads, the local policy check, owner
  transaction builders, the owner's wallets from the factory's `WalletCreated` events). Browser-safe; the MCP server
  re-exports it and keeps only the agent-side batch check and the key handling.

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
- **Off-chain signatures.** A v1 wallet does not implement ERC-1271, so it cannot sign permits or Permit2 messages;
  nothing can pull from it with a signature. A v2 wallet answers ERC-1271 for exactly one kind of message: an EIP-3009
  payment the agent registered on chain and that was charged against the caps (see "Version 2", 7). Permits, Permit2
  and every other message are refused.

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

## The Agents page (web app)

The owner's side, on Robinhood Chain (4663) and Base (8453), in the Mainnet environment, where the factory is in the
deployments file of that chain. The agent's key never touches the page.

- **Listing.** The factory has no list of its own: the page reads its `WalletCreated(wallet, owner indexed, …)` events
  for the connected owner from the factory's deployment block, and adds the wallets made or added in this browser
  (addresses only, `localStorage`). Some public RPCs refuse log searches (Base's public endpoint does); then the page
  says so and lists the known wallets, and the owner can add a wallet by its address (checked: `isWallet` on the factory
  and `owner()` is the connected wallet).
- **Create.** Agent address (a contract is refused), a limit per transaction and per period for ETH and the network's
  verified tokens (Base: USDC, WETH; Robinhood Chain: WETH, USDG, and $OMEGA once launched), one period for all (an hour,
  a day, a week or 30 days), the key's expiry (30 days by default) and the recipients (the owner by default), plus the
  chain's default rules. `planAgentWallet` refuses bad input in plain words; the preview lists the policy in plain words
  and the address from `predictWallet` before the owner signs `createWallet`.
- **Manage.** Per wallet: balances, limits and what is left in the current window, agents with expiry, recipients;
  deposit (plain ETH send or a token `transfer` to the wallet), withdraw (also while paused), pause and unpause, set or
  remove a limit, add, extend or remove an agent, add or remove a recipient; the MCP settings and the line that names
  the wallet for the agent.
- **Every transaction** is built by `@omega/chain`, simulated from the owner (`eth_estimateGas`; a revert comes back in
  plain words before the wallet opens), carries an explicit gas limit (estimate × 1.3 + 30,000, below 16,000,000 and so
  below Base's 2^24 cap) and must pass the write gate's `agentWalletTxRule` (`apps/web/src/flows/writeGate.ts`):
  `createWallet` on the deployed factory with no ETH; one of `setCap`, `removeCap`, `setAgent`, `revokeAgent`,
  `setPaused`, `setRecipient`, `withdraw` on the wallet the page read, with no ETH; or a deposit to that wallet (plain
  ETH, or `transfer` of a verified token of the chain). Never `execute`, `ownerExecute` or `transferOwnership`.
- No capability cell: the page is gated by the factory being in the deployments file and the Mainnet environment, as
  HoodLock is. A cell in `packages/domain/src/networks.ts` would need a feature in the registry for Robinhood Chain and
  rows for every client and network.

## Gas

All far below Base's per-transaction cap of 2^24 = 16,777,216:

| What | Gas | Where measured |
| --- | --- | --- |
| Deploy the factory (one creation, the plan's only step) | 4,957,568 | `plan.mjs --agentwallet` on forks of 4663 and 8453 |
| Create a wallet (one agent, 1-2 caps, default rules) | 3.7-3.9 M | `AgentWalletFork`, `OmegaAgentWalletTest.test_gas` |
| Agent `execute`: ETH -> $OMEGA through the live Omega swap router (Uniswap v4, Pons hook) | 405,817 (whole transaction) | MCP signer fork test (`packages/mcp/src/agentWallet.fork.test.ts`) |
| Agent `execute`: approve + token swap (mock venue) | ~160 k | `OmegaAgentWalletTest.test_gas` |
| From the Agents page on a Base fork, real factory: `createWallet` (ETH and USDC caps) | 3,811,940 | `apps/web/e2e/agents-fork.mjs` |
| From the Agents page: deposit 0.5 ETH / 50 USDC | 21,055 / 62,171 | same |
| From the Agents page: `setCap`, `setPaused(true)`, `withdraw` ETH, `setPaused(false)`, `setAgent`, `revokeAgent` | 61,659 / 30,217 / 35,370 / 30,205 / 80,476 / 42,133 | same |
| Create a wallet on Base through the deployed factory (ETH + USDC caps, 2 recipients) | 3,860,314 | `packages/mcp/src/strategies.fork.test.ts` |
| Agent `execute` on Base: DCA run, 0.001 ETH -> USDC through the live Omega swap router | 309,009-343,509 (whole transaction) | same |
| Agent `execute` on Base: paid request, USDC `transfer` to an allowlisted payee | 104,273 (whole transaction) | same |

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
- `packages/chain/src/agentWallet.test.ts`: the policy plan and its refusals, every owner transaction decoded back, deposits,
  gas limits, the owner's wallets from factory events, the factories' deployment blocks.
- `apps/web/src/flows/writeGateAgentWallet.test.ts`, `apps/web/src/flows/agentWallets.test.ts`: the write gate admits
  only the transactions above (look-alike factory, another wallet, ETH attached, `execute`, missing gas on Base are
  refused); listing with a refused log search; plain-words reverts; the MCP settings.
- `apps/web/e2e/agents-fork.mjs` (`node e2e/run.mjs --only agents_fork_base,agents_fork_robinhood`): on a local Base
  fork against the real factory, the page creates a wallet, deposits ETH and USDC, sets a cap, pauses, withdraws while
  paused, unpauses, adds and removes an agent, each checked on chain. The Robinhood Chain run needs
  `OMEGA_FORK_UPSTREAM` (an archive RPC) and is skipped without it.
- `packages/mcp/src/strategies.test.ts`: strategies (DCA schedule, limit, rebalance), each run sent at most once
  across a crash, a restart, a receipt timeout and a replaced nonce, cap refusals, x402 parsing and refusals, address
  guards (fake RPC).
- `packages/mcp/src/x402.fork.test.ts` (`OMEGA_FORK=1`; Robinhood Chain also with `OMEGA_FORK_UPSTREAM`): on Base and
  Robinhood Chain forks, a v2 wallet (factory deployed by the test) pays a paywall built with `@omega/x402-seller`
  through the Omega facilitator: signed payment registered (154,819 / 149,956 gas), settled by the facilitator with
  the live token (117,100 / 122,914 gas), replay refused; direct transfer (119,556 / 122,527 gas) accepted once;
  over-cap price refused before signing.
- `packages/mcp/src/strategies.fork.test.ts` (`OMEGA_FORK=1`): on a Base fork, a wallet from the deployed factory, two
  DCA runs through the live Omega swap router and a 402 paid in USDC to a local test server that checks the transfer.
- `packages/mcp/src/agentStress.fork.test.ts` (`OMEGA_FORK=1`; Robinhood Chain also with `OMEGA_FORK_UPSTREAM`): the
  whole agent stack under a demanding user and an adversarial agent on Base and Robinhood Chain forks. A v2 wallet
  (factory deployed by the test) is checked after every step against a separate model of the rolling window:
  spends up to the cap, refusals before signing and the same calls forced on chain (reverted), a concurrent burst;
  DCA, limit and rebalance strategies across simulated days; x402 payments (settled once, replay refused, hostile
  402s, the facilitator down: paid once); requests above the caps approved, rejected, expired and front-run; privacy
  pool deposits with owner notes; Across SpokePool deposits; poisoned token metadata and arguments; a stuck, a dropped
  and a replaced strategy transaction and a flaky RPC; key rotation, pause and an owner change to a contract owner.
  Run it (about 10 minutes per chain):

  ```sh
  (cd contracts && forge build src/agents/OmegaAgentWalletFactoryV2.sol src/mocks/MockERC20.sol test/agents/AgentWalletV2Mocks.sol)
  OMEGA_FORK=1 npx vitest run packages/mcp/src/agentStress.fork.test.ts
  OMEGA_FORK=1 OMEGA_FORK_UPSTREAM=<4663 archive RPC> npx vitest run packages/mcp/src/agentStress.fork.test.ts -t "Robinhood"
  ```

  `OMEGA_STRESS_GAS_OUT=<file>` writes the gas of every step as JSON; `OMEGA_STRESS_BASE_PORT` / `OMEGA_STRESS_RH_PORT`
  change the anvil ports (18781 / 18782).
- `packages/mcp/src/agentHardening.test.ts`, `packages/agent-tools/src/adapters.safety.test.ts`: without a chain, a
  flaky RPC never turns a mined run into a dropped one, token and server text is cleaned, signing flows are serialized,
  every tool input is bounded, and the LangChain and AI SDK adapters drop unknown and prototype keys and agree with
  their JSON Schemas.

## Strategies and paid requests (MCP)

With the signer on, `omega_strategy_create` runs DCA, limit and rebalance strategies from the agent wallet and
`omega_pay_request` pays HTTP 402 (x402) requests in USDC on Base or USDG on Robinhood Chain. Both sign only through
the checks above (policy, caps, simulation). Payments go only to recipients the owner allowlisted. A v2 wallet pays the
standard way (a registered EIP-3009 authorization, "Version 2", 7), which any x402 server or facilitator settles; a v1
wallet pays by direct transfer, which only servers that verify a transfer by its hash accept (the Omega facilitator,
`services/x402-facilitator`, does, on both chains). Details: `apps/docs/content/developers/agents.md`.

## Deployed

| Chain | OmegaAgentWalletFactory | Transaction |
| --- | --- | --- |
| Robinhood Chain (4663) | `0xB388A3E05E052eaa1341B77E15a5cE6c83981515` | `0xc2f49b3f…29c76b`, block 143437179 |
| Base (8453) | `0x9B45cD136775A84525Dc3b8657cdfbFcE62e779f` | `0x224c0ae4…214124`, block 73389600 |

Deployed 2026-12-21 from `0x9E698A48C9A6009559E235271683990D40F4aB75` (nonce 90 on 4663, 53 on 8453). On both chains
all 4 plan checks passed and the runtime code matches the plan. Records: `contracts/deployments/<chainId>/agentwallet.json`.
The MCP server and the SDK read the address through `omegaDeployment(chainId, 'agentWalletFactory')`.

The v2 factory is deployed too: see "Deployed (v2)" under "Version 2".

## Deploying the factory

One contract creation, no constructor arguments, no owner:

```
node script/deploy/plan.mjs --agentwallet --config deploy/agentwallet.4663.config.json --deployer <addr>
node script/deploy/plan.mjs --agentwallet --config deploy/agentwallet.8453.config.json --deployer <addr> --rpc https://mainnet.base.org
```

Sign the plan on `/admin/deploy`. The result goes to `contracts/deployments/<chain>/agentwallet.json`
(`agentWalletFactory`); then run `node packages/chain/scripts/gen-deployments.mjs` so the MCP picks it up.

## Version 2

Contracts: `contracts/src/agents/OmegaAgentWalletV2.sol`, `contracts/src/agents/OmegaAgentWalletFactoryV2.sol`. New
files next to v1 (the v1 sources are untouched: their bytes are tied to the deployed, verified factories). Default
rules and ABI fragments for tools: `packages/chain/src/agentWalletV2.ts` (`agentWalletV2DefaultRules`,
`AGENT_WALLET_V2_ABI`).

Everything in "Roles", "The policy" and "What the caps do and do not protect against" above holds for v2, with the
changes below. Kept from v1, each with a v2 test: per-transaction cap on the measured net outflow of a batch, every
allowance the agent sets must be back to 0, no delegatecall path, the agent cannot call the wallet, assets without a cap
cannot be moved by an agent, the owner can always withdraw (also while paused), two-step ownership, per-agent expiry,
pause. ERC-1271 only for registered payments (7 below).

### 1. Rolling spend limit

v1's window starts at the first spend and resets after `period`, so up to `2 x perPeriod` can leave around a window
boundary. v2 keeps, per asset, 13 buckets of width `w = ceil(period / 12)` seconds (a ring of 13 storage slots, so
the gas is bounded: 13 reads per charged asset). A spend at time `t` goes into bucket `floor(t / w)`; it is accepted
only if that bucket plus the 12 before it, including the new spend, stay within `perPeriod`.

**Guarantee.** For a fixed cap configuration, the amount of an asset the agent moves out in ANY closed time interval
`[a, a + period]` is at most `perPeriod`. Proof: `12 w >= period`, so such an interval touches at most 13 consecutive
buckets; at the last spend inside it, the check covered exactly those buckets (and everything spent in them up to then).

**Price of the bound.** A spend stops counting when its bucket leaves the window: at most `13 w <= period + period / 12
+ 13 s` after it was made (1 day: 26 hours; 1 hour: 65 minutes). `remaining(asset)` returns what can be moved now and
`nextReleaseAt`, when the oldest counted spend stops counting.

Owner changes: changing only the amounts keeps the buckets (lowering the cap keeps what was spent); changing the period
carries the amount spent in the last window into the current bucket, where it counts for a full new window;
`resetWindow` and `removeCap` clear the buckets.

Tests: `testFuzz_rolling_anyIntervalWithinCap` (random periods 1 h-3 days, spends and gaps; at every spend the ghost
history of balance changes over `[t - period, t]` is within the cap: the worst interval ends at a spend, so this covers
every interval), `invariant_rollingEthCapHolds` / `invariant_rollingUsdCapHolds` (random swaps, sends, bridge and pool
deposits, jumps to just before and at bucket edges), `testFuzz_rolling_fullyReleasedAfterWindow` (liveness), and unit
tests for the boundary that v1 allowed.

### 2. Owner approval above the caps

- `propose(calls, expiresAt)` (an active agent, not paused): the batch must pass every policy check except the caps
  (rules, allowlists, notes, no call to the wallet); `expiresAt` at most 7 days ahead. The proposal is stored under
  `hash = keccak256(abi.encode(chainId, wallet, id, calls))` with a fresh `id`, and `Proposed(hash, agent, id,
  expiresAt, calls)` carries the exact calls for the UI or the extension.
- `approveProposal(hash, calls)` (owner): only the exact calls (`ProposalMismatch` otherwise), only before the expiry,
  only once (the status is set before the calls run; the wallet's lock refuses re-entry). Every policy check applies
  again with the policy at approval time (including "allowance back to 0"); the caps do not, and nothing is charged
  against the agent's window. Emits `ProposalApproved`.
- `rejectProposal(hash)` (owner) and `cancelProposal(hash)` (the proposing agent) end a pending proposal. `proposals(hash)`
  returns the agent, the expiry, the status (1 pending, 2 executed, 3 rejected, 4 cancelled) and the id.
- A proposal does not lapse when its agent is revoked; the owner decides. Proposing while paused is refused; the owner
  can approve while paused (owner functions keep working).

### 3. Rules with several checks

A v2 rule is `(target, selector, checks[])` with up to 4 checks. Each check reads one calldata word (a top-level
argument, or field `field` behind the offset in argument `arg`; for `bytes`, field 0 is its length; dirty upper bits of
an address are refused):

| Check | The word must be |
| --- | --- |
| `SELF` (1) | the wallet |
| `RECIPIENT` (2) | the wallet or an allowlisted recipient (v1) |
| `LISTED` (3) | an allowlisted recipient, never the wallet (cross-chain recipients: the wallet's address on another chain belongs to nobody) |
| `NOTE` (4) | a one-time value the owner registered with `setNotes` (used up by the call) |
| `ZERO` (5) | 0 |

Default rules (`agentWalletV2DefaultRules`, 4663 and 8453):

| Target | Function | Checks |
| --- | --- | --- |
| Omega swap router | `swap`, `swapToEth` | `quote.recipient` SELF |
| Omega Across contract (4663) | `deposit(p, maxFeeBps, deadline)` | `p.recipient` LISTED, `p.exclusiveRelayer` ZERO |
| Omega send contract (4663) | `send(asset, amount, to, …)` | `to` RECIPIENT |
| Across SpokePool (4663 `0xD29C…7978`, 8453 `0x09ae…EC64`) | `depositV3` (`0x7b939232`) and `deposit` with bytes32 addresses (`0xad5425c6`) | `depositor` SELF, `recipient` LISTED, `message` length ZERO, `exclusiveRelayer` ZERO |
| Omega privacy pools (ETH, USDG on 4663 / USDC on 8453; classical and quantum) | `deposit(asset, value, precommitment)` | `precommitment` NOTE |

Spenders: the swap router, the Omega Across and send contracts, the SpokePool and the ERC-20 pools.

### 4. Across with zero Omega fee

When the Omega fee is 0 the bridge builds a direct SpokePool `depositV3` (`packages/chain/src/across.ts`). v2 allows
it with the output chain and token as given and:

- `depositor` = the wallet: a deposit nobody fills is refunded to the wallet on the origin chain;
- `recipient` = an allowlisted recipient (LISTED): the output can only reach an address the owner chose;
- `message` empty: a message makes Across call the recipient with it, and a handler contract could forward the output
  elsewhere;
- speed-ups that change the recipient need the depositor's signature; the wallet's ERC-1271 answers only for registered
  EIP-3009 payment digests (7 below), so no speed-up signature can exist.

- `exclusiveRelayer` = 0 (since the 2026-12 security review, SEC-A2-01): no single relayer, such as one the agent
  controls, gets the exclusive right to fill. The bridge builder drops the exclusive window for agent wallets.

Not bound on chain (the rule format has no "equals this value" or "at least this share of another word" check): the
agent chooses `outputAmount`, `outputToken` and `destinationChainId`. Omega's clients refuse an output token other
than the pinned equivalent, a chain Omega does not offer and an output below the input minus 5% (plus the Omega fee)
(`acrossCallProblem`), and the owner's review of a request shows a WARNING for such a call. A misbehaving agent key can
skip the clients: with an open fill, any relayer can race a tiny-output deposit, so up to the caps can still be lost
this way. The whole input counts as a spend.

Also from that review: the agent's tools refuse a swap into a token without a cap (it could not be moved afterwards,
SEC-A2-02), the owner's views flag rules on capped tokens or on contracts outside Omega's defaults (SEC-A2-02/03), and a
wallet someone else created in the owner's name is flagged with its agents and recipients before any deposit or
approval (SEC-A2-05).

### 5. Privacy pools

A pool deposit is a spend like any other (measured, within the caps). The precommitment must be a NOTE: a value the
owner registered from secrets only the owner (its app) holds. So:

- the agent cannot make a note of its own: whoever knows a note's secret can withdraw it, privately, to any address,
  and that is exactly what the wallet must not let the agent do;
- withdrawals of the wallet's notes need the owner's secrets, so they go wherever the owner sends them (relayed
  withdrawals are off-chain: the owner's app builds them for the owner's recipients);
- the pool records the wallet as the depositor: ragequit returns the funds to the wallet, through `ownerExecute`;
- a note is used once (the wallet and the pool both refuse a second deposit with it); `setNotes(notes, false)` takes
  unused ones back.

An owner who wants the agent to hold its own notes can add a pool rule without the NOTE check, knowing that a pool
deposit then has the same effect as a transfer to an unknown address (still within the caps).

### 6. An Omega vault as owner

The owner can be any contract that makes plain calls. An Omega vault (`contracts/src/vault/OmegaVault.sol`) can: its
`EXECUTE` action calls an allowlisted target and selector (never delegatecall) with ML-DSA-65-signed calldata, and none
of the agent wallet's owner functions is on the vault's forbidden-selector list. So no new mechanism was added to the
wallet. Steps: create the agent wallet with `owner = vault` (or `transferOwnership(vault)` and a vault `EXECUTE` of
`acceptOwnership`), allow each owner function once with `SET_CALL_PERMISSION`, then each owner action is one vault
transaction (one ML-DSA-65 verification).

The MCP builds both steps: `omega_agent_wallet_build` action `transferOwnership` (from the current owner, `newOwner`;
refused for an agent key of the wallet, the wallet itself or the current owner; the zero address cancels) and action
`acceptOwnership` (with `owner` = the pending owner, simulated from it; the result names the selector an Omega vault
must allow first).

Fork-tested with the deployed vault factories and ML-DSA-65 verifiers (`AgentWalletV2Fork`, test keys): the vault
allows `setPaused` and `approveProposal`, approves an over-cap request and pauses the wallet; the agent is then refused.
Every vault transaction stays below 2^24: 8.73-8.85 M gas each (Base and 4663).

### 7. Signed x402 payments (EIP-3009 through ERC-1271)

x402's standard `exact` scheme on EVM chains is a signed EIP-3009 `transferWithAuthorization` that a facilitator
settles. A contract wallet signs through ERC-1271, and a plain "the agent key signed it" would let a signature move
funds outside the caps. So the wallet only vouches for payments it charged first:

1. The agent calls `authorizePayment(token, to, amount, validAfter, validBefore, nonce)`. The token must be capped, `to`
   must be an allowlisted recipient, `amount > 0`, and `validBefore` at most `paymentDeadline(token)`: the end of the
   current spend bucket of the token's cap, and at most 1 hour (`MAX_PAYMENT_TTL`) away. The amount is charged against
   the caps NOW (per-transaction and rolling, exactly like a transfer: `OverTxCap` / `OverPeriodCap`), and the
   authorization is stored under its EIP-712 digest (computed with the token's own `DOMAIN_SEPARATOR()` and the
   EIP-3009 type hash, `paymentDigest`). Event `PaymentAuthorized`.
2. The agent signs that digest with its key (65 bytes) and sends the standard x402 payload (`signature` and
   `authorization` with `from` = the wallet).
3. The token calls `isValidSignature(digest, signature)`. The wallet returns the magic value only if the digest is
   registered and not cancelled, `block.timestamp < validBefore`, the signature (low-s, 65 bytes) is by the agent that
   registered it, that agent is still active, the token is still capped and the wallet is not paused. Everything else
   gets `0xffffffff`.
4. The token's own nonce makes it single-use. The owner or the registering agent can withdraw it with
   `cancelPayment(digest)`; revoking the agent or pausing the wallet also stops it.

Why the caps stay binding:

- the amount is charged at registration, so the sum of what can ever be settled is within the caps (a cancelled or
  never-settled payment stays charged until the window releases it; there is no refund path to get wrong);
- the payee, amount, token, validity and nonce are all inside the digest; the token recomputes it, so a facilitator
  cannot change any of them (another payee, another amount: another digest, refused);
- the settlement can only happen in the bucket that was charged (validBefore is at most the end of that bucket), so
  the rolling guarantee ("Version 2", 1) holds at the real transfer times, not only at registration times;
- no other message is ever valid: permits (EIP-2612), Permit2, Across speed-ups and anything else have other type
  hashes, so their digests are never registered.

Tokens: USDC on Base (FiatToken v2.2) and USDG on Robinhood Chain (Paxos, `0x5fc5…1d168`) both accept ERC-1271
signatures in `transferWithAuthorization` (both the `bytes` and the `(v, r, s)` entry points; checked on forks). USDG
does not revert on a used nonce: it emits `AuthorizationAlreadyUsed` and moves nothing, so a settler must check the
`Transfer` event, not only the receipt status (the Omega facilitator does).

Close to the end of a spend bucket the window left can be short (2-hour buckets for a 1-day period); the MCP waits for
the next bucket when less than 30 seconds are left.

### Gas (v2)

| What | Gas | Where measured |
| --- | --- | --- |
| Deploy the v2 factory (the plan's only step; creates the factory and its wallet-code contract) | 5,816,611 | `plan.mjs --agentwallet` with `agentwalletv2.<chain>.config.json`, forks of 4663 and 8453 |
| Create a wallet with the default rules (1 agent, ETH + stablecoin caps, 8 rules, 6 notes) | 6.04 M (8453), 6.20 M (4663) | `AgentWalletV2Fork` |
| Agent `authorizePayment` (signed x402 payment, 1 capped token) | 158,107 (8453), 153,244 (4663) | `AgentWalletV2Fork` |
| Facilitator `transferWithAuthorization` from the wallet (ERC-1271), live USDC / USDG | 119,258 (8453), 125,038 (4663) | `AgentWalletV2Fork` |
| Create a wallet with the largest policy (8 agents, 17 caps, 32 rules x 4 checks, 32 + 32 addresses, 32 notes), whole transaction | 13,023,718 | `test_gas_maxPolicyCreateBelow2pow24` |
| Agent `execute`: direct SpokePool `depositV3`, ETH | 184,759 (8453), 195,250 (4663) | `AgentWalletV2Fork` |
| Agent `execute`: approve + SpokePool `deposit` (bytes32), stablecoin | 217,641 (8453), 221,137 (4663) | `AgentWalletV2Fork` |
| Agent `execute`: privacy pool ETH deposit | 1,134,152 (8453), 1,131,928 (4663) | `AgentWalletV2Fork` (the pool's Merkle insert) |
| Agent `execute`: approve + privacy pool stablecoin deposit | 1,204,460 (8453), 1,207,774 (4663) | `AgentWalletV2Fork` |
| Agent `execute`: ETH -> $OMEGA through the live swap router | 577,560 | `AgentWalletV2Fork` (4663) |
| Owner `approveProposal` (0.05 ETH pool deposit) | 1,055,625 | `AgentWalletV2Fork` |
| `propose` / `approveProposal` (one plain send, mock) | 104,872 / 54,498 | `test_gas` |
| Vault transaction (ML-DSA-65 + `SET_CALL_PERMISSION` or `EXECUTE` on the agent wallet) | 8.73-8.85 M | `AgentWalletV2Fork` |

Each "execute" figure is the call's execution gas; the transaction adds 21,000 and calldata. All are far below Base's
per-transaction cap of 16,777,216.

Size: the wallet is 23,652 bytes of runtime code (limit 24,576). Its creation code (23,911 bytes) no longer fits in the
factory's runtime next to the factory code, so the factory's constructor stores it once in a data contract
(`walletCode()`, created by the factory with CREATE at nonce 1; its code is `0x00` followed by the creation code, so it
cannot be called) and `createWallet` / `predictWallet` read it with `extcodecopy`; the factory itself is 2,449 bytes.
The deploy script checks that `walletCode` holds exactly the compiled creation code. The policy is applied by
`initialize` in the creation transaction instead of the constructor (the constructor would duplicate the policy code
in the creation code), with the CREATE2 salt binding `keccak256(owner, salt, keccak256(abi.encode(policy)))`.

### Clients (v2)

The v2 factory is live on Robinhood Chain and Base (2026-12-22, "Deployed (v2)" below). Every client reads it ONLY
through `omegaDeployment(chainId, 'agentWalletFactoryV2')` (`agentWalletFactoryV2` in
`packages/chain/src/agentWalletV2.ts`), so it went live everywhere with the regenerated deployments file
(`contracts/deployments/<chain>/agentwalletv2.json`, `gen-deployments.mjs`). On a network without it, each client
creates v1 wallets and hides the v2-only parts. Shared code: `packages/chain/src/agentWallet.ts`.

- **Reading both versions.** `readAgentWallet` detects the version (`proposalCount()` answers on v2; a v1 wallet
  reverts; a network error is not taken for v1) and reads the v2 shapes (`cap` with 3 values, rules with `checks`).
  For v2, `spent` is what the rolling window counts now and `resetsAt` is `nextReleaseAt`. `checkAgentCall` applies
  every v2 check locally (SELF, RECIPIENT, LISTED, ZERO; NOTE when the registered notes are given, else it is left to
  the simulation). `explainAgentRevert` names the v2 errors.
- **Creating.** `planAgentWallet({ …, version: 2 })` uses `agentWalletV2DefaultRules` and an empty notes list;
  `buildCreateAgentWalletTx` / `predictAgentWalletAddress` encode for the factory of the plan's version.
  `agentWalletCreateFactory(chainId)` picks v2 where deployed, else v1.
- **Requests.** `searchAgentProposals` first reads the requests made by known transactions (`txHashes`: the
  `Proposed` log in each receipt, from the wallet itself), then searches `Proposed` events (they carry the calls)
  newest first: from the wallet's creation block, or for open requests at most 7 days back (the block is estimated
  from block times), filtered by the request hash when one is asked for. It stops once `proposalCount` requests are
  found and reads each status on chain (an open one past its expiry is `expired`; an event whose stored request does
  not match is dropped). A refused search does not throw: the result says `complete: false` with the RPC's reason,
  next to what the receipts gave. `listAgentProposals` is the throwing form; `readAgentProposal` reads one request's
  state. `describeAgentCall` puts a call in plain words.
- **Event searches** (`searchAgentLogs`): newest range first; a range the RPC calls too large is halved (down to a
  minimum), a busy answer (rate limit) is retried with backoff, and after a run of answers the range grows again; a
  bound on requests stops it. `findAgentWalletRecords` returns each wallet with its creation block and transaction.
  `agentWalletCreationBlock` finds the block a wallet was created in by a binary search on `eth_getCode` at past
  blocks (an archive read Base's public RPC answers), else from the factory's `WalletCreated` event for that wallet.
- **Owner calls.** `buildAgentOwnerTx` kinds `approveProposal` (hash and the exact calls), `rejectProposal` and
  `setNotes` (1 to 32 non-zero values below the BN254 field, no duplicates). `AGENT_OWNER_FUNCTIONS_V2` lists them.
- **MCP** (`packages/mcp`): `omega_agent_wallet_build` creates v2 where the v2 factory exists (`version: 1` forces v1;
  `OMEGA_AGENT_WALLET_FACTORY_V2_<chainId>` overrides the address before the deployments file has it) and has the
  `setNotes` action; `omega_agent_wallet_read` shows the version, the rolling window and the rules' checks; two new
  tools, `omega_agent_wallet_proposals` (read) and `omega_agent_proposal_build` (build: approve or reject, owner only,
  pending and not expired, simulated from the owner). When a wrapped swap / bridge / send is over the caps of a v2
  wallet, the refusal carries an unsigned `propose` transaction (24 hours), simulated from the agent key. With the
  signer on, `omega_agent_propose` sends it (or a refused `execute`, with `expiresInHours`, at most 168) after the same
  checks as `omega_agent_execute` (factory wallet, agent active, not paused, every call allowed, expiry, balance,
  simulation; refused when the batch fits the caps), records the request in `proposals.json` next to the keystore
  (`OMEGA_AGENT_PROPOSALS_FILE`, mode 600) and returns the request hash and the transaction hash for the owner.
  `omega_agent_proposal_status` (read) reads one request by hash or transaction; `omega_agent_proposal_cancel` (sign)
  withdraws the agent's own open request. `approveProposal` runs the calls, so there is no send after approval. The
  listing tools take known transactions (`txHashes`, `txHash`) and use the agent's record, so they work where the RPC
  refuses log searches. 30 tools in all, 21 without signing (the hosted server offers those 21).
- **Web app** (`/agents`): creates v2 wallets where possible (the plan says the limits are rolling and that requests
  above them need approval); the cap table shows what is counted and when more frees up; each v2 wallet card lists open
  requests (calls in plain words, what would leave) with **Approve** / **Reject**; a **Privacy notes** tab. The write
  gate (`agentWalletTxRule`) admits `createWallet` on the v2 factory only in its own encoding (and the v1 encoding only
  on the v1 factory), and `approveProposal`, `rejectProposal`, `setNotes` only on the wallet the page checked, with no
  ETH. Requests are searched from the wallet's creation block (remembered with the wallet, else found once by
  `agentWalletCreationBlock` and kept). Where the search is refused, the list is marked partial and the owner can look a
  request up by the transaction hash the agent reports; it is read from that receipt and remembered. Omega's index
  (below) is asked only then, for the owner's wallets (each checked on chain: made by an Omega factory, owned by the
  owner now) and a wallet's request transactions (each read from its receipt).
- **Privacy notes in the web app.** With the owner's notes file unlocked (Privacy page), the tab makes fresh note
  secrets on the device, saves them in the encrypted notes file as pending deposits into the chosen classical pool
  (before anything is sent), then registers their precommitments with `setNotes`. When the agent deposits with one,
  the Privacy page's usual search for pending deposits (by precommitment) finds it and the note becomes the owner's to
  withdraw. Quantum pools are left out (a quantum note needs its own signing key per note). A precommitment made
  elsewhere can be pasted. New notes record the agent wallet as their depositor. The tab lists the notes made for the
  wallet with their state read on chain (`isNote` on the wallet, `usedPrecommitments` on the pool): waiting, used
  (the Privacy page's search for money sent to you adds the deposit), already in the notes file, or not registered.
  **Take back selected** sends `setNotes(…, false)`; once the chain shows a taken-back note unregistered and never
  deposited, it is removed from the notes file. Unregistered notes older than 10 minutes (a `setNotes` never sent)
  can be removed too.
- **Extension.** Home shows "Agent requests" for the v2 wallets the watched address owns (factory events, then the
  open requests of each, searched from the wallet's creation block with the adaptive search); **Review approve** / **Review reject** make an `agent_wallet` job, simulated from the owner,
  that goes through the usual review and signing: the extension's built-in wallet, or the owner's own wallet (MetaMask,
  Rabby, …) through the web app ("My other wallet"), on Robinhood Chain and on Base alike (on Base the web app sets a
  gas limit below 2^24 from its own test run). Hidden where the v2 factory is not deployed or nothing is waiting.
- **Log searches.** Wallet lists and requests come from event logs. Base's public RPC refuses every log search (also
  through an anvil fork, which forwards older blocks to it), while receipts and past `eth_getCode` work there: the
  clients then use receipts of known request transactions and say the list is partial. A dedicated Base RPC avoids it
  (`VITE_OMEGA_BASE_RPC_URL` in the web build, `OMEGA_BASE_RPC_URL` for the MCP server).
  The public API also keeps an index of them (`/v1/agent-wallets/{chain}/owner/{owner}`,
  `/v1/agent-wallets/{chain}/{wallet}/proposals`, `/v1/agent-wallets/{chain}/{wallet}/notes`; `@omega/sdk`
  `agentWalletsOf`, `agentWalletProposals`, `agentWalletNotes`), built by `services/indexer` from the factories in
  the deployments file and every v2 wallet they created (`INDEXER_INDEX_AGENT_WALLETS`). It serves pointers, not
  state: each entry carries the transaction that emitted it and no calldata, so a client fetches that receipt
  (`eth_getTransactionReceipt` works on Base's public RPC), decodes the log from the wallet or factory address
  itself, and re-reads `owner()`, `proposals(hash)` and `isNote(note)` on chain. The index can leave entries out or
  lag (`indexedTo`), but it cannot make one up.

### Tests (v2)

- `contracts/test/agents/OmegaAgentWalletV2.t.sol`: unit and fuzz tests for every item above and every v1 guarantee
  (55 tests).
- `contracts/test/agents/OmegaAgentWalletV2Payments.t.sol` (19 tests, mock EIP-3009 token that checks signatures like
  FiatToken v2.2): register, sign, settle; the caps shared with `execute`; refusals at registration (over the
  per-transaction or rolling cap, payee not allowlisted, uncapped token, validity in the past, too long or past the
  bucket, not an agent, paused, duplicate); refusals at settlement (another payee, amount, nonce or window; expired;
  paused; revoked or expired agent; cap removed; cancelled by the owner or the agent; another key or another agent of
  the same wallet; malleated, short or empty signature; replay); a permit for the wallet signed by its own agent; the
  rolling guarantee at the real settlement time; fuzz: no unregistered digest is ever valid, and nothing settles above
  the caps.
- `contracts/test/agents/OmegaAgentWalletV2Invariant.t.sol`: random agent actions, SpokePool deposits with any
  depositor, recipient and message, pool deposits with any note, owner-approved proposals, signed payments registered
  and settled at any later time before they expire (counted at the real transfer time), time jumps to bucket edges;
  the rolling and per-transaction caps hold, bridge output only reaches allowlisted recipients and refunds only the
  wallet, pool deposits only use the owner's notes, the policy never changes, no allowance outlives a batch, the owner
  can always withdraw.
- The tests have teeth: with the window one bucket short (12 instead of 13), LISTED accepting the wallet, notes not used
  up, the proposal status not set, the expiry not checked, or the ZERO check off, the suites fail (fuzz, invariant and
  unit tests; checked by breaking each check locally).
- `contracts/test/fork/AgentWalletV2Fork.t.sol` (`OMEGA_FORK=1`, `--ffi` for the vault test):
  `AgentWalletV2BaseFork` (RPC `OMEGA_BASE_FORK_RPC`, e.g. a local `anvil --fork-url https://mainnet.base.org`, else
  `base_mainnet`) and `AgentWalletV2RobinhoodFork` (RPC `OMEGA_FORK_UPSTREAM` when set, else `rh_mainnet`): direct
  SpokePool deposits (ETH and stablecoin, both entry points) and their refusals, privacy-pool deposits into the live
  pools with owner notes and the rolling cap across the day boundary, an over-cap proposal approved by the owner, an
  Omega vault owning the wallet, a signed x402 payment settled by the live token through ERC-1271 (USDC on Base, USDG
  on 4663: another payee or amount refused, replay moves nothing, a permit for the wallet refused), and (4663) a swap
  through the live router.
- `packages/chain/src/agentWalletV2.test.ts`: the default rules per chain and the factory selector.
- `packages/chain/src/agentWalletV2Clients.test.ts`: plan and `createWallet` encoding, owner calls, local checks,
  revert texts, the rolling window text, request listing (fake RPC) and version detection.
- `packages/chain/src/agentWalletV2Clients.test.ts` also covers the adaptive search (halving, backoff only when busy,
  the request bound), receipts first, the hash lookup and the creation block (binary search, event fallback).
- `packages/mcp/src/agentWalletV2.test.ts`: the MCP tools on a v2 wallet (fake RPC): create, read, requests, approve
  and reject, notes, the propose transaction over the caps, and the local signer (propose with its refusals, status by
  hash and by transaction, listing from the record when the search is refused, cancel).
- `packages/mcp/src/agentWalletV2.fork.test.ts` (`OMEGA_FORK=1`, after `forge build`): on an anvil fork of Base, the
  MCP signer's request above the caps, read back while every event search is refused, approved by the owner from
  `omega_agent_proposal_build` with the transaction hash (exactly 0.1 ETH leaves), and a second one cancelled. Gas:
  `propose` 103,691, `approveProposal` 61,702, `cancelProposal` 28,446.
- `apps/web/src/flows/writeGateAgentWallet.test.ts`, `apps/web/src/flows/agentWallets.test.ts`: the write gate for the v2
  calls, the privacy notes made for an agent and their chain state, the hints (creation block, request transactions),
  the index fallback; `apps/extension/src/test/agentRequests.test.ts`.
- Browser E2E on local forks (`apps/web/e2e/agents-fork.mjs`, `agents_v2_fork_base`, `agents_v2_fork_robinhood`): the
  test deploys `OmegaAgentWalletFactoryV2` on the fork (synthetic deployer, nonce 0) and builds the app with that
  address in a temporary deployments file, then in the browser creates a v2 wallet and deposits; the agent spends 0.01
  ETH and the page shows the rolling window; the agent's 0.2 ETH request is approved in the page (exactly 0.2 ETH
  leaves), a second one rejected; a note is registered and the agent deposits 0.004 ETH into the live Omega privacy
  pool with it (the note is then used up, a second deposit refused). Then the page's event searches are refused the way
  Base's public RPC refuses them: the request list says it is partial and a third request is found by its transaction
  hash and rejected. Finally a notes file is created on the Privacy page (the test build opens it with `VITE_PRIVACY_TOOLS=on`), two notes are made and registered on the
  card, one is taken back (and leaves the notes file), and the agent's deposit with the other shows it as used. Gas
  (whole transactions):

  | Step | Base (8453) | Robinhood Chain (4663) |
  | --- | --- | --- |
  | Deploy the v2 factory | 5,157,166 | 5,157,166 |
  | `createWallet` (default rules) | 5,478,892 | 5,587,994 |
  | Agent `execute` (0.01 ETH send) | 126,095 | 108,132 |
  | Agent `propose` (first / second) | 103,475 / 86,375 | 103,475 / 86,375 |
  | Owner `approveProposal` (0.2 ETH send) | 49,502 | 49,526 |
  | Owner `rejectProposal` | 30,402 | 30,402 |
  | Owner `setNotes` (1 note) | 70,816 | 70,828 |
  | Agent `execute` (privacy pool ETH deposit) | 1,100,691 | 1,082,743 |
  | Owner `rejectProposal` (request looked up by its transaction) | 30,402 | 30,402 |
  | Owner `setNotes` (2 notes made in the page) | 78,021 | 78,033 |
  | Owner `setNotes` (take back 1 note) | 31,816 | 31,816 |
  | Agent `execute` (privacy pool ETH deposit with a page-made note) | 1,027,239 | 1,009,291 |

### Deploying the v2 factory

One contract creation, no constructor arguments, no owner, next to the v1 factory:

```
node script/deploy/plan.mjs --agentwallet --config deploy/agentwalletv2.4663.config.json --deployer <addr>
node script/deploy/plan.mjs --agentwallet --config deploy/agentwalletv2.8453.config.json --deployer <addr> --rpc https://mainnet.base.org
```

The config's `"factory": "OmegaAgentWalletFactoryV2"` selects `DeployOmegaAgentWalletFactoryV2` /
`VerifyOmegaAgentWalletFactoryV2` and the phase `agentwalletv2`. The result goes to
`contracts/deployments/<chain>/agentwalletv2.json` (`agentWalletFactoryV2`), which `gen-deployments.mjs` merges.
Rehearsal plans (read-only, local forks): `contracts/deployments/plans/plan-agentwalletv2-4663-0x9E698A48-91.json` and
`plan-agentwalletv2-8453-0x9E698A48-54.json`, regenerated for the signed-payment bytecode (2026-12-22):

| Chain | Fingerprint | Factory (CREATE, nonce) | Wallet-code contract (CREATE(factory, 1)) |
| --- | --- | --- | --- |
| Robinhood Chain (4663) | `0x03f579e0ae609992a81d3e414b70441a95a0d979a5f1ea7678c6e8c06ebde141` | `0x396d40bFE294d2be2002d31DC8C7bC285E4480E6` (91) | `0x48A12bD99Ce46dC8eEe096649b03eD889ff6f5d5` |
| Base (8453) | `0xf115f777e556edc0bbf5857b4edba048a7eabfadddb3d17da599a30f87ed753b` | `0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14` (54) | `0xe24a015AaF7262EB799dE4eE8f2FB27CEc3be35c` |

Each: one step, 5,816,611 gas on the fork, 6 verification checks passed. Regenerate them right before signing if
anything under `contracts/src` changed (the plan binds the source hash and the deployer nonce).

### Deployed (v2)

| Chain | OmegaAgentWalletFactoryV2 | Wallet-code contract | Transaction |
| --- | --- | --- | --- |
| Robinhood Chain (4663) | `0x396d40bFE294d2be2002d31DC8C7bC285E4480E6` | `0x48A12bD99Ce46dC8eEe096649b03eD889ff6f5d5` | `0x8718df6c…d72442`, block 144087309 |
| Base (8453) | `0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14` | `0xe24a015AaF7262EB799dE4eE8f2FB27CEc3be35c` | `0xc9dabf41…6d744ca0`, block 73755371 |

Deployed 2026-12-22 from `0x9E698A48C9A6009559E235271683990D40F4aB75` (nonce 91 on 4663, 54 on 8453), from the
rehearsal plans above (same fingerprints and addresses). Gas used: 5,870,502 on 4663, 5,816,611 on 8453. On both
chains all 6 plan checks passed (`VerifyOmegaAgentWalletFactoryV2`, read-only, against the live chain), including
that `walletCode` holds exactly the compiled wallet creation code. Records:
`contracts/deployments/<chainId>/agentwalletv2.json`. Every client reads the address through
`omegaDeployment(chainId, 'agentWalletFactoryV2')`, so new wallets on both chains are v2 (`version: 1` in the MCP
forces v1). Source on Sourcify (4663): the factory is verified (exact match); the wallet-code contract holds data that
is never run (`0x00` followed by the creation code), so there is nothing for Sourcify to match. Compare its code with
`0x00` plus `type(OmegaAgentWalletV2).creationCode` instead.

## Next chains (Arbitrum One, OP Mainnet, Ethereum, Unichain)

The same factories (v1 and v2, unchanged code) are prepared for Arbitrum One (42161), OP Mainnet (10), Ethereum (1) and
Unichain (130),
next to the rest of the remote-chain deployment (docs/multichain/next-chains.md). Nothing is offered there until the
factory is in the chain's deployments file (`packages/chain/src/deployments.<chainId>.ts`):

- `packages/chain/src/agentWallet.ts`: `AGENT_CHAINS` lists Robinhood Chain and every remote chain of
  `packages/chain/src/remoteChains.ts`; `agentWalletFactory` / `agentWalletFactoryV2` read the deployments file.
  `AGENT_WALLET_V2_SPOKE_POOLS` has each chain's Across SpokePool (the one its fee forwarder uses).
- MCP: every agent wallet tool refuses such a chain with "Omega agent wallets are not deployed on <name> (<id>) yet."
  `OMEGA_AGENT_WALLET_FACTORY[_V2]_<chainId>` opens it before the record exists (operators, fork tests).
  RPCs: `OMEGA_ARBITRUM_RPC_URL`, `OMEGA_OPTIMISM_RPC_URL`, `OMEGA_ETHEREUM_RPC_URL`, `OMEGA_UNICHAIN_RPC_URL`
  (default: public RPCs); event
  searches use the same adaptive ranges as on Base.
- x402: `omega_pay_request` reads USDC options on these chains (EIP-712 domain `USD Coin` / `2`; on Unichain `USDC` /
  `2`; read on chain) and pays
  only from a wallet created by an Omega factory on that chain. The Omega facilitator settles USDC on Arbitrum One,
  OP Mainnet and Unichain when the operator lists them in `X402_CHAINS`; it does not offer Ethereum (settlement gas there is above
  most micropayments). The seller kit has `usdcOnArbitrum`, `usdcOnOptimism` and `usdcOnUnichain`.
- Strategies: ETH, WETH and the chain's USDC, through the chain's Omega swap router once it is deployed (Arbitrum One,
  OP Mainnet, Unichain; Ethereum joins with its core, when its Uniswap table is added).

Fork test, the unmodified factories against each chain's real USDC (`contracts/test/multichain/OmegaAgentWalletsRemoteFork.t.sol`):

```
OMEGA_FORK=1 OMEGA_REMOTE_CHAIN=<base|arbitrum|optimism|ethereum|unichain> \
  forge test --match-path test/multichain/OmegaAgentWalletsRemoteFork.t.sol -vv
```

It deploys both factories, creates a wallet with each (ETH and USDC caps), sends ETH and USDC within the caps, is
refused above the per-transaction cap, runs a v2 request above the caps approved by the owner, and settles a v2 x402
payment: `authorizePayment`, the agent's signature, then a third party calls the real USDC
`transferWithAuthorization` through the wallet's ERC-1271 (a larger amount and a replay are refused by USDC). All 3
tests pass on all five chains (2026-12-22). Execution gas (the transaction adds 21,000 and calldata):

| Step | Base | Arbitrum One | OP Mainnet | Ethereum | Unichain |
| --- | --- | --- | --- | --- | --- |
| v1 factory deploy | 4,994,082 | 4,994,082 | 4,994,082 | 4,994,082 | 4,994,082 |
| v1 `createWallet` | 3,669,469 | 3,669,469 | 3,669,469 | 3,669,558 | 3,669,469 |
| v1 ETH send in cap | 114,594 | 114,594 | 114,594 | 114,772 | 114,594 |
| v1 USDC send in cap | 116,706 | 116,706 | 116,706 | 116,974 | 116,707 |
| v2 factory deploy | 5,853,401 | 5,853,401 | 5,853,401 | 5,853,401 | 5,853,401 |
| v2 `createWallet` (2 caps, 2 recipients) | 5,294,514 | 5,294,514 | 5,294,514 | 5,294,603 | 5,294,514 |
| v2 ETH send in cap | 163,564 | 163,564 | 163,564 | 163,742 | 163,564 |
| v2 USDC send in cap | 165,654 | 165,654 | 165,654 | 165,922 | 165,655 |
| v2 `propose` above the caps | 110,201 | 110,201 | 110,196 | 110,195 | 110,195 |
| v2 owner `approveProposal` | 80,455 | 80,455 | 80,455 | 80,550 | 80,461 |
| v2 `authorizePayment` (x402) | 167,358 | 167,358 | 167,358 | 167,478 | 167,357 |
| x402 settle on the real USDC (facilitator) | 118,793 | 118,761 | 118,773 | 118,862 | 118,793 |

The largest step, the v2 factory deployment, is about 6.3 M gas as a transaction: well below 2^24 = 16,777,216 (OP
Mainnet, Ethereum, Base, Unichain) and Arbitrum's ~32 M. No contract change is needed on any of the five chains.

