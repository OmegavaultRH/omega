/**
 * Omega tools for agents beyond swaps: bridge (Across), sends, approvals and revokes, HoodLock, stealth sends and vault
 * reads. Same rules as tools.ts: read-only and unsigned. Each builder reuses the Omega app's own builders and checks
 * and returns `transactions` in send order; nothing here signs or sends.
 */
import { encodeFunctionData, erc20Abi, getAddress, isAddress, type Address, type Hex } from 'viem';
import {
  acrossSpender,
  buildAnnounceTx,
  buildAnnouncementMetadata,
  bridgeAssetsTo,
  bridgeTokenPair,
  buildDirectFeeTransfer,
  buildExactApprovalTx,
  buildHoodLockApprovalTx,
  buildHoodLockExtendTx,
  buildHoodLockLockTx,
  buildHoodLockWithdrawTx,
  buildPublicSendViaOmega,
  buildStealthSendViaOmega,
  checkExtendInput,
  checkLockInput,
  checkWithdrawInput,
  createHoodLockAdapter,
  estimateFees,
  extendTerms,
  feeDeadline,
  HOODLOCK_PROBLEM_TEXT,
  hoodLockAddress,
  lockTerms,
  omegaFeeLine,
  OMEGA_FEE_WRAPPER_DEPLOYMENTS,
  PARTNER_DESTINATIONS,
  quoteAcross,
  readErc20Allowance,
  readErc20Balance,
  readLockPlanInputs,
  readStealthMetaAddress,
  resolveOmegaFee,
  ROBINHOOD_MAINNET,
  simulateCall,
  simulateHoodLockTx,
  stealthDeployment,
  universalAdapterFor,
  withdrawTerms,
  wrapperFee,
  type AcrossOmegaFee,
  type AcrossQuote,
  type FetchLike,
  type HoodLockProblem,
  type ReadClient,
} from '@omega/chain';
import { formatUnits } from '@omega/domain';
import {
  analyzeTransaction,
  currentAllowancesFromLogs,
  decodeCalldata,
  findLookalikes,
  isKnownAddress,
  partnerContractInfo,
  planAcross,
  readRecoveryState,
  vaultFactoriesFor,
  vaultWithdrawFee,
  type AddressBookEntry,
  type AllowanceScan,
  type AnalysisReport,
  type ExplorerApprovalLog,
} from '@omega/security';
import { generateStealthAddress, parseStealthMetaAddress } from '@omega/crypto';
import { omegaContracts, type OmegaSdk } from '@omega/sdk';
import { CHAIN_ID, parseAmount, pinnedTokens, resolveToken, toJson, ToolError, type ResolvedToken } from './tools.ts';

export const BLOCKSCOUT_4663 = 'https://robinhoodchain.blockscout.com';
const ZERO = '0x0000000000000000000000000000000000000000';
/** Burn addresses: anything sent there is gone. */
const BURN = new Set([ZERO, '0x000000000000000000000000000000000000dead', '0xdead000000000000000042069420694206942069']);
const MAX_REVOKES = 20;

export interface UnsignedStep {
  step: number;
  description: string;
  to: Address;
  data: Hex;
  value: string;
  chainId: number;
}

const fmt = (raw: bigint, decimals: number, symbol: string) => ({ raw: raw.toString(), formatted: `${formatUnits(raw, decimals)} ${symbol}` });
const lc = (a: string) => a.toLowerCase() as `0x${string}`;

/** A 0x address. Mixed case must be the exact EIP-55 checksum: a typo is refused, never lower-cased away. */
export function parseAddress(input: string, field = 'address'): Address {
  const t = String(input ?? '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(t)) throw new ToolError(`${field}: "${t.slice(0, 60)}" is not an address (0x followed by 40 hex characters).`);
  const body = t.slice(2);
  const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
  if (mixed && !isAddress(t, { strict: true })) throw new ToolError(`${field}: ${t} has a wrong checksum, so a character is mistyped. Copy the address again.`);
  return getAddress(t);
}

/** Unix seconds (digits) or an ISO date-time with a time zone. Milliseconds are refused (HoodLock would lock ~forever). */
export function parseUnlockTime(input: string): bigint {
  const s = String(input ?? '').trim();
  if (/^\d{1,11}$/.test(s)) return BigInt(s);
  if (/^\d{12,}$/.test(s)) throw new ToolError('That unlock time looks like milliseconds. Give unix SECONDS or an ISO date such as 2027-06-30T12:00:00Z.');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(s)) throw new ToolError('unlockTime must be unix seconds or an ISO date-time with a time zone, e.g. 2027-06-30T12:00:00Z.');
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) throw new ToolError(`"${s}" is not a valid date.`);
  return BigInt(Math.floor(ms / 1000));
}

function txStep(n: number, description: string, t: { to: string; data: Hex; value: bigint; chainId?: number }): UnsignedStep {
  return { step: n, description, to: getAddress(t.to), data: t.data, value: t.value.toString(), chainId: t.chainId ?? CHAIN_ID };
}

const isDelegatedEoa = (code: string | undefined) => !!code && /^0xef0100/i.test(code);
const hasContractCode = (code: string | undefined) => !!code && code !== '0x' && !isDelegatedEoa(code);

function analysisSummary(a: AnalysisReport) {
  return { verdict: a.verdict, verdictText: a.verdictText, findings: a.findings.map((f) => ({ severity: f.severity, title: f.title, explanation: f.explanation })) };
}

const simSummary = (s: Awaited<ReturnType<typeof simulateCall>> | null, skipped?: string) =>
  s ? { status: s.status, gasEstimate: s.gasEstimate ?? null, revertReason: s.revertReason ?? s.errorMessage ?? null } : { status: 'skipped', reason: skipped ?? 'not simulated' };

/** Names of contracts Omega knows on Robinhood Chain (a name is a label, never a promise that a contract is safe). */
export function knownContractName(address: string): string | undefined {
  const a = address.toLowerCase();
  for (const [name, c] of Object.entries(ROBINHOOD_MAINNET.contracts)) if (c.address.toLowerCase() === a) return name;
  for (const [name, addr] of Object.entries(omegaContracts(CHAIN_ID))) if (addr.toLowerCase() === a) return `Omega ${name}`;
  const adapter = universalAdapterFor(CHAIN_ID);
  if (adapter && adapter.toLowerCase() === a) return 'Omega swap contract';
  const w = OMEGA_FEE_WRAPPER_DEPLOYMENTS[CHAIN_ID];
  if (w) for (const [name, addr] of Object.entries(w)) if (addr && addr.toLowerCase() === a) return `Omega ${name}`;
  const p = partnerContractInfo(a as `0x${string}`);
  if (p) return p.name;
  const o = pinnedTokens().find((t) => t.address !== 'native' && t.address.toLowerCase() === a);
  if (o) return `${o.symbol} token`;
  return undefined;
}

/** Book entries for the contracts Omega knows, used as look-alike references. */
function registryBook(): AddressBookEntry[] {
  const out: AddressBookEntry[] = Object.entries(ROBINHOOD_MAINNET.contracts).map(([name, c]) => ({ address: c.address, label: `${name} (registry)`, source: 'history' }));
  for (const [name, addr] of Object.entries(omegaContracts(CHAIN_ID))) out.push({ address: addr, label: `Omega ${name}`, source: 'history' });
  return out;
}

type BlockscoutRow = Record<string, unknown>;

/**
 * Addresses the account itself sent to (ETH and tokens), from Blockscout's keyless API. Only outgoing transfers:
 * poisoners plant INCOMING zero-value transfers, so their look-alikes are never added to the book. Best effort.
 */
export async function recentCounterparties(fetchFn: FetchLike, account: Address, limit = 200): Promise<{ book: AddressBookEntry[]; ok: boolean; error?: string }> {
  const me = account.toLowerCase();
  const seen = new Map<string, AddressBookEntry>();
  const errors: string[] = [];
  for (const action of ['txlist', 'tokentx']) {
    try {
      const res = await fetchFn(`${BLOCKSCOUT_4663}/api?module=account&action=${action}&address=${me}&sort=desc&page=1&offset=${limit}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = (await res.json()) as { result?: unknown };
      const rows = Array.isArray(j.result) ? (j.result as BlockscoutRow[]) : [];
      for (const r of rows) {
        const from = String(r.from ?? '').toLowerCase();
        const to = String(r.to ?? '').toLowerCase();
        if (from !== me || !/^0x[0-9a-f]{40}$/.test(to) || to === me) continue;
        if (action === 'txlist' && String(r.input ?? '0x') !== '0x') continue; // contract calls: not a person you paid
        if (!seen.has(to)) seen.set(to, { address: to, label: `an address this account sent to before (${action === 'txlist' ? 'ETH' : String(r.tokenSymbol ?? 'token').slice(0, 16)})`, source: 'history' });
      }
    } catch (e) {
      errors.push(`${action}: ${(e as Error).message.slice(0, 120)}`);
    }
  }
  return { book: [...seen.values()], ok: errors.length === 0, ...(errors.length ? { error: errors.join('; ') } : {}) };
}

/** Explorer Approval logs for an owner (same source and paging as the Omega app's Security page). */
export async function explorerApprovalLogs(fetchFn: FetchLike, owner: Address): Promise<{ logs: ExplorerApprovalLog[]; complete: boolean }> {
  const topic0 = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
  const topic1 = `0x${owner.slice(2).toLowerCase().padStart(64, '0')}`;
  const seen = new Set<string>();
  const logs: ExplorerApprovalLog[] = [];
  let from = 0n;
  for (let page = 0; page < 25; page++) {
    const url = `${BLOCKSCOUT_4663}/api?module=logs&action=getLogs&fromBlock=${from}&toBlock=latest&topic0=${topic0}&topic1=${topic1}&topic0_1_opr=and`;
    let res: Awaited<ReturnType<FetchLike>> | null = null;
    for (let i = 0; i < 3; i++) {
      res = await fetchFn(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
      if (res.status !== 429 && res.status < 500) break;
      await new Promise((r) => setTimeout(r, 800 * 2 ** i));
    }
    if (!res || !res.ok) throw new Error(`the explorer answered ${res?.status ?? 'nothing'}`);
    const j = (await res.json()) as { result?: unknown };
    const rows = Array.isArray(j.result) ? (j.result as BlockscoutRow[]) : [];
    let last = from;
    for (const r of rows) {
      try {
        const l: ExplorerApprovalLog = { address: String(r.address), topics: Array.isArray(r.topics) ? (r.topics as (string | null)[]) : [], blockNumber: BigInt(String(r.blockNumber)), transactionHash: String(r.transactionHash), logIndex: Number(BigInt(String(r.logIndex ?? '0x0'))) };
        if (l.blockNumber > last) last = l.blockNumber;
        const k = `${l.transactionHash}:${l.logIndex}`;
        if (seen.has(k)) continue;
        seen.add(k);
        logs.push(l);
      } catch {
        // malformed row: hints only
      }
    }
    if (rows.length < 1000) return { logs, complete: true };
    if (last === from) return { logs, complete: false };
    from = last;
  }
  return { logs, complete: false };
}

export function createActionTools(sdk: OmegaSdk, opts: { fetchFn?: FetchLike } = {}) {
  const rc: ReadClient = sdk.readClient;
  const fetchFn: FetchLike = opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike);

  /** Max network fee for a transaction (estimate × 1.2 at 2× base fee + tip), or a fallback gas limit when it cannot be estimated. */
  async function gasCost(from: Address, steps: readonly UnsignedStep[], fallbackGas: bigint): Promise<bigint> {
    const fees = await estimateFees(rc);
    let total = 0n;
    for (const s of steps) {
      let gas: bigint;
      try {
        gas = await rc.client.estimateGas({ account: from, to: s.to, data: s.data, value: BigInt(s.value) });
      } catch {
        gas = fallbackGas;
      }
      total += ((gas * 12n) / 10n) * fees.maxFeePerGas;
    }
    return total;
  }

  async function balanceOf(t: ResolvedToken, who: Address): Promise<bigint> {
    return t.address === 'native' ? rc.client.getBalance({ address: who }) : (await readErc20Balance(rc, t.address, who)).raw;
  }

  // ------------------------------------------------------------------------------------------------ bridge (Across)
  const ASSETS = ['ETH', 'WETH', 'USDG'] as const;
  type BridgeAsset = (typeof ASSETS)[number];

  async function acrossQuoteFor(i: { account: string; destinationChainId: number; asset: string; amount: string; recipient?: string; openFill?: boolean }) {
    const account = parseAddress(i.account, 'account');
    const dest = PARTNER_DESTINATIONS.find((d) => d.chainId === i.destinationChainId);
    if (!dest) throw new ToolError(`Across from Robinhood Chain goes to: ${PARTNER_DESTINATIONS.map((d) => `${d.name} (${d.chainId})`).join(', ')}. Chain ${i.destinationChainId} is not one of them.`);
    const asset = String(i.asset).trim().replace(/^\$/, '').toUpperCase() as BridgeAsset;
    const offered = bridgeAssetsTo(dest.chainId);
    if (!ASSETS.includes(asset) || !offered.includes(asset)) throw new ToolError(`To ${dest.name} Across takes ${offered.join(', ')} from Robinhood Chain (USDG arrives as USDC). "${i.asset}" is not offered.`);
    const recipient = i.recipient ? parseAddress(i.recipient, 'recipient') : account;
    if (BURN.has(lc(recipient))) throw new ToolError('The recipient is a burn address. Anything sent there is lost.');
    const decimals = asset === 'USDG' ? 6 : 18;
    const amount = parseAmount(i.amount, decimals);
    // The Omega Across fee (BRIDGE_ACROSS): only from the live fee table, through the deployed Omega Across contract.
    const f = await resolveOmegaFee(rc, 'BRIDGE_ACROSS');
    const omegaFee: AcrossOmegaFee | undefined = f.deployed && f.bps > 0 && f.charger ? { wrapper: f.charger, bps: f.bps } : undefined;
    let q: AcrossQuote;
    try {
      q = await quoteAcross({ originChainId: CHAIN_ID, destinationChainId: dest.chainId, asset, amount, depositor: account, recipient }, { fetchFn, ...(omegaFee ? { omegaFee } : {}) });
    } catch (e) {
      throw new ToolError(`Across: ${(e as Error).message.slice(0, 300)}`);
    }
    // An agent wallet only makes deposits any relayer may fill (its Across rules require exclusiveRelayer = 0, security
    // review 2026-12 SEC-A2-01): drop the quote's exclusive window. The fill may take a little longer; nothing else changes.
    if (i.openFill) q = { ...q, exclusiveRelayer: '0x0000000000000000000000000000000000000000', exclusivityDeadline: 0 };
    return { account, dest, asset, decimals, amount, recipient, q, omegaFeeRate: f };
  }

  function describeAcross(x: Awaited<ReturnType<typeof acrossQuoteFor>>) {
    const { q, asset, decimals, dest } = x;
    const p = bridgeTokenPair(q.request);
    const outSym = asset === 'USDG' ? 'USDC' : asset === 'ETH' ? 'ETH/WETH' : 'WETH';
    return {
      provider: 'Across (intent + relayer)',
      from: { chainId: CHAIN_ID, name: 'Robinhood Chain' },
      to: { chainId: dest.chainId, name: dest.name },
      send: { asset, token: q.native ? 'native' : q.inputToken, amount: fmt(q.inputAmount, decimals, asset) },
      receive: { token: p.outputToken, symbol: outSym, expected: fmt(q.outputAmount, decimals, outSym), recipient: getAddress(q.request.recipient) },
      fees: {
        total: fmt(q.totalFee, decimals, asset),
        omegaFee: q.viaOmega ? { bps: q.viaOmega.bps, amount: fmt(q.omegaFee, decimals, asset), takenBy: `Omega Across contract ${q.viaOmega.wrapper}` } : { bps: 0, amount: fmt(0n, decimals, asset), note: x.omegaFeeRate.deployed ? 'None (rate is 0).' : `None yet: ${(x.omegaFeeRate.bps / 100).toFixed(2)}% once the Omega Across contract is live.` },
        relayerCapital: fmt(q.fees.relayerCapital, decimals, asset),
        relayerGas: fmt(q.fees.relayerGas, decimals, asset),
        lp: fmt(q.fees.lp, decimals, asset),
        relayerFeeFloorTopUp: { amount: fmt(q.feeFloorTopUp, decimals, asset), why: 'Across sometimes quotes fees so low that no relayer fills; Omega raises them to the minimum relayers reliably fill (0.05% from Robinhood Chain). It goes to the relayer, not Omega.' },
        plus: 'Robinhood Chain gas for the deposit (and the approval, if any).',
      },
      expectedArrival: { seconds: q.estimatedFillTimeSec, text: q.estimatedFillTimeSec < 90 ? `about ${Math.max(1, Math.round(q.estimatedFillTimeSec))} second${Math.max(1, Math.round(q.estimatedFillTimeSec)) === 1 ? '' : 's'} (Across estimate)` : `about ${Math.round(q.estimatedFillTimeSec / 60)} minutes (Across estimate)` },
      fillDeadline: new Date(q.fillDeadline * 1000).toISOString(),
      limits: { min: fmt(q.limits.minDeposit, decimals, asset), max: fmt(q.limits.maxDeposit, decimals, asset) },
      contract: q.viaOmega ? q.viaOmega.wrapper : q.spokePool,
      limitations: q.limitations,
    };
  }

  return {
    async bridgeQuote(i: { account: string; destinationChainId: number; asset: string; amount: string; recipient?: string }) {
      const x = await acrossQuoteFor(i);
      return toJson({ ...describeAcross(x), quotedAt: new Date(x.q.fetchedAt).toISOString(), note: 'A quote only. Call omega_bridge_build with the same inputs to get the transactions.' });
    },

    async bridgeBuild(i: { account: string; destinationChainId: number; asset: string; amount: string; recipient?: string; openFill?: boolean }) {
      const account = parseAddress(i.account, 'account');
      // A smart account (Safe, contract wallet) usually has no account at the same address on another chain: the app
      // requires an explicit recipient for it. EIP-7702 delegated EOAs keep their key everywhere.
      const code = await rc.client.getCode({ address: account });
      if (hasContractCode(code) && !i.recipient) return toJson({ ok: false, refused: 'smart account needs a recipient', reason: 'This account is a contract (a smart account). Its address on the other chain may not belong to the same owner, so give the recipient address on the destination chain explicitly.' });
      const x = await acrossQuoteFor(i);
      const { q } = x;
      const spender = acrossSpender(q);
      const p = bridgeTokenPair(q.request);
      const allowance = q.native ? undefined : (await readErc20Allowance(rc, p.inputToken, account, spender)).raw;
      const now = Date.now();
      let steps;
      try {
        steps = planAcross(q, account, allowance, now);
      } catch (e) {
        throw new ToolError(`Across: ${(e as Error).message}`);
      }
      const failed = steps.flatMap((s) => s.checks.filter((c) => !c.ok).map((c) => `${s.title}: ${c.label} (${c.detail})`));
      if (failed.length) return toJson({ ok: false, refused: 'checks failed', failed, quote: describeAcross(x) });
      const txs = steps.map((s, n) => txStep(n + 1, s.id === 'approve' ? `Approve exactly ${formatUnits(q.inputAmount, x.decimals)} ${x.asset} for ${q.viaOmega ? 'the Omega Across contract' : 'the Across SpokePool'}` : `Bridge ${formatUnits(q.inputAmount, x.decimals)} ${x.asset} to ${x.dest.name}: ${getAddress(q.request.recipient)} receives about ${formatUnits(q.outputAmount, x.decimals)}`, s.tx));
      // Balance: the amount, plus gas in ETH.
      const nativeBal = await rc.client.getBalance({ address: account });
      const gas = await gasCost(account, txs, 300_000n);
      const tokenBal = q.native ? nativeBal : (await readErc20Balance(rc, p.inputToken, account)).raw;
      const needNative = (q.native ? q.inputAmount : 0n) + gas;
      const short: string[] = [];
      if (!q.native && tokenBal < q.inputAmount) short.push(`${x.asset}: has ${formatUnits(tokenBal, x.decimals)}, needs ${formatUnits(q.inputAmount, x.decimals)}`);
      if (nativeBal < needNative) short.push(`ETH: has ${formatUnits(nativeBal, 18)}, needs ${formatUnits(needNative, 18)} (${q.native ? 'amount + ' : ''}max network fee)`);
      if (short.length) return toJson({ ok: false, refused: 'insufficient balance', reason: short.join('; '), quote: describeAcross(x) });
      const last = txs[txs.length - 1]!;
      const sim = txs.length === 1 ? await simulateCall(rc, { chainId: CHAIN_ID, from: account, to: last.to, data: last.data, value: BigInt(last.value) }) : null;
      if (sim && sim.status === 'reverted') return toJson({ ok: false, refused: 'simulation reverted', reason: sim.revertReason ?? 'reverted', quote: describeAcross(x) });
      const deadline = q.viaOmega ? Math.min(q.fillDeadline, Math.floor(q.expiresAt / 1000) + 20 * 60) : q.quoteTimestamp + 3600;
      return toJson({
        ok: true,
        quote: describeAcross(x),
        transactions: txs,
        checks: steps.flatMap((s) => s.checks.map((c) => ({ step: s.id, ...c }))),
        analysis: steps.map((s) => ({ step: s.id, ...analysisSummary(s.analysis) })),
        simulation: simSummary(sim, 'The deposit needs the approval first; simulate it after the approval confirms.'),
        maxNetworkFee: fmt(gas, 18, 'ETH'),
        validUntil: new Date(deadline * 1000).toISOString(),
        howToSend: 'Sign and send in order from the account above on chain 4663, waiting for each to confirm. Do not change to, data or value. If nobody fills by the fill deadline, Across refunds the deposit to this account on Robinhood Chain.',
      });
    },

    // ---------------------------------------------------------------------------------------------- send
    async sendBuild(i: { account: string; to: string; token: string; amount: string; knownRecipients?: string[]; acknowledgeWarnings?: boolean }) {
      const account = parseAddress(i.account, 'account');
      const to = parseAddress(i.to, 'to');
      const t = await resolveToken(sdk, i.token);
      const amount = parseAmount(i.amount, t.decimals);
      const dest = lc(to);
      const blocked: string[] = [];
      const warnings: string[] = [];
      if (BURN.has(dest)) blocked.push('This is a burn address (zero or dead). Anything sent there is lost.');
      if (t.address !== 'native' && dest === lc(t.address)) blocked.push(`This is the ${t.symbol} contract itself. Tokens sent there are lost.`);
      const tok = pinnedTokens().find((p) => p.address !== 'native' && p.address.toLowerCase() === dest);
      if (tok && !(t.address !== 'native' && dest === lc(t.address))) blocked.push(`This is the ${tok.symbol} token contract, not a person. Anything sent there is lost.`);
      if (blocked.length) return toJson({ ok: false, refused: 'recipient blocked', reason: blocked.join(' '), recipient: { address: to } });
      if (dest === lc(account)) warnings.push('This is the sending account itself.');
      // Address book: the agent's known recipients, the addresses this account sent to before, Omega's known contracts.
      const known: AddressBookEntry[] = [];
      for (const k of i.knownRecipients ?? []) known.push({ address: parseAddress(k, 'knownRecipients').toLowerCase(), label: `known recipient ${getAddress(k)}`, source: 'user' });
      const history = await recentCounterparties(fetchFn, account);
      const book = [...known, ...history.book, ...registryBook()];
      const knownAs = isKnownAddress(dest, book);
      const lookalikes = knownAs ? [] : findLookalikes(dest, book);
      if (lookalikes.length) {
        const m = lookalikes[0]!;
        warnings.push(`LOOK-ALIKE: ${to} starts and ends like ${getAddress(m.similarTo.address)} (${m.similarTo.label}) but is a different address. Scammers plant such addresses in your history. Check every character with the person you are paying.`);
      }
      const code = await rc.client.getCode({ address: to });
      const isContract = hasContractCode(code);
      if (isContract) warnings.push(`${knownContractName(dest) ?? 'This address'} is a contract, not a personal wallet. Send only if you know it can receive ${t.symbol}.`);
      const recipientCheck = { address: to, isContract, delegatedEoa: isDelegatedEoa(code), knownAs: knownAs ? knownAs.label : null, lookalikeOf: lookalikes[0] ? getAddress(lookalikes[0].similarTo.address) : null, addressBook: { knownRecipients: known.length, fromHistory: history.book.length, historySource: history.ok ? `${BLOCKSCOUT_4663} (outgoing transfers)` : `unavailable: ${history.error}`, omegaContracts: registryBook().length } };
      if (lookalikes.length && i.acknowledgeWarnings !== true) return toJson({ ok: false, refused: 'look-alike recipient needs acknowledgeWarnings: true', reason: warnings.join(' '), recipient: recipientCheck });

      // Omega fee on a plain send (PUBLIC_SEND): through the Omega send contract only when the live rate is above 0.
      const f = await resolveOmegaFee(rc, 'PUBLIC_SEND');
      const line = omegaFeeLine({ product: 'PUBLIC_SEND', amount, bps: f.bps, deployed: f.deployed, format: (v) => `${formatUnits(v, t.decimals)} ${t.symbol}` });
      const native = t.address === 'native';
      const txs: UnsignedStep[] = [];
      let main: { to: string; data: Hex; value: bigint };
      if (line.charged && f.charger) {
        if (!native) {
          const al = (await readErc20Allowance(rc, t.address as Address, account, f.charger)).raw;
          if (al < amount) txs.push(txStep(1, `Approve exactly ${formatUnits(amount, t.decimals)} ${t.symbol} for the Omega send contract`, { ...buildExactApprovalTx(t.address as Address, f.charger, amount), value: 0n }));
        }
        const c = buildPublicSendViaOmega(CHAIN_ID, f.charger, { asset: native ? null : (t.address as Address), amount, to, maxFeeBps: f.bps, deadline: feeDeadline() });
        main = c;
      } else {
        main = native ? { to, data: '0x', value: amount } : { to: t.address as Address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] }), value: 0n };
      }
      txs.push(txStep(txs.length + 1, `Send ${formatUnits(amount, t.decimals)} ${t.symbol} to ${to}${line.charged ? ` through the Omega send contract (Omega fee ${line.text})` : ''}`, main));
      // Read back what was built: the decoded transaction must pay exactly this to this address.
      const d = decodeCalldata(lc(main.to), main.data, main.value);
      const checks = line.charged
        ? [
            { label: 'Calls the Omega send contract', ok: lc(main.to) === lc(f.charger!), detail: main.to },
            { label: 'ETH sent matches', ok: main.value === (native ? amount : 0n), detail: `${main.value} wei` },
          ]
        : native
          ? [
              { label: 'Pays the address you entered', ok: lc(main.to) === dest, detail: main.to },
              { label: 'Amount matches', ok: main.value === amount, detail: `${main.value} wei` },
              { label: 'No contract call', ok: main.data === '0x', detail: main.data === '0x' ? 'plain transfer' : 'has data' },
            ]
          : [
              { label: 'Calls the token you picked', ok: lc(main.to) === lc(t.address as string), detail: main.to },
              { label: 'Pays the address you entered', ok: d.kind === 'erc20_transfer' && d.recipient === dest, detail: d.recipient ?? 'not decoded' },
              { label: 'Amount matches', ok: d.amount === amount, detail: `${d.amount ?? '?'} base units` },
              { label: 'Sends no ETH', ok: main.value === 0n, detail: `${main.value} wei` },
            ];
      if (!checks.every((c) => c.ok)) return toJson({ ok: false, refused: 'checks failed', checks });
      const analysis = analyzeTransaction({ from: lc(account), to: lc(main.to), data: main.data, value: main.value }, { chainId: CHAIN_ID, now: Date.now(), addressBook: book, intent: { kind: 'transfer', ...(native || line.charged ? {} : { token: lc(t.address as string) }), recipient: dest, amount } });
      // Balance: amount (+ max network fee in ETH).
      const [bal, nativeBal, gas] = await Promise.all([balanceOf(t, account), rc.client.getBalance({ address: account }), gasCost(account, txs, native ? 21_000n : 120_000n)]);
      const short: string[] = [];
      if (!native && bal < amount) short.push(`${t.symbol}: has ${formatUnits(bal, t.decimals)}, needs ${formatUnits(amount, t.decimals)}`);
      const needEth = (native ? amount : 0n) + gas;
      if (nativeBal < needEth) short.push(`ETH: has ${formatUnits(nativeBal, 18)}, needs ${formatUnits(needEth, 18)} (${native ? 'amount + ' : ''}max network fee)`);
      if (short.length) return toJson({ ok: false, refused: 'insufficient balance', reason: short.join('; '), recipient: recipientCheck });
      const sim = txs.length === 1 ? await simulateCall(rc, { chainId: CHAIN_ID, from: account, to: getAddress(main.to), data: main.data, value: main.value }) : null;
      if (sim?.status === 'reverted') return toJson({ ok: false, refused: 'simulation reverted', reason: sim.revertReason ?? 'reverted' });
      return toJson({
        ok: true,
        token: t,
        amount: fmt(amount, t.decimals, t.symbol),
        recipient: recipientCheck,
        warnings,
        omegaFee: { text: line.text, charged: line.charged, ...(line.charged ? { amount: fmt(line.fee, t.decimals, t.symbol), recipientGets: fmt(line.net, t.decimals, t.symbol) } : {}) },
        transactions: txs,
        checks,
        analysis: analysisSummary(analysis),
        simulation: simSummary(sim, 'Needs the approval first.'),
        maxNetworkFee: fmt(gas, 18, 'ETH'),
        howToSend: 'Sign and send in order from the account above on chain 4663. Do not change to, data or value.',
      });
    },

    // ---------------------------------------------------------------------------------------------- approvals
    async approvalsScan(i: { owner: string; source?: 'explorer' | 'rpc'; blocks?: number }) {
      const owner = parseAddress(i.owner, 'owner');
      let scan: AllowanceScan | null = null;
      let source = '';
      let explorerError: string | null = null;
      if ((i.source ?? 'explorer') === 'explorer') {
        try {
          const found = await explorerApprovalLogs(fetchFn, owner);
          scan = await currentAllowancesFromLogs(rc, lc(owner), found.logs, { complete: found.complete, ...(found.complete ? {} : { errors: ['explorer: more approvals than could be paged through'] }) });
          source = `${BLOCKSCOUT_4663} Approval logs (whole history), amounts read on chain at block ${scan.stateBlock}`;
        } catch (e) {
          // The explorer is the only whole-history source; without it, fall back to recent blocks and say so.
          explorerError = (e as Error).message.slice(0, 200);
        }
      }
      if (!scan) {
        const blocks = BigInt(Math.min(Math.max(Math.floor(i.blocks ?? 250_000), 1_000), 6_000_000));
        const latest = await rc.client.getBlockNumber();
        // Up to the latest block, not the finalized one (about 20 minutes behind on Robinhood Chain): an approval signed
        // minutes ago is exactly what this scan is for. Each pair is read on chain, so a log from a dropped block adds nothing.
        scan = await sdk.security.scanAllowances(lc(owner), { fromBlock: latest > blocks ? latest - blocks : 0n, toBlock: latest, includeUnfinalized: true, pageSize: 25_000n, maxPages: Number(blocks / 25_000n) + 4 });
        source = `${explorerError ? `The explorer could not be read (${explorerError}), so only recent blocks were scanned: ` : ''}RPC eth_getLogs over blocks ${scan.scannedFrom}..${scan.scannedTo} (about ${Math.round(Number(blocks) / 36_000)} hours; older approvals are NOT included)`;
      }
      const tokenMeta = new Map<string, { symbol: string; decimals: number | null }>();
      const entries = await Promise.all(
        scan.entries.slice(0, 100).map(async (e) => {
          if (!tokenMeta.has(e.token)) {
            const m = await sdk.tokens.metadata(e.token).catch(() => null);
            tokenMeta.set(e.token, { symbol: m?.symbol ?? '?', decimals: m?.decimals ?? null });
          }
          const tm = tokenMeta.get(e.token)!;
          const name = knownContractName(e.spender);
          const code = await rc.client.getCode({ address: getAddress(e.spender) }).catch(() => undefined);
          const flags: string[] = [];
          if (e.unlimited) flags.push('unlimited');
          if (!name) flags.push('spender not known to Omega');
          if (!hasContractCode(code)) flags.push('spender is not a contract (a personal wallet can spend this)');
          return {
            token: getAddress(e.token),
            symbol: tm.symbol,
            spender: getAddress(e.spender),
            spenderName: name ?? null,
            kind: e.kind,
            allowance: e.unlimited ? 'unlimited' : tm.decimals !== null ? fmt(e.current, tm.decimals, tm.symbol) : { raw: e.current.toString() },
            lastApprovalTx: e.lastApproval.tx,
            flags,
            risk: flags.length === 0 ? 'low' : e.unlimited && (!name || !hasContractCode(code)) ? 'high' : 'medium',
          };
        }),
      );
      return toJson({
        owner,
        chainId: CHAIN_ID,
        source,
        wholeHistory: !explorerError && (i.source ?? 'explorer') === 'explorer',
        complete: scan.complete,
        errors: scan.errors,
        count: scan.entries.length,
        shown: entries.length,
        approvals: entries,
        howToRevoke: 'omega_revoke_build with the owner and the (token, spender) pairs to remove. Revoking costs only gas.',
      });
    },

    async revokeBuild(i: { owner: string; approvals: { token: string; spender: string; kind?: 'erc20' | 'operator' }[] }) {
      const owner = parseAddress(i.owner, 'owner');
      if (!Array.isArray(i.approvals) || i.approvals.length === 0) throw new ToolError('Give at least one { token, spender } pair.');
      if (i.approvals.length > MAX_REVOKES) throw new ToolError(`At most ${MAX_REVOKES} revokes per call.`);
      const txs: UnsignedStep[] = [];
      const skipped: { token: string; spender: string; reason: string }[] = [];
      const sims: unknown[] = [];
      for (const a of i.approvals) {
        const token = parseAddress(a.token, 'token');
        const spender = parseAddress(a.spender, 'spender');
        const kind = a.kind ?? 'erc20';
        if (kind === 'erc20') {
          const cur = await rc.client.readContract({ address: token, abi: erc20Abi, functionName: 'allowance', args: [owner, spender] }).catch(() => null);
          if (cur === null) {
            skipped.push({ token, spender, reason: 'allowance() could not be read: not an ERC-20 token?' });
            continue;
          }
          if (cur === 0n) {
            skipped.push({ token, spender, reason: 'already 0: nothing to revoke' });
            continue;
          }
        }
        const r = sdk.tx.buildRevoke(token, spender, kind);
        const d = decodeCalldata(lc(r.to), r.data, 0n);
        const ok = lc(r.to) === lc(token) && (kind === 'operator' ? d.approved === false : d.kind === 'erc20_approve' && d.spender === lc(spender) && d.amount === 0n);
        if (!ok) throw new ToolError(`The revoke for ${token}/${spender} did not read back as expected; refused.`);
        const step = txStep(txs.length + 1, kind === 'operator' ? `Remove operator ${spender} on ${token}` : `Set the allowance of ${knownContractName(spender) ?? spender} on ${(await sdk.tokens.metadata(token).catch(() => null))?.symbol ?? token} to 0`, { ...r, value: 0n });
        txs.push(step);
        const s = await simulateCall(rc, { chainId: CHAIN_ID, from: owner, to: step.to, data: step.data, value: 0n });
        sims.push({ step: step.step, ...simSummary(s) });
      }
      if (!txs.length) return toJson({ ok: false, refused: 'nothing to revoke', skipped });
      return toJson({ ok: true, owner, transactions: txs, skipped, simulation: sims, howToSend: 'Sign and send each from the owner on chain 4663, in any order. Each sets one permission to zero.' });
    },

    // ---------------------------------------------------------------------------------------------- HoodLock
    async hoodlockBuild(i: { account: string; action: 'lock' | 'extend' | 'withdraw'; token?: string; amount?: string; unlockTime?: string; lockId?: string }) {
      const account = parseAddress(i.account, 'account');
      const problemsOut = (ps: HoodLockProblem[]) => ps.map((p) => ({ code: p, text: HOODLOCK_PROBLEM_TEXT[p] }));
      if (i.action === 'lock') {
        if (!i.token || !i.amount || !i.unlockTime) throw new ToolError('lock needs token, amount and unlockTime.');
        const t = await resolveToken(sdk, i.token);
        if (t.address === 'native') throw new ToolError('HoodLock locks ERC-20 tokens. Use WETH to lock ether.');
        const token = t.address;
        const amount = parseAmount(i.amount, t.decimals);
        const unlockTime = parseUnlockTime(i.unlockTime);
        const [reads, f] = await Promise.all([readLockPlanInputs(rc, account, token), resolveOmegaFee(rc, 'HOODLOCK_LOCK')]);
        const problems = checkLockInput({ token, amount, unlockTime, now: reads.blockTimestamp, tokenBalance: reads.tokenBalance, nativeBalance: reads.nativeBalance, fee: reads.fee });
        // Omega fee (HOODLOCK_LOCK): a plain exact transfer of the token to Omega's payments fee address, before the lock.
        const line = omegaFeeLine({ product: 'HOODLOCK_LOCK', amount, bps: f.bps, deployed: f.deployed && !!f.charger, format: (v) => `${formatUnits(v, t.decimals)} ${t.symbol}` });
        const omegaFee = line.charged && f.charger ? line.fee : 0n;
        if (omegaFee > 0n && reads.tokenBalance >= amount && reads.tokenBalance < amount + omegaFee) problems.push('insufficient_token_balance');
        const terms = lockTerms(CHAIN_ID, { token, amount, unlockTime, fee: reads.fee, now: reads.blockTimestamp });
        if (problems.length) return toJson({ ok: false, refused: 'HoodLock checks failed', problems: problemsOut(problems), terms });
        const txs: UnsignedStep[] = [];
        if (reads.allowance < amount) txs.push(txStep(1, `Approve exactly ${formatUnits(amount, t.decimals)} ${t.symbol} for HoodLock`, buildHoodLockApprovalTx(CHAIN_ID, token, amount)));
        if (omegaFee > 0n) txs.push(txStep(txs.length + 1, `Pay the Omega fee: ${formatUnits(omegaFee, t.decimals)} ${t.symbol} (${line.text})`, buildDirectFeeTransfer(CHAIN_ID, f.charger, { asset: token, fee: omegaFee, product: 'HOODLOCK_LOCK' })));
        const lockTx = buildHoodLockLockTx(CHAIN_ID, { token, amount, unlockTime, fee: reads.fee });
        txs.push(txStep(txs.length + 1, `Lock ${formatUnits(amount, t.decimals)} ${t.symbol} on HoodLock until ${new Date(Number(unlockTime) * 1000).toISOString()} (HoodLock fee ${formatUnits(reads.fee, 18)} ETH as value)`, lockTx));
        const sim = txs.length === 1 ? await simulateHoodLockTx(rc, account, lockTx, reads.block) : { status: 'skipped', reason: 'The lock is simulated after the approval and fee transfer confirm (it cannot pull tokens before).' };
        if (sim.status === 'reverted') return toJson({ ok: false, refused: 'simulation reverted', reason: (sim as { reason: string }).reason, terms });
        return toJson({ ok: true, action: 'lock', token: t, terms, omegaFee: line.text, transactions: txs, simulation: sim, block: reads.block, howToSend: 'Sign and send in order from the account on chain 4663. The account becomes the lock owner. Nobody can withdraw before the unlock time.' });
      }
      if (i.action !== 'extend' && i.action !== 'withdraw') throw new ToolError('action must be lock, extend or withdraw.');
      if (!i.lockId || !/^\d{1,12}$/.test(String(i.lockId).trim())) throw new ToolError(`${i.action} needs lockId (a whole number; see omega_hoodlock_locks).`);
      const id = BigInt(String(i.lockId).trim());
      const block = await rc.client.getBlock({ blockTag: 'latest' });
      const lock = await createHoodLockAdapter(rc).getLock(id, block.number!).catch(() => null);
      if (!lock || /^0x0{40}$/i.test(lock.owner)) throw new ToolError(`HoodLock has no lock #${id}.`);
      const t = await resolveToken(sdk, lock.token).catch(() => ({ address: lock.token, symbol: '?', name: '?', decimals: 18, pinned: false }) as ResolvedToken);
      const lockOut = { id: id.toString(), owner: getAddress(lock.owner), token: getAddress(lock.token), symbol: t.symbol, amount: fmt(lock.amount, t.decimals, t.symbol), unlockTime: new Date(Number(lock.unlockTime) * 1000).toISOString(), withdrawn: lock.withdrawn };
      if (i.action === 'extend') {
        if (!i.unlockTime) throw new ToolError('extend needs unlockTime (the new, later unlock time).');
        const nu = parseUnlockTime(i.unlockTime);
        const problems = checkExtendInput(lock, account, nu);
        const terms = extendTerms(CHAIN_ID, lock, nu);
        if (problems.length) return toJson({ ok: false, refused: 'HoodLock checks failed', problems: problemsOut(problems), lock: lockOut, terms });
        const tx = buildHoodLockExtendTx(CHAIN_ID, id, nu);
        const sim = await simulateHoodLockTx(rc, account, tx, block.number!);
        if (sim.status === 'reverted') return toJson({ ok: false, refused: 'simulation reverted', reason: sim.reason, lock: lockOut });
        return toJson({ ok: true, action: 'extend', lock: lockOut, terms, transactions: [txStep(1, `Extend HoodLock lock #${id} to ${new Date(Number(nu) * 1000).toISOString()} (irreversible)`, tx)], simulation: sim, howToSend: 'Sign and send from the lock owner on chain 4663.' });
      }
      const problems = checkWithdrawInput(lock, account, block.timestamp);
      const terms = withdrawTerms(CHAIN_ID, lock);
      if (problems.length) return toJson({ ok: false, refused: 'HoodLock checks failed', problems: problemsOut(problems), lock: lockOut, terms });
      const tx = buildHoodLockWithdrawTx(CHAIN_ID, id);
      const sim = await simulateHoodLockTx(rc, account, tx, block.number!);
      if (sim.status === 'reverted') return toJson({ ok: false, refused: 'simulation reverted', reason: sim.reason, lock: lockOut });
      return toJson({ ok: true, action: 'withdraw', lock: lockOut, terms, transactions: [txStep(1, `Withdraw HoodLock lock #${id} (${formatUnits(lock.amount, t.decimals)} ${t.symbol}) to the owner`, tx)], simulation: sim, locker: hoodLockAddress(CHAIN_ID), howToSend: 'Sign and send from the lock owner on chain 4663.' });
    },

    // ---------------------------------------------------------------------------------------------- stealth
    async stealthSendBuild(i: { account: string; recipient: string; token: string; amount: string }) {
      const account = parseAddress(i.account, 'account');
      if (!stealthDeployment(CHAIN_ID)) throw new ToolError('Stealth address contracts are not verified on this chain.');
      const r = String(i.recipient ?? '').trim();
      let metaInput: string;
      let lookedUp: Address | null = null;
      if (/^0x[0-9a-fA-F]{40}$/.test(r)) {
        lookedUp = parseAddress(r, 'recipient');
        const found = await readStealthMetaAddress(rc, lookedUp);
        if (!found) return toJson({ ok: false, refused: 'recipient has no stealth meta-address', reason: `${lookedUp} has not registered a private address (stealth meta-address) in the ERC-6538 registry. Ask them for their st:eth:0x… meta-address directly.` });
        metaInput = found;
      } else metaInput = r;
      let meta: Hex;
      try {
        meta = parseStealthMetaAddress(metaInput).hex;
      } catch (e) {
        throw new ToolError(`recipient must be a stealth meta-address (st:eth:0x…) or a registered account address: ${(e as Error).message}`);
      }
      const t = await resolveToken(sdk, i.token);
      const amount = parseAmount(i.amount, t.decimals);
      const native = t.address === 'native';
      const g = generateStealthAddress(meta);
      const f = await resolveOmegaFee(rc, 'STEALTH_SEND');
      const line = omegaFeeLine({ product: 'STEALTH_SEND', amount, bps: f.bps, deployed: f.deployed, format: (v) => `${formatUnits(v, t.decimals)} ${t.symbol}` });
      const txs: UnsignedStep[] = [];
      let delivered = amount;
      if (line.charged && f.charger) {
        // One transaction through the Omega send contract: Omega fee, payment to the stealth address and the announcement.
        if (!native) {
          const al = (await readErc20Allowance(rc, t.address as Address, account, f.charger)).raw;
          if (al < amount) txs.push(txStep(1, `Approve exactly ${formatUnits(amount, t.decimals)} ${t.symbol} for the Omega send contract`, { ...buildExactApprovalTx(t.address as Address, f.charger, amount), value: 0n }));
        }
        const c = buildStealthSendViaOmega(CHAIN_ID, f.charger, { asset: native ? null : (t.address as Address), amount, stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, viewTag: g.viewTag, maxFeeBps: f.bps, deadline: feeDeadline() });
        delivered = wrapperFee(amount, f.bps).net;
        txs.push(txStep(txs.length + 1, `Private send of ${formatUnits(amount, t.decimals)} ${t.symbol} through the Omega send contract: Omega fee ${line.text}, ${formatUnits(delivered, t.decimals)} to a fresh stealth address, announced in the same transaction`, c));
      } else {
        const transfer = native ? { to: g.stealthAddress, data: '0x' as Hex, value: amount } : { to: t.address as Address, data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [g.stealthAddress, amount] }), value: 0n };
        const a = buildAnnounceTx(CHAIN_ID, { stealthAddress: g.stealthAddress, ephemeralPublicKey: g.ephemeralPublicKey, metadata: buildAnnouncementMetadata(g.viewTag) });
        txs.push(txStep(1, `Send ${formatUnits(amount, t.decimals)} ${t.symbol} to a fresh stealth address`, transfer));
        txs.push(txStep(2, 'Announce the payment (ERC-5564) so the recipient can find it', { to: a.to, data: a.data, value: 0n }));
      }
      const [bal, nativeBal, gas] = await Promise.all([balanceOf(t, account), rc.client.getBalance({ address: account }), gasCost(account, txs, 200_000n)]);
      const short: string[] = [];
      if (!native && bal < amount) short.push(`${t.symbol}: has ${formatUnits(bal, t.decimals)}, needs ${formatUnits(amount, t.decimals)}`);
      const needEth = (native ? amount : 0n) + gas;
      if (nativeBal < needEth) short.push(`ETH: has ${formatUnits(nativeBal, 18)}, needs ${formatUnits(needEth, 18)} (${native ? 'amount + ' : ''}max network fee)`);
      if (short.length) return toJson({ ok: false, refused: 'insufficient balance', reason: short.join('; ') });
      const sim = txs.length === 1 ? await simulateCall(rc, { chainId: CHAIN_ID, from: account, to: txs[0]!.to, data: txs[0]!.data, value: BigInt(txs[0]!.value) }) : null;
      if (sim?.status === 'reverted') return toJson({ ok: false, refused: 'simulation reverted', reason: sim.revertReason ?? 'reverted' });
      return toJson({
        ok: true,
        stealthAddress: g.stealthAddress,
        ephemeralPublicKey: g.ephemeralPublicKey,
        viewTag: g.viewTag,
        recipientMetaAddress: meta,
        ...(lookedUp ? { registrant: lookedUp } : {}),
        token: t,
        amount: fmt(amount, t.decimals, t.symbol),
        delivered: fmt(delivered, t.decimals, t.symbol),
        omegaFee: line.text,
        transactions: txs,
        simulation: simSummary(sim, txs.length > 1 ? 'Several steps; each is an ordinary transfer or call.' : undefined),
        maxNetworkFee: fmt(gas, 18, 'ETH'),
        privacy: sdk.stealth.notes,
        howToSend: 'Sign and send in order from the account on chain 4663. The stealth address is new for this payment; build again for another payment (never reuse it).',
      });
    },

    // ---------------------------------------------------------------------------------------------- vault
    async vaultRead(i: { vault: string }) {
      const vault = parseAddress(i.vault, 'vault');
      const factories = vaultFactoriesFor(CHAIN_ID, null);
      const state = await readRecoveryState(rc, vault, factories).catch((e) => {
        throw new ToolError(`${vault} could not be read as an Omega vault (${(e as Error).message.split('\n')[0]}).`);
      });
      if (!state) throw new ToolError(`${vault} is not a contract on Robinhood Chain.`);
      const balances = await Promise.all(
        pinnedTokens().map(async (p) => {
          const raw = p.address === 'native' ? await rc.client.getBalance({ address: vault, blockNumber: state.block }) : (await readErc20Balance(rc, p.address, vault)).raw;
          return { symbol: p.symbol, address: p.address, ...fmt(raw, p.decimals, p.symbol) };
        }),
      );
      const fee = await vaultWithdrawFee(rc);
      const pending = state.pending.executeAfter > 0n;
      return toJson({
        vault: getAddress(state.vault),
        isOmegaVault: state.isOmegaVault,
        madeBy: state.madeBy ? getAddress(state.madeBy) : null,
        block: state.block,
        chainTime: new Date(Number(state.chainNow) * 1000).toISOString(),
        balances,
        nonce: state.nonce,
        activeDevices: state.activeDeviceCount,
        recovery: { delaySeconds: state.recoveryDelay, delayDays: Number(state.recoveryDelay) / 86_400, keyHash: state.recoveryKeyHash },
        pendingRecovery: pending ? { newDeviceKeyHash: state.pending.newDeviceKeyHash, executeAfter: new Date(Number(state.pending.executeAfter) * 1000).toISOString(), canFinalize: state.chainNow >= state.pending.executeAfter, note: 'A recovery hands the vault to a new device key after the delay; any active device can cancel it before then. If you did not start it, cancel it from your device now.' } : null,
        pendingWithdrawals: { count: 0, note: 'Omega vaults have no withdrawal queue: a withdrawal is one device-signed TRANSFER that runs at once when submitted. Nothing is waiting.' },
        withdrawFee: { bps: fee.bps, charged: fee.deployed && !!fee.sink, ...(fee.sink ? { feeAddress: getAddress(fee.sink) } : {}) },
        ...(state.isOmegaVault ? {} : { warning: 'This contract was NOT made by an Omega vault factory. Do not treat it as an Omega vault.' }),
        howToWithdraw: [
          'Withdrawals are signed on the user’s own device with its ML-DSA-65 device key (the Omega app or extension). Agents cannot sign them, and no tool here builds a vault signature.',
          `The device signs a TRANSFER of the amount to the recipient${fee.deployed && fee.sink ? `, plus a second TRANSFER of the Omega fee (${(fee.bps / 100).toFixed(2)}%) to Omega’s fee address` : ''}, using vault nonce ${state.nonce}.`,
          'Any wallet may then submit vault.transfer(action, auth); it only pays the network fee and cannot change the recipient or amount.',
        ],
      });
    },
  };
}

export type ActionTools = ReturnType<typeof createActionTools>;
export { MAX_REVOKES };
