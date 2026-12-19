# Store images

Store images are in `store/assets/`, captured from the real extension by `scripts/store-shots.mjs`:

    node apps/extension/scripts/store-shots.mjs            (builds the test flavour into a temp folder, then captures)

Playwright Chromium loads the extension unpacked with a throw-away profile, creates a fresh wallet with a synthetic
password (never funded, its words never shown), turns on the built-in demo data for the number screens, and opens a
local test page that asks the wallet to connect, so the real approval window appears. Nothing is signed or broadcast.
Each popup capture (380×600 at 2×) is framed at 1× on the Omega Glass background with the official mark and a caption.

| File | Size | Use | Shows |
| --- | --- | --- | --- |
| `assets/screenshot-1-home.png` | 1280×800 | Chrome + AMO screenshot | Home: balances and the first thing to check (DEMO) |
| `assets/screenshot-2-bridge.png` | 1280×800 | Chrome + AMO screenshot | Bridge: official bridge and faster routes compared (DEMO) |
| `assets/screenshot-3-privacy.png` | 1280×800 | Chrome + AMO screenshot | Privacy: private send, receive and balance (DEMO) |
| `assets/screenshot-4-vault.png` | 1280×800 | Chrome + AMO screenshot | Vault: money only your devices can move (DEMO) |
| `assets/screenshot-5-approval.png` | 1280×800 | Chrome + AMO screenshot | Approval window for a site connection (local test site) |
| `assets/promo-small-440x280.png` | 440×280 | Chrome small promo tile | Mark, name, one line |
| `assets/marquee-1400x560.png` | 1400×560 | Chrome marquee tile (optional) | Mark, line, home screen |
| `assets/store-icon-128.png` | 128×128 | Chrome store icon | 96×96 mark tile with a transparent 16 px edge |
| `assets/amo-icon-64.png` | 64×64 | AMO icon (spare; AMO uses the manifest icon) | Mark tile |

Screenshots and tiles are PNG without alpha; the icons keep a transparent edge as Chrome asks. The screenshots show the
example numbers with their DEMO stamps and a synthetic wallet address; no real or personal address appears.
Regenerate after UI changes; do not edit the images by hand.

The e2e runs (`node e2e/run.mjs`, `node e2e/shots-redesign.mjs`) write their own review shots to `shots/`; those are
for review, not for the stores.
