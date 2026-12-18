# Creative gate review

Reviewer: integration lead acting as creative director. Date: 2026-12-14.
Method: I looked at the screenshots each surface produced in its own E2E or shot run, checked them against `design/creative-direction.md` ("an instrument that prints its proof") and against the reference board studied in `design/research.md`, and sent every failure back for a fix. Every verdict below is based on screenshots taken after those fixes.

## Gate criteria (from the brief)

1. **Intentional, not a template.** Every surface uses the same grammar: ink = final, hatch = in transit, dotted = unknown, outline = ordinary wallet, walls = vault. Nothing relies on colour alone.
2. **Premium.** Type, rules and spacing hold at 320, 390 and 1440 px. No overlap, overflow or orphaned microtext.
3. **Interactive and gamified, honestly.** The Core works as navigation and has a text-view equivalent. Missions are factual checklists with no scores, streaks or yield.
4. **Unlike ordinary wallets.** No native form controls in primary flows. The extension is more than rows of rectangular buttons.
5. **Honest.** Demo data is always stamped, availability comes from the registry, and finality is never faked.
6. **Accessible.** Keyboard paths, reduced motion, and legible minimum sizes for any text that carries meaning.

## Verdicts

| Surface | Verdict | Evidence (shots) | Sent back and fixed during review |
| --- | --- | --- | --- |
| Design system | **Pass** | `design/system-shots/` (72), `narrow-*` frames at 320/390, `audit.json` (smallest lens line 11.4 px) | Lens microtext at about 4.6 px became the brief lens for every state; ProofTape stray "·"; hex overflow became `Hex` + `.om-break`; calldata in a proportional face now uses mono |
| Marketing site | **Pass** | `apps/marketing/shots/` (116), d-/m- pairs, reduced-motion set | Unbacked fixed header; motion toggle covering content; 40/50/10 grid overflow; crushed tables at 390 px; HoodLock totals that did not add up (now 391 + 306 + 145 = 842); freshness wording that implied current data |
| Browser extension | **Pass** | `apps/extension/shots/` (25 + navigation webm), real Chromium | v1 had native selects, a centered dashboard and illegible Core text; v2 has a 4-pane dashboard and AssetPicker rows; the DEMO badge covered wallet text; demo Core lacked its DEMO stamp; the watch test showed a third party's personal address (now the public WETH contract) |
| Web super app | **Pass** | `apps/web/shots/` (17 routes × 1440/390 + 8 states) | Native selects in Swap and Overview became TokenField + AssetPicker; raw wei in findings became "0.001 ETH" with exact wei as detail; repeated stamp text; a "no known risk" result shown with the final (ink) stamp; Security tabs clipped at 390 px; brief lens in the rail |
| Mobile | **Pass (bundle only)** | `apps/mobile/shots/` (web export) | Device behaviour (haptics, secure storage, Hermes timing) is outside this gate (web export only) |
| Docs portal | **Pass** | `apps/docs` build; 50 routes | Threat-model index status; inline code rendered as HTML (now escaped) |

## Accessibility pass (`pnpm a11y`, in-house audit, `tests/a11y/report.json`)

The audit checks accessible names, alt text, duplicate ids, `lang`, a single h1, heading order, positive tabindex and text contrast (WCAG AA).

| Surface | Routes × widths | Result after fixes |
| --- | --- | --- |
| Marketing | 18 × {1440, 390} | 0 issues. Fixed: legal pages had no h1, `/lab` `/proof` `/status` skipped from h1 to h3, `pf-h` was a duplicate SVG id on `/` (×9), and the outline hero text was a false positive (the audit now measures the stroke) |
| Web app | 14 × {1440, 390} | 0 issues. Fixed: 4 empty states skipped from h1 to h3 (new `headingLevel` prop on `EmptyState`/`MissionList`) |
| Docs | 51 × 1440 | 0 issues |

This audit is narrower than axe-core: it has no ARIA-validity or landmark rules, and it skips text in SVG, which was checked visually instead. Web routes were audited disconnected only. Keyboard-only and reduced-motion paths are covered by the web and extension E2E suites.

## Known weaknesses

- **Extension demo Home:** fixed 2026-12-14. The primary action is sticky above the nav in the popup, and the Core is 232 px there, so the action is visible at 600 px without scrolling (`apps/extension/shots/04-home-demo-risk.png`). The balances scroll under it.
- **Extension:** very large balances wrap the unit onto a second line (for example "32,991.0071 / ETH"). Legible, but not elegant.
- **Web app:** the entry chunk is 227 kB gzip (viem, zod and design together). LCP is about 370 ms locally, but this has not been tested on a slow device.
- **Finality sound tick:** not verified by ear on any surface. Sound is off by default.
- **Mobile:** visuals are checked only through the web export. Native rendering of the SVG Core (react-native-svg) has not been seen on a device.

## Outcome

The gate passes on all six surfaces. This is a design-quality verdict, not a security or launch verdict.
