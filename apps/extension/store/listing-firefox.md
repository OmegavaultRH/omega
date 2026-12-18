# Firefox Add-ons (AMO) listing (ready to paste; not submitted)

Upload: `omega-extension-firefox-0.1.0.zip` (`pnpm package:extension:firefox`). Add-on id `omega@omegavault.tech`.
Screenshots: `store/images/screenshot-1.png` … `screenshot-5.png`. Long description, permissions and privacy answers:
same text as `listing.md`.

## Name
OMEGA

## Summary (max 250 characters)
A wallet for Robinhood Chain: swap, send and connect to sites, with every transaction checked before you sign. Keys stay encrypted on this computer.

## Categories
Privacy & Security; Other

## Tags
wallet, robinhood chain, ethereum, swap

## Support
Website: https://omegavault.tech · Privacy policy: https://omegavault.tech/privacy-policy

## Data collection (manifest `data_collection_permissions`)
None.

## Notes to reviewer
- Build from source: Node 26, pnpm 11, `pnpm install --frozen-lockfile`, `pnpm --filter @omega/extension build:firefox`.
  The zip is deterministic; `dist-firefox.SHA256SUMS` lists every file.
- No remote code (`script-src 'self'`). Site access is optional and asked per site.
- Test: choose "Explore the demo" on the first screen; no account needed.
