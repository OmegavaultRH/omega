# Pre-submission review checklist

Run before any store submission (Chrome Web Store: submitted 2026-12-16; Firefox Add-ons: next).

Build
- [ ] `pnpm --filter @omega/extension build` (release flavour, no `--dev`): manifest has no `localhost`, no `127.0.0.1`,
      no `host_permissions`, `scripting` only under `optional_permissions`, `externally_connectable` only for the
      production web-app origin. The build prints this; compare with `dist/manifest.json`.
- [ ] `dist.SHA256SUMS` and the `.zip.sha256` match a second clean build (deterministic zip).
- [ ] No source maps, no `eval`, no remote scripts: `grep -R "eval(\|new Function" dist` is empty.

Tests
- [ ] `npx vitest run apps/extension` green.
- [ ] `node apps/extension/e2e/run.mjs` green; review screenshots by eye.

Honesty
- [ ] Every number shown is live (with source + age), unknown, or stamped DEMO.
- [ ] Availability labels present and only these: Live, Launching soon, Coming soon.
- [ ] No "safe", "quantum-proof", and no internal stage words in user-facing copy.
- [ ] Listing copy matches `store/listing.md` and the threat model.

Security
- [ ] Privacy policy URL live: https://omegavault.tech/privacy-policy (page exists in apps/marketing; confirm it is deployed). `npx vitest run tests/legal` green (policy matches CSP hosts and storage keys).
- [ ] Store images regenerated from this build: `node store/make-images.mjs` (see `screenshots.md`).
