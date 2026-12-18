/** Omega bridge web flow: availability, quote, steps and checks. Synthetic addresses, injected readers, no network. */
import { describe, expect, it } from 'vitest';
import { decodeFunctionData } from 'viem';
import { OMEGA_XCHAIN_ENDPOINT_ABI, type XChainDeployment, type XChainIntent } from '@omega/chain';
import { parseMarginPercent, planXChainCancel, planXChainOpen, planXChainRefund, quoteOmegaRoute, xchainAssetPair, xchainBlocker, xchainOutput, xchainSource } from './xchain.ts';
import { evaluateWrite } from './writeGate.ts';

const EP = '0x00000000000000000000000000000000000e0002' as const;
const PEER = '0x00000000000000000000000000000000000e1e01' as const;
const ME = '0x00000000000000000000000000000000000a11ce' as const;
const TO = '0x00000000000000000000000000000000000b0b0b' as const;
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73' as const;
const NOW = 1_800_000_000_000;
const SRC: XChainDeployment = { chainId: 4663, endpoint: EP, peerChainId: 1 };
const lookup = (c: number, k: string) => (c === 4663 && k === 'xchainEndpoint' ? EP : undefined);

function fakeRc(o: { peer?: string; paused?: boolean; perIntent?: bigint; window?: bigint; bps?: number; fail?: boolean } = {}) {
  return {
    client: {
      readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
        if (o.fail) throw new Error('rpc down');
        if (functionName === 'peer') return o.peer ?? PEER;
        if (functionName === 'paused') return o.paused ?? false;
        if (functionName === 'availableIntake') return [o.perIntent ?? 5n * 10n ** 17n, o.window ?? 5n * 10n ** 18n];
        if (functionName === 'quoteFee') {
          const a = args![0] as bigint;
          const b = o.bps ?? 10;
          return [(a * BigInt(b)) / 10_000n, b, a - (a * BigInt(b)) / 10_000n];
        }
        throw new Error(`unexpected ${functionName}`);
      },
    },
  } as never;
}

describe('Omega bridge availability', () => {
  it('only on mainnet, only with an endpoint in the deployments file', () => {
    expect(xchainSource('mainnet', 4663, () => undefined)).toBeNull();
    expect(xchainSource('testnet', 4663, lookup)).toBeNull();
    expect(xchainSource('mainnet', 4663, lookup)).toEqual(SRC);
  });

  it('not deployed: a Launching soon row, nothing built', async () => {
    const r = await quoteOmegaRoute({ originChainId: 4663, destinationChainId: 1, asset: 'ETH', amount: 10n ** 16n, marginBps: 25 }, { src: null });
    expect(r).toMatchObject({ id: 'omega', status: 'soon' });
    expect(r.reason).toMatch(/Launching soon/);
    expect(r.xchain).toBeUndefined();
  });

  it('live reads decide: peer, pause, limits, token', async () => {
    const q = (rc: never, asset = 'ETH', amount = 10n ** 16n, destinationChainId = 1) => quoteOmegaRoute({ originChainId: 4663, destinationChainId, asset, amount, marginBps: 25 }, { src: SRC, rc });
    expect((await q(fakeRc({ peer: '0x0000000000000000000000000000000000000000' }))).reason).toMatch(/connected/);
    expect((await q(fakeRc({ paused: true }))).reason).toMatch(/Paused/);
    expect((await q(fakeRc({ perIntent: 0n }))).reason).toMatch(/not accepted/);
    expect((await q(fakeRc(), 'ETH', 10n ** 18n)).reason).toMatch(/limit per transfer/);
    expect((await q(fakeRc({ window: 10n ** 15n }))).reason).toMatch(/daily limit/);
    expect((await q(fakeRc(), 'USDG')).reason).toMatch(/ETH and WETH only/);
    expect((await q(fakeRc(), 'ETH', 10n ** 16n, 10)).status).toBe('unavailable');
    expect((await q(fakeRc({ fail: true }))).reason).toMatch(/Could not read/);
    const ok = await q(fakeRc());
    expect(ok.status).toBe('ok');
    expect(ok.xchain).toMatchObject({ peer: PEER, bps: 10, amount: 10n ** 16n, input: null, output: null });
    expect(ok.omegaFee).toBe(10n ** 13n);
    expect(ok.receive).toBe(ok.xchain!.outputAmount);
  });

  it('output = amount − Omega fee − relayer margin; margin is a bounded percent', () => {
    expect(xchainOutput(10n ** 18n, 10, 25)).toEqual({ fee: 10n ** 15n, net: 999n * 10n ** 15n, margin: 2_497_500_000_000_000n, output: 996_502_500_000_000_000n });
    expect(xchainOutput(10n ** 18n, 0, 0).output).toBe(10n ** 18n);
    expect(() => xchainOutput(1n, 10, 501)).toThrow(/5%/);
    expect(parseMarginPercent('0.25')).toBe(25);
    expect(parseMarginPercent('1%')).toBe(100);
    expect(() => parseMarginPercent('6')).toThrow(/5%/);
    expect(() => parseMarginPercent('0.125')).toThrow();
    expect(xchainAssetPair(4663, 1, 'WETH')).toEqual({ input: WETH, output: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' });
    expect(xchainBlocker({ peer: PEER, paused: false, perIntent: 10n, window: 10n, fee: 0n, bps: 0 }, 5n)).toBeNull();
  });
});

describe('Omega bridge steps', () => {
  const base = { src: SRC, peer: PEER, from: ME, recipient: TO, asset: 'ETH', input: null, output: null, amount: 10n ** 16n, bps: 10, outputAmount: 9_965_025_000_000_000n, now: NOW };

  it('ETH: one open step, every check passes, value = amount, goes through the bridge write gate', () => {
    const steps = planXChainOpen(base);
    expect(steps.map((s) => s.id)).toEqual(['xchain_open']);
    const s = steps[0]!;
    expect(s.checks.every((c) => c.ok)).toBe(true);
    expect(s.tx).toMatchObject({ chainId: 4663, to: EP, value: 10n ** 16n });
    expect(s.material).toMatchObject({ providerId: 'omega-xchain', destinationChainId: 1, recipient: TO, amountRaw: '10000000000000000' });
    expect(s.analysis.findings.some((f) => f.title === 'Held by the Omega bridge until delivery')).toBe(true);
    expect(s.analysis.findings.some((f) => f.category === 'unexpected_recipient')).toBe(false);
    const d = decodeFunctionData({ abi: OMEGA_XCHAIN_ENDPOINT_ABI, data: s.tx.data });
    expect(d.functionName).toBe('open');
    const p = (d.args as any)[0];
    expect(Number(p.fillDeadline) - NOW / 1000).toBe(3600);
    expect(p.maxFeeBps).toBe(10);
    expect(evaluateWrite({ kind: s.kind as 'bridge', environment: 'mainnet', txChainId: 4663, wallet: { connected: true, chainId: 4663 }, liveAck: true }).allowed).toBe(true);
    expect(evaluateWrite({ kind: 'bridge', environment: 'mainnet', txChainId: 4663, wallet: { connected: true, chainId: 4663 } }).allowed).toBe(false);
  });

  it('WETH: exact approval first unless the allowance covers it', () => {
    const w = { ...base, asset: 'WETH', input: WETH, output: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2' as const };
    const steps = planXChainOpen({ ...w, allowance: 0n });
    expect(steps.map((s) => s.id)).toEqual(['approve', 'xchain_open']);
    expect(steps.every((s) => s.checks.every((c) => c.ok))).toBe(true);
    expect(steps[1]!.tx.value).toBe(0n);
    expect(planXChainOpen({ ...w, allowance: 10n ** 16n }).map((s) => s.id)).toEqual(['xchain_open']);
  });

  it('a missing peer fails its check (no review can pass)', () => {
    const s = planXChainOpen({ ...base, peer: '0x0000000000000000000000000000000000000000' })[0]!;
    expect(s.checks.find((c) => /connected/.test(c.label))!.ok).toBe(false);
  });

  it('refund and close steps: right contract, full amount back to the sender', () => {
    const it_: XChainIntent = { srcChainId: 4663n, srcEndpoint: EP, dstChainId: 1n, dstEndpoint: PEER, nonce: 1n, depositor: ME, inputAsset: '0x0000000000000000000000000000000000000000', inputAmount: 999n, feeAmount: 1n, outputAsset: '0x0000000000000000000000000000000000000000', outputAmount: 990n, recipient: TO, fillDeadline: BigInt(NOW / 1000 - 10) };
    const both = (c: number, k: string) => (c === 4663 && k === 'xchainEndpoint' ? EP : c === 1 && k === 'l1XChainEndpoint' ? PEER : undefined);
    const r = planXChainRefund(it_, ME, NOW, both);
    expect(r).toMatchObject({ id: 'xchain_refund', kind: 'bridge' });
    expect(r.tx).toMatchObject({ chainId: 4663, to: EP, value: 0n });
    expect(r.checks.every((c) => c.ok)).toBe(true);
    const g = { maxSubmissionCost: 10n ** 14n, gasLimit: 300_000n, maxFeePerGas: 10n ** 8n };
    const c = planXChainCancel(it_, ME, g, NOW, both);
    expect(c.tx).toMatchObject({ chainId: 1, to: PEER, value: 10n ** 14n + 300_000n * 10n ** 8n });
    expect(c.checks.every((x) => x.ok)).toBe(true);
    expect(planXChainCancel({ ...it_, fillDeadline: BigInt(NOW / 1000 + 100) }, ME, g, NOW).checks.find((x) => /deadline/.test(x.label))!.ok).toBe(false);
  });
});
