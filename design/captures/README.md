# design/captures — internal research only

Everything in this folder except this README, `capture-log.md` and the `manifest*.json` files is a screenshot or
screen recording of a **third-party website**. Those sites, their imagery, typography, layouts and motion are the
copyrighted work of their owners.

- **Internal research only.** These files exist so the OMEGA design team can study composition, motion and
  interaction for `design/research.md`. They are not OMEGA assets.
- **Not for redistribution.** Do not publish, ship, embed in prototypes or product, post publicly, or attach to
  marketing material. Do not trace or reuse layouts or images from them.
- **Gitignored.** The root `.gitignore` excludes `design/captures/**/*.png` and `*.webm`; `design/captures/.gitignore` also excludes the derived `_sheet.jpg` / `_motion-strip.jpg` review aids. Keep it that
  way. Do not force-add them.
- **No logged-in or paid content** was captured. Only public pages were visited, headless, from
  `design/capture-tool/capture.mjs`.
- `capture-log.md` records every run, HTTP status, WebGL probe result and failure. `manifest*.json` lists each
  file with a luminance check (a near-uniform frame is flagged as a likely blank/loader capture).

Delete this folder whenever it is no longer needed; it can be regenerated with
`cd design/capture-tool && npm install --prefer-offline --no-save playwright && node capture.mjs`.
