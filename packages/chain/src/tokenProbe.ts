/**
 * "Test buy and sell" for any token, simulated with eth_call. The OmegaTokenRiskProbe runtime bytecode is placed at a
 * synthetic address by a STATE OVERRIDE (code + a little ETH), then asked to buy a small amount of the token, move part
 * of it wallet-to-wallet and sell the rest back. Nothing is signed or sent and no chain state changes. The Robinhood
 * Chain public RPC accepts eth_call state overrides (checked 2026-12-14).
 */
import { decodeFunctionResult, encodeFunctionData, getAddress, parseAbi, type Address, type Hex } from 'viem';
import type { ReadClient } from './read.ts';
import { UNISWAP_V3_DEPLOYMENTS } from './uniswap.ts';
import { UNISWAP_V4_DEPLOYMENTS } from './aggregators.ts';
import { encodeV3Path, type V4PoolKey } from './universalSwap.ts';
import { TOKEN_RISK_PROBE_RUNTIME } from './generated/tokenRiskProbe.ts';

/** Synthetic address with no key behind it; only exists inside the simulated call. */
export const TOKEN_PROBE_ADDRESS = '0x0000000000000000000000000000000000c0ffee' as const;

const RESULT = '(bool buyOk, uint256 reportedBuy, uint256 bought, bool transferOk, uint256 transferSent, uint256 transferReceived, bool sellOk, uint256 soldFor, bytes buyError, bytes sellError)';
export const TOKEN_PROBE_ABI = parseAbi([
  `function probeV3(address weth, address router, address token, bytes buyPath, bytes sellPath, uint256 ethIn) returns (${RESULT} r)`,
  `function probeV4Native(address pm, (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, uint256 ethIn) returns (${RESULT} r)`,
]);

export interface TokenProbeResult {
  route: string;
  ethIn: bigint;
  buyOk: boolean;
  /** Token the pool said it sent. */
  reportedBuy: bigint;
  /** Token that actually arrived. */
  bought: bigint;
  /** 0..10000: share lost on the buy (transfer tax). */
  buyTaxBps: number;
  transferOk: boolean;
  transferTaxBps: number;
  sellOk: boolean;
  soldFor: bigint;
  /** Round-trip loss in bps of the ETH that was put in (includes pool fees and the 10% kept for the transfer test). */
  roundTripLossBps: number;
  buyError?: Hex;
  sellError?: Hex;
  blockNumber: bigint;
}

export type ProbeRoute = { kind: 'v3'; fee: number; base?: Address } | { kind: 'v4-native'; key: V4PoolKey };

interface RawProbe {
  buyOk: boolean;
  reportedBuy: bigint;
  bought: bigint;
  transferOk: boolean;
  transferSent: bigint;
  transferReceived: bigint;
  sellOk: boolean;
  soldFor: bigint;
  buyError: Hex;
  sellError: Hex;
}

const taxBps = (expected: bigint, got: bigint) => (expected === 0n || got >= expected ? 0 : Number(((expected - got) * 10_000n) / expected));

export async function probeTokenRoundTrip(rc: ReadClient, token: Address, route: ProbeRoute, opts: { ethIn?: bigint; blockNumber?: bigint } = {}): Promise<TokenProbeResult> {
  const v3 = UNISWAP_V3_DEPLOYMENTS[rc.chain.id];
  if (!v3) throw new Error(`no Uniswap deployment for chain ${rc.chain.id}`);
  const ethIn = opts.ethIn ?? 10n ** 15n; // 0.001 ETH
  const blockNumber = opts.blockNumber ?? (await rc.client.getBlockNumber());
  let data: Hex;
  let label: string;
  if (route.kind === 'v3') {
    // WETH -> [base ->] token, and back.
    const tokens = route.base ? [v3.weth, route.base, token] : [v3.weth, token];
    const fees = route.base ? [500, route.fee] : [route.fee];
    data = encodeFunctionData({ abi: TOKEN_PROBE_ABI, functionName: 'probeV3', args: [getAddress(v3.weth), getAddress(v3.swapRouter02), getAddress(token), encodeV3Path(tokens, fees), encodeV3Path([...tokens].reverse(), [...fees].reverse()), ethIn] });
    label = `Uniswap v3 ${route.fee / 10_000}%`;
  } else {
    const v4 = UNISWAP_V4_DEPLOYMENTS[rc.chain.id];
    if (!v4) throw new Error('no v4 deployment');
    const k = route.key;
    data = encodeFunctionData({ abi: TOKEN_PROBE_ABI, functionName: 'probeV4Native', args: [getAddress(v4.poolManager), { currency0: getAddress(k.currency0), currency1: getAddress(k.currency1), fee: k.fee, tickSpacing: k.tickSpacing, hooks: getAddress(k.hooks) }, ethIn] });
    label = `Uniswap v4 ETH ${k.fee / 10_000}%`;
  }
  const res = await rc.client.call({
    to: TOKEN_PROBE_ADDRESS,
    data,
    blockNumber,
    gas: 3_000_000n,
    stateOverride: [{ address: TOKEN_PROBE_ADDRESS, code: TOKEN_RISK_PROBE_RUNTIME, balance: ethIn * 2n }],
  });
  if (!res.data) throw new Error('probe returned nothing');
  const r = decodeFunctionResult({ abi: TOKEN_PROBE_ABI, functionName: route.kind === 'v3' ? 'probeV3' : 'probeV4Native', data: res.data }) as unknown as RawProbe;
  return {
    route: label,
    ethIn,
    buyOk: r.buyOk,
    reportedBuy: r.reportedBuy,
    bought: r.bought,
    buyTaxBps: taxBps(r.reportedBuy, r.bought),
    transferOk: r.transferOk,
    transferTaxBps: taxBps(r.transferSent, r.transferReceived),
    sellOk: r.sellOk,
    soldFor: r.soldFor,
    roundTripLossBps: r.sellOk ? taxBps(ethIn, r.soldFor) : 10_000,
    ...(r.buyError !== '0x' ? { buyError: r.buyError } : {}),
    ...(r.sellError !== '0x' ? { sellError: r.sellError } : {}),
    blockNumber,
  };
}
