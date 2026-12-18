# Performance budgets and measurements

Measurements below are local (desktop browser and Node).
"Lead" means the integration owner re-ran the measurement; "agent" means the track agent ran it and the lead reviewed the output.

## Budgets

| Surface | Metric | Budget | Why |
| --- | --- | --- | --- |
| Marketing | LCP, desktop | ≤ 1.0 s | Arrival scene must not block content |
| Marketing | LCP, 390 px, 4× CPU, slow 4G | ≤ 2.5 s | Core Web Vitals "good" |
| Marketing | CLS | ≤ 0.05 | Fixed header and stamps must not shift text |
| Marketing | First-load JS (gzip) | ≤ 130 kB | Instrument, not a game engine |
| Marketing | Idle animation frames | 0 | No rAF while idle, off-screen or hidden |
| Extension | Popup interactive, cold | ≤ 1 s (brief: "usable in ~1 s") | MV3 popup is re-created every open |
| Web app | LCP, desktop | ≤ 1.5 s | Workspace must feel instant |
| Mobile | JS bundle (Hermes bytecode) | ≤ 8 MB | Startup on mid-range Android |
| Contracts | ML-DSA-65 verify | report, no budget | Chain limit is 32M gas per transaction |
| Docs | Broken internal links | 0 | Build fails otherwise |

## Measurements

| Surface | Result | Conditions | Who / when |
| --- | --- | --- | --- |
| Marketing `/` | LCP 96 ms, CLS 0.0006 | desktop, local preview | agent, 2026-12-14 |
| Marketing `/` | LCP 1.06 s, CLS 0.0012 | 390 px, 4× CPU, slow 4G | agent, 2026-12-14 |
| Marketing `/trust` | LCP 1.28 s, CLS 0.0011 | 390 px, throttled | agent, 2026-12-14 |
| Marketing `/lab`, `/proof` | LCP ≈ 350 ms, CLS 0 | desktop | agent, 2026-12-14 |
| Marketing | first load 112 kB gzip; entry 97.9 kB gzip | `vite build` | lead build, 2026-12-14 |
| Marketing `/proof` chunk | 30.8 → 4.9 kB gzip | after `@omega/domain` subpath exports | lead build, 2026-12-14 |
| Marketing | 0 idle / off-screen / hidden-tab animation frames, 0 intervals | Playwright probe | agent, 2026-12-14 |
| Extension popup | interactive 50 ms cold, 44 ms warm | unpacked, real Chromium | agent, reviewed by lead |
| Extension | 43 files, 1,344 KiB; zip 675 KiB; shared chunk 471 kB (viem + zod, used) | `node scripts/build.mjs` | lead build, 2026-12-14 |
| Mobile | iOS Hermes bundle 5,639,026 B; Android ≈ 5.63 MB | `expo export` | lead (iOS), agent (Android) |
| ML-DSA-65 verify (Solidity) | 7,176,700 gas per valid verify; 12.2 KB code | `forge test`, local EVM | lead re-ran (D-008) |
| ML-DSA-65 verify cost | ≈ 1.5e-4 ETH at 0.02 gwei | arithmetic from the gas figure | lead |
| Indexer | 1,507 HoodLock events, full history | public RPC, read-only | agent; incremental pass by lead |
| Docs | 0 broken of 3,155 internal links, 50 routes | build link check | lead, 2026-12-14 |
| Web `/`, `/transparency`, `/swap` | LCP 372 / 364 / ≈388 ms; CLS ≤ 0.0004; first load ≈ 419–428 kB gzip, of which fonts ≈ 176 kB and entry JS 227 kB | vite preview, local | web E2E perf, re-run by lead 2026-12-14 |
| Web key worker | 33 kB gzip, loaded on demand | build | agent |
| Key ops in Chromium (extension) | device key create 317 ms (64 MiB Argon2id + ML-DSA keygen), unlock 346 ms, recovery kit 1,876 ms (256 MiB) | extension E2E, this Mac | lead re-run 2026-12-14 |

## Next measurements

- Web app on a throttled mobile profile (only desktop preview measured).
- Any device: Hermes execution time of ML-DSA-65 and Argon2id.
- Hosted latency of the API and indexer.
- Argon2id timing on low-end hardware and phones. Only measured on this Mac: 1.9 s in Chromium for the 256 MiB recovery KDF, about 5.6 s under Node's test runner.
