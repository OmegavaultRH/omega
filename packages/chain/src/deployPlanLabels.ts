/**
 * Where an address name shown on `/admin/deploy` comes from. A plan file carries its own `labels.addresses`
 * (written by the generator); the page only trusts names it can derive itself: the deployer, the zero address,
 * contracts this plan creates (address = deployer + nonce, checked by validatePlan), and the app's own address
 * book (chain config + generated Omega deployments). Every other name is the plan's word and is marked as such.
 */
import { getAddress, type Address } from 'viem';
import { CHAINS } from './chains.ts';
import { OMEGA_DEPLOYMENTS } from './deployments.ts';
import { humanContractName, sameAddress, ZERO_ADDRESS, type DeployPlan } from './deployPlan.ts';

export type LabelSource = 'wallet' | 'zero' | 'config' | 'created' | 'plan' | 'none';

export interface LabeledAddress {
  address: Address;
  /** null: no name known. */
  label: string | null;
  source: LabelSource;
}

/** lowercase address → name, from the app's chain config and its generated Omega deployments file. */
export type AddressBook = Readonly<Record<string, string>>;

export function configAddressBook(chainId: number): AddressBook {
  const out: Record<string, string> = {};
  const chain = CHAINS.find((c) => c.id === chainId);
  for (const [k, v] of Object.entries(chain?.contracts ?? {})) out[v.address.toLowerCase()] ??= k;
  for (const [k, a] of Object.entries(OMEGA_DEPLOYMENTS[chainId]?.contracts ?? {})) {
    if (!sameAddress(a, ZERO_ADDRESS)) out[a.toLowerCase()] ??= `omega ${k}`;
  }
  return out;
}

type PlanLike = Pick<DeployPlan, 'labels' | 'deployer' | 'phases'>;

function createdBy(plan: PlanLike, a: string): { step: number; contractName: string | null } | null {
  for (const s of plan.phases.flatMap((p) => p.steps)) {
    if (s.kind === 'create' && sameAddress(s.expectedAddress, a)) return { step: s.index + 1, contractName: s.contractName };
    for (const x of s.additionalContracts) if (sameAddress(x.address, a)) return { step: s.index + 1, contractName: x.contractName };
  }
  return null;
}

/** The name the page shows for `a`, and where it comes from. Plan-file names are used only when nothing else knows `a`. */
export function labelAddress(a: string, plan: PlanLike, book: AddressBook): LabeledAddress {
  const address = getAddress(a);
  if (sameAddress(a, plan.deployer)) return { address, label: 'your deployer wallet', source: 'wallet' };
  if (sameAddress(a, ZERO_ADDRESS)) return { address, label: 'the zero address', source: 'zero' };
  const fromBook = book[a.toLowerCase()];
  if (fromBook) return { address, label: fromBook, source: 'config' };
  const c = createdBy(plan, a);
  if (c) return { address, label: `new ${c.contractName ? humanContractName(c.contractName) : 'contract'} (step ${c.step})`, source: 'created' };
  const fromPlan = plan.labels.addresses[a.toLowerCase()];
  if (fromPlan) return { address, label: fromPlan, source: 'plan' };
  return { address, label: null, source: 'none' };
}

export const FROM_PLAN_TAG = 'from plan';

/** One-line text: the name (tagged when it comes from the plan file) followed by the raw address. */
export function labelText(l: LabeledAddress): string {
  if (!l.label) return l.address;
  if (l.source === 'wallet' || l.source === 'zero') return `${l.label} ${l.address}`;
  return l.source === 'plan' ? `${l.label} [${FROM_PLAN_TAG}] ${l.address}` : `${l.label} ${l.address}`;
}

/**
 * A `labels` view for the text helpers (describeStep, formatStepArg, addressLabel): every address the plan names,
 * creates, or the book knows maps to `labelText` (name + provenance tag + raw address), so no plan-supplied name is
 * ever shown without its address or its tag. bytes32 names are kept as they are.
 */
export function displayLabels(plan: PlanLike, book: AddressBook): Pick<DeployPlan, 'labels' | 'deployer'> {
  const addrs = new Set<string>([...Object.keys(plan.labels.addresses), ...Object.keys(book)].map((a) => a.toLowerCase()));
  for (const s of plan.phases.flatMap((p) => p.steps)) {
    if (s.expectedAddress) addrs.add(s.expectedAddress.toLowerCase());
    for (const x of s.additionalContracts) addrs.add(x.address.toLowerCase());
  }
  const addresses: Record<string, string> = {};
  for (const a of addrs) {
    if (!/^0x[0-9a-f]{40}$/.test(a)) continue;
    const l = labelAddress(a, plan, book);
    if (l.label && l.source !== 'wallet' && l.source !== 'zero') addresses[a] = labelText(l);
  }
  return { labels: { addresses, bytes32: plan.labels.bytes32 }, deployer: plan.deployer };
}
