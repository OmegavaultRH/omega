# Store images

Chrome Web Store images are in `store/images/`, rendered from the **release build in demo state** by
`store/make-images.mjs` (Playwright loads `dist/` as an unpacked extension, chooses "Explore the demo", captures the
popup at 380×600 and the full-page view at 1280×800, then composes them with the official Ω mark):

    pnpm --filter @omega/extension build
    node apps/extension/store/make-images.mjs

| File | Size | Shows |
| --- | --- | --- |
| `images/screenshot-1.png` | 1280×800 | Popup home: balances, the riskiest approval first (DEMO stamps visible) |
| `images/screenshot-2.png` | 1280×800 | A finding with its evidence: checked / best guess / don't know |
| `images/screenshot-3.png` | 1280×800 | Full-page view: security checks for an address |
| `images/screenshot-4.png` | 1280×800 | Full-page view: privacy, who can see what |
| `images/screenshot-5.png` | 1280×800 | Full-page view: bridges explained (official bridge, Across, Relay) |
| `images/promo-small-440x280.png` | 440×280 | Small promo tile (logo, name, one line) |
| `images/marquee-1400x560.png` | 1400×560 | Marquee promo tile |

All PNG, no alpha. Every number shown is the extension's built-in demo data and keeps its DEMO stamp; no real
address appears. Regenerate after UI changes; do not edit the images by hand. Do not crop maturity labels.

The e2e run (`node e2e/run.mjs`) still writes its own review shots to `shots/` (380×600 popups, 1440×900 pages);
those are for review, not for the store.
