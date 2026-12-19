# OMEGA engineering rules

The chain facts we have verified and the working rules for this repository.

## Verified facts (2026-12-14, read-only RPC)

| Fact | Value | Evidence |
| --- | --- | --- |
| Robinhood Chain mainnet chain id | 4663 (`0x1237`) | `eth_chainId` on https://rpc.mainnet.chain.robinhood.com |
| Robinhood Chain testnet chain id | 46630 (`0xb626`) | `eth_chainId` on https://rpc.testnet.chain.robinhood.com |
| Explorer (mainnet) | https://robinhoodchain.blockscout.com | used by HoodLock |
| Stack | Arbitrum Orbit (ArbOS precompiles respond; `arbOSVersion()` = 116) | `cast call 0x…64` |
| Stylus | `stylusVersion()` = 3, BUT activations are paused: `ArbWasm.activationGas()` = 2^64−1 on 4663 and 46630 (re-verified 2026-12-14). No new Stylus program can be activated today. | `cast call 0x…71` |
| Block gas limit | ~1.1e15 (Arbitrum-style), gas price ~0.02 gwei mainnet | `cast block latest` |
| HoodLock locker (`RobinhoodLocker`) | `0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f` on 4663 | bytecode present; `nextLockId()`=842, `fee()`=0.005 ETH, `admin()`=`0x79c1230cAb12d53D040f5FE1F5279e1A481CCeA2`, `feeCollector()`=`0x96E9b2cA4E5a32dB3646aCf8A62555f5f96E91f0` |
| HoodLock source + ABI | `reference/RobinhoodLocker.sol`, `reference/locker-abi.json` | from the HoodLock repo |
| WETH (mainnet) | `0x0bd7d308f8e1639fab988df18a8011f41eacad73` | read on chain |
| `$LOCK` token address / market | HoodLock `LOCK` `0xd5BF43f29BF7Aa5bb42Ae9e217b84B86EB7a4B94` (18 decimals, no `burn()`: burns go to `0x…dEaD`); canonical Uniswap v3 $LOCK / WETH 1% pool (update 2026-12-17) | supported in code |
| `$OMEGA` token | launches on Pons (Robinhood Chain), founder decision 2026-12-15 | address set at launch |

HoodLock semantics that matter for rewards (from source): one locker contract holds many ERC-20 locks; events
`Locked(id, owner, token, amount, unlockTime)`, `Withdrawn(id, owner, amount)`, `Extended(id, newUnlockTime)`,
`LockOwnershipTransferred(id, from, to)`. **`locksByOwner(prev)` is not pruned on ownership transfer**, so an
eligibility reader must check `locks[id].owner` and `withdrawn`, never trust `locksByOwner` alone. There is no
historical balance API: time-weighted eligibility must be reconstructed from events. Omega must never modify
HoodLock contracts.

## Tooling

- Node 26, pnpm 11, TypeScript 5.9 (apps/mobile follows the version its Expo SDK pins, today 6.0), Vitest 5.
- Foundry (`forge`, `cast`, `anvil`) for the contracts.
- Rust + `cargo-stylus`, `circom` for the circuits.
- Playwright Chromium for the browser tests.

## Working rules

1. **Honesty.** No fabricated balances, metrics, captures, audits, burns, users, TVL, APR, partnerships or
   deployments. Demo data lives only in visually labeled, isolated demo mode. "No known risk found" ≠ "safe".
   Never write "quantum-proof"; never call an internal review an audit.
2. **Signing stays with the founder.** Deploy plans are made on a local fork and signed by the founder's own
   wallet on `/admin/deploy`. No private key or seed phrase is ever handled by tooling, servers or the repo.
3. **Exact math.** Amounts are `bigint` base units end to end. No JS floats for value comparisons.
4. **Dependencies.** Prefer what is already in the pnpm store (`pnpm install --prefer-offline`). Allowed core
   deps: react 19, react-dom, vite 8, @vitejs/plugin-react, viem 2, @noble/hashes, @noble/curves,
   @noble/ciphers, @noble/post-quantum, zod 4, vitest, playwright. Anything else: justify it in `DECISIONS.md`.
   If you add a dependency run `pnpm install --prefer-offline` from the repo root; retry if the lockfile is busy.
5. **Ownership.** Shared packages (`packages/*`) expose their public API from `src/index.ts`; apps and services
   consume those exports.
6. **Evidence.** Every claim of "works" must be backed by a command that was run. Record results in the area's
   README.
7. **Copy.** English, plain, accurate. Feature state words (founder decision 2026-12-15): only `Live`,
   `Launching soon`, `Coming soon`, taken from `packages/domain/src/maturity.ts`. Never "prototype", "beta" or hype.
8. **Design.** See `design/creative-direction.md` once it exists. No purple neon, stock padlocks, generic
   glassmorphism, four-square wallet button grids, card walls or cybersecurity clichés.
9. **Demo addresses must be synthetic.** Never reuse a real address (HoodLock locker, Uniswap, tokens) as a demo
   vault/recipient. Use obviously synthetic values such as `0x0000…de30` and label them `demo address`.
