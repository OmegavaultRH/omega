# Token logos (2026-12-16)

How Omega shows a token's picture in the web app, the extension, the mobile app and the marketing site. Identity is
always the contract address; the address is shown next to every token.

## 1. Verified logos (shipped inside the apps)

- Source of truth: `packages/tokens` (`@omega/tokens`).
  - `sources.json`: which tokens, and where each logo comes from.
  - `scripts/build-logos.mjs --dl <download dir>`: finds each token **by address** in its source list, checks it **on
    chain** (code exists, `symbol()` and `decimals()` match; native ETH: chain id), downloads the logo over https,
    refuses anything that is not PNG/JPEG/WebP/GIF by magic bytes (never SVG), re-encodes to a 128×128 PNG and drops
    every ancillary PNG chunk (no EXIF/XMP/ICC/text/pHYs), stores it content-addressed as `logos/<sha256[:16]>.png`
    and writes `src/manifest.generated.ts` (source URL, list, licence note, sha256 of the original and of the stored
    file, dHashes, on-chain check block).
  - `src/manifest.test.ts` re-hashes every file, checks size/format/chunks, and checks that every token the apps
    already treat as known (`@omega/chain` `KNOWN_TOKENS`) and the bridge tokens on Ethereum are covered.
- Shipping: web, extension and marketing serve the files from their own origin under `/token-logos/`
  (`@omega/tokens/vite` plugin or a copy in the extension build); mobile bundles them through static `require`s
  (`apps/mobile/src/ui/tokenLogos.generated.ts`). No third-party request is made to show them, and CSP stays
  `img-src 'self' data:`.
- List (33 entries, 11 files):

| Chain | Tokens | Logo source |
|---|---|---|
| 4663 | ETH (native) | ethereum.org brand assets (`eth-diamond-purple.png`) |
| 4663 | WETH | Uniswap default list, Ethereum WETH entry (Trust Wallet assets) |
| 4663 | USDG, cbBTC, PONS, W0G, SFI, CASHCAT | Uniswap Labs default token list (`tokens.uniswap.org`), 4663 entries (CoinGecko-hosted images) |
| 4663 | AAPL, AMZN, AMD, AVGO, COIN, CRCL, GME, GOOGL, META, MSFT, MSTR, NFLX, NVDA, ORCL, PLTR, QQQ, SPY, TSLA, TSM, GLD | Official Robinhood assets API (`api.robinhood.com/rhj/assets`) → `cdn.robinhood.com/ncw_assets/logos/<address>.png`; cross-checked against the Uniswap list. Robinhood currently serves the same Robinhood token mark for every stock token, so these share one file. |
| 1 | ETH, WETH, USDC, USDG, cbBTC | Same sources as above (Uniswap default list, chain-1 entries) |

- Licences: logos are trademarks of their owners and are used unmodified (resized) only to identify the token. The
  manifest keeps the source and licence note per logo.
- To refresh: `node packages/tokens/scripts/build-logos.mjs --dl <empty dir outside the repo>`, review the diff, run
  `npx vitest run packages/tokens`.

## 2. Creator pictures (any other token)

- The apps never load a creator's URL. They call `GET /v1/token-logo/:chain/:address` on the Omega API
  (`services/api/src/tokenLogo.ts`) with `fetch` (CSP `connect-src`) and show the answer from a `data:` URL.
- The API:
  1. answers 404 for verified tokens and for any address that is not a launch of a known launchpad, checked on chain
     against the factory (`getLaunchedToken(token).exists`): Pons v3, v2, the two older v2 stacks, and the three v1
     factories;
  2. reads the logo string from the token (`getTokenInfo().tokenLogo` on Pons v2/v3, `logo()` on v1);
  3. answers 409 `lookalike` when the name or symbol resembles a verified token, a well-known symbol or $OMEGA, before
     any download;
  4. accepts only `https://` (port 443, no credentials, no private/loopback/link-local IP literals, no `.local`/
     `.internal`) and `ipfs://CID[/path]` through one configured https gateway (`TOKEN_LOGO_IPFS_GATEWAY`, default
     `https://gateway.pinata.cloud`; ipfs.io answers 429 to third-party sites since its Sep 2026 sunset);
  5. resolves DNS itself and requires **every** answer to be a public unicast address, then connects to the checked
     address only (no DNS rebinding); redirects (max 3) are re-checked hop by hop; total timeout 8 s; 2 MB cap from
     `Content-Length` and while streaming; at most 4 downloads in flight (more → 503 with `Retry-After`);
  6. decodes only PNG/JPEG/WebP/GIF (magic bytes; all other libvips loaders are blocked, so SVG/PDF/TIFF/HEIF never
     reach a decoder), first frame only, pixel limit 4096², and re-encodes to a 128×128 PNG with only
     IHDR/PLTE/tRNS/IDAT/IEND chunks;
  7. answers 409 `lookalike` (`by: image`) when the picture's dHash is within 40/256 bits of a verified logo;
  8. caches answers in memory (6 h for pictures, 30 min for "none", 5 min after a failed download; bounded by entries
     and bytes) and dedupes concurrent requests. Response headers: `image/png`, `nosniff`,
     `Content-Security-Policy: default-src 'none'; sandbox`, `X-Token-Logo: creator; verified=no; launchpad=…`, ETag.
- The apps mark these pictures with an amber corner badge and the words **"from the creator · not verified"**.
- Env (`infra/env/api.env.example`): `TOKEN_LOGOS=on|off`, `TOKEN_LOGO_RPC_URL`, `TOKEN_LOGO_IPFS_GATEWAY`.
- Privacy: the request carries only the token address. The access log keeps the route template only.

## 3. Anti-impersonation

`packages/tokens/src/policy.ts` decides, per token:

- verified address → its logo;
- name or symbol resembles a verified token / well-known asset / $OMEGA → **warning glyph**, never a creator picture.
  It reuses `symbolSkeleton` and `IMPERSONATION_SYMBOLS` from `@omega/chain` and `omegaLookalike` from
  `@omega/domain`, plus folding of 0/1/5 to O/I/S;
- registry tokens of the app (`trusted`, e.g. the official $OMEGA once set) are never lookalikes;
- otherwise a creator picture through the API, or a deterministic identicon from the address.

The perceptual check is best effort: it catches re-encodes, resizes, tints, plain backgrounds and padding of the
verified logos (`phash.test.ts`); heavily edited copies can pass, which is why the name/symbol check runs first and
the picture is always labelled "not verified".

## 4. Shared components

- Web and extension: `TokenIcon`, `TokenLogoTag`, `TokenLogoProvider` from `@omega/tokens/react` (Omega Glass plate).
- Mobile: `apps/mobile/src/ui/TokenIcon.tsx` (same plan and client, `src/lib/tokenLogo.ts`).
- Marketing: `apps/marketing/src/components/TokenGlyph.tsx` (verified logos only).
