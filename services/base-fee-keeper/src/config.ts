/**
 * Base fee keeper configuration (zod over env) and the pinned Base / Robinhood Chain facts it checks on chain.
 * Nothing here holds or derives a key: KEEPER_PRIVATE_KEY is read only by the CLI in send mode and never logged.
 */
import { getAddress, parseUnits, type Address } from 'viem';
import { z } from 'zod';
import { ACROSS_SPOKE_POOLS, omegaDeployment } from '@omega/chain';

export const BASE_CHAIN_ID = 8453;
export const ROBINHOOD_CHAIN_ID = 4663;
/** Economics.NATIVE: how the FeeCollector and the forwarder name native ETH. */
export const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as Address;

/**
 * Pins the keeper refuses to work without (read back from the forwarder on every run). From
 * contracts/deploy/base.config.json (fees.*) and contracts/deployments/4663/omega.json (paymentsFeeSink).
 */
export const PINS = {
  acrossSpokePoolBase: '0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64' as Address,
  acrossSpokePoolRobinhood: getAddress(ACROSS_SPOKE_POOLS[ROBINHOOD_CHAIN_ID]!.address),
  robinhoodPaymentsSink: '0xb5f35AA91708c4F545b3510ADAeb8b334f443A69' as Address,
  destinationChainId: ROBINHOOD_CHAIN_ID,
} as const;

export type AcrossAssetSymbol = 'ETH' | 'WETH' | 'USDC';

export interface FeeAsset {
  /** Address as the FeeCollector records it (NATIVE for ETH). */
  address: Address;
  symbol: AcrossAssetSymbol;
  decimals: number;
  /** What it arrives as on Robinhood Chain (must equal forwarder.outputTokenFor(address)). */
  outputToken: Address;
  outputSymbol: string;
}

/** The three fee assets listed on Base (deployments/8453 steps 9 to 11) and their forwarder routes. */
export const FEE_ASSETS: readonly FeeAsset[] = [
  { address: NATIVE, symbol: 'ETH', decimals: 18, outputToken: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', outputSymbol: 'WETH' },
  { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH', decimals: 18, outputToken: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', outputSymbol: 'WETH' },
  { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', symbol: 'USDC', decimals: 6, outputToken: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', outputSymbol: 'USDG' },
];

export interface BaseFeeContracts {
  feeCollector: Address;
  feeForwarder: Address;
  sinks: { name: 'payments' | 'privacy'; address: Address }[];
}

/** The live Base deployment (packages/chain/src/deployments.8453.ts). */
export function baseFeeContracts(): BaseFeeContracts {
  const need = (k: string) => {
    const a = omegaDeployment(BASE_CHAIN_ID, k);
    if (!a) throw new Error(`no ${k} in the Base deployments file`);
    return getAddress(a);
  };
  return {
    feeCollector: need('feeCollector'),
    feeForwarder: need('feeForwarder'),
    sinks: [
      { name: 'payments', address: need('paymentsFeeSink') },
      { name: 'privacy', address: need('privacyFeeSink') },
    ],
  };
}

/** First block worth scanning for FeeReceived / Bridged logs (products registered from block 73153558). */
export const DEFAULT_SCAN_FROM_BLOCK = 73_153_500n;

const decimalString = z.string().regex(/^\d+(\.\d+)?$/);

export const KeeperEnv = z.object({
  BASE_RPC_URL: z.string().url().default('https://mainnet.base.org'),
  KEEPER_MODE: z.enum(['dry-run', 'send']).default('dry-run'),
  /** Dry-run: the address simulations run from (defaults to the forwarder's caller being anyone). */
  KEEPER_ADDRESS: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  KEEPER_STATE_PATH: z.string().default('./data/base-fee-keeper.json'),
  /** Smallest batch worth bridging (relayer gas is a fixed cost, so dust would lose a large share). */
  KEEPER_MIN_BRIDGE_ETH: decimalString.default('0.01'),
  KEEPER_MIN_BRIDGE_USDC: decimalString.default('25'),
  /** Smallest sink balance worth a flush transaction. */
  KEEPER_MIN_FLUSH_ETH: decimalString.default('0.0005'),
  KEEPER_MIN_FLUSH_USDC: decimalString.default('1'),
  /** Keeper's own ceiling on what Across may keep (bps); the forwarder's hard ceiling is 50. */
  KEEPER_MAX_FEE_BPS: z.coerce.number().int().min(1).max(50).default(30),
  /** Refuse to send while Base gas costs more than this (gwei). */
  KEEPER_MAX_GAS_GWEI: z.coerce.number().positive().default(0.5),
  KEEPER_MAX_KEYS: z.coerce.number().int().min(1).max(256).default(100),
  KEEPER_INTERVAL_SEC: z.coerce.number().int().min(60).default(3600),
  KEEPER_SCAN_FROM_BLOCK: z.coerce.bigint().default(DEFAULT_SCAN_FROM_BLOCK),
  KEEPER_LOG_CHUNK: z.coerce.bigint().default(2000n),
  /** Skip the FeeReceived log scan (sink receipts are still found by enumeration). */
  KEEPER_SKIP_LOG_SCAN: z.enum(['true', 'false']).default('false'),
});
export type KeeperEnv = z.output<typeof KeeperEnv>;

export function loadKeeperEnv(env: NodeJS.ProcessEnv = process.env): KeeperEnv {
  return KeeperEnv.parse(Object.fromEntries(Object.entries(env).filter(([k, v]) => v !== undefined && v !== '' && k !== 'KEEPER_PRIVATE_KEY')));
}

export interface KeeperPolicy {
  minBridge: Record<AcrossAssetSymbol, bigint>;
  minFlush: Record<AcrossAssetSymbol, bigint>;
  maxFeeBps: number;
  maxGasWei: bigint;
  maxKeys: number;
  /** Seconds a receipt must be past the refund window before the keeper uses it (clock skew, inclusion delay). */
  windowMarginSec: number;
}

export function policyFromEnv(e: KeeperEnv): KeeperPolicy {
  const eth = (s: string) => parseUnits(s, 18);
  const usdc = (s: string) => parseUnits(s, 6);
  return {
    minBridge: { ETH: eth(e.KEEPER_MIN_BRIDGE_ETH), WETH: eth(e.KEEPER_MIN_BRIDGE_ETH), USDC: usdc(e.KEEPER_MIN_BRIDGE_USDC) },
    minFlush: { ETH: eth(e.KEEPER_MIN_FLUSH_ETH), WETH: eth(e.KEEPER_MIN_FLUSH_ETH), USDC: usdc(e.KEEPER_MIN_FLUSH_USDC) },
    maxFeeBps: e.KEEPER_MAX_FEE_BPS,
    maxGasWei: parseUnits(String(e.KEEPER_MAX_GAS_GWEI), 9),
    maxKeys: e.KEEPER_MAX_KEYS,
    windowMarginSec: 60,
  };
}
