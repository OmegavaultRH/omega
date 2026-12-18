# Omega Glass

The one design language for the Omega extension, web app and mobile app. White glass by default, dark on request
(or following the system). Calm, precise, technological: frosted layers over a soft light field, the block Ω faintly
behind everything, tabular numbers, monospaced data, and small live signals (a pulse, confirmation ticks) instead of
loud colour.

**Source of truth:** `packages/design/src/glass/`

| File | What | Who imports it |
| --- | --- | --- |
| `tokens.ts` | Colours (light/dark), radii, blur, spacing, motion, type. **Edit values here.** | everyone (RN reads the objects) |
| `tokens.css` | Generated `--g-*` custom properties + the `om-*` bridge. `pnpm --filter @omega/design gen:glass` | web, extension (via `glass.css`) |
| `glass.css` | Components (`g-*`) + Glass restyle of `@omega/design` `om-*` components | web, extension: `import '@omega/design/glass.css'` after `@omega/design/css` |
| `mark.ts` | The official traced Ω (30 blocks), viewBox, transform, per-block assembly order | everyone (RN: `react-native-svg`) |
| `react.tsx` | `OmegaMark`, `GlassBackdrop`, `AreaChart`, `Pulse`, `ConfirmTicks` | web, extension: `import { … } from '@omega/design/glass'` |

Reference implementation: the extension (`apps/extension/src/ui`). The marketing site (`apps/marketing`, dark by default)
uses the same tokens and `glass.css`; its own layout and scroll motion are in `apps/marketing/src/styles/`. Screenshots of every screen in both themes:
`apps/extension/shots/redesign/` (`node apps/extension/e2e/shots-redesign.mjs`).

## 1. Themes

- `html[data-theme]`: `paper`/`light` (default), `graphite`/`dark`, `system` (or no attribute) follows the OS.
- Light: cool white `#f3f4f7` page, glass `rgba(255,255,255,.64)`, charcoal ink `#0e0f12`, charcoal accent.
- Dark: `#0a0b0d` page, smoked glass `rgba(32,33,40,.58)`, near-white ink and accent.
- Colour is restrained. Status colours only for status: good (green), warn (amber), bad (red), info/live (blue). One
  signal amber for "needs your attention" dots. Never colour alone: every state also has a word.
- Contrast: body text ≥ 7:1 and secondary ≥ 4.5:1 on the most transparent glass over the page, both themes
  (`glass.test.ts` enforces it).

## 2. Layers (back to front)

1. **Field** `.g-field` (`<GlassBackdrop/>`): page colour + three blurred light pools + fine 24 px grid fading from the
   top-left + the **Ω watermark** (`--g-mark`, 3.5 % ink, rotated −8°, partly off-canvas). The watermark drifts
   slowly (60 s) and leans ≤ 10 px toward the pointer. `aria-hidden`, no pointer events, nothing moves with reduced
   motion. Never put the watermark above content or raise its opacity: legibility first.
2. **Glass** (`.g-card`, `.g-group`, sheets, tab bar): `backdrop-filter: var(--g-blur)` (22 px, saturate 1.7), 1 px
   specular top edge (`--g-edge`) + inner highlight (`--g-inset`) + soft two-step shadow. Strong glass (`--g-glass-strong`,
   30 px blur) for things that float: tab bar, sheets, hero card, toasts.
3. **Content**: text, data, controls.
4. **Scrim + sheet**: `--g-scrim` with 3 px blur behind bottom sheets / dialogs.

Fallback without `backdrop-filter` (old WebView / RN without blur): use `glassStrong` as an opaque-looking fill.

## 3. Shape and space

Radii: xs 6 (data chips) · sm 10 · md 14 (buttons, inputs) · lg 20 (cards, groups) · xl 24 (hero) · sheet 26 · pill.
Spacing: 4-pt grid; screen gutter 16; card padding 16; hero 20; gap between cards 12; section title 22 above.
Touch targets ≥ 44 px (buttons 48, tab items 56).

## 4. Type

System UI stack (SF Pro / Segoe UI / Roboto) for words; platform mono (`--g-mono`) for addresses, hashes, calldata and
data labels. **All numbers tabular** (`font-variant-numeric: tabular-nums slashed-zero`).

| Role | px / lh / weight / tracking |
| --- | --- |
| hero number `.g-hero-num` | 44 / 1.0 / 700 / −0.04em (unit at 0.5em, text-2; decimals text-3) |
| display | 30 / 1.08 / 750 / −0.028em |
| title `.g-h1` | 26 / 1.12 / 700 / −0.022em (root screens 28) |
| headline `.g-h2` | 17 / 1.25 / 650 |
| body | 15 / 1.42 / 400 |
| label `.g-label` | 12.5 / 1.3 / 600, text-2 |
| micro `.g-micro` | 10.5 mono, 650, +0.08em, UPPERCASE, text-3: data headers only, never sentences |
| data `.g-data` | 12.5 mono, tabular |

## 5. Motion

Curves: `--g-spring` cubic-bezier(.32,.72,0,1) for anything that moves; `--g-out` (.2,.8,.2,1) for fades/press.
Durations: fast 160 ms (press, colour), base 380 ms (screens, sheets, tabs), slow 900 ms (block assembly).

- Navigation: push = slide in from right 28 px; pop = from left; tab change slides toward the tab's side; first
  paint rises 8 px. Bottom sheets rise 40 px with the spring.
- **Block assembly** (the Ω's grammar): `<OmegaMark assemble/>` drops each block in on a top-left→bottom-right
  stagger; `.g-assemble` makes a container's children rise in sequence (40 ms apart). `<OmegaMark breathe/>` is the
  indeterminate "working" state (blocks breathe in sequence) instead of a spinner for long waits (key derivation, signing).
- **Live states**: `<Pulse/>` radar dot for anything in flight on the network; `<ConfirmTicks have need/>` one small
  block per confirmation, the next one breathing; `.g-scan` light sweep along the top edge of a pending card.
- Press feel (no sound, no vibration API): `.g-press` / buttons squash to .965–.97 in 60 ms, spring back.
- Charts draw their line once (1.1 s) on first paint.
- `prefers-reduced-motion` or `[data-motion='off']`: every duration → 0, watermark static, pulses/ticks/scan off.

## 6. Components

| Component | Class / React | Notes |
| --- | --- | --- |
| Glass card | `.g-card` (+ `--hero`, `--warn`, `--bad`, `--flat`), `.g-sheen` | hero = strong glass + specular rim |
| Grouped list | `.g-group` > `.g-cell` | iOS inset-grouped; 34 px icon tile (10 px radius), title 15/600, sub 12.5 text-2, end value tabular, chevron |
| Token row | `.g-cell` with `.g-tok__ic` (36 px round) | symbol, name, amount right-aligned tabular; unverified tokens get a word badge |
| Segmented | `.g-seg` > `.g-seg__b[aria-checked]` | `role=radiogroup`; selected = strong glass chip |
| Tab bar | `.g-tabbar` > `.g-tab[aria-current=page]` | floating strong glass, 10 px inset, 5 items max, attention dot = signal amber |
| Bottom sheet | `.g-sheet` (`<dialog>`) | grabber, title 20/700, close ×, Esc/backdrop closes |
| Buttons | `.om-btn--ink` (primary) · `--outline` (glass) · `--quiet` · `--signal` | 48 px, r 14, 15.5/650; busy = spinner, label hidden |
| Inputs | `.om-input`, `.om-field` | 48 px glass-strong, focus = ink border + 4 px halo; errors say what to do |
| Amount | `.om-amount` | 30/650 tabular input, unit + Max pill |
| Address | `.om-addr` | mono, first/last 4 highlighted, copy pill |
| QR | `.om-qr` | always black on white (scannable in dark theme), r 20 |
| Review sheet | `.om-review`, `.om-receipt`, `.om-row` | label/value rows on glass; addresses mono, amounts tabular; findings with an amber rule |
| Status pill | `.g-status--live/soon/later` | words are fixed: **Live**, **Launching soon**, **Coming soon** |
| Chart | `<AreaChart points label format/>` | hairline baseline, smooth line, gradient area, scrub tooltip (pointer + ←/→); < 2 points renders nothing; value axis spans ≥ 0.5 % of the value so small moves stay small |
| Backdrop | `<GlassBackdrop/>` | once per page, first child of the app root |
| Mark | `<OmegaMark size assemble breathe title/>` | flat currentColor only |

## 7. Words (applies to every surface)

- Plain language a five-year-old can follow; say what happens and what it costs before it happens.
- Status labels are exactly **Live / Launching soon / Coming soon**. Never "prototype", never mention audits.
  Never claim something is deployed or reviewed when it isn't.
- Keep every safety disclosure. Never hide a fee, a risk finding or "nothing is signed until you approve".
- Practice/demo data always carries a visible **DEMO** badge.

## 8. Mobile (React Native) mapping

- Colours/radii/spacing/motion: `import { glassColors, glassRadius, glassSpace, glassMotion, glassType } from '@omega/design/glass/tokens'`.
- Blur: `glassBlur.layer.blur` → `BlurView` intensity; tint light/dark by theme. No blur available → `glassStrong`.
- Spring: `Easing.bezier(...glassMotion.spring)` with `glassMotion.dur`.
- Mark: `OMEGA_MARK_PATHS` in `<Svg viewBox={OMEGA_MARK_VIEWBOX}><G transform={…}>`; assembly stagger from
  `OMEGA_MARK_ORDER[i] * glassMotion.blockStagger * 2`.
- Haptics on mobile: light impact on primary press and on each confirmation tick; none on web/extension.

## Changelog

- 2026-12-15: first version (extension reference implementation; tokens moved from the extension into the package).
- 2026-12-15: fee pattern for any built-in-wallet signing surface: show **"Network fee: at most X"** (from a
  read-only fee quote) with "Usually much less. Omega won't sign if fees rise above this." and pass the same number as
  the signing cap. Live/pending rows use `<Pulse/>`; progress uses `<ConfirmTicks/>` with the state word next to it.
- 2026-12-15: marketing site (omegavault.tech) moved to Omega Glass, dark by default; scroll reveals and parallax are CSS
  scroll-driven animations; OG images regenerated in Glass (`apps/marketing/scripts/og.mjs`).
