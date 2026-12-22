import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Content-Security-Policy for built pages, delivered as a meta tag; the host adds the same policy as a response header.
 * Production builds connect only to the public Robinhood Chain RPCs, the parent-chain RPCs of the canonical bridge, the
 * Base RPC (Base is live in the web app, docs/multichain), the keyless partner APIs (PARTNER_APIS), VITE_API_ORIGIN when set, and the WalletConnect hosts when VITE_REOWN_PROJECT_ID
 * is set.
 * Local endpoints (anvil :8545, the Omega API :3500) are allowed only in non-production modes
 * (`vite build --mode devnet`, used by the E2E suite) — threat model G-W2.
 * frame-ancestors, X-Frame-Options, HSTS, X-Content-Type-Options and Permissions-Policy cannot be set from a
 * meta tag (browsers ignore frame-ancestors there); they come from host response headers (G-W1; infra/vercel/omega-app/vercel.json).
 */
/**
 * RPCs of the other networks the web app offers (docs/multichain): Base, live since the Base deployment (2026-12-21).
 * The same endpoint as packages/chain/src/chains.ts BASE_MAINNET.rpcUrls; change both together.
 */
export const BASE_RPCS = ['https://mainnet.base.org'] as const;
/**
 * The dedicated Base RPC provider. The deploy script passes its full URL (with the key) as VITE_OMEGA_BASE_RPC_URL from
 * a file outside the repository (~/.config/omega/base-rpc.url); the key is never committed. Reads use it when set and
 * fall back to BASE_RPCS otherwise. Wallets are never given this URL (they get BASE_RPCS).
 */
export const BASE_RPC_PROVIDERS = ['https://base-mainnet.g.alchemy.com'] as const;
/** Robinhood Chain RPCs, Ethereum / Sepolia read-only RPCs for the canonical bridge (deposit and claim status), and Base. */
export const PUBLIC_RPCS = ['https://rpc.mainnet.chain.robinhood.com', 'https://rpc.testnet.chain.robinhood.com', 'https://ethereum-rpc.publicnode.com', 'https://ethereum-sepolia-rpc.publicnode.com', ...BASE_RPCS, ...BASE_RPC_PROVIDERS] as const;
/**
 * Keyless partner APIs (read-only quotes and fill status): Across, Relay (bridges); KyberSwap, ParaSwap (swap price
 * comparison, quotes only); Blockscout (approval history for the Security page, hints only: amounts are re-read on-chain). docs/research/providers-4663.md.
 */
/** Token logos in the lock form, as hoodlock.tech resolves them (HoodLock's own copies, Dexscreener, Robinhood). */
export const TOKEN_LOGO_HOSTS = ['https://hoodlock.tech', 'https://cdn.dexscreener.com', 'https://dd.dexscreener.com', 'https://cdn.robinhood.com'] as const;
export const PARTNER_APIS = ['https://app.across.to', 'https://api.relay.link', 'https://aggregator-api.kyberswap.com', 'https://api.paraswap.io', 'https://hoodlock.tech', 'https://robinhoodchain.blockscout.com'] as const;
/** WalletConnect / Reown hosts, allowed only when VITE_REOWN_PROJECT_ID is set. */
export const WALLETCONNECT_CONNECT = ['wss://relay.walletconnect.org', 'wss://relay.walletconnect.com', 'https://rpc.walletconnect.org', 'https://rpc.walletconnect.com', 'https://pulse.walletconnect.org', 'https://api.web3modal.org', 'https://keys.walletconnect.org', 'https://verify.walletconnect.org', 'https://verify.walletconnect.com'] as const;
export const WALLETCONNECT_FRAMES = ['https://verify.walletconnect.org', 'https://verify.walletconnect.com'] as const;
/** Token logos in the bridge token picker (from Relay's token list). Images only; nothing is fetched as code. */
export const BRIDGE_LOGO_HOSTS = ['https://coin-images.coingecko.com', 'https://assets.coingecko.com', 'https://assets.relay.link'] as const;
export const WALLETCONNECT_IMAGES = ['https://api.web3modal.org', 'https://imagedelivery.net'] as const;
export const WALLETCONNECT_FONTS = ['https://fonts.reown.com'] as const;
/**
 * Public RPCs of the next networks (docs/multichain/next-chains.md: Arbitrum One, OP Mainnet; Ethereum's is in
 * PUBLIC_RPCS already). Their capability cells are `local`, so only non-production builds connect to them; the
 * production policy and the host header do not list them.
 */
export const NEXT_NETWORK_RPCS = ['https://arb1.arbitrum.io', 'https://mainnet.optimism.io', 'https://mainnet.unichain.org'] as const;
/** The next networks' RPCs by chain id (Ethereum's is in PUBLIC_RPCS already). */
export const NEXT_NETWORK_RPC_BY_CHAIN: Readonly<Record<number, string>> = { 42161: 'https://arb1.arbitrum.io', 10: 'https://mainnet.optimism.io', 130: 'https://mainnet.unichain.org' };
/**
 * Next networks whose remote-chain core is deployed: their deployment record is in the repository
 * (contracts/deployments/<chainId>/omega.json, from /admin/deploy). Their capability cells are `live` then
 * (@omega/domain networks.ts), so production builds connect to their RPCs. Read at build time only (node).
 */
export function deployedNextNetworks(root: string = fileURLToPath(new URL('../..', import.meta.url))): number[] {
  return Object.keys(NEXT_NETWORK_RPC_BY_CHAIN).map(Number).filter((id) => existsSync(path.join(root, 'contracts/deployments', String(id), 'omega.json')));
}
/** RPC origins of the next networks a production build connects to (deployed ones only). */
export function productionNextNetworkRpcs(deployed: readonly number[] = deployedNextNetworks()): string[] {
  return deployed.map((id) => NEXT_NETWORK_RPC_BY_CHAIN[id]).filter((u): u is string => !!u);
}

/** anvil :8545, the Omega API :3500, and the devnet privacy services: relayer :3502, prover + ASP stand-in :3503. */
export const LOCAL_ORIGINS = ['http://127.0.0.1:8545', 'http://localhost:8545', 'http://127.0.0.1:3500', 'http://localhost:3500', 'http://127.0.0.1:3502', 'http://localhost:3502', 'http://127.0.0.1:3503', 'http://localhost:3503'] as const;

/** The Omega API the production app talks to by default (state/settings.ts apiBaseUrl default). */
export const DEFAULT_API_ORIGIN = 'https://api.omegavault.tech';

/**
 * API origin for connect-src: VITE_API_ORIGIN, else the origin of VITE_API_BASE_URL, else (production) the default API.
 * Before this, a production build without VITE_API_ORIGIN blocked its own default API, so /transparency and /rewards
 * could never load live data (RT-WEB-07, found on app.omegavault.tech 2026-12-15).
 */
export function apiOriginFor(mode: string, env: { VITE_API_ORIGIN?: string | undefined; VITE_API_BASE_URL?: string | undefined }): string | undefined {
  if (env.VITE_API_ORIGIN) return env.VITE_API_ORIGIN;
  if (env.VITE_API_BASE_URL) {
    try {
      return new URL(env.VITE_API_BASE_URL).origin;
    } catch {
      return undefined;
    }
  }
  return mode === 'production' ? DEFAULT_API_ORIGIN : undefined;
}

export function allowsLocalEndpoints(mode: string): boolean {
  return mode !== 'production';
}

/**
 * Static hosts of the trusted-setup ceremony files and the coordinator's optional upload endpoint
 * (VITE_CEREMONY_ORIGINS, comma-separated). https only in production; http://127.0.0.1 / localhost also in other modes
 * (E2E). Read by /ceremony too, so the page can explain a blocked host before the browser blocks it.
 */
export function ceremonyOrigins(mode: string, raw: string | undefined): string[] {
  const local = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i;
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(s) || (allowsLocalEndpoints(mode) && local.test(s)));
}

/** Default privacy relayer + ASP (apps/web/src/privacy/config.ts DEFAULT_PRIVACY_RELAYER_URL). */
export const DEFAULT_PRIVACY_RELAYER_ORIGIN = 'https://relay.omegavault.tech';
/**
 * The Base (8453) relayer + ASP instance (docs/multichain/base-vaults-privacy.md). Always allowed in production, so the
 * host header (vercel.json) is ready before the founder sets VITE_PRIVACY_RELAYER_URL_8453; the app calls it only
 * when that variable is set.
 */
export const DEFAULT_BASE_PRIVACY_RELAYER_ORIGIN = 'https://relay-base.omegavault.tech';

type PrivacyEnv = { VITE_PRIVACY_RELAYER_URL?: string | undefined; VITE_PRIVACY_ASP_URL?: string | undefined; VITE_PRIVACY_RELAYER_URL_8453?: string | undefined; VITE_PRIVACY_ASP_URL_8453?: string | undefined } & Partial<Record<`VITE_PRIVACY_${'RELAYER' | 'ASP'}_URL_${42161 | 10 | 130 | 1}`, string | undefined>>;
/** The next networks' privacy relayer + ASP instances: no default; allowed only when the build sets their URL. */
const NEXT_PRIVACY_CHAINS = [42161, 10, 130, 1] as const;

/**
 * Origins of the privacy relayers and ASPs the app calls: Robinhood Chain (VITE_PRIVACY_RELAYER_URL,
 * VITE_PRIVACY_ASP_URL; default the Omega relay) and Base (VITE_PRIVACY_RELAYER_URL_8453, VITE_PRIVACY_ASP_URL_8453;
 * default the Omega Base relay). "off"/"none" = none. https only; http://127.0.0.1 / localhost also outside production (E2E).
 */
export function privacyServiceOrigins(mode: string, env: PrivacyEnv): string[] {
  const out: string[] = [];
  const relay = (env.VITE_PRIVACY_RELAYER_URL ?? DEFAULT_PRIVACY_RELAYER_ORIGIN).trim();
  const baseRelay = (env.VITE_PRIVACY_RELAYER_URL_8453 ?? DEFAULT_BASE_PRIVACY_RELAYER_ORIGIN).trim();
  const next = NEXT_PRIVACY_CHAINS.flatMap((id) => {
    const r = (env[`VITE_PRIVACY_RELAYER_URL_${id}`] ?? '').trim();
    return r ? [r, (env[`VITE_PRIVACY_ASP_URL_${id}`] ?? r).trim()] : [];
  });
  for (const raw of [relay, (env.VITE_PRIVACY_ASP_URL ?? relay).trim(), baseRelay, (env.VITE_PRIVACY_ASP_URL_8453 ?? baseRelay).trim(), ...next]) {
    if (!raw || /^(off|none)$/i.test(raw)) continue;
    let o: string;
    try {
      o = new URL(raw).origin;
    } catch {
      continue;
    }
    if ((/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o) || (allowsLocalEndpoints(mode) && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(o))) && !out.includes(o)) out.push(o);
  }
  return out;
}

export function buildCsp(mode: string, apiOrigin?: string, opts: { walletConnect?: boolean; ceremony?: readonly string[]; nextNetworkRpcs?: readonly string[] } = {}): string {
  const wc = !!opts.walletConnect;
  const connect: string[] = ["'self'", ...PUBLIC_RPCS, ...PARTNER_APIS, ...(wc ? WALLETCONNECT_CONNECT : [])];
  if (apiOrigin && /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(apiOrigin)) connect.push(apiOrigin);
  for (const o of opts.ceremony ?? []) if (!connect.includes(o)) connect.push(o);
  if (allowsLocalEndpoints(mode)) connect.push(...NEXT_NETWORK_RPCS, ...LOCAL_ORIGINS);
  else for (const u of opts.nextNetworkRpcs ?? productionNextNetworkRpcs()) if (!connect.includes(u)) connect.push(u);
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: ${TOKEN_LOGO_HOSTS.join(' ')} ${BRIDGE_LOGO_HOSTS.join(' ')}${wc ? ' blob: ' + WALLETCONNECT_IMAGES.join(' ') : ''}`,
    `font-src 'self'${wc ? ' ' + WALLETCONNECT_FONTS.join(' ') : ''}`,
    ...(wc ? [`frame-src ${WALLETCONNECT_FRAMES.join(' ')}`] : []),
    "worker-src 'self'",
    `connect-src ${connect.join(' ')}`,
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
  ].join('; ');
}

/**
 * The same policy as a host response header (infra/vercel/omega-app/vercel.json), for a site that holds a wallet:
 *  - everything buildCsp allows, nothing more (script-src 'self': no inline or eval'd script; the only inline-looking
 *    script, the theme boot, is the same-origin file /boot.js);
 *  - frame-ancestors 'none' (only a header can set it; a meta tag cannot);
 *  - 'wasm-unsafe-eval': the zero-knowledge prover and ceremony WORKERS compile WebAssembly (snarkjs/ffjavascript). A
 *    worker gets its policy from its own response header, not from the page's meta tag, so this header is what applies
 *    to them. It allows compiling WebAssembly only; it does not allow eval() or new Function().
 * The meta tag stays in index.html too; browsers enforce both, so the page itself still runs without WebAssembly.
 * src/lib/csp.test.ts checks vercel.json carries exactly hostCsp('production'). When VITE_REOWN_PROJECT_ID is set for
 * production, regenerate the header with `walletConnect: true`.
 */
export function hostCsp(mode: string, apiOrigin?: string, opts: { walletConnect?: boolean; ceremony?: readonly string[]; nextNetworkRpcs?: readonly string[] } = {}): string {
  return buildCsp(mode, apiOrigin, opts)
    .replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'")
    .concat("; frame-ancestors 'none'");
}

/** The production host header: default API origin and the default privacy relay; WalletConnect hosts when the env has a project id. */
export function productionHostCsp(env: { VITE_API_ORIGIN?: string; VITE_API_BASE_URL?: string; VITE_CEREMONY_ORIGINS?: string; VITE_REOWN_PROJECT_ID?: string } & PrivacyEnv = {}): string {
  const walletConnect = /^[0-9a-f]{32}$/i.test((env.VITE_REOWN_PROJECT_ID ?? '').trim());
  return hostCsp('production', apiOriginFor('production', env), { walletConnect, ceremony: [...ceremonyOrigins('production', env.VITE_CEREMONY_ORIGINS), ...privacyServiceOrigins('production', env)] });
}
