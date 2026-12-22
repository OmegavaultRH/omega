/**
 * Consent-based transaction analysis (brief §11). Runs locally on data the user chose to inspect. Produces
 * findings labeled by basis (evidence | heuristic | unknown) and confidence, with safe next actions.
 *
 * Verdict language: "No known risk found" (never "safe"), "Review before signing", "High risk indicators found",
 * "Could not analyze this request".
 */
import { keccak256, type Hex } from 'viem';
import { getReadableChain, parseAnnouncementMetadata, stealthDeployment } from '@omega/chain';
import { normalizePublicKey, parseStealthMetaAddress } from '@omega/crypto';
import { formatUnits } from '@omega/domain/amount';
import { decodeCalldata, decodeTypedData, flattenCalls, isUnlimited, NON_PAYABLE_KINDS, type DecodedCall, type DecodedTypedData, type TypedDataInput } from './decode.ts';
import { findLookalikes, isKnownAddress, type AddressBookEntry } from './poisoning.ts';
import { UR_ADDRESS_THIS, UR_MSG_SENDER } from './universalRouter.ts';
import type { SimulationEnvelope } from './simulation.ts';
import type { PrivacyKnownAddresses } from './privacyPool.ts';
import { privacyFindings } from './privacyFindings.ts';

export type Severity = 'info' | 'low' | 'medium' | 'high' | 'critical';
export type Basis = 'evidence' | 'heuristic' | 'unknown';
export type Confidence = 'high' | 'medium' | 'low';
export type SafeAction = 'reject' | 'inspect' | 'revoke' | 'verify_independently' | 'edit_amount' | 'resimulate' | 'switch_network';

export type FindingCategory =
  | 'unlimited_approval'
  | 'approval'
  | 'operator_approval'
  | 'permit_signature'
  | 'unexpected_spender'
  | 'unexpected_recipient'
  | 'unverified_contract'
  | 'known_malicious'
  | 'address_poisoning'
  | 'simulation_reverted'
  | 'simulation_unavailable'
  | 'simulation_stale'
  | 'simulation_mismatch'
  | 'provider_disagreement'
  | 'wrong_chain'
  | 'stale_threat_feed'
  | 'unknown_call'
  | 'native_value'
  | 'zero_min_output'
  | 'expired_or_long_permit'
  | 'nesting_limit'
  | 'malformed_calldata'
  | 'allow_revert'
  | 'token_movement'
  | 'revocation'
  /** HoodLock lock / extend: tokens become unavailable until a fixed time; irreversible. */
  | 'time_lock'
  /** ERC-5564 announce: a public record that lets a stealth recipient find a payment. */
  | 'stealth_announcement'
  /** ERC-6538 registry write or registry signature: publishes a stealth meta-address linked to an account. */
  | 'stealth_registration'
  /** A request to sign OMEGA's stealth-key message: the signature is the user's stealth keys. */
  | 'stealth_key_request'
  /** OMEGA privacy pool / shielded action: what the call makes public (amount, pool, timing, links). */
  | 'privacy_disclosure'
  /** OMEGA privacy call recognized by shape only, or an adapter that could not be checked. */
  | 'privacy_call'
  /** Pool, registry, adapter or router that is not in the known OMEGA deployment supplied by the caller. */
  | 'unknown_privacy_contract'
  /** Relay fee (or pool deposit fee) that takes an implausibly large share. */
  | 'relay_fee';

export interface Finding {
  id: string;
  category: FindingCategory;
  severity: Severity;
  basis: Basis;
  confidence: Confidence;
  title: string;
  explanation: string;
  evidence: Record<string, string>;
  safeActions: readonly SafeAction[];
}

export type Verdict = 'no_known_risk' | 'review' | 'high_risk' | 'unable_to_analyze';
export const VERDICT_TEXT: Readonly<Record<Verdict, string>> = {
  no_known_risk: 'No known risk found',
  review: 'Review before signing',
  high_risk: 'High risk indicators found',
  unable_to_analyze: 'Could not analyze this request',
};
export const NO_KNOWN_RISK_CAVEAT = 'This is not a guarantee. Checks can miss new or unknown risks.';

export interface UserIntent {
  kind: 'transfer' | 'approve' | 'swap' | 'revoke' | 'lock' | 'other';
  token?: string;
  spender?: string;
  recipient?: string;
  amount?: bigint;
}

export interface ContractInfo {
  verification: 'verified' | 'unverified' | 'unknown';
  name?: string;
  source?: string;
}

export interface ThreatFeed {
  source: string;
  updatedAt: number;
  /** Lowercase addresses with a reason. */
  malicious: ReadonlyMap<string, string>;
}

export interface AnalysisContext {
  chainId: number;
  /** Wallet's current chain (to detect mismatch). */
  walletChainId?: number;
  intent?: UserIntent;
  addressBook?: readonly AddressBookEntry[];
  contractInfo?: (address: `0x${string}`) => ContractInfo | undefined;
  threatFeed?: ThreatFeed;
  maxFeedAgeMs?: number;
  simulation?: SimulationEnvelope;
  /** Additional simulation from a second provider, already compared. */
  providerDisagreement?: boolean;
  /**
   * True only when OMEGA's own stealth key setup or recovery screen created this signing request. Never derive it from
   * data a page or dapp supplied: any other request for the stealth-key message is treated as an attempt to take the keys.
   */
  stealthKeyRequestFromOmega?: boolean;
  /**
   * Known OMEGA privacy deployment (pools, registry, adapters) for this chain, from the devnet / mainnet config. With it,
   * privacy calls are decoded by address and unlisted pools or adapters are flagged; without it, only by exact shape.
   */
  privacy?: PrivacyKnownAddresses;
  /** Whether an address has code, when the caller knows (e.g. from a prior eth_getCode). */
  accountKind?: (address: `0x${string}`) => 'eoa' | 'contract' | undefined;
  now: number;
}

export interface TxInput {
  from: `0x${string}`;
  to: `0x${string}`;
  data?: Hex;
  value?: bigint;
}

export interface AnalysisReport {
  verdict: Verdict;
  verdictText: string;
  caveat: string | null;
  findings: Finding[];
  decoded?: DecodedCall;
  decodedTypedData?: DecodedTypedData;
  analyzedAt: number;
  /** Everything ran on this device; nothing was sent to third parties by the analyzer. */
  localOnly: true;
  limitations: string[];
}

const SEV_ORDER: Severity[] = ['info', 'low', 'medium', 'high', 'critical'];
/** Addresses nobody holds a key for: the zero address and the usual dead addresses (lower case). */
export const BURN_ADDRESSES: ReadonlySet<string> = new Set(['0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead', '0xdead000000000000000042069420694206942069']);
const lc = (s: string | undefined) => s?.toLowerCase();

class Collector {
  findings: Finding[] = [];
  add(f: Omit<Finding, 'id'>): void {
    const id = `${f.category}:${this.findings.filter((x) => x.category === f.category).length}`;
    this.findings.push({ ...f, id });
  }
}

function verdictOf(findings: Finding[], analyzable: boolean): Verdict {
  if (!analyzable) return 'unable_to_analyze';
  const max = findings.reduce((m, f) => Math.max(m, SEV_ORDER.indexOf(f.severity)), -1);
  if (max >= SEV_ORDER.indexOf('high')) return 'high_risk';
  if (max >= SEV_ORDER.indexOf('low')) return 'review';
  return 'no_known_risk';
}

function finish(c: Collector, ctx: AnalysisContext, analyzable: boolean, extra: Partial<AnalysisReport>, limitations: string[]): AnalysisReport {
  const verdict = verdictOf(c.findings, analyzable);
  c.findings.sort((a, b) => SEV_ORDER.indexOf(b.severity) - SEV_ORDER.indexOf(a.severity));
  return {
    verdict,
    verdictText: VERDICT_TEXT[verdict],
    caveat: verdict === 'no_known_risk' ? NO_KNOWN_RISK_CAVEAT : null,
    findings: c.findings,
    analyzedAt: ctx.now,
    localOnly: true,
    limitations: [
      'Function names are decoded from selectors; the contract may not behave as its name suggests.',
      'Findings can include false positives and miss risks (false negatives).',
      ...limitations,
    ],
    ...extra,
  };
}

/** An address the request touches, with the role it plays (for findings that say *which* address is wrong). */
export interface Counterparty {
  address: `0x${string}`;
  role: 'to' | 'spender' | 'recipient' | 'source' | 'verifying_contract';
  /** Function or router command that uses it. */
  via: string;
  /** Router sentinel that was resolved (MSG_SENDER = the caller, ADDRESS_THIS = the router itself). */
  sentinel?: 'MSG_SENDER' | 'ADDRESS_THIS';
}

const ROLE_WORD: Record<Counterparty['role'], string> = { to: 'contract called', spender: 'spender', recipient: 'recipient', source: 'source of tokens', verifying_contract: 'verifying contract' };

/**
 * Every address a decoded call sends value to, approves or calls, with its role. Router sentinels are resolved:
 * MSG_SENDER becomes `sender` (when known), ADDRESS_THIS becomes the router. Sentinel entries are kept (so a UI can say
 * "you") but flagged, and they are skipped by the poisoning check.
 */
export function counterparties(decoded: DecodedCall, sender?: `0x${string}`): Counterparty[] {
  const out: Counterparty[] = [];
  const seen = new Set<string>();
  const push = (raw: `0x${string}` | undefined, role: Counterparty['role'], via: string, target: `0x${string}`) => {
    if (!raw) return;
    let address = raw.toLowerCase() as `0x${string}`;
    let sentinel: Counterparty['sentinel'];
    if (address === UR_MSG_SENDER) {
      sentinel = 'MSG_SENDER';
      if (sender) address = sender.toLowerCase() as `0x${string}`;
    } else if (address === UR_ADDRESS_THIS) {
      sentinel = 'ADDRESS_THIS';
      address = target;
    }
    const key = `${role}|${address}|${via}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ address, role, via, ...(sentinel ? { sentinel } : {}) });
  };
  push(decoded.target, 'to', decoded.functionName ?? 'call', decoded.target);
  for (const n of flattenCalls(decoded)) {
    const via = n.command?.name ?? n.functionName ?? n.kind;
    if (n.kind === 'native_transfer') push(n.recipient, 'recipient', 'native transfer', n.target);
    else push(n.recipient, 'recipient', via, n.target);
    push(n.spender, 'spender', via, n.target);
    if (n.from && n.kind !== 'erc2612_permit' && n.kind !== 'permit2_permit' && n.kind !== 'permit2_permit_batch') push(n.from, 'source', via, n.target);
  }
  return out;
}

function poisoningChecks(c: Collector, ctx: AnalysisContext, parties: readonly Counterparty[]): void {
  const book = ctx.addressBook ?? [];
  if (!book.length) return;
  const done = new Set<string>();
  for (const p of parties) {
    if (p.sentinel || p.role === 'source') continue;
    const a = p.address;
    if (isKnownAddress(a, book)) continue;
    const m = findLookalikes(a, book)[0];
    if (!m || done.has(`${a}|${p.role}`)) continue;
    done.add(`${a}|${p.role}`);
    c.add({
      category: 'address_poisoning',
      severity: 'high',
      basis: 'heuristic',
      confidence: 'medium',
      title: `The ${ROLE_WORD[p.role]} looks like "${m.similarTo.label}", but is a different address`,
      explanation: `${a} (${ROLE_WORD[p.role]}, ${p.via}) shares the first ${m.prefixLen} and last ${m.suffixLen} characters with "${m.similarTo.label}" (${m.similarTo.address}) in your address book. Attackers create lookalike addresses so a quick glance at the start and end matches.`,
      evidence: { address: a, role: `${ROLE_WORD[p.role]} · ${p.via}`, lookalikeOf: `${m.similarTo.label} · ${m.similarTo.address}` },
      safeActions: ['reject', 'verify_independently'],
    });
  }
}

function contextChecks(c: Collector, ctx: AnalysisContext, addresses: (`0x${string}` | undefined)[], parties?: readonly Counterparty[]): void {
  if (ctx.walletChainId !== undefined && ctx.walletChainId !== ctx.chainId) {
    c.add({ category: 'wrong_chain', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Wallet is on a different network', explanation: `The request targets chain ${ctx.chainId} but the wallet is on chain ${ctx.walletChainId}.`, evidence: { requestChain: String(ctx.chainId), walletChain: String(ctx.walletChainId) }, safeActions: ['reject', 'switch_network'] });
  }
  if (ctx.threatFeed) {
    const age = ctx.now - ctx.threatFeed.updatedAt;
    if (age > (ctx.maxFeedAgeMs ?? 24 * 3600_000)) {
      c.add({ category: 'stale_threat_feed', severity: 'info', basis: 'unknown', confidence: 'high', title: 'Threat list is out of date', explanation: `The ${ctx.threatFeed.source} list was last updated ${Math.floor(age / 3600_000)} h ago; recent threats may be missing.`, evidence: { source: ctx.threatFeed.source, updatedAt: new Date(ctx.threatFeed.updatedAt).toISOString() }, safeActions: ['verify_independently'] });
    }
    for (const a of new Set(addresses.filter((x): x is `0x${string}` => !!x))) {
      const reason = ctx.threatFeed.malicious.get(a.toLowerCase());
      if (reason) c.add({ category: 'known_malicious', severity: 'critical', basis: 'evidence', confidence: 'medium', title: 'Address is on a threat list', explanation: `${a} is listed by ${ctx.threatFeed.source}: ${reason}. Lists can be wrong; verify independently.`, evidence: { address: a, source: ctx.threatFeed.source, reason }, safeActions: ['reject', 'verify_independently'] });
    }
  }
  poisoningChecks(c, ctx, parties ?? [...new Set(addresses.filter((x): x is `0x${string}` => !!x).map((a) => a.toLowerCase()))].map((a) => ({ address: a as `0x${string}`, role: 'recipient' as const, via: 'request' })));
}

function simulationChecks(c: Collector, ctx: AnalysisContext, tx?: TxInput): void {
  const s = ctx.simulation;
  if (ctx.providerDisagreement) {
    c.add({ category: 'provider_disagreement', severity: 'high', basis: 'evidence', confidence: 'medium', title: 'Network data sources disagree', explanation: 'Two RPC providers returned different results for the same request and block. One may be faulty or compromised; simulation results cannot be trusted.', evidence: {}, safeActions: ['reject', 'resimulate', 'verify_independently'] });
  }
  if (!s || s.status === 'not_run') {
    c.add({ category: 'simulation_unavailable', severity: 'info', basis: 'unknown', confidence: 'high', title: 'Not simulated', explanation: 'Effects were not simulated. The analysis is based on decoding only.', evidence: {}, safeActions: ['resimulate'] });
    return;
  }
  const ev = { block: s.blockNumber.toString(), provider: s.provider, observedAt: new Date(s.observedAt).toISOString() };
  if (s.status === 'rpc_error') {
    c.add({ category: 'simulation_unavailable', severity: 'low', basis: 'unknown', confidence: 'high', title: 'Simulation failed (network error)', explanation: `The RPC request failed: ${s.errorMessage ?? 'unknown error'}. No simulated result is available.`, evidence: ev, safeActions: ['resimulate', 'inspect'] });
    return;
  }
  if (s.status === 'wrong_chain' || s.chainId !== ctx.chainId) {
    c.add({ category: 'simulation_mismatch', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Simulated on the wrong network', explanation: 'The simulation did not run on the chain this transaction targets.', evidence: ev, safeActions: ['resimulate', 'reject'] });
    return;
  }
  if (tx) {
    const dataHash = keccak256(tx.data ?? '0x');
    if (s.request.dataHash !== dataHash || lc(s.request.to) !== lc(tx.to) || lc(s.request.from) !== lc(tx.from) || s.request.value !== (tx.value ?? 0n)) {
      c.add({ category: 'simulation_mismatch', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Simulation does not match this transaction', explanation: 'The simulated request differs from what you are about to sign (sender, target, value or data).', evidence: ev, safeActions: ['resimulate', 'reject'] });
    }
  }
  if (s.stale) c.add({ category: 'simulation_stale', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Simulation is out of date', explanation: `Simulated ${Math.floor(s.ageMs / 1000)} s ago at block ${s.blockNumber}; state may have changed.`, evidence: ev, safeActions: ['resimulate'] });
  if (s.status === 'reverted') {
    c.add({ category: 'simulation_reverted', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Transaction would fail', explanation: `Simulation reverted${s.revertReason ? `: ${s.revertReason}` : ''}. Sending it would likely cost a network fee and do nothing.`, evidence: ev, safeActions: ['reject', 'inspect'] });
  }
}

/** Uniswap SwapRouter02 recipient sentinels: MSG_SENDER (address(1)) and ADDRESS_THIS (address(2)). */
const ROUTER_SENTINELS = new Set<string>([UR_MSG_SENDER, UR_ADDRESS_THIS]);
const YEAR_S = 365n * 86400n;

/** "12.5 %" for a router portion (exact; integer math). */
function portionText(p: { value: bigint; denominator: bigint }): string {
  const tenThousandths = (p.value * 10_000n) / p.denominator;
  return `${tenThousandths / 100n}.${(tenThousandths % 100n).toString().padStart(2, '0')} %`;
}

function approvalFindings(c: Collector, node: DecodedCall, ctx: AnalysisContext, sender?: `0x${string}`): void {
  const intent = ctx.intent;
  const ev = (extra: Record<string, string> = {}) => ({ target: node.target, function: node.functionName ?? 'unknown', ...(node.command ? { command: `#${node.command.index} ${node.command.name}${node.command.allowRevert ? ' (may fail silently)' : ''}` } : {}), ...extra });
  const nowS = BigInt(Math.floor(ctx.now / 1000));
  if (node.malformed) {
    c.add({ category: 'malformed_calldata', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Request data is malformed', explanation: `${node.error ?? 'The call data does not follow its format.'} A legitimate app does not produce this.`, evidence: ev(), safeActions: ['reject', 'inspect'] });
    return;
  }
  // Permit2 expirations and signature deadlines, the same rules for calldata and EIP-712 signatures.
  if ((node.kind === 'permit2_approve' || node.kind === 'permit2_permit') && node.expiration !== undefined && node.amount !== 0n) {
    if (node.expiration > nowS + YEAR_S) {
      c.add({ category: 'expired_or_long_permit', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Long-lived permission', explanation: 'This permission stays valid for more than a year unless revoked.', evidence: ev({ expiration: node.expiration.toString() }), safeActions: ['edit_amount', 'inspect'] });
    }
  }
  if (node.deadline !== undefined && node.deadline < nowS && node.kind !== 'router_execute') {
    c.add({ category: 'expired_or_long_permit', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Signature deadline already passed', explanation: 'The deadline is in the past; this part should be refused on chain.', evidence: ev({ deadline: node.deadline.toString() }), safeActions: ['reject'] });
  }
  switch (node.kind) {
    case 'erc20_approve':
    case 'erc20_increase_allowance':
    case 'permit2_approve':
    case 'erc2612_permit':
    case 'permit2_permit': {
      const unlimited = isUnlimited(node.kind, node.amount);
      if (node.amount === 0n && (node.kind === 'erc20_approve' || node.kind === 'permit2_approve')) {
        c.add({ category: 'approval', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Revokes an approval', explanation: `Sets the allowance of ${node.spender} on ${node.token} to zero.`, evidence: ev({ spender: node.spender ?? '' }), safeActions: ['inspect'] });
        break;
      }
      if (unlimited) {
        c.add({ category: 'unlimited_approval', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Unlimited token approval', explanation: `${node.spender} could move any amount of this token from your wallet, now and in the future, until you revoke it.`, evidence: ev({ spender: node.spender ?? '', token: node.token ?? '', amount: String(node.amount) }), safeActions: ['edit_amount', 'reject', 'verify_independently'] });
      } else {
        c.add({ category: 'approval', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Token approval', explanation: `Allows ${node.spender} to move up to ${node.amount} base units of ${node.token}.`, evidence: ev({ spender: node.spender ?? '', amount: String(node.amount) }), safeActions: ['inspect'] });
      }
      if ((node.kind === 'erc2612_permit' || node.kind === 'permit2_permit') && !c.findings.some((f) => f.category === 'permit_signature' && f.evidence.target === node.target)) {
        c.add({ category: 'permit_signature', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Uses a permit signature', explanation: 'A signed permit grants an allowance without a separate approval transaction.', evidence: ev(), safeActions: ['inspect'] });
      }
      if (intent?.spender && node.spender && lc(intent.spender) !== node.spender) {
        c.add({ category: 'unexpected_spender', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Spender is not the one you expected', explanation: `You expected ${intent.spender}, but this approves ${node.spender}.`, evidence: ev({ expected: intent.spender, actual: node.spender }), safeActions: ['reject', 'verify_independently'] });
      } else if (intent && intent.kind !== 'approve' && intent.kind !== 'swap' && node.spender) {
        c.add({ category: 'unexpected_spender', severity: 'high', basis: 'heuristic', confidence: 'medium', title: 'Unexpected approval', explanation: `You started a ${intent.kind}, but this request grants an approval to ${node.spender}.`, evidence: ev({ intent: intent.kind }), safeActions: ['reject', 'inspect'] });
      }
      break;
    }
    case 'nft_permit':
      c.add({ category: 'operator_approval', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Approves an NFT by signature', explanation: `${node.spender} could transfer this NFT (for example a liquidity position)${node.token && node.token !== node.target ? ` of ${node.token}` : ''}.`, evidence: ev({ spender: node.spender ?? '', tokenId: String(node.args.tokenId ?? '') }), safeActions: ['inspect', 'verify_independently'] });
      if (intent?.spender && node.spender && lc(intent.spender) !== node.spender) {
        c.add({ category: 'unexpected_spender', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Spender is not the one you expected', explanation: `You expected ${intent.spender}, but this approves ${node.spender}.`, evidence: ev({ expected: intent.spender, actual: node.spender }), safeActions: ['reject', 'verify_independently'] });
      }
      break;
    case 'permit2_transfer_from':
      c.add({ category: 'token_movement', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Moves tokens through Permit2', explanation: `Pulls ${node.amount ?? '?'} base units of ${node.token ?? 'a token'} from ${node.from === UR_MSG_SENDER ? 'you' : node.from} to ${node.recipient === UR_ADDRESS_THIS ? 'the router' : node.recipient === UR_MSG_SENDER ? 'you' : node.recipient}, using an existing Permit2 allowance.`, evidence: ev({ token: node.token ?? '', recipient: node.recipient ?? '', amount: String(node.amount ?? '') }), safeActions: ['inspect'] });
      if (intent?.recipient && node.recipient && !ROUTER_SENTINELS.has(node.recipient) && node.recipient !== node.target && lc(intent.recipient) !== node.recipient && intent.kind === 'transfer') {
        c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Recipient is not the one you expected', explanation: `You expected ${intent.recipient}, but tokens go to ${node.recipient}.`, evidence: ev({ expected: intent.recipient, actual: node.recipient }), safeActions: ['reject', 'verify_independently'] });
      }
      break;
    case 'permit2_lockdown':
    case 'permit2_invalidate':
      if (node.kind === 'permit2_invalidate') c.add({ category: 'revocation', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Revokes Permit2 permissions', explanation: node.spender ? `Removes the Permit2 allowance or pending signatures of ${node.spender}${node.token ? ` on ${node.token}` : ''}.` : 'Invalidates pending Permit2 signatures.', evidence: ev({ spender: node.spender ?? '' }), safeActions: ['inspect'] });
      break;
    case 'router_execute':
      if (node.error) c.add({ category: node.error.includes('nested') ? 'nesting_limit' : 'malformed_calldata', severity: 'medium', basis: 'evidence', confidence: 'high', title: node.error.includes('nested') ? 'Too deeply nested to analyze' : 'Router plan is malformed', explanation: node.error, evidence: ev(), safeActions: ['reject', 'inspect'] });
      if (node.nonCanonical) c.add({ category: 'malformed_calldata', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Unusual encoding', explanation: 'The call data uses non-standard offsets. Standard libraries do not produce this; the contract reads it the way it is decoded here, but other tools may show something different.', evidence: ev(), safeActions: ['inspect'] });
      if (node.trailingBytes) c.add({ category: 'malformed_calldata', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Extra bytes after the call data', explanation: `${node.trailingBytes} bytes follow the standard encoding. The contract ignores them; some apps append an attribution tag this way.`, evidence: ev({ trailingBytes: String(node.trailingBytes) }), safeActions: ['inspect'] });
      if (node.deadline !== undefined && node.deadline < nowS) c.add({ category: 'expired_or_long_permit', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Deadline already passed', explanation: 'The router refuses transactions after their deadline; this one would revert.', evidence: ev({ deadline: node.deadline.toString() }), safeActions: ['reject'] });
      {
        const soft = (node.children ?? []).filter((k) => k.command?.allowRevert);
        if (soft.length) c.add({ category: 'allow_revert', severity: 'info', basis: 'evidence', confidence: 'high', title: `${soft.length} step${soft.length > 1 ? 's' : ''} may fail without stopping the transaction`, explanation: `Marked allow-revert: ${soft.map((k) => `#${k.command!.index} ${k.command!.name}`).join(', ')}. If such a step fails, the rest still runs.`, evidence: ev(), safeActions: ['inspect'] });
      }
      break;
    case 'router_check':
      if (node.command?.allowRevert) c.add({ category: 'allow_revert', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'A balance check is allowed to fail', explanation: 'BALANCE_CHECK_ERC20 is marked allow-revert, so the minimum it claims to enforce is not enforced.', evidence: ev({ token: node.token ?? '', minBalance: String(node.amountMin ?? '') }), safeActions: ['reject', 'inspect'] });
      break;
    case 'swap_v4':
      c.add({ category: 'unknown_call', severity: node.error ? 'medium' : 'low', basis: 'unknown', confidence: 'high', title: node.error ? 'V4 swap step is not standard' : 'V4 swap checked at header level only', explanation: node.error ?? `Actions: ${(node.actions ?? []).join(', ')}. Payout recipients are checked; amounts and minimum output inside V4 swap steps are not.`, evidence: ev({ actions: (node.actions ?? []).join(',') }), safeActions: ['inspect', 'verify_independently'] });
      break;
    case 'position_call':
      c.add({ category: 'unknown_call', severity: 'low', basis: 'unknown', confidence: 'high', title: 'Liquidity position call not itemized', explanation: node.error ?? 'Raw call to a position manager.', evidence: ev({ selector: node.selector ?? '' }), safeActions: ['inspect', 'verify_independently'] });
      break;
    case 'set_approval_for_all':
      if (node.approved) {
        c.add({ category: 'operator_approval', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Approval for all items in a collection', explanation: `${node.spender} could transfer every NFT/token you hold in ${node.token}.`, evidence: ev({ operator: node.spender ?? '' }), safeActions: ['reject', 'verify_independently'] });
      }
      break;
    case 'erc20_transfer':
    case 'erc20_transfer_from':
    case 'nft_safe_transfer':
    case 'native_transfer':
    case 'swap':
    case 'router_misc':
    case 'router_payout':
    case 'bridge':
      if (intent?.recipient && node.recipient && lc(intent.recipient) !== node.recipient && !((node.kind === 'router_misc' || node.kind === 'router_payout' || node.kind === 'swap') && (node.recipient === node.target || ROUTER_SENTINELS.has(node.recipient)))) {
        c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Recipient is not the one you expected', explanation: `You expected ${intent.recipient}, but funds go to ${node.recipient}.`, evidence: ev({ expected: intent.recipient, actual: node.recipient }), safeActions: ['reject', 'verify_independently'] });
      }
      // Funds nobody can ever move again (live test 2026-12-22: both passed as "no known risk").
      if ((node.kind === 'native_transfer' || node.kind === 'erc20_transfer' || node.kind === 'erc20_transfer_from' || node.kind === 'nft_safe_transfer') && node.recipient) {
        if (BURN_ADDRESSES.has(node.recipient)) {
          c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Sends to a burn address', explanation: `${node.recipient} is a burn address: nobody holds its key. Anything sent there is lost for good.`, evidence: ev({ recipient: node.recipient }), safeActions: ['reject'] });
        } else if (node.kind !== 'native_transfer' && node.token && node.recipient === node.token) {
          c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Sends tokens to the token contract itself', explanation: `The recipient is the token contract ${node.token}. Tokens sent to their own contract are almost always lost.`, evidence: ev({ token: node.token, recipient: node.recipient }), safeActions: ['reject', 'verify_independently'] });
        }
      }
      if (node.kind === 'bridge' && typeof node.args.xchain === 'string') xchainFindings(c, node, nowS, sender, intent, ev);
      // Relay depository: the calldata binds an order id, not a recipient. Say so instead of implying a checked recipient.
      if (node.kind === 'bridge' && node.args.relayOrderId !== undefined) {
        c.add({ category: 'token_movement', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Recipient is set by the bridge order, not by this transaction', explanation: `This deposit names only the order ${String(node.args.relayOrderId)}. Where the funds are paid out is part of the provider's off-chain order; compare it with your request before signing.`, evidence: ev({ orderId: String(node.args.relayOrderId) }), safeActions: ['inspect', 'verify_independently'] });
      }
      if (node.kind === 'bridge' && (node.functionName === 'deposit' || node.functionName === 'depositV3') && node.args.inputAmount !== undefined && !node.recipient) {
        c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Bridge recipient is not an EVM address', explanation: 'The deposit names a recipient that is not an address on an EVM chain. Funds could be unrecoverable.', evidence: ev(), safeActions: ['reject'] });
      }
      // No stated intent (e.g. a site-initiated review): output of a swap/sweep/unwrap that leaves the sender is
      // suspicious on its own. Plain transfers are not flagged here: sending to someone else is their purpose.
      if (!intent?.recipient && sender && node.recipient && (node.kind === 'swap' || node.kind === 'router_misc' || node.kind === 'router_payout') && node.recipient !== lc(sender) && node.recipient !== node.target && !ROUTER_SENTINELS.has(node.recipient)) {
        const what = node.kind === 'router_payout' ? (node.portion ? `${portionText(node.portion)} of the router's ${node.token ?? 'token'} balance` : `${node.amount ?? '?'} base units of ${node.token ?? 'a token'}`) : `the output of this ${node.command?.name ?? node.functionName ?? 'call'}`;
        c.add({ category: 'unexpected_recipient', severity: 'medium', basis: 'heuristic', confidence: 'medium', title: node.kind === 'router_payout' ? 'Pays tokens to another address' : 'Output goes to another address', explanation: `${what[0]!.toUpperCase()}${what.slice(1)} is sent to ${node.recipient}, not to the sender ${lc(sender)}. Some apps take a fee this way; a drainer does the same.`, evidence: ev({ sender: lc(sender) ?? '', recipient: node.recipient }), safeActions: ['reject', 'verify_independently'] });
      }
      if (node.kind === 'erc20_transfer_from' && node.from && intent && node.from !== lc(intent.recipient) && intent.kind !== 'transfer') {
        c.add({ category: 'unexpected_recipient', severity: 'medium', basis: 'heuristic', confidence: 'low', title: 'Moves tokens from another address', explanation: `This calls transferFrom on behalf of ${node.from}.`, evidence: ev({ from: node.from }), safeActions: ['inspect'] });
      }
      if (node.kind === 'swap' && node.amountMin === 0n) {
        c.add({ category: 'zero_min_output', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'No minimum output', explanation: 'The swap accepts any output amount, including almost nothing (sandwich/MEV risk).', evidence: ev(), safeActions: ['reject', 'edit_amount'] });
      }
      break;
    case 'locker': {
      const when = (t: bigint | undefined) => (t === undefined ? 'an unknown time' : t >= 10_000_000_000n ? `unix ${t} (far future)` : `${new Date(Number(t) * 1000).toISOString().replace('.000Z', 'Z')}`);
      if (node.functionName === 'lock') {
        c.add({ category: 'time_lock', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Locks tokens until a fixed time', explanation: `${node.amount ?? '?'} base units of ${node.token ?? 'a token'} leave your wallet and cannot be withdrawn by anyone before ${when(node.unlockTime)}. This cannot be undone.`, evidence: ev({ token: node.token ?? '', amount: String(node.amount ?? ''), unlockTime: String(node.unlockTime ?? '') }), safeActions: ['inspect', 'reject'] });
        if (node.unlockTime !== undefined && node.unlockTime <= nowS) c.add({ category: 'time_lock', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Unlock time is already in the past', explanation: 'HoodLock rejects an unlock time that is not in the future; this transaction would fail and still cost gas.', evidence: ev({ unlockTime: String(node.unlockTime) }), safeActions: ['reject'] });
        if (intent?.amount !== undefined && node.amount !== undefined && intent.amount !== node.amount) c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Amount is not the one you entered', explanation: `You entered ${intent.amount} base units, but this locks ${node.amount}.`, evidence: ev({ expected: String(intent.amount), actual: String(node.amount) }), safeActions: ['reject'] });
        if (intent?.token && node.token && lc(intent.token) !== node.token) c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Token is not the one you chose', explanation: `You chose ${intent.token}, but this locks ${node.token}.`, evidence: ev({ expected: intent.token, actual: node.token }), safeActions: ['reject'] });
      } else if (node.functionName === 'extend') {
        c.add({ category: 'time_lock', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Extends a lock', explanation: `Lock #${node.lockId ?? '?'} moves its unlock time to ${when(node.unlockTime)}. A lock can never be shortened again.`, evidence: ev({ lockId: String(node.lockId ?? ''), unlockTime: String(node.unlockTime ?? '') }), safeActions: ['inspect', 'reject'] });
      } else if (node.functionName === 'withdraw') {
        c.add({ category: 'token_movement', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Withdraws an unlocked lock', explanation: `Lock #${node.lockId ?? '?'} pays its full recorded amount to the lock owner. Fails if the unlock time has not passed.`, evidence: ev({ lockId: String(node.lockId ?? '') }), safeActions: ['inspect'] });
      } else if (node.functionName === 'transferLockOwnership') {
        const toSelf = sender && node.recipient === lc(sender);
        c.add({ category: 'unexpected_recipient', severity: toSelf ? 'info' : 'high', basis: 'evidence', confidence: 'high', title: 'Hands a lock to another owner', explanation: `Lock #${node.lockId ?? '?'} would belong to ${node.recipient}. The new owner alone can withdraw it after unlock.`, evidence: ev({ lockId: String(node.lockId ?? ''), newOwner: node.recipient ?? '' }), safeActions: ['reject', 'verify_independently'] });
      }
      break;
    }
    case 'stealth_announce':
      stealthAnnounceFindings(c, node, ctx, ev);
      break;
    case 'stealth_register':
      stealthRegisterFindings(c, node, ctx, ev, sender);
      break;
    case 'multicall':
      if (node.error) c.add({ category: 'nesting_limit', severity: 'medium', basis: 'unknown', confidence: 'high', title: 'Too deeply nested to analyze', explanation: node.error, evidence: ev(), safeActions: ['reject', 'inspect'] });
      break;
    case 'unknown':
      if (node.command) c.add({ category: 'unknown_call', severity: 'low', basis: 'unknown', confidence: 'high', title: 'Unrecognized router command', explanation: `${node.error ?? `Command ${node.command.name} is not decoded.`} Its effect is unknown.`, evidence: ev({ byte: `0x${node.command.byte.toString(16).padStart(2, '0')}` }), safeActions: ['inspect', 'verify_independently'] });
      else if (!node.selector) c.add({ category: 'unknown_call', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Empty transaction', explanation: `Sends 0 ETH to ${node.target} with no data. It moves no funds, but it still costs a network fee.`, evidence: ev(), safeActions: ['inspect'] });
      else c.add({ category: 'unknown_call', severity: 'low', basis: 'unknown', confidence: 'high', title: 'Unrecognized function', explanation: `Could not decode call ${node.selector ?? '(no data)'} on ${node.target}. Its effect is unknown.`, evidence: ev({ selector: node.selector ?? '' }), safeActions: ['inspect', 'verify_independently'] });
      break;
  }
}

const SCHEME_1 = 1n;
type Ev = (extra?: Record<string, string>) => Record<string, string>;

function validMeta(meta: unknown): boolean {
  try {
    parseStealthMetaAddress(String(meta));
    return true;
  } catch {
    return false;
  }
}

function stealthAnnounceFindings(c: Collector, node: DecodedCall, ctx: AnalysisContext, ev: Ev): void {
  const a = node.args as { schemeId: bigint; stealthAddress: string; ephemeralPubKey: Hex; metadata: Hex };
  const canonical = stealthDeployment(ctx.chainId)?.announcer.toLowerCase();
  const md = parseAnnouncementMetadata(a.metadata);
  const claimed = md.token && md.value !== undefined ? ` The metadata also states token ${md.token} and value ${md.value} (the sender's claim; the transfer itself is what counts).` : '';
  c.add({ category: 'stealth_announcement', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Announces a stealth payment', explanation: `Publishes a permanent public record that something was sent to ${a.stealthAddress}, with the one-time key the recipient needs to find it. Your account is recorded as the caller. This call moves no funds.${claimed}`, evidence: ev({ stealthAddress: a.stealthAddress, schemeId: String(a.schemeId), viewTag: md.viewTag === undefined ? '' : String(md.viewTag) }), safeActions: ['inspect'] });
  if (canonical && node.target !== canonical) {
    c.add({ category: 'stealth_announcement', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Not the standard announcer contract', explanation: `This announce() goes to ${node.target}, not the ERC-5564 announcer ${canonical}. Recipients scan the standard contract, so they may never find this payment.`, evidence: ev({ expected: canonical }), safeActions: ['reject', 'verify_independently'] });
  } else if (!canonical) {
    c.add({ category: 'stealth_announcement', severity: 'low', basis: 'unknown', confidence: 'medium', title: 'No verified announcer on this network', explanation: `OMEGA has not verified an ERC-5564 announcer on chain ${ctx.chainId}; recipients may not scan ${node.target}.`, evidence: ev(), safeActions: ['verify_independently'] });
  }
  if (a.schemeId !== SCHEME_1) {
    c.add({ category: 'stealth_announcement', severity: 'low', basis: 'unknown', confidence: 'high', title: 'Unknown stealth scheme', explanation: `Scheme ${a.schemeId} is not secp256k1 with view tags (scheme 1). Its keys cannot be checked here.`, evidence: ev({ schemeId: String(a.schemeId) }), safeActions: ['inspect'] });
    return;
  }
  let keyOk = true;
  try {
    normalizePublicKey(a.ephemeralPubKey);
  } catch {
    keyOk = false;
  }
  if (!keyOk || a.ephemeralPubKey.length !== 68) {
    c.add({ category: 'malformed_calldata', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Announcement key is not a valid public key', explanation: 'Scheme 1 needs a 33-byte compressed secp256k1 ephemeral key. With this one the recipient cannot find or spend the payment.', evidence: ev({ ephemeralPubKey: a.ephemeralPubKey.slice(0, 80) }), safeActions: ['reject'] });
  }
  if (md.viewTag === undefined) {
    c.add({ category: 'malformed_calldata', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Announcement has no view tag', explanation: 'ERC-5564 requires the first metadata byte to be the view tag. Recipients that rely on it will skip this payment.', evidence: ev(), safeActions: ['reject'] });
  }
}

function stealthRegisterFindings(c: Collector, node: DecodedCall, ctx: AnalysisContext, ev: Ev, sender?: `0x${string}`): void {
  const canonical = stealthDeployment(ctx.chainId)?.registry.toLowerCase();
  if (canonical && node.target !== canonical) {
    c.add({ category: 'stealth_registration', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Not the standard stealth registry', explanation: `This goes to ${node.target}, not the ERC-6538 registry ${canonical}. Senders look up meta-addresses in the standard registry.`, evidence: ev({ expected: canonical }), safeActions: ['reject', 'verify_independently'] });
  }
  if (node.functionName === 'incrementNonce') {
    c.add({ category: 'stealth_registration', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Cancels pending registry signatures', explanation: 'Raises your registry nonce, so registration signatures you gave earlier can no longer be used.', evidence: ev(), safeActions: ['inspect'] });
    return;
  }
  const a = node.args as { schemeId: bigint; stealthMetaAddress: Hex; registrant?: string };
  const forOther = node.functionName === 'registerKeysOnBehalf' && a.registrant && (!sender || a.registrant !== sender.toLowerCase());
  c.add({ category: 'stealth_registration', severity: 'low', basis: 'evidence', confidence: 'high', title: forOther ? 'Publishes a stealth meta-address for another account' : 'Publishes your stealth meta-address', explanation: `${forOther ? `Uses ${a.registrant}'s signature to publish` : 'Publishes'} a stealth meta-address in a public registry. Anyone can look it up and pay fresh stealth addresses, and the account stays publicly linked to the meta-address (an entry can be replaced, not removed from history). It does not reveal which payments arrive.`, evidence: ev({ schemeId: String(a.schemeId), ...(a.registrant ? { registrant: a.registrant } : {}) }), safeActions: ['inspect'] });
  if (a.schemeId === SCHEME_1 && !validMeta(a.stealthMetaAddress)) {
    c.add({ category: 'malformed_calldata', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Stealth meta-address is malformed', explanation: 'For scheme 1 it must be one or two valid compressed secp256k1 public keys (33 or 66 bytes). Payments computed from this entry could be lost.', evidence: ev({ length: String((String(a.stealthMetaAddress).length - 2) / 2) }), safeActions: ['reject'] });
  }
}

/** "0.001 ETH" from base units, using the chain's native currency; exact wei stays in the evidence. */
export function nativeAmount(wei: bigint, chainId: number): string {
  const native = getReadableChain(chainId)?.nativeCurrency;
  return native ? `${formatUnits(wei, native.decimals)} ${native.symbol}` : `${wei.toString()} wei (native currency of unknown chain ${chainId})`;
}

export function analyzeTransaction(tx: TxInput, ctx: AnalysisContext): AnalysisReport {
  const c = new Collector();
  let decoded: DecodedCall;
  try {
    decoded = decodeCalldata(tx.to, tx.data, tx.value ?? 0n, 0, ctx.privacy ? { privacy: ctx.privacy } : {});
  } catch (e) {
    return finish(c, ctx, false, {}, [`Decoding failed: ${(e as Error).message}`]);
  }
  const nodes = flattenCalls(decoded);
  for (const n of nodes) approvalFindings(c, n, ctx, tx.from);
  for (const n of nodes) privacyFindings(c, n, ctx, tx);
  if ((tx.value ?? 0n) > 0n && decoded.kind !== 'native_transfer') {
    const v = tx.value ?? 0n;
    const amount = nativeAmount(v, ctx.chainId);
    if (NON_PAYABLE_KINDS.has(decoded.kind) || (decoded.kind === 'locker' && decoded.functionName !== 'lock')) {
      // ERC-20/721/permit functions are not payable. Value attached to one is either a mistake or a native transfer
      // dressed up as a harmless call (e.g. a "revoke" that really sends ETH to an EOA): red team RT-A1.
      c.add({ category: 'native_value', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Sends native currency with a function that does not take it', explanation: `${decoded.functionName ?? 'This function'} is not payable in its standard, yet this request also sends ${amount} to ${tx.to}. A real token contract would reject it; an ordinary account would simply receive the money.`, evidence: { amount, valueWei: `${v.toString()} wei`, function: decoded.functionName ?? 'unknown' }, safeActions: ['reject', 'verify_independently'] });
    } else {
      c.add({ category: 'native_value', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Sends native currency', explanation: `This call also sends ${amount} to the contract.`, evidence: { amount, valueWei: `${v.toString()} wei` }, safeActions: ['inspect'] });
    }
  }
  const info = ctx.contractInfo?.(tx.to.toLowerCase() as `0x${string}`);
  if (decoded.kind !== 'native_transfer') {
    if (info?.verification === 'unverified') {
      c.add({ category: 'unverified_contract', severity: 'medium', basis: 'heuristic', confidence: 'medium', title: 'Contract source is not verified', explanation: `${tx.to} has no verified source code, so its behavior cannot be reviewed.`, evidence: { target: tx.to }, safeActions: ['verify_independently', 'reject'] });
    } else if (!info || info.verification === 'unknown') {
      c.add({ category: 'unverified_contract', severity: 'info', basis: 'unknown', confidence: 'low', title: 'Contract verification status unknown', explanation: 'We could not check whether this contract has verified source code.', evidence: { target: tx.to }, safeActions: ['verify_independently'] });
    }
  }
  const parties = counterparties(decoded, tx.from);
  contextChecks(c, ctx, parties.filter((p) => !p.sentinel).map((p) => p.address), parties);
  simulationChecks(c, ctx, tx);
  const analyzable = !(decoded.kind === 'unknown' && !info && !ctx.simulation);
  return finish(c, ctx, analyzable, { decoded }, ctx.simulation?.limitations ? [...ctx.simulation.limitations] : []);
}

export function analyzeTypedData(t: TypedDataInput, ctx: AnalysisContext): AnalysisReport {
  const c = new Collector();
  const d = decodeTypedData(t);
  if (d.chainId !== undefined && d.chainId !== ctx.chainId) {
    c.add({ category: 'wrong_chain', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Signature is for a different network', explanation: `The signature domain is chain ${d.chainId}, not ${ctx.chainId}.`, evidence: { domainChain: String(d.chainId) }, safeActions: ['reject'] });
  }
  // Red team EXT-T1: one address now holds funds on Robinhood Chain and Base. A contract-bound domain without chainId
  // signs for every network where that contract address exists.
  if (d.chainId === undefined && d.verifyingContract && d.kind !== 'stealth_key_derivation') {
    c.add({ category: 'wrong_chain', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Signature is valid on every network', explanation: `The signature domain names contract ${d.verifyingContract} but no chain, so it can be used on any network where that address exists, not only chain ${ctx.chainId}.`, evidence: { verifyingContract: d.verifyingContract }, safeActions: ['verify_independently', 'reject'] });
  }
  if (d.kind === 'stealth_key_derivation') {
    if (ctx.stealthKeyRequestFromOmega) {
      c.add({ category: 'stealth_key_request', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Creates your stealth keys', explanation: 'This signature becomes your stealth spending and viewing keys. It stays on this device; signing again later recreates the same keys.', evidence: { account: d.stealth?.account ?? '' }, safeActions: ['inspect'] });
    } else {
      c.add({ category: 'stealth_key_request', severity: 'critical', basis: 'evidence', confidence: 'high', title: 'This signature would hand over your stealth payments', explanation: "Signing OMEGA's stealth-key message produces your stealth spending and viewing keys. Whoever receives the signature can see and move every payment sent to your stealth addresses. OMEGA asks for it only on its own key setup screen.", evidence: { account: d.stealth?.account ?? '' }, safeActions: ['reject'] });
    }
    return finish(c, ctx, true, { decodedTypedData: d }, []);
  }
  if (d.kind === 'erc6538_registry_entry') {
    const canonical = stealthDeployment(ctx.chainId)?.registry.toLowerCase();
    c.add({ category: 'stealth_registration', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Lets anyone publish a stealth meta-address for you', explanation: 'Whoever holds this signature can register the meta-address below for your account in the public ERC-6538 registry, linking the two. Raising your registry nonce cancels it.', evidence: { stealthMetaAddress: String(d.stealth?.stealthMetaAddress ?? '').slice(0, 140), nonce: String(d.stealth?.nonce ?? '') }, safeActions: ['inspect'] });
    if (canonical && d.verifyingContract && d.verifyingContract !== canonical) c.add({ category: 'stealth_registration', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Not the standard stealth registry', explanation: `The signature is for ${d.verifyingContract}, not the ERC-6538 registry ${canonical}.`, evidence: { verifyingContract: d.verifyingContract }, safeActions: ['reject', 'verify_independently'] });
    if (d.stealth?.schemeId === SCHEME_1 && !validMeta(d.stealth.stealthMetaAddress)) c.add({ category: 'malformed_calldata', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Stealth meta-address is malformed', explanation: 'Payments computed from this entry could be lost.', evidence: {}, safeActions: ['reject'] });
    return finish(c, ctx, true, { decodedTypedData: d }, ['Off-chain signatures can be submitted later by anyone who holds them.']);
  }
  if (d.kind === 'unknown') {
    c.add({ category: 'unknown_call', severity: 'low', basis: 'unknown', confidence: 'high', title: 'Unrecognized signature request', explanation: `Message type "${t.primaryType}" is not a known permit format. Its effect is unknown.`, evidence: { primaryType: t.primaryType }, safeActions: ['inspect', 'verify_independently'] });
    contextChecks(c, ctx, [d.verifyingContract]);
    return finish(c, ctx, true, { decodedTypedData: d }, []);
  }
  const nowS = BigInt(Math.floor(ctx.now / 1000));
  for (const a of d.approvals) {
    const kind = d.kind === 'erc2612_permit' || d.kind === 'dai_permit' ? 'erc2612_permit' : 'permit2_permit';
    approvalFindings(c, { kind, target: (d.verifyingContract ?? '0x') as `0x${string}`, selector: null, functionName: t.primaryType, args: {}, depth: 0, standardAssumed: true, spender: a.spender, ...(a.token ? { token: a.token } : {}), ...(a.amount !== undefined ? { amount: a.amount } : {}), ...(kind === 'permit2_permit' && a.expiration !== undefined ? { expiration: a.expiration } : {}) }, ctx);
    if (kind !== 'permit2_permit' && a.expiration !== undefined && a.expiration > nowS + YEAR_S) {
      c.add({ category: 'expired_or_long_permit', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Long-lived permission', explanation: 'This permission stays valid for more than a year unless revoked.', evidence: { expiration: a.expiration.toString() }, safeActions: ['edit_amount', 'inspect'] });
    }
  }
  if (d.deadline !== undefined && d.deadline < nowS) {
    c.add({ category: 'expired_or_long_permit', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Signature deadline already passed', explanation: 'The deadline is in the past; the signature should be unusable.', evidence: { deadline: d.deadline.toString() }, safeActions: ['reject'] });
  }
  if (d.kind === 'permit2_transfer_from') {
    c.add({ category: 'permit_signature', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Signature lets a contract move tokens once', explanation: 'A Permit2 transfer signature lets the spender pull tokens directly when submitted.', evidence: {}, safeActions: ['inspect', 'verify_independently'] });
  }
  contextChecks(c, ctx, [d.verifyingContract, ...d.approvals.map((a) => a.spender)], [...(d.verifyingContract ? [{ address: d.verifyingContract, role: 'verifying_contract' as const, via: t.primaryType }] : []), ...d.approvals.map((a) => ({ address: a.spender, role: 'spender' as const, via: t.primaryType }))]);
  return finish(c, ctx, true, { decodedTypedData: d }, ['Off-chain signatures can be submitted later by anyone who holds them.']);
}

/** Omega's own bridge (contracts/src/xchain): what each step does with money, in plain words. */
function xchainFindings(c: { add: (f: any) => void }, node: DecodedCall, nowS: bigint, sender: string | undefined, intent: UserIntent | undefined, ev: (x?: Record<string, string>) => unknown): void {
  const step = node.args.xchain as string;
  if (step === 'open') {
    const fd = node.args.fillDeadline as bigint;
    c.add({ category: 'token_movement', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Held by the Omega bridge until delivery', explanation: `${node.amount ?? '?'} base units leave your wallet into the Omega bridge contract. A relayer must pay the recipient exactly ${String(node.args.outputAmount)} base units on the other chain by unix ${fd}; only then, after the chains confirm it, is your deposit paid out. If nobody does, you get everything back, the Omega fee included.`, evidence: ev({ fillDeadline: String(fd), outputAmount: String(node.args.outputAmount) }), safeActions: ['inspect'] });
    if (fd <= nowS) c.add({ category: 'expired_or_long_permit', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Fill deadline already passed', explanation: 'The bridge refuses a transfer whose deadline is not in the future; this would fail.', evidence: ev({ fillDeadline: String(fd) }), safeActions: ['reject'] });
    if (node.deadline !== undefined && node.deadline < nowS) c.add({ category: 'expired_or_long_permit', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Deadline already passed', explanation: 'The bridge refuses this request after its deadline; it would fail.', evidence: ev({ deadline: String(node.deadline) }), safeActions: ['reject'] });
    if (intent?.amount !== undefined && node.amount !== undefined && intent.amount !== node.amount) c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Amount is not the one you entered', explanation: `You entered ${intent.amount} base units, but this sends ${node.amount}.`, evidence: ev({ expected: String(intent.amount), actual: String(node.amount) }), safeActions: ['reject'] });
  } else if (step === 'fill') {
    c.add({ category: 'token_movement', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'You pay a bridge transfer from your own funds', explanation: `This is the relayer side of an Omega bridge transfer: ${node.amount ?? '?'} base units go from your wallet to ${node.recipient}. You are repaid on the other chain only after the chains confirm it, and only if that transfer really exists there. Wallets of ordinary users never need to sign this.`, evidence: ev({ repayTo: String(node.args.repayTo), intentId: String(node.args.intentId) }), safeActions: ['reject', 'verify_independently'] });
  } else if (step === 'cancel') {
    c.add({ category: 'token_movement', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Closes an unfilled bridge transfer', explanation: `Nobody filled it in time. This closes it and sends a message back; the full ${node.amount ?? '?'} base units then return to ${node.recipient} on the other chain. Anyone may send this; it moves no money of yours except the network fee for the message.`, evidence: ev({ intentId: String(node.args.intentId) }), safeActions: ['inspect'] });
  } else if (step === 'refund' || step === 'claim') {
    c.add({ category: 'token_movement', severity: 'info', basis: 'evidence', confidence: 'high', title: step === 'refund' ? 'Takes back an unfilled bridge transfer' : 'Collects a bridge payout', explanation: step === 'refund' ? 'Pays the full held amount back to the address that sent it. Fails before the waiting period ends or if the transfer was already settled.' : `Pays what the Omega bridge holds for the sender to ${node.recipient}.`, evidence: ev(), safeActions: ['inspect'] });
    if (step === 'claim' && sender && node.recipient && node.recipient !== sender.toLowerCase() && !intent?.recipient) c.add({ category: 'unexpected_recipient', severity: 'medium', basis: 'heuristic', confidence: 'medium', title: 'Payout goes to another address', explanation: `The payout is sent to ${node.recipient}, not to you.`, evidence: ev({ recipient: node.recipient }), safeActions: ['verify_independently'] });
  } else if (step === 'resend') {
    c.add({ category: 'token_movement', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Sends a bridge result again', explanation: 'The first message about this transfer did not arrive, so this sends the recorded result (paid or closed) to the other chain again. It can never pay twice. Anyone may send this; it moves no money of yours except the network fee for the message.', evidence: ev({ intentId: String(node.args.intentId) }), safeActions: ['inspect'] });
  } else if (step === 'receiveMessage') {
    c.add({ category: 'unknown_call', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Only the chains themselves can send this', explanation: 'Bridge messages are accepted only from the official rollup contracts. Sent from a wallet it always fails. Nobody needs you to sign this.', evidence: ev(), safeActions: ['reject'] });
  }
}
