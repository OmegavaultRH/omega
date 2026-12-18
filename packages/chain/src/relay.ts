/**
 * Relay bridge adapter (intent + solver), Robinhood Chain (4663) → Ethereum, Base, Arbitrum One, OP Mainnet.
 *
 *   How it works: the user deposits into the Relay depository on 4663 with an order id. A Relay solver pays the output
 *   on the destination chain (seconds) and settles against the depository later. The recipient, output token and
 *   destination are part of Relay's order (`protocol.v2.orderData`), NOT of the deposit calldata: the deposit binds
 *   only depositor, token, amount and the order id. Trust model: `intent_relayer`.
 *
 * The deposit transaction comes from the Relay API (`POST /quote`, keyless). Omega accepts it only when:
 *   - every transaction targets a pinned contract: the depository (deposit) or the input token (approve), on 4663;
 *   - the approval spender is the depository (or the pinned approval proxy) and the amount is exactly the input;
 *   - the deposit decodes as depositNative / depositErc20 with depositor = user, token and amount = request, and the
 *     order id = `protocol.v2.orderId`;
 *   - the order's recipient, destination chain, output currency and minimum amount match the request.
 * Any-token quotes (swap first, through Relay's pinned approval proxy): the swap calls may not transfer, permit or
 * raise allowances, and Omega rewrites the router's final minimum (0 in Relay's answers) to the order's expected
 * deposit less a capped slippage, so the transaction itself reverts unless that value reaches the depository.
 * Any other target raises `RelayTargetMismatchError` (refused; nothing is shown for signing).
 *
 * Verification (read-only, 2026-12-14; docs/research/providers-4663.md §1): from `api.relay.link/chains` id 4663:
 *   erc20Router v3.2 0x0729…97f7 (byte-identical to Arbitrum One), approvalProxy v3.2 0x5567…1e58 (immutables only vs
 *   Arbitrum). Depository 0x4cd0…bc31 returned by live `/quote` (owner 0xF61A…775A, allocator 0x63C1…6b56).
 *
 * API note: Relay deprecated keyless `POST /quote` on 2026-11-25 (throttled from 2027-01-09, retired 2027-02-23);
 * `POST /quote/v3` needs an API key (HTTP 401 without). Status uses the keyless `GET /intents/status/v3`.
 */
import { decodeFunctionData, encodeFunctionData, getAddress, parseAbi, type Hex } from 'viem';
import { z } from 'zod';
import { bridgeTokenPair, checkAppFee, PARTNER_MAX_FEE_BPS, type FetchLike, type PartnerAppFee, type PartnerBridgeRequest, type PartnerCall } from './across.ts';

type Addr = `0x${string}`;
export const RELAY_API = 'https://api.relay.link' as const;

export interface RelayDeployment {
  chainId: number;
  depository: Addr;
  erc20Router: Addr;
  approvalProxy: Addr;
  source: string;
  verifiedOn: string;
}

export const RELAY_DEPLOYMENTS: Readonly<Record<number, RelayDeployment>> = {
  4663: {
    chainId: 4663,
    depository: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
    erc20Router: '0x0729e2a4716d9f7dd17858d5d504426d228697f7',
    approvalProxy: '0x5567954cd026cebfe486062cb75848e0f1c12e58',
    source: 'https://api.relay.link/chains (id 4663) and a live /quote; docs/research/providers-4663.md',
    verifiedOn: '2026-12-14',
  },
  // Same addresses on Ethereum: api.relay.link/chains (id 1: protocol.v2.depository, contracts.v3.2) and a live
  // ETH → $LOCK quote (depositNative on this depository). Router and proxy bytecode identical to 4663; the depository
  // has the same length with different immutables.
  1: {
    chainId: 1,
    depository: '0x4cd00e387622c35bddb9b4c962c136462338bc31',
    erc20Router: '0x0729e2a4716d9f7dd17858d5d504426d228697f7',
    approvalProxy: '0x5567954cd026cebfe486062cb75848e0f1c12e58',
    source: 'https://api.relay.link/chains (id 1) and a live /quote',
    verifiedOn: '2026-12-17',
  },
};

/** Relay's chain slugs in `orderData` → chain id. */
export const RELAY_CHAIN_SLUGS: Readonly<Record<string, number>> = { robinhood: 4663, ethereum: 1, base: 8453, arbitrum: 42161, optimism: 10 };

export const RELAY_DEPOSITORY_ABI = parseAbi([
  'function depositNative(address depositor, bytes32 id) payable',
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);
export const RELAY_SELECTORS = { depositNative: '0x49290c1c', depositErc20: '0xe8017952' } as const;
const APPROVE_ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);
export const NATIVE_ZERO = '0x0000000000000000000000000000000000000000' as const;

export class RelayTargetMismatchError extends Error {
  readonly code = 'target_mismatch' as const;
  readonly expected: string;
  readonly got: string;
  readonly step: string;
  constructor(expected: string, got: string, step: string) {
    super(`Relay API returned ${step} target ${got}, not the pinned ${expected}. Quote refused; nothing was built.`);
    this.expected = expected;
    this.got = got;
    this.step = step;
  }
}

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const uint = z.string().regex(/^\d+$/);
const currency = z.object({ chainId: z.number().int(), address: addr, symbol: z.string().max(40), decimals: z.number().int() });
const usd = z.string().regex(/^\d+(\.\d+)?$/);
const amountObj = z.object({ currency, amount: uint, minimumAmount: uint.optional(), amountUsd: usd.optional() });
const slippageSide = z.object({ percent: z.string().regex(/^\d+(\.\d+)?$/).optional(), value: uint.optional() });
const TxData = z.object({ from: addr, to: addr, data: z.string().regex(/^0x[0-9a-fA-F]*$/), value: uint, chainId: z.number().int() });
export const RelayQuoteSchema = z.object({
  requestId: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  steps: z.array(z.object({ id: z.string().max(40), kind: z.string().max(40), requestId: z.string().optional(), items: z.array(z.object({ data: TxData })).min(1) })).min(1),
  fees: z.object({ gas: amountObj.optional(), relayer: amountObj.optional(), relayerGas: amountObj.optional(), relayerService: amountObj.optional(), app: amountObj.optional() }),
  details: z.object({ sender: addr, recipient: addr, currencyIn: amountObj, currencyOut: amountObj, timeEstimate: z.number().nonnegative(), rate: z.string().optional(), slippageTolerance: z.object({ origin: slippageSide.optional() }).optional() }),
  protocol: z
    .object({
      v2: z.object({
        orderId: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
        orderData: z.object({
          output: z.object({ chainId: z.string().max(40), calls: z.array(z.unknown()).optional(), payments: z.array(z.object({ recipient: addr, currency: addr, minimumAmount: uint, expectedAmount: uint.optional() })).min(1), deadline: z.number().int().optional() }),
          inputs: z.array(z.object({ refunds: z.array(z.object({ chainId: z.string().max(40), recipient: addr })).optional() })).optional(),
        }),
        paymentDetails: z.object({ depository: addr, currency: addr, amount: uint }).optional(),
      }),
    })
    .optional(),
});

export interface RelayQuote {
  provider: 'relay';
  request: PartnerBridgeRequest;
  requestId?: Hex;
  orderId: Hex;
  depository: Addr;
  inputToken: Addr | 'native';
  outputCurrency: Addr;
  inputAmount: bigint;
  expectedOutput: bigint;
  minimumOutput: bigint;
  /** inputAmount − expectedOutput (same decimals for every offered pair), in the input token. */
  totalFee: bigint;
  fees: { relayer: bigint; gasOrigin: bigint; app: bigint };
  /** Omega fast-bridge fee inside totalFee (Relay `fees.app` when an app fee was requested), in the input token. */
  omegaFee: bigint;
  /** The app fee Omega asked Relay to add, when any. */
  appFee?: PartnerAppFee;
  timeEstimateSec: number;
  /** API transactions, each re-validated. `approve` is present only for ERC-20 input. */
  approve?: PartnerCall;
  deposit: PartnerCall;
  /** Who the ERC-20 approval is for: the depository, or Relay's approval proxy when Relay swaps first. */
  spender: Addr;
  /** Any-token quotes: the swap-then-deposit Relay will run through its approval proxy (decoded and checked). */
  proxy?: RelayProxyDeposit;
  /**
   * Any-token quotes: what Relay's order expects in the depository (`protocol.v2.paymentDetails`) and the least the
   * deposit transaction accepts. `minDeposit` is written into the router's final call by Omega, so the whole transaction
   * reverts on-chain when the swap delivers less.
   */
  orderDeposit?: { currency: Addr; amount: bigint; minDeposit: bigint; toleranceBps: number };
  /** Any-token quotes: value lost between what goes in and what comes out (fees + price impact), in bps of the input's USD value. */
  valueLossBps?: number;
  /** Input and output token decimals (equal for the pinned assets; may differ for any-token quotes). */
  inputDecimals: number;
  outputDecimals: number;
  orderDeadline?: number;
  fetchedAt: number;
  expiresAt: number;
  limitations: string[];
}

export const RELAY_QUOTE_TTL_MS = 30_000;
/** Slippage the order's minimum may allow below the quoted output, on top of PARTNER_MAX_FEE_BPS. */
export const RELAY_MAX_SLIPPAGE_BPS = 200;
/** Any-token quotes: refuse when fees + price impact take more than this share of the input's dollar value. */
export const RELAY_ANY_TOKEN_MAX_LOSS_BPS = 1000;
/**
 * Any-token quotes: the swap may deliver at most this much less than the order's expected deposit (Relay's origin
 * slippage, capped here). Omega writes the resulting minimum into the deposit transaction itself.
 */
export const RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS = 300;
/** Used when Relay states no origin slippage. */
export const RELAY_ANY_TOKEN_DEFAULT_SLIPPAGE_BPS = 200;

/** Least deposit accepted for an order expecting `amount`, with `toleranceBps` (clamped to the cap). */
export function relayMinDeposit(amount: bigint, toleranceBps: number): bigint {
  const bps = Math.min(Math.max(0, Math.ceil(toleranceBps)), RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS);
  return (amount * BigInt(10_000 - bps)) / 10_000n;
}

/** Relay's origin slippage in bps (from `details.slippageTolerance.origin`), clamped to the cap; default when absent. */
export function relayOriginSlippageBps(origin: { percent?: string | undefined; value?: string | undefined } | undefined, depositAmount: bigint): number {
  let bps: number | undefined;
  if (origin?.percent !== undefined) bps = Math.ceil(Number(origin.percent) * 100 - 1e-9);
  else if (origin?.value !== undefined && depositAmount > 0n) bps = Number((BigInt(origin.value) * 10_000n + depositAmount - 1n) / depositAmount);
  if (bps === undefined || !Number.isFinite(bps) || bps < 0) bps = RELAY_ANY_TOKEN_DEFAULT_SLIPPAGE_BPS;
  return Math.min(bps, RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS);
}

export function relayQuoteBody(r: PartnerBridgeRequest, appFee?: PartnerAppFee): Record<string, unknown> {
  const p = bridgeTokenPair(r);
  const f = appFee ? checkAppFee(appFee) : undefined;
  return {
    ...(f && f.bps > 0 ? { appFees: [{ recipient: f.recipient, fee: String(f.bps) }] } : {}),
    user: getAddress(r.depositor),
    recipient: getAddress(r.recipient),
    originChainId: r.originChainId,
    destinationChainId: r.destinationChainId,
    originCurrency: p.native ? NATIVE_ZERO : getAddress(p.inputToken),
    destinationCurrency: p.outputNative ? NATIVE_ZERO : getAddress(p.outputToken),
    amount: r.amount.toString(),
    tradeType: 'EXACT_INPUT',
  };
}

const eq = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Validate a Relay `/quote` answer against the request and the pinned deployment. Pure. */
export function relayQuoteFromResponse(r: PartnerBridgeRequest, raw: unknown, now: number, appFee?: PartnerAppFee): RelayQuote {
  const dep = RELAY_DEPLOYMENTS[r.originChainId];
  if (!dep) throw new Error(`Relay deposits from chain ${r.originChainId} are not offered (no pinned depository)`);
  if (r.amount <= 0n) throw new Error('amount must be positive');
  const q = RelayQuoteSchema.parse(raw);
  const p = bridgeTokenPair(r);
  const inputToken: Addr | 'native' = p.native ? 'native' : (p.inputToken.toLowerCase() as Addr);
  const outputCurrency = (p.outputNative ? NATIVE_ZERO : p.outputToken).toLowerCase() as Addr;
  if (!q.protocol) throw new Error('Relay answer has no order data; the recipient cannot be checked. Refused.');
  const order = q.protocol.v2;
  // Recipient, destination and output are bound by the order, so the order must say exactly what the user asked for.
  if (!eq(q.details.recipient, r.recipient) || !order.orderData.output.payments.every((x) => eq(x.recipient, r.recipient))) throw new Error('Relay order pays a different recipient. Refused.');
  if (RELAY_CHAIN_SLUGS[order.orderData.output.chainId] !== r.destinationChainId || q.details.currencyOut.currency.chainId !== r.destinationChainId) throw new Error('Relay order is for a different destination chain. Refused.');
  if (!eq(q.details.currencyOut.currency.address, outputCurrency) || !order.orderData.output.payments.every((x) => eq(x.currency, outputCurrency))) throw new Error('Relay order pays a different token. Refused.');
  if (q.details.currencyIn.currency.chainId !== r.originChainId || !eq(q.details.currencyIn.currency.address, p.native ? NATIVE_ZERO : p.inputToken) || BigInt(q.details.currencyIn.amount) !== r.amount) throw new Error('Relay quote is for a different input. Refused.');
  if (order.paymentDetails && !eq(order.paymentDetails.depository, dep.depository)) throw new RelayTargetMismatchError(dep.depository, order.paymentDetails.depository, 'order depository');
  if (order.orderData.inputs?.some((i) => i.refunds?.some((x) => !eq(x.recipient, r.depositor) && !eq(x.recipient, r.recipient)))) throw new Error('Relay order refunds to an address that is neither you nor the recipient. Refused.');
  const expectedOutput = BigInt(q.details.currencyOut.amount);
  const minimumOutput = BigInt(order.orderData.output.payments[0]!.minimumAmount);
  // Destination calls would run arbitrary code with the output; Omega never asks for any (audit L1).
  if ((order.orderData.output.calls?.length ?? 0) > 0) throw new Error('Relay order carries destination calls. Refused.');
  // Refunds only on the origin or the destination chain (Relay refunds on the destination today), never a third chain
  // (audit L1). Smart-account senders are kept off Relay by the app (their address elsewhere may not be theirs, M2).
  const okSlugs = Object.entries(RELAY_CHAIN_SLUGS).filter(([, id]) => id === r.originChainId || id === r.destinationChainId).map(([s]) => s);
  if (order.orderData.inputs?.some((i) => i.refunds?.some((x) => !okSlugs.includes(x.chainId)))) throw new Error('Relay order refunds on a third chain. Refused.');
  let totalFee = 0n;
  let valueLossBps: number | undefined;
  if (p.custom) {
    // Different tokens in and out: compare value, not units. Relay prices both sides in USD; without both prices the
    // trade cannot be judged, so it is refused.
    if (expectedOutput <= 0n || minimumOutput <= 0n || minimumOutput > expectedOutput) throw new Error('Relay output amounts are out of range');
    const inUsd = Number(q.details.currencyIn.amountUsd ?? NaN);
    const outUsd = Number(q.details.currencyOut.amountUsd ?? NaN);
    if (!(inUsd > 0) || !(outUsd >= 0)) throw new Error('Relay gave no dollar value for this trade, so it cannot be checked. Refused.');
    valueLossBps = Math.max(0, Math.round(((inUsd - outUsd) / inUsd) * 10_000));
    if (valueLossBps > RELAY_ANY_TOKEN_MAX_LOSS_BPS) throw new Error(`You would lose ${(valueLossBps / 100).toFixed(1)}% of the value (fees and price impact), above the ${RELAY_ANY_TOKEN_MAX_LOSS_BPS / 100}% limit. Refused.`);
    // The order binds minimumAmount: the solver may pay exactly that. Cap it below the quoted output (audit M1).
    const anyFloor = (expectedOutput * BigInt(10_000 - RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS)) / 10_000n;
    if (order.orderData.output.payments.some((x) => BigInt(x.minimumAmount) < anyFloor)) throw new Error(`Relay order lets the solver pay more than ${RELAY_ANY_TOKEN_MAX_SLIPPAGE_BPS / 100}% below the quote. Refused.`);
  } else {
    if (p.inputDecimals !== p.outputDecimals) throw new Error('input and output decimals differ; not offered');
    if (expectedOutput <= 0n || expectedOutput > r.amount || minimumOutput <= 0n || minimumOutput > expectedOutput) throw new Error('Relay output amounts are out of range');
    totalFee = r.amount - expectedOutput;
    if (totalFee * 10_000n > r.amount * BigInt(PARTNER_MAX_FEE_BPS)) throw new Error(`Relay fee is above ${PARTNER_MAX_FEE_BPS / 100}% of the amount; refused`);
    // The order binds minimumAmount, not the displayed amount: the solver may pay exactly the minimum. Cap what the
    // minimum may give away (partner fee cap + 2% slippage), on every payment of the order (audit 2026-12-18, M1).
    const floor = (r.amount * BigInt(10_000 - PARTNER_MAX_FEE_BPS - RELAY_MAX_SLIPPAGE_BPS)) / 10_000n;
    if (order.orderData.output.payments.some((x) => BigInt(x.minimumAmount) < floor)) throw new Error(`Relay order lets the solver pay less than ${(10_000 - PARTNER_MAX_FEE_BPS - RELAY_MAX_SLIPPAGE_BPS) / 100}% of the amount. Refused.`);
  }

  // Omega app fee: Relay reports it as fees.app. It must not exceed what Omega asked for (rounding: +1 unit); an app fee
  // nobody asked for is refused, so a quote never carries a hidden integrator fee.
  const app = q.fees.app;
  const appAmount = BigInt(app?.amount ?? '0');
  const askedBps = appFee ? checkAppFee(appFee).bps : 0;
  if (appAmount > 0n) {
    if (askedBps === 0) throw new Error('Relay quote carries an app fee Omega did not ask for. Refused.');
    const sameUnit = app!.currency.chainId === r.originChainId && eq(app!.currency.address, p.native ? NATIVE_ZERO : p.inputToken);
    if (sameUnit && appAmount > (r.amount * BigInt(askedBps)) / 10_000n + 1n) throw new Error('Relay app fee is above the Omega fast-bridge fee. Refused.');
  }

  let approve: PartnerCall | undefined;
  let deposit: PartnerCall | undefined;
  let approveSpender: string | undefined;
  let proxy: RelayProxyDeposit | undefined;
  let orderDeposit: RelayQuote['orderDeposit'];
  for (const step of q.steps) {
    if (step.kind !== 'transaction') throw new Error(`Relay step "${step.id}" is a ${step.kind}, not a transaction. Refused.`);
    for (const { data: t } of step.items) {
      if (t.chainId !== r.originChainId) throw new Error(`Relay step "${step.id}" is on chain ${t.chainId}. Refused.`);
      if (!eq(t.from, r.depositor)) throw new Error(`Relay step "${step.id}" is for another sender. Refused.`);
      const call: PartnerCall = { chainId: t.chainId, to: getAddress(t.to), data: t.data as Hex, value: BigInt(t.value) };
      if (step.id === 'approve') {
        if (p.native) throw new Error('Relay asked for an approval on a native deposit. Refused.');
        if (!eq(t.to, p.inputToken)) throw new RelayTargetMismatchError(p.inputToken, t.to, 'approval');
        const d = decodeFunctionData({ abi: APPROVE_ABI, data: call.data });
        const spender = String(d.args[0]);
        if (!eq(spender, dep.depository) && !eq(spender, dep.approvalProxy)) throw new RelayTargetMismatchError(dep.depository, spender, 'approval spender');
        if (d.args[1] !== r.amount) throw new Error('Relay approval is not exactly the deposit amount. Refused.');
        if (call.value !== 0n) throw new Error('Relay approval sends ETH. Refused.');
        approve = call;
        approveSpender = spender;
      } else if (step.id === 'deposit' && p.custom && !p.native && eq(t.to, dep.approvalProxy)) {
        // Any-token: Relay swaps the token first, then deposits the result for this order. Every part is checked, and
        // Omega writes the order's expected deposit (less a capped slippage) into the router's final call, so the
        // transaction itself reverts unless that much reaches the depository. Relay's own answer carries 0 there.
        const pd = order.paymentDetails;
        if (!pd || BigInt(pd.amount) <= 0n) throw new Error('Relay swap-and-deposit names no expected deposit for the order, so the swap result cannot be enforced. Refused.');
        const expected = BigInt(pd.amount);
        const toleranceBps = relayOriginSlippageBps(q.details.slippageTolerance?.origin, expected);
        const minDeposit = relayMinDeposit(expected, toleranceBps);
        if (minDeposit <= 0n) throw new Error('Relay expected deposit is too small to enforce. Refused.');
        let data: Hex;
        try {
          data = rewriteRelayProxyMinDeposit(call.data, minDeposit);
        } catch (err) {
          throw new Error(`Relay swap-and-deposit refused: ${(err as Error).message}`);
        }
        const rewritten: PartnerCall = { ...call, data };
        const v = checkRelayProxyDeposit(rewritten, { chainId: r.originChainId, depositor: r.depositor, inputToken: p.inputToken, amount: r.amount, orderId: order.orderId as Hex, depositCurrency: pd.currency as Addr, minDeposit });
        const bad = v.checks.find((c) => !c.ok);
        if (bad || !v.decoded) throw new Error(`Relay swap-and-deposit refused: ${bad ? bad.label.toLowerCase() : 'not decoded'} (${bad?.detail ?? ''}).`);
        proxy = v.decoded;
        orderDeposit = { currency: getAddress(pd.currency) as Addr, amount: expected, minDeposit, toleranceBps };
        deposit = rewritten;
      } else if (step.id === 'deposit') {
        if (!eq(t.to, dep.depository)) throw new RelayTargetMismatchError(dep.depository, t.to, 'deposit');
        const d = decodeRelayDepositCall(call.data);
        if (!d) throw new Error('Relay deposit calldata is not depositNative / depositErc20. Refused.');
        if (!eq(d.depositor, r.depositor)) throw new Error('Relay deposit credits another depositor. Refused.');
        if (!eq(d.id, order.orderId)) throw new Error('Relay deposit id does not match the order. Refused.');
        if (p.native) {
          if (d.fn !== 'depositNative' || call.value !== r.amount) throw new Error('Relay native deposit amount does not match. Refused.');
        } else if (d.fn !== 'depositErc20' || !eq(d.token, p.inputToken) || d.amount !== r.amount || call.value !== 0n) throw new Error('Relay token deposit does not match. Refused.');
        deposit = call;
      } else {
        throw new Error(`Relay returned an unexpected step "${step.id}". Refused.`);
      }
    }
  }
  if (!deposit) throw new Error('Relay returned no deposit step. Refused.');
  // The approval must be for the contract that pulls the tokens: the proxy when Relay swaps, else the depository.
  const spender = getAddress(proxy ? dep.approvalProxy : dep.depository);
  if (approve && !eq(approveSpender, spender)) throw new RelayTargetMismatchError(spender, approveSpender ?? '?', 'approval spender');
  if (!p.native && !approve) {
    /* allowance may already cover it; the UI re-reads the allowance and builds an exact approval itself if needed */
  }
  return {
    provider: 'relay',
    request: r,
    ...(q.requestId ? { requestId: q.requestId as Hex } : {}),
    orderId: order.orderId as Hex,
    depository: getAddress(dep.depository),
    inputToken,
    outputCurrency,
    inputAmount: r.amount,
    expectedOutput,
    minimumOutput,
    totalFee,
    fees: { relayer: BigInt(q.fees.relayer?.amount ?? '0'), gasOrigin: BigInt(q.fees.gas?.amount ?? '0'), app: appAmount },
    omegaFee: appAmount,
    ...(appFee && askedBps > 0 ? { appFee: checkAppFee(appFee) } : {}),
    timeEstimateSec: q.details.timeEstimate,
    ...(approve ? { approve } : {}),
    deposit,
    spender,
    ...(proxy ? { proxy } : {}),
    ...(orderDeposit ? { orderDeposit } : {}),
    ...(valueLossBps !== undefined ? { valueLossBps } : {}),
    inputDecimals: p.inputDecimals,
    outputDecimals: p.outputDecimals,
    ...(order.orderData.output.deadline ? { orderDeadline: order.orderData.output.deadline } : {}),
    fetchedAt: now,
    expiresAt: now + RELAY_QUOTE_TTL_MS,
    limitations: [
      'A Relay solver pays you on the destination chain and settles with the depository later. You trust that the solver fills the order.',
      "The recipient and destination are part of Relay's order, not of the deposit transaction. Omega checks the order matches your request, but the binding of order id to order is attested by Relay.",
      `If the order is not filled, Relay refunds per its order terms${order.orderData.output.deadline ? ` after ${new Date(order.orderData.output.deadline * 1000).toISOString()}` : ''}.`,
      'Public on both chains: amounts, addresses and timing are visible.',
      'Relay retires the keyless quote endpoint on 2027-02-23; after that an API key is required.',
    ],
  };
}

/**
 * `appFee`: the Omega fast-bridge fee (BRIDGE_FAST bps, recipient = OmegaFeeConfig.feeRecipient). Omit it while the
 * fee table is not deployed; the quote then carries no Omega fee.
 */
export async function quoteRelay(r: PartnerBridgeRequest, opts: { fetchFn?: FetchLike; now?: number; signal?: AbortSignal; appFee?: PartnerAppFee } = {}): Promise<RelayQuote> {
  // Only chains whose Relay slug is pinned can be checked; ask nothing (no recipient or amount sent) for the others.
  if (!Object.values(RELAY_CHAIN_SLUGS).includes(r.destinationChainId)) throw new Error('Relay is not offered to this chain yet.');
  const fetchFn = opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
  const res = await fetchFn(`${RELAY_API}/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(relayQuoteBody(r, opts.appFee)), ...(opts.signal ? { signal: opts.signal } : {}) });
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Relay answered ${res.status}: ${body && typeof body === 'object' && 'message' in body ? String((body as { message: unknown }).message).slice(0, 200) : 'error'}`);
  return relayQuoteFromResponse(r, body, opts.now ?? Date.now(), opts.appFee);
}

export interface RelayDepositCall {
  fn: 'depositNative' | 'depositErc20';
  depositor: Addr;
  token?: Addr;
  amount?: bigint;
  id: Hex;
}

export function decodeRelayDepositCall(data: Hex): RelayDepositCall | null {
  try {
    const d = decodeFunctionData({ abi: RELAY_DEPOSITORY_ABI, data });
    if (d.functionName === 'depositNative') return { fn: 'depositNative', depositor: getAddress(d.args[0]), id: d.args[1] };
    return { fn: 'depositErc20', depositor: getAddress(d.args[0]), token: getAddress(d.args[1]), amount: d.args[2], id: d.args[3] };
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------ any-token (swap first)
/**
 * Relay's approval proxy runs `transferAndMulticall`: it pulls exactly the user's tokens, runs a list of calls (a DEX
 * swap), and the last call goes to Relay's pinned ERC-20 router, which sends the swap result into the pinned depository
 * for the user's order. Recorded on 4663 on 2026-12-17 ($LOCK → ETH and $LOCK → USDC quotes, fixtures/partner).
 */
export const RELAY_PROXY_ABI = parseAbi([
  'function transferAndMulticall(address[] tokens, uint256[] amounts, (address target, bool allowFailure, uint256 value, bytes callData)[] calls, address refundTo, address nftRecipient, bytes metadata)',
]);
export const RELAY_ROUTER_CLEANUP_ABI = parseAbi([
  'function cleanupNativeViaCall(uint256 minAmount, address recipient, bytes data)',
  'function cleanupErc20sViaCall(address[] tokens, address[] tos, bytes[] datas, uint256[] minAmounts)',
]);
/** The depository's deposit-the-router's-balance variant (amount = what the router holds). */
export const RELAY_DEPOSITORY_ROUTER_ABI = parseAbi(['function depositErc20(address depositor, address token, bytes32 id)']);

export interface RelayProxyDeposit {
  token: Addr;
  amount: bigint;
  /** Contracts the swap calls (other than the token approval and the final router call). Not pinned: Relay picks them. */
  swapTargets: Addr[];
  /** Where Relay's proxy sends anything left over. Relay's own address, not yours. */
  refundTo: Addr;
  /** What lands in the depository for the order: 'native' (ETH) or the token address. */
  deposits: Addr | 'native';
  /** The least the router accepts to deposit; below it the whole transaction reverts. */
  minDeposit: bigint;
  orderId: Hex;
}
export interface RelayProxyCheck {
  label: string;
  ok: boolean;
  detail: string;
}

type ProxyCall = { target: Addr; allowFailure: boolean; value: bigint; callData: Hex };

/**
 * Selectors that move or unlock tokens without a swap. None may appear inside the swap list: with them a bad quote
 * could send the input (or the swap result) anywhere and still look like a deposit.
 */
export const RELAY_PROXY_FORBIDDEN_SELECTORS: Readonly<Record<string, string>> = {
  '0xa9059cbb': 'transfer',
  '0x23b872dd': 'transferFrom',
  '0xd505accf': 'permit',
  '0x8fcbaf0c': 'permit (DAI-style)',
  '0x39509351': 'increaseAllowance',
};
const APPROVE_SELECTOR = '0x095ea7b3';
const sel = (d: Hex) => d.slice(0, 10).toLowerCase();

/**
 * Replace the minimum amount(s) in the router's final call (`cleanupNativeViaCall` / `cleanupErc20sViaCall`) of a
 * Relay `transferAndMulticall`. Relay's quotes carry 0 there; with `minDeposit` the router reverts (and with it the
 * whole transaction) unless the swap left at least that much for the depository. Throws when the call is not that shape.
 */
export function rewriteRelayProxyMinDeposit(data: Hex, minDeposit: bigint): Hex {
  if (minDeposit <= 0n) throw new Error('minimum deposit must be positive');
  const args = [...decodeFunctionData({ abi: RELAY_PROXY_ABI, data }).args] as unknown[];
  const calls = [...(args[2] as readonly ProxyCall[])].map((c) => ({ ...c }));
  const last = calls[calls.length - 1];
  if (!last) throw new Error('no calls');
  const f = decodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, data: last.callData });
  if (f.functionName === 'cleanupNativeViaCall') {
    const [, to, d] = f.args;
    last.callData = encodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, functionName: 'cleanupNativeViaCall', args: [minDeposit, to, d] });
  } else {
    const [toks, tos, datas, mins] = f.args;
    if (toks.length !== 1 || tos.length !== 1 || datas.length !== 1 || mins.length !== 1) throw new Error('the final deposit is not a single token');
    last.callData = encodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, functionName: 'cleanupErc20sViaCall', args: [toks, tos, datas, [minDeposit]] });
  }
  args[2] = calls;
  return encodeFunctionData({ abi: RELAY_PROXY_ABI, functionName: 'transferAndMulticall', args: args as never });
}

/**
 * Check a swap-then-deposit through Relay's pinned approval proxy. Pure; shared by the quote parser and the
 * independent check in @omega/security. Every call in the list must succeed (allowFailure false), so the swap and the
 * deposit happen together or not at all; the router's final call must require at least `minDeposit` (> 0), so the
 * transaction reverts unless that much reaches the depository for the order. The swap calls themselves go to
 * contracts Relay picks; they may not transfer, permit or raise allowances, and may approve only your token, at most
 * your amount, to a contract the list calls later.
 */
export function checkRelayProxyDeposit(
  tx: { chainId: number; to: string; data: Hex; value: bigint },
  e: { chainId: number; depositor: string; inputToken: string; amount: bigint; orderId: Hex; depositCurrency?: string; minDeposit: bigint },
): { ok: boolean; checks: RelayProxyCheck[]; decoded?: RelayProxyDeposit } {
  const checks: RelayProxyCheck[] = [];
  const push = (label: string, ok: boolean, detail: string) => checks.push({ label, ok, detail });
  const dep = RELAY_DEPLOYMENTS[e.chainId];
  push('Calls the pinned Relay approval proxy', !!dep && eq(tx.to, dep.approvalProxy), tx.to);
  push('Sends no ETH', tx.value === 0n, `${tx.value} wei`);
  let a: readonly unknown[] | undefined;
  try {
    a = decodeFunctionData({ abi: RELAY_PROXY_ABI, data: tx.data }).args;
  } catch {
    /* not decoded */
  }
  push('Function is Relay swap-and-deposit (transferAndMulticall)', !!a, a ? 'transferAndMulticall' : 'not decoded');
  if (!a || !dep) return { ok: false, checks };
  const [tokens, amounts, calls, refundTo] = a as [readonly Addr[], readonly bigint[], readonly ProxyCall[], Addr];
  push('Takes only the token you chose, exactly your amount', tokens.length === 1 && amounts.length === 1 && eq(tokens[0], e.inputToken) && amounts[0] === e.amount, `${tokens.join(',')} · ${amounts.map(String).join(',')}`);
  push('Every step must succeed, or nothing happens', calls.length >= 2 && calls.every((c) => c.allowFailure === false), `${calls.length} steps`);
  push('No step sends ETH of its own', calls.every((c) => c.value === 0n), calls.map((c) => String(c.value)).join(','));
  if (calls.length === 0) return { ok: false, checks };
  const body = calls.slice(0, -1);
  // No step may move tokens directly, sign them away, or raise an allowance.
  const forbidden = body.filter((c) => RELAY_PROXY_FORBIDDEN_SELECTORS[sel(c.callData)] !== undefined);
  push('No step transfers tokens, uses a permit or raises an allowance', forbidden.length === 0, forbidden.map((c) => `${RELAY_PROXY_FORBIDDEN_SELECTORS[sel(c.callData)]} on ${c.target}`).join(', ') || 'none');
  // Calls to your token: approvals only (anything else on it could move it).
  const onInput = body.filter((c) => eq(c.target, e.inputToken) && sel(c.callData) !== APPROVE_SELECTOR);
  push('Your token is only approved inside the swap, never moved directly', onInput.length === 0, onInput.map((c) => sel(c.callData)).join(',') || 'approvals only');
  // Token approvals inside the list: only your token, at most your amount, and only to a contract called later
  // (the swap that uses it), never to an address that is not part of this transaction.
  let approvalsOk = true;
  const approvalDetail: string[] = [];
  body.forEach((c, i) => {
    if (sel(c.callData) !== APPROVE_SELECTOR) return;
    try {
      const d = decodeFunctionData({ abi: APPROVE_ABI, data: c.callData });
      const spender = String(d.args[0]);
      const laterTarget = body.slice(i + 1).some((x) => eq(x.target, spender));
      approvalDetail.push(`${c.target} → ${spender} · ${d.args[1]}`);
      if (!eq(c.target, e.inputToken) || d.args[1] > e.amount || !laterTarget || eq(spender, dep.erc20Router) || eq(spender, dep.depository) || eq(spender, dep.approvalProxy)) approvalsOk = false;
    } catch {
      approvalsOk = false;
      approvalDetail.push(`${c.target} → not decoded`);
    }
  });
  push('Approvals inside the swap: only your token, at most your amount, only to the swap contract it calls next', approvalsOk, approvalDetail.join(', ') || 'none');
  // Nothing in the list may call the depository or the proxy directly; only the router's final call deposits.
  const last = calls[calls.length - 1]!;
  push('Last step is the pinned Relay router', eq(last.target, dep.erc20Router), last.target);
  push('No other step calls Relay contracts', body.every((c) => !eq(c.target, dep.depository) && !eq(c.target, dep.erc20Router) && !eq(c.target, dep.approvalProxy)), body.map((c) => c.target).join(','));
  let deposits: Addr | 'native' | undefined;
  let depositor: string | undefined;
  let id: string | undefined;
  let minAmount: bigint | undefined;
  try {
    const f = decodeFunctionData({ abi: RELAY_ROUTER_CLEANUP_ABI, data: last.callData });
    if (f.functionName === 'cleanupNativeViaCall') {
      const [min, to, data] = f.args;
      if (eq(to, dep.depository)) {
        const d = decodeRelayDepositCall(data);
        if (d?.fn === 'depositNative') ((deposits = 'native'), (depositor = d.depositor), (id = d.id), (minAmount = min));
      }
    } else {
      const [toks, tos, datas, mins] = f.args;
      if (toks.length === 1 && tos.length === 1 && datas.length === 1 && mins.length === 1 && eq(tos[0], dep.depository)) {
        const d = decodeFunctionData({ abi: RELAY_DEPOSITORY_ROUTER_ABI, data: datas[0]! });
        if (eq(d.args[1], toks[0])) ((deposits = getAddress(toks[0]!)), (depositor = d.args[0]), (id = d.args[2]), (minAmount = mins[0]));
      }
    }
  } catch {
    /* not decoded */
  }
  push('Ends with a deposit into the pinned Relay depository', !!deposits, deposits ?? 'not decoded');
  push('The deposit credits you', eq(depositor, e.depositor), depositor ?? '?');
  push('Order id matches the quoted order', eq(id, e.orderId), id ?? '?');
  if (e.depositCurrency !== undefined) push("Deposits the token Relay's order expects", !!deposits && eq(deposits === 'native' ? NATIVE_ZERO : deposits, e.depositCurrency), String(deposits));
  push(
    "The transaction reverts unless the swap deposits at least the order's amount (less slippage)",
    e.minDeposit > 0n && minAmount !== undefined && minAmount >= e.minDeposit,
    minAmount === undefined ? 'no minimum decoded' : e.minDeposit > 0n ? `at least ${minAmount} (needed ≥ ${e.minDeposit})` : 'no expected deposit for the order',
  );
  const ok = checks.every((c) => c.ok);
  if (!ok || !deposits || minAmount === undefined) return { ok: false, checks };
  const swapTargets = body.filter((c) => !eq(c.target, e.inputToken)).map((c) => getAddress(c.target));
  return { ok, checks, decoded: { token: getAddress(tokens[0]!), amount: amounts[0]!, swapTargets, refundTo: getAddress(refundTo), deposits, minDeposit: minAmount, orderId: e.orderId } };
}

/** True when `to` on `chainId` is a pinned Relay contract (depository). */
export function isRelayDepository(chainId: number, to: string): boolean {
  return eq(RELAY_DEPLOYMENTS[chainId]?.depository, to);
}

// ------------------------------------------------------------------------------------------------ status
export type RelayFillStatus = 'waiting' | 'pending' | 'submitted' | 'success' | 'delayed' | 'refunded' | 'failure' | 'unknown';
export interface RelayStatus {
  status: RelayFillStatus;
  destinationTxHashes: Hex[];
  originTxHashes: Hex[];
  observedAt: number;
  source: string;
}
const RelayStatusSchema = z.object({ status: z.string().max(40), txHashes: z.array(z.string()).optional(), inTxHashes: z.array(z.string()).optional() });

export function relayStatusFromResponse(raw: unknown, now: number): RelayStatus {
  const s = RelayStatusSchema.parse(raw);
  const known: RelayFillStatus[] = ['waiting', 'pending', 'submitted', 'success', 'delayed', 'refunded', 'failure'];
  const status = (known as string[]).includes(s.status) ? (s.status as RelayFillStatus) : s.status === 'refund' ? 'refunded' : 'unknown';
  const h = (xs?: string[]) => (xs ?? []).filter((x) => /^0x[0-9a-fA-F]{64}$/.test(x)) as Hex[];
  return { status, destinationTxHashes: h(s.txHashes), originTxHashes: h(s.inTxHashes), observedAt: now, source: RELAY_API };
}

/** Fill status by request id (keyless v3 endpoint, read-only). */
export async function relayRequestStatus(requestId: Hex, opts: { fetchFn?: FetchLike; now?: number } = {}): Promise<RelayStatus> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(requestId)) throw new Error('request id must be 32 bytes');
  const fetchFn = opts.fetchFn ?? (globalThis.fetch as unknown as FetchLike);
  const res = await fetchFn(`${RELAY_API}/intents/status/v3?requestId=${requestId}`);
  const body = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Relay status answered ${res.status}`);
  return relayStatusFromResponse(body, opts.now ?? Date.now());
}
