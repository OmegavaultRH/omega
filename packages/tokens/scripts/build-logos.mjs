#!/usr/bin/env node
/**
 * Builds the verified token logos and src/manifest.generated.ts from sources.json.
 *
 *   node scripts/build-logos.mjs --dl <empty-or-existing download dir>
 *
 * For every token in sources.json:
 *  1. Find it BY ADDRESS in the source list (Uniswap default token list, or the official Robinhood assets API for
 *     stock tokens, cross-checked against the Uniswap list). A symbol/name match alone never counts.
 *  2. Check it on chain by address: contract code exists, symbol() and decimals() match (native ETH: chain id only).
 *  3. Download the logo (https only), refuse anything that is not PNG/JPEG/WebP/GIF by magic bytes (no SVG),
 *     re-encode to a 128×128 PNG without metadata (src/normalize.ts), and store it as logos/<sha256 prefix>.png.
 *  4. Record source URL, list, licence note, the sha256 of the original download and of the stored file, and the
 *     dHash used by the anti-impersonation check.
 * logo "launchpad" (a token's own launch, e.g. $LOCK on Pons v1): the factory's launch record must exist with the
 * pinned deployer, an optional issuer contract must name the same deployer, the token's on-chain logo() must equal the
 * pinned ipfs:// URI, and the downloaded bytes must hash to that CID (CIDv1 raw, sha2-256), so no gateway can swap it.
 * Pons v3 launches are checked through the pinned launch transaction instead: it succeeded, was sent by the pinned
 * deployer, and the v3 factory emitted TokenLaunchedInstant for this token in it.
 * Downloads are kept in --dl (untrusted data, outside the repo). Nothing here signs or sends a transaction.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { createPublicClient, http, parseAbi, getAddress } from 'viem';
import { normalizeLogo } from '../src/normalize.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const dl = arg('--dl');
if (!dl) throw new Error('usage: build-logos.mjs --dl <download dir outside the repo>');
mkdirSync(dl, { recursive: true });

const RPC = { 4663: 'https://rpc.mainnet.chain.robinhood.com', 1: 'https://ethereum-rpc.publicnode.com' };
const LAUNCHPAD = parseAbi([
  'function getLaunchedToken(address token) view returns ((address token, address deployer, address pairedToken, address positionManager, uint256 positionId, uint256 dexId, uint256 launchConfigId, uint256 restrictionsEndBlock, uint256 supply, bool isToken0, uint24 poolFee, bool exists, uint256 initialBuyAmount))',
  'function logo() view returns (string)',
  'function admin() view returns (address)',
]);
const ERC20 = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)', 'function name() view returns (string)']);
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const today = new Date().toISOString().slice(0, 10);

const src = JSON.parse(readFileSync(join(root, 'sources.json'), 'utf8'));

async function fetchBytes(url, { max = 4 * 1024 * 1024 } = {}) {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error(`refusing non-https ${url}`);
  const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30_000), headers: { 'user-agent': 'omega-token-logos/1 (+build script)', accept: 'image/png,image/jpeg,image/webp,image/gif,application/json' } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const b = Buffer.from(await res.arrayBuffer());
  if (b.length > max) throw new Error(`${url}: ${b.length} bytes is too large`);
  return { bytes: b, finalUrl: res.url };
}

async function loadList(name, url) {
  const file = join(dl, `${name}.json`);
  const { bytes } = existsSync(file) && process.argv.includes('--cached') ? { bytes: readFileSync(file) } : await fetchBytes(url, { max: 32 * 1024 * 1024 });
  writeFileSync(file, bytes);
  return { json: JSON.parse(bytes.toString('utf8')), sha256: sha256(bytes) };
}

const uni = await loadList('uniswap', src.lists.uniswap);
const rh = await loadList('robinhood', src.lists.robinhood);
const uniVersion = `${uni.json.version.major}.${uni.json.version.minor}.${uni.json.version.patch}`;
const uniFind = (chainId, address) => uni.json.tokens.find((t) => t.chainId === chainId && t.address.toLowerCase() === address);
const rhFind = (address) => rh.json.assets.find((a) => a.deployments.some((d) => d.chainId === 4663 && d.contractAddress.toLowerCase() === address));

const clients = Object.fromEntries(Object.entries(RPC).map(([c, url]) => [c, createPublicClient({ transport: http(url, { retryCount: 3, retryDelay: 800 }) })]));

/** Resolve where a token's logo comes from. Returns { url, via, publisher, license }. */
function logoSource(t) {
  if (t.logo === 'eth') return { url: src.sharedLogos.eth.url, via: 'ethereum.org', publisher: src.sharedLogos.eth.publisher, license: src.sharedLogos.eth.license };
  if (t.logo === 'weth' || t.logo === 'usdg') {
    const s = src.sharedLogos[t.logo];
    const e = uniFind(s.chainId, s.address);
    if (!e?.logoURI) throw new Error(`${t.symbol}: shared logo ${t.logo} missing from the Uniswap list`);
    return { url: e.logoURI, via: `Uniswap Labs Default token list v${uniVersion} (entry ${s.chainId}:${s.address})`, publisher: hostOf(e.logoURI), license: licenseFor(e.logoURI) };
  }
  if (t.logo === 'uniswap') {
    const e = uniFind(t.chainId, t.address);
    if (!e?.logoURI) throw new Error(`${t.symbol}: no Uniswap list logo for ${t.chainId}:${t.address}`);
    return { url: e.logoURI, via: `Uniswap Labs Default token list v${uniVersion}`, publisher: hostOf(e.logoURI), license: licenseFor(e.logoURI) };
  }
  if (t.logo === 'robinhood') {
    const a = rhFind(t.address);
    if (!a) throw new Error(`${t.symbol}: not in the Robinhood assets API`);
    const u = new URL(a.logoUrl);
    if (u.hostname !== 'cdn.robinhood.com' || !u.pathname.toLowerCase().endsWith(`/${t.address}.png`)) throw new Error(`${t.symbol}: unexpected Robinhood logo URL ${a.logoUrl}`);
    return { url: a.logoUrl, via: 'Robinhood assets API (official, api.robinhood.com/rhj/assets)', publisher: 'Robinhood (issuer of Robinhood stock tokens)', license: 'Official Robinhood token logo; the company mark belongs to its owner. Used unmodified (resized) to identify the token only.' };
  }
  if (t.logo === 'launchpad') {
    if (!t.launchpadChecked) throw new Error(`${t.symbol}: launchpad record not checked`);
    const cid = t.launchpad.logoUri.replace(/^ipfs:\/\//, '');
    return { url: `${src.ipfsGateway.replace(/\/?$/, '/')}${cid}`, via: `Creator logo set on chain at launch (${t.launchpad.id} factory ${t.launchpad.factory}, token logo() = ${t.launchpad.logoUri}); bytes match the CID`, publisher: `Token deployer ${t.launchpad.deployer}${t.launchpad.issuerCheck ? ` (${t.launchpad.issuerCheck.note})` : ''}`, license: 'Logo chosen by the token issuer and stored by them on chain at launch; the mark belongs to the issuer. Used unmodified (resized) to identify the token only.', cid };
  }
  throw new Error(`unknown logo kind ${t.logo}`);
}

/** sha2-256 digest inside a CIDv1 (base32 'b…', raw or dag-pb codec), or null. */
function cidDigest(cid) {
  if (!/^b[a-z2-7]+$/.test(cid)) return null;
  const A = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0, val = 0;
  const out = [];
  for (const ch of cid.slice(1)) {
    val = (val << 5) | A.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((val >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const b = Buffer.from(out);
  // version 1, codec raw (0x55), multihash sha2-256 (0x12) length 32.
  if (b[0] !== 0x01 || b[1] !== 0x55 || b[2] !== 0x12 || b[3] !== 0x20 || b.length !== 36) return null;
  return b.subarray(4).toString('hex');
}

/** Check a launchpad token's launch record and its on-chain logo against the pinned values in sources.json. */
const PONS_V3_LAUNCHED = '0x842c5bda41';
async function checkLaunchpad(t, c, block) {
  const lp = t.launchpad;
  if (lp.id === 'pons-v3') {
    const r = await c.getTransactionReceipt({ hash: lp.launchTx });
    if (r.status !== 'success' || r.blockNumber > block) throw new Error(`${t.symbol}: launch tx ${lp.launchTx} not final`);
    if (r.from.toLowerCase() !== lp.deployer.toLowerCase()) throw new Error(`${t.symbol}: launch tx sent by ${r.from}, not ${lp.deployer}`);
    const word = t.address.slice(2).padStart(64, '0');
    const hit = r.logs.some((l) => l.address.toLowerCase() === lp.factory.toLowerCase() && l.topics[0].startsWith(PONS_V3_LAUNCHED) && (l.topics.some((x) => x.slice(2) === word) || l.data.slice(2).includes(word)));
    if (!hit) throw new Error(`${t.symbol}: no TokenLaunchedInstant for it from ${lp.factory} in ${lp.launchTx}`);
  } else {
  const rec = await c.readContract({ address: lp.factory, abi: LAUNCHPAD, functionName: 'getLaunchedToken', args: [getAddress(t.address)], blockNumber: block });
  if (!rec.exists || rec.token.toLowerCase() !== t.address) throw new Error(`${t.symbol}: not a launch of ${lp.factory}`);
  if (rec.deployer.toLowerCase() !== lp.deployer.toLowerCase()) throw new Error(`${t.symbol}: deployer ${rec.deployer} != pinned ${lp.deployer}`);
  if (lp.issuerCheck) {
    const who = await c.readContract({ address: lp.issuerCheck.contract, abi: LAUNCHPAD, functionName: lp.issuerCheck.function, blockNumber: block });
    if (who.toLowerCase() !== lp.deployer.toLowerCase()) throw new Error(`${t.symbol}: ${lp.issuerCheck.contract}.${lp.issuerCheck.function}() is ${who}, not the deployer`);
  }
  }
  const uri = await c.readContract({ address: t.address, abi: LAUNCHPAD, functionName: 'logo', blockNumber: block });
  if (uri !== lp.logoUri) throw new Error(`${t.symbol}: on-chain logo() ${JSON.stringify(uri)} != pinned ${lp.logoUri}`);
  if (!cidDigest(uri.replace(/^ipfs:\/\//, ''))) throw new Error(`${t.symbol}: logo URI is not a CIDv1 raw sha2-256 (${uri})`);
  t.launchpadChecked = true;
}
function hostOf(u) {
  return new URL(u).hostname;
}
function licenseFor(u) {
  const h = hostOf(u);
  if (h === 'raw.githubusercontent.com' && u.includes('/trustwallet/assets/')) return 'Trust Wallet assets repository (logo as listed in the Uniswap default token list); the mark belongs to the token issuer. Used to identify the token only.';
  if (/coingecko\.com$/.test(h)) return 'Served by CoinGecko as listed in the Uniswap default token list; the mark belongs to the token issuer. Used to identify the token only.';
  return 'Listed in the Uniswap default token list; the mark belongs to the token issuer. Used to identify the token only.';
}

const blocks = {};
async function blockOf(chainId) {
  blocks[chainId] ??= await clients[chainId].getBlockNumber();
  return blocks[chainId];
}

const out = [];
const downloaded = new Map();
for (const t0 of src.tokens) {
  const t = { ...t0, address: t0.address.toLowerCase() };
  const c = clients[t.chainId];
  const block = await blockOf(t.chainId);
  const onChain = { chainId: t.chainId, block: block.toString(), date: today };
  if (t.address === 'native') {
    const id = await c.getChainId();
    if (id !== t.chainId) throw new Error(`RPC for ${t.chainId} answered chain ${id}`);
  } else {
    const code = await c.getCode({ address: getAddress(t.address), blockNumber: block });
    if (!code || code === '0x') throw new Error(`${t.symbol}: no code at ${t.chainId}:${t.address}`);
    const [sym, dec, nm] = await Promise.all([
      c.readContract({ address: t.address, abi: ERC20, functionName: 'symbol', blockNumber: block }),
      c.readContract({ address: t.address, abi: ERC20, functionName: 'decimals', blockNumber: block }),
      c.readContract({ address: t.address, abi: ERC20, functionName: 'name', blockNumber: block }).catch(() => null),
    ]);
    if (sym !== t.symbol) throw new Error(`${t.symbol}: on-chain symbol is ${JSON.stringify(sym)} at ${t.chainId}:${t.address}`);
    if (t.decimals !== undefined && Number(dec) !== t.decimals) throw new Error(`${t.symbol}: on-chain decimals ${dec} != ${t.decimals}`);
    t.decimals = Number(dec);
    onChain.symbol = sym;
    onChain.name = nm;
    onChain.codeBytes = (code.length - 2) / 2;
    if (t.logo === 'launchpad') await checkLaunchpad(t, c, block);
  }
  if (t.list === 'uniswap' || t.list === 'robinhood') {
    // Cross-check: every listed token must be in the Uniswap default list under the same address and symbol.
    const e = uniFind(t.chainId, t.address);
    if (!e || e.symbol !== t.symbol) throw new Error(`${t.symbol}: not in the Uniswap list as ${t.chainId}:${t.address}`);
    if (t.decimals !== e.decimals) throw new Error(`${t.symbol}: Uniswap list decimals ${e.decimals} != chain ${t.decimals}`);
    if (!t.name) t.name = e.name;
  }
  if (t.list === 'robinhood') {
    const a = rhFind(t.address);
    if (a.tokenSymbol !== t.symbol) throw new Error(`${t.symbol}: Robinhood API symbol ${a.tokenSymbol}`);
    t.name = a.tokenName.replace(/\s*•\s*Robinhood Token$/, '');
  }
  const s = logoSource(t);
  let d = downloaded.get(s.url);
  if (!d) {
    const fileKey = sha256(Buffer.from(s.url)).slice(0, 16);
    const raw = join(dl, `logo-${fileKey}`);
    const { bytes, finalUrl } = existsSync(raw) && process.argv.includes('--cached') ? { bytes: readFileSync(raw), finalUrl: s.url } : await fetchBytes(s.url);
    writeFileSync(raw, bytes);
    if (s.cid && sha256(bytes) !== cidDigest(s.cid)) throw new Error(`${t.symbol}: downloaded logo does not match its CID ${s.cid}`);
    const n = await normalizeLogo(sharp, bytes);
    d = { bytes, finalUrl, n };
    downloaded.set(s.url, d);
  }
  // Content-addressed: tokens that share a logo (ETH on both chains, all Robinhood stock tokens) share one file.
  const rel = `${sha256(d.n.png).slice(0, 16)}.png`;
  mkdirSync(join(root, 'logos'), { recursive: true });
  writeFileSync(join(root, 'logos', rel), d.n.png);
  out.push({
    chainId: t.chainId,
    address: t.address,
    symbol: t.symbol,
    name: t.name,
    decimals: t.decimals,
    kind: t.kind,
    file: rel,
    sha256: sha256(d.n.png),
    bytes: d.n.png.length,
    dhash: d.n.dhash,
    dhashDark: d.n.dhashDark,
    source: { url: s.url, ...(d.finalUrl !== s.url ? { finalUrl: d.finalUrl } : {}), via: s.via, publisher: s.publisher, originalSha256: sha256(d.bytes), originalFormat: d.n.inputFormat, originalSize: `${d.n.inputWidth}x${d.n.inputHeight}` },
    license: s.license,
    checkedOnChain: onChain,
  });
  console.log(`ok ${t.chainId} ${t.symbol.padEnd(8)} ${t.address} ${d.n.png.length} B ${d.n.dhash}`);
}

const header = `/**
 * GENERATED by scripts/build-logos.mjs on ${today} from sources.json. Do not edit by hand.
 * Uniswap default list v${uniVersion} (sha256 ${uni.sha256}); Robinhood assets API snapshot sha256 ${rh.sha256}.
 * Each logo is stored in logos/<file> (content-addressed), 128×128 PNG without metadata; src/manifest.test.ts re-hashes every file.
 */
import type { VerifiedToken } from './types.ts';

export const MANIFEST_SOURCES = ${JSON.stringify({ uniswapList: { url: src.lists.uniswap, version: uniVersion, sha256: uni.sha256 }, robinhoodAssets: { url: src.lists.robinhood, sha256: rh.sha256 }, generated: today }, null, 2)} as const;

export const VERIFIED_TOKENS: readonly VerifiedToken[] = ${JSON.stringify(out, null, 2)};
`;
writeFileSync(join(root, 'src', 'manifest.generated.ts'), header);
console.log(`wrote ${out.length} tokens`);
