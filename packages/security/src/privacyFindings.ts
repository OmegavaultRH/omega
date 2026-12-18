/**
 * Findings for OMEGA privacy-pool and shielded-action calls (decoded in privacyPool.ts). Each call gets one plain
 * "what becomes public" finding, then checks for values a correct OMEGA client never builds (most of them would make
 * the call revert) and for addresses that are not in the known OMEGA deployment, when the caller supplies it.
 */
import { normalizePublicKey } from '@omega/crypto';
import { formatUnits } from '@omega/domain/amount';
import { MAX_ACTION_DATA_BYTES, SHIELDED_SWAP_MAX_DEADLINE_SECONDS, SNARK_SCALAR_FIELD } from '@omega/chain';
import type { DecodedCall } from './decode.ts';
import type { AnalysisContext, Finding, TxInput } from './analyze.ts';
import { adapterRoleOf, poolRefOf, type PrivacyCallInfo, type PrivacyPoolRef, type ShieldedPayload } from './privacyPool.ts';

type Sink = { add(f: Omit<Finding, 'id'>): void };
type A = `0x${string}`;
type Hex = `0x${string}`;

const ZERO: A = '0x0000000000000000000000000000000000000000';
const ZERO32 = /^0x0{64}$/;
const FEE_TIERS = new Set([100, 500, 3000, 10000]);
const isField = (x: bigint) => x > 0n && x < SNARK_SCALAR_FIELD;

function amt(v: bigint | undefined, ref?: PrivacyPoolRef): string {
  if (v === undefined) return 'an unknown amount';
  if (ref?.decimals !== undefined) {
    try {
      return `${formatUnits(v, ref.decimals)}${ref.symbol ? ` ${ref.symbol}` : ''}`;
    } catch {
      /* fall through */
    }
  }
  return `${v} base units${ref?.symbol ? ` of ${ref.symbol}` : ''}`;
}

const poolName = (p: string | undefined, ref?: PrivacyPoolRef) => (p ? `${ref?.symbol ? `the ${ref.symbol} pool ` : 'pool '}${p}` : 'the pool');
const when = (t: bigint) => (t >= 10_000_000_000n ? `unix ${t} (far future)` : new Date(Number(t) * 1000).toISOString().replace('.000Z', 'Z'));

/** "12.50 %" of a / b, integer math. */
function pct(a: bigint, b: bigint): string {
  const bp = (a * 10_000n) / b;
  return `${bp / 100n}.${(bp % 100n).toString().padStart(2, '0')} %`;
}

export function privacyFindings(c: Sink, node: DecodedCall, ctx: AnalysisContext, tx: TxInput): void {
  const info = node.privacy;
  if (!info || node.malformed) return;
  const known = ctx.privacy;
  const ev = (extra: Record<string, string> = {}) => ({ target: node.target, function: node.functionName ?? 'unknown', ...extra });
  const nowS = BigInt(Math.floor(ctx.now / 1000));
  const revert = (title: string, why: string, extra: Record<string, string> = {}) =>
    c.add({ category: 'malformed_calldata', severity: 'medium', basis: 'evidence', confidence: 'high', title, explanation: `${why} The contract rejects this, so the transaction would fail and still cost gas. A correct OMEGA client does not build it.`, evidence: ev(extra), safeActions: ['reject', 'inspect'] });
  const unknownPool = (p: string, role: string, severity: 'medium' | 'high') =>
    c.add({ category: 'unknown_privacy_contract', severity, basis: 'evidence', confidence: 'high', title: 'Not a known OMEGA privacy pool', explanation: `${p} (${role}) is not in this network's list of OMEGA privacy pools. A look-alike contract can accept the same call${severity === 'high' ? ' and keep the funds' : ''}.`, evidence: ev({ pool: p, role }), safeActions: ['reject', 'verify_independently'] });

  if (info.recognizedBy === 'call_shape' && node.kind !== 'shielded_action') {
    {
      c.add({ category: 'privacy_call', severity: info.listProvided ? 'medium' : 'low', basis: 'heuristic', confidence: 'medium', title: 'Recognized as an OMEGA privacy call by its shape only', explanation: `${node.functionName}() was matched by its exact encoding, not by a known OMEGA address${info.listProvided ? ' (the target is not in the known OMEGA deployment for this network)' : ' (no list of OMEGA addresses was available)'}. Another contract can use the same function; what it does with the funds is not known from the data.`, evidence: ev({ recognizedBy: 'call shape' }), safeActions: ['inspect', 'verify_independently'] });
    }
  }

  switch (node.kind) {
    case 'privacy_deposit': {
      const d = info.deposit!;
      const ref = info.poolRef;
      c.add({ category: 'privacy_disclosure', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Deposit into a privacy pool: what becomes public', explanation: `Public on chain: your address as the depositor, the asset, the amount (${amt(d.value, ref)}), ${poolName(node.target, ref)} and the time. The note's secrets stay on this device. A later withdrawal does not name this deposit, but it only blends in with other deposits of this pool; a matching amount or close timing can still link the two. Your address is stored as the depositor, so a ragequit can only pay back to it.`, evidence: ev({ asset: d.asset, value: d.value.toString() }), safeActions: ['inspect'] });
      if (info.listProvided && info.poolListed === false) unknownPool(node.target, 'deposit target', 'high');
      if (ref?.asset && ref.asset.toLowerCase() !== d.asset) revert('Wrong asset for this pool', `The deposit names asset ${d.asset}, but this pool holds ${ref.asset.toLowerCase()}.`, { asset: d.asset, poolAsset: ref.asset.toLowerCase() });
      if (d.value === 0n) revert('Deposit amount is zero', 'A deposit of 0 creates no note.');
      if (!isField(d.precommitment)) revert('Precommitment is not a valid field element', 'The precommitment must be a non-zero value below the BN254 field size.', { precommitment: d.precommitment.toString() });
      const sent = tx.value ?? 0n;
      if (node.depth === 0) {
        if (d.asset === ZERO && sent !== d.value) revert('Native amount does not match the deposit', `This native-asset deposit states ${d.value} wei but the transaction sends ${sent} wei.`, { value: d.value.toString(), sent: sent.toString() });
        if (d.asset !== ZERO && sent > 0n) revert('Native currency sent with a token deposit', `A token pool takes no native currency, yet ${sent} wei is attached.`, { sent: sent.toString() });
      }
      if (ctx.intent?.amount !== undefined && ctx.intent.amount !== d.value) c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Amount is not the one you entered', explanation: `You entered ${ctx.intent.amount} base units, but this deposits ${d.value}.`, evidence: ev({ expected: String(ctx.intent.amount), actual: d.value.toString() }), safeActions: ['reject'] });
      break;
    }
    case 'privacy_withdraw':
      withdrawFindings(c, node, info, ctx, ev, revert, unknownPool);
      break;
    case 'shielded_action':
      actionFindings(c, node, info, ctx, ev, revert, unknownPool, nowS);
      break;
    case 'privacy_ragequit': {
      const r = info.ragequit!;
      const ref = info.poolRef;
      c.add({ category: 'privacy_disclosure', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Ragequit: takes a note back in public', explanation: `Pays the note's value (${amt(r.value, ref)}) from ${poolName(node.target, ref)} back to the original depositor address only, and publishes the note's label and value. The deposit and this exit are openly linked; nothing about it is private. Use it when a private withdrawal is not possible (for example, the ASP has not approved the deposit).${info.poolKind === 'quantum_auth' ? " This QuantumAuth pool also needs an ML-DSA signature from the note's one-time key." : ' The call carries a proof instead of the note\'s secrets: it shows only the note\'s commitment, nullifier hash, value and label, and the proof is bound to the sending address, so a copy of it is useless to anyone else.'}`, evidence: ev({ label: r.label.toString(), value: r.value.toString() }), safeActions: ['inspect'] });
      if (info.listProvided && info.poolListed === false) unknownPool(node.target, 'ragequit target', 'medium');
      if (r.value === 0n) revert('Ragequit value is zero', 'A note always has a value above zero.');
      break;
    }
    case 'privacy_registry': {
      if (known?.registry && node.target !== known.registry.toLowerCase()) {
        c.add({ category: 'unknown_privacy_contract', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Not the known OMEGA pool registry', explanation: `This goes to ${node.target}, not the OMEGA registry ${known.registry.toLowerCase()} for this network.`, evidence: ev({ expected: known.registry.toLowerCase() }), safeActions: ['reject', 'verify_independently'] });
      }
      if (info.poolConfig) {
        const p = info.poolConfig;
        c.add({ category: 'privacy_disclosure', severity: 'info', basis: 'evidence', confidence: 'high', title: `Creates a new ${info.poolKind === 'quantum_auth' ? 'QuantumAuth' : 'classical'} privacy pool`, explanation: `Asset ${p.asset === ZERO ? 'native currency' : p.asset}; deposit fee ${(p.vettingFeeBps / 100).toFixed(2)} % paid to ${p.feeSink}; ASP postman ${p.aspPostman} (it decides which deposits may be withdrawn privately); minimum deposit ${p.minDeposit} base units. Your address is recorded as the creator. A new pool starts empty, so its first withdrawals blend in with very few deposits.`, evidence: ev({ asset: p.asset, vettingFeeBps: String(p.vettingFeeBps), feeSink: p.feeSink, aspPostman: p.aspPostman }), safeActions: ['inspect'] });
        if (p.vettingFeeBps > 10_000) revert('Deposit fee above 100 %', `vettingFeeBps is ${p.vettingFeeBps}.`);
        else if (p.vettingFeeBps >= 1_000) c.add({ category: 'relay_fee', severity: 'low', basis: 'evidence', confidence: 'high', title: 'High deposit fee', explanation: `Every deposit into this pool would pay ${(p.vettingFeeBps / 100).toFixed(2)} % to ${p.feeSink}.`, evidence: ev({ vettingFeeBps: String(p.vettingFeeBps) }), safeActions: ['inspect'] });
      } else {
        c.add({ category: 'privacy_disclosure', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Marks a pool as full', explanation: `Records in the registry that ${info.pool ?? 'the pool'} takes no more deposits. Anyone may call it; it moves no funds and changes nothing in the pool.`, evidence: ev({ pool: info.pool ?? '' }), safeActions: ['inspect'] });
        if (info.listProvided && info.poolListed === false) unknownPool(info.pool!, 'markFull argument', 'medium');
      }
      break;
    }
    case 'shielded_exit': {
      const r = info.ragequit!;
      const ref = info.poolRef;
      c.add({ category: 'privacy_disclosure', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Exit ragequit: takes a note back in public', explanation: `The adapter ragequits a note it deposited in ${poolName(info.pool, ref)} and pays its full value (${amt(r.value, ref)}) to the address that sends this transaction. That address becomes publicly linked to the note; the note's label and value are published. Only the exit owner chosen when the note was created can do this.${info.poolKind === 'quantum_auth' ? ' The ML-DSA signature must authorize ragequit by the adapter.' : ' The call carries a proof made for the adapter instead of the note\'s secrets, and only the exit owner can use it.'}`, evidence: ev({ pool: info.pool ?? '', label: r.label.toString(), value: r.value.toString(), sender: tx.from.toLowerCase() }), safeActions: ['inspect'] });
      if (known?.adapters && !adapterRoleOf(known, node.target)) {
        c.add({ category: 'unknown_privacy_contract', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Not a known OMEGA adapter', explanation: `${node.target} is not one of this network's OMEGA shielded-action adapters, so it cannot hold an exit for an OMEGA note.`, evidence: ev(), safeActions: ['reject', 'verify_independently'] });
      }
      if (info.listProvided && info.poolListed === false) unknownPool(info.pool!, 'exit pool', 'medium');
      if (r.value === 0n) revert('Exit value is zero', 'A note always has a value above zero.');
      break;
    }
    case 'shielded_batch': {
      const b = info.batch!;
      const fn = node.functionName;
      if (fn === 'claimOwed') {
        c.add({ category: 'privacy_disclosure', severity: 'low', basis: 'evidence', confidence: 'high', title: 'Batch claim: takes an owed amount in public', explanation: `Pays the amount still owed to intent #${b.index} of batch ${b.id} (an output or refund that could not be deposited as a note, or the input of an intent whose batch was never settled) to the address that sends this transaction. That address becomes publicly linked to the intent. Only the intent's exit owner can do this.`, evidence: ev({ batchId: b.id, sender: tx.from.toLowerCase() }), safeActions: ['inspect'] });
        break;
      }
      const excluded = b.include ? b.include.filter((x) => !x).length : 0;
      const what =
        fn === 'execute'
          ? `Executes batch ${b.id}: swaps the pooled input of its intents once and deposits each intent's share into the output pool${excluded ? `; ${excluded} of ${b.include!.length} intents are excluded and refunded into their source pools` : ''}.`
          : fn === 'refundExpired'
            ? `Refunds every pending intent of batch ${b.id}, which was not executed in time, into its source pool.`
            : `Retries delivery of intent #${b.index} of batch ${b.id} (output, or refund if the output cannot be delivered).`;
      c.add({ category: 'privacy_disclosure', severity: 'info', basis: 'evidence', confidence: 'high', title: 'Settles a shielded batch swap', explanation: `${what} Anyone may call it; it moves no funds from your wallet, and your address is recorded as the caller.`, evidence: ev({ batchId: b.id }), safeActions: ['inspect'] });
      if (excluded && b.include && excluded === b.include.length) revert('No intent included', 'execute() with every intent excluded has nothing to swap.');
      break;
    }
  }
}

type Ev = (extra?: Record<string, string>) => Record<string, string>;
type Revert = (title: string, why: string, extra?: Record<string, string>) => void;
type UnknownPool = (p: string, role: string, severity: 'medium' | 'high') => void;

function withdrawFindings(c: Sink, node: DecodedCall, info: PrivacyCallInfo, ctx: AnalysisContext, ev: Ev, revert: Revert, unknownPool: UnknownPool): void {
  const w = info.withdrawal!;
  const s = info.signals!;
  const ref = info.poolRef;
  const known = ctx.privacy;
  const isAction = w.dataBytes > 0;
  const actionWord = isAction ? `runs a shielded action through ${w.recipient}${w.recipientRole ? ` (the ${w.recipientRole} adapter)` : ''}` : `pays ${w.recipient}`;
  c.add({
    category: 'privacy_disclosure',
    severity: 'info',
    basis: 'evidence',
    confidence: 'high',
    title: `Private withdrawal${isAction ? ' with a shielded action' : ''}: what becomes public`,
    explanation: `This withdrawal ${actionWord}. Public on chain: ${poolName(node.target, ref)}, the amount taken out (${s.withdrawnValue === 0n ? 'stated in the proof; not filled in yet' : amt(s.withdrawnValue, ref)}), the recipient, the relayer ${w.processor}, its fee (${amt(w.relayFee, ref)}) and fee recipient, ${isAction ? 'the action data, ' : ''}and the time. The proof does not say which deposit is spent: the note blends in with this pool's ASP-approved deposits, so a small pool or a distinctive amount narrows it down.${info.poolKind === 'quantum_auth' ? " This QuantumAuth pool also needs an ML-DSA signature from the note's one-time key." : ''}`,
    evidence: ev({ recipient: w.recipient, processor: w.processor, relayFee: w.relayFee.toString(), withdrawnValue: s.withdrawnValue.toString(), dataBytes: String(w.dataBytes) }),
    safeActions: ['inspect'],
  });
  if (info.listProvided && info.poolListed === false) unknownPool(node.target, 'withdrawal pool', 'medium');
  if (w.recipient === ZERO) revert('Recipient is the zero address', 'The pool refuses a withdrawal to address 0.');
  if (w.relayFee > 0n && w.feeRecipient === ZERO) revert('Relay fee goes to the zero address', 'A non-zero relay fee must have a fee recipient.');
  if (w.dataBytes > MAX_ACTION_DATA_BYTES) revert('Action data is too long', `The pool accepts at most ${MAX_ACTION_DATA_BYTES} bytes of action data; this has ${w.dataBytes}.`);
  // Recipient kind vs data.
  const kind = ctx.accountKind?.(w.recipient);
  if (!isAction && w.recipientRole) {
    c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Plain withdrawal paid to an adapter contract', explanation: `The data is empty, so no action runs, but the recipient is the ${w.recipientRole} adapter. The funds would be paid to it with nothing to do; adapters have no withdraw function, so the funds would be stuck.`, evidence: ev({ recipient: w.recipient }), safeActions: ['reject'] });
  } else if (isAction && known?.adapters && !w.recipientRole) {
    c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Action data sent to an address that is not a known adapter', explanation: `The withdrawal carries action data, but the recipient ${w.recipient} is not one of this network's shielded-action adapters. If it is an ordinary account (EOA) the pool rejects the withdrawal; if it is another contract, that contract receives the funds and decides what the data means.`, evidence: ev({ recipient: w.recipient }), safeActions: ['reject', 'verify_independently'] });
  } else if (isAction && kind === 'eoa') {
    revert('Action data sent to an ordinary account', `The recipient ${w.recipient} has no code, so it cannot run an action.`, { recipient: w.recipient });
  } else if (isAction && !known?.adapters) {
    c.add({ category: 'privacy_call', severity: 'low', basis: 'unknown', confidence: 'medium', title: 'Adapter not checked', explanation: `No list of OMEGA adapters was available, so it is not known whether ${w.recipient} is a genuine OMEGA adapter. Whatever contract it is receives the funds and runs the action data.`, evidence: ev({ recipient: w.recipient }), safeActions: ['verify_independently'] });
  }
  if (!isAction && kind === 'contract' && !w.recipientRole) {
    c.add({ category: 'privacy_call', severity: 'low', basis: 'evidence', confidence: 'medium', title: 'Plain withdrawal to a contract', explanation: `${w.recipient} is a contract, but the data is empty, so it receives the funds as a plain transfer and no action runs. Check that this contract can pass the funds on.`, evidence: ev({ recipient: w.recipient }), safeActions: ['inspect', 'verify_independently'] });
  }
  // Relay fee vs withdrawn value.
  if (w.relayFee > 0n) {
    if (s.withdrawnValue === 0n) {
      c.add({ category: 'relay_fee', severity: 'info', basis: 'unknown', confidence: 'high', title: 'Relay fee not compared with the amount', explanation: `The relay fee is ${amt(w.relayFee, ref)}; the withdrawn amount is not filled in yet, so the share cannot be checked here.`, evidence: ev({ relayFee: w.relayFee.toString() }), safeActions: ['inspect'] });
    } else if (w.relayFee > s.withdrawnValue) {
      revert('Relay fee exceeds the amount withdrawn', `The relayer would take ${amt(w.relayFee, ref)} out of ${amt(s.withdrawnValue, ref)}.`, { relayFee: w.relayFee.toString(), withdrawnValue: s.withdrawnValue.toString() });
    } else if (w.relayFee * 10n >= s.withdrawnValue) {
      const high = w.relayFee * 2n >= s.withdrawnValue;
      c.add({ category: 'relay_fee', severity: high ? 'high' : 'medium', basis: 'evidence', confidence: 'high', title: `Relay fee is ${pct(w.relayFee, s.withdrawnValue)} of the amount withdrawn`, explanation: `The relayer's fee recipient ${w.feeRecipient} gets ${amt(w.relayFee, ref)} of ${amt(s.withdrawnValue, ref)}; ${isAction ? 'the action' : 'the recipient'} gets only the rest. Relay fees are normally a small fraction of the amount.`, evidence: ev({ relayFee: w.relayFee.toString(), withdrawnValue: s.withdrawnValue.toString(), feeRecipient: w.feeRecipient }), safeActions: ['reject', 'edit_amount'] });
    }
  }
  if (!isAction && ctx.intent?.recipient && ctx.intent.recipient.toLowerCase() !== w.recipient) {
    c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Recipient is not the one you expected', explanation: `You expected ${ctx.intent.recipient}, but the withdrawal pays ${w.recipient}.`, evidence: ev({ expected: ctx.intent.recipient, actual: w.recipient }), safeActions: ['reject', 'verify_independently'] });
  }
}

function actionFindings(c: Sink, node: DecodedCall, info: PrivacyCallInfo, ctx: AnalysisContext, ev: Ev, revert: Revert, unknownPool: UnknownPool, nowS: bigint): void {
  const a = info.action!;
  const p: ShieldedPayload = a.payload;
  const known = ctx.privacy;
  const srcRef = info.poolRef;
  const amount = amt(node.amount && node.amount > 0n ? node.amount : undefined, srcRef);
  const checkPool = (pool: A, role: string) => {
    if (known && !poolRefOf(known, pool)) unknownPool(pool, role, 'high');
  };
  const checkRouter = (router: A) => {
    if (known?.routers && !known.routers.some((r) => r.toLowerCase() === router)) {
      c.add({ category: 'unknown_privacy_contract', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Swap router is not a known router', explanation: `The action names router ${router}, which is not in the list of routers OMEGA's swap fee adapter accepts for this network.`, evidence: ev({ router }), safeActions: ['reject', 'verify_independently'] });
    }
  };
  const exitCheck = (x: Hex, who: string) => {
    if (ZERO32.test(x)) revert('No exit path for the new note', `The exit commitment is zero, so ${who} could never ragequit the new note if the ASP does not approve it.`);
  };
  const minOutZero = () => c.add({ category: 'zero_min_output', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'No minimum output', explanation: 'minAmountOut is 0: the swap would accept any output, including almost nothing (sandwich/MEV risk). The proof commits to this value, so it cannot be tightened later without proving again.', evidence: ev(), safeActions: ['reject', 'edit_amount'] });
  /** Governed Omega fee cap bound into the proof (docs/economics/fees.md). Info only: the adapter charges the live rate, never more. */
  const feeCap = (bps: number, what: string) => {
    const pct = `${(bps / 100).toFixed(2)}%`;
    c.add({ category: 'privacy_disclosure', severity: 'info', basis: 'evidence', confidence: 'high', title: `Omega ${what} fee: at most ${pct}`, explanation: bps > 100 ? `The action accepts up to ${pct}, but Omega fees can never be above 1.00%; the adapter charges the current rate.` : `The adapter charges the current Omega rate for this action and refuses to run (your note stays unspent) if it is above ${pct}.`, evidence: ev({ maxFeeBps: String(bps) }), safeActions: ['inspect'] });
  };
  const shapeNote = a.matchedBy === 'shape' ? ' (format recognized by shape; the recipient is not a listed adapter)' : '';
  if (ctx.intent?.recipient && node.recipient && ctx.intent.recipient.toLowerCase() !== node.recipient) {
    c.add({ category: 'unexpected_recipient', severity: 'high', basis: 'evidence', confidence: 'high', title: 'Recipient is not the one you expected', explanation: `You expected ${ctx.intent.recipient}, but the action pays ${node.recipient}.`, evidence: ev({ expected: ctx.intent.recipient, actual: node.recipient }), safeActions: ['reject', 'verify_independently'] });
  }
  switch (p.format) {
    case 'undecoded':
      if (a.error) revert('Action data does not match the adapter', a.error);
      else c.add({ category: 'unknown_call', severity: 'medium', basis: 'unknown', confidence: 'high', title: 'Action data could not be decoded', explanation: `The ${a.dataBytes}-byte action data is not in any OMEGA action format. The recipient contract receives the funds and decides what the data means.`, evidence: ev({ dataBytes: String(a.dataBytes) }), safeActions: ['reject', 'inspect'] });
      return;
    case 'swap': {
      c.add({ category: 'privacy_disclosure', severity: 'info', basis: 'evidence', confidence: 'high', title: `Shielded swap: what becomes public${shapeNote}`, explanation: `The swap is an ordinary public DEX trade made by the adapter: the input amount (${amount}), the output asset, the output pool ${p.outputPool}, the router and the time are visible. The new note is deposited into the output pool by the adapter; the note's owner is not named on chain.`, evidence: ev({ outputPool: p.outputPool, router: p.router, minAmountOut: p.minAmountOut.toString(), deadline: p.deadline.toString() }), safeActions: ['inspect'] });
      if (p.minAmountOut === 0n) minOutZero();
      if (p.deadline <= nowS) revert('Swap deadline already passed', `The deadline ${when(p.deadline)} is in the past.`, { deadline: p.deadline.toString() });
      else if (p.deadline > nowS + SHIELDED_SWAP_MAX_DEADLINE_SECONDS) {
        c.add({ category: 'expired_or_long_permit', severity: 'medium', basis: 'evidence', confidence: 'high', title: 'Swap deadline is far in the future', explanation: `The deadline ${when(p.deadline)} is more than 1 h ahead. The adapter refuses it until the deadline is within 1 h of execution, so whoever holds the proved withdrawal (the relayer) could wait and run the swap later, at a price you did not see.`, evidence: ev({ deadline: p.deadline.toString() }), safeActions: ['reject'] });
      }
      exitCheck(p.exitCommitment, 'you');
      feeCap(p.maxFeeBps, 'private swap');
      if (!isField(p.outputPrecommitment)) revert('Output precommitment is not a valid field element', 'It must be a non-zero value below the BN254 field size.');
      if (!FEE_TIERS.has(p.poolFee)) revert('Unknown swap fee tier', `Fee tier ${p.poolFee} is not a Uniswap v3 tier (100, 500, 3000, 10000).`);
      checkPool(p.outputPool, 'swap output pool');
      checkRouter(p.router);
      return;
    }
    case 'batch_intent': {
      c.add({ category: 'privacy_disclosure', severity: 'info', basis: 'evidence', confidence: 'high', title: `Joins a shielded batch swap: what becomes public${shapeNote}`, explanation: `Adds an intent of ${amount} to the batch for epoch ${p.epoch} (output pool ${p.outputPool}). The intent amount and source pool are public; after the epoch ends all intents are swapped together in one trade, so the swap time is shared with the other intents. If the batch is not executed in time, the amount is refunded into the source pool as a new note.`, evidence: ev({ epoch: p.epoch.toString(), outputPool: p.outputPool, minAmountOut: p.minAmountOut.toString() }), safeActions: ['inspect'] });
      if (p.minAmountOut === 0n) minOutZero();
      exitCheck(p.exitCommitment, 'you');
      if (!isField(p.outputPrecommitment) || !isField(p.refundPrecommitment)) revert('Precommitment is not a valid field element', 'Output and refund precommitments must be non-zero values below the BN254 field size.');
      else if (p.outputPrecommitment === p.refundPrecommitment) revert('Output and refund precommitments are the same', 'The batch contract needs two different precommitments.');
      checkPool(p.outputPool, 'batch output pool');
      checkRouter(p.router);
      return;
    }
    case 'send_note':
      c.add({ category: 'privacy_disclosure', severity: 'info', basis: 'evidence', confidence: 'high', title: `Private send to a note: what becomes public${shapeNote}`, explanation: `Re-deposits ${amount} into pool ${p.pool} for the holder of a receive code. The target pool, the amount and the time are public, with the adapter recorded as depositor. Who owns the new note is not on chain.`, evidence: ev({ pool: p.pool }), safeActions: ['inspect'] });
      if (p.strayFields) revert('Send data mixes note and stealth fields', 'A note send must leave the stealth address, key and view tag empty.');
      if (!isField(p.precommitment)) revert("Recipient's precommitment is not a valid field element", 'It must be a non-zero value below the BN254 field size.');
      exitCheck(p.exitCommitment, 'the recipient');
      feeCap(p.maxFeeBps, 'private send');
      checkPool(p.pool, 'send target pool');
      return;
    case 'send_stealth': {
      c.add({ category: 'privacy_disclosure', severity: 'info', basis: 'evidence', confidence: 'high', title: `Private send to a stealth address: what becomes public${shapeNote}`, explanation: `Pays ${amount} to the one-time stealth address ${p.stealthAddress} and publishes an ERC-5564 announcement for it. The stealth address, the amount, the asset and the time are public; the recipient's main account is not named, but it can become linked when they move the funds.`, evidence: ev({ stealthAddress: p.stealthAddress, viewTag: String(p.viewTag) }), safeActions: ['inspect'] });
      if (p.strayFields) revert('Send data mixes note and stealth fields', 'A stealth send must leave the pool, precommitment and exit commitment empty.');
      if (p.stealthAddress === ZERO) revert('Stealth address is zero', 'The funds need a recipient.');
      feeCap(p.maxFeeBps, 'private send');
      let ok = /^0x0[23][0-9a-fA-F]{64}$/.test(p.ephemeralPubKey);
      if (ok) {
        try {
          normalizePublicKey(p.ephemeralPubKey);
        } catch {
          ok = false;
        }
      }
      if (!ok) revert('Announcement key is not a valid public key', 'The ephemeral key must be a 33-byte compressed secp256k1 key; with another value the recipient cannot find the payment.', { ephemeralPubKey: p.ephemeralPubKey.slice(0, 80) });
      return;
    }
    case 'send_bad_mode':
      revert('Unknown send mode', `Mode ${p.mode} is neither note (1) nor stealth (2).`);
      return;
    case 'bridge': {
      c.add({ category: 'privacy_disclosure', severity: 'info', basis: 'evidence', confidence: 'high', title: `Bridge-out: what becomes public${shapeNote}`, explanation: `Sends ${amount} through the canonical bridge to ${p.l1Recipient} on Ethereum. The recipient and the amount are public on both chains, and this withdrawal from the pool is openly linked to that recipient. The funds can be claimed on Ethereum only after the bridge's challenge period.`, evidence: ev({ l1Recipient: p.l1Recipient, l1Token: p.l1Token }), safeActions: ['inspect'] });
      if (p.l1Recipient === ZERO) revert('Ethereum recipient is zero', 'The bridge-out needs a recipient.');
      feeCap(p.maxFeeBps, 'private bridge-out');
      const asset = srcRef?.asset?.toLowerCase();
      if (asset !== undefined) {
        if (asset === ZERO && p.l1Token !== ZERO) revert('Token set for a native bridge-out', 'This pool holds native ETH, so the Ethereum token must be empty.');
        if (asset !== ZERO && p.l1Token === ZERO) revert('Ethereum token missing', 'This pool holds a token, so the bridge-out must name its Ethereum token.');
      }
      return;
    }
  }
}
