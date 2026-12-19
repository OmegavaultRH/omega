# Submitting the extension: Chrome Web Store and Firefox Add-ons

Step by step for the founder. All text to paste is in `store/listing.md`; images are in `store/assets/`.
Nothing here needs a secret in the repository.

## 0. The package to upload

Upload **0.1.2 or later**. In 0.1.1 the privacy prover downloaded its circuit programs (`.wasm`) from
app.omegavault.tech at run time. Both stores treat a downloaded `.wasm` as remote code, which Manifest V3 and AMO do
not allow, even with a sha256 check. From 0.1.2 the circuit programs ship inside the package and only the proving keys
(data) are downloaded. 0.1.2 also declares the Firefox data category truthfully (`financialAndPaymentInfo`).

Publish the release the usual way (same as extension-v0.1.1):

1. Merge the change, then build on a clean checkout of that commit:

       pnpm install --frozen-lockfile
       pnpm --filter @omega/extension build          # → apps/extension/omega-extension-0.1.2.zip (+ .sha256)
       pnpm package:extension:firefox                # → omega-extension-firefox-0.1.2.zip, then Mozilla's linter: 0 errors

   Expected linter result: 0 errors, 5 warnings, all explained in section 4.
2. Update the public repository and tag the same tree `extension-v0.1.2`, then create the GitHub release with both
   zips and a `SHA256SUMS` file. The build is deterministic, so anyone who builds the tag gets the same zip.
3. Keep the two zips from the release at hand: these are the files you upload below.

The source-archive steps in section 2 were tried on extension-v0.1.1: the archive without `.zkey` files, a fresh
`pnpm install --frozen-lockfile` and `build:firefox` gave exactly the released Firefox zip (sha256 `22c0f36d…1583`).

## 1. Chrome Web Store

Account (once):
1. Go to https://chrome.google.com/webstore/devconsole and sign in with the Google account that will own the listing.
   Use an account for OMEGA, not a personal one; the email cannot be changed later. Add the team as group members
   later if needed.
2. Accept the developer agreement and pay the one-time US$5 registration fee.
3. Turn on 2-Step Verification for that Google account (required before publishing).
4. Account tab: set the publisher name to OMEGA, add and verify the contact email. If asked whether you are a trader
   (EU), answer for OMEGA as a business and fill in the business details; they are shown on the listing.
5. Optional but recommended: verify omegavault.tech in Google Search Console with the same account, then pick it as
   the publisher's official URL (Account tab). The listing then shows "omegavault.tech" as a verified publisher,
   which helps users tell the real OMEGA from copies.

New item:
1. Items, **New item**, upload `omega-extension-0.1.2.zip` from the GitHub release.
2. **Store listing** tab:
   - Description: the block under "Description" in `listing.md`. The name and summary come from the package.
   - Category: Tools. Language: English.
   - Store icon: `store/assets/store-icon-128.png`.
   - Screenshots, in this order: `screenshot-1-home.png`, `screenshot-2-bridge.png`, `screenshot-3-privacy.png`,
     `screenshot-4-vault.png`, `screenshot-5-approval.png`.
   - Small promo tile: `promo-small-440x280.png`. Marquee tile (optional): `marquee-1400x560.png`.
   - Official URL: omegavault.tech (if verified). Homepage URL: https://omegavault.tech.
     Support URL: https://docs.omegavault.tech/user/browser-extension. Mature content: off.
3. **Privacy practices** tab, from `listing.md`:
   - Single purpose description.
   - One justification each for `storage`, `sidePanel`, `alarms`, `scripting` and the host permissions.
   - Remote code: "No, I am not using remote code".
   - Data usage: tick only "Financial and payment information", then the three certifications.
   - Privacy policy URL: https://omegavault.tech/privacy-policy.
4. **Distribution** tab: Public; all regions (or the regions you choose); no payments.
5. **Test instructions** (or "Additional information"): paste the reviewer note from `listing.md`.
6. **Submit for review.** Choose whether it publishes automatically after approval or waits for you
   ("defer publishing"); waiting lets you announce it at a time you pick.

If the item was already submitted earlier with 0.1.1: open that item instead, Package tab, **Upload new package**
with 0.1.2, update the tabs as above, and submit. The review then covers 0.1.2.

Updates later: raise `version` in `apps/extension/package.json`, cut a new release, upload the new zip on the same item.

## 2. Firefox Add-ons (AMO)

Account (once):
1. Sign in at https://addons.mozilla.org/developers/ with a Mozilla account for OMEGA (free). Turn on two-step
   authentication, and accept the Firefox Add-on Distribution Agreement.
2. Profile: display name OMEGA, homepage https://omegavault.tech.

Submit:
1. **Submit a New Add-on**, choose **On this site** (listed on addons.mozilla.org).
2. Upload `omega-extension-firefox-0.1.2.zip` from the GitHub release. Platforms: Firefox for desktop only (the add-on
   needs Firefox 140 or later and is not built for Android).
3. "Do you need to submit source code?": **Yes** (the package is bundled and minified with Vite). Upload a source
   archive made from the public repository at the release tag. Leave out only the proving keys (`.zkey`, 160 MB of
   data the build does not read), so the archive is about 18 MB, under AMO's 200 MB limit:

       git clone https://github.com/OmegavaultRH/omega.git && cd omega
       git archive --format=zip -o omega-extension-source-0.1.2.zip extension-v0.1.2 -- . ':(exclude)apps/web/public/privacy/keys/*.zkey'

4. Describe the add-on, from `listing.md`: name OMEGA, summary (the AMO summary), description, categories Privacy &
   Security and Other, tags, support website https://docs.omegavault.tech/user/browser-extension, license (the
   repository has no license file today, so pick "All Rights Reserved" unless you decide on an open license), privacy policy https://omegavault.tech/privacy-policy (paste the URL, or the policy text if
   the form asks for text). Screenshots: the same five files. Icon: AMO takes it from the package.
5. **Notes to reviewers**: paste the reviewer note from `listing.md`, then this build section:

       Build (deterministic, same bytes as the uploaded zip)
       OS: macOS 15 or later, or Ubuntu 24.04. Tools: Node.js 26.0.0, pnpm 11.17.0 (corepack enable; the version is
       pinned in package.json "packageManager"), unzip. No network access is needed after pnpm install.

       unzip omega-extension-source-0.1.2.zip -d omega && cd omega
       corepack enable
       pnpm install --frozen-lockfile
       pnpm --filter @omega/extension build:firefox
       # output: apps/extension/dist-firefox/ and apps/extension/omega-extension-firefox-0.1.2.zip
       # check: sha256sum apps/extension/omega-extension-firefox-0.1.2.zip  matches the uploaded file
       # per-file list: apps/extension/dist-firefox.SHA256SUMS

       Build script: apps/extension/scripts/build.mjs (Vite, three bundles plus the manifest, fixed zip timestamps).
       The circuit programs in privacy/circuits/ are copied from apps/web/public/privacy/keys/ and checked against
       the sha256 list there; their circuits are in packages/privacy (circom sources).

6. Submit the version. Automated checks run first; a human review can follow before or after it is public.

The add-on id `omega@omegavault.tech` is fixed in the package and becomes permanent with the first signed upload.
Each later upload needs a higher `version`.

## 3. After approval

- Check both public pages: name, images, the privacy policy link, and that the install works on a clean profile.
- Add the listing links to the website and the extension guide on docs.omegavault.tech, next to the GitHub release.
- Keep the GitHub release as the second official download, with its `SHA256SUMS`.

## 4. Review risks and answers

| Risk | What a reviewer may say | Answer / what we did |
| --- | --- | --- |
| Remote code | "Code is loaded from a remote server" (Chrome: Blue Argon; AMO: remote code policy) | Fixed in 0.1.2: all JavaScript and WebAssembly is in the package. Downloaded files are proving and verification keys (data), each checked against a sha256 list inside the package. Point to `src/ui/privacy/circuits.ts` and `e2e/proveSelfTest.mjs`. Do not submit 0.1.1. |
| `'wasm-unsafe-eval'` in the CSP | "Why do you allow WebAssembly evaluation?" | The privacy prover (snarkjs) compiles WebAssembly that ships in the package. JavaScript eval stays blocked (`script-src 'self' 'wasm-unsafe-eval'`, no `'unsafe-eval'`). |
| Broad optional host permission `https://*/*` | "Excessive permissions" (Chrome: Purple Potassium) | It is optional, never granted at install. The extension asks for one origin at a time when the user adds a site, and for app.omegavault.tech and relay.omegavault.tech at the first private action. A wallet cannot know in advance which sites the user will connect. |
| Data disclosure mismatch | "The privacy practices do not match the behaviour" | Chrome and Firefox both declare financial and payment information only, the policy lists every server, and `tests/legal/privacy-policy.test.ts` checks the policy against the CSP and storage keys. The privacy policy must be deployed with the extension section that lists app.omegavault.tech and relay.omegavault.tech. |
| Crypto wallet and token content | Extra scrutiny for financial products; Chrome does not feature crypto items | Chrome bans crypto mining, not wallets; OMEGA does no mining. The listing text makes no price or return claim and does not promote $OMEGA. Be ready for one item: the Rewards screen (More, HoodLock and $OMEGA) has a "Buy $OMEGA" button that opens OMEGA's own swap, and says locked $OMEGA earns a share of Omega's fees, next to the risk note "$OMEGA is a volatile token. Its price can fall to zero. Nothing here promises a return." A reviewer could read that as promoting an investment. If one asks, answer that it is an informational screen with the official address and a look-alike warning, and that every purchase goes through the same checked swap. If a store rejects it, the quick fix is a store build without the Buy button and the fee-share wording, as the Omega Wallet phone store build already does. |
| Impersonation and look-alikes | "Is this the official OMEGA?" | Publisher verified on omegavault.tech (Chrome), same name and mark as the website, source on GitHub, and the extension guide on docs.omegavault.tech links the store pages. |
| Minified code (AMO) | "We need the source" | Source archive and deterministic build steps (section 2). The reviewer gets the same zip hash. |
| AMO linter warnings (5) | Warnings only, no errors | `data_collection_permissions` is newer than Firefox for Android 140 (we do not target Android); two `innerHTML` writes inside React DOM; `Function("")` inside zod's feature probe, in two bundles (blocked by our CSP, zod then falls back). |
| Sign-in or test account | "Cannot test without an account" | None needed: "Explore the demo" on the first screen, or create a wallet with any password. |
| Single purpose (Chrome) | "Too many features" | All features serve one purpose: a wallet that checks a transaction before the user signs it (see the single purpose text). |
| Firefox: "Sign with my other wallet" | Feature differs between browsers | Firefox has no `externally_connectable`, so that one option is not offered in Firefox; the built-in wallet signs instead. |

## 5. Before each submission

- [ ] Release build, not `--dev`: `dist/manifest.json` has no `localhost` or `127.0.0.1`, no `host_permissions`,
      `scripting` only under `optional_permissions`.
- [ ] Two clean builds give the same zip hash; the hash matches the GitHub release `SHA256SUMS`.
- [ ] `pnpm exec tsc -p apps/extension --noEmit` and `pnpm exec vitest run apps/extension tests/legal` pass.
- [ ] `node apps/extension/e2e/proveSelfTest.mjs` passes (proof made, no `.wasm` from the network).
- [ ] `pnpm package:extension:firefox`: 0 errors.
- [ ] Store images regenerated from this version: `node apps/extension/scripts/store-shots.mjs`, then look at them.
- [ ] https://omegavault.tech/privacy-policy is deployed with the current extension section.
