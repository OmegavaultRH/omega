/**
 * Store build switch (Chrome Web Store, Firefox Add-ons). The extension is one build for the stores and the GitHub
 * release, so this is on for every build: the wallet shows the official $OMEGA (address, explorer link, look-alike
 * warning) but no buy button, no launchpad link and no fee-share or weekly-reward wording, so store reviewers do not
 * read the extension as promoting an investment. Same rule as the phone app (apps/mobile/src/lib/storeBuild.ts).
 */
export const STORE_BUILD_HIDES_TOKEN_PROMOTION = true;
