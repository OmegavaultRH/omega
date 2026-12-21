# Baseline (2026-12-21)

What runs today, checked against the checkout, the live sites, npm and the chain. Each row names the evidence and the
next test. "Verified" means the check in the evidence column was run on the date above; source verification is not an
audit, and no Omega contract has had an independent audit.

## Workspace

| Item | Finding |
| --- | --- |
| Repository | pnpm monorepo (`pnpm-workspace.yaml`): apps `web`, `marketing`, `docs`, `extension`, `ops`; `packages/*`; `services/*`. `apps/mobile` is a standalone Expo project (npm) that consumes `packages/*` through Metro |
| Public copy | https://github.com/OmegavaultRH/omega, updated with normal commits |
| Licence | Root: All Rights Reserved, source published for review. The six SDK packages: MIT |
| CI | GitHub Actions minutes are blocked by billing; checks run locally (commands below) |
| Deploy | `infra/vercel/deploy.sh` from `main` (omegavault.tech, app., docs.) |

## Product claims, verified separately

| Item | Platform | Where | Evidence | Maturity | Risk | Next test |
| --- | --- | --- | --- | --- | --- | --- |
| SDK on npm | npm | `@omegavaultrh/{domain,crypto,chain,security,sdk,privacy}` 0.1.1, MIT | Installed from npm in a clean folder; `SDK_VERSION` 0.1.1; `ACROSS_MIN_FEE_BPS` = {4663: 5} | Live | The brief's `@omegavault` scope belongs to another npm account; Omega's scope is `@omegavaultrh` | Example scripts against the built packages in CI once Actions runs |
| ML-DSA-65 device keys | web, mobile, SDK | `packages/crypto/src/mldsa.ts` | `mldsa.test.ts` (known-answer vectors), vault fork tests | Live (vaults) | Library provenance and FIPS 204 vector set to be listed in one place | Interop check against a second FIPS 204 implementation |
| Recovery kit and timelock | web, mobile | `packages/crypto/src/recovery.ts`, `contracts/src/vault` | `recovery.test.ts`; vault lifecycle e2e on a fork | Live | Old kit versions must stay restorable | Restore every kit version in one test |
| Privacy pools, PLONK proofs on the device | web, extension, mobile | `packages/privacy`, `contracts/src/privacy` | Extension and mobile fork tests prove on the device (extension self-test about 1 s) | Live | Thin pools; legal review per asset | Duplicate-spend, invalid-proof and reorg tests listed together |
| Receive codes (stealth) | web | `packages/chain/src/stealth.ts` | `stealth.test.ts`, live read test | Live | — | — |
| Shielded swaps | web | `contracts/src/privacy/actions/ShieldedSwapAdapter.sol` | fork tests | Live | — | — |
| Exact-amount approvals | web, extension | `packages/security` (`verifyPartnerApproval`) | unit and e2e | Live | — | — |
| Transaction checks | web, extension | `packages/security/src/analyze.ts` | unit, red-team tests | Live | — | — |
| Across and Relay adapters | web, extension, SDK | `packages/chain/src/across.ts`, `relay.ts` | Across fee floor 0.05% from Robinhood Chain (2026-12-20 incident), deposit decoding tests | Live | Partner API answers are untrusted input | Route recovery guide (Milestone C) |
| Token authenticity ($OMEGA) | all | `packages/domain/src/omegaToken.ts` | look-alike tests | Live | — | — |
| Contracts on 4663 | chain | 41 Omega contracts | Sourcify `exact_match` for all 41; the 3 Poseidon libraries are raw bytecode and cannot be source-verified | Deployed, not audited | Admin roles exist (e.g. the BuybackReserve admin in `docs/economics/go-live.md`) | One admin and upgrade map per contract (gate G4) |

## Discrepancies found

| Source | Says | Checkout or chain says | Action |
| --- | --- | --- | --- |
| Multichain brief | Packages under `@omegavault` | `@omegavaultrh` (the other scope belongs to someone else) | Docs use `@omegavaultrh`; nothing to change |
| Multichain brief | Revenue proposal 50% HoodLock-locked `$OMEGA` holders / 40% `$LOCK` buyback and burn / 10% team | The same split is live and contract-enforced since 2026-12-19 ("40/50/10", `docs/economics/go-live.md`) | Existing commitment governs; no change |
| Base docs | Public RPC is "not suitable for production apps" | Used in production since 2026-12-21 (Base live in the web app) | Choose a dedicated production provider |

## Baseline commands (2026-12-21)

| Command | Result |
| --- | --- |
| `pnpm exec vitest run` | 2077 passed, 19 skipped (230 files) |
| `tsc --noEmit` for packages, web and extension; `npx tsc --noEmit` in `apps/mobile` | clean |
| `node apps/web/e2e/run.mjs --only swap_review_rejected,send_one_click_rejected,plain_errors` on unchanged `main` | 3 failures, also on `main`: live mainnet state of the synthetic account and a missing local API (see [milestone-a.md](milestone-a.md)) |
