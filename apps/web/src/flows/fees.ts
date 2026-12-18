/**
 * Omega fees for the app: the governed fee table (OmegaFeeConfig, docs/economics/fees.md), read-only.
 *
 * Until OmegaFeeConfig is deployed on a chain, the founder-approved starting values are shown and labelled as such.
 * The admin view builds multisig transactions (`buildSetFee` …) as data only: this app never signs or sends them.
 */
import {
  defaultFeeTable,
  FEE_TIMELOCK_DEFAULT_SECONDS,
  feeChargerFor,
  feeWrapperDeployment,
  formatBps,
  OMEGA_FEE_CONFIG_DEPLOYMENTS,
  omegaDeployment,
  omegaFeeLine,
  readFeeTable,
  relayFeeWrapperAddress,
  scheduledFeeChanges,
  type AcrossOmegaFee,
  type FeeProductKey,
  type FeeTable,
  type OmegaFeeLine,
  type PartnerAppFee,
} from '@omega/chain';
import { readClient } from '../data/clients.ts';

export function feeConfigAddress(chainId: number): `0x${string}` | undefined {
  // Ethereum has its own table (deployment key l1FeeConfig) for the Ethereum-side fee contracts.
  return OMEGA_FEE_CONFIG_DEPLOYMENTS[chainId] ?? feeWrapperDeployment(chainId).feeConfig;
}

/** Live table when deployed, else the approved starting values (source 'approved-defaults'). */
export async function loadFeeTable(chainId: number, now = Date.now()): Promise<FeeTable> {
  const a = feeConfigAddress(chainId);
  if (!a) return defaultFeeTable(chainId, now);
  return readFeeTable(readClient(chainId), a, now);
}

/**
 * The Omega fast-bridge fee to ask partners for, or undefined. Only from a live on-chain table: no Omega fee is
 * added to bridge quotes before the fee table and its recipient exist.
 */
export function bridgeAppFee(t: FeeTable): PartnerAppFee | undefined {
  if (t.source !== 'onchain') return undefined;
  const bps = t.rows.find((r) => r.product.key === 'BRIDGE_FAST')?.bps ?? 0;
  if (bps <= 0 || /^0x0{40}$/i.test(t.feeRecipient)) return undefined;
  // Relay pays app fees into an off-chain balance that only the recipient can claim by signing. An Omega fee-sink
  // contract cannot sign, so a fee paid to it would be stuck: no Relay app fee while the recipient is one (it is on
  // 4663 today: OmegaFeeConfig.feeRecipient = the bridge OmegaFeeSink).
  const sinks = ['bridgeFeeSink', 'paymentsFeeSink', 'privacyFeeSink', 'feeCollector'].map((k) => omegaDeployment(t.chainId, k)?.toLowerCase());
  if (sinks.includes(t.feeRecipient.toLowerCase())) return undefined;
  return { recipient: t.feeRecipient, bps };
}

/** The public notice line: "Fee changes are announced 48 hours ahead." (from the live timelock when deployed). */
export function noticeLine(t: FeeTable): string {
  const h = Math.round((t.timelockSeconds || FEE_TIMELOCK_DEFAULT_SECONDS) / 3600);
  return `Fee changes are announced ${h} hours ahead. Lower fees apply at once. No fee can ever be above 1.00%.`;
}

export interface PublicFeeRow {
  key: string;
  label: string;
  appliesTo: string;
  now: string;
  next?: string;
}

export function publicFeeRows(t: FeeTable, nowSeconds = Math.floor(Date.now() / 1000)): PublicFeeRow[] {
  const sched = new Map(scheduledFeeChanges(t, nowSeconds).map((c) => [c.label, c.text]));
  // An add-on product (e.g. the Omega bridge fee) that is not set on chain is not part of the live table yet.
  const shown = t.rows.filter((r) => !(t.source === 'onchain' && (r.product as { addOn?: string }).addOn && r.bps === 0 && !r.pending));
  return shown.map((r) => ({ key: r.product.key, label: r.product.label, appliesTo: r.product.appliesTo, now: formatBps(r.bps), ...(sched.has(r.product.label) ? { next: sched.get(r.product.label)! } : {}) }));
}

/** The rate of one product in a table (live when on-chain, else the approved starting value). */
export function productBps(t: FeeTable, key: FeeProductKey): number {
  return t.rows.find((r) => r.product.key === key)?.bps ?? 0;
}

/**
 * The fee a review shows and charges for a wrapper product. Charged only when the fee contract is deployed AND the
 * table is live: before that the line says "None yet" and names the rate that will apply.
 */
export function wrapperFeeLine(t: FeeTable, chainId: number, key: FeeProductKey, amount: bigint, format?: (v: bigint) => string): OmegaFeeLine {
  const deployed = t.source === 'onchain' && !!feeChargerFor(chainId, key);
  return omegaFeeLine({ product: key, amount, bps: productBps(t, key), deployed, ...(format ? { format } : {}) });
}

/** Across through the Omega Across contract, or undefined (not deployed / table not live / rate 0). */
export function acrossOmegaFee(t: FeeTable, chainId: number): AcrossOmegaFee | undefined {
  const w = feeChargerFor(chainId, 'BRIDGE_ACROSS');
  const bps = productBps(t, 'BRIDGE_ACROSS');
  if (t.source !== 'onchain' || !w || bps <= 0) return undefined;
  return { wrapper: w, bps };
}

/**
 * Omega fee on Relay routes through the Omega Relay contract (add-on OmegaRelayFeeWrapper, product BRIDGE_FAST,
 * docs/relay-fee.md). Undefined until that contract is in the deployments file AND the live table charges BRIDGE_FAST:
 * Relay routes then carry no Omega fee, as today (Relay's own app-fee balance cannot be claimed by a fee-sink contract).
 */
export function relayOmegaFee(t: FeeTable, chainId: number, wrapper: `0x${string}` | undefined = relayFeeWrapperAddress(chainId)): { wrapper: `0x${string}`; bps: number } | undefined {
  const bps = productBps(t, 'BRIDGE_FAST');
  if (t.source !== 'onchain' || !wrapper || bps <= 0) return undefined;
  return { wrapper, bps };
}

/** Official bridge fee rate to show in the route comparison, or undefined when not charged yet. */
export function officialBridgeFeeBps(t: FeeTable, chainId: number): number | undefined {
  if (t.source !== 'onchain' || !feeChargerFor(chainId, 'BRIDGE_OFFICIAL')) return undefined;
  return productBps(t, 'BRIDGE_OFFICIAL');
}

/** The Omega official-bridge contract and rate for the signing chain, or undefined (not charged yet). */
export function omegaBridgeFee(t: FeeTable | undefined, chainId: number): { wrapper: `0x${string}`; bps: number; feeSink?: `0x${string}` } | undefined {
  if (!t) return undefined;
  const w = feeChargerFor(chainId, 'BRIDGE_OFFICIAL');
  const bps = productBps(t, 'BRIDGE_OFFICIAL');
  if (t.source !== 'onchain' || !w || bps <= 0) return undefined;
  const sink = feeWrapperDeployment(chainId).l1FeeForwarder;
  return { wrapper: w, bps, ...(chainId === 1 && sink ? { feeSink: sink } : {}) };
}

/** Review text for a product: "0.10% (0.001 ETH)" when charged, else "None yet. 0.10% once …" / "None (0.00%)". */
export function omegaFeeText(t: FeeTable | undefined, chainId: number, key: FeeProductKey, amount: bigint, format: (v: bigint) => string): string {
  return wrapperFeeLine(t ?? defaultFeeTable(chainId), chainId, key, amount, format).text;
}
