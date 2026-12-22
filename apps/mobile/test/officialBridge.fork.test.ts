/**
 * Fork test for the official bridge on the phone (opt-in):
 *
 *   OMEGA_MOBILE_FORK=1 npx vitest run test/officialBridge.fork.test.ts        (in apps/mobile; needs Foundry's anvil)
 *
 * A fresh LOCAL anvil fork of Robinhood Chain 4663 (port OMEGA_MOBILE_FORK_PORT, default 8822) with the LIVE Omega
 * official-bridge contract (canonicalWithdrawFeeWrapper in contracts/deployments/4663/omega.json) and the live fee
 * table. The fork reads from OMEGA_FORK_UPSTREAM when it is set (a private 4663 RPC, never committed or printed), else
 * from the public RPC (throttled, with retries). Nothing is sent to a real network.
 *
 * ArbSys (0x64) can't run on anvil: anvil 1.10 reserves 0x64 for its own partial ArbSys (it answers arbBlockNumber
 * and fails withdrawEth with PrecompileError) and code set there is ignored. So the fork runs the LIVE wrapper code
 * with exactly one byte changed: the ArbSys address in its withdrawEth call (the only `PUSH1 0x64` before the
 * withdrawEth selector, checked to be unique) points to the stand-in below at STAND_IN. The stand-in keeps the ETH
 * (the real one burns it) and emits the real L2ToL1Tx event with the real outbox item hash; for parsing, its logs are
 * read as ArbSys logs (what the real precompile would emit). Everything else is the live code and the app's own code: the plan (src/lib/officialBridge.ts), the wallet's prepare / sign / send (src/wallet/tx.ts),
 * the record kept when the wallet sends (src/chain/officialBridgeLive.ts) and the shared parsers in @omega/chain.
 *
 * Second part: a fresh LOCAL anvil fork of Ethereum (port OMEGA_MOBILE_FORK_L1_PORT, default 8823, upstream
 * OMEGA_FORK_L1_UPSTREAM or the public ethereum-rpc.publicnode.com the app uses): the phone wallet signs on chain 1 a
 * deposit to Robinhood Chain through the live Omega Ethereum contract (l1BridgeFeeWrapper in
 * contracts/deployments/1/omega.json), with retryable gas quoted from the live Robinhood Chain RPC (read-only).
 *
 * Third: the claim of the withdrawal from the first part, on the Ethereum fork, signed by the phone wallet. A new
 * withdrawal has no send root confirmed on Ethereum, and the fork has no NodeInterface to build a proof, so the test
 * builds the proof itself (the withdrawal at a never-used leaf index, siblings chosen by the test) and writes its root
 * into the live Outbox's `roots` mapping on the fork (anvil_setStorageAt; the slot layout is checked first). Everything
 * after that is live: the phone's claim call (buildOutboxExecute, the call observeWithdrawalClaim offers), the wallet's
 * prepare / sign / send on chain 1, the Outbox checking the proof and the Bridge paying the ETH to the user; then the
 * record goes ready → claiming → claimed and Outbox.isSpent confirms it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { forkBlock } from '../../../tests/fork/forkBlock.ts';
import { concat, keccak256, pad, toHex, type Hex } from 'viem';
import type { L2ToL1Message, ReadClient } from '@omega/chain';

const H = vi.hoisted(() => ({ rc: null as unknown, l1: null as unknown }));
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('expo-secure-store', () => ({ WHEN_UNLOCKED_THIS_DEVICE_ONLY: 0 }));
vi.mock('../src/chain/reads', async (orig) => {
  const m = (await orig()) as Record<string, unknown>;
  const rc = () => {
    if (!H.rc) throw new Error('fork not started');
    return H.rc;
  };
  const l1 = () => {
    if (!H.l1) throw new Error('Ethereum fork not started');
    return H.l1;
  };
  return { ...m, readClient: rc, parentReadClient: l1, readClientFor: (id: number) => (id === 4663 ? rc() : id === 1 ? l1() : (() => { throw new Error(`no fork for chain ${id}`); })()) };
});

import { ARBSYS_PRECOMPILE, buildOutboxExecute, canonicalBridgeDeployment, OUTBOX_ABI, outboxMerkleRoot, createReadClient, L1_MESSAGE_KIND, observeDeposit, parentAccountHasCode, parseDelayedMessages, parseRetryableMessageData, quoteEthRetryableGas, feeWrapperDeployment, observeWithdrawalClaim, omegaDeployment, outboxItemHash, parseL2ToL1Messages, parseOmegaWithdrawal, resolveOmegaFee } from '@omega/chain';
import { analyzeTransaction } from '@omega/security';
import { importWallet } from '../src/wallet/service';
import { newMnemonic } from '../src/wallet/seedWallet';
import { prepareTx, signAndSend } from '../src/wallet/tx';
import { getState, initStore } from '../src/state/store';
import { MemoryKV } from '../src/lib/kv';
import { applyDepositObservation, applyWithdrawalObservation, challengeSeconds, depositNeedsGas, markClaimConfirmed, markClaimSent, planOfficialDeposit, planOfficialWithdraw, type BridgeRecord } from '../src/lib/officialBridge';
import { keepSentTransfer } from '../src/chain/officialBridgeLive';
import { stepFrom } from '../src/ui/reviewSteps';

const RUN = process.env.OMEGA_MOBILE_FORK === '1';
const PORT = Number(process.env.OMEGA_MOBILE_FORK_PORT ?? 8822);
const PUBLIC_RPC = 'https://rpc.mainnet.chain.robinhood.com';
const UPSTREAM = process.env.OMEGA_FORK_UPSTREAM || PUBLIC_RPC;
const PRIVATE = !!process.env.OMEGA_FORK_UPSTREAM;
const PASSWORD = 'fork wallet password 1';
/** Where the stand-in lives on the fork (not an Ethereum or ArbOS precompile address). */
const STAND_IN = '0x000000000000000000000000000000000000005a' as const;
/** The withdrawal sent in the first part, claimed in the third. */
const W: { msg?: L2ToL1Message; account?: `0x${string}`; record?: BridgeRecord } = {};
/** A leaf index far above any used on mainnet, so the live Outbox has never spent it. */
const FRESH_INDEX = 1n << 40n;
const redact = (s: string) => (PRIVATE ? s.split(UPSTREAM).join('<upstream>') : s);

/**
 * Runtime code of the ArbSys stand-in, solc 0.8.28 --optimize --bin-runtime of:
 *
 *   contract ForkArbSys {
 *     event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position,
 *                    uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data);
 *     uint256 public n;
 *     function withdrawEth(address destination) external payable returns (uint256) {
 *       uint256 position = n++;
 *       bytes memory data = "";
 *       uint256 h = uint256(keccak256(abi.encodePacked(msg.sender, destination, block.number, block.number, block.timestamp, msg.value, data)));
 *       emit L2ToL1Tx(msg.sender, destination, h, position, block.number, block.number, block.timestamp, msg.value, data);
 *       return position;
 *     }
 *     function arbChainID() external view returns (uint256) { return block.chainid; }
 *   }
 */
const FORK_ARBSYS: Hex =
  '0x608060405260043610610033575f3560e01c806325e16063146100375780632e52d6061461005c578063d127f54a14610070575b5f5ffd5b61004a610045366004610134565b610082565b60405190815260200160405180910390f35b348015610067575f5ffd5b5061004a5f5481565b34801561007b575f5ffd5b504661004a565b5f80548190818061009283610161565b9091555060408051602080820183525f808352925193945090926100c4913391889143918291429134918a9101610185565b604051602081830303815290604052805190602001205f1c90508281866001600160a01b03167f3e7aafa77dbf186b7fd488006beff893744caa3c4f6f299e8a709fa2087374fc33434342348a604051610123969594939291906101ec565b60405180910390a450909392505050565b5f60208284031215610144575f5ffd5b81356001600160a01b038116811461015a575f5ffd5b9392505050565b5f6001820161017e57634e487b7160e01b5f52601160045260245ffd5b5060010190565b6bffffffffffffffffffffffff198860601b1681526bffffffffffffffffffffffff198760601b1660148201528560288201528460488201528360688201528260888201525f8251806020850160a885015e5f920160a80191825250979650505050505050565b60018060a01b038716815285602082015284604082015283606082015282608082015260c060a08201525f82518060c0840152806020850160e085015e5f60e0828501015260e0601f19601f83011684010191505097965050505050505056fea2646970667358221220d80a026e2cd69a1ac186c5d79f3320ceca0d405e3d13d5520c92003017d1b07664736f6c634300081c0033';

/** Both forks stay up until every part has run (the claim needs the withdrawal from the first fork). */
const FORKS: ChildProcess[] = [];
afterAll(() => {
  for (const a of FORKS) a.kill('SIGTERM');
});

describe.skipIf(!RUN)('official bridge on a fork of 4663: the phone wallet withdraws ETH to Ethereum through the Omega contract', () => {
  let anvil: ChildProcess | null = null;
  let anvilErr = '';
  const url = `http://127.0.0.1:${PORT}`;
  const note = (m: string) => console.log(`  · ${m}`);
  async function rpc<T = any>(method: string, params: unknown[] = [], target = url): Promise<T> {
    for (let i = 0; ; i++) {
      try {
        const r = (await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((x) => x.json())) as { result?: T; error?: { message: string } };
        if (r.error) throw new Error(`${method}: ${r.error.message}`);
        return r.result as T;
      } catch (e) {
        if (i >= 6) throw new Error(redact(e instanceof Error ? e.message : String(e)));
        await new Promise((res) => setTimeout(res, 2_000 * (i + 1)));
      }
    }
  }
  const rc = (): ReadClient => H.rc as ReadClient;
  const balance = async (a: string) => BigInt(await rpc<string>('eth_getBalance', [a, 'latest']));

  beforeAll(async () => {
    const bin = process.env.ANVIL_BIN ?? path.join(os.homedir(), '.foundry/bin/anvil');
    const head = BigInt(await rpc<string>('eth_blockNumber', [], UPSTREAM));
    const block = forkBlock(4663, UPSTREAM) ?? head - 5n; // tests/fork-blocks.json (pinned from OMEGA_FORK_UPSTREAM)
    const cups = Number(process.env.OMEGA_FORK_CUPS ?? (PRIVATE ? 0 : 60));
    const limit = cups > 0 ? ['--compute-units-per-second', String(cups)] : ['--no-rate-limit'];
    anvil = spawn(bin, ['--fork-url', UPSTREAM, '--fork-block-number', block.toString(), '--port', String(PORT), '--host', '127.0.0.1', '--retries', '40', '--fork-retry-backoff', '2000', '--timeout', '60000', ...limit, '--silent'], { stdio: ['ignore', 'ignore', 'pipe'] });
    FORKS.push(anvil);
    anvil.stderr?.on('data', (d: Buffer) => (anvilErr = (anvilErr + d.toString()).slice(-4000)));
    for (let i = 0; ; i++) {
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) }).then((x) => x.json());
        if (Number((r as { result: string }).result) !== 4663) throw new Error('the fork is not chain 4663');
        break;
      } catch (e) {
        if (i > 120 || (e instanceof Error && /not chain/.test(e.message))) throw new Error(`anvil fork did not start: ${redact(anvilErr).slice(-300)}`);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    // EIP-2935 block-hash history: seed the next slots locally so mining never waits on the upstream.
    const HISTORY = '0x0000f90827f1c53a10cb7a02335b175320002935';
    const from = BigInt(await rpc<string>('eth_blockNumber'));
    const zero = `0x${'0'.repeat(64)}`;
    const body = [];
    for (let j = 0; j < 200; j++) body.push({ jsonrpc: '2.0', id: j, method: 'anvil_setStorageAt', params: [HISTORY, `0x${((from + BigInt(j)) % 393168n).toString(16).padStart(64, '0')}`, zero] });
    await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    // The live wrapper, with its ArbSys address (and nothing else) pointed at the stand-in.
    const wrapper = omegaDeployment(4663, 'canonicalWithdrawFeeWrapper')!;
    const live = (await rpc<string>('eth_getCode', [wrapper, 'latest'])).toLowerCase();
    const site = '6064906325e16063'; // PUSH1 0x64, SWAP1, PUSH4 withdrawEth(address)
    expect(live.split(site).length - 1, 'exactly one ArbSys call site in the live wrapper').toBe(1);
    await rpc('anvil_setCode', [wrapper, live.replace(site, `60${STAND_IN.slice(-2)}906325e16063`)]);
    await rpc('anvil_setCode', [STAND_IN, FORK_ARBSYS]);
    await rpc('anvil_setStorageAt', [STAND_IN, toHex(0, { size: 32 }), toHex(FRESH_INDEX, { size: 32 })]); // stand-in leaf counter
    H.rc = createReadClient(4663, { rpcUrl: url, timeoutMs: 120_000, retryCount: 4 });
    await initStore(new MemoryKV());
    note(`fork of 4663 at block ${block} (${PRIVATE ? 'private upstream' : 'public RPC, throttled'}), port ${PORT}; live wrapper's ArbSys call pointed at the stand-in ${STAND_IN}`);
  }, 300_000);

  it('fee read live → plan → review screening → simulate → hold to sign → sent; the fee goes to the bridge fee address, the rest to ArbSys for the same address; the transfer is kept and waits for its period', async () => {
    // ---- Wallet (wallet/import), funded on the fork only; any EIP-7702 code cleared. ----
    await importWallet(PASSWORD, 'mnemonic', newMnemonic(24), { biometric: false });
    const wallet = getState().wallet!.selected as `0x${string}`;
    await rpc('anvil_setCode', [wallet, '0x']);
    await rpc('anvil_setBalance', [wallet, toHex(3n * 10n ** 18n)]);

    // ---- The review: the live Omega fee from the deployed fee table, then the plan (app/bridge.tsx OfficialReview). ----
    const fee = await resolveOmegaFee(rc(), 'BRIDGE_OFFICIAL');
    const wrapper = omegaDeployment(4663, 'canonicalWithdrawFeeWrapper')!;
    expect(fee.deployed).toBe(true);
    expect(fee.charger?.toLowerCase()).toBe(wrapper.toLowerCase());
    note(`live Omega fee: ${fee.bps} bps via ${wrapper}`);
    const amount = 10n ** 18n;
    const plan = planOfficialWithdraw({ account: wallet, amount, fee, now: Date.now() });
    if (!plan.ok) throw new Error(plan.message);
    expect(plan.viaOmega).toBe(fee.bps > 0);
    const step = stepFrom(plan.title, 'bridge', wallet, plan.call, { chainId: 4663, destinationChainId: 1, assetId: '4663:native', amountRaw: amount.toString(), recipient: wallet.toLowerCase(), providerId: 'canonical' });
    expect(step.intent.material).toEqual(plan.material);
    const report = analyzeTransaction({ from: wallet, to: plan.call.to, data: plan.call.data, value: plan.call.value }, { chainId: 4663, walletChainId: 4663, addressBook: [], now: Date.now() });
    expect(report.verdict).not.toBe('high_risk');

    // ---- Sign sheet: prepare + simulate, hold to sign (password), broadcast, receipt. ----
    const sink = feeWrapperDeployment(4663).bridgeFeeSink!;
    const [sink0, arb0] = await Promise.all([balance(sink), balance(STAND_IN)]);
    const prep = await prepareTx(step.intent);
    expect(prep.simulation).toEqual({ ok: true });
    const sent: `0x${string}`[] = [];
    const out = await signAndSend(prep, { password: PASSWORD }, (p) => {
      if (p.stage === 'sent') {
        sent.push(p.hash);
        void keepSentTransfer(plan, wallet, p.hash);
      }
    });
    if (out.stage !== 'confirmed') throw new Error(`${out.stage}: ${'reason' in out ? out.reason : ''}`);
    note(`withdrawal sent by the phone wallet: ${out.hash.slice(0, 12)}… in block ${out.block}`);

    // ---- On chain: fee split and the L2ToL1Tx the Outbox claim is later built from. ----
    const net = plan.receive;
    expect((await balance(sink)) - sink0).toBe(amount - net);
    expect((await balance(STAND_IN)) - arb0).toBe(net);
    const asArbSys = <T extends { address: string }>(logs: readonly T[]) => logs.map((l) => (l.address.toLowerCase() === STAND_IN ? { ...l, address: ARBSYS_PRECOMPILE } : l));
    const receipt = await rc().client.getTransactionReceipt({ hash: out.hash });
    const msgs = parseL2ToL1Messages(asArbSys(receipt.logs) as never);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.position).toBe(FRESH_INDEX);
    expect(msgs[0]).toMatchObject({ caller: expect.stringMatching(new RegExp(wrapper, 'i')), destination: wallet, callvalue: net, data: '0x' });
    expect(BigInt(outboxItemHash(msgs[0]!))).toBe(msgs[0]!.hash);
    const via = parseOmegaWithdrawal(receipt.logs as never, wrapper);
    expect(via).toMatchObject({ from: wallet, l1Recipient: wallet, grossAmount: amount, bridgedAmount: net, omegaFee: amount - net });
    note(`Omega fee ${amount - net} wei to the bridge fee address; ${net} wei withdrawn to ${wallet} (L2ToL1Tx position ${msgs[0]!.position})`);

    // ---- Activity uses the bridge lifecycle; the transfer record is kept right when it was sent. ----
    expect(out.job.state).toBe('source_finalized');
    expect(out.job.sourceTxHash).toBe(out.hash);
    await new Promise((r) => setTimeout(r, 50));
    const rec = getState().bridges.find((b) => b.sourceTxHash === out.hash.toLowerCase());
    expect(rec).toMatchObject({ direction: 'withdraw', state: 'pending', amountWei: amount.toString(), netWei: net.toString(), viaOmega: true });
    expect(sent).toEqual([out.hash]);

    // ---- Read both chains: Robinhood Chain = the fork; Ethereum = a stand-in with no newer confirmed root (the fresh
    //      withdrawal can't be confirmed yet). The record moves to the waiting period with an estimate. ----
    const l1 = { provider: 'l1.none', chain: { id: 1 }, client: { getBlockNumber: async () => msgs[0]!.ethBlockNum + 10n, getLogs: async () => [], readContract: async () => false } } as unknown as ReadClient;
    const l2 = { ...rc(), client: { ...rc().client, getTransactionReceipt: async (a: { hash: Hex }) => { const r = await rc().client.getTransactionReceipt(a); return { ...r, logs: asArbSys(r.logs) }; } } } as unknown as ReadClient;
    const obs = await observeWithdrawalClaim(l1, l2, 4663, out.hash);
    expect(obs.viaOmega?.bridgedAmount).toBe(net);
    expect(obs.states[0]?.kind).toBe('waiting');
    const waiting = applyWithdrawalObservation(rec!, obs, Date.now());
    expect(waiting.state).toBe('challenge');
    expect(waiting.readyAt! - Date.now()).toBeGreaterThan((challengeSeconds() - 600) * 1000);
    note(`record: ${rec!.state} → ${waiting.state}, ready to collect in about ${((waiting.readyAt! - Date.now()) / 86_400_000).toFixed(1)} days`);
    Object.assign(W, { msg: msgs[0], account: wallet, record: waiting });
  }, 600_000);
});

const L1_RUN = RUN && process.env.OMEGA_MOBILE_FORK_L1 !== '0';
const L1_PORT = Number(process.env.OMEGA_MOBILE_FORK_L1_PORT ?? 8823);
const L1_UPSTREAM = process.env.OMEGA_FORK_L1_UPSTREAM || 'https://ethereum-rpc.publicnode.com';

describe.skipIf(!L1_RUN)('official bridge on a fork of Ethereum: the phone wallet signs on chain 1 a deposit to Robinhood Chain through the Omega contract', () => {
  let anvil: ChildProcess | null = null;
  const url = `http://127.0.0.1:${L1_PORT}`;
  const note = (m: string) => console.log(`  · ${m}`);
  const rpc = async <T = any>(method: string, params: unknown[] = []): Promise<T> => {
    const r = (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((x) => x.json())) as { result?: T; error?: { message: string } };
    if (r.error) throw new Error(`${method}: ${r.error.message}`);
    return r.result as T;
  };
  const l1 = (): ReadClient => H.l1 as ReadClient;

  beforeAll(async () => {
    const bin = process.env.ANVIL_BIN ?? path.join(os.homedir(), '.foundry/bin/anvil');
    anvil = spawn(bin, ['--fork-url', L1_UPSTREAM, '--port', String(L1_PORT), '--host', '127.0.0.1', '--retries', '40', '--fork-retry-backoff', '2000', '--timeout', '60000', '--silent'], { stdio: ['ignore', 'ignore', 'ignore'] });
    FORKS.push(anvil);
    for (let i = 0; ; i++) {
      try {
        if (Number(await rpc<string>('eth_chainId')) !== 1) throw new Error('the fork is not Ethereum');
        break;
      } catch (e) {
        if (i > 120 || (e instanceof Error && /not Ethereum/.test(e.message))) throw new Error('anvil Ethereum fork did not start');
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    H.l1 = createReadClient(1, { rpcUrl: url, timeoutMs: 120_000, retryCount: 4 });
    if (!getState().ready) await initStore(new MemoryKV());
    note(`fork of Ethereum at block ${BigInt(await rpc<string>('eth_blockNumber'))}, port ${L1_PORT}`);
  }, 300_000);

  it('fee read live on Ethereum → gas quoted → plan → sign on chain 1 → one retryable to the same address with the amount after the fee; the deposit is kept and followed', async () => {
    if (!getState().wallet) await importWallet(PASSWORD, 'mnemonic', newMnemonic(24), { biometric: false });
    const wallet = getState().wallet!.selected as `0x${string}`;
    await rpc('anvil_setCode', [wallet, '0x']);
    await rpc('anvil_setBalance', [wallet, toHex(2n * 10n ** 18n)]);
    const d = canonicalBridgeDeployment(4663)!;
    const l2 = createReadClient(4663, { timeoutMs: 20_000, retryCount: 3 }); // the live Robinhood Chain RPC, read-only

    const fee = await resolveOmegaFee(l1(), 'BRIDGE_OFFICIAL');
    const wrapper = omegaDeployment(1, 'l1BridgeFeeWrapper')!;
    expect(fee.deployed).toBe(true);
    expect(fee.charger?.toLowerCase()).toBe(wrapper.toLowerCase());
    const [hasCode, gas] = await Promise.all([parentAccountHasCode(l1(), wallet), depositNeedsGas(fee) ? quoteEthRetryableGas(l1(), l2, d.l1.inbox) : Promise.resolve(null)]);
    expect(hasCode).toBe(false);
    const amount = 10n ** 17n;
    const plan = planOfficialDeposit({ account: wallet, amount, fee, gas, hasCode, now: Date.now() });
    if (!plan.ok) throw new Error(plan.message);
    note(`live Omega fee on Ethereum: ${fee.bps} bps via ${wrapper}; bridge gas up to ${plan.bridgeGas} wei`);
    const step = stepFrom(plan.title, 'bridge', wallet, plan.call, { chainId: 1, destinationChainId: 4663, assetId: '1:native', amountRaw: amount.toString(), recipient: wallet.toLowerCase(), providerId: 'canonical' });
    expect(step.intent.material).toEqual(plan.material);
    expect(analyzeTransaction({ from: wallet, to: plan.call.to, data: plan.call.data, value: plan.call.value }, { chainId: 1, walletChainId: 1, addressBook: [], now: Date.now() }).verdict).not.toBe('high_risk');

    const prep = await prepareTx(step.intent);
    expect(prep.simulation).toEqual({ ok: true });
    const out = await signAndSend(prep, { password: PASSWORD }, (p) => {
      if (p.stage === 'sent') void keepSentTransfer(plan, wallet, p.hash);
    });
    if (out.stage !== 'confirmed') throw new Error(`${out.stage}: ${'reason' in out ? out.reason : ''}`);
    expect(out.job.state).toBe('source_finalized');
    note(`deposit signed on chain 1 by the phone wallet: ${out.hash.slice(0, 12)}… in block ${out.block}`);

    const receipt = await l1().client.getTransactionReceipt({ hash: out.hash });
    const msgs = parseDelayedMessages(d, receipt.logs as never);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]!.kind).toBe(L1_MESSAGE_KIND.submitRetryableTx);
    const r = parseRetryableMessageData(msgs[0]!.data);
    expect(r.to).toBe(wallet);
    expect(r.l2CallValue).toBe(plan.receive);
    expect(r.excessFeeRefundAddress).toBe(wallet);
    expect(r.gasLimit).toBe(gas!.gasLimit);
    note(`retryable to ${r.to}: ${r.l2CallValue} wei after the Omega fee (${amount - plan.receive} wei)`);

    await new Promise((res) => setTimeout(res, 50));
    const rec = getState().bridges.find((b) => b.sourceTxHash === out.hash.toLowerCase());
    expect(rec).toMatchObject({ direction: 'deposit', state: 'pending', netWei: plan.receive.toString() });
    // The fork's deposit never reaches the real Robinhood Chain: the ticket is not created there.
    const obs = await observeDeposit(l1(), l2, 4663, out.hash);
    expect(obs.status).toBe('ok');
    expect(obs.items[0]).toMatchObject({ kind: 'retryable', state: 'not_yet_created' });
    expect(applyDepositObservation(rec!, obs, Date.now()).state).toBe('arriving');
  }, 600_000);
});

describe.skipIf(!L1_RUN)('official bridge: the phone wallet claims the forked withdrawal on the Ethereum fork', () => {
  const url = `http://127.0.0.1:${L1_PORT}`;
  const note = (m: string) => console.log(`  · ${m}`);
  const rpc = async <T = any>(method: string, params: unknown[] = []): Promise<T> => {
    const r = (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((x) => x.json())) as { result?: T; error?: { message: string } };
    if (r.error) throw new Error(`${method}: ${r.error.message}`);
    return r.result as T;
  };
  const l1 = (): ReadClient => H.l1 as ReadClient;

  it('proof root known to the live Outbox → claim built by the shared builder → signed on chain 1 → the Bridge pays the user → record claimed', async () => {
    if (!W.msg || !W.account || !W.record) throw new Error('the withdrawal part did not run');
    const d = canonicalBridgeDeployment(4663)!;
    const msg = W.msg;
    const wallet = W.account;
    // Outbox storage layout (Nitro Outbox.sol): rollup slot 0, bridge slot 1, spent slot 2, roots slot 3. Checked first.
    const slot = (n: bigint) => rpc<Hex>('eth_getStorageAt', [d.l1.outbox, toHex(n, { size: 32 }), 'latest']);
    expect(BigInt(await slot(0n))).toBe(BigInt(d.l1.rollup));
    expect(BigInt(await slot(1n))).toBe(BigInt(d.l1.bridge));
    // The proof: siblings chosen here, folded by the shared outboxMerkleRoot; the live Outbox must agree on the root.
    const proof = Array.from({ length: 41 }, (_, i) => keccak256(toHex(i + 1, { size: 32 })));
    const item = outboxItemHash(msg);
    const root = outboxMerkleRoot(proof, msg.position, item);
    expect(await l1().client.readContract({ address: d.l1.outbox, abi: [{ type: 'function', name: 'calculateMerkleRoot', stateMutability: 'pure', inputs: [{ type: 'bytes32[]' }, { type: 'uint256' }, { type: 'bytes32' }], outputs: [{ type: 'bytes32' }] }] as const, functionName: 'calculateMerkleRoot', args: [proof, msg.position, item] })).toBe(root);
    expect(await l1().client.readContract({ address: d.l1.outbox, abi: OUTBOX_ABI, functionName: 'isSpent', args: [msg.position] })).toBe(false);
    await rpc('anvil_setStorageAt', [d.l1.outbox, keccak256(concat([root, pad(toHex(3), { size: 32 })])), keccak256(toHex('fork confirmed block'))]);
    note(`root ${root.slice(0, 12)}… of the forked withdrawal (leaf ${msg.position}) written into the live Outbox's roots on the fork`);

    // The phone: the record is ready, the claim is the shared builder's Outbox call, the wallet signs it on Ethereum.
    let rec: BridgeRecord = { ...W.record, state: 'ready' };
    const call = buildOutboxExecute(4663, msg, proof);
    expect(call).toMatchObject({ chainId: 1, to: d.l1.outbox, value: 0n });
    const step = stepFrom('Collect on Ethereum', 'bridge_claim', wallet, call, { chainId: 1, assetId: '1:native', amountRaw: msg.callvalue.toString(), recipient: msg.destination.toLowerCase() });
    expect(analyzeTransaction({ from: wallet, to: call.to, data: call.data, value: 0n }, { chainId: 1, walletChainId: 1, addressBook: [], now: Date.now() }).verdict).not.toBe('high_risk');
    const before = BigInt(await rpc<string>('eth_getBalance', [wallet, 'latest']));
    const prep = await prepareTx(step.intent);
    expect(prep.simulation).toEqual({ ok: true });
    const out = await signAndSend(prep, { password: PASSWORD }, (p) => {
      if (p.stage === 'sent') rec = markClaimSent(rec, p.hash, Date.now());
    });
    if (out.stage !== 'confirmed') throw new Error(`${out.stage}: ${'reason' in out ? out.reason : ''}`);
    expect(rec.state).toBe('claiming');
    rec = markClaimConfirmed(rec, Date.now());
    expect(rec.state).toBe('claimed');
    expect(out.job.state).toBe('finalized');
    const receipt = await l1().client.getTransactionReceipt({ hash: out.hash });
    const paid = BigInt(await rpc<string>('eth_getBalance', [wallet, 'latest'])) - before + receipt.gasUsed * receipt.effectiveGasPrice;
    expect(paid).toBe(msg.callvalue);
    note(`claim signed on chain 1 by the phone wallet (${out.hash.slice(0, 12)}…): the Bridge paid ${paid} wei to ${wallet}`);

    // A later check of both chains sees it spent (the confirmed-root scan is skipped on the fork: no SendRootUpdated for it).
    expect(await l1().client.readContract({ address: d.l1.outbox, abi: OUTBOX_ABI, functionName: 'isSpent', args: [msg.position] })).toBe(true);
    const l1NoScan = { ...l1(), client: { ...l1().client, getLogs: async () => [] } } as unknown as ReadClient;
    const asArbSys = <T extends { address: string }>(logs: readonly T[]) => logs.map((l) => (l.address.toLowerCase() === STAND_IN ? { ...l, address: ARBSYS_PRECOMPILE } : l));
    const l2Fork = { ...(H.rc as ReadClient), client: { ...(H.rc as ReadClient).client, getTransactionReceipt: async (a: { hash: Hex }) => { const r = await (H.rc as ReadClient).client.getTransactionReceipt(a); return { ...r, logs: asArbSys(r.logs) }; } } } as unknown as ReadClient;
    const obs = await observeWithdrawalClaim(l1NoScan, l2Fork, 4663, W.record.sourceTxHash as Hex);
    expect(obs.states[0]?.kind).toBe('claimed');
    expect(applyWithdrawalObservation({ ...W.record, state: 'ready' }, obs, Date.now()).state).toBe('claimed');
  }, 600_000);
});
