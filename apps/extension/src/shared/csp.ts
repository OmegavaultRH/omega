/**
 * Content-Security-Policy for extension pages (manifest `content_security_policy.extension_pages`), used by
 * scripts/build.mjs. connect-src lists every host the extension UI reads from:
 *  - Robinhood Chain RPCs, plus the Ethereum / Sepolia RPCs the canonical bridge reads (deposit and claim status);
 *  - keyless partner bridge APIs for the route comparison (Across, Relay). Quotes and status only; signing is handed
 *    off to the web app;
 *  - the Omega API, only for creator token pictures (`GET /v1/token-logo/:chain/:address`): the request carries the
 *    token's contract address, never a wallet address, and no cookies (`credentials: 'omit'`). The server re-encodes
 *    the picture; the page shows it from a data: URL.
 * img-src: `'self'` (verified token logos ship inside the extension under /token-logos/) and `data:` (creator
 * pictures fetched as above, generated SVGs). No other image host is allowed.
 * Privacy pools (`privacy` option, set by every build): `'wasm-unsafe-eval'` in script-src, so the PLONK prover can compile
 * WebAssembly: the curve code bundled with snarkjs and the circuit wasm, which is used only when its sha256 matches
 * the pin. It allows WebAssembly compilation only; JavaScript eval and inline scripts stay blocked. connect-src adds the Omega web app (the published proving keys,
 * each file checked against the sha256 pinned at build time) and the Omega relayer (relayer quotes, relayed
 * withdrawals and the ASP approved set).
 * Plain TypeScript (no parameter properties, enums or namespaces) so Node can load it with type stripping.
 */
export const EXTENSION_RPCS = ['https://rpc.mainnet.chain.robinhood.com', 'https://rpc.testnet.chain.robinhood.com', 'https://ethereum-rpc.publicnode.com', 'https://ethereum-sepolia-rpc.publicnode.com'];
export const EXTENSION_PARTNER_APIS = ['https://app.across.to', 'https://api.relay.link'];
/** Omega's own API (creator token pictures). Dev/e2e builds may add a local stand-in through `devOrigins`. */
export const EXTENSION_OMEGA_API = ['https://api.omegavault.tech'];
/**
 * WalletConnect v2 (only in builds with a project id): the relay socket and the Verify API that tells whether a
 * request really came from the site the app claims. Telemetry (pulse) is switched off and stays blocked.
 */
export const WALLETCONNECT_HOSTS = ['wss://relay.walletconnect.org', 'wss://relay.walletconnect.com', 'https://verify.walletconnect.org', 'https://verify.walletconnect.com'];

/** Privacy pools: the published proving keys (web app) and the relayer / ASP. */
export const PRIVACY_SERVICE_ORIGINS = ['https://app.omegavault.tech', 'https://relay.omegavault.tech'];

/**
 * `devOrigins`: dev builds only (local anvil for the built-in wallet, the e2e WalletConnect relay, a local Omega API). Release builds pass
 * none. `walletConnect`: add WALLETCONNECT_HOSTS (a project id was supplied at build time).
 */
export function extensionPagesCsp(devOrigins: readonly string[] = [], opts: { walletConnect?: boolean; privacy?: boolean } = {}): string {
  return `script-src 'self'${opts.privacy ? " 'wasm-unsafe-eval'" : ''}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; img-src 'self' data:; connect-src 'self' ${[...EXTENSION_RPCS, ...EXTENSION_PARTNER_APIS, ...EXTENSION_OMEGA_API, ...(opts.privacy ? PRIVACY_SERVICE_ORIGINS : []), ...(opts.walletConnect ? WALLETCONNECT_HOSTS : []), ...devOrigins].join(' ')}`;
}
