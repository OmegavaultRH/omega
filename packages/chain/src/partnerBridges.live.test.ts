/**
 * Live READ-ONLY checks for the partner bridges and swap quote sources. Skipped unless OMEGA_LIVE=1.
 *   OMEGA_LIVE=1 pnpm vitest run packages/chain/src/partnerBridges.live.test.ts
 * Uses the synthetic user 0x…dEaD for quotes (a quote creates no order and no transaction). Never signs or sends.
 */
import { describe, expect, it } from 'vitest';
import { createReadClient } from './read.ts';
import { ACROSS_SPOKE_POOLS, quoteAcross, readAcrossDeposit, verifyAcrossSpokePool, ACROSS_SPOKE_POOL_ABI, type PartnerBridgeRequest } from './across.ts';
import { quoteRelay, relayRequestStatus } from './relay.ts';
import { quoteKyberSwap, quoteParaSwap, quoteUniswapV4, V4_QUOTER_ABI, UNISWAP_V4_DEPLOYMENTS } from './aggregators.ts';

const LIVE = process.env.OMEGA_LIVE === '1';
const log = (...a: unknown[]) => console.log('[live partner]', ...a);
const DEAD = '0x000000000000000000000000000000000000dEaD' as const;
const req: PartnerBridgeRequest = { originChainId: 4663, destinationChainId: 1, asset: 'ETH', amount: 10n ** 17n, depositor: DEAD, recipient: DEAD };

describe.skipIf(!LIVE)('partner bridges (live, read-only)', () => {
  it('pinned SpokePools answer the expected views on 4663 and Ethereum', async () => {
    for (const id of [4663, 1]) {
      const checks = await verifyAcrossSpokePool(createReadClient(id, { timeoutMs: 30_000, retryCount: 2 }), ACROSS_SPOKE_POOLS[id]!);
      log(id, checks);
      expect(checks.filter((c) => !c.ok)).toEqual([]);
    }
  }, 120_000);

  it('Across quote validates against the pinned SpokePool', async () => {
    const q = await quoteAcross(req);
    log('across', { out: q.outputAmount, fee: q.totalFee, eta: q.estimatedFillTimeSec });
    expect(q.outputAmount).toBeGreaterThan(0n);
  }, 60_000);

  it('a recent FundsDeposited log decodes with the adapter ABI', async () => {
    const rc = createReadClient(4663, { timeoutMs: 30_000, retryCount: 2 });
    const head = await rc.client.getBlockNumber();
    const logs = await rc.client.getContractEvents({ address: ACROSS_SPOKE_POOLS[4663]!.address, abi: ACROSS_SPOKE_POOL_ABI, eventName: 'FundsDeposited', fromBlock: head - 20_000n, toBlock: head });
    log('FundsDeposited in last 20k blocks', logs.length);
    if (logs.length) {
      const r = await readAcrossDeposit(rc, logs[logs.length - 1]!.transactionHash!);
      expect(r.status).toBe('ok');
      expect(r.deposits.length).toBeGreaterThan(0);
    }
  }, 120_000);

  it('Relay quote validates against the pinned depository; status endpoint is keyless', async () => {
    const q = await quoteRelay(req);
    log('relay', { out: q.expectedOutput, fee: q.totalFee, eta: q.timeEstimateSec });
    expect(q.deposit.to.toLowerCase()).toBe('0x4cd00e387622c35bddb9b4c962c136462338bc31');
    if (q.requestId) expect((await relayRequestStatus(q.requestId)).status).toBe('waiting');
  }, 60_000);

  it('swap quote sources answer for ETH → USDG', async () => {
    const r = { chainId: 4663, tokenIn: { address: 'native' as const, decimals: 18 }, tokenOut: { address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const, decimals: 6 }, amountIn: 10n ** 15n };
    const rc = createReadClient(4663, { timeoutMs: 30_000, retryCount: 2 });
    const pm = await rc.client.readContract({ address: UNISWAP_V4_DEPLOYMENTS[4663]!.quoter, abi: V4_QUOTER_ABI, functionName: 'poolManager' });
    expect(pm.toLowerCase()).toBe(UNISWAP_V4_DEPLOYMENTS[4663]!.poolManager);
    const [k, p, v4] = await Promise.all([quoteKyberSwap(r), quoteParaSwap(r), quoteUniswapV4(rc, r)]);
    log({ k, p, v4 });
    for (const q of [k, p, v4]) expect(q.status).toBe('ok');
  }, 60_000);
});
