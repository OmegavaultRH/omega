/**
 * Content-Security-Policy for extension pages (manifest `content_security_policy.extension_pages`), used by
 * scripts/build.mjs. connect-src lists every host the extension UI reads from:
 *  - Robinhood Chain RPCs, plus the Ethereum / Sepolia RPCs the canonical bridge reads (deposit and claim status), and the
 *    Base RPCs (public endpoint and the dedicated provider host, below);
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
/**
 * Base (8453): the public endpoint (packages/chain BASE_MAINNET.rpcUrls) and the dedicated provider host, the same two
 * the web app allows (apps/web/csp.config.ts BASE_RPCS, BASE_RPC_PROVIDERS). A provider URL carries its key in the path:
 * it is passed at build time (OMEGA_EXT_BASE_RPC_URL or VITE_OMEGA_BASE_RPC_URL, from the environment or a local .env
 * file that is never committed), checked by baseRpcOverride, and used for Base reads and the wallet's Base requests.
 */
export const EXTENSION_BASE_RPCS = ['https://mainnet.base.org'];
export const EXTENSION_BASE_RPC_PROVIDERS = ['https://base-mainnet.g.alchemy.com'];
export const EXTENSION_RPCS = ['https://rpc.mainnet.chain.robinhood.com', 'https://rpc.testnet.chain.robinhood.com', 'https://ethereum-rpc.publicnode.com', 'https://ethereum-sepolia-rpc.publicnode.com', ...EXTENSION_BASE_RPCS, ...EXTENSION_BASE_RPC_PROVIDERS];

/** A build-time Base RPC URL, kept only when it is https on an allowed provider host; anything else is dropped. */
export function baseRpcOverride(url: unknown): string | undefined {
  if (typeof url !== 'string' || !url.trim()) return undefined;
  try {
    const u = new URL(url.trim());
    return u.protocol === 'https:' && !u.username && !u.password && EXTENSION_BASE_RPC_PROVIDERS.includes(u.origin) ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}
/**
 * The next networks' public RPCs (Arbitrum One, OP Mainnet; Ethereum's is in EXTENSION_RPCS). Added by the build only
 * where the extension offers that network: dev and e2e builds, and release builds once the network's Omega core is
 * deployed (its deployment record exists; scripts/build.mjs).
 */
export const EXTENSION_NEXT_RPCS: Readonly<Record<number, string>> = { 42161: 'https://arb1.arbitrum.io', 10: 'https://mainnet.optimism.io', 130: 'https://mainnet.unichain.org' };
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
export function extensionPagesCsp(devOrigins: readonly string[] = [], opts: { walletConnect?: boolean; privacy?: boolean; nextRpcs?: readonly string[] } = {}): string {
  return `script-src 'self'${opts.privacy ? " 'wasm-unsafe-eval'" : ''}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; img-src 'self' data:; connect-src 'self' ${[...EXTENSION_RPCS, ...(opts.nextRpcs ?? []), ...EXTENSION_PARTNER_APIS, ...EXTENSION_OMEGA_API, ...(opts.privacy ? PRIVACY_SERVICE_ORIGINS : []), ...(opts.walletConnect ? WALLETCONNECT_HOSTS : []), ...devOrigins].join(' ')}`;
}
