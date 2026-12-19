/**
 * The circuit programs (`<circuit>.<hash>.wasm`, the witness calculators) ship inside the extension under
 * /privacy/circuits/ (copied at build time by scripts/build.mjs from the same files the web app publishes). The prover
 * worker reads them from the package, never from the network: the extension runs no code that is not in its own
 * files. Proving keys (.zkey) and verification keys (.vkey.json) are data and are still downloaded, and every file,
 * bundled or downloaded, is checked against the sha256 in the pinned key list before it is used.
 */
export const CIRCUIT_WASM_FILE = /^[a-z_]{3,40}\.[0-9a-f]{16}\.wasm$/;
export const BUNDLED_CIRCUITS_DIR = '/privacy/circuits/';

/**
 * A fetch for the prover worker: a circuit .wasm under `keysBase` is read from the package; any other .wasm URL is
 * refused (never downloaded); everything else (keys, which are data) goes out as usual.
 */
export function bundledCircuitFetch(keysBase: string, fetchFn: typeof fetch = fetch): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    const s = String(url);
    const file = keysBase && s.startsWith(keysBase) ? s.slice(keysBase.length) : '';
    if (CIRCUIT_WASM_FILE.test(file)) return fetchFn(`${BUNDLED_CIRCUITS_DIR}${file}`, { credentials: 'omit' });
    if (/\.wasm$/i.test(new URL(s, 'https://x.invalid/').pathname)) return new Response(null, { status: 404, statusText: 'not bundled' });
    return fetchFn(url, init);
  }) as typeof fetch;
}
