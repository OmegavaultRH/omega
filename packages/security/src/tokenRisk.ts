/**
 * Token risk check for ANY token, before a swap is reviewed. Two parts:
 *  - `gatherTokenRiskFacts` (network, read-only): metadata, bytecode, proxy slots, owner, pools + liquidity + age, and a
 *    simulated small buy + wallet transfer + sell through an eth_call state override (packages/chain tokenProbe.ts);
 *  - `assessTokenRisk` (pure): turns facts into plain-language findings and one level.
 * A clean result is NOT a guarantee: a token's owner can change its behaviour later (upgradeable code, owner-only
 * switches), and a simulation only shows what would happen at one block.
 */
import { getAddress, toFunctionSelector, type Address, type Hex } from 'viem';
import {
  APPROVED_V4_HOOKS,
  PONS_V2_VENUE_DEPLOYMENTS,
  ponsCurveBlocker,
  readPonsV2Launch,
  type PonsV2Launch,
  discoverTokenPools,
  findPoolCreations,
  isKnownToken,
  probeTokenRoundTrip,
  readTokenMetadata,
  shortAddress,
  TOKEN_META_ISSUE_TEXT,
  type DiscoveredPool,
  type PoolCreation,
  type ProbeRoute,
  type ReadClient,
  type TokenMetadata,
  type TokenProbeResult,
} from '@omega/chain';

export type TokenRiskLevel = 'known' | 'low' | 'caution' | 'high' | 'blocked';
export type TokenRiskSeverity = 'info' | 'caution' | 'high' | 'blocked';

export interface TokenRiskFinding {
  id: string;
  severity: TokenRiskSeverity;
  /** One short, plain sentence. */
  title: string;
  /** What it means for the user, in plain words. */
  detail: string;
}

export interface TokenRiskFacts {
  chainId: number;
  address: Address;
  metadata: TokenMetadata;
  /** 4-byte selectors present as PUSH4 constants in the runtime code (heuristic: present ≠ callable). */
  privilegedFunctions: string[];
  proxy: { kind: 'eip1967' | 'eip1967-beacon' | 'eip1167' | 'none'; implementation?: Address };
  /** owner() result: null = no owner() function or it reverted; zero address = renounced. */
  owner: Address | null;
  pools: DiscoveredPool[];
  /** Earliest pool found in the lookback window (null = none found in the window). */
  firstPool: PoolCreation | null;
  /** Pools for this token whose LP fee is 10% or more (seen in pool-creation logs). */
  extremeFeePools: number;
  /** Pools for this token with a hook Omega does not allow (they may charge fees or block trades). */
  unknownHookPools: number;
  /** Pons launch info: active v2 stack (curve state), an older v2 stack, a v3 launch (hooked v4 pool), or null. */
  pons: PonsV2Launch | { stack: 'old-v2' } | { stack: 'v3' } | null;
  probe: TokenProbeResult | null;
  probeError?: string;
  now: number;
  blockNumber: bigint;
}

export interface TokenRiskReport {
  address: Address;
  /** Display label: symbol + short address. Identity is ALWAYS the address. */
  label: string;
  level: TokenRiskLevel;
  /** One line for the review screen. */
  headline: string;
  findings: TokenRiskFinding[];
  /** Best pool depth in its base token (WETH or USDG base units). */
  bestLiquidity: { base: Address; amount: bigint; venue: 'v2' | 'v3' | 'v4' } | null;
  checkedAt: number;
  blockNumber: bigint;
  limitations: string[];
}

// ------------------------------------------------------------------------------------------------ bytecode scan

/** Owner-only switches that can hurt holders. Names are what such functions are usually called; presence is a hint. */
export const PRIVILEGED_SIGNATURES: readonly { sig: string; what: string }[] = [
  { sig: 'mint(address,uint256)', what: 'create new tokens' },
  { sig: 'mint(uint256)', what: 'create new tokens' },
  { sig: 'pause()', what: 'freeze all transfers' },
  { sig: 'blacklist(address)', what: 'block a holder' },
  { sig: 'addToBlacklist(address)', what: 'block a holder' },
  { sig: 'setBlacklist(address,bool)', what: 'block a holder' },
  { sig: 'blacklistAddress(address,bool)', what: 'block a holder' },
  { sig: 'setBot(address,bool)', what: 'block a holder' },
  { sig: 'setBots(address[],bool)', what: 'block holders' },
  { sig: 'setFee(uint256)', what: 'change a transfer fee' },
  { sig: 'setFees(uint256,uint256)', what: 'change transfer fees' },
  { sig: 'setTaxes(uint256,uint256)', what: 'change transfer taxes' },
  { sig: 'setBuyFee(uint256)', what: 'change the buy fee' },
  { sig: 'setSellFee(uint256)', what: 'change the sell fee' },
  { sig: 'setMaxTxAmount(uint256)', what: 'limit how much can be moved' },
  { sig: 'setMaxWallet(uint256)', what: 'limit how much a wallet can hold' },
  { sig: 'enableTrading()', what: 'switch trading on or off' },
  { sig: 'setTradingEnabled(bool)', what: 'switch trading on or off' },
  { sig: 'upgradeTo(address)', what: 'replace the token code' },
  { sig: 'upgradeToAndCall(address,bytes)', what: 'replace the token code' },
];

const PRIV_SELECTORS = PRIVILEGED_SIGNATURES.map((p) => ({ ...p, selector: toFunctionSelector(`function ${p.sig}`).slice(2).toLowerCase() }));

/** PUSH4 operands in EVM bytecode (skips PUSH data correctly). */
export function push4Selectors(code: Hex): Set<string> {
  const b = code.slice(2).toLowerCase();
  const out = new Set<string>();
  for (let i = 0; i < b.length; ) {
    const op = parseInt(b.slice(i, i + 2), 16);
    if (op === 0x63) out.add(b.slice(i + 2, i + 10));
    if (op >= 0x60 && op <= 0x7f) i += 2 + (op - 0x5f) * 2;
    else i += 2;
  }
  return out;
}

export function scanPrivileged(code: Hex): string[] {
  const s = push4Selectors(code);
  return PRIV_SELECTORS.filter((p) => s.has(p.selector)).map((p) => p.sig);
}

const EIP1967_IMPL = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const EIP1967_BEACON = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50';
const EIP1167_PREFIX = '363d3d373d3d3d363d73';

export function detectMinimalProxy(code: Hex): Address | null {
  const b = code.slice(2).toLowerCase();
  const i = b.indexOf(EIP1167_PREFIX);
  if (i !== 0 || b.length > 120) return null;
  return `0x${b.slice(i + EIP1167_PREFIX.length, i + EIP1167_PREFIX.length + 40)}` as Address;
}

// ------------------------------------------------------------------------------------------------ gather (network)

const OWNER_ABI = [{ type: 'function', name: 'owner', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }] as const;

export async function gatherTokenRiskFacts(rc: ReadClient, token: string, opts: { now?: number; probeEthIn?: bigint; lookbackBlocks?: bigint } = {}): Promise<TokenRiskFacts> {
  const blockNumber = await rc.client.getBlockNumber();
  const metadata = await readTokenMetadata(rc, token, blockNumber);
  const address = metadata.address;
  const now = opts.now ?? Date.now();
  const base: TokenRiskFacts = { chainId: rc.chain.id, address, metadata, privilegedFunctions: [], proxy: { kind: 'none' }, owner: null, pools: [], firstPool: null, extremeFeePools: 0, unknownHookPools: 0, pons: null, probe: null, now, blockNumber };
  if (metadata.codeSize === 0) return base;
  const code = (await rc.client.getCode({ address: getAddress(address), blockNumber })) ?? '0x';
  let proxy: TokenRiskFacts['proxy'] = { kind: 'none' };
  let scanned = code;
  const minimal = detectMinimalProxy(code);
  if (minimal) {
    proxy = { kind: 'eip1167', implementation: minimal };
    scanned = (await rc.client.getCode({ address: getAddress(minimal), blockNumber })) ?? '0x';
  } else {
    const [impl, beacon] = await Promise.all([
      rc.client.getStorageAt({ address: getAddress(address), slot: EIP1967_IMPL, blockNumber }).catch(() => undefined),
      rc.client.getStorageAt({ address: getAddress(address), slot: EIP1967_BEACON, blockNumber }).catch(() => undefined),
    ]);
    const word = (w: Hex | undefined) => (w && BigInt(w) !== 0n ? (`0x${w.slice(-40)}` as Address) : null);
    const implAddr = word(impl);
    if (implAddr) {
      proxy = { kind: 'eip1967', implementation: implAddr };
      scanned = ((await rc.client.getCode({ address: getAddress(implAddr), blockNumber })) ?? '0x') as Hex;
    } else if (word(beacon)) proxy = { kind: 'eip1967-beacon', implementation: word(beacon)! };
  }
  const privilegedFunctions = scanPrivileged(scanned);
  const owner = await rc.client.readContract({ address: getAddress(address), abi: OWNER_ABI, functionName: 'owner', blockNumber }).then((o) => o.toLowerCase() as Address, () => null);
  const venue = PONS_V2_VENUE_DEPLOYMENTS[rc.chain.id];
  const [pools, creations, ponsV2] = await Promise.all([
    // A pool read that failed for a network reason throws (PoolReadError): the check then fails and can be retried,
    // instead of reporting a false "no pool" block.
    discoverTokenPools(rc, address, { blockNumber }),
    findPoolCreations(rc, address, { toBlock: blockNumber, ...(opts.lookbackBlocks ? { lookbackBlocks: opts.lookbackBlocks } : {}) }).catch(() => [] as PoolCreation[]),
    readPonsV2Launch(rc, address, { blockNumber, ...(venue ? { snipeRecipient: venue } : {}) }).catch(() => null),
  ]);
  const extremeFeePools = creations.filter((c) => c.fee > 100_000 && c.fee < 0x800000).length;
  const approved = APPROVED_V4_HOOKS[rc.chain.id] ?? {};
  const unknownHookPools = creations.filter((c) => c.venue === 'v4' && c.hooks && BigInt(c.hooks) !== 0n && !approved[c.hooks.toLowerCase()]).length;
  const ponsV3 = pools.some((p) => p.venue === 'v4' && approved[p.key.hooks.toLowerCase()] === 'Pons v3');
  const pons: TokenRiskFacts['pons'] = ponsV2 ? (ponsV2.stack === 'v2' ? ponsV2 : { stack: 'old-v2' }) : ponsV3 ? { stack: 'v3' } : null;
  let probe: TokenProbeResult | null = null;
  let probeError: string | undefined;
  const route = probeRouteFor(pools);
  if (route) {
    try {
      probe = await probeTokenRoundTrip(rc, address, route, { blockNumber, ...(opts.probeEthIn ? { ethIn: opts.probeEthIn } : {}) });
    } catch (e) {
      probeError = e instanceof Error ? e.message.slice(0, 200) : 'simulation failed';
    }
  }
  return { ...base, privilegedFunctions, proxy, owner, pools, firstPool: creations[0] ?? null, extremeFeePools, unknownHookPools, pons, probe, ...(probeError ? { probeError } : {}) };
}

/** The deepest pool the probe can use: v3 vs WETH (direct), v3 vs USDG (via WETH), or v4 native ETH. */
export function probeRouteFor(pools: readonly DiscoveredPool[]): ProbeRoute | null {
  for (const p of pools) {
    if (p.liquidity === 0n || p.venue === 'v2') continue;
    if (p.venue === 'v3') return p.base === '0x0bd7d308f8e1639fab988df18a8011f41eacad73' ? { kind: 'v3', fee: p.fee } : { kind: 'v3', fee: p.fee, base: p.base };
    if (p.venue === 'v4' && p.key.currency0 === '0x0000000000000000000000000000000000000000') return { kind: 'v4-native', key: p.key };
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ assess (pure)

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Liquidity thresholds in base units. */
// Research note docs/research/tokens-and-launchpads-4663.md §5(c): strong warning below ~5 ETH of liquidity.
const THIN_WETH = 5n * 10n ** 18n; // 5 WETH
const THIN_USDG = 15_000n * 10n ** 6n; // 15,000 USDG

const SEV_RANK: Record<TokenRiskSeverity, number> = { info: 0, caution: 1, high: 2, blocked: 3 };

export function assessTokenRisk(f: TokenRiskFacts): TokenRiskReport {
  const out: TokenRiskFinding[] = [];
  const add = (id: string, severity: TokenRiskSeverity, title: string, detail: string) => out.push({ id, severity, title, detail });
  const m = f.metadata;
  const label = `${m.symbol || 'Unknown token'} (${shortAddress(f.address)})`;
  const known = isKnownToken(f.chainId, f.address);

  if (m.codeSize === 0) add('no_code', 'blocked', 'There is no token at this address.', 'Check the address. Nothing can be swapped here.');
  for (const i of m.issues) {
    if (i === 'no_code') continue;
    const sev: TokenRiskSeverity = i === 'impersonates_known_symbol' || i === 'impersonates_omega' || i === 'not_erc20' ? 'blocked' : i === 'hidden_characters' || i === 'omega_name_lookalike' ? 'high' : 'caution';
    add(`meta_${i}`, sev, TOKEN_META_ISSUE_TEXT[i], 'Identify tokens by their address, never by their name.');
  }
  if (!known && m.codeSize > 0) add('unverified', 'caution', 'Omega has not checked this token.', 'Anyone can create a token with any name. Make sure this address is the one you mean.');

  // age
  const ageMs = f.firstPool?.timestamp ? f.now - f.firstPool.timestamp * 1000 : null;
  if (!known && m.codeSize > 0) {
    if (ageMs !== null && ageMs < DAY) add('brand_new', 'high', 'This token is brand new and could be a scam.', `Its first pool was created ${ageMs < HOUR ? 'less than an hour' : `${Math.floor(ageMs / HOUR)} hours`} ago. Most scam tokens are sold in their first days.`);
    else if (ageMs !== null && ageMs < 7 * DAY) add('new', 'caution', 'This token is less than a week old.', 'New tokens often lose most of their value quickly.');
    else if (ageMs === null && f.pools.length > 0) add('age_unknown', 'info', 'We could not tell how old this token is.', 'Its first pool is older than the period we search, or the search failed.');
  }

  // liquidity
  const best = f.pools.find((p) => p.liquidity > 0n) ?? null;
  const curve = f.pons && 'curve' in f.pons ? f.pons : null;
  const onCurve = !!curve && curve.phase === 'curve';
  if (f.pons) {
    add('launchpad_pons', 'caution', onCurve ? 'This token is on the Pons bonding curve. It is not on Uniswap yet.' : 'This token was launched on Pons.', 'Pons is a launchpad with no published audit. Pons says itself that moving to Uniswap is not a sign of quality.');
    if (f.pons.stack === 'old-v2' && !best) add('pons_old_stack', 'blocked', 'This token trades on an older Pons curve that Omega does not support.', 'Use the Pons app if you still want to trade it.');
  }
  if (curve) {
    if (curve.creatorTaxBps > 0) add('creator_tax', curve.creatorTaxBps > 1000 ? 'blocked' : 'info', `The creator takes ${curve.creatorTaxBps / 100}% of every trade, on top of Pons's 1%.`, 'This is set at launch and is already included in the price you see.');
    if (onCurve) {
      const why = ponsCurveBlocker(curve);
      if (why && curve.snipeTaxBps > 0) add('snipe_tax', 'blocked', 'This token launched seconds ago. Buying now costs a large launch tax.', why);
      else if (why) add('curve_closed', 'caution', 'Trading on the curve is paused right now.', why);
    }
  }
  if (f.unknownHookPools > 0) add('unknown_hook_pool', 'info', `This token also has ${f.unknownHookPools === 1 ? 'a pool' : `${f.unknownHookPools} pools`} run by contracts Omega does not know.`, 'Those contracts can change fees or block trades. Omega does not route through them.');
  if (!known && m.codeSize > 0) {
    if (!best && !onCurve) add('no_pool', 'blocked', 'There is no pool to trade this token.', 'We found no Uniswap pool with liquidity against ETH or USDG.');
    else if (best) {
      const thin = best.base === '0x5fc5360d0400a0fd4f2af552add042d716f1d168' ? best.baseReserve < THIN_USDG : best.baseReserve < THIN_WETH;
      if (thin) add('thin_liquidity', 'high', 'There is very little money in this token’s pool.', 'Even a small trade can move the price a lot, and you may get much less back when you sell.');
    }
    if (f.extremeFeePools > 0) add('extreme_fee_pool', 'caution', `This token also has ${f.extremeFeePools === 1 ? 'a pool' : `${f.extremeFeePools} pools`} that charge more than 10% per trade.`, 'Omega never routes through those pools, but other apps might.');
  }

  // simulation
  const p = f.probe;
  if (!known && m.codeSize > 0 && best && !onCurve) {
    if (!p) add('probe_not_run', 'caution', 'We could not run a test trade.', f.probeError ? `The test failed to run (${f.probeError}).` : 'No pool supported the test.');
    else if (!p.buyOk) add('probe_buy_failed', 'high', 'We could not buy this token in a test.', 'A small test buy failed. The swap would likely fail too.');
    else {
      if (!p.sellOk) add('honeypot', 'blocked', 'We could not sell it in a test. This token may be a trap.', 'A test buy worked but selling it back failed. Tokens like this can often be bought but never sold.');
      if (p.buyTaxBps >= 100) add('buy_tax', p.buyTaxBps >= 1000 ? 'blocked' : 'caution', `This token takes about ${(p.buyTaxBps / 100).toFixed(1)}% when you buy it.`, 'You receive less than the pool sends. The minimum you receive is checked on what actually arrives.');
      if (!p.transferOk && p.bought > 0n) add('transfer_blocked', 'blocked', 'This token could not be sent to another wallet in a test.', 'The token may block transfers. You might not be able to move it later.');
      else if (p.transferTaxBps >= 100) add('transfer_tax', p.transferTaxBps >= 1000 ? 'blocked' : 'caution', `This token takes about ${(p.transferTaxBps / 100).toFixed(1)}% on every transfer.`, 'Each time it moves, part of it disappears.');
      // Round trip: probe keeps 10% for the transfer test, so a clean token loses ~10% + pool fees.
      if (p.sellOk && p.roundTripLossBps >= 2500) add('sell_loss', 'high', `A test buy and sell lost about ${(p.roundTripLossBps / 100).toFixed(0)}%.`, 'The token may charge a large fee when you sell.');
    }
  }

  // code
  if (!known && m.codeSize > 0) {
    if (f.proxy.kind !== 'none') add('upgradeable', 'high', 'The creator can change how this token works.', 'Its code can be replaced at any time, so it might behave differently after you buy.');
    const ownerActive = f.owner !== null && f.owner !== '0x0000000000000000000000000000000000000000';
    const priv = f.privilegedFunctions;
    if (priv.length > 0) {
      const what = [...new Set(priv.map((s) => PRIVILEGED_SIGNATURES.find((x) => x.sig === s)!.what))].slice(0, 4).join(', ');
      add('owner_powers', ownerActive ? 'high' : 'info', ownerActive ? `The owner may be able to ${what}.` : `The code has functions to ${what}, but the owner has given up control.`, 'We looked for these in the token code. It is a hint, not proof.');
    }
    if (f.owner === '0x0000000000000000000000000000000000000000') add('renounced', 'info', 'The owner has given up control of this token.', 'That removes owner-only switches, if the code has no other admin.');
  }

  out.sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity]);
  const worst = out[0]?.severity ?? 'info';
  const level: TokenRiskLevel = known && worst !== 'blocked' ? 'known' : worst === 'blocked' ? 'blocked' : worst === 'high' ? 'high' : worst === 'caution' ? 'caution' : 'low';
  const headline =
    level === 'known'
      ? 'Known token on Robinhood Chain.'
      : level === 'blocked'
        ? out[0]!.title
        : level === 'high'
          ? `${out[0]!.title} Only swap what you can afford to lose.`
          : level === 'caution'
            ? 'Be careful: this token has some warning signs.'
            : 'No warning signs found in our checks.';
  return {
    address: f.address,
    label,
    level,
    headline,
    findings: out,
    bestLiquidity: best ? { base: best.base, amount: best.baseReserve, venue: best.venue } : null,
    checkedAt: f.now,
    blockNumber: f.blockNumber,
    limitations: [
      'Checks ran at one block. The token’s owner may change things later.',
      'The test trade was simulated, not sent. A real trade can still behave differently.',
      'Function names found in the code are hints. They do not prove what the owner can do.',
    ],
  };
}

/** Network + assessment in one call. */
export async function checkTokenRisk(rc: ReadClient, token: string, opts: { now?: number } = {}): Promise<TokenRiskReport> {
  return assessTokenRisk(await gatherTokenRiskFacts(rc, token, opts));
}

/** May the user continue to review? 'blocked' never; 'high' only after an explicit acknowledgement. */
export function tokenRiskGate(r: TokenRiskReport, acknowledged: boolean): { allowed: boolean; reason: string | null } {
  if (r.level === 'blocked') return { allowed: false, reason: r.headline };
  if (r.level === 'high' && !acknowledged) return { allowed: false, reason: 'Read the warnings and confirm you understand the risk.' };
  return { allowed: true, reason: null };
}
