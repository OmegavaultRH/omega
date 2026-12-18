/**
 * Shielded-action builders and the data every review shows (docs/privacy/shielded-actions.md). Pure functions: no
 * network, no storage. The proof's public `context` commits to every byte of `data`, so whatever is built and
 * reviewed here is exactly what the pool executes; a relayer cannot change it.
 */
import { encodeAbiParameters, encodeFunctionData, getAddress, isAddress, keccak256, parseAbi, type Address, type Hex } from 'viem';
import { formatUnits } from '@omega/domain';
import { SHIELDED_BATCH_INTENT_PARAMS, SHIELDED_DEFAULT_MAX_FEE_BPS } from '@omega/chain';
import { parseStealthMetaAddress, formatStealthMetaAddressUri, generateStealthAddress } from '@omega/crypto';
import {
  computeShieldedContext,
  encodeShieldedBridge,
  encodeShieldedSendNote,
  encodeShieldedSendStealth,
  encodeShieldedSwap,
  formatReceiveCode,
  MAX_ACTION_DATA_BYTES,
  parseReceiveCode,
  SHIELDED_SWAP_MAX_DEADLINE_SECONDS,
  type ReceiveCode,
  type ShieldedWithdrawal,
} from '@omega/sdk';
import { newExit, newSecrets, nullifierHashOf, type ExitSecrets, type Note, type NoteSecrets, type ReceiveCodeRecord } from './notes.ts';
import { NATIVE, poolOf, type PoolInfo, type ShieldedNetwork } from './config.ts';
import { PLONK_PROOF_WORDS, proofWords, type PlonkProof } from './proof.ts';

export const POOL_ABI = parseAbi([
  'function deposit(address asset, uint256 value, uint256 precommitment) payable returns (uint256)',
  'function withdraw((address processor, address recipient, address feeRecipient, uint256 relayFee, bytes data) w, uint256[24] proof, uint256[6] pub)',
  // circuit revision 2 (red team RT2-P-07): a proof instead of the note's nullifier and secret
  'function ragequit(uint256[24] proof, uint256[5] pub)',
  'function ragequitContext(address depositor) view returns (uint256)',
  'function SCOPE() view returns (uint256)',
  'function ASSET() view returns (address)',
  'function aspRoot() view returns (uint256)',
  'function currentRoot() view returns (uint256)',
  'function spentNullifiers(uint256) view returns (bool)',
  'function depositors(uint256) view returns (address)',
  'event Deposited(address indexed depositor, uint256 commitment, uint256 label, uint256 value, uint256 precommitment, uint32 leafIndex, uint256 root)',
  'event Withdrawn(address indexed processor, address indexed recipient, uint256 withdrawnValue, uint256 relayFee, uint256 nullifierHash, uint256 newCommitment, uint32 leafIndex, uint256 root)',
  'event Ragequit(address indexed depositor, uint256 label, uint256 commitment, uint256 value, uint256 nullifierHash)',
]);
export const EXIT_ABI = parseAbi([
  'function exitRagequit(address pool, uint256[24] proof, uint256[5] pub, bytes32 salt)',
  'function exitCommitmentOf(address pool, uint256 label) view returns (bytes32)',
  'event ExitRagequit(address indexed pool, uint256 indexed label, address indexed exitOwner, uint256 amount)',
]);
export const BATCH_ABI = parseAbi([
  'function currentEpoch() view returns (uint64)',
  'function EPOCH_LENGTH() view returns (uint64)',
  'function REFUND_DELAY() view returns (uint64)',
  'function batchId(uint64 epoch, address tokenIn, address router, uint24 poolFee, address outputPool) pure returns (bytes32)',
  'function batches(bytes32) view returns (address tokenIn, address tokenOut, address outputPool, address router, uint24 poolFee, uint64 epoch, bool executed, uint256 totalIn)',
  'function refundExpired(bytes32 id)',
]);

export const FEE_TIERS = [100, 500, 3000, 10000] as const;
export type FeeTier = (typeof FEE_TIERS)[number];

// ---------------------------------------------------------------------------------------------------- destinations
export type Destination =
  | { kind: 'receive_code'; rc: ReceiveCode; code: string; pool: PoolInfo | null; problems: string[] }
  | { kind: 'stealth_meta'; metaAddress: Hex; uri: string; problems: string[] }
  | { kind: 'stealth_registrant'; account: Address; problems: string[] }
  | { kind: 'invalid'; error: string };

/**
 * A private-send destination: an `omega-rc2:` receive code (new note in a pool), an `st:<chain>:0x…` stealth
 * meta-address (paid to a fresh stealth address), or an account whose meta-address is read from the ERC-6538 registry.
 * Problems are reasons the send cannot be built; they are shown, never silently fixed.
 */
export function parseDestination(input: string, ctx: { net: ShieldedNetwork; sourceAsset?: string; ownCodes?: readonly ReceiveCodeRecord[] }): Destination {
  const s = input.trim();
  if (!s) return { kind: 'invalid', error: 'Paste a receive code (omega-rc2:…), a private address code (st:eth:0x…) or an account address.' };
  if (s.startsWith('omega-rc1:')) return { kind: 'invalid', error: 'omega-rc1 codes have no exit commitment, so the note they create could be stuck. Ask the recipient for a new omega-rc2 code.' };
  if (s.startsWith('omega-rc')) {
    let rc: ReceiveCode;
    try {
      rc = parseReceiveCode(s);
    } catch (e) {
      return { kind: 'invalid', error: `Not a valid receive code: ${(e as Error).message}.` };
    }
    const problems: string[] = [];
    const pool = rc.chainId === ctx.net.chainId ? (poolOf(ctx.net, rc.pool) ?? null) : null;
    if (rc.chainId !== ctx.net.chainId) problems.push(`This code is for chain ${rc.chainId}; this page is on chain ${ctx.net.chainId}.`);
    else if (!pool) problems.push(`Pool ${rc.pool} is not a known OMEGA privacy pool on this network.`);
    if (pool && ctx.sourceAsset && pool.asset.toLowerCase() !== ctx.sourceAsset.toLowerCase()) problems.push(`That pool holds ${pool.symbol}; a private send keeps the asset, so pay it from a ${pool.symbol} note.`);
    const own = ctx.ownCodes?.find((c) => c.code === formatReceiveCode(rc));
    if (own?.status === 'received') problems.push('This code was already paid once. Each code works only once (one-time precommitment): ask for a new code.');
    return { kind: 'receive_code', rc, code: formatReceiveCode(rc), pool, problems };
  }
  if (/^st:/i.test(s) || /^0x[0-9a-fA-F]{132}$/.test(s) || /^0x[0-9a-fA-F]{66}$/.test(s)) {
    try {
      const m = parseStealthMetaAddress(s);
      return { kind: 'stealth_meta', metaAddress: m.hex, uri: formatStealthMetaAddressUri(m.hex, 'eth'), problems: [] };
    } catch (e) {
      return { kind: 'invalid', error: `Not a valid private address code (stealth meta-address): ${(e as Error).message}.` };
    }
  }
  if (isAddress(s, { strict: false })) return { kind: 'stealth_registrant', account: getAddress(s), problems: [] };
  return { kind: 'invalid', error: 'That’s not a receive code, a private address code or an account address.' };
}

// ---------------------------------------------------------------------------------------------------- receive
export interface NewReceiveCode {
  code: string;
  record: ReceiveCodeRecord;
}

/** A one-time receive code: fresh note secrets and a fresh exit commitment, generated and kept on this device. */
export function newReceiveCode(net: ShieldedNetwork, pool: PoolInfo, exitOwner: Address, now = Date.now()): NewReceiveCode {
  if (!net.adapters.send) throw new Error('No send adapter on this network: a receive code would have no exit path.');
  const s = newSecrets();
  const exit = newExit(exitOwner, net.adapters.send);
  const code = formatReceiveCode({ chainId: net.chainId, pool: pool.address, precommitment: s.precommitment, exitCommitment: exit.commitment as Hex });
  return {
    code,
    record: { code, chainId: net.chainId, pool: pool.address, nullifier: s.nullifier.toString(), secret: s.secret.toString(), precommitment: s.precommitment.toString(), exit: { owner: exit.owner, salt: exit.salt, commitment: exit.commitment }, status: 'open', createdAt: now },
  };
}

// ---------------------------------------------------------------------------------------------------- built actions
export interface BuiltAction {
  kind: 'swap' | 'send_note' | 'send_stealth' | 'bridge' | 'batch' | 'withdraw';
  /** The withdrawal's recipient: the adapter of a shielded action, or the address a plain withdrawal pays. */
  adapter: Address;
  data: Hex;
  /** Taken from the note (public `withdrawnValue`); the adapter receives withdrawn − relay fee. */
  withdrawn: bigint;
  /** A note this action creates for the user (swap output, batch output); its secrets are stored before proving. */
  output?: { pool: Address; secrets: NoteSecrets; exit: ExitSecrets };
  /** Batch only: refund note secrets. */
  refund?: { pool: Address; secrets: NoteSecrets };
  stealth?: { address: Address; ephemeralPublicKey: Hex; viewTag: number; metaAddress: Hex };
  destinationPool?: Address;
  l1Recipient?: Address;
  epoch?: bigint;
  minAmountOut?: bigint;
  deadline?: bigint;
  /**
   * Highest Omega fee (bps) bound into the proof. The adapter charges the current governed rate and refuses (note
   * unspent) if it is higher. Pass the live rate shown to the user; default = the approved starting rate.
   */
  maxFeeBps?: number;
}

function checkAmount(note: Note, amount: bigint) {
  if (amount <= 0n) throw new Error('Amount must be more than zero.');
  if (amount > BigInt(note.value)) throw new Error('Amount is larger than the note.');
}

export function buildSwap(p: { net: ShieldedNetwork; note: Note; amount: bigint; outputPool: PoolInfo; minAmountOut: bigint; deadline: bigint; poolFee: FeeTier; exitOwner: Address; now: bigint; maxFeeBps?: number }): BuiltAction {
  const swap = p.net.adapters.swap;
  if (!swap) throw new Error('No shielded swap adapter on this network.');
  if (!p.net.router && p.net.chainId !== 31337) throw new Error('No verified Uniswap v3 router on this network.');
  checkAmount(p.note, p.amount);
  if (p.outputPool.asset.toLowerCase() === p.note.asset.toLowerCase()) throw new Error('The output pool holds the same asset as the note.');
  const secrets = newSecrets();
  const exit = newExit(p.exitOwner, swap.address);
  const router = p.net.router ?? swap.address; // devnet: no DEX; the adapter there is a stand-in (see config note)
  const data = encodeShieldedSwap({ router, poolFee: p.poolFee, minAmountOut: p.minAmountOut, deadline: p.deadline, outputPool: p.outputPool.address, outputPrecommitment: secrets.precommitment, exitCommitment: exit.commitment as Hex, ...(p.maxFeeBps !== undefined ? { maxFeeBps: p.maxFeeBps } : {}) }, p.now);
  return { kind: 'swap', adapter: swap.address, data, withdrawn: p.amount, output: { pool: p.outputPool.address, secrets, exit }, destinationPool: p.outputPool.address, minAmountOut: p.minAmountOut, deadline: p.deadline, maxFeeBps: p.maxFeeBps ?? SHIELDED_DEFAULT_MAX_FEE_BPS.swap };
}

export function buildSendNote(p: { net: ShieldedNetwork; note: Note; amount: bigint; dest: Extract<Destination, { kind: 'receive_code' }>; maxFeeBps?: number }): BuiltAction {
  const send = p.net.adapters.send;
  if (!send) throw new Error('No shielded send adapter on this network.');
  if (p.dest.problems.length) throw new Error(p.dest.problems[0]);
  checkAmount(p.note, p.amount);
  return { kind: 'send_note', adapter: send, data: encodeShieldedSendNote(p.dest.rc, p.maxFeeBps), withdrawn: p.amount, destinationPool: p.dest.rc.pool, maxFeeBps: p.maxFeeBps ?? SHIELDED_DEFAULT_MAX_FEE_BPS.send };
}

export function buildSendStealth(p: { net: ShieldedNetwork; note: Note; amount: bigint; metaAddress: Hex; ephemeralKey?: Uint8Array; maxFeeBps?: number }): BuiltAction {
  const send = p.net.adapters.send;
  if (!send) throw new Error('No shielded send adapter on this network.');
  checkAmount(p.note, p.amount);
  const g = generateStealthAddress(p.metaAddress, p.ephemeralKey ? { ephemeralKey: p.ephemeralKey } : {});
  const data = encodeShieldedSendStealth({ stealthAddress: g.stealthAddress, ephemeralPubKey: g.ephemeralPublicKey, viewTag: g.viewTag, ...(p.maxFeeBps !== undefined ? { maxFeeBps: p.maxFeeBps } : {}) });
  return { kind: 'send_stealth', adapter: send, data, withdrawn: p.amount, stealth: { address: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, viewTag: g.viewTag, metaAddress: p.metaAddress }, maxFeeBps: p.maxFeeBps ?? SHIELDED_DEFAULT_MAX_FEE_BPS.send };
}

export function buildBridgeOut(p: { net: ShieldedNetwork; note: Note; amount: bigint; l1Recipient: string; l1Token?: Address; maxFeeBps?: number }): BuiltAction {
  const bridge = p.net.adapters.bridge;
  if (!bridge) throw new Error('No shielded bridge adapter on this network.');
  checkAmount(p.note, p.amount);
  if (!isAddress(p.l1Recipient, { strict: false })) throw new Error('The Ethereum recipient must be an address.');
  if (p.note.asset.toLowerCase() !== NATIVE && !p.l1Token) throw new Error('Token bridge-out needs the Ethereum token address.');
  const l1Recipient = getAddress(p.l1Recipient);
  return { kind: 'bridge', adapter: bridge, data: encodeShieldedBridge({ l1Recipient, ...(p.l1Token ? { l1Token: p.l1Token } : {}), ...(p.maxFeeBps !== undefined ? { maxFeeBps: p.maxFeeBps } : {}) }), withdrawn: p.amount, l1Recipient, maxFeeBps: p.maxFeeBps ?? SHIELDED_DEFAULT_MAX_FEE_BPS.bridge };
}

/**
 * A plain private withdrawal to `recipient` (no adapter, empty data): the pool pays the address directly. The
 * recipient and the amount are public; which deposit paid stays hidden.
 */
export function buildWithdraw(p: { net: ShieldedNetwork; note: Note; amount: bigint; recipient: string }): BuiltAction {
  checkAmount(p.note, p.amount);
  if (!isAddress(p.recipient, { strict: false })) throw new Error('The recipient must be an address (0x…).');
  const to = getAddress(p.recipient);
  if (to === NATIVE) throw new Error('The recipient cannot be the zero address.');
  if (!poolOf(p.net, p.note.pool)) throw new Error('The note’s pool is not part of this deployment.');
  return { kind: 'withdraw', adapter: to, data: '0x', withdrawn: p.amount };
}

const INTENT_TUPLE = SHIELDED_BATCH_INTENT_PARAMS;

/** ShieldedBatchSwap.IntentData. The spend reverts (note unspent) if it lands in another epoch. */
export function encodeBatchIntent(i: { epoch: bigint; router: Address; poolFee: FeeTier; outputPool: Address; minAmountOut: bigint; outputPrecommitment: bigint; refundPrecommitment: bigint; exitCommitment: Hex }): Hex {
  if (i.minAmountOut <= 0n) throw new Error('minAmountOut must be > 0');
  if (i.outputPrecommitment === i.refundPrecommitment) throw new Error('output and refund precommitments must differ');
  if (/^0x0{64}$/.test(i.exitCommitment)) throw new Error('exit commitment required');
  return encodeAbiParameters(INTENT_TUPLE, [{ ...i, router: getAddress(i.router), outputPool: getAddress(i.outputPool) }]);
}

export function buildBatchIntent(p: { net: ShieldedNetwork; note: Note; amount: bigint; outputPool: PoolInfo; minAmountOut: bigint; epoch: bigint; poolFee: FeeTier; exitOwner: Address }): BuiltAction {
  const batch = p.net.adapters.batch;
  if (!batch) throw new Error('No batch contract on this network.');
  checkAmount(p.note, p.amount);
  if (p.note.asset.toLowerCase() === NATIVE) throw new Error('Batch mode takes ERC-20 pools only.');
  const out = newSecrets();
  const refund = newSecrets();
  const exit = newExit(p.exitOwner, batch);
  const data = encodeBatchIntent({ epoch: p.epoch, router: p.net.router ?? batch, poolFee: p.poolFee, outputPool: p.outputPool.address, minAmountOut: p.minAmountOut, outputPrecommitment: out.precommitment, refundPrecommitment: refund.precommitment, exitCommitment: exit.commitment as Hex });
  return { kind: 'batch', adapter: batch, data, withdrawn: p.amount, output: { pool: p.outputPool.address, secrets: out, exit }, refund: { pool: p.note.pool as Address, secrets: refund }, epoch: p.epoch, minAmountOut: p.minAmountOut, destinationPool: p.outputPool.address };
}

export type BatchPhase = 'open' | 'awaiting_execution' | 'executed' | 'refundable' | 'not_started';

/** Mirrors ShieldedBatchSwap.execute / refundExpired timing. */
export function batchPhase(p: { nowS: bigint; epoch: bigint; epochLength: bigint; refundDelay: bigint; exists: boolean; executed: boolean }): BatchPhase {
  if (!p.exists) return 'not_started';
  if (p.executed) return 'executed';
  const end = (p.epoch + 1n) * p.epochLength;
  if (p.nowS < end) return 'open';
  if (p.nowS < end + p.refundDelay) return 'awaiting_execution';
  return 'refundable';
}

export const swapDeadline = (nowS: bigint, minutes: number): bigint => {
  const d = nowS + BigInt(Math.round(minutes * 60));
  if (d - nowS > SHIELDED_SWAP_MAX_DEADLINE_SECONDS) throw new Error('A shielded swap deadline is at most 1 hour ahead.');
  // The relayer refuses swaps due within 120 s of submission; leave room for proving.
  if (d - nowS < 300n) throw new Error('A shielded swap deadline is at least 5 minutes ahead.');
  return d;
};

// ---------------------------------------------------------------------------------------------------- withdrawal + review
export function withdrawalFor(a: BuiltAction, relay: { processor: Address; feeRecipient: Address; fee: bigint }): ShieldedWithdrawal {
  if (relay.fee >= a.withdrawn) throw new Error('The relay fee is not smaller than the amount.');
  if ((a.data.length - 2) / 2 > MAX_ACTION_DATA_BYTES) throw new Error('Action data exceeds 1 KiB.');
  return { processor: getAddress(relay.processor), recipient: a.adapter, feeRecipient: getAddress(relay.feeRecipient), relayFee: relay.fee, data: a.data };
}

export interface ReviewRow {
  label: string;
  value: string;
}

export interface ActionReview {
  title: string;
  /** Visible to everyone once the transaction lands. */
  publicRows: ReviewRow[];
  /** What the action keeps unlinked (when used well). */
  unlinkedRows: ReviewRow[];
  /** Disclosed limits: always shown. */
  limits: string[];
  timing: string;
}

const amt = (v: bigint, p: Pick<PoolInfo, 'decimals' | 'symbol'>) => `${formatUnits(v, p.decimals)} ${p.symbol}`;
const shortA = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Disclosed limits. `live`: a real network (else the local devnet). */
export function commonLimits(o: { live?: boolean; selfRelay?: boolean } = {}): string[] {
  return [
    'Amounts are public: the amount taken from the pool, the relay fee and what the action delivers can all be read on chain.',
    'Timing is public. A deposit followed soon by an action of a similar amount is easy to link; wait and prefer round amounts.',
    o.live
      ? 'You are only as hidden as the crowd: the more similar deposits a pool holds, the better (this is the set of deposits your note hides among). A pool with few deposits hides little.'
      : 'You are only as hidden as the crowd: the more similar deposits a pool holds, the better (this is the set of deposits your note hides among). On a test network the crowd is tiny, so this only tests how it works, it gives no real privacy.',
    o.selfRelay
      ? 'Your RPC provider and the sequencer can see your IP address and request timing. OMEGA provides no network-level privacy.'
      : 'The relayer, your RPC provider and the sequencer can see your IP address and request timing. OMEGA provides no network-level privacy.',
    ...(o.live ? [] : ['Test network: test money only.']),
  ];
}

/** Plain-words warning shown before a self-relayed withdrawal (the user's wallet sends it). */
export const SELF_RELAY_WARNING =
  'Your wallet sends this withdrawal itself, so your wallet address becomes its public sender. Anyone can then link this withdrawal, and where the money goes, to that address and its whole history. To keep them apart, send it from a fresh address that holds only a little ETH for gas and has never touched your other accounts, or use the relayer when it is available.';

/** Everything the review screen prints for an action: what becomes public, what stays unlinked, and the limits. */
export function reviewFor(a: BuiltAction, x: { source: PoolInfo; relayFee: bigint; relayer: Address; anonymitySet?: number; output?: PoolInfo; bridgeConfirmSeconds?: number | null; expectedOut?: bigint; selfRelay?: boolean; live?: boolean }): ActionReview {
  const net = a.withdrawn - x.relayFee;
  const publicRows: ReviewRow[] = [
    { label: 'Paid from pool', value: `${x.source.label} (${shortA(x.source.address)})` },
    { label: 'Taken from the pool', value: amt(a.withdrawn, x.source) },
    x.selfRelay
      ? { label: 'Sent by', value: `Your wallet ${shortA(x.relayer)} (it pays the network fee and is the public sender)` }
      : { label: 'Relayer fee', value: `${amt(x.relayFee, x.source)} to the relayer ${shortA(x.relayer)} (who sends it for you)` },
    a.kind === 'withdraw'
      ? { label: 'Paid to', value: `${a.adapter} · ${amt(net, x.source)}` }
      : { label: 'Contract used', value: `${a.kind === 'swap' ? 'ShieldedSwapAdapter' : a.kind === 'bridge' ? 'ShieldedBridgeAdapter' : a.kind === 'batch' ? 'ShieldedBatchSwap' : 'ShieldedSendAdapter'} ${shortA(a.adapter)}` },
  ];
  const unlinkedRows: ReviewRow[] = [
    { label: 'Which deposit paid', value: `Hidden among ${x.anonymitySet !== undefined ? `${x.anonymitySet} note${x.anonymitySet === 1 ? '' : 's'} in this pool` : 'the notes in this pool'}.` },
    x.selfRelay
      ? { label: 'Your account', value: 'Shown: your wallet sends it, so this withdrawal is publicly linked to your wallet address (see the warning).' }
      : { label: 'Your account', value: 'Not shown: the relayer sends it and pays the network fee, which comes out of your private money.' },
  ];
  if (a.kind === 'swap') {
    publicRows.push({ label: 'Swap', value: `${amt(net, x.source)} → ${x.output?.symbol ?? 'output'} via Uniswap v3 (fee level, router and minimum are in the transaction)` });
    publicRows.push({ label: 'Minimum received', value: x.output && a.minAmountOut !== undefined ? amt(a.minAmountOut, x.output) : String(a.minAmountOut) });
    if (x.expectedOut !== undefined && x.output) publicRows.push({ label: 'Expected (current price)', value: amt(x.expectedOut, x.output) });
    publicRows.push({ label: 'New private money', value: `Put into ${x.output?.label ?? 'the output pool'}: its amount is public, in the same transaction (plus a one-time code, the precommitment).` });
    unlinkedRows.push({ label: 'Emergency exit address', value: 'Stays on this device until you use the exit; only a scrambled version is public (a commitment).' });
  } else if (a.kind === 'send_note') {
    publicRows.push({ label: 'Delivered', value: `${amt(net, x.source)} as new private money in ${x.output?.label ?? a.destinationPool}` });
    publicRows.push({ label: 'Recipient’s one-time code', value: 'Public, but it is random and names no account (precommitment)' });
    unlinkedRows.push({ label: 'Recipient', value: 'None of their accounts appear, only their one-time code.' });
  } else if (a.kind === 'send_stealth') {
    publicRows.push({ label: 'Paid to', value: `${a.stealth ? shortA(a.stealth.address) : '?'} (a brand-new private address), ${amt(net, x.source)}` });
    publicRows.push({ label: 'Announcement', value: 'A public note so the recipient’s app can find the payment (ERC-5564 announcement with ephemeral key and view tag).' });
    unlinkedRows.push({ label: 'Recipient', value: 'Nobody can tell the new address is theirs without their private viewing key.' });
  } else if (a.kind === 'bridge') {
    publicRows.push({ label: 'Ethereum recipient', value: a.l1Recipient ?? '?' });
    publicRows.push({ label: 'Bridged', value: `${amt(net, x.source)} through the official bridge (ArbSys / gateway router)` });
    publicRows.push({ label: 'Claim', value: 'A separate public step on Ethereum after the safety (challenge) period. Whoever does it pays the Ethereum fee, use an account not linked to you.' });
  } else if (a.kind === 'batch') {
    publicRows.push({ label: 'Intent', value: `${amt(a.withdrawn - x.relayFee, x.source)} into round ${a.epoch?.toString() ?? '?'}; your one-time codes (precommitments) for the result and any refund become public when the group swap happens.` });
    unlinkedRows.push({ label: 'The trade', value: 'One swap for everyone in the group, so the trade and its timing can’t be traced to you.' });
  }
  const limits = commonLimits({ ...(x.live !== undefined ? { live: x.live } : {}), ...(x.selfRelay !== undefined ? { selfRelay: x.selfRelay } : {}) });
  if (x.selfRelay) limits.unshift(SELF_RELAY_WARNING);
  if (a.kind === 'bridge') limits.unshift(`Bridge-out waits for the canonical challenge period (${x.bridgeConfirmSeconds ? `about ${Math.round(x.bridgeConfirmSeconds / 86_400)} days` : 'about 7 days'}) before the claim opens.`);
  if (a.kind === 'send_stealth') limits.unshift('To move this money later, the recipient needs a little ETH for fees. Paying that from one of their known accounts would reveal it is theirs (use a relayer or a private withdrawal).');
  if (a.kind === 'batch') limits.unshift('A group swap holds your money until the round ends, and it hides you better when more people join.');
  if (a.output) limits.push('Back up your locked file after this. It holds the keys to the new money and its emergency exit (owner + salt); losing them leaves only the slow pool-approval (ASP) path.');
  if (a.kind === 'withdraw') unlinkedRows.push({ label: 'Recipient', value: 'Public. Use an address that has never been linked to the account that deposited.' });
  const timing = a.kind === 'bridge' ? 'Pay now; collect on Ethereum after the safety (challenge) period.' : a.kind === 'batch' ? 'Pay now; one swap for the whole group after the round ends.' : 'All in one step: it either fully happens, or nothing happens and your money stays put.';
  return { title: TITLES[a.kind], publicRows, unlinkedRows, limits, timing };
}

const TITLES: Record<BuiltAction['kind'], string> = {
  swap: 'Private swap',
  send_note: 'Private send (to their receive code)',
  send_stealth: 'Private send (to a brand-new private address)',
  bridge: 'Bridge out privately',
  batch: 'Join a group swap',
  withdraw: 'Private withdrawal (to an address)',
};

// ---------------------------------------------------------------------------------------------------- proof + relayer request
export interface ProofRequest {
  circuit: 'withdraw_main' | 'withdraw_pq_main';
  leaves: string[];
  aspLabels: string[];
  leafIndex: number;
  value: string;
  label: string;
  nullifier: string;
  secret: string;
  withdrawn: string;
  context: string;
  changeNullifier: string;
  changeSecret: string;
  skipChange: boolean;
  /** Quantum pool (withdraw_pq_main): the note's and the change note's one-time key hashes. */
  authKeyHash?: string;
  newAuthKeyHash?: string;
}

/** Input for the local prover (contracts/test/privacy/scripts/shielded-prover.cjs `proveWithdraw` shape). Contains secrets. */
export function proofRequest(p: { note: Note; leaves: readonly bigint[]; aspLabels: readonly bigint[]; withdrawn: bigint; context: bigint; change: NoteSecrets; pq?: { authKeyHash: bigint; newAuthKeyHash: bigint } }): ProofRequest {
  if (p.note.leafIndex === undefined || !p.note.label) throw new Error('The note has no leaf yet (deposit not confirmed).');
  if (BigInt(p.note.commitment ?? -1) !== p.leaves[p.note.leafIndex]) throw new Error(`The note is not at its recorded leaf in the pool tree (leaf ${p.note.leafIndex} of ${p.leaves.length}: ${String(p.leaves[p.note.leafIndex] ?? 'none').slice(0, 12)} vs ${String(p.note.commitment).slice(0, 12)}).`);
  if (!p.aspLabels.includes(BigInt(p.note.label))) throw new Error('The ASP has not approved this note’s label yet.');
  const remaining = BigInt(p.note.value) - p.withdrawn;
  return {
    circuit: p.pq ? 'withdraw_pq_main' : 'withdraw_main',
    ...(p.pq ? { authKeyHash: p.pq.authKeyHash.toString(), newAuthKeyHash: p.pq.newAuthKeyHash.toString() } : {}),
    leaves: p.leaves.map(String),
    aspLabels: p.aspLabels.map(String),
    leafIndex: p.note.leafIndex,
    value: p.note.value,
    label: p.note.label,
    nullifier: p.note.nullifier,
    secret: p.note.secret,
    withdrawn: p.withdrawn.toString(),
    context: p.context.toString(),
    changeNullifier: p.change.nullifier.toString(),
    changeSecret: p.change.secret.toString(),
    skipChange: remaining === 0n,
  };
}

export { PLONK_PROOF_WORDS, proofWords, type PlonkProof, type ProofWords } from './proof.ts';

/** Input for the local prover's ragequit circuit (circuit revision 2, RT2-P-07). Contains secrets: local prover only. */
export interface RagequitRequest {
  circuit: 'ragequit_main';
  value: string;
  label: string;
  nullifier: string;
  secret: string;
  context: string;
}

/** `context` = pool.ragequitContext(depositor), where depositor is the account (pool ragequit) or the adapter (exit). */
export function ragequitRequest(note: Note, context: bigint): RagequitRequest {
  if (!note.label) throw new Error('The note has no label yet (deposit not confirmed).');
  return { circuit: 'ragequit_main', value: note.value, label: note.label, nullifier: note.nullifier, secret: note.secret, context: context.toString() };
}

/**
 * The proof's public signals [commitment, nullifierHash, value, label, context] must describe exactly this note and
 * this depositor. Only these values reach the chain; the nullifier and secret never do.
 */
export function ragequitSignalsMatch(note: Note, context: bigint, pub: readonly string[]): boolean {
  return pub.length === 5
    && (note.commitment === undefined || pub[0] === note.commitment)
    && pub[1] === nullifierHashOf(BigInt(note.nullifier)).toString()
    && pub[2] === note.value
    && pub[3] === note.label
    && pub[4] === context.toString();
}

const pub5 = (pub: readonly string[]) => pub.map(BigInt) as [bigint, bigint, bigint, bigint, bigint];

/** Calldata of pool.ragequit(proof, pub) (the depositor's own exit). */
export function ragequitCalldata(proof: PlonkProof, pub: readonly string[]): Hex {
  return encodeFunctionData({ abi: POOL_ABI, functionName: 'ragequit', args: [proofWords(proof), pub5(pub)] });
}

/** Calldata of adapter.exitRagequit(pool, proof, pub, salt) (exit owner of an action-created note). */
export function exitRagequitCalldata(pool: Address, proof: PlonkProof, pub: readonly string[], salt: Hex): Hex {
  return encodeFunctionData({ abi: EXIT_ABI, functionName: 'exitRagequit', args: [pool, proofWords(proof), pub5(pub), salt] });
}

/** POST /v1/jobs body (services/relayer JobBody). Public data only: no secrets. */
export interface RelayerJobBody {
  chainId: number;
  pool: Address;
  withdrawal: { processor: Address; recipient: Address; feeRecipient: Address; relayFee: string; data: Hex };
  proof: PlonkProof;
  publicSignals: [string, string, string, string, string, string];
  quoteId?: string;
}

const DEC = /^\d{1,78}$/;

export function relayerJobBody(p: { chainId: number; pool: Address; w: ShieldedWithdrawal; proof: PlonkProof; publicSignals: readonly string[]; quoteId?: string }): RelayerJobBody {
  const body: RelayerJobBody = {
    chainId: p.chainId,
    pool: getAddress(p.pool),
    withdrawal: { processor: getAddress(p.w.processor), recipient: getAddress(p.w.recipient), feeRecipient: getAddress(p.w.feeRecipient), relayFee: p.w.relayFee.toString(), data: p.w.data.toLowerCase() as Hex },
    proof: p.proof,
    publicSignals: p.publicSignals as RelayerJobBody['publicSignals'],
    ...(p.quoteId ? { quoteId: p.quoteId } : {}),
  };
  const problems = checkRelayerJobBody(body);
  if (problems.length) throw new Error(`Relayer request is malformed: ${problems.join('; ')}`);
  return body;
}

/** Same limits the relayer enforces (services/relayer/src/relayer.ts JobBody), checked before anything is sent. */
export function checkRelayerJobBody(b: RelayerJobBody): string[] {
  const out: string[] = [];
  if (!/^0x([0-9a-f]{2})*$/.test(b.withdrawal.data)) out.push('data must be even-length lowercase hex');
  if ((b.withdrawal.data.length - 2) / 2 > MAX_ACTION_DATA_BYTES) out.push('data exceeds 1,024 bytes');
  if (!DEC.test(b.withdrawal.relayFee)) out.push('relayFee must be a decimal string');
  if (b.publicSignals.length !== 6 || !b.publicSignals.every((x) => DEC.test(x))) out.push('six decimal public signals expected');
  if (!Array.isArray(b.proof) || b.proof.length !== PLONK_PROOF_WORDS || !b.proof.every((x) => typeof x === 'string' && DEC.test(x))) out.push('proof must be 24 decimal field elements (PLONK)');
  return out;
}

/** The pool call the relayer will send (for local analysis and the calldata hash in the review). */
export function withdrawCalldata(w: ShieldedWithdrawal, proof: PlonkProof, pub: readonly string[]): Hex {
  return encodeFunctionData({
    abi: POOL_ABI,
    functionName: 'withdraw',
    args: [
      { processor: w.processor, recipient: w.recipient, feeRecipient: w.feeRecipient, relayFee: w.relayFee, data: w.data },
      proofWords(proof),
      pub.map((x) => BigInt(x)) as unknown as readonly [bigint, bigint, bigint, bigint, bigint, bigint],
    ],
  });
}

export { computeShieldedContext };

/** Context check after proving: public signal 5 must equal the context recomputed for exactly this withdrawal. */
export function contextMatches(chainId: number, pool: Address, scope: bigint, w: ShieldedWithdrawal, pub: readonly string[]): boolean {
  return pub[5] === computeShieldedContext(chainId, pool, scope, w).toString();
}

export const dataHash = (d: Hex) => keccak256(d);
