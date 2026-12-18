/**
 * Live READ-ONLY checks of the canonical bridge addresses and formulas against Ethereum / Sepolia and Robinhood Chain.
 * Skipped unless OMEGA_LIVE=1. Never signs or sends anything; eth_call simulations use a synthetic `from`.
 *   OMEGA_LIVE=1 pnpm vitest run packages/chain/src/canonicalBridge.live.test.ts
 * Public RPCs rate-limit (HTTP 429): run it alone, not in parallel with other live tests.
 */
import { describe, expect, it } from 'vitest';
import { decodeErrorResult, parseAbi, type Hex } from 'viem';
import { createReadClient } from './read.ts';
import {
  ARBSYS_EVENTS_ABI,
  ARBSYS_PRECOMPILE,
  BRIDGE_ABI,
  CANONICAL_BRIDGE_DEPLOYMENTS,
  constructOutboxProof,
  L1_MESSAGE_KIND,
  observeDeposit,
  observeWithdrawalClaim,
  readLatestConfirmedSend,
  verifyCanonicalBridgeDeployment,
  buildOutboxExecute,
  type L2ToL1Message,
} from './canonicalBridge.ts';

const LIVE = process.env.OMEGA_LIVE === '1';
const log = (...a: unknown[]) => console.log('[live bridge]', ...a);
const SIM_FROM = '0x000000000000000000000000000000000000dEaD' as const;
const OUTBOX_ERRORS = parseAbi(['error AlreadySpent(uint256 index)', 'error UnknownRoot(bytes32 root)', 'error ProofTooLong(uint256 len)', 'error PathNotMinimal(uint256 index, uint256 max)']);

function revertName(e: unknown): string {
  let data: unknown;
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur; i++) {
    const c = cur as { data?: unknown; cause?: unknown };
    if (typeof c.data === 'string' && c.data.startsWith('0x')) data = c.data;
    else if (c.data && typeof (c.data as { data?: unknown }).data === 'string') data = (c.data as { data: string }).data;
    cur = c.cause;
  }
  try {
    return decodeErrorResult({ abi: OUTBOX_ERRORS, data: data as Hex }).errorName;
  } catch {
    return `revert ${String(data ?? (e as Error).message).slice(0, 80)}`;
  }
}

for (const d of Object.values(CANONICAL_BRIDGE_DEPLOYMENTS)) {
  describe.skipIf(!LIVE)(`canonical bridge ${d.l2ChainId} ↔ ${d.l1ChainId} (live, read-only)`, () => {
    const l1 = createReadClient(d.l1ChainId, { timeoutMs: 30_000, retryCount: 3 });
    const l2 = createReadClient(d.l2ChainId, { timeoutMs: 30_000, retryCount: 3 });

    it('every address is confirmed on-chain', async () => {
      const checks = await verifyCanonicalBridgeDeployment(l1, l2, d);
      const bad = checks.filter((c) => !c.ok);
      log(d.l2ChainId, `${checks.length - bad.length}/${checks.length} checks ok`, bad);
      expect(bad).toEqual([]);
    }, 240_000);

    it('latest confirmed send state is readable', async () => {
      const c = await readLatestConfirmedSend(l1, l2, d);
      log(d.l2ChainId, 'confirmed', c && { l2Block: c.l2BlockNumber, sendCount: c.sendCount, l1Block: c.l1Block });
      expect(c).not.toBeNull();
      expect(c!.sendCount).toBeGreaterThan(0n);
    }, 120_000);
  });
}

describe.skipIf(!LIVE)('canonical bridge 4663: formulas against real traffic (live, read-only)', () => {
  const d = CANONICAL_BRIDGE_DEPLOYMENTS[4663]!;
  const l1 = createReadClient(1, { timeoutMs: 30_000, retryCount: 3 });
  const l2 = createReadClient(4663, { timeoutMs: 30_000, retryCount: 3 });

  it('claim: rebuilt Outbox.executeTransaction simulates to success (unclaimed) or AlreadySpent (claimed)', async () => {
    const c = (await readLatestConfirmedSend(l1, l2, d))!;
    const latest = await l2.client.getBlockNumber();
    let found: { tx: Hex; position: bigint }[] = [];
    for (let to = latest; to > latest - 20_000_000n && found.length === 0; to -= 2_000_000n) {
      const logs = await l2.client.getLogs({ address: ARBSYS_PRECOMPILE, event: ARBSYS_EVENTS_ABI[0], fromBlock: to - 2_000_000n, toBlock: to });
      found = logs.filter((l) => l.args.position! < c.sendCount).map((l) => ({ tx: l.transactionHash!, position: l.args.position! }));
    }
    expect(found.length).toBeGreaterThan(0);
    const pick = found.slice(-3);
    for (const f of pick) {
      const o = await observeWithdrawalClaim(l1, l2, 4663, f.tx);
      const s = o.states.find((x) => 'message' in x && x.message.position === f.position)!;
      expect(['claimable', 'claimed']).toContain(s.kind);
      const m = (s as { message: L2ToL1Message }).message;
      const call = s.kind === 'claimable' ? s.call : buildOutboxExecute(4663, m, (await constructOutboxProof(l2, c.sendCount, m.position)).proof);
      const sim = await l1.client.call({ account: SIM_FROM, to: call.to, data: call.data }).then(() => 'success', revertName);
      log('withdrawal', { position: m.position, state: s.kind, simulation: sim });
      expect(sim).toBe(s.kind === 'claimable' ? 'success' : 'AlreadySpent');
    }
  }, 300_000);

  it('deposits: computed L2 deposit tx hash / retryable ticket id exist on Robinhood Chain', async () => {
    const latest = await l1.client.getBlockNumber();
    // Skip the most recent ~30 minutes: deposits take ~10 minutes to appear on L2.
    const logs = await l1.client.getLogs({ address: d.l1.bridge, event: BRIDGE_ABI[0], fromBlock: latest - 1_800n, toBlock: latest - 150n });
    const eth = logs.filter((l) => l.args.kind === L1_MESSAGE_KIND.ethDeposit).slice(-2);
    const rt = logs.filter((l) => l.args.kind === L1_MESSAGE_KIND.submitRetryableTx).slice(-3);
    log('recent delayed messages', { total: logs.length, ethDeposits: eth.length, retryables: rt.length });
    for (const l of eth) {
      const o = await observeDeposit(l1, l2, 4663, l.transactionHash!);
      const item = o.items.find((i) => i.kind === 'eth' && i.message.messageNumber === l.args.messageIndex);
      log('eth deposit', { msg: l.args.messageIndex, credited: item && item.kind === 'eth' ? item.credited : undefined });
      expect(item && item.kind === 'eth' && item.credited).toBe(true);
    }
    for (const l of rt) {
      const o = await observeDeposit(l1, l2, 4663, l.transactionHash!);
      const item = o.items.find((i) => i.kind === 'retryable' && i.message.messageNumber === l.args.messageIndex);
      log('retryable', { msg: l.args.messageIndex, state: item && item.kind === 'retryable' ? item.state : undefined });
      expect(item && item.kind === 'retryable' && item.state).not.toBe('not_yet_created');
    }
    expect(eth.length + rt.length).toBeGreaterThan(0);
  }, 300_000);
});
