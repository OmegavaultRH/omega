/**
 * Quote schema (brief §13.1). Every quote must carry: source/destination chain, token addresses, amounts,
 * minimum received, price impact/slippage, provider/network/Omega fees, expiry, route steps, privacy mode
 * and limitations, contract target and expected action. Amounts are decimal-integer strings on the wire and
 * bigint after parsing.
 */
import { z } from 'zod';
import { addressSchema, NATIVE } from './asset.ts';

const rawAmount = z
  .string()
  .regex(/^\d+$/, 'amount must be a base-unit decimal integer string')
  .transform((s) => BigInt(s))
  .refine((v) => v < 1n << 256n, 'amount exceeds uint256');

const tokenRef = z
  .object({
    chainId: z.number().int().positive(),
    address: z.union([z.literal(NATIVE), addressSchema]),
    symbol: z.string().min(1).max(32),
    decimals: z.number().int().min(0).max(255),
  })
  .strict();

const feeLine = z
  .object({
    kind: z.enum(['provider', 'network', 'omega']),
    label: z.string().min(1),
    token: tokenRef,
    amount: rawAmount,
    /** `estimate` for gas, `exact` for fixed fees deducted on-chain. */
    precision: z.enum(['exact', 'estimate', 'maximum']),
    /** Who receives it. Omega fees must name the fee contract; external fees are not Omega earnings. */
    recipient: addressSchema.optional(),
  })
  .strict();

const routeStep = z
  .object({
    index: z.number().int().min(0),
    kind: z.enum(['approve', 'swap', 'wrap', 'unwrap', 'bridge_send', 'bridge_receive', 'deposit', 'withdraw', 'claim']),
    chainId: z.number().int().positive(),
    protocol: z.string().min(1),
    target: addressSchema,
    tokenIn: tokenRef.optional(),
    tokenOut: tokenRef.optional(),
    visibility: z.enum(['public', 'private']),
  })
  .strict();

export const PRIVACY_MODES = ['public', 'private', 'private_unavailable'] as const;

export const QuoteSchema = z
  .object({
    schemaVersion: z.literal(1),
    quoteId: z.string().min(1),
    providerId: z.string().min(1),
    sourceChainId: z.number().int().positive(),
    destinationChainId: z.number().int().positive(),
    tokenIn: tokenRef,
    tokenOut: tokenRef,
    amountIn: rawAmount,
    expectedAmountOut: rawAmount,
    minimumReceived: rawAmount,
    priceImpactBps: z.number().int().min(0).max(10_000),
    slippageBps: z.number().int().min(0).max(10_000),
    fees: z.array(feeLine).min(1),
    createdAt: z.number().int(),
    expiresAt: z.number().int(),
    routeSteps: z.array(routeStep).min(1),
    privacyMode: z.enum(PRIVACY_MODES),
    limitations: z.array(z.string().min(1)),
    /** Contract that the user's transaction calls. */
    target: addressSchema,
    /** Human-readable expected action plus selector so the review screen and analyzer can cross-check. */
    expectedAction: z
      .object({ description: z.string().min(1), selector: z.string().regex(/^0x[0-9a-fA-F]{8}$/).optional() })
      .strict(),
    recipient: addressSchema,
    /** Approval needed before execution. Unlimited approvals are never proposed by default. */
    approval: z
      .object({ token: tokenRef, spender: addressSchema, amount: rawAmount })
      .strict()
      .optional(),
    /** Price source for any fiat display; amounts above are authoritative. */
    priceSource: z.object({ name: z.string(), at: z.number().int() }).strict().optional(),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (q.expiresAt <= q.createdAt) ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'expiry must be after creation' });
    if (q.minimumReceived > q.expectedAmountOut) {
      ctx.addIssue({ code: 'custom', path: ['minimumReceived'], message: 'minimum received exceeds expected output' });
    }
    if (q.tokenIn.chainId !== q.sourceChainId) ctx.addIssue({ code: 'custom', path: ['tokenIn'], message: 'tokenIn chain mismatch' });
    if (q.tokenOut.chainId !== q.destinationChainId) ctx.addIssue({ code: 'custom', path: ['tokenOut'], message: 'tokenOut chain mismatch' });
    if (!q.fees.some((f) => f.kind === 'network')) ctx.addIssue({ code: 'custom', path: ['fees'], message: 'network fee line required' });
    if (!q.fees.some((f) => f.kind === 'omega')) {
      ctx.addIssue({ code: 'custom', path: ['fees'], message: 'omega fee line required (use amount 0 when none)' });
    }
    if (q.privacyMode === 'private' && q.routeSteps.some((s) => s.visibility === 'public')) {
      ctx.addIssue({ code: 'custom', path: ['privacyMode'], message: 'a route with public steps cannot be labeled private' });
    }
    if (q.approval && q.approval.amount === (1n << 256n) - 1n) {
      ctx.addIssue({ code: 'custom', path: ['approval'], message: 'unlimited approvals are not proposed by quotes' });
    }
    const idx = q.routeSteps.map((s) => s.index);
    if (idx.some((v, i) => v !== i)) ctx.addIssue({ code: 'custom', path: ['routeSteps'], message: 'route steps must be indexed 0..n-1' });
  });

export type QuoteInput = z.input<typeof QuoteSchema>;
export type Quote = z.output<typeof QuoteSchema>;

export function parseQuote(input: unknown): Quote {
  return QuoteSchema.parse(input);
}

export function quoteSecondsRemaining(q: Pick<Quote, 'expiresAt'>, now: number): number {
  return Math.max(0, Math.floor((q.expiresAt - now) / 1000));
}

export function isQuoteFresh(q: Pick<Quote, 'expiresAt'>, now: number): boolean {
  return now < q.expiresAt;
}
