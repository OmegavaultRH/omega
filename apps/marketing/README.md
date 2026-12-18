# @omega/marketing

This is OMEGA's public site: "an instrument that prints its proof". It uses Vite, React 19 and TypeScript, with `@omega/design` for tokens, CSS, fonts, the mark and components. It runs on port 3100.

```sh
pnpm --filter @omega/marketing dev        # http://localhost:3100
pnpm --filter @omega/marketing build      # tsc + vite build → dist/ (per-route HTML, sitemap.xml, robots.txt, 404.html)
pnpm --filter @omega/marketing preview    # serves dist with clean URLs (/lab → dist/lab/index.html)
pnpm dev:api                              # optional: real data for /proof and /trust (services/api, :3500)
```

| env | default | |
| --- | --- | --- |
| `VITE_SITE_URL` | `https://omegavault.tech` | Production domain. Used for canonical URLs, the sitemap and OG URLs. |
| `VITE_APP_URL` | `http://localhost:3200` | Target of "Launch app". |
| `VITE_API_URL` | `http://127.0.0.1:3500/v1` | `services/api`. The brief said 3300; the service listens on 3500. |
| `VITE_DISCLOSURE_CHANNEL`, `VITE_CONTACT` | unset | Security disclosure channel and contact; when unset the Trust page links the docs security page. |

## Routes and chapters

| route | what |
| --- | --- |
| `/` | **001 Arrival.** The press: a Core lattice, a layered disc and the proof tape. Pointer, touch and scroll all act on it, and bezel stops link to each chapter. The CTAs are live from the first frame, Skip motion is beside them, and the static press is the same drawing.<br>**002 Protect · Privatize · Verify.** A floor plan whose five rooms you enter by zoom: Authorization, Protected asset, Note ownership, Fee routing and Proof visibility.<br>**003 Lab door.** **004 Showroom**, the products told as a sticky scroll story with availability from the `@omega/domain` FEATURES registry. **005 Proof door.** **006 Trust door.** (The former Exposure chapter was removed on 2026-12-17.) |
| `/lab` | Privacy Lab with five isolated SIMULATION exhibits: mock deposit, transaction approval, simulated shielded transfer, mock recovery and "find the link". Progress is optional and stored only in `localStorage`. |
| `/products/:id` | One page per product: use case, mechanism, constraints and registry availability. |
| `/proof` | Proof Machine (40/50/10) on the live API. The empty state reads "Nothing printed yet" and says why. A demo dataset toggle sits in a stamped DEMO frame. The live HoodLock locker fact shows its source, block range and freshness. |
| `/trust` | At a glance, verified contracts (`docs/chain-support-matrix.md` only), networks, security model, disclosure, fees, the HoodLock relationship and the live locker fact, $OMEGA utility (not issued), source, docs and contact. |
| `/legal/{privacy,terms,risk,rewards}` | `apps/docs/content/legal/*.md` rendered as pages. |
| `/status` | `apps/docs/content/status/index.md` plus every registry feature, grouped by availability. |

Honesty rules held in code:
- Synthetic values carry a label, and demo addresses are patterned and marked "demo address".
- The demo dataset has no transaction hashes.
- Nothing signs, connects a wallet or sends user data. `/proof`, `/trust` and the Proof door issue only read-only GETs to the Omega API.
- Feature-state words come only from the registry. "Quantum Privacy Pools" is described as post-quantum spend authorization, and its proofs remain classical.

## Motion

- Easing is `cubic-bezier(.2,.7,.1,1)` for unfolds (180–260 ms) and `cubic-bezier(.6,0,.2,1)` for orbits (320 ms).
- All drawing is demand-driven: `useLoop` runs rAF only while a draw is pending, the element is on screen and the tab is visible.
- `prefers-reduced-motion` always wins. The in-page switch (in the header) and "Skip motion" can only reduce motion. Both show a fully drawn static version: printed press, chapters without door zoom, and the showroom as a stack.
- Low-power devices (`hardwareConcurrency ≤ 4`, `deviceMemory ≤ 4` or Save-Data) get DPR 1.5 and the 19×19 lattice instead of 27×27.

## Verification (2026-12-14)

The commands below were run against `pnpm preview`, with `services/api` running read-only on the live-indexed 4663 database.

- `pnpm --filter @omega/marketing build`: clean (tsc, then Vite in about 110 ms).
- `node scripts/measure.mjs`:
  - Initial JS+CSS for `/`: 396 kB raw, **112 kB gzip** (2 files). Every other route and room is a lazy chunk. The largest are Proof (30 kB gzip, of which about 25 kB is zod via design `EmptyState`) and Lab (11 kB).
  - Fonts: 9 woff2 files in dist. Only the Latin subsets are fetched, by `unicode-range`.

  | page | LCP | CLS | rAF frames in 3 s idle | off-screen | hidden tab |
  | --- | --- | --- | --- | --- | --- |
  | `/` desktop | 48 ms | 0.0006 | **0** | 0 | 0 |
  | `/` desktop, reduced motion | 60 ms | 0.0006 | 0 | 0 | 0 |
  | `/` 390 px, 4× CPU, slow 4G | 1064 ms | 0.023 | 0 | 0 | 0 |
  | `/lab` desktop | 344 ms | 0.000 | 0 | 0 | 0 |
  | `/proof` desktop | 340 ms | 0.000 | 0 | 0 | 0 |
  | `/trust` 390 px, 4× CPU, slow 4G | 1272 ms | 0.001 | 0 | 0 | 0 |

  Interval timers in 3 s idle: 0 everywhere. The design `TxReview` countdown runs only while a lab review is open.
- `node scripts/shots.mjs`: about 116 screenshots in `shots/`, at 1440×900 (`d-*`) and 390×844 (`m-*`). They cover every chapter, every room and room state, every lab step, the Proof Machine (live, demo, and each lane expanded), Trust, products, legal, status, 404, the Index overlay, reduced motion and Skip motion. There are also two videos, `shots/arrival.webm` (pointer orbit, legend focus, scroll print) and `shots/lab.webm` (shielded transfer, then "find the link"). No page errors.
- `node scripts/og.mjs`: writes `public/og/{home,lab,proof}.png`, 1200×630, in the site's own fonts.

## Fixed chrome

The header is the only fixed element. Once the page scrolls it gets a paper ground and an ink rule (`html[data-scrolled]`, one passive scroll listener, no rAF). Anchors carry `scroll-margin-top` so they land below it. The motion switch lives in the header, so nothing is pinned over content at the bottom. The 116 shots were swept for fixed-element overlap after this change, on desktop and at 390 px.

## Files

- `src/scenes/`: the press (`pressGeometry.ts` for pure layout, `Press.tsx` for the Canvas 2D drawing).
- `src/chapters/`: the home chapters.
- `src/rooms/`: the five lazy rooms.
- `src/lab/`: the exhibits.
- `src/routes/`: the pages.
- `src/content/`: copy and synthetic data.
- `src/lib/`: router, motion, the API client and the domain shim.
- `vite.config.ts`: the `omega-seo` plugin (per-route HTML, sitemap, robots, 404, preview clean URLs).
- `scripts/`: `pw.mjs` (cached Playwright from `design/prototypes/tools`), `shots.mjs`, `measure.mjs`, `og.mjs`.
