/**
 * HoodLock write flow against REAL Robinhood Chain mainnet state on a local anvil fork.
 *
 *   OMEGA_FORK=1 pnpm vitest run packages/chain/src/hoodlock.fork.test.ts
 *
 * Starts its own anvil (port OMEGA_FORK_PORT, default 8745) forked from the public 4663 RPC (read-only upstream),
 * and stops only that process. Transactions are sent from anvil's public dev account 0 to the fork only; nothing
 * reaches the real network. The locker, WETH and the fee are the real deployed contracts and values at the fork block.
 * Every transaction is built with the same builders the web app and extension use.
 *
 * A second block (OMEGA_LIVE=1) runs read-only eth_call simulations against the live chain from synthetic addresses.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWalletClient, decodeEventLog, encodeFunctionData, erc20Abi, http, parseAbi, type Hex } from 'viem';
import { HOODLOCK_ABI } from './abi/hoodlock.ts';
import { createReadClient, type ReadClient } from './read.ts';
import { createHoodLockAdapter, HOODLOCK_DEPLOYMENTS } from './hoodlock.ts';
import { UNISWAP_V3_DEPLOYMENTS } from './uniswap.ts';
import {
  buildHoodLockApprovalTx,
  buildHoodLockExtendTx,
  buildHoodLockLockTx,
  buildHoodLockWithdrawTx,
  checkLockInput,
  readLockPlanInputs,
  simulateHoodLockTx,
  type HoodLockTx,
} from './hoodlockWrite.ts';
import { forkBlockArgs } from '../../../tests/fork/forkBlock.ts';

const FORK = process.env.OMEGA_FORK === '1';
const LIVE = process.env.OMEGA_LIVE === '1';
const PORT = Number(process.env.OMEGA_FORK_PORT ?? 8745);
const RPC = `http://127.0.0.1:${PORT}`;
const UPSTREAM = 'https://rpc.mainnet.chain.robinhood.com';
/** anvil's well-known public dev account 0 (unlocked on the fork; never a real key). */
const DEV = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' as const;
const WETH = UNISWAP_V3_DEPLOYMENTS[4663]!.weth;
const LOCKER = HOODLOCK_DEPLOYMENTS[4663]!.address;
const log = (...a: unknown[]) => console.log('[fork]', ...a);

async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = (await r.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

describe.skipIf(!FORK)('HoodLock lock → extend → withdraw on an anvil fork of 4663', () => {
  let anvil: ChildProcess | undefined;
  let rc: ReadClient;
  const wallet = createWalletClient({ account: DEV, transport: http(RPC) });

  const send = async (tx: HoodLockTx) => {
    const hash = await wallet.sendTransaction({ account: DEV, chain: null, to: tx.to, data: tx.data, value: tx.value });
    const rcpt = await rc.client.waitForTransactionReceipt({ hash });
    expect(rcpt.status).toBe('success');
    return rcpt;
  };
  const wethBal = (a: `0x${string}`) => rc.client.readContract({ address: WETH, abi: erc20Abi, functionName: 'balanceOf', args: [a] });

  beforeAll(async () => {
    anvil = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ['--fork-url', UPSTREAM, ...forkBlockArgs(4663, UPSTREAM), '--port', String(PORT), '--chain-id', '4663', '--silent'], { stdio: 'ignore' });
    for (let i = 0; i < 120; i++) {
      try {
        if ((await rpc('eth_chainId')) === '0x1237') break;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    rc = createReadClient(4663, { rpcUrl: RPC, timeoutMs: 60_000 });
    log('anvil pid', anvil.pid, 'fork block', await rc.client.getBlockNumber());
  }, 90_000);

  afterAll(() => {
    if (anvil?.pid) process.kill(anvil.pid, 'SIGTERM');
  });

  it('runs the whole flow with the real locker and real fee', async () => {
    const hl = createHoodLockAdapter(rc);
    const amount = 10n ** 16n; // 0.01 WETH
    // Wrap ETH into the real WETH on the fork.
    await send({ chainId: 4663, to: WETH, data: encodeFunctionData({ abi: parseAbi(['function deposit() payable']), functionName: 'deposit' }), value: amount });
    const startWeth = await wethBal(DEV);
    expect(startWeth).toBeGreaterThanOrEqual(amount);

    // Plan inputs come from the real contract state.
    const plan = await readLockPlanInputs(rc, DEV, WETH);
    log('fee (wei)', plan.fee, 'allowance', plan.allowance, 'block', plan.block);
    expect(plan.fee).toBe(await hl.fee());
    expect(plan.allowance).toBe(0n);
    const unlockTime = plan.blockTimestamp + 3600n;
    expect(checkLockInput({ token: WETH, amount, unlockTime, now: plan.blockTimestamp, tokenBalance: plan.tokenBalance, nativeBalance: plan.nativeBalance, fee: plan.fee })).toEqual([]);

    const lockTx = buildHoodLockLockTx(4663, { token: WETH, amount, unlockTime, fee: plan.fee });
    // Without the approval the lock cannot pull tokens.
    expect((await simulateHoodLockTx(rc, DEV, lockTx)).status).toBe('reverted');
    // Paying less than the fee is refused by the contract.
    if (plan.fee > 0n) expect(await simulateHoodLockTx(rc, DEV, { ...lockTx, value: plan.fee - 1n })).toMatchObject({ status: 'reverted', reason: 'fee too low' });

    // Exact approval only.
    await send(buildHoodLockApprovalTx(4663, WETH, amount));
    expect(await rc.client.readContract({ address: WETH, abi: erc20Abi, functionName: 'allowance', args: [DEV, LOCKER] })).toBe(amount);

    const total = await hl.totalLocks();
    const sim = await simulateHoodLockTx(rc, DEV, lockTx);
    expect(sim).toMatchObject({ status: 'ok', returnedId: total });

    const feeCollector = await hl.feeCollector();
    const fcBefore = await rc.client.getBalance({ address: feeCollector });
    const rLock = await send(lockTx);
    const locked = rLock.logs.filter((l) => l.address.toLowerCase() === LOCKER).map((l) => decodeEventLog({ abi: HOODLOCK_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] })).find((e) => e.eventName === 'Locked');
    expect(locked?.args).toMatchObject({ id: total, owner: DEV, amount, unlockTime });
    const id = total;
    expect(await rc.client.getBalance({ address: feeCollector })).toBe(fcBefore + plan.fee);
    expect(await rc.client.readContract({ address: WETH, abi: erc20Abi, functionName: 'allowance', args: [DEV, LOCKER] })).toBe(0n);
    expect(await wethBal(DEV)).toBe(startWeth - amount);

    // The read side (web Rewards / extension Proof) lists it.
    const owned = await hl.getOwnedLocks(DEV);
    expect(owned.active.map((l) => l.id)).toContain(id);
    expect(await hl.getLock(id)).toMatchObject({ owner: DEV.toLowerCase(), token: WETH, amount, unlockTime, withdrawn: false });

    // Before unlock: withdraw is refused; shortening is refused.
    expect(await simulateHoodLockTx(rc, DEV, buildHoodLockWithdrawTx(4663, id))).toMatchObject({ status: 'reverted', reason: 'still locked' });
    expect(await simulateHoodLockTx(rc, DEV, buildHoodLockExtendTx(4663, id, unlockTime - 1n))).toMatchObject({ status: 'reverted', reason: 'must be later' });
    // Another address cannot touch it.
    expect(await simulateHoodLockTx(rc, '0x000000000000000000000000000000000000dEaD', buildHoodLockExtendTx(4663, id, unlockTime + 1n))).toMatchObject({ status: 'reverted', reason: 'not lock owner' });

    // Extend by one hour.
    const newUnlock = unlockTime + 3600n;
    await send(buildHoodLockExtendTx(4663, id, newUnlock));
    expect((await hl.getLock(id)).unlockTime).toBe(newUnlock);

    // Warp past the ORIGINAL unlock only: still locked.
    await rpc('evm_setNextBlockTimestamp', [`0x${(unlockTime + 10n).toString(16)}`]);
    await rpc('evm_mine');
    expect(await simulateHoodLockTx(rc, DEV, buildHoodLockWithdrawTx(4663, id))).toMatchObject({ status: 'reverted', reason: 'still locked' });

    // Warp past the extended unlock: withdraw works and returns the full amount.
    await rpc('evm_setNextBlockTimestamp', [`0x${(newUnlock + 1n).toString(16)}`]);
    await rpc('evm_mine');
    expect((await simulateHoodLockTx(rc, DEV, buildHoodLockWithdrawTx(4663, id))).status).toBe('ok');
    const rW = await send(buildHoodLockWithdrawTx(4663, id));
    const w = rW.logs.filter((l) => l.address.toLowerCase() === LOCKER).map((l) => decodeEventLog({ abi: HOODLOCK_ABI, data: l.data, topics: l.topics as [Hex, ...Hex[]] })).find((e) => e.eventName === 'Withdrawn');
    expect(w?.args).toMatchObject({ id, owner: DEV, amount });
    expect(await wethBal(DEV)).toBe(startWeth);
    expect((await hl.getLock(id)).withdrawn).toBe(true);
    const after = await hl.getOwnedLocks(DEV);
    expect(after.withdrawn.map((l) => l.id)).toContain(id);
    expect(after.active.map((l) => l.id)).not.toContain(id);

    // Closed for good.
    expect(await simulateHoodLockTx(rc, DEV, buildHoodLockWithdrawTx(4663, id))).toMatchObject({ status: 'reverted', reason: 'already withdrawn' });
    expect(await simulateHoodLockTx(rc, DEV, buildHoodLockExtendTx(4663, id, newUnlock + 10n))).toMatchObject({ status: 'reverted', reason: 'already withdrawn' });
    log('lock id', id, 'locked → extended → withdrawn OK');
  }, 240_000);
});

describe.skipIf(!LIVE)('HoodLock write simulations on the live chain (read-only eth_call, synthetic addresses)', () => {
  const SYNTH = '0x00000000000000000000000000000000000a11ce' as const;
  it('the deployed locker enforces fee, owner and approval checks', async () => {
    const rc = createReadClient(4663, { timeoutMs: 20_000 });
    const hl = createHoodLockAdapter(rc);
    const block = await rc.client.getBlock({ blockTag: 'latest' });
    const fee = await hl.fee(block.number!);
    const lock = buildHoodLockLockTx(4663, { token: WETH, amount: 1n, unlockTime: block.timestamp + 3600n, fee });
    if (fee > 0n) expect(await simulateHoodLockTx(rc, SYNTH, { ...lock, value: 0n }, block.number!)).toMatchObject({ status: 'reverted', reason: 'fee too low' });
    expect(await simulateHoodLockTx(rc, SYNTH, buildHoodLockWithdrawTx(4663, 0n), block.number!)).toMatchObject({ status: 'reverted', reason: 'not lock owner' });
    expect(await simulateHoodLockTx(rc, SYNTH, buildHoodLockExtendTx(4663, 0n, block.timestamp * 2n), block.number!)).toMatchObject({ status: 'reverted', reason: 'not lock owner' });
  }, 60_000);
});
