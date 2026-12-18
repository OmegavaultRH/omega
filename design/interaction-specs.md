# OMEGA interaction specs

Implemented in `@omega/design`. The values here are the tokens in `packages/design/src/tokens/motion.ts`; change them there, not here.

## 1. The Core: orbit keyboard map

The Core is one tab stop for the lens, plus one roving tab stop for the orbit (`role="toolbar"`, `aria-orientation="horizontal"`). The order is Protect → Privacy → Activity → Security → Proof (clockwise from the top).

| Key | Where | Result |
| --- | --- | --- |
| Tab | page | lens button, then the orbit (focus lands on the current destination, Protect by default), then the Text view switch |
| → / ↓ | orbit | next destination (wraps). The bezel rotates the shortest way to it (`--om-rot`, 320 ms). |
| ← / ↑ | orbit | previous destination (wraps) |
| Home / End | orbit | first / last destination |
| Enter / Space | orbit | open the destination (`onOpen(id)`) |
| Enter / Space | lens | unfold or fold the printed proof beneath the Core (`aria-expanded`) |
| Esc | Core | 1) if the proof is open, close it and return focus to the lens; 2) else if an orbit item is focused, clear the orbit focus; 3) else call `onEscape` (the app closes the screen or popup) |
| S / R / W / X | anywhere (QuickStrip) | Send / Receive / Swap / Security. Ignored while typing, with a modifier key, or with a dialog open. |
| ⌘K / Ctrl+K | anywhere | command palette |

The scripted walk passed (`design/system-shots/audit.json` → `keyboard`):
- Tab reaches the lens, then a second Tab reaches Protect.
- → moves to Privacy, with the bezel at 72°. End moves to Proof. Enter opens it.
- The first Esc closes the proof with focus on the lens. Enter on the lens reopens the proof. The next Esc clears the orbit focus.

**Text view** (the switch under the Core) replaces the disc with an equivalent list:
- 4 rows: vault, wallet, pending, finding/state;
- 6 destination buttons.

The disc's `role="img"` label is `computeCoreGeometry().summary`, which is non-empty for every state (tested).

## 2. Durations and easing

| Event | Duration | Easing | Reduced motion |
| --- | --- | --- | --- |
| Button press | 90 ms | linear | instant |
| Hover, focus ring | 140 ms | linear | instant |
| Proof unfold, sheet in | 220 ms (sheet 260 ms) | `cubic-bezier(.2,.7,.1,1)` | instant |
| Bezel rotation to the focused destination | 320 ms | `cubic-bezier(.6,0,.2,1)` | instant (marker still moves) |
| Pending hatch drift | 1200 ms loop, `steps(18)` ≈ 15 fps | stepped | **static hatch** |
| Pending → final closure | 1100 ms one shot (`stroke-dashoffset`) | unfold | instant ink fill and the FINAL stamp |
| Event pulse (one ring) | 900 ms one shot | unfold | none; the polite announcement still fires |

**Ambient rules:**
- No `requestAnimationFrame` anywhere. All motion is CSS transitions or animations (measured: 0 rAF calls in 2 s idle with the hatch running).
- Ambient animation (the hatch) pauses when `document.hidden`.
- Nothing moves on price changes. Numbers never count up; they print.
- The only infinite animation is the hatch, and only while something is really pending.

## 3. Pending and final rules

1. **Pending** = submitted, or included but not final. It is drawn as **hatch** in the vault track, sized to its value (minimum 8° so it is visible), and always printed with "NOT FINAL" (compact lens) or "+0.5000 ETH · NOT FINAL" (regular lens, rows, summary). The vault figure does **not** include pending value.
2. **Final** = the L1 batch is posted (finality as defined by `@omega/domain`). Only then does the arc turn ink, play the closure once, print `FINAL · BLOCK n`, and add a proof-tape line with an explorer link.
3. A pending item that fails or is dropped never closes to ink. The hatch is removed, and a tape line plus an ErrorState explain what happened.
4. **Unknown or stale** reads are drawn as a dotted ring with a printed word (`UNKNOWN`, `STALE · 4 MIN`). They are never 0, and never the last good value without a stale stamp.
5. **Demo** data always carries the DEMO stamp, in the lens or header and on every card or chart showing it.
6. **Findings** (amber) appear only with a numbered marker on the orbit and the QuickStrip, a FindingNote that tags evidence CONFIRMED / HEURISTIC / UNKNOWN, and a primary action that names the fix ("Review approval"), not a generic warning.

## 4. Review behaviour (TxReview)

- The layout is stable and has **no motion**. Rows never reorder or animate in.
- **Required fields** (`REVIEW_FIELDS`): origin, account, chain, recipient, amount, balance change, permissions, fees (provider / network / Omega), slippage, min. received, quote expiry, signing method.
  - `undefined` = missing. The row prints "MISSING — CANNOT AUTHORIZE", and Authorize is disabled with the reason in its description.
  - Fields that do not apply must be passed as `'Not applicable'` explicitly.
- **Quote expiry:** a live countdown (`in 0:42`). At 0 the row reads "Expired", and the primary action becomes "Get a new quote" (`onRequote`). Authorize is impossible on an expired quote.
- **Material change** (recipient, amount, min. received, route, fees, permissions changed after the first view):
  - a hatched "Material change — review again" block shows the old value struck through, then → the new value;
  - the primary action becomes "I reviewed the changes" (`onReviewed`); only after that does Authorize return.
- **Signing:** while the wallet is open the button is hatched ("Waiting for wallet…") and disabled. Reject is always available.
- Readiness is computed by `reviewReadiness(values, nowMs, materialChange)`, a pure function covered by `review.test.ts`.
- Nothing in the design system signs or broadcasts. Authorize only calls the app's handler.

## 5. Sound and haptics policy

- **Sound is off by default.** It is opt-in in settings (`MotionProvider defaultSound={false}`).
- **One sound only:** a short synthesized "printer tick" (`playFinalityTick`, WebAudio, no audio files) when an operation becomes **final**. It never plays for pending, price changes, hovers, findings or errors.
- It is suppressed when `confirmedFinal` is false, when sound is disabled, when the document is hidden, or when no user gesture has unlocked audio.
- **Haptics (mobile):** one light impact on final, one warning notification when a new finding is confirmed, and selection ticks while rotating the orbit. Haptics are off when the OS "reduce motion" setting is on. There are no haptics on price or balance refreshes.
- A sound or haptic is never the only signal. The printed word and the live-region announcement always accompany it.

## 6. Overlays and announcements

- **Dialog, Sheet and CommandPalette** use native `<dialog>.showModal()`, so the browser handles inert background and the focus trap. On open, focus goes to the first control (the close button, or the search field in the palette). Esc closes and returns focus to the opener (verified: "Open dialog").
- **Toasts** use a polite live region and never steal focus. Blocking errors use `assertive`. Toasts carry the same stamps (FINAL, PENDING) as the surface.
- The Core pulse announces `pulseMessage` politely (e.g. "Deposit final at block 1,284,331").

## 7. Accessibility checks performed

- `@axe-core/playwright` was not available offline, so axe was **not** run.
- Manual and scripted checks:
  - the keyboard walk in §1;
  - dialog focus in and out;
  - palette filtering and focus;
  - Authorize enabled/disabled in the four review states;
  - Tabs arrow, Home and End;
  - Toggle `role="switch"`;
  - every Core state has a text summary;
  - contrast tests for all declared pairs in both themes;
  - reduced motion: hatch `animation: none`;
  - targets ≥ 44 px (QuickStrip 48 px, primary action 64 px).
- Recommended before release: run axe and a VoiceOver/NVDA pass on the real apps.
