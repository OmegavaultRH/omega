# OMEGA design system — `@omega/design`

The package and gallery are built and tested. Spec: `design/creative-direction.md`. Behaviour: `design/interaction-specs.md`. Provenance: `design/ASSETS.md`.

## 1. Package layout and entry points

| Import | What | DOM / React? | Consumers |
| --- | --- | --- | --- |
| `@omega/design/tokens` | Colour (Paper, Graphite), spacing, radii, stroke, type scale, motion, z-layers, breakpoints, contrast helpers, `tokensCss()` | **No** | web, extension, mobile |
| `@omega/design/geometry` | `computeCoreGeometry` and the Core's pure maths (bigint ratios, arcs, perforations, summaries) | **No** | web, extension, mobile |
| `@omega/design/core` | geometry, plus lattice layout, EIP-55 address helpers and the QR encoder | **No** | web, extension, mobile |
| `@omega/design/brand-svg` | `markSvg`, `MARK_SVG`, `MARK_SVG_SMALL`, `markLayout` (string SVG) | **No** | all, incl. RN via `react-native-svg` `SvgXml` |
| `@omega/design` | everything, including the React components and motion helpers | React 19 (peer) | web, extension |
| `@omega/design/components` | React components only (no tokens/brand/motion re-exports); imports only light `@omega/domain/*` subpaths | React 19 (peer) | web, extension |
| `@omega/design/css` | `src/styles/omega.css` (imports `tokens.generated.css`) | CSS file | web, extension |
| `@omega/design/fonts` | Archivo Variable (wdth) and IBM Plex Mono 400/500/600, bundled | CSS file | web, extension |
| `@omega/design/assets/*` | `icons/{paper,graphite,transparent}/omega-*.png|svg` | files | extension manifest, PWA, mobile |

Commands (from `~/omega`):

- `pnpm --filter @omega/design typecheck`
- `npx vitest run packages/design`
- `pnpm --filter @omega/design gen:css`: regenerates `tokens.generated.css`. Run it after any token edit; a test fails if you forget.
- `pnpm --filter @omega/design gallery` (dev) and `gallery:build` (to `packages/design/gallery/dist`)
- `pnpm --filter @omega/design shots`: Playwright screenshots and `design/system-shots/audit.json`
- `pnpm --filter @omega/design icons`

### App setup (web and extension)

```tsx
import '@omega/design/fonts';
import '@omega/design/css';
import { MotionProvider, FeedbackProvider } from '@omega/design';

<html data-theme="paper|graphite">            {/* omit data-theme to follow the system setting */}
  <body class="om-surface">
    <MotionProvider><FeedbackProvider> … </FeedbackProvider></MotionProvider>
```

- CSP: the package ships **plain CSS files only**. No component injects `<style>` tags. Dynamic values use React `style={{}}` (CSSOM, allowed under `style-src 'self'`). The built gallery runs under a strict CSP meta (`default-src 'self'; style-src 'self'`) and showed 0 violations.
- Without `data-theme`, `prefers-color-scheme: dark` selects Graphite. Otherwise the default is Paper.

## 2. Tokens

### Colour (semantic; no green, no red, no purple)

| Token (`--om-*`) | Paper | Graphite | Meaning |
| --- | --- | --- | --- |
| `paper` | #F1EEE6 | #121313 | ground |
| `paper-raised` | #FAF8F3 | #1A1B1B | sheets, receipts, vault card |
| `paper-sunk` | #E4E0D5 | #222323 | wells, disabled |
| `ink` | #141412 | #E9E6DE | final values, primary text, solid = settled |
| `ink-muted` | #47443D | #ABA89F | secondary text (still ≥ 7:1) |
| `rule` | #CFCABD | #343533 | hairlines (decorative only) |
| `rule-strong` / `dotted` | #6F6B62 | #8A8880 | input borders, dotted unknown/stale (≥ 3:1 UI) |
| `hatch` | ink | ink | pending pattern |
| `signal` | #E8A33A | #F0B04A | **findings only**, always with an ink edge, a number and a word |
| `on-signal` | #141412 | #141412 | text on amber |
| `inverse` / `on-inverse` | ink / paper | ink / paper | primary buttons, stamps |
| `focus-ring` / `focus-halo` | ink / ground | ink / ground | 2 px ink ring and 2 px ground halo; never amber |
| `scrim`, `lens` | | | dialog backdrop; the Core lens disc |

Measured contrast (enforced by `src/tokens/contrast.test.ts` for every declared pair in both themes; data ≥ 7, body ≥ 4.5, UI ≥ 3):

| Pair | Paper | Graphite |
| --- | --- | --- |
| ink / paper | 15.91 | 14.92 |
| ink-muted / paper | 8.38 | 7.83 |
| ink-muted / lens | — | 7.03 |
| on-signal / signal | 8.55 | 9.76 |
| rule-strong / paper | 4.58 | ≥ 3 |

Amber is never text on paper (about 1.8:1). It is a fill carrying ink text.

### Scale

- **Space:** 4 px grid with half steps (`--om-space-0_5` … `--om-space-16`).
- **Radii:** `none` 0, `hair` 1, `sm` 2. `round` is only for finding numbers and QR dots. Nothing is pill-shaped.
- **Stroke:** hair 1, rule 1.5, edge 2, wall 3 (vault double rule).
- **Z-layers:** base 0, raised 10, sticky 100, sheet 400, dialog 500, palette 600, toast 700.
- **Breakpoints:** popup 360, phone 390, popupMax 420, tablet 768, desktop 1024, wide 1440.
- **Targets:** 44 px minimum; compact 32 px only inside desktop data tables.

### Type

- **Archivo Variable** (`--om-font-sans`) with condensed `font-stretch` for display.
- **IBM Plex Mono** (`--om-font-mono`) for every number, address and hash, with tabular figures.
- **Roles (px):**
  - Archivo: hero 124, display 64, title 32, heading 22, label 17, bodyLg 17, body 15, bodySm 14.
  - Plex Mono: figure 44, dataLg 15, data 13, micro 11 (uppercase, tracked).
- **Case:** data is **never** case-transformed, because addresses and hashes are case-sensitive.

### Motion

| Token | ms | Use |
| --- | --- | --- |
| press | 90 | button press |
| fast | 140 | hover, focus |
| unfold / unfoldLong | 220 / 260 | proof unfold, sheets |
| orbit | 320 | bezel rotation to the focused destination |
| pulse | 900 | one ring on a real event |
| closure | 1100 | pending arc closing to ink on finality |
| hatchPeriod | 1200 | hatch drift, `steps(18)` (≈15 fps) |

- **Easing:** unfold `cubic-bezier(.2,.7,.1,1)`; orbit `cubic-bezier(.6,0,.2,1)`.
- **Reduced motion:** the system setting or `data-motion="off"` zeroes all durations. Hatch becomes static; the closure and pulse are replaced by an instant state change plus the printed word.

## 3. The grammar (applies to every component)

| Mark | Means | Never |
| --- | --- | --- |
| solid ink | final / settled | used for pending |
| hatch | pending / in transit | shown without the words "not final" nearby |
| dotted outline + word | unknown, stale, unavailable | rendered as 0 |
| single outline | ordinary wallet | |
| double rule ("walls") | vault | |
| amber fill + ink edge + number + word | a finding | decoration, success, focus or brand |

These rules are enforced in `core/geometry.ts` and covered by its tests:
- pending is never ink;
- unknown is never 0;
- every risk marker carries its finding id;
- every state has a non-empty text summary.

## 4. Components

All are keyboard operable, labelled for screen readers, and reduced-motion aware, and all were checked in both themes (`design/system-shots/section-*.png`).

| Component | Notes |
| --- | --- |
| **OmegaCore** | Layered disc: orbit (5 destinations), bezel, wallet ring, perforated vault track (6° cells), lens. Roving-tabindex toolbar; the lens button unfolds the proof; the Text view switch shows an equivalent list. Pass `compact` in the popup and on phone. The `pulseKey` changes only on real events. Pass `lensForm="brief"` when the disc renders below ~200 px (extension popup: 138 px). Creative-direction decision (2026-12-14): in brief form **every** state prints one word or amount plus one unit line, and nothing else inside the disc. Examples: no vault → `NONE` / `NO VAULT`; disconnected → `—` / `NOT READ`; unknown → `?` / `UNKNOWN`; unsupported → `?` / `NETWORK`; pending → `MOVING` / `IN TRANSIT`; a vault → the amount / the symbol. Amounts are at most 7 characters, truncated and never rounded up, with `≈` and a K/M/B/T suffix when needed. Every line prints at 11 px or more on a 138 px disc (`lens.brief`, `briefTypeSizes`, `briefAmount`, `LENS_BRIEF*`). The test covers every state at 138 px, and `audit.json` → `narrow.*.lens` measures it. The mandatory DEMO, STALE and UNSUPPORTED NETWORK stamps never shrink inside the disc: they print as a stamp row directly under it, inside the component, and are included in the SVG's accessible name. The full form is unchanged. The summary and the Text view always carry the full text. |
| **BalanceRows** | Vault (double rule) and Wallet (outline) cards with source and freshness. Unknown values are printed with a dotted border. |
| **QuickStrip** | Perforated ticket strip with Send/Receive/Swap/Security; S/R/W/X global shortcuts (ignored while typing or with a dialog open). The Security cell turns amber only with a finding number. |
| **PrimaryAction** | One per screen. Variants: ink, hatch (pending), signal (requires `finding`). |
| **ProofTape** | Time-stamped settlement lines (newest last), with an ink/hatch/dotted/amber mark per line and an empty state. **Decision (2026-12-14):** the `·` after a `finding` row's "Finding 01" badge is a separator, so it is printed only together with the badge. A `finding` row without a `finding` number used to print a lone leading `·`; that was a bug and is fixed. Such a row also gets the ink outline mark instead of amber, because amber is reserved for numbered findings; its label is set in bold and carries the meaning ("Rejected: …"). Pass `finding: n` to get the amber badge and mark (`tapeMark()` is exported). |
| **Receipt** | Perforated printed record; stamp in the header. |
| **TxReview** | Stable layout, no motion. `REVIEW_FIELDS` must all be present: `undefined` means missing and blocks Authorize. Pass `'Not applicable'` explicitly. It also handles quote countdown/expiry ("Get a new quote") and material changes (strike-through old values; "I reviewed the changes" before Authorize). Logic lives in `review.ts` (`reviewReadiness`, tested). |
| **Lattice** | Unit-cell holdings (adaptive ×10 unit; partial cells). |
| **Stamp** | DEMO, PENDING, FINAL · #block, UNKNOWN, STALE, LOCAL PROTOTYPE, BLOCKED, … (`STAMP_KINDS`). |
| **Availability** | `<Availability label={feature.availability} title={feature.availabilityText} prefix? size?>`. It accepts only the registry labels (`AVAILABILITY_LABELS` from `@omega/domain/maturity`, re-exported). The mark follows the Stamp grammar: Live (read-only) = solid ink · Local prototype = hatch · Testnet-ready (not deployed) = double rule · Design = dashed · Blocked = dashed frame with a crossed mark. There is no amber and no green. The rendering is pixel-matched to marketing's `.avail[data-a]` (same size, font and marks; `data-a` is set too), so marketing can switch without any visual change. |
| **Hex** | Hashes, calldata, keys and nullifiers. By default it uses a middle ellipsis (`0x5c1e9a…a74b`, set with `head`/`tail`), puts the full value in `title` and in screen-reader text, and adds a Copy button (`href` adds an Explorer link). `full` prints the whole value and wraps it at any character. `shortHex()` is the pure helper. Use `Address` for addresses (checksum and poisoning boxes). For text you print yourself, use the CSS utility `.om-break` (`overflow-wrap: anywhere; min-width: 0`). |
| **FindingNote** | Numbered finding with evidence lines tagged CONFIRMED / HEURISTIC / UNKNOWN, a source line and actions. |
| **AmountInput** | Strict parsing from `@omega/domain` (no exponents, no silent rounding). Max keeps the gas reserve and says so. Errors are printed words. |
| **AssetPicker** | Monogram, verification badge, spam struck through and not selectable, address shown for non-native assets. |
| **Sheet / Dialog** | Native `<dialog>.showModal()`: focus trap, Esc, focus return. `inline` is for static rendering. `lazy` renders the contents only while open, so closed pickers leave no hidden `role=option` lists. The default stays mounted, which keeps the existing behaviour. The "Esc Close" control never wraps, and the footer wraps its buttons at narrow widths. |
| **Button, Field, Toggle, Tabs** | Toggle is `role="switch"`. Tabs are a WAI-ARIA tablist with arrows, Home and End. |
| **Row / RuledList** | Ruled key/value lists. |
| **EmptyState, ErrorState, Skeleton** | ErrorState renders `ERROR_SPECS` from the domain: severity, retry policy, technical detail. Skeleton is dotted, not shimmering. |
| **CommandPalette** | ⌘K / Ctrl+K, filtering (`filterCommands`, tested), arrow keys, Enter; disabled commands state why. |
| **Toast / LiveRegion** | `FeedbackProvider`, `useFeedback`, `useAnnounce`. Polite by default; assertive only for blocking errors. |
| **Address** | EIP-55 checksum. The first and last four characters are boxed against address poisoning. Full grouped form for review screens. A mismatch is flagged "DO NOT USE". |
| **QR** | Own encoder, versions 1–40 (up to 2,331 bytes at ECC M), always dark-on-light (on a light tile in Graphite too) with a quiet zone. Decode-verified. On 2026-12-14 the v1–40 module matrices were checked against the `qrcode` package: 42 payloads across L/M/Q/H, up to version 40, all identical. |
| **MissionList** | Rows of checklist and progress items; no points or rewards are implied. |
| **Sparkline / BarChart** | Ink = final, hatch = pending/estimate, dashed = projected. Source and freshness are mandatory props; values appear in `aria-label`. |
| **Motion** | `MotionProvider`, `useReducedMotion`, `useMotionSettings`, `useDocumentHidden`, `playFinalityTick` (sound is off by default). |
| **Brand** | `OmegaMark` (7×7, 5×5 at ≤ 16 px, tint below 40 px), `Wordmark` with the "by HoodLock" label. |

### Narrow widths (320–390 px)

Addresses, hashes and calldata never overflow their container. These components wrap or shorten long tokens: `Hex`, `Address` (full form wraps between groups; the hover form is capped at the viewport), `Receipt` body, header and footer, `FindingNote` title, evidence and source, `ProofTape` labels, `Row` values, the material-change list in `TxReview`, and the `Dialog` header. `TxReview` buttons stack below about 360 px. Evidence: the `narrow` gallery section (320 px and 390 px frames) and the `audit.json` → `narrow` checks. Those checks found no element outside its frame and a document `scrollWidth` equal to the viewport at 320 px and 390 px for proof, review, feedback, data, forms and narrow.

## 5. Gallery and evidence

- **Gallery:** `packages/design/gallery`. Sections: tokens, brand, Core (9 states × 2 themes), extension popup compositions, review, proof, lattice, forms, feedback, data, narrow (brief lens at 262/138 px, Availability, Hex, wrapping at 320/390 px). Query params: `?only=<section>`, `?theme=paper|graphite`, `?motion=off`.
- **Screenshots and audit:** `design/system-shots/`. `audit.json` records:
  - 0 page errors and 0 CSP violations;
  - 0 `requestAnimationFrame` calls in 2 s idle with a hatch animating;
  - the hatch animation `om-hatch-drift 1.2s steps(18)`, and `none` under reduced motion;
  - the keyboard walk results.
- **axe:** `@axe-core/playwright` was not in the pnpm store, so axe was not run. Keyboard and screen-reader semantics were checked by scripted walks and code review (see `interaction-specs.md` §7).

## 6. Rules for app teams

1. **No hard-coded colours or sizes.** Use `--om-*` variables (web) or `@omega/design/tokens` (mobile).
2. **Amber only for findings**, always with a number. `Button variant="signal"` will not type-check without `finding`.
3. **Pending is never shown as final.** Feed real `pending` and `finalBlock` into the Core. Do not fake a closure.
4. **Unknown is a word, not zero.** Pass `'unknown'` instead of `0n` when a read failed.
5. **DEMO data must carry the DEMO stamp** (`state="demo"` on the Core; `demo` props on charts and receipts).
6. **Bundle size.** `@omega/design` imports `@omega/domain`, whose index pulls in zod and viem. The gallery JS is 425 kB (131 kB gzip). The extension popup should import from `@omega/design` subpaths or tree-shake; shared chunks should be split.
7. **Mobile** uses only `/tokens`, `/geometry`, `/core` and `/brand-svg`. It renders the Core with `react-native-svg` from `computeCoreGeometry` output (sector paths, perforations, markers, lens text), and the RN font names come from `nativeFontFace`.
