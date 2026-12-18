import { describe, expect, it } from 'vitest';
import type { ReadClient } from '@omega/chain';
import { buildWithdrawEth, decodeWithdrawEth, observeWithdrawal, withdrawMaterial } from './bridge.ts';

const R = '0x3333333333333333333333333333333333333333' as const;
const H = `0x${'d'.repeat(64)}` as const;

function fakeRc(opts: { tx?: unknown; receipt?: unknown; blockTs?: bigint; finalized?: bigint }): ReadClient {
  return {
    provider: 'rpc.test',
    chain: { id: 4663 } as ReadClient['chain'],
    client: {
      getTransaction: async () => {
        if (!opts.tx) throw new Error('not found');
        return opts.tx;
      },
      getTransactionReceipt: async () => {
        if (!opts.receipt) throw new Error('pending');
        return opts.receipt;
      },
      getBlock: async (a: { blockTag?: string }) => (a.blockTag === 'finalized' ? { number: opts.finalized ?? 0n } : { timestamp: opts.blockTs ?? 0n }),
    } as unknown as ReadClient['client'],
  };
}

describe('canonical bridge', () => {
  it('builds ArbSys.withdrawEth(recipient) with the amount as value, decodable back', () => {
    const tx = buildWithdrawEth(10n ** 16n, R);
    expect(tx).toMatchObject({ chainId: 4663, to: '0x0000000000000000000000000000000000000064', value: 10n ** 16n });
    expect(decodeWithdrawEth(tx.to, tx.data)).toBe(R);
    expect(decodeWithdrawEth('0x0000000000000000000000000000000000000065', tx.data)).toBeNull();
    expect(withdrawMaterial('0x1111111111111111111111111111111111111111', tx, R)).toMatchObject({ destinationChainId: 1, recipient: R });
  });

  it('tracks phases from chain reads: pending → awaiting finality → challenge period → claim required', async () => {
    const tx = buildWithdrawEth(5n, R);
    const t = { to: tx.to, input: tx.data, value: 5n };
    const day = 86_400n;
    const included = 1_900_000_000n;
    expect((await observeWithdrawal(fakeRc({ tx: t }), H)).phase).toBe('pending');
    const rcpt = { status: 'success', blockNumber: 100n };
    expect((await observeWithdrawal(fakeRc({ tx: t, receipt: rcpt, blockTs: included, finalized: 50n }), H, Number(included) * 1000)).phase).toBe('awaiting_finality');
    const mid = await observeWithdrawal(fakeRc({ tx: t, receipt: rcpt, blockTs: included, finalized: 200n }), H, Number(included + 2n * day) * 1000);
    expect(mid).toMatchObject({ phase: 'challenge_period', claimAfter: included + 7n * day, destination: R, l1Known: false });
    expect(mid.progressBps).toBe(2857);
    const done = await observeWithdrawal(fakeRc({ tx: t, receipt: rcpt, blockTs: included, finalized: 200n }), H, Number(included + 8n * day) * 1000);
    expect(done.phase).toBe('claim_required');
    expect(done.events.map((e) => e.type)).toEqual(['SOURCE_SUBMITTED', 'SOURCE_FINALIZED', 'RELAYING', 'CLAIM_REQUIRED']);
  });

  it('recognises unknown and non-withdrawal transactions', async () => {
    expect((await observeWithdrawal(fakeRc({}), H)).phase).toBe('not_found');
    expect((await observeWithdrawal(fakeRc({ tx: { to: R, input: '0x', value: 0n } }), H)).phase).toBe('not_a_withdrawal');
    const tx = buildWithdrawEth(5n, R);
    expect((await observeWithdrawal(fakeRc({ tx: { to: tx.to, input: tx.data, value: 5n }, receipt: { status: 'reverted', blockNumber: 1n }, blockTs: 1n, finalized: 9n }), H)).phase).toBe('reverted');
  });
});

// ---- canonical bridge steps (synthetic accounts; addresses from the verified registry) ----
import { buildOutboxExecute, buildRedeem, canonicalBridgeDeployment, type Erc20DepositQuote } from '@omega/chain';
import { bridgeFor, planClaim, planDepositEth, planErc20Deposit, planRedeem, planWithdrawEth, challengeText } from './bridge.ts';

const ME = '0x000000000000000000000000000000000000a11c' as const;
const D = canonicalBridgeDeployment(4663)!;

describe('canonical bridge steps', () => {
  it('environment → deployment: mainnet and testnet only', () => {
    expect(bridgeFor('mainnet')?.l1ChainId).toBe(1);
    expect(bridgeFor('testnet')?.l1ChainId).toBe(11155111);
    expect(bridgeFor('local')).toBeNull();
    expect(challengeText(D)).toMatch(/^about 6\.4 days \(45,818 Ethereum blocks\)$/);
    expect(challengeText(bridgeFor('testnet')!)).toMatch(/minutes/);
  });

  it('deposit ETH: Inbox on chain 1, every cross-check passes, analyzer recognises the bridge call', () => {
    const s = planDepositEth(D, ME, 10n ** 16n, 1_000);
    expect(s.tx).toMatchObject({ chainId: 1, to: D.l1.inbox.toLowerCase(), value: 10n ** 16n, data: '0x439370b1' });
    expect(s.checks.every((c) => c.ok)).toBe(true);
    expect(s.material).toMatchObject({ chainId: 1, destinationChainId: 4663, assetId: '1:native', recipient: ME });
    expect(s.analysis.decoded?.kind).toBe('bridge');
    expect(s.analysis.verdict).not.toBe('high_risk');
    expect(s.analysis.findings.some((f) => f.category === 'unknown_call')).toBe(false);
  });

  const TOKEN = '0x00000000000000000000000000000000000070ce' as const;
  const quote = (allowance: bigint): Erc20DepositQuote => ({
    l1Token: '0x00000000000000000000000000000000000070cE',
    l2Token: '0x00000000000000000000000000000000000070C2',
    gateway: D.l1.erc20Gateway,
    l2Gateway: D.l2.erc20Gateway,
    gatewayKind: 'erc20',
    outboundCalldata: '0x',
    fees: { maxSubmissionCost: 4n * 10n ** 12n, gasLimit: 300_000n, maxFeePerGas: 120_000_000n },
    value: 4n * 10n ** 12n + 300_000n * 120_000_000n,
    raw: { submissionFee: 10n ** 12n, gasLimit: 250_000n, l2GasPrice: 20_000_000n, l1BaseFee: 10n ** 9n },
    allowance,
    l1Block: 1n,
    observedAt: 0,
    providers: { l1: 'l1', l2: 'l2' },
  });

  it('deposit ERC-20: exact approve to the verified gateway, then router.outboundTransfer with fees as value', () => {
    const steps = planErc20Deposit(D, ME, ME, 5_000_000n, quote(0n), 1_000);
    expect(steps.map((s) => s.id)).toEqual(['approve', 'deposit_erc20']);
    for (const s of steps) expect(s.checks.every((c) => c.ok)).toBe(true);
    expect(steps[0]!.tx).toMatchObject({ chainId: 1, to: TOKEN, value: 0n });
    expect(steps[0]!.analysis.findings.some((f) => f.category === 'unlimited_approval')).toBe(false);
    expect(steps[1]!.tx).toMatchObject({ chainId: 1, to: D.l1.gatewayRouter.toLowerCase(), value: quote(0n).value });
    expect(steps[1]!.analysis.decoded).toMatchObject({ kind: 'bridge', token: TOKEN, recipient: ME, amount: 5_000_000n });
    expect(planErc20Deposit(D, ME, ME, 5_000_000n, quote(5_000_000n)).map((s) => s.id)).toEqual(['deposit_erc20']);
  });

  it('withdraw, claim and redeem steps cross-check their payloads', () => {
    const w = planWithdrawEth(D, ME, ME, 7n, 1_000);
    expect(w.checks.every((c) => c.ok)).toBe(true);
    expect(w.material).toMatchObject({ chainId: 4663, destinationChainId: 1 });
    const m = { caller: ME, destination: ME, hash: 1n, position: 9n, arbBlockNum: 1n, ethBlockNum: 2n, timestamp: 3n, callvalue: 7n, data: '0x' as const };
    const c = planClaim(D, ME, buildOutboxExecute(4663, m, [`0x${'ab'.repeat(32)}`]), m, 1_000);
    expect(c.kind).toBe('bridge_claim');
    expect(c.checks.every((x) => x.ok)).toBe(true);
    expect(c.tx).toMatchObject({ chainId: 1, to: D.l1.outbox.toLowerCase(), value: 0n });
    const tid = `0x${'cd'.repeat(32)}` as const;
    const r = planRedeem(D, ME, buildRedeem(4663, tid), tid, 1_000);
    expect(r.kind).toBe('bridge_redeem');
    expect(r.checks.every((x) => x.ok)).toBe(true);
    const wrong = planRedeem(D, ME, buildRedeem(4663, `0x${'ee'.repeat(32)}`), tid, 1_000);
    expect(wrong.checks.find((x) => x.label.startsWith('Redeems'))!.ok).toBe(false);
  });
});
