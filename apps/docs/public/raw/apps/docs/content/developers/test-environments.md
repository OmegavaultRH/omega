---
title: Test environments
section: developers
order: 7
summary: Local anvil, Robinhood Chain testnet 46630, and why environment selection is always deliberate.
status: Live
---

# Test environments

## Environments

| Environment | Chain id | Used for | Allowed actions |
| --- | --- | --- | --- |
| Unit tests | — | Pure logic (`vitest`, `forge test`, `cargo test`) | Anything; no network |
| Local anvil | 31337 | Contract integration, app flows, E2E | Deploy and transact with throwaway keys |
| Robinhood Chain Testnet | 46630 | Canonical bridge and stealth registry checks | Omega contract deployment needs founder approval and a founder-held key |
| Robinhood Chain mainnet | 4663 | Live data and the user's own transactions (HoodLock, Uniswap, bridges) | Only the user's own wallet signs, after review. Test scripts never sign or broadcast |

## Deliberate environment selection

- There is no default write network. Every app and script must be given an explicit environment.
- The environment name and chain id are shown on every screen that can sign.
- Test keys, demo accounts and local chains are kept separate from testnet and mainnet configuration.
- The chain id in every signed OMEGA payload is checked by the contract, so a signature for one network is
  rejected on another.
- Demo mode uses synthetic data only and cannot sign.
- No real funds, ever, in any test environment.

## Local setup

```sh
export PATH="$HOME/.foundry/bin:$PATH"
pnpm install --prefer-offline          # from the repo root
pnpm test                              # TypeScript unit tests (vitest)
pnpm test:contracts                    # Solidity tests (forge)
anvil                                  # local chain on http://127.0.0.1:8545, chain id 31337
```

The HoodLock locker is available as a local mock (`contracts/src/mocks/RobinhoodLocker.sol`) for anvil tests.

:::details Technical detail
- Vault tests (`forge test`) use the Solidity ML-DSA-65 verifier (`MLDSA65Verifier`) with real signatures, so they run on a plain local
  chain or a local fork of Robinhood Chain. The Stylus verifier (on hold) has its own tests:
  `cd contracts/stylus/mldsa-verifier && cargo test`.
- Circuits: `contracts/circuits/scripts/build.sh` makes the PLONK keys from the public Hermez Powers of Tau
  (`powersOfTau28_hez_final_15.ptau`) and refuses to run unless the file's blake2b-512 matches the hash published in
  the snarkjs README. There is no Omega setup secret and no ceremony: anyone can rebuild the keys and verifiers.
- Every Omega deployment is first run as a dry run on a local fork of Robinhood Chain.
:::

## Fork tests and RPC cost

Fork tests (anvil forks in the E2E scripts and `*.fork.test.ts` suites, `vm.createSelectFork` in `forge test`) start
from one pinned block per chain, listed in `tests/fork-blocks.json`. At a fixed block, anvil and forge keep what they
read in `~/.foundry/cache/rpc/<chain>/<block>` (anvil keeps one file per upstream URL), so a second run reads almost nothing from
the upstream. A fork from the latest block downloads the same state again on every run.

- Prefer the public RPCs. Base's public RPC keeps old state, so Base forks use the pinned block from it. Robinhood
  Chain's public RPC keeps only minutes of state, so forks from it start at the latest block; that is free, only
  uncached.
- `OMEGA_FORK_UPSTREAM` (a Robinhood Chain archive RPC) is billed per request. Set it for one run only when the public
  RPC lacks the state a test needs; that run uses the pinned block and fills the cache, and later runs with the same
  URL are served from it. Never commit or print that URL.
- Overrides per run: `OMEGA_FORK_BLOCK_<chainId>=latest|pinned|<number>` for one chain, `OMEGA_FORK_BLOCK=...` for all.
  `OMEGA_FORK_BLOCK=latest` restores the old behaviour.
- Move a pinned block forward only when a test needs newer on-chain state, for example after a new deployment.
- Deployment plans (`contracts/script/deploy/plan.mjs`) and the deployment dry runs fork the latest block on purpose:
  the real deployer's current nonce decides the addresses.
