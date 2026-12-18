# OMEGA creative direction — v1 (selected 2026-12-14)

Decision by the creative director after comparing nine working prototypes (`design/prototypes/index.html`,
`shots/board-risk.png`) against the reference research (`design/research.md`).

## The idea: **an instrument that prints its proof**

OMEGA is a precision instrument (from A, *Invisible Architecture*) that leaves a printed record of everything it does
(from C, *Proof Machine*). The instrument is how you navigate and act; the print is how you know what is true.
Nothing is "secure-looking" by decoration. A state is shown as true only when it has been printed, which means
finalized on chain.

Why this combination:
- **C has the identity.** Hatched cells that become inked only after finality make "pending" and "final"
  impossible to confuse. Nobody else in crypto has that. A proof tape, receipts and printed rows replace card walls.
- **A has the instrument.** A layered disc (an opaque vault lens inside a translucent wallet layer) is the most
  compact, scalable and accessible Core for a 380 px popup and a phone. It ports to React and react-native-svg.
- **B contributes structure, not surface.** Its *room zoom* becomes the website's chapter transition and its
  walls vs courtyard metaphor drives the Privacy Lab (walled = shielded, courtyard = public).

What we rejected: A's glossy dark dial as the hero image (reads as a generic crypto dashboard), C's fixed 0.1 ETH
cell (doesn't scale), B's fixed five-room plan as product navigation (it doesn't extend or localize).

## Grammar (the rules every surface follows)

| Meaning | Mark | Never |
| --- | --- | --- |
| Final, on chain | **Ink**: solid fill, printed rule, block number | Green, glow, checkmark-only |
| In transit / pending | **Hatch**: 45° diagonal hatching, animated only as a slow drift (static when reduced motion) | Solid fill, success colour, "done" copy |
| Unknown / unavailable / stale | **Dotted outline** plus a printed word (`UNKNOWN`, `STALE · 4 min`) | Empty space that looks like zero |
| Ordinary wallet (not protected) | **Open outline**, the "courtyard" | Anything that suggests protection |
| Vault (protected) | **Walled**: double rule, opaque lens | Used for wallet balances |
| Attention / risk | **Amber** `signal` plus a numbered marker `①` linked to the exact finding | Red alarm walls, amber as decoration |
| Demo data | Inverted `DEMO` stamp on every number block | Unlabeled sample numbers |

Colour is never the only signal: every state has a shape (ink / hatch / dots / outline / walls) and a printed word.

## Omega Core

- **Geometry**: a layered disc. *Lens* (centre, opaque) = the selected vault's protected balance. *Ring* (outer,
  translucent outline) = the ordinary connected wallet. *Transit track* between them carries hatched segments for
  pending operations, which ink only on finality. *Bezel ticks* = orbit positions.
- **Orbit**: four or five labeled destinations at most (Protect, Privacy, Activity, Security, Proof). Arrow keys,
  Tab, Enter and Esc; a plain row of the same destinations is always visible next to it (the "never only navigation"
  rule).
- **Pulse**: one restrained ring pulse on real events (finality, finding detected) and a polite live-region message.
  Never on price changes.
- **Proof**: pressing the lens unfolds a printed receipt beneath: stage, transaction, block, finality source,
  freshness. Pending receipts are hatched.
- **Units**: arcs are proportional *within a vault*, and the number with its unit is always printed in the lens. The
  unit lattice (Activity / Proof views) uses an adaptive, labeled unit (`■ = 0.1 ETH`, `■ = 10 USDC`, ×10 steps) so it
  scales.
- **Accessible equivalent**: a `Text view` toggle swaps the Core for a ruled list with the same facts, order and
  actions.

## Themes

- **Paper** (default light): paper `#F1EEE6`, ink `#141412`, graphite rules. Website and docs default.
- **Graphite** (default dark): graphite `#121313`, silver ink `#E9E6DE`. Extension and mobile default, following the
  system setting.
- **One accent**: amber `#E8A33A` (paper) / `#F0B04A` (graphite), for attention and risk only. Final states close in
  ink or silver. No green "safe" colour exists in the system.
- Contrast: body ≥ 4.5:1, data ≥ 7:1. Verified per token pair in `packages/design`.

## Type (open licences, bundled locally, no CDN)

- **Display**: Archivo (SIL OFL), condensed widths (`wdth` 62–75) in uppercase for chapter titles and the hero.
  It echoes C's press type without a proprietary font.
- **Text and UI**: Archivo at normal width, 14–17 px, sentence case.
- **Data**: IBM Plex Mono (SIL OFL) with tabular figures for every amount, hash, block and time.
- Production upgrade path, if licensed later: Söhne / Monument Grotesk. Record the licence in `design/ASSETS.md`.

## Motion

- Easing `cubic-bezier(.2,.7,.1,1)` for unfolds (180–260 ms) and `cubic-bezier(.6,0,.2,1)` for orbit rotation (320 ms).
- Default: no frames when idle and nothing while hidden. Ambient hatch drift is capped at 15 fps.
- `Reduced motion` and the in-app motion switch remove every non-essential transition. Static is fully designed.
- **Sound**: off by default, a printer "tick" on finality only. **Haptics** (mobile) on local interaction only, never
  before finality.

## Surface notes

- **Website**: paper theme. The hero is the press: large condensed headline, Core lattice, proof tape, receipt.
  Chapters are entered with B's room zoom. Privacy Lab uses walls vs courtyard. The Proof Machine chapter renders
  real data from the API, or an honest empty press ("Nothing printed yet").
- **Extension**: graphite by default. Header (vault, chain), Core disc, two printed balance rows (vault walled,
  wallet open), one adaptive primary action, and a perforated quick strip `S Send · R Receive · W Swap · X Security`
  with keyboard letters. No card grid.
- **Mobile**: same as the extension, with a bottom bar (Core · Explore · Security · Activity · Profile), sheets for
  flows, and the transaction review as a printed receipt sheet.
- **Web app**: paper or graphite. The Core sits in a left rail (selected vault), the workspace in the middle and the
  proof tape on the right. Charts use the same ink and hatch grammar.

## Symbol

The Omega mark is drawn on the lattice: a 7×7 cell omega whose two feet are the only inked cells. It reads as Ω at
24 px and above; a simplified 5×5 version is used at 16 px. The SVG master and its sizes live in
`packages/design/src/brand/`.
