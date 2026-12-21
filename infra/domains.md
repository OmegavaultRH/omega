# Domains

Production domain: **omegavault.tech** (registered by the founder; recorded 2026-12-14). Website, web app and docs are on Vercel; API + indexer on Railway (2026-12-14).

| Host | Serves | Source | Notes |
|---|---|---|---|
| `omegavault.tech` (+ `www` → redirect) | Marketing site | `apps/marketing/dist` | Canonical URLs, sitemap, OG images use this host. |
| `app.omegavault.tech` | Web app | `apps/web/dist` | The production extension hands off to this exact origin (`apps/extension/scripts/build.mjs`). |
| `docs.omegavault.tech` | Docs | `apps/docs/dist` | |
| `api.omegavault.tech` | Public read-only API `/v1` + indexer | Railway project `omega`, service `api` (Dockerfile + `infra/railway/start.sh`, volume `/data`) | DNS: CNAME `api` → the Railway service domain, and TXT `_railway-verify.api`. Marketing uses `VITE_API_URL=https://api.omegavault.tech/v1`; the web app defaults to it in production builds. |
| `relay.omegavault.tech` | Privacy relayer + ASP | Railway project `omega`, service `relayer` (`infra/railway/relayer/`) | Live since 2026-12-17. Allow-list CORS origin `https://app.omegavault.tech` only. |
| `relay-base.omegavault.tech` | Privacy relayer + ASP for Base (8453) | Railway project `omega`, service `relayer-base` (same `infra/railway/relayer/` build, `RELAYER_CHAIN_ID=8453`) | Not created yet (`infra/railway/README.md` "Relayer on Base"). DNS: CNAME `relay-base` → the Railway service domain. Already allowed by the web app's CSP and host header; the app calls it once `VITE_PRIVACY_RELAYER_URL_8453` is set. |

Every host serves the security headers in the deploy `vercel.json`/server config (CSP `frame-ancestors 'none'`, HSTS, nosniff, `Referrer-Policy: no-referrer`).

Before going live: DNSSEC on, CAA record limiting issuers, HSTS preload only after all subdomains serve HTTPS, and register look-alike domains you care about (e.g. `omega-vault.tech`).
