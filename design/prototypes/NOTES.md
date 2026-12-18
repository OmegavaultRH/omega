# OMEGA visual directions: prototype notes

Status: **Design** (local prototypes). All figures are **DEMO** data. Nothing here signs, connects or reads a wallet.

## What is here

| Path | What |
| --- | --- |
| `A-invisible-architecture/{hero,extension,mobile}.html` | Direction A, built, self-contained |
| `B-private-world/{hero,extension,mobile}.html` | Direction B |
| `C-proof-machine/{hero,extension,mobile}.html` | Direction C |
| `index.html` | Comparison board: all 9 in iframes at true size (scaled), a shared state switcher, and the scoring table |
| `src/` | Sources. `shared/engine.js` (state model, toolbar, motion, orbit keyboard, visibility-aware loop), `shared/app.js` (extension/mobile glue), plus `A/ B/ C/` core + theme + surface templates |
| `tools/build.mjs` | Inlines `src/` partials into the 9 self-contained HTML files (no external URLs: the build warns if it finds one) |
| `tools/shoot.mjs` | Playwright screenshots: demo, risk, reduced-motion (pending) per surface; `--all` adds connected/pending/final; heroes also at 390 px |
| `tools/audit.mjs` | Contrast of HTML text, frames idle/hidden, keyboard orbit, pointer wake/settle, FCP, page errors → `shots/audit.json` |
| `shots/` | All screenshots |

Rebuild: `cd design/prototypes && node tools/build.mjs && node tools/shoot.mjs && node tools/audit.mjs`
(Playwright was installed in `tools/` with `npm install --prefer-offline --no-save playwright` and uses the cached Chromium 1255.)

Every prototype has the same prototype toolbar (neutral grey, not part of any direction): the five honest states
(keys 1–5), **Motion on/off**, and **Text view**. URL params: `?state=demo|connected|pending|final|risk&motion=off&text=1&bar=0`.

## Shared behaviour (all 9)

- **CORE** = the selected vault/account. **ORBIT** = five labelled destinations: Protect, Privacy, Activity, Security, Proof.
  Roving tabindex: Tab enters the group, arrow keys and Home/End move, Enter opens, Esc closes. Pointer hover focuses too.
- **PULSE** = real feedback only: a status line (`role=status`), an `aria-live` region that announces state changes
  and acknowledgements, and visual change tied to the state. Nothing looks “done” before the final state.
- **PROOF** = provenance: clicking the vault object (or the Proof destination) shows stage, transaction, block, network
  and finality (sheet in the extension/mobile, readout/legend/receipt in the hero).
- **States:** `No wallet · demo` (synthetic vault, wallet “not connected”), `Connected · no vault` (vault drawn as
  unbuilt/empty), `Deposit pending` (hollow, dashed or hatched; the vault number does **not** include the pending amount),
  `Deposit final` (one restrained closure, then rest), `Risk detected` (a localized mark on the wallet side, linked to the
  Security destination, with the exact reason, the evidence split into “confirmed” and “heuristic”, and the action
  “Review approval — revoking needs a wallet signature”).
- Protected vault balance and ordinary wallet balance are always shown separately with units, and always labelled DEMO.
- Quick actions **Send / Receive / Swap / Security** are always visible on extension and mobile, with no gesture or
  animation needed, and none of them is a 4-square grid (A: a detent rail, B: an editorial index line, C: a perforated ticket strip
  with keyboard keys S/R/W/X).
- **Motion:** respects `prefers-reduced-motion` at load and on change; the toolbar toggle and the hero's visible
  **Skip motion** button switch to static rendering. With motion off, the Core renders its final static frame (the static fallback);
  `<noscript>` text exists in A.
- **Text equivalent:** “Text view” replaces the visual Core with a definition list of the same facts; the SVG/canvas also
  carries a full text description (`<title>`, `aria-label`, `aria-describedby`).
- **Loop:** one `requestAnimationFrame` loop per page, which runs only while something is easing. Purely decorative
  ambient motion (A's pending dashes, C's moving hatch, C's security scan) is throttled to about 15 fps. The loop stops on
  `visibilitychange` and does not restart while hidden.

## Direction A: The Invisible Architecture

**Concept.** A precision optical instrument on graphite. Value sits in nested layers: the protected vault is the
opaque, machined lens at the centre; the ordinary wallet is a translucent glass layer around it (dashed when
disconnected); between them is a transit track. A brushed bezel ring with a calibrated scale turns so that its index mark points at the
focused destination, like a lens focus ring. Pointer movement gives each layer its own parallax, and the depth shadow
and specular highlight follow it. On desktop, callouts label the layers like an optical diagram (L1 vault, L2 wallet).

**Core geometry: layered disc.** Chosen because opaque against translucent is a literal, legible picture of “protected
inside, ordinary outside”, and because a radial orbit fits the square-ish popup and the phone thumb zone.
PROOF opens the lens: the opaque disc turns transparent and the engraved settlement rings appear beneath it.

**States.** Pending = a hollow silver dashed arc on the track, slowly marching, with stage dots (2 of 4) and the curved text
“+0.5000 ETH · SUBMITTED · NOT FINAL”. Final = a cool-green hairline draws once around the track, then rests. Risk = an
inverted (white) notch on the bezel at Security, with a ◆ marker and a leader line. It is shape, not colour, because green
cannot mean danger.

**Accent:** cool green `#8fe0bf`, used only for focus and the single settlement closure.

**Font (production):** Söhne + Söhne Mono (Klim), or ABC Diatype + Diatype Mono. Prototype stack: `system-ui` (SF) at
weight 200 for display, Menlo/SF Mono for labels.

**Tried and discarded:** Activity-ring arcs that encoded each balance as arc length. They read as a score or progress and
hide units, which the brief forbids. Rotating the orbit buttons with the bezel moved targets under the pointer, so the buttons stay
fixed and only the scale turns. Pending text at the top of the track collided with the wallet label, so it moved to the bottom.
A larger vault number overflowed the lens in the popup, so compact mode uses a shorter label set.

## Direction B: The Private World

**Concept.** The product is drawn as an architectural plan on paper: a sheet with grid bubbles (A–D, 1–3), a title
block (drawing, state, sheet number) and a north arrow. The vault is the only room with solid poché walls. The
destinations are rooms around a corridor ring. The connected wallet is the open courtyard outside: a dotted boundary,
with no walls, captioned “Open ground. Not protected by Omega.” The exploration map works like a map: focusing a room draws the route along
the corridor, from the vault's door to that room's door. Opening a room on the hero zooms the whole plan into it (a portal), and
“Back to plan” or Esc returns. The pointer moves the light, so the wall shadow (the walls' height) shifts.

**Core geometry: architectural plan / rooms.** Chosen as the alternative to radial forms. The protection metaphor is
spatial and true to the product (walls protect the vault, nothing protects the courtyard), and it makes the
public site feel explorable.

**States.** Pending = the vault door stands open and a dashed parcel waits in the doorway with “+0.5000 ETH not final”. Final
= the parcel enters and the door swings shut (closure), with “door closed · final at block 1,284,331”. No vault = the room is a
dashed outline, “not built”. Risk = a hatched vermilion patch **in the courtyard** (the approval lives in the wallet, and the
vault walls stay intact) with footnote marker ¹, a leader to the Security room and the footnote text in the legend.

**Accent:** vermilion `#b5391c` (5.0:1 on paper), used for the route, risk and focus outlines.

**Font (production):** GT Sectra or Tiempos Headline/Text (Klim) for the serif, with Söhne for captions. Prototype: Iowan Old Style
(macOS) and Helvetica Neue.

**Tried and discarded:** A single wall drawn as a path with a door cut-out. Its winding produced a diagonal artefact, so the walls
are now rectangles. Zooming around the room's centre as transform-origin left edge rooms half off-sheet, so the zoom now
translates the room to the centre. A 5-room plan with a separate balance strip did not fit the 600 px popup, so the
courtyard carries the wallet balance in the extension and the mobile app adds a ledger row.

## Direction C: The Proof Machine

**Concept.** Kinetic printed matter: a press on paper with registration marks, index tabs, a receipt and a proof
tape. The Core is a **unit lattice**: one printed cell = 0.1 ETH (the legend says so on every surface). Wallet cells are
outlined on a dotted bed; vault cells are inked on a ruled bed. A press channel between them holds transit cells,
which are **hatched and never inked until finality**. A generative lattice of registration crosses fills the background.
Moving the pointer bends it, and cells near the pointer morph from square to round (the transformation lens). Focusing a
tab transforms the lattice: Privacy turns vault cells into shielded notes, Protect draws the path from wallet to vault, Security
sweeps a scan line over the wallet, and Activity outlines the cells of the latest deposit. The hero headline has a second
“plate” that drifts with the pointer, like print misregistration.

**Core geometry: lattice / bed press (not radial).** Chosen because it makes amounts *countable*. It is the most honest
encoding of the three, and it gives pending against final an unambiguous visual grammar (hatched against inked).

**States.** Pending = 5 hatched cells in the channel, with “IN TRANSIT · NOT FINAL”, the tape line “Waiting for L2
inclusion” blinking and a dashed primary action. Final = the cells slide into the vault, a single press bar passes over them,
they ink, and the tape prints “Final · block 1,284,331”. No vault = an empty dashed bed reading “NONE YET”. Risk = an amber frame and
registration mark on the wallet bed, an amber label “04 · UNLIMITED USDC APPROVAL · REVIEW”, the 04 Security tab turned amber, and a
“Finding 01” line on the tape.

**Accent:** amber `#e9a23b`, used only for findings, as a fill behind ink text (amber never carries text itself).

**Font (production):** ABC Monument Grotesk Condensed + Monument Grotesk Mono (Dinamo), or GT America Condensed + GT America
Mono. Prototype: DIN Condensed + Menlo (macOS).

**Tried and discarded:** A cell size based on height overflowed the canvas at desktop widths, so the canvas height is now derived
from the width. A four-line headline pushed the CTAs below the fold, so it is now two lines at 124 px. Placing the receipt under
the press left the left column empty, so the receipt moved under the CTAs and a proof tape took its place. The rotated channel label
collided with the hatched cells in the popup, so it moves outside the rail or hides in compact mode.

**Known limit:** fixed 0.1 ETH cells do not scale to large balances. Production needs an adaptive, labelled unit
(×10ⁿ, or per-asset denomination) and a per-asset lattice.

## Measurements (`shots/audit.json`, Chromium 159 headless, local file)

- **Contrast (HTML text, computed against the composited background):** minimum 8.05:1 (A), 5.13:1 (B, vermilion footnote
  text), 6.07:1 (C). C's hero flags the outlined display line “YOUR RULES.” as 1:1. That is a false positive (transparent
  fill, 2 px ink stroke at 124 px); the solid line above carries the same words. SVG/canvas text is not machine-checked.
  It uses the same palette tokens: A mute `#a5a9ad` on `#0d0e0f` ≈ 8:1, B mute `#5c5850` on paper ≈ 6:1, C mute `#55524b` ≈ 6.5:1.
- **Loop:** 0 fps when idle in every surface. While pending: A ≈ 14 fps, C ≈ 12–15 fps (throttled ambient), B 0 fps.
  **0 frames while `document.hidden`** in all 27 checks. Pointer movement wakes the loop at 60 fps, and it stops on its own after the pointer leaves.
- **Startup:** first contentful paint ≈ 28–52 ms (local file, no network). Each file is ~45–53 KB inline, with no requests.
- **Keyboard:** in all 9, Tab lands on the first destination, ArrowRight moves focus, and Enter opens it.
- No page errors in any run.

## Scoring (1–5)

| | Originality | Clarity | Accessibility | Performance | Feasibility | Σ |
|---|---|---|---|---|---|---|
| **A** Invisible Architecture | 3: refined, but a dark radial dial is the most familiar idiom | 4: protected number unmistakable; curved labels small | 4: ≥ 8:1, risk by shape + text | 5: SVG, idle 0 fps, ambient throttled | 5: one SVG component, any balance | 21 |
| **B** Private World | 5: plan-as-wallet is unusual and the metaphor is true | 3: needs a legend; small numbers in popup | 4: ≥ 5.1:1, big targets; italic hints weakest | 5: no ambient loop at all | 3: hand-fitted to 5 rooms, hard to extend/localise | 20 |
| **C** Proof Machine | 4: lattice + press + tape is Omega-specific; print styling itself is common | 5: countable units, hatched vs inked | 4: ≥ 6:1, canvas covered by aria + text view; small captions | 4: canvas full redraw, 60 fps under pointer | 4: needs Skia/SVG on mobile and an adaptive unit | 21 |

## Recommendation

**A hybrid of A + C works, and is better than either alone.** The two do different jobs:

1. **Core object = A's layered disc** in the extension and mobile home. It is compact, the radial orbit fits 380 px and the thumb zone,
   it stays calm for everyday use, and it is the cheapest to build (SVG / react-native-svg).
2. **State and proof grammar = C.** Use it everywhere a transaction lives. Hatched = in transit, never inked before finality;
   inked = final; receipts and a proof tape for Activity and Proof; the unit lattice for the Proof/Activity detail and
   for the website's Proof Machine chapter (40/50/10 routing). Put it inside A by replacing A's dashed pending arc with a hatched one
   and drawing the closure in ink or silver.
3. **One accent: amber, for attention/risk only.** Drop A's green. Final states close in ink or silver, so the product
   never paints a “false green guarantee”, and amber stays meaningful because it is rare.
4. **Two environments from one system:** C's paper is the light theme and A's graphite the dark theme, with identical
   semantics (hatched/inked, outlined/solid, amber = finding).
5. **Borrow from B** for the public site and education: the room-zoom “portal” as the transition between website
   chapters (an exploration map of the world), and walls against courtyard as the Privacy Lab's explanation of protected
   against ordinary assets.

Next steps before choosing: test the hybrid Core at 360 px wide and with 6+ assets; design the adaptive lattice unit;
check the hatched pattern at 1× DPR on Windows; record motion clips; validate in a real MV3 popup (not a page that
looks like one). License the production fonts listed above, and record their provenance in `DECISIONS.md`.
