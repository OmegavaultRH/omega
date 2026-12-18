/**
 * Swap execution with the built-in wallet: through the live Omega swap contract (OmegaSwapRouter, calldata built and
 * checked independently by @omega/security buildOmegaRouterSwap), or the exact Uniswap v3 calldata the web app builds
 * (@omega/chain uniswap). An exact-amount approval of the spender comes first when paying with a token (never
 * unlimited), then the swap. Each step opens the sign sheet (simulate → hold to sign → broadcast → live status).
 */
import { useState } from 'react';
import { View } from 'react-native';
import { keccak256 } from 'viem';
import { buildExactApprovalTx, buildExactInputPathTx, readErc20Allowance, UNISWAP_V3_DEPLOYMENTS, type SwapTx } from '@omega/chain';
import { readClient } from '../chain/reads';
import { space } from '../theme';
import type { TxIntent } from '../wallet/tx';
import { Badge, Btn, Note } from './index';
import { SignSheet } from './sign';

const ROUTER = UNISWAP_V3_DEPLOYMENTS[4663]!.swapRouter02;

export interface SwapPlan {
  from: `0x${string}`;
  /** null = pay with ETH */
  payToken: { address: `0x${string}`; symbol: string; decimals: number } | null;
  amountIn: bigint;
  outSymbol: string;
  summary: { label: string; value: string; strong?: boolean }[];
  omegaFee: string;
  /** The swap transaction (built from the quote/route). */
  swapTx: () => SwapTx;
  /** Who the exact approval goes to (default: Uniswap SwapRouter02). */
  spender?: { address: `0x${string}`; name: string };
}

export function SwapExecute({ plan, disabled }: { plan: SwapPlan; disabled?: boolean }) {
  const SPENDER = plan.spender?.address ?? ROUTER;
  const spenderName = plan.spender?.name ?? 'Router';
  const [intent, setIntent] = useState<TxIntent | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<'approve' | 'swap' | null>(null);

  const material = (tx: SwapTx, kind: 'approve' | 'swap') => ({
    chainId: 4663,
    from: plan.from.toLowerCase(),
    to: tx.to.toLowerCase(),
    assetId: plan.payToken ? `4663:${plan.payToken.address.toLowerCase()}` : '4663:native',
    amountRaw: plan.amountIn.toString(),
    valueRaw: tx.value.toString(),
    calldataHash: keccak256(tx.data),
    ...(kind === 'approve' ? { recipient: SPENDER.toLowerCase() } : {}),
  });

  const openSwap = () => {
    try {
      const tx = plan.swapTx();
      setStep('swap');
      setIntent({ chainId: 4663, from: plan.from, to: tx.to, data: tx.data, value: tx.value, title: `Swap to ${plan.outSymbol}`, kind: 'swap', material: material(tx, 'swap') });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const start = async () => {
    setErr(null);
    setBusy(true);
    try {
      if (plan.payToken) {
        const a = await readErc20Allowance(readClient(), plan.payToken.address, plan.from, SPENDER);
        if (a.raw < plan.amountIn) {
          const tx = buildExactApprovalTx(plan.payToken.address, SPENDER, plan.amountIn);
          setStep('approve');
          setIntent({ chainId: 4663, from: plan.from, to: tx.to, data: tx.data, value: 0n, title: `Allow exactly this ${plan.payToken.symbol}`, kind: 'approve', material: material(tx, 'approve') });
          return;
        }
      }
      openSwap();
    } catch (e) {
      setErr(e instanceof Error ? e.message.split('\n')[0]!.slice(0, 200) : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ gap: space[2] }}>
      {plan.payToken ? <Badge tone="info" plain>{`Two steps: allow exactly ${plan.payToken.symbol} for this swap, then swap`}</Badge> : null}
      <Btn label="Review swap" icon="swap" size="lg" busy={busy} disabled={disabled || busy} onPress={start} />
      {err ? <Note tone="bad">{err}</Note> : null}
      <SignSheet
        visible={!!intent}
        onClose={() => setIntent(null)}
        intent={intent}
        omegaFee={plan.omegaFee}
        summary={step === 'approve' ? [{ label: 'Permission', value: `${spenderName} may take exactly ${plan.summary[0]?.value ?? ''}, never more` }, { label: 'Spender', value: SPENDER }] : plan.summary}
        onDone={(r) => {
          if (step === 'approve' && r.stage === 'confirmed') setTimeout(openSwap, 400);
        }}
      />
    </View>
  );
}

export function directPathTx(p: { path: `0x${string}`; recipient: `0x${string}`; amountIn: bigint; minAmountOut: bigint; payWithEth: boolean }): SwapTx {
  return buildExactInputPathTx(4663, { ...p, deadlineSeconds: BigInt(Math.floor(Date.now() / 1000) + 600) });
}


export { omegaRouterTx } from '../lib/omegaRouterSwap';
