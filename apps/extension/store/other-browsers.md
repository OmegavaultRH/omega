# Other browsers: Firefox and Safari

## Firefox: built and tested (2026-12-15)

Firefox ≥ 140 has its own build (`pnpm --filter @omega/extension build:firefox`, package + lint:
`pnpm package:extension:firefox`) and its own E2E in real Firefox (`e2e/firefox.mjs`). Details, the differences from
Chromium and the addons.mozilla.org signing steps: `README.md` → "Firefox". Until the addons.mozilla.org signing step, release Firefox
loads it as a temporary add-on.

What the earlier assessment expected, and what was done:
- `side_panel` → `sidebar_action` (manifest branch) and `sidebarAction.open()` in `src/ui/lib/compat.ts`.
- `background.service_worker` → `background.scripts` event page; the ES module bundle loads as is (`type: module`).
- `storage.session.setAccessLevel` is absent in Firefox; the call was already optional. Firefox keeps session storage
  away from content scripts anyway.
- `scripting.registerContentScripts` with `world: 'MAIN'` works (Firefox 128+; minimum set to 140).
- `externally_connectable` is not supported: the web-app handoff is hidden in Firefox with a plain message; the
  built-in wallet signs instead. A postMessage relay was not built (it would change the trust model).
- Optional host permissions: Firefox match patterns have no port, so the per-site pattern drops it (`matchPattern.ts`).

## Safari (Web Extensions)
- Requires an Xcode app wrapper and an Apple developer account.
- No `sidePanel`; no `externally_connectable` for arbitrary origins; `storage.session` support varies by version.
- `chrome.alarms` minimum period and service-worker lifetime differ; auto-lock would need re-testing.

Estimate: Safari is a larger port and is gated by accounts. No Safari support is claimed.
