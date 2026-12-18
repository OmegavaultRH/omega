/**
 * Mobile parity logic: HoodLock plans, swap price comparison, stealth receiving and receive codes.
 * Synthetic data only: no network, no real keys, nothing signed or sent.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, pad, toHex, type Hex } from 'viem';
import { ANNOUNCEMENT_TOPIC, ERC5564_ANNOUNCER_ADDRESS, getChain, HOODLOCK_DEPLOYMENTS, kyberQuoteFromResponse, paraswapQuoteFromResponse, type AltQuoteRequest, type HoodLock, type ReadClient } from '@omega/chain';
import { generateStealthAddress, parseStealthMetaAddress } from '@omega/crypto';
import { formatReceiveCode, shieldedExitCommitment } from '@omega/sdk/shielded';
import { isoUtc, parseUnlockDate, planExtend, planLock, planReady, planWithdraw } from '../src/lib/hoodlockPlan';
import { altRequest, comparisonView, fetchAltQuotes } from '../src/lib/swapCompare';
import { defaultScanFrom, demoStealthKeys, forgetKeys, keySetupMessage, receiveView, scanIncoming, STEALTH_PRIVACY_NOTES } from '../src/lib/stealthReceive';
import { inspectReceiveCode, PRIVATE_SEND_VISIBILITY } from '../src/lib/receiveCode';
import { buildReviewedJob } from '../src/lib/reviewJob';
import { DEMO_ADDR } from '../src/lib/demoAddresses';

const ME = DEMO_ADDR.savings as `0x${string}`;
const OTHER = DEMO_ADDR.exchange as `0x${string}`;
const TOKEN = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const NOW = 1_797_000_000n;
const LOCKER = HOODLOCK_DEPLOYMENTS[4663]!.address;

describe('HoodLock plans', () => {
  it('lock: exact approval first when the allowance is short, then the lock with exactly the fee', () => {
    const p = planLock({ account: ME, token: TOKEN, amount: 1_000n, unlockTime: NOW + 86_400n, now: NOW, fee: 5n, allowance: 0n, tokenBalance: 5_000n, nativeBalance: 10n ** 18n });
    expect(p.problems).toEqual([]);
    expect(p.steps.map((s) => s.id)).toEqual(['approve', 'lock']);
    expect(p.steps[0]!.tx.to).toBe(TOKEN);
    expect(p.steps[0]!.tx.data.slice(0, 10)).toBe('0x095ea7b3');
    expect(p.steps[0]!.tx.data.endsWith(1_000n.toString(16).padStart(64, '0'))).toBe(true); // exact, not unlimited
    expect(p.steps[1]!.tx).toMatchObject({ to: LOCKER, value: 5n });
    expect(p.decodedMatches).toBe(true);
    expect(planReady(p)).toBe(true);
    expect(p.terms.statements.join(' ')).toMatch(/No one can withdraw them before that time/);
    const j = buildReviewedJob({ kind: p.jobKind, material: p.material, simulatedBlock: 123n, now: 1 });
    expect(j.ok && j.job.state).toBe('review');
  });

  it('lock: no approval step when the allowance covers it; problems block the hand-off', () => {
    expect(planLock({ account: ME, token: TOKEN, amount: 1_000n, unlockTime: NOW + 86_400n, now: NOW, fee: 5n, allowance: 1_000n }).steps.map((s) => s.id)).toEqual(['lock']);
    const soon = planLock({ account: ME, token: TOKEN, amount: 1_000n, unlockTime: NOW + 60n, now: NOW, fee: 5n, allowance: 0n, tokenBalance: 10n });
    expect(soon.problems.map((x) => x.code)).toEqual(['unlock_too_soon', 'insufficient_token_balance']);
    expect(planReady(soon)).toBe(false);
    const zero = planLock({ account: ME, token: TOKEN, amount: 0n, unlockTime: NOW + 86_400n, now: NOW, fee: 5n, allowance: 0n });
    expect(zero.steps).toEqual([]);
    expect(planReady(zero)).toBe(false);
  });

  const lock: HoodLock = { id: 7n, owner: ME.toLowerCase() as `0x${string}`, token: TOKEN, amount: 50n, unlockTime: NOW + 1_000n, withdrawn: false };

  it('extend: only later, only the owner', () => {
    const ok = planExtend(lock, ME, NOW + 5_000n);
    expect(planReady(ok)).toBe(true);
    expect(ok.terms.previousUnlockTime).toBe(lock.unlockTime);
    expect(planExtend(lock, ME, NOW).problems.map((x) => x.code)).toEqual(['not_later']);
    expect(planExtend(lock, OTHER, NOW + 5_000n).problems.map((x) => x.code)).toEqual(['not_owner']);
  });

  it('withdraw: never early', () => {
    expect(planWithdraw(lock, ME, NOW).problems.map((x) => x.code)).toEqual(['still_locked']);
    const ok = planWithdraw(lock, ME, NOW + 2_000n);
    expect(planReady(ok)).toBe(true);
    expect(ok.steps[0]!.tx.value).toBe(0n);
    expect(planWithdraw({ ...lock, withdrawn: true }, ME, NOW + 2_000n).problems.map((x) => x.code)).toContain('already_withdrawn');
  });

  it('parses unlock dates as UTC and refuses impossible dates', () => {
    expect(parseUnlockDate('2027-01-31')).toBe(BigInt(Date.UTC(2027, 0, 31) / 1000));
    expect(parseUnlockDate('2027-01-31 13:45')).toBe(BigInt(Date.UTC(2027, 0, 31, 13, 45) / 1000));
    expect(parseUnlockDate('2027-02-30')).toBeNull();
    expect(parseUnlockDate('2027-01-31 24:00')).toBeNull();
    expect(parseUnlockDate('31/01/2027')).toBeNull();
    expect(isoUtc(BigInt(Date.UTC(2027, 0, 31, 13, 45) / 1000))).toBe('2027-01-31 13:45 UTC');
  });
});

describe('swap price comparison (quotes only)', () => {
  const fx = (n: string) => JSON.parse(readFileSync(path.resolve(__dirname, `../../../packages/chain/src/fixtures/partner/${n}`), 'utf8')) as unknown;
  const req: AltQuoteRequest = altRequest({ address: 'native', decimals: 18 }, { address: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', decimals: 6 }, 1000000000000000n);

  it('only the Uniswap v3 row is prepared here; others are quote only', () => {
    expect(req.tokenOut.address).toBe(TOKEN);
    const k = kyberQuoteFromResponse(req, fx('kyberswap-route-eth-usdg.json'), 1);
    const p = paraswapQuoteFromResponse(req, fx('paraswap-price-eth-usdg.json'), 1);
    const v = comparisonView(1445000n, 'v3 0.01%', [k, p, { provider: 'uniswap-v4', status: 'unavailable', reason: 'none', observedAt: 1, executable: false }], { decimals: 6, symbol: 'USDG' });
    expect(v.rows.filter((r) => r.execText === 'CAN SWAP HERE').map((r) => r.provider)).toEqual(['uniswap-v3']);
    expect(v.rows.find((r) => r.best)?.provider).toBe('kyberswap');
    expect(v.rows.find((r) => r.provider === 'uniswap-v4')?.execText).toBe('UNAVAILABLE');
    expect(v.summary).toMatch(/quotes .* more .* shown as a price only/);
    const v3best = comparisonView(10n ** 9n, 'v3', [k, p], { decimals: 6, symbol: 'USDG' });
    expect(v3best.summary).toMatch(/Uniswap v3 has the best price/);
    expect(v3best.rows[0]!.diffText).toBe('baseline');
  });

  it('every source failing still yields rows, never a throw', async () => {
    const rc = { chain: getChain(4663)!, provider: 'fake', client: { getBlockNumber: async () => 1n, call: async () => { throw new Error('rpc down'); } } } as unknown as ReadClient;
    const alts = await fetchAltQuotes(rc, req, { fetchFn: async () => { throw new Error('offline'); } });
    expect(alts.map((a) => a.status)).toEqual(['unavailable', 'unavailable', 'unavailable']);
    expect(alts.every((a) => a.executable === false)).toBe(true);
  });
});

describe('stealth receiving', () => {
  function fakeRc(logs: unknown[]): ReadClient {
    return {
      chain: getChain(4663)!,
      provider: 'fake',
      client: {
        getBlock: async () => ({ number: 1_000n }),
        getBlockNumber: async () => 1_100n,
        readContract: async () => '0x',
        request: async ({ params }: { params: [{ fromBlock: Hex; toBlock: Hex }] }) => (logs as { blockNumber: Hex }[]).filter((l) => BigInt(l.blockNumber) >= BigInt(params[0].fromBlock) && BigInt(l.blockNumber) <= BigInt(params[0].toBlock)),
      },
    } as unknown as ReadClient;
  }
  const logFor = (block: bigint, g: ReturnType<typeof generateStealthAddress>) => ({
    address: ERC5564_ANNOUNCER_ADDRESS.toLowerCase(),
    topics: [ANNOUNCEMENT_TOPIC, pad('0x01', { size: 32 }), pad(g.stealthAddress.toLowerCase() as Hex, { size: 32 }), pad(OTHER.toLowerCase() as Hex, { size: 32 })],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [g.ephemeralPublicKey, `0x${g.viewTag.toString(16).padStart(2, '0')}`]),
    blockNumber: toHex(block),
    blockHash: pad(toHex(block), { size: 32 }),
    transactionHash: pad(toHex(block + 7n), { size: 32 }),
    logIndex: '0x0',
  });

  it('demo keys give a public meta-address; a scan finds only this viewer’s payments; keys are wiped', async () => {
    const keys = demoStealthKeys();
    const view = receiveView(keys.stealthMetaAddress);
    expect(view.uri).toBe(`st:robinhood:${keys.stealthMetaAddress}`);
    expect(parseStealthMetaAddress(view.uri).hex).toBe(keys.stealthMetaAddress);
    const other = demoStealthKeys();
    const logs = [];
    for (let i = 0; i < 20; i++) logs.push(logFor(BigInt(10 + i), generateStealthAddress(other.stealthMetaAddress)));
    const mine = generateStealthAddress(keys.stealthMetaAddress);
    logs.push(logFor(500n, mine));
    const r = await scanIncoming(fakeRc(logs), keys, { fromBlock: 0n });
    expect(r.payments.map((p) => p.stealthAddress)).toEqual([mine.stealthAddress]);
    expect(r.total).toBe(21);
    expect(r.complete).toBe(true);
    expect(keys.viewingKey.some((b) => b !== 0)).toBe(true); // the scan used a copy
    forgetKeys(keys);
    expect(keys.spendingKey.every((b) => b === 0) && keys.viewingKey.every((b) => b === 0)).toBe(true);
  });

  it('demo key generation retries invalid secrets and the setup message warns about the signature', () => {
    let n = 0;
    const rand = (len: number) => (n++ < 2 ? new Uint8Array(len) : new Uint8Array(len).fill(n));
    expect(demoStealthKeys(rand).stealthMetaAddress).toMatch(/^0x[0-9a-f]{132}$/);
    const m = keySetupMessage(ME);
    expect(m.purpose).toMatch(/anyone who gets this signature can see and spend/);
    expect(m.account.toLowerCase()).toBe(ME.toLowerCase());
    expect(defaultScanFrom()).toBe(16_159_684n);
  });

  it('privacy notes say what stays public', () => {
    expect(STEALTH_PRIVACY_NOTES.doesNotHide.join(' ')).toMatch(/sender/);
    expect(STEALTH_PRIVACY_NOTES.doesNotHide.join(' ')).toMatch(/amount/);
  });
});

describe('receive codes', () => {
  const exitC = shieldedExitCommitment('0x00000000000000000000000000000000000e0010', '0x764923ad574f0d283d2bcb4986a2b26ead75162fdf680dcaf6639a63fef1dcf2');
  const code = formatReceiveCode({ chainId: 4663, pool: '0x00000000000000000000000000000000000a0012', precommitment: 5557488870956211965917185412912984402435757234720400250970135600523334529465n, exitCommitment: exitC });

  it('inspects a valid rc2 code without secrets and says it is single-use', () => {
    const r = inspectReceiveCode(`  ${code}\n`, { expectedChainId: 4663 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.chainName).toMatch(/4663/);
    expect(r.actionBytes).toBeGreaterThan(0);
    expect(r.warnings.join(' ')).toMatch(/One code, one payment/);
    expect(r.facts.find((f) => f.label === 'Contains')?.value).toMatch(/No secret/);
  });

  it('warns on another chain; refuses rc1, junk and a zero exit commitment', () => {
    const other = inspectReceiveCode(code.replace('omega-rc2:4663:', 'omega-rc2:1:'), { expectedChainId: 4663 });
    expect(other.ok && other.warnings[0]).toMatch(/chain 1, not 4663/);
    expect(inspectReceiveCode('omega-rc1:4663:0xabc').ok).toBe(false);
    expect(inspectReceiveCode('hello').ok).toBe(false);
    expect(inspectReceiveCode('').ok).toBe(false);
    const zeroExit = code.slice(0, code.lastIndexOf(':') + 1) + '0'.repeat(64);
    const z = inspectReceiveCode(zeroExit);
    expect(z.ok).toBe(false);
  });

  it('visibility table keeps amounts and timing public', () => {
    expect(PRIVATE_SEND_VISIBILITY.find((v) => v.field.startsWith('Amount'))?.state).toBe('public');
    expect(PRIVATE_SEND_VISIBILITY.find((v) => v.field.startsWith('Time'))?.state).toBe('public');
  });
});

describe('reviewed jobs', () => {
  it('needs a quote or a simulation before review', () => {
    const material = { chainId: 4663, from: ME.toLowerCase(), to: LOCKER, assetId: `4663:${TOKEN}`, amountRaw: '1' };
    expect(buildReviewedJob({ kind: 'hoodlock_withdraw', material, now: 1 }).ok).toBe(false);
    const bad = buildReviewedJob({ kind: 'hoodlock_withdraw', material: { ...material, from: 'nope' }, simulatedBlock: 1n, now: 1 });
    expect(bad.ok).toBe(false);
  });
});
