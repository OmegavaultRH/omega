# OMEGA — Visual research (2026-12-14)

Design research. Feeds `design/creative-direction.md` and the three-direction
prototypes. All third-party captures live in `design/captures/` (gitignored, internal only, see its README).

---

## 1. Method

1. **Sources.** Every entry in `reference/references.json` (21 references) plus one supplementary compact-tool
   reference (Raycast) for the "compact browser tools" study direction. Live site when one exists; the case-study page
   when the live site is missing (KPR, Opal, Terminal Industries, Cartier) or when the live capture was not
   representative (Igloo, Immersive Garden, Active Theory, Bruno Simon, Lando Norris, Messenger, Lusion).
2. **Tool.** `design/capture-tool/capture.mjs`, adapted from `reference/capture-references.mjs` (copied, not edited).
   Playwright 1.65 with the cached Chromium 1255, headless. Per target:
   - desktop 1440×900: `desktop-hero.png` (after load + 6 s), `desktop-pointer.png` (after a 7-point pointer sweep),
     `desktop-scroll-1/2/3.png` (wheel-scrolled to 1, 2.5 and 4.5 viewports, in 180 px steps so smooth-scroll
     libraries react), and `desktop-motion.webm` (whole session recorded at 960×600: load, pointer sweep, scroll);
   - mobile 390×844 @2x with touch and an iOS Safari UA: `mobile-hero.png`, `mobile-scroll.png`;
   - cookie banners dismissed by clicking visible controls whose text is exactly accept/agree/got it/ok/allow all;
   - 30 s navigation timeout; every failure logged; a luminance check flags near-uniform frames (loader/blank).
3. **WebGL.** Default headless Chromium already exposed WebGL2 through SwiftShader on every page (see the renderer
   column in `design/captures/capture-log.md`), so nothing rendered black from a missing GL context. The failures
   were **timeouts**: software-rendered heavy scenes take longer than 15 s to produce a screenshot frame. Retried
   Lusion, Bruno Simon, Active Theory, Messenger and Immersive Garden with
   `--use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist`, a desktop Chrome UA, one at a time,
   and a 45 s screenshot timeout. Results go into `<slug>/swiftshader-retry/` so the first run is kept.
4. **Looking.** For each target I built a contact sheet (`_sheet.jpg`, `capture-tool/contact-sheet.mjs`) and a
   15-frame motion strip from the WebM (`_motion-strip.jpg`, one frame every 3 s, `capture-tool/motion-strips.sh`),
   then opened the sheets, the strips and the key full-size PNGs. All observations below are from those files,
   unless marked *(not observed — from the public case page text)*.
5. **Limits.** Motion analysis comes from a 3 s-interval strip and screenshots, not frame-accurate timing, so easing
   curves are described qualitatively. Software rendering makes WebGL sites look slower than on a GPU. Pointer
   reaction is visible only when it changes the frame (Lusion, Igloo). No logins, no extensions installed, no
   games entered (Bruno "click to start", Messenger "BEGIN" were not clicked).

Totals: 31 capture folders + 5 `swiftshader-retry` sub-folders, 235 PNG (incl. one full-page), 35 WebM, ~430 MB on disk (plus review aids `_sheet.jpg` and `_motion-strip.jpg`).

---

## 2. Capture inventory

D = desktop PNGs (hero, pointer, scroll 1–3), M = mobile PNGs (hero, scroll), V = desktop WebM.
All paths relative to `design/captures/`. "Retry" = SwiftShader-flag run in `<slug>/swiftshader-retry/`.

| Reference | D | M | V | Files | Issues / representativeness |
|---|---|---|---|---|---|
| Igloo Inc (live) | yes 5 | yes 2 | yes 30 MB | `igloo-inc/` | Hero PNGs are the loader (scene appears ~12 s); scroll frames + video representative. |
| Igloo Inc (Awwwards) | yes 5 | yes 2 | yes | `igloo-inc--case/` | Case page; shows palette (2 colours) and element stills. |
| Lusion (live) | partial 1 | partial 1 | yes 17 MB | `lusion/` | Default run: screenshot timeouts after hero. |
| Lusion (retry) | yes 5 | yes 2 | yes 46 MB | `lusion/swiftshader-retry/` | Complete and representative. |
| Lusion (Codrops) | no | yes 2 | no | `lusion--case/` | Desktop HTTP 403; mobile 200. |
| Immersive Garden (live) | yes 5 | no | yes 16 MB | `immersive-garden/` | Hero = loader; mobile screenshot timeout. |
| Immersive Garden (retry) | yes 5 | yes 2 | yes 9 MB | `immersive-garden/swiftshader-retry/` | Mobile captured (loader → intro). |
| Immersive Garden (Awwwards) | yes 5 | yes 2 | yes | `immersive-garden--case/` | Case page. |
| Active Theory (live) | yes 5 | yes 2 | yes | `active-theory/`, `active-theory/swiftshader-retry/` | **Not representative**: "Your browser is not supported" gate in both runs, even with desktop UA. |
| Active Theory (Awwwards) | yes 5 | yes 2 | yes | `active-theory--case/` | Documents 2014 "V2", not the current site. |
| Bruno Simon (live) | no | 1 (blank) | yes 2 MB | `bruno-simon/` | Default run timeouts; video shows loader ring only. |
| Bruno Simon (retry) | yes 5 | yes 2 | yes 29 MB | `bruno-simon/swiftshader-retry/` | Diorama + "click to start"; driving not captured. |
| Bruno Simon (Awwwards) | yes 5 | yes 2 | yes | `bruno-simon--case/` | 2019 article; one embedded video blocked by a security interstitial. |
| KPR by Resn (Awwwards) | yes 5 | yes 2 | yes | `kpr-by-resn/` | Live site gone; article + case images. Re-captured after cookie-modal fix. |
| Opal Tadpole (Awwwards) | yes 5 | yes 2 | yes | `opal-tadpole/` | Element page with product-site stills. Re-captured after cookie-modal fix. |
| Terminal Industries (Rejouice) | yes 5 | yes 2 | yes | `terminal-industries/` | Agency case page; representative of the brand system. |
| Apple | yes 5 | yes 2 | yes | `apple/` | Norwegian region banner over the top of all frames (geo-IP). |
| Linear | yes 5 | yes 2 | yes | `linear/` | Representative. |
| Aztec | yes 5 | yes 2 | yes | `aztec/` | Representative. |
| Aave | yes 5 | yes 2 | yes | `aave/` | Representative. |
| Hyperliquid | yes 5 | yes 2 | yes | `hyperliquid/` | Representative. |
| Cartier W&W (Awwwards) | yes 5 | yes 2 | yes | `cartier-watches-wonders/` | Case page with stills of the rooms; live site not captured. Re-captured after cookie fix. |
| Lando Norris (live) | yes 5 | yes 2 | yes 14 MB | `lando-norris/` | 3D helmet hero did not render headless. |
| Lando Norris (Awwwards) | yes 5 | yes 2 | yes | `lando-norris--case/` | Shows the helmet hero. |
| Messenger (live) | yes 5 | yes 2 | yes 22 MB | `messenger/`, `messenger/swiftshader-retry/` | Hero = loader; title planet + BEGIN captured; game not entered. |
| Messenger (Awwwards) | yes 5 | yes 2 | yes | `messenger--case/` | Shows in-world navigation and character UI. |
| Stripe | yes 5 | yes 2 | yes 19 MB | `stripe/` | Representative; slow `load` event (>15 s). |
| Teenage Engineering OP-1 field | yes 5 | yes 2 | yes | `teenage-engineering-op-1-field/` | Representative. |
| TE design interview (jdsimcoe) | yes 5 | yes 2 | yes | `teenage-engineering-op-1-field--case/` | Representative (OP-1 screen graphics in article). |
| Apple HIG — watchOS | yes 5 | yes 2 | yes | `apple-watchos-design/` | Docs page, mostly text. |
| Apple HIG — Complications | yes 5 | yes 2 | yes | `apple-watchos-design--case/` | Docs page with complication / gauge figures. |
| Apple HIG — Activity rings | yes 5 | yes 2 | yes | `apple-activity-rings/` | Docs page incl. the usage rules. |
| Phantom extension onboarding | yes 5 + full page | yes 2 | yes | `phantom-extension-onboarding/` | Help article with popup screenshots (`desktop-fullpage.png`). The real extension was not installed. |
| Raycast (supplementary) | yes 5 | yes 2 | yes 10 MB | `raycast/` | Representative. |

Not captured: landing.love and YouTube motion references (video hosts), any logged-in surface, any real extension UI.
Spatial game menus have no dedicated reference in `references.json`; they are studied through Messenger, Bruno Simon
and Igloo below.

---

## 3. Per-reference analysis

Each entry: what it does → transferable principles for OMEGA (principles, not layouts or images).

### 3.1 Igloo Inc — `igloo-inc/`, `igloo-inc--case/`
- **Composition.** One object, centre stage, in a monochrome landscape. The igloo sits on a ridge; later sections
  replace it with single translucent ice crystals, each holding a small object, centred with lots of empty fog.
- **Typography.** A pixel/bitmap wordmark top-left and tiny monospace HUD blocks in the four corners. The HUD text
  "decodes" from scrambled glyphs (caught mid-scramble in stills). Callout labels are white tabs joined to the
  object by thin leader lines with numeric tags.
- **Material/light.** Two colours (Awwwards lists a 2-colour palette, `#383e4e` + light grey). Snow, ice and fog;
  the only warm accent is light glowing *from inside* the igloo through its block seams.
- **Loading.** A blank grey field with a tiny glyph progress string for ~12 s (motion strip frames 1–5), then a
  wireframe lattice of lines resolves into the igloo, then snow spreads out and the terrain builds around it.
- **Scroll choreography.** Scroll is a camera path: igloo → close-up of a crystal → next crystal. Each "page" is one
  object plus its annotations; text never competes with the object.
- **Pointer.** Pointer adds small camera parallax and changes callout positions between `desktop-hero` and
  `desktop-pointer`.
- **Mobile.** Same scene, camera pulled back; wireframe lattice and sphere centred vertically.
- **Principles for OMEGA.**
  1. *A quiet protected core is lit from inside.* Use a single interior light (the accent) to mean "contents
     protected"; the outside stays neutral.
  2. *Annotate the object with leader lines, not cards.* Proof data (block number, tx hash, finality) attaches to
     the exact part of the object it describes.
  3. *Assemble from a wireframe.* "Constructed from verifiable parts" reads well as lattice → solid. Keep the
     decode-text effect for decoration only; it makes real data unreadable while animating.

### 3.2 Lusion — `lusion/swiftshader-retry/`
- **Loader.** Black screen, large numeric counter bottom-left (006 → 093 → 100) while an "L" builds from bars.
  The counter is the only text.
- **Composition.** Pale lavender-white page; the 3D scene lives inside a **rounded inset window** with margins on
  all sides, so the page chrome (wordmark, a three-line statement, "Let's talk" pill, Menu pill) stays on a calm
  ground. Small "+" registration marks on a grid along the bottom edge, with "Scroll to explore".
- **Material.** Glossy plastic connector pieces in exactly three finishes: white, black, cobalt blue. Physics pile
  that reacts to the pointer (visible across strip frames).
- **Typography.** Neutral grotesk; the statement types in line by line (strip frames 7–15). "Bold Ideas, Brought to
  Life" at display size with a single blue brush stroke crossing it.
- **Scroll.** Hero window → big statement → full-bleed reel tile with "PLAY ▶ REEL" → project grid with small caps
  discipline tags over titles.
- **Mobile.** The inset window becomes a tall portrait card; same three materials.
- **Principles.**
  1. *Frame the spectacle.* Put the live 3D object in a bounded window and keep navigation and copy outside it on a
     flat ground. Legibility never depends on the render.
  2. *Three materials, one accent.* A strict material palette makes a playful object feel designed, not noisy.
  3. *A numeric loader is honest.* If OMEGA must load, show a real count; never a fake progress animation.

### 3.3 Immersive Garden — `immersive-garden/`, `.../swiftshader-retry/`, `immersive-garden--case/`
- **Loader as statement.** One horizontal line across the viewport: monogram + wordmark left, "Innovative digital
  experiences studio" centre, a percentage counter right. It reads as a sentence, not a spinner.
- **Material.** A white plaster **bas-relief** wall — birds, flowers, a deer — under raking light. Depth with no
  colour at all.
- **Colour only in windows.** Project work appears as rectangular windows cut into the plaster (Louis Vuitton
  trunk in a pink landscape, a watercolour farm). The world is monochrome; content carries the colour.
- **Typography.** Editorial serif at large size, centred, tight leading; tiny sans for chrome. During transitions
  text shows a doubled/offset ghost (caught in `desktop-scroll-1`).
- **Chrome.** Four corner anchors only: "Menu" top-right, "See all projects" bottom-left, a dot bottom-right,
  "Click to enable sound" near the cursor. A dot cursor.
- **Mobile.** Loader stacks into a left-aligned column; same plaster ground.
- **Principles.**
  1. *Monochrome relief for the world, colour reserved for real content.* OMEGA's world can be graphite/off-white
     relief; the only colour is real state (accent for verified, warning for risk).
  2. *Corner-anchored chrome.* Four fixed corners for global controls frees the centre for the object.
  3. *Loading copy can be the first sentence of the brand*, not a spinner.

### 3.4 Active Theory — `active-theory/`, `active-theory--case/`
- **What we saw.** A rendered scene (iridescent chrome ring around the logo, a ribbon loop, particles, a jellyfish)
  with "YOUR BROWSER IS NOT SUPPORTED" over it, desktop and mobile, in both runs. The case page documents the
  2014 V2 site (sidebar nav WORK/LAB/ABOUT/CONTACT, photo-backed project panels).
- **Honest assessment.** Not representative of the current site; studied only as a fallback pattern.
- **Principles.**
  1. *Never gate the product on GPU capability.* OMEGA must render a full, working non-WebGL page; 3D is an
     enhancement layer.
  2. *Atmospheric particles are cheap spectacle* — the brief bans meaningless holograms; do not borrow this.

### 3.5 Bruno Simon — `bruno-simon/swiftshader-retry/`, `bruno-simon--case/`
- **Loader.** A glowing ring draws itself on an isometric grid floor (the ring is the progress bar).
- **Composition.** A small round **diorama** (lamp post, bench, trees, a toy truck) on an infinite grid, with a
  handwritten "click to start" and a sound icon. Lighting shifts from blue to pink between frames (time of day).
- **Case page.** The world has signposted areas (INFORMATION, PROJECTS, PLAYGROUND); you drive a car between them;
  "the best game you can build is the one you spend too much time playing on" *(article text)*.
- **Mobile.** Diorama centred, same "click to start".
- **Principles.**
  1. *Navigation by place.* Destinations are areas in a small world with plain signposts. Good for an optional
     OMEGA "explore" mode, never for the main path.
  2. *Contain the world.* A bounded disc on a grid reads as a toy you can master, not an endless space.
  3. *One explicit start action.* The world waits; nothing auto-plays sound.

### 3.6 KPR by Resn (Awwwards article) — `kpr-by-resn/`
- **What we saw.** Painted fantasy world: floating city in clouds, character portrait with huge overprinted type
  ("KEEP. PROTECT. REIMAGINE."), and an exploded-layers diagram labelled PARALLAX showing 2D planes stacked in 3D.
- **Principles.**
  1. *Depth from stacked flat planes* (illustration layers) is cheaper and more legible than full 3D; good for
     mobile.
  2. *Collectibles as portals* (article: "collectibles act as portals") — every object in a world should open
     somewhere real.

### 3.7 Opal Tadpole (Awwwards element) — `opal-tadpole/`
- **What we saw.** Near-black product page; the webcam photographed huge and cropped (cable, clip); a narrow left
  text column ("Uniquely designed for your laptop."); two colour-swatch dots as the only selector; a compact sticky
  purchase bar top-right with thumbnail, name, price ($175) and one "Order now" button. Tags: 3d, animation, scroll.
- **Principles.**
  1. *One object, huge, cropped.* Scale and crop carry premium; no decoration needed.
  2. *A compact sticky summary* with the 3–4 facts that matter (name, state, amount, one action) — a model for the
     extension's pending-transaction pill.
  3. *Dots as selectors* for few options (vault A / vault B), with labels on focus.

### 3.8 Terminal Industries (Rejouice case) — `terminal-industries/`
- **What we saw.** Cinematic dusk photograph of a truck with a soft light sweep, headline set in a light grotesk
  bottom-right. Then a plain white page with a services list. The brand board: deep green/black with a single lime
  accent, Geist Mono for data, a pie chart, and **wireframe overlays of yard infrastructure on aerial photos**.
- **Principles.**
  1. *X-ray the invisible.* Wireframe-over-real is a direct metaphor for showing what a transaction or vault does
     underneath. Fits Direction A (optical instrument).
  2. *One accent, monospace for numbers.* Data is set in mono; the accent appears only where attention is required.

### 3.9 Apple — `apple/`
- **What we saw.** Centred product name + one-line claim + exactly two pill actions (filled + outline), product
  photographed at scale on a light ground, then a strict tile grid of the same rhythm. Mobile stacks the tiles 1-up
  with the same headline/two-button unit. Region banner at the top (geo-IP).
- **Principles.**
  1. *Headline + two actions* as a repeating unit gives a long page a predictable rhythm.
  2. *Caveat:* this is a card wall; take the type rhythm, not the grid of tiles.

### 3.10 Linear — `linear/`
- **What we saw.** Dark page, announcement strip, two-line left-aligned headline, two buttons, then the **real
  product UI** as the hero, large and cropped by the viewport. Secondary headlines are two-tone ("Build on a shared
  foundation." white + "Structured context for your software factory." grey). Status is shown with tiny glyphs
  (In Progress circle, priority bars, avatar), 1 px hairlines rather than shadows. Mobile shows the same UI scaled
  down, still legible as structure.
- **Motion** (strip): very little; content fades/rises on scroll, nothing loops.
- **Principles.**
  1. *Show the actual product as the hero.* For OMEGA, the real extension home at 1:1 next to the object is more
     convincing than any render.
  2. *Two-tone headlines*: statement in full contrast, explanation in grey on the same line. Short and scannable.
  3. *State as small glyph + word*, not coloured cards.

### 3.11 Aztec — `aztec/`
- **What we saw.** A blue-tinted, grainy photograph of a running horse partially **obscured by pixel blocks and a
  rain of glyphs** — privacy shown as partial concealment of a real image. Display serif in caps with an italic
  second line ("FREEDOM TO / MOVE UNSEEN."). A single acid-lime primary button, a ghost secondary. Then a warm cream
  paper ground, large serif with italic emphasis, small white cards. Mobile keeps the hero type huge and stacks.
- **Principles.**
  1. *Editorial serif + italics makes privacy humane* rather than "cyber".
  2. *Accent only on the primary action.*
  3. *Caveat:* pixel-censor is a well-worn privacy metaphor; OMEGA's equivalent should be a *transformation of real
     fields* (public → shielded) the user can read, per brief 03.1.

### 3.12 Aave — `aave/`
- **What we saw.** Lavender gradient, centred headline, three phone mock-ups with big balances, a stats row
  ($25.3B, 2.5M+, 2017), dark "markets" section with cards, partner cards, "Trusted by Default … Independently
  audited". Mobile: same stack.
- **Principles.**
  1. *Number first* — big tabular numbers are the most readable hero in finance.
  2. *Anti-pattern for OMEGA:* purple gradient, mock-up clusters and card grids are exactly the generic DeFi look
     the brief rejects; and OMEGA cannot claim "audited" or show fabricated balances.

### 3.13 Hyperliquid — `hyperliquid/`
- **What we saw.** Pale mint-white ground, light serif headline left, short copy right, one mint pill "TRADE"; a dark
  green particle field band; a **stats row** with tabular numbers and tiny caps labels (24H VOLUME, OPEN INTEREST,
  USERS, TPS / MAX TPS); "Other apps" as **hairline rows** (icon, name, URL, arrow), not cards; a numbered
  manifesto where each paragraph fades up as it reaches reading position. Mobile keeps the row list.
- **Principles.**
  1. *Rows with hairlines beat cards* for lists of destinations or assets.
  2. *Scroll-linked emphasis*: the paragraph being read is full contrast, others dim. Useful for long explanations
     (privacy pools, vault authorization).
  3. *Label numbers with units and source in small caps beside them.*

### 3.14 Cartier Watches & Wonders (Awwwards) — `cartier-watches-wonders/`
- **What we saw** (stills on the case page). Warm ivory **architectural rooms**: arches, doorways, a long hall with
  "WATCHES & WONDERS" in thin serif hanging in space; a watch assembling from a checkerboard of floating tiles in a
  pale corridor. Minimal chrome: "Cartier" centred, "FERMER ×" top-right. Tagged "3D Universes from Scroll".
- **Principles.**
  1. *Rooms as chapters, doorways as navigation* — Direction B in its purest form.
  2. *Warm monochrome + one material* (ivory plaster) feels luxurious without gold or gloss.
  3. *Close is always visible* — a world must have a constant, plain exit.

### 3.15 Lando Norris — `lando-norris/`, `lando-norris--case/`
- **Loader.** Full-screen acid-lime; the monogram draws stroke by stroke (strip frames 1–7).
- **Composition.** Off-white paper with faint **topographic contour lines**; tiny "next race" card bottom-left;
  STORE pill and menu square top-right. Scroll draws a huge lime signature on dark olive; huge condensed caps
  ("…LEGACY IN FORMULA 1 ON AND OFF THE TRACK.") mixing grotesk and serif; scattered photo gallery with tiny captions.
  The 3D helmet hero (seen on the case page) did not render in our headless run.
- **Principles.**
  1. *Path drawing as progress.* A line that draws as you advance is an honest, linear progress metaphor — good for
     setup steps and for "proof" of settlement stages.
  2. *Contour lines as quiet texture* — a field that implies terrain without imagery.

### 3.16 Messenger — `messenger/`, `messenger--case/`
- **Loader.** Hand-drawn envelope doodle + "loading" on white; then a teal plane **wipes in at an angle**.
- **Composition.** A tiny planet (houses, trees, poles) with the title built from chunky 3D letter blocks on top;
  one yellow "BEGIN" button. The case page shows **diegetic navigation**: arrow tiles and a red × floating in the
  street around the character, a character configuration UI, NPCs.
- **Mobile.** Planet shrinks to a small centred globe, then the title + BEGIN fill the width.
- **Principles (spatial game menus).**
  1. *Title screen = one object + one verb.* The world is the menu; there is exactly one way in.
  2. *Controls placed in the world, next to what they act on* (arrows beside the path). For OMEGA, actions sit on
     the ORBIT next to the CORE they affect, but with a flat list equivalent.

### 3.17 Stripe — `stripe/`
- **What we saw.** The signature gradient ribbon bleeding off the right; headline in two tones; **"Global GDP running
  on Stripe: 1.7659069…%" ticking live** under the nav (visible changing across the strip); logo marquee; then real
  UI fragments (terminal, checkout, billing with usage meter, connected-accounts table) at readable size; vertical
  hairline guides visible as page structure; a radial "burst" band. Mobile keeps the live counter and stacks UI.
- **Principles.**
  1. *One small live figure is more persuasive than ten claims.* OMEGA equivalent: a real read-only chain fact
     (latest block on chain 4663, HoodLock `nextLockId()`) labelled with its source and time. Never a vanity metric.
  2. *Show exact UI fragments*, not abstract illustrations, for complex infrastructure.
  3. *Visible structure lines* (column guides) make a dense page feel engineered.

### 3.18 Teenage Engineering — OP-1 field — `teenage-engineering-op-1-field/`, `...--case/`
- **What we saw.** Light grey page; the device shot top-down at life size; warm-grey keys each carrying one line
  icon (arrows, record dot, scissors, metronome), one red dot for record; a speaker grille; a tiny OLED with
  colourful graphics (DELAY 12, FREQ dial). Nav is four line-drawn pictograms with lowercase labels and sub-labels
  ("products / instruments audio designs"). Then a centred, uppercase list of "100 new features".
  Interview page: OP-1 screen graphics where **four colours map to the four physical encoders** (blue/green/white/
  orange), values shown as numbers inside a gauge, plus a motorised tape reel discussion.
- **Principles.**
  1. *Monochrome hardware, colourful screen.* Calm body, all colour lives in the small live display — the extension
     popup should be this display.
  2. *Colour = control mapping, not mood.* A colour links a control to the value it changes; keep the mapping
     consistent everywhere.
  3. *One icon per key, one function per key.* Compact UIs gain speed from fixed positions that muscle memory learns.

### 3.19 Apple HIG — watchOS + Complications — `apple-watchos-design/`, `apple-watchos-design--case/`
- **What we saw** (docs). Design for glances measured in seconds; Digital Crown for vertical navigation; Always On.
  Complication families (circular, corner, inline, rectangular) with **gauges that always carry the value in the
  centre** (85, 50, 29 AQI); tinted mode guidance: "Avoid using color as the only way to communicate important
  information"; use line widths ≥ 2 pt for legibility; provide placeholder images.
- **Principles.**
  1. *A glance answers one question* (is my vault ready? is anything pending?). Put that answer at the largest size.
  2. *Gauges carry their number.* Geometry is a secondary channel; the value and unit are always printed.
  3. *Survive monochrome.* Every state must be readable with colour removed (shape, label, position).

### 3.20 Apple HIG — Activity rings — `apple-activity-rings/`
- **What we saw.** Three concentric rings with labels that include **percentage and fraction with units** (Move 75%
  450/600 CAL). The rules are explicit: use rings only for Move/Exercise/Stand, "don't replicate or modify Activity
  rings for other purposes", "never use Activity rings to display other types of data", not for decoration or
  branding, always on black, keep the appearance consistent.
- **Principles.**
  1. *Progress geometry must be paired with the fraction and unit* ("4 of 6 setup steps", never a bare arc).
  2. *Do not copy concentric rings.* OMEGA needs its own geometry (segmented arc, linear track, stacked discs), and
     it must represent **factual setup completion**, not "safety".
  3. *One subject per geometry.* A ring represents one person/one vault; mixing subjects confuses.

### 3.21 Phantom — extension onboarding — `phantom-extension-onboarding/`
- **What we saw** (help article, incl. `desktop-fullpage.png`). A prominent warning: "Only download Phantom from
  phantom.com/download. Fake extensions can appear in browser stores". Onboarding: dark popup, logo, one line, two
  stacked buttons "Create a new wallet" / "I already have a wallet". Home: account switcher top-left, icons
  top-right, illustrated welcome, primary "Buy SOL with cash", secondary "Transfer crypto", a **four-square action
  row** (Send, Swap, Receive, Buy) and a four-icon bottom tab bar. Side-panel mode exists.
- **Principles (baseline to improve on).**
  1. *Two clear entry paths* on first open is right; keep it.
  2. *Replace the four-square grid* with one contextual primary action plus a keyboard/command list (brief bans the
     grid).
  3. *Authenticity is part of onboarding.* OMEGA should show, in-product, how to verify it is the real extension
     (publisher, ID, version) rather than only a help-page warning.

### 3.22 Raycast (supplementary: compact tool) — `raycast/`
- **What we saw.** Black page with red glass diagonal ribbons that slowly shift chromatic highlights (strip); centred
  headline; a macOS desktop with the launcher open: a **filter field on top, a list with section header and items
  on the left, a preview on the right**, footer action hints. Feature tiles: "Fast. Think in milliseconds",
  "Ergonomic. Keyboard first", "Reliable. 99.8% crash-free rate" — one number with its unit as proof. Keyboard keys
  float behind.
- **Principles.**
  1. *Search field as home.* A compact tool starts with "type what you want", then a list; the extension can do the
     same (`/` or ⌘K opens actions).
  2. *List + preview split* gives detail without navigation.
  3. *Hint the keyboard path in the footer* (↵ to confirm, ⌘K for more).

---

## 4. Cross-cutting synthesis

### 4.1 What premium restraint looks like (observed, not assumed)
- **Two or three colours, one accent with a job.** Igloo (2 colours), Lusion (3 materials + blue), Terminal (green/
  black + lime), Aztec (lime only on the primary button), TE (colour only on the screen). The accent always marks
  *the thing to act on or the thing that is live*.
- **One object per viewport.** Igloo, Opal, Cartier, Messenger, TE: one subject, centred or cropped big, lots of
  empty ground.
- **Material, not effects.** Plaster relief (Immersive Garden), ivory architecture (Cartier), snow/ice (Igloo),
  plastic (Lusion), anodised keys (TE). None rely on glassmorphism or neon.
- **Tiny chrome in fixed places.** Corner anchors (Immersive Garden), a pill pair top-right (Lusion, Lando), a
  sticky summary (Opal). The chrome never animates for its own sake.
- **Type does the heavy lifting.** Editorial serif + italic (Aztec, Immersive Garden, Cartier), or a neutral grotesk
  with a two-tone hierarchy (Linear, Stripe). Monospace only for data (Terminal, Igloo HUD).
- **Loading is designed.** Counter (Lusion, Immersive Garden), stroke drawing (Lando), ring drawing (Bruno), doodle
  (Messenger). The best ones show a real number.

### 4.2 How the best sites make an object the navigation
- **Camera path = table of contents** (Igloo, Cartier): each scroll stop is one object/room; the object *is* the
  section. Requires a flat index for direct access (Cartier keeps "Fermer"; Immersive Garden keeps "Menu" and "See
  all projects").
- **Places with signposts** (Bruno): destinations are labelled areas; the label is plain text.
- **Title object + one verb** (Messenger): the world collapses into a single entry action.
- **Controls next to what they affect** (Messenger in-world arrows; TE colour-mapped encoders).
- **Annotation as navigation** (Igloo leader lines): callouts on the object can be links to the proof.
- Common rule: **the object is never the only route.** Every one of these keeps a plain menu/close/list.

### 4.3 How compact UIs show state without text-heavy cards
- **Gauge + number in the middle** (watchOS complications): geometry for the glance, number for the truth.
- **Small glyph + one word** (Linear status: ◔ In Progress, ▮▮▮ High).
- **Hairline rows** with icon · name · value · chevron (Hyperliquid apps list) instead of cards.
- **Fraction with unit** beside any progress (Activity rings labels: 450/600 CAL).
- **Colour as mapping, never as the only signal** (TE encoders; HIG tinted mode).
- **Sticky summary** for the one in-flight thing (Opal purchase bar) — maps to a pending-transaction pill.
- **Search-first** (Raycast): state is reached by typing, not by scanning a dashboard.
- **One live figure with source** (Stripe GDP counter) as proof that the UI is connected to reality.

---

## 5. Anti-patterns to avoid (seen in captures or ruled out by the brief)

1. **Gating on GPU / "browser not supported"** (Active Theory in headless). OMEGA must work fully without WebGL.
2. **Long blank loaders** (Igloo ~12 s, Immersive Garden, Messenger). In a wallet, every second of loader is a
   second the user can't see their state. Budget: shell + real data first, ornament later.
3. **Decorative decode/scramble text on real data** (Igloo HUD). Addresses, amounts and hashes must never be
   animated through unreadable states.
4. **Purple gradients, phone mock-up clusters, card grids, "audited" badges** (Aave). Generic DeFi look; and claims
   OMEGA cannot make.
5. **Copying concentric activity rings** or any ring that implies a "safety score" (HIG forbids reuse; brief forbids
   fake scores).
6. **The four-square action grid** (Phantom home). Replace with one contextual action + command list.
7. **Pixel-censor privacy cliché** (Aztec hero) as OMEGA's main metaphor — show real field transformation instead.
8. **Sound or motion without consent** — the good references ask ("Click to enable sound", Bruno's sound icon).
9. **Card walls** (Apple tile grid, Stripe feature cards, Aave cards) for anything except true peers.
10. **Cookie/consent modals over the product** (Awwwards). OMEGA should not need tracking consent at all.

---

## 6. Implications for the three OMEGA directions

Shared constraints for all three: CORE / ORBIT / PULSE / PROOF must be a working instrument with a linear text
equivalent; no fabricated numbers, no score, unknown/pending/disconnected drawn honestly; works with reduced motion
and no WebGL; accent is a signal, not decoration (test amber and cool green).

### A. The Invisible Architecture (optical instrument, nested layers, protected core)
Closest references: Igloo (interior light, wireframe → solid, leader-line annotations), Terminal (x-ray wireframe
over the real), TE (calm body, live screen), watchOS gauges.
- **Hero.** One CORE object, centre, in a graphite/off-white field: nested translucent-to-opaque layers (lens
  elements or stacked discs) with the accent glowing *only from inside* when something is actually protected. Scroll
  rotates the instrument and peels one layer per section (vault → authorization → privacy pool → proof), each
  annotated by leader lines that carry real labels. Headline in a two-tone line beside it (Linear). One real read-only
  chain fact with source and timestamp under the nav (Stripe-style), clearly labelled `Live (read-only)`.
  Static fallback = the same instrument as an SVG cross-section.
- **Extension home (360–420 px).** Treat the popup as TE's screen: the top ~45 % is the CORE as a compact optical
  gauge (segmented arc or stacked discs) with the **balance number and unit printed in its centre** and the
  vault name under it. PULSE is a 1 px ring/edge animation only on confirmed events. Below: a search/command field
  (`Type to act… ⌘K`) and hairline rows for vaults/assets (icon · name · amount · state glyph). One contextual
  primary action (e.g. "Review pending" when something is pending, else "Deposit"). Pending tx = sticky pill at the
  bottom (Opal) with stage dots, never green until final.
- **Mobile home.** Same instrument at the top third, crown-like vertical swipe through vaults (watchOS), hairline
  rows below, bottom sheet for actions. Layers can tilt with device motion only if the user allows it.
- **Risk.** Translucency can drift into glassmorphism; keep layers mostly opaque with machined edges, one lens.

### B. The Private World (rooms, portals, editorial type, exploration map)
Closest references: Cartier (rooms/doorways), Immersive Garden (relief world, colour only in windows, corner
chrome), Messenger/Bruno (place-based navigation, title + one verb), Aztec (editorial serif).
- **Hero.** A quiet architectural room in off-white relief; a doorway per product area (Vault, Privacy, Swap, Proof)
  with plain serif labels on the lintels. The doorway you hover brightens from inside. Corner chrome: wordmark
  top-left, Menu top-right, "Map" bottom-left (flat index), sound off by default. Scrolling walks through the rooms;
  the Map is always one click away. Static fallback: an illustrated plan view with the same labels.
- **Extension home.** Too small for rooms; use the **map** instead: a compact plan of 4–6 rooms as a strip at the
  top (current room highlighted), the CORE of the selected vault as the "room's object" below, then hairline rows.
  Editorial serif for the vault name, sans for data. Missions (local checklist) shown as rooms "lit" vs "unlit" with
  "3 of 5 set up" printed — factual, not safety.
- **Mobile home.** Horizontal paging between rooms (one room per screen, like Messenger's title screen), each with
  its object and one verb; a persistent "Map" button opens the flat list.
- **Risk.** Exploration slows down daily tasks; rooms must be optional skins over a fast list, and copy must stay
  short.

### C. The Proof Machine (kinetic print, lattices, mechanical instrumentation, ink and paper)
Closest references: Lando (path drawing, contour texture), Terminal (mono data, single accent), Hyperliquid
(stats rows, scroll emphasis), Stripe (live figure, visible grid), TE (one icon per key, colour = mapping),
Lusion (numeric loader).
- **Hero.** Paper-white page with a visible print grid and registration marks. A generative lattice "prints" itself
  as a ledger: each node is a real stage (submitted → included → finalized) and a line draws between them as you
  scroll (Lando's path), with mono labels (block numbers, hashes truncated with copy buttons). Demo data, if any, is
  watermarked `DEMO` in the margin. Big serif/grotesk headline in ink black; accent used only on the node that is
  "now". Static fallback is the same diagram as an SVG print.
- **Extension home.** A **receipt-like column**: header row (account, network, chain id), the CORE as a compact
  mechanical dial with printed value, then a ledger of recent actions as hairline rows with stage ticks (○ ◐ ●) and
  the exact reason text on tap. Keyboard hints in the footer (Raycast). Strong contrast, works perfectly in
  monochrome.
- **Mobile home.** A scrolling ledger with a sticky dial at the top that collapses to a one-line summary on scroll;
  pull to refresh "re-prints" the top row only (no full-page animation).
- **Risk.** Can feel cold or "fintech terminal"; warm it with paper tone, serif display and tactile button states
  (TE).

### Recommendation for the comparison round
Start with **A + C** as the brief asks; they combine well: A gives the CORE object and its material, C gives the
honest data language (ledger rows, stage ticks, printed values, path drawing for progress). Use B's **corner chrome
and map index** as the global navigation pattern in all three, because every strong reference kept a plain exit/menu
beside its spatial navigation.

---

## 7. Ten principles to carry forward

1. **The object is navigation, never the only navigation** — always pair it with a flat list/map/close.
2. **Geometry carries the glance; printed numbers carry the truth** — every arc/gauge shows value + unit.
3. **Colour is a signal with one job** (verified/now/risk), and every state survives with colour removed.
4. **One object per view, framed** — keep spectacle in a bounded window; chrome and copy on a calm ground.
5. **Light from inside means protected** — the accent appears only when protection is real and confirmed.
6. **Annotate, don't card** — leader lines and hairline rows instead of text-heavy cards.
7. **Draw progress as a path with a fraction** ("3 of 5 set up"), never as a score; pending never looks done.
8. **Show the real product and one real fact** (read-only, sourced, timestamped) instead of claims or mock-ups.
9. **Loading must be honest and short** — real counts, shell + data first, ornament last, no GPU gate.
10. **Compact tools are keyboard- and search-first** — one contextual primary action, command field, fixed positions
    muscle memory can learn.
