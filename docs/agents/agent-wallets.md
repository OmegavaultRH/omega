# Omega agent wallets (spend caps for AI agents)

An **Omega agent wallet** is a small on-chain account that an AI agent can operate within hard limits that its human
owner sets. The limits are enforced by the contract, not by the agent's software: a compromised agent, a stolen agent
key or a malicious prompt can spend at most what the caps allow before the key expires or the owner pulls the switch.

- Contracts: `contracts/src/agents/OmegaAgentWallet.sol`, `contracts/src/agents/OmegaAgentWalletFactory.sol` (v1,
  deployed). Version 2 (`OmegaAgentWalletV2.sol`, `OmegaAgentWalletFactoryV2.sol`) is deployed next to v1 and adds a
  rolling spend limit, owner approval above the caps, direct Across deposits and privacy-pool deposits: see
  "Version 2" below. v1 wallets keep working unchanged.
- Chains: chain-agnostic. Robinhood Chain (4663) first, Base (8453) with the same code. Every agent transaction stays
  far below Base's per-transaction gas cap of 2^24 (see "Gas").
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
- `packages/mcp/src/strategies.fork.test.ts` (`OMEGA_FORK=1`): on a Base fork, a wallet from the deployed factory, two
  DCA runs through the live Omega swap router and a 402 paid in USDC to a local test server that checks the transfer.

## Strategies and paid requests (MCP)

With the signer on, `omega_strategy_create` runs DCA, limit and rebalance strategies from the agent wallet and
`omega_pay_request` pays HTTP 402 (x402) requests in USDC on Base. Both sign only through the checks above (policy,
caps, simulation). Payments go only to recipients the owner allowlisted, as a direct USDC transfer from the wallet:
the wallet has no ERC-1271, so it cannot give the EIP-3009 / Permit2 signatures x402's standard `exact` scheme uses,
and only APIs that verify an on-chain transfer by its hash accept the proof. Details:
`apps/docs/content/developers/agents.md`.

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

## Version 2

Contracts: `contracts/src/agents/OmegaAgentWalletV2.sol`, `contracts/src/agents/OmegaAgentWalletFactoryV2.sol`. New
files next to v1 (the v1 sources are untouched: their bytes are tied to the deployed, verified factories). Default
rules and ABI fragments for tools: `packages/chain/src/agentWalletV2.ts` (`agentWalletV2DefaultRules`,
`AGENT_WALLET_V2_ABI`).

Everything in "Roles", "The policy" and "What the caps do and do not protect against" above holds for v2, with the
changes below. Kept from v1, each with a v2 test: per-transaction cap on the measured net outflow of a batch, every
allowance the agent sets must be back to 0, no delegatecall path, the agent cannot call the wallet, assets without a cap
cannot be moved by an agent, the owner can always withdraw (also while paused), two-step ownership, per-agent expiry,
pause, no ERC-1271.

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
| Omega Across contract (4663) | `deposit(p, maxFeeBps, deadline)` | `p.recipient` LISTED |
| Omega send contract (4663) | `send(asset, amount, to, …)` | `to` RECIPIENT |
| Across SpokePool (4663 `0xD29C…7978`, 8453 `0x09ae…EC64`) | `depositV3` (`0x7b939232`) and `deposit` with bytes32 addresses (`0xad5425c6`) | `depositor` SELF, `recipient` LISTED, `message` length ZERO |
| Omega privacy pools (ETH, USDG on 4663 / USDC on 8453; classical and quantum) | `deposit(asset, value, precommitment)` | `precommitment` NOTE |

Spenders: the swap router, the Omega Across and send contracts, the SpokePool and the ERC-20 pools.

### 4. Across with zero Omega fee

When the Omega fee is 0 the bridge builds a direct SpokePool `depositV3` (`packages/chain/src/across.ts`). v2 allows
it with the output chain and token as given and:

- `depositor` = the wallet: a deposit nobody fills is refunded to the wallet on the origin chain;
- `recipient` = an allowlisted recipient (LISTED): the output can only reach an address the owner chose;
- `message` empty: a message makes Across call the recipient with it, and a handler contract could forward the output
  elsewhere;
- speed-ups that change the recipient need the depositor's signature; the wallet has no ERC-1271, so none can exist.

Not protected, as for every bridge and swap: the agent chooses `outputAmount` and the exclusive relayer, so it can make
a bad deal (in the worst case a relayer it controls fills a tiny output and is repaid the input). The loss is bounded by
the caps: the whole input counts as a spend.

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

Fork-tested with the deployed vault factories and ML-DSA-65 verifiers (`AgentWalletV2Fork`, test keys): the vault
allows `setPaused` and `approveProposal`, approves an over-cap request and pauses the wallet; the agent is then refused.
Every vault transaction stays below 2^24: 8.73-8.85 M gas each (Base and 4663).

### Gas (v2)

| What | Gas | Where measured |
| --- | --- | --- |
| Deploy the v2 factory (the plan's only step) | 5,157,166 | `plan.mjs --agentwallet` with `agentwalletv2.<chain>.config.json`, forks of 4663 and 8453 |
| Create a wallet with the default rules (1 agent, ETH + stablecoin caps, 8 rules, 6 notes) | 5.52 M (8453), 5.69 M (4663) | `AgentWalletV2Fork` |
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

Size: the wallet is 21,049 bytes of runtime code; the factory, which embeds the wallet's creation code, is 23,599 bytes
(limit 24,576). That is why the policy is applied by `initialize` in the creation transaction instead of the
constructor (the constructor would duplicate the policy code in the creation code), with the CREATE2 salt binding
`keccak256(owner, salt, keccak256(abi.encode(policy)))`.

### Tests (v2)

- `contracts/test/agents/OmegaAgentWalletV2.t.sol`: unit and fuzz tests for every item above and every v1 guarantee
  (55 tests).
- `contracts/test/agents/OmegaAgentWalletV2Invariant.t.sol`: random agent actions, SpokePool deposits with any
  depositor, recipient and message, pool deposits with any note, owner-approved proposals, time jumps to bucket edges;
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
  Omega vault owning the wallet, and (4663) a swap through the live router.
- `packages/chain/src/agentWalletV2.test.ts`: the default rules per chain and the factory selector.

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
`plan-agentwalletv2-8453-0x9E698A48-54.json`. Regenerate them right before signing if anything under `contracts/src`
changed (the plan binds the source hash and the deployer nonce).
