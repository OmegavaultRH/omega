/**
 * OMEGA privacy pools and shielded actions (contracts/src/privacy/**): decoding. Findings live in analyze.ts.
 *
 * Gating. `deposit`, `withdraw`, `execute` and `retry` are common function names, so a call is decoded as a privacy
 * call only when
 *   - its target is in the known-address list the caller supplies (AnalysisContext.privacy / DecodeOptions.privacy),
 *     in a role that has that function (a pool for deposit/withdraw/ragequit, the registry for createPool..., an
 *     adapter for exitRagequit, the batch contract for execute/refundExpired/retry), or
 *   - with no such match, the calldata is EXACTLY the standard encoding of the privacy function (no trailing bytes,
 *     no odd offsets) and, for `deposit`, the precommitment is a field element. Batch settlement and `markFull` have
 *     generic shapes and are decoded only at a known address.
 * `privacy.recognizedBy` says which rule matched; analyze.ts reports it.
 *
 * Payload formats (Withdrawal.data) come from @omega/chain (privacyPool.ts), the same definitions the SDK encoders
 * use. With a known adapter the adapter's own format is used; otherwise the payload is matched by exact shape.
 */
import { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeFunctionData, toFunctionSelector, type Abi, type AbiFunction, type Hex } from 'viem';
import {
  PRIVACY_POOL_CALL_ABI,
  PRIVACY_REGISTRY_CALL_ABI,
  SHIELDED_BATCH_CALL_ABI,
  SHIELDED_BATCH_INTENT_PARAMS,
  SHIELDED_BRIDGE_ACTION_PARAMS,
  SHIELDED_EXIT_CALL_ABI,
  SHIELDED_SEND_ACTION_PARAMS,
  SHIELDED_SEND_MODE_NOTE,
  SHIELDED_SEND_MODE_STEALTH,
  SHIELDED_SWAP_ACTION_PARAMS,
  SNARK_SCALAR_FIELD,
} from '@omega/chain';
import type { DecodedCall } from './decode.ts';

type A = `0x${string}`;

export interface PrivacyPoolRef {
  address: A;
  /** Pool asset (0x0 = native). Lets findings name the asset and catch a wrong-asset deposit. */
  asset?: A;
  symbol?: string;
  decimals?: number;
}

/**
 * Known OMEGA privacy deployment for the chain being analysed (devnet/mainnet config feeds it). Optional: without it
 * calls are decoded by exact shape only and "unknown pool / adapter" checks are skipped.
 */
export interface PrivacyKnownAddresses {
  pools: readonly PrivacyPoolRef[];
  registry?: A | null;
  adapters?: { swap?: A | null; send?: A | null; bridge?: A | null; batch?: A | null };
  /** Swap routers the fee adapter accepts. When given, a swap or batch intent naming another router is flagged. */
  routers?: readonly A[];
}

export type AdapterRole = 'swap' | 'send' | 'bridge' | 'batch';

export type ShieldedPayload =
  | { format: 'swap'; router: A; poolFee: number; minAmountOut: bigint; deadline: bigint; outputPool: A; outputPrecommitment: bigint; exitCommitment: Hex; maxFeeBps: number }
  | { format: 'send_note'; pool: A; precommitment: bigint; exitCommitment: Hex; strayFields: boolean; maxFeeBps: number }
  | { format: 'send_stealth'; stealthAddress: A; ephemeralPubKey: Hex; viewTag: number; strayFields: boolean; maxFeeBps: number }
  | { format: 'send_bad_mode'; mode: number }
  | { format: 'bridge'; l1Recipient: A; l1Token: A; maxFeeBps: number }
  | { format: 'batch_intent'; epoch: bigint; router: A; poolFee: number; outputPool: A; minAmountOut: bigint; outputPrecommitment: bigint; refundPrecommitment: bigint; exitCommitment: Hex }
  | { format: 'undecoded' };

export interface ShieldedActionInfo {
  payload: ShieldedPayload;
  /** known_adapter: decoded with the format of the adapter the withdrawal pays; shape: matched by exact encoding. */
  matchedBy: 'known_adapter' | 'shape' | 'none';
  /** Role of the recipient in the known-address list, when listed. */
  adapterRole?: AdapterRole;
  dataBytes: number;
  error?: string;
}

export interface PrivacyCallInfo {
  recognizedBy: 'known_address' | 'call_shape';
  /** Known-address list was supplied (so "not listed" is meaningful). */
  listProvided: boolean;
  contract: 'pool' | 'registry' | 'adapter' | 'batch';
  poolKind?: 'classical' | 'quantum_auth';
  /** Pool the call concerns (target for pool calls, `pool` argument for exits / markFull). */
  pool?: A;
  poolListed?: boolean;
  poolRef?: PrivacyPoolRef;
  deposit?: { asset: A; value: bigint; precommitment: bigint };
  withdrawal?: { processor: A; recipient: A; feeRecipient: A; relayFee: bigint; data: Hex; dataBytes: number; recipientRole?: AdapterRole };
  /** Public signals: [newCommitment, nullifierHash, withdrawnValue, stateRoot, aspRoot, context(, authKeyHash)]. */
  signals?: { newCommitment: bigint; nullifierHash: bigint; withdrawnValue: bigint; stateRoot: bigint; aspRoot: bigint; context: bigint; authKeyHash?: bigint };
  action?: ShieldedActionInfo;
  ragequit?: { value: bigint; label: bigint; salt?: Hex };
  poolConfig?: { asset: A; vettingFeeBps: number; feeSink: A; aspPostman: A; minDeposit: bigint };
  batch?: { id: Hex; include?: boolean[]; index?: bigint; claim?: boolean };
}

const lc = (a: unknown) => String(a).toLowerCase() as A;
const ZERO: A = '0x0000000000000000000000000000000000000000';
const isField = (x: bigint) => x > 0n && x < SNARK_SCALAR_FIELD;

function selectorsOf(abi: Abi): Set<string> {
  return new Set(abi.filter((x): x is AbiFunction => x.type === 'function').map((f) => toFunctionSelector(f).toLowerCase()));
}
const POOL_SEL = selectorsOf(PRIVACY_POOL_CALL_ABI);
const REGISTRY_SEL = selectorsOf(PRIVACY_REGISTRY_CALL_ABI);
const EXIT_SEL = selectorsOf(SHIELDED_EXIT_CALL_ABI);
const BATCH_SEL = selectorsOf(SHIELDED_BATCH_CALL_ABI);
const DEPOSIT_SEL = toFunctionSelector('deposit(address,uint256,uint256)');
/** Selectors whose shape is too generic to decode away from a known address. */
const ADDRESS_ONLY = new Set<string>([...BATCH_SEL, toFunctionSelector('markFull(address)')]);

export function poolRefOf(known: PrivacyKnownAddresses | undefined, a: string): PrivacyPoolRef | undefined {
  const x = a.toLowerCase();
  return known?.pools.find((p) => p.address.toLowerCase() === x);
}

export function adapterRoleOf(known: PrivacyKnownAddresses | undefined, a: string): AdapterRole | undefined {
  const ad = known?.adapters;
  if (!ad) return undefined;
  const x = a.toLowerCase();
  for (const r of ['swap', 'send', 'bridge', 'batch'] as const) if (ad[r] && ad[r]!.toLowerCase() === x) return r;
  return undefined;
}

/** Exact standard encoding (what a correct client produces); anything else is not matched by shape. */
function decodeExact(abi: Abi, data: Hex): { functionName: string; args: readonly any[] } | null {
  try {
    const d = decodeFunctionData({ abi, data }) as { functionName: string; args?: readonly unknown[] };
    const enc = encodeFunctionData({ abi, functionName: d.functionName, args: d.args ?? [] } as never);
    if (enc.toLowerCase() !== data.toLowerCase()) return null;
    return { functionName: d.functionName, args: (d.args ?? []) as readonly any[] };
  } catch {
    return null;
  }
}

function decodeLoose(abi: Abi, data: Hex): { functionName: string; args: readonly any[]; canonical: boolean } | null {
  try {
    const d = decodeFunctionData({ abi, data }) as { functionName: string; args?: readonly unknown[] };
    let canonical = false;
    try {
      canonical = encodeFunctionData({ abi, functionName: d.functionName, args: d.args ?? [] } as never).toLowerCase() === data.toLowerCase();
    } catch {
      /* not re-encodable */
    }
    return { functionName: d.functionName, args: (d.args ?? []) as readonly any[], canonical };
  } catch {
    return null;
  }
}

function exactParams<P extends readonly unknown[]>(params: P, data: Hex): any | null {
  try {
    const [v] = decodeAbiParameters(params as never, data) as unknown as [any];
    if (encodeAbiParameters(params as never, [v] as never).toLowerCase() !== data.toLowerCase()) return null;
    return v;
  } catch {
    return null;
  }
}

function payloadAs(role: AdapterRole, data: Hex): ShieldedPayload | null {
  switch (role) {
    case 'swap': {
      const v = exactParams(SHIELDED_SWAP_ACTION_PARAMS, data);
      return v && { format: 'swap', router: lc(v.router), poolFee: Number(v.poolFee), minAmountOut: v.minAmountOut, deadline: v.deadline, outputPool: lc(v.outputPool), outputPrecommitment: v.outputPrecommitment, exitCommitment: v.exitCommitment, maxFeeBps: Number(v.maxFeeBps) };
    }
    case 'send': {
      const v = exactParams(SHIELDED_SEND_ACTION_PARAMS, data);
      if (!v) return null;
      const mode = Number(v.mode);
      if (mode === SHIELDED_SEND_MODE_NOTE) return { format: 'send_note', pool: lc(v.pool), precommitment: v.precommitment, exitCommitment: v.exitCommitment, strayFields: lc(v.stealthAddress) !== ZERO || v.ephemeralPubKey !== '0x' || Number(v.viewTag) !== 0, maxFeeBps: Number(v.maxFeeBps) };
      if (mode === SHIELDED_SEND_MODE_STEALTH) return { format: 'send_stealth', stealthAddress: lc(v.stealthAddress), ephemeralPubKey: v.ephemeralPubKey, viewTag: Number(v.viewTag), strayFields: lc(v.pool) !== ZERO || v.precommitment !== 0n || !/^0x0{64}$/.test(v.exitCommitment), maxFeeBps: Number(v.maxFeeBps) };
      return { format: 'send_bad_mode', mode };
    }
    case 'bridge': {
      const v = exactParams(SHIELDED_BRIDGE_ACTION_PARAMS, data);
      return v && { format: 'bridge', l1Recipient: lc(v.l1Recipient), l1Token: lc(v.l1Token), maxFeeBps: Number(v.maxFeeBps) };
    }
    case 'batch': {
      const v = exactParams(SHIELDED_BATCH_INTENT_PARAMS, data);
      return v && { format: 'batch_intent', epoch: v.epoch, router: lc(v.router), poolFee: Number(v.poolFee), outputPool: lc(v.outputPool), minAmountOut: v.minAmountOut, outputPrecommitment: v.outputPrecommitment, refundPrecommitment: v.refundPrecommitment, exitCommitment: v.exitCommitment };
    }
  }
}

/**
 * Decodes Withdrawal.data. With a known adapter role, only that adapter's format is tried (a payload in another format
 * would revert in the adapter). Otherwise every format is tried by exact shape; static layouts differ in length
 * (bridge 96 B, swap 256 B, batch intent 256 B; swap and batch share a length but not field ranges: a swap's second
 * word is a uint24 fee tier, a batch intent's is a router address, so a real payload re-encodes exactly in only one of
 * them) and the send format is the only dynamic one. Swap / send / bridge end with `uint16 maxFeeBps` (Omega fee cap).
 */
export function decodeShieldedPayload(data: Hex, role?: AdapterRole): ShieldedActionInfo {
  const dataBytes = (data.length - 2) / 2;
  if (role) {
    const p = payloadAs(role, data);
    return p ? { payload: p, matchedBy: 'known_adapter', adapterRole: role, dataBytes } : { payload: { format: 'undecoded' }, matchedBy: 'none', adapterRole: role, dataBytes, error: `The action data is not in the ${role} adapter's format; the adapter would reject it.` };
  }
  for (const r of ['bridge', 'swap', 'batch', 'send'] as const) {
    const p = payloadAs(r, data);
    if (p) return { payload: p, matchedBy: 'shape', dataBytes };
  }
  return { payload: { format: 'undecoded' }, matchedBy: 'none', dataBytes };
}

type Role = 'pool' | 'registry' | 'adapter' | 'batch';

function knownRole(known: PrivacyKnownAddresses | undefined, target: A): Role | undefined {
  if (!known) return undefined;
  if (poolRefOf(known, target)) return 'pool';
  if (known.registry && known.registry.toLowerCase() === target) return 'registry';
  const r = adapterRoleOf(known, target);
  if (r === 'batch') return 'batch';
  if (r) return 'adapter';
  return undefined;
}

function roleAbis(role: Role): { abi: Abi; sel: Set<string>; contract: PrivacyCallInfo['contract'] }[] {
  switch (role) {
    case 'pool':
      return [{ abi: PRIVACY_POOL_CALL_ABI, sel: POOL_SEL, contract: 'pool' }];
    case 'registry':
      return [{ abi: PRIVACY_REGISTRY_CALL_ABI, sel: REGISTRY_SEL, contract: 'registry' }];
    case 'adapter':
      return [{ abi: SHIELDED_EXIT_CALL_ABI, sel: EXIT_SEL, contract: 'adapter' }];
    case 'batch':
      return [{ abi: SHIELDED_BATCH_CALL_ABI, sel: BATCH_SEL, contract: 'batch' }, { abi: SHIELDED_EXIT_CALL_ABI, sel: EXIT_SEL, contract: 'batch' }];
  }
}

const SHAPE_CANDIDATES: { abi: Abi; sel: Set<string>; contract: PrivacyCallInfo['contract'] }[] = [
  { abi: PRIVACY_POOL_CALL_ABI, sel: POOL_SEL, contract: 'pool' },
  { abi: PRIVACY_REGISTRY_CALL_ABI, sel: REGISTRY_SEL, contract: 'registry' },
  { abi: SHIELDED_EXIT_CALL_ABI, sel: EXIT_SEL, contract: 'adapter' },
];

/** Decodes an OMEGA privacy call, or returns null (not a privacy call under the gating rules above). */
export function decodePrivacyCall(target: A, data: Hex, value: bigint, depth: number, known?: PrivacyKnownAddresses): DecodedCall | null {
  const selector = data.slice(0, 10).toLowerCase() as Hex;
  const t = lc(target);
  const role = knownRole(known, t);
  let hit: { functionName: string; args: readonly any[]; contract: PrivacyCallInfo['contract']; recognizedBy: PrivacyCallInfo['recognizedBy']; malformed?: string } | null = null;
  if (role) {
    for (const c of roleAbis(role)) {
      if (!c.sel.has(selector)) continue;
      const d = decodeLoose(c.abi, data);
      if (d) hit = { functionName: d.functionName, args: d.args, contract: c.contract, recognizedBy: 'known_address', ...(d.canonical ? {} : { malformed: 'The call data is not the standard encoding of this function (extra bytes or unusual offsets).' }) };
      else hit = { functionName: '', args: [], contract: c.contract, recognizedBy: 'known_address', malformed: 'The call data is too short or not valid for this function; the contract would reject it.' };
      break;
    }
  }
  if (!hit && !ADDRESS_ONLY.has(selector)) {
    for (const c of SHAPE_CANDIDATES) {
      if (!c.sel.has(selector)) continue;
      const d = decodeExact(c.abi, data);
      if (!d) break;
      if (selector === DEPOSIT_SEL && !isField(d.args[2] as bigint)) break;
      hit = { functionName: d.functionName, args: d.args, contract: c.contract, recognizedBy: 'call_shape' };
      break;
    }
  }
  if (!hit) return null;
  const base: DecodedCall = { target: t, depth, standardAssumed: true, selector, functionName: hit.functionName || null, args: {}, kind: 'unknown' };
  const listProvided = !!known;
  if (hit.malformed && !hit.functionName) return { ...base, kind: kindFor(hit.contract, selector), malformed: true, error: hit.malformed, privacy: { recognizedBy: hit.recognizedBy, listProvided, contract: hit.contract } };
  const a = hit.args;
  const info: PrivacyCallInfo = { recognizedBy: hit.recognizedBy, listProvided, contract: hit.contract };
  const withPool = (p: A): Partial<PrivacyCallInfo> => {
    const ref = poolRefOf(known, p);
    return { pool: p, ...(listProvided ? { poolListed: !!ref } : {}), ...(ref ? { poolRef: ref } : {}) };
  };
  const mal = hit.malformed ? { malformed: true as const, error: hit.malformed } : {};
  switch (hit.functionName) {
    case 'deposit': {
      const d = { asset: lc(a[0]), value: a[1] as bigint, precommitment: a[2] as bigint };
      const ref = poolRefOf(known, t);
      return { ...base, ...mal, kind: 'privacy_deposit', args: { ...d }, token: d.asset, amount: d.value, privacy: { ...info, ...withPool(t), deposit: d, ...(ref ? { poolRef: ref } : {}) } };
    }
    case 'withdraw': {
      const w = a[0] as { processor: string; recipient: string; feeRecipient: string; relayFee: bigint; data: Hex };
      const pub = a[2] as readonly bigint[];
      const pq = pub.length === 7;
      const recipientRole = adapterRoleOf(known, w.recipient);
      const withdrawal = { processor: lc(w.processor), recipient: lc(w.recipient), feeRecipient: lc(w.feeRecipient), relayFee: w.relayFee, data: w.data, dataBytes: (w.data.length - 2) / 2, ...(recipientRole ? { recipientRole } : {}) };
      const signals = { newCommitment: pub[0]!, nullifierHash: pub[1]!, withdrawnValue: pub[2]!, stateRoot: pub[3]!, aspRoot: pub[4]!, context: pub[5]!, ...(pq ? { authKeyHash: pub[6]! } : {}) };
      const action = w.data !== '0x' ? decodeShieldedPayload(w.data, recipientRole) : undefined;
      const ref = poolRefOf(known, t);
      const node: DecodedCall = {
        ...base,
        ...mal,
        kind: 'privacy_withdraw',
        args: { processor: withdrawal.processor, recipient: withdrawal.recipient, feeRecipient: withdrawal.feeRecipient, relayFee: w.relayFee, data: w.data, withdrawnValue: signals.withdrawnValue },
        recipient: withdrawal.recipient,
        amount: signals.withdrawnValue,
        ...(ref?.asset ? { token: lc(ref.asset) } : {}),
        privacy: { ...info, ...withPool(t), poolKind: pq ? 'quantum_auth' : 'classical', withdrawal, signals, ...(action ? { action } : {}) },
      };
      if (action) node.children = [actionNode(node, action, depth + 1)];
      return node;
    }
    case 'ragequit': {
      const pq = a.length === 6;
      // Classical pools (circuit revision 2, red team RT2-P-07): ragequit(proof, pub), pub = [commitment, nullifierHash, value, label, context].
      const pub = pq ? null : (a[1] as readonly bigint[]);
      const value = (pq ? a[0] : pub![2]) as bigint;
      const label = (pq ? a[1] : pub![3]) as bigint;
      return { ...base, ...mal, kind: 'privacy_ragequit', args: { value, label }, amount: value, privacy: { ...info, ...withPool(t), poolKind: pq ? 'quantum_auth' : 'classical', ragequit: { value, label } } };
    }
    case 'createPool':
    case 'createQuantumAuthPool': {
      const c = a[0] as { asset: string; vettingFeeBps: number; feeSink: string; aspPostman: string; minDeposit: bigint };
      const poolConfig = { asset: lc(c.asset), vettingFeeBps: Number(c.vettingFeeBps), feeSink: lc(c.feeSink), aspPostman: lc(c.aspPostman), minDeposit: c.minDeposit };
      return { ...base, ...mal, kind: 'privacy_registry', args: { ...poolConfig }, token: poolConfig.asset, privacy: { ...info, poolKind: hit.functionName === 'createPool' ? 'classical' : 'quantum_auth', poolConfig } };
    }
    case 'markFull':
      return { ...base, ...mal, kind: 'privacy_registry', args: { pool: lc(a[0]) }, privacy: { ...info, ...withPool(lc(a[0])) } };
    case 'exitRagequit':
    case 'exitRagequitPQ': {
      const pool = lc(a[0]);
      const classical = hit.functionName === 'exitRagequit';
      // exitRagequit(pool, proof, pub, salt) since circuit revision 2 (RT2-P-07); exitRagequitPQ keeps the preimage form.
      const pub = classical ? (a[2] as readonly bigint[]) : null;
      const value = (classical ? pub![2] : a[1]) as bigint;
      const label = (classical ? pub![3] : a[2]) as bigint;
      const salt = (classical ? a[3] : a[7]) as Hex;
      return { ...base, ...mal, kind: 'shielded_exit', args: { pool, value, label }, amount: value, privacy: { ...info, ...withPool(pool), poolKind: classical ? 'classical' : 'quantum_auth', ragequit: { value, label, salt } } };
    }
    case 'execute':
      return { ...base, ...mal, kind: 'shielded_batch', args: { id: a[0], include: a[1] }, privacy: { ...info, batch: { id: a[0] as Hex, include: [...(a[1] as boolean[])] } } };
    case 'refundExpired':
      return { ...base, ...mal, kind: 'shielded_batch', args: { id: a[0] }, privacy: { ...info, batch: { id: a[0] as Hex } } };
    case 'retry':
      return { ...base, ...mal, kind: 'shielded_batch', args: { id: a[0], i: a[1] }, privacy: { ...info, batch: { id: a[0] as Hex, index: a[1] as bigint } } };
    case 'claimOwed':
      return { ...base, ...mal, kind: 'shielded_batch', args: { id: a[0], i: a[1] }, privacy: { ...info, batch: { id: a[0] as Hex, index: a[1] as bigint, claim: true } } };
  }
  void value;
  return null;
}

function kindFor(contract: PrivacyCallInfo['contract'], selector: Hex): DecodedCall['kind'] {
  if (contract === 'registry') return 'privacy_registry';
  if (contract === 'batch') return BATCH_SEL.has(selector) ? 'shielded_batch' : 'shielded_exit';
  if (contract === 'adapter') return 'shielded_exit';
  return selector === DEPOSIT_SEL ? 'privacy_deposit' : 'privacy_withdraw';
}

/** Child node for the action payload: its `recipient` is where the value finally goes (for recipient checks). */
function actionNode(parent: DecodedCall, action: ShieldedActionInfo, depth: number): DecodedCall {
  const p = action.payload;
  const finalRecipient = p.format === 'bridge' ? p.l1Recipient : p.format === 'send_stealth' ? p.stealthAddress : undefined;
  return {
    kind: 'shielded_action',
    target: parent.recipient ?? parent.target,
    selector: null,
    functionName: `action:${p.format}`,
    args: { ...p },
    depth,
    standardAssumed: true,
    ...(finalRecipient ? { recipient: finalRecipient } : {}),
    ...(p.format === 'swap' || p.format === 'batch_intent' ? { amountMin: p.minAmountOut } : {}),
    // What the adapter receives: the withdrawn value minus the relay fee (0 = not filled in yet).
    ...(parent.amount !== undefined && parent.amount > 0n ? { amount: parent.amount - (parent.privacy?.withdrawal?.relayFee ?? 0n) > 0n ? parent.amount - (parent.privacy?.withdrawal?.relayFee ?? 0n) : 0n } : {}),
    privacy: { ...(parent.privacy as PrivacyCallInfo), action },
  };
}
