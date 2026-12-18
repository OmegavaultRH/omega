# @omega/web

OMEGA web app: Vite 8 + React 19 + TypeScript, port 3200. Live at app.omegavault.tech on Robinhood Chain mainnet (4663): vaults, device linking and recovery, Omega swaps, privacy pools (private sends, shielded swaps, private bridge-out), partner bridges (Across, Relay) and the official bridge, HoodLock and security checks, all signed by the user's own wallet (browser wallets through EIP-6963, phone wallets through WalletConnect). Feature states come from `packages/domain/src/maturity.ts`; flows whose contracts are not deployed yet (for example the Relay fee wrapper, Omega's own bridge) say so on screen.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm dev` | Dev server on http://127.0.0.1:3200 (no CSP meta tag; local endpoints allowed) |
| `pnpm build` | Production build into `dist/` (strict CSP, no local endpoints, dev extension id ignored) |
| `npx vite build --mode devnet` | Build for the local devnet and E2E: allows anvil `:8545`, the API `:3500` and the unpacked extension id |
| `pnpm typecheck` | `tsc -p .` |
| `pnpm test` | Vitest unit tests (`apps/web/src/**/*.test.ts`) |
| `pnpm e2e` | `node e2e/run.mjs`: production build (CSP check), devnet build, anvil + factory deploy, `vite preview`, Playwright Chromium tests, screenshots in `shots/`, perf in `shots/perf.json`. Stops anvil and preview when done. `--only a,b` runs selected tests, `--no-shots` skips screenshots. |

The E2E mock wallet never broadcasts. It rejects requests with 4001, returns a synthetic hash, or forwards only to the local anvil on chain 31337.

## Build modes and environment

| Variable | File | Used for |
| --- | --- | --- |
| `VITE_EXTENSION_IDS` | `.env.production` (empty) | Published OMEGA extension ids, comma-separated. `/handoff` refuses any other id before sending anything. While it is empty, a production build refuses every handoff link. |
| `VITE_EXTENSION_DEV_ID` | `.env.development`, `.env.devnet` | Id Chrome gives the unpacked extension at `apps/extension/dist`. Chrome derives it from that path, so update it if the checkout moves. Ignored in production mode. |
| `VITE_API_ORIGIN` | `.env.production` (empty) | HTTPS origin of the Omega API. It is added to CSP `connect-src` when set. |
| `VITE_REOWN_PROJECT_ID` | `.env.production` | Public Reown (WalletConnect) project id (set 2026-12-18; allowed domain app.omegavault.tech). WalletConnect is hidden when unset. |

## Security headers

`csp.config.ts` builds the Content-Security-Policy, which `vite.config.ts` writes into `index.html` as a meta tag. A meta tag cannot provide everything:

- `frame-ancestors` is ignored by browsers when it comes from a meta tag, so the meta CSP leaves it out instead of appearing to protect.
- `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy` and `Cross-Origin-Opener-Policy` also need response headers from the host.

The app is hosted on Vercel (since 2026-12-17). The response headers, including CSP with `frame-ancestors 'none'` and `X-Frame-Options: DENY`, are set in `infra/vercel/omega-app/vercel.json`; keep it in step with `csp.config.ts`.

## Keys

Device keys and recovery kits are made in a dedicated Web Worker (`src/workers/keys.worker.ts`, `src/vault/keyClient.ts`). Making a vault takes two explicit steps. Step 1 creates the device key. Step 2 creates the recovery kit in a separate session: the device-key worker is terminated first, and the recovery key is made in a new worker that is closed when it finishes. This separates the two keys in memory, but it is not the second device or offline machine that `docs/key-lifecycle.md` §8 recommends, and the UI says so. Passphrases are cleared from React state as soon as they are handed to the worker.
