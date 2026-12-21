/**
 * Swap through the live Omega swap contract (OmegaSwapRouter on Robinhood Chain 4663 and on Base 8453) from the extension: an exact-amount approval job
 * first when the allowance is short, otherwise the swap job. The calldata is built and checked independently by the
 * shared builder (@omega/security buildOmegaRouterSwap), simulated with eth_call, and then goes through the normal
 * review → sign sheet (Omega wallet in the extension, or the website handoff). Approvals are exact-amount only.
 */
import { getAddress, keccak256 } from 'viem';
import { buildExactApprovalTx, formatBps, getReadableChain, readErc20Allowance } from '@omega/chain';
import { analyzeTransaction, buildOmegaRouterSwap } from '@omega/security';
import { omegaSwapStatus, type AnyRoute } from './anyToken.ts';
import { rc, type TokenDef } from './chain.ts';
import { fmt } from '../parts.tsx';
import type { JobCreatePayload } from './hoodlock.ts';

export type OmegaSwapJob = Omit<JobCreatePayload, 'kind'> & { kind: 'swap' | 'approve' };
export type OmegaSwapPrepared = { ok: true; job: OmegaSwapJob; step: 'approve' | 'swap'; note?: string } | { ok: false; reason: string };

const REVIEW_TTL_MS = 2 * 60_000;
/** The swap's on-chain deadline: a few minutes after the price, so a stale quote can never run later. */
const DEADLINE_S = 300n;

function analysisLine(from: `0x${string}`, tx: { to: `0x${string}`; data: `0x${string}`; value: bigint }, chainId: number, intent: Parameters<typeof analyzeTransaction>[1]['intent']): string {
  const r = analyzeTransaction({ from, to: tx.to, data: tx.data, value: tx.value }, { chainId, now: Date.now(), ...(intent ? { intent } : {}) });
  return `${r.verdictText}: ${r.findings.map((f) => f.title).join('; ') || 'no findings'}`.slice(0, 400);
}

const clip = (d: Record<string, string>) => Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.slice(0, 400)]));

export async function prepareOmegaSwap(chainId: number, owner: `0x${string}`, tIn: TokenDef, tOut: TokenDef, amountIn: bigint, route: AnyRoute, slippageBps: number): Promise<OmegaSwapPrepared> {
  if (route.mode !== 'omega') return { ok: false, reason: route.priceOnlyReason ?? 'This route cannot run through the Omega swap contract yet.' };
  const c = rc(chainId);
  const status = await omegaSwapStatus(chainId);
  if (!status.adapter || !status.open) return { ok: false, reason: 'The Omega swap contract is not open on this network.' };
  const adapter = status.adapter.toLowerCase() as `0x${string}`;
  const nowS = BigInt(Math.floor(Date.now() / 1000));
  const built = buildOmegaRouterSwap({ chainId, adapter, account: owner, route, tokenIn: tIn.address === 'native' ? 'native' : tIn.address, tokenOut: tOut.address === 'native' ? 'native' : tOut.address, amountIn, feeBps: route.feeBps, deadline: nowS + DEADLINE_S, nowSeconds: nowS });
  if (!built.ok) return { ok: false, reason: `Our independent check stopped this swap: ${built.checks.filter((x) => !x.ok).map((x) => x.label).join('; ')}.` };
  const chainName = `${getReadableChain(chainId)?.name ?? chainId} · ${chainId}`;
  const assetId = `${chainId}:${tIn.address === 'native' ? 'native' : tIn.address.toLowerCase()}`;
  const amountText = `${fmt(amountIn, tIn.decimals, 8)} ${tIn.symbol}`;
  const now = Date.now();
  const block = route.blockNumber;

  if (built.approveToken) {
    const allowance = (await readErc20Allowance(c, built.approveToken, owner, adapter)).raw;
    if (allowance < amountIn) {
      const tx = buildExactApprovalTx(built.approveToken, adapter, amountIn);
      const calldataHash = keccak256(tx.data);
      return {
        ok: true,
        step: 'approve',
        note: 'Step 1 of 2: allow the Omega swap contract to spend exactly this amount. Once that has gone through, tap Review swap again.',
        job: {
          kind: 'approve',
          idempotencyKey: `osa_${keccak256(new TextEncoder().encode(`${owner}:${calldataHash}:${block}`)).slice(2, 34)}`,
          material: { chainId, from: getAddress(owner), to: getAddress(tx.to), assetId, amountRaw: amountIn.toString(), valueRaw: '0', calldataHash, recipient: getAddress(adapter) },
          tx: { to: getAddress(tx.to), data: tx.data, value: '0', chainId },
          quote: { quoteId: `omega-swap-approve:${block}:${calldataHash.slice(0, 18)}`, expiresAt: now + 5 * 60_000, providerId: 'omega-universal' },
          summary: `Let the Omega swap contract spend exactly ${amountText}`,
          display: clip({
            amount: `Permission to spend exactly ${amountText} (${amountIn} base units)`,
            permissions: `Omega swap contract (${adapter}) may spend exactly this much ${tIn.symbol}, never unlimited`,
            feeProvider: 'None',
            feeOmega: `None for this step. On the swap: ${route.feeText}`,
            route: `Step 1 of 2 · then: swap ${tIn.symbol} for ${tOut.symbol} through the Omega swap contract`,
            chain: chainName,
            analysis: analysisLine(owner, { to: tx.to, data: tx.data, value: 0n }, chainId, { kind: 'approve', spender: adapter, token: built.approveToken, amount: amountIn }),
          }),
        },
      };
    }
  }

  const tx = built.tx;
  let simulation: string;
  try {
    await c.client.call({ account: getAddress(owner), to: getAddress(tx.to), data: tx.data, value: tx.value });
    simulation = 'Test run worked (eth_call at the latest block)';
  } catch (e) {
    const msg = e instanceof Error ? e.message.split('\n')[0]!.slice(0, 160) : String(e);
    return { ok: false, reason: `The Omega swap contract would reject this swap (${msg}). Nothing was prepared.` };
  }
  const calldataHash = keccak256(tx.data);
  const outText = (v: bigint) => `${fmt(v, tOut.decimals, 6)} ${tOut.address === 'native' ? 'ETH' : tOut.symbol}`;
  return {
    ok: true,
    step: 'swap',
    job: {
      kind: 'swap',
      idempotencyKey: `oss_${keccak256(new TextEncoder().encode(`${owner}:${calldataHash}`)).slice(2, 34)}`,
      material: { chainId, from: getAddress(owner), to: getAddress(tx.to), assetId, amountRaw: amountIn.toString(), valueRaw: tx.value.toString(), calldataHash },
      tx: { to: getAddress(tx.to), data: tx.data, value: tx.value.toString(), chainId },
      quote: { quoteId: `omega-swap:${block}:${calldataHash.slice(0, 18)}`, expiresAt: now + REVIEW_TTL_MS, providerId: 'omega-universal' },
      summary: `Swap ${amountText} → ${tOut.address === 'native' ? 'ETH' : tOut.symbol}`,
      display: clip({
        amount: amountText,
        expected: outText(route.expectedOut),
        minReceived: outText(route.minAmountOut),
        slippage: `${(slippageBps / 100).toFixed(2)}%${route.priceImpactBps === null ? '' : ` · price impact ${(route.priceImpactBps / 100).toFixed(2)}%`}`,
        feeProvider: 'Pool fees are in the price',
        feeOmega: `${route.feeText} · rate ${formatBps(route.feeBps)}, sent to Omega's fee collector`,
        route: `Omega swap contract · ${route.legLabels.join(' → ')}`,
        tokens: `${tIn.symbol} ${tIn.address === 'native' ? 'native' : tIn.address} → ${tOut.symbol} ${tOut.address}`,
        permissions: tIn.address === 'native' ? 'None requested' : `Exact permission for ${amountText} already given to the Omega swap contract`,
        balanceChange: `−${amountText}; +≥${outText(route.minAmountOut)}`,
        quotedAt: `block ${block}`,
        privacy: 'Public: everyone can see this swap',
        chain: chainName,
        simulation,
        checks: built.checks.map((x) => `${x.ok ? '✓' : '✗'} ${x.label}`).join(' · '),
        analysis: analysisLine(owner, tx, chainId, { kind: 'swap', recipient: owner, spender: adapter }),
        assetOut: tOut.id,
      }),
    },
  };
}
