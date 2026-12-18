/**
 * Canonical bridge: calldata, hashing and proof assembly against synthetic fixtures (no real addresses of people,
 * no real transaction hashes). The formulas were additionally checked read-only against mainnet, see
 * canonicalBridge.live.test.ts and docs/research/canonical-bridge-addresses.md.
 */
import { describe, expect, it } from 'vitest';
import {
  concat,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  getAddress,
  keccak256,
  type Hex,
} from 'viem';
import {
  applyL1ToL2Alias,
  ARB_RETRYABLE_TX,
  ARB_RETRYABLE_TX_ABI,
  ARBSYS_EVENTS_ABI,
  ARBSYS_PRECOMPILE,
  BRIDGE_ABI,
  buildDepositEth,
  buildErc20Deposit,
  buildGatewayApprove,
  buildOutboxExecute,
  buildRedeem,
  canonicalBridgeDeployment,
  canonicalBridgeForParent,
  CANONICAL_BRIDGE_DEPLOYMENTS,
  decodeOutboundData,
  encodeRetryableMessageData,
  ethDepositTxHash,
  INBOX_ABI,
  isCanonicalBridgeTarget,
  L1_GATEWAY_ABI,
  L1_GATEWAY_ROUTER_ABI,
  NODE_INTERFACE,
  NODE_INTERFACE_ABI,
  observeDeposit,
  observeWithdrawalClaim,
  OUTBOX_ABI,
  outboxItemHash,
  outboxMerkleRoot,
  parseDelayedMessages,
  parseL2ToL1Messages,
  parseRetryableMessageData,
  quoteErc20Deposit,
  retryableTicketId,
  retryableValue,
  rlpInt,
  undoL1ToL2Alias,
  verifiedGatewayPairs,
  type L2ToL1Message,
  type RetryableParams,
} from './canonicalBridge.ts';
import type { ReadClient } from './read.ts';

// Synthetic actors.
const USER = getAddress('0x00000000000000000000000000000000000a11ce');
const DEST = getAddress('0x000000000000000000000000000000000000de57');
const TOKEN = getAddress('0x00000000000000000000000000000000000070ce');
const L2TOKEN = getAddress('0x00000000000000000000000000000000000070c2');
const D = canonicalBridgeDeployment(4663)!;
const H = (n: number) => `0x${n.toString(16).padStart(64, '0')}` as Hex;

describe('deployments', () => {
  it('mainnet and testnet are recorded with their parent chains; unknown chains have none', () => {
    expect(D.l1ChainId).toBe(1);
    expect(canonicalBridgeDeployment(46630)?.l1ChainId).toBe(11155111);
    expect(canonicalBridgeDeployment(31337)).toBeUndefined();
    expect(canonicalBridgeForParent(1)?.l2ChainId).toBe(4663);
    for (const d of Object.values(CANONICAL_BRIDGE_DEPLOYMENTS)) {
      for (const a of [...Object.values(d.l1), ...Object.values(d.l2)]) expect(a).toMatch(/^0x[0-9a-fA-F]{40}$/);
      expect(d.nativeToken).toBe('ETH');
    }
  });
  it('the docs table and the registry agree (mainnet core contracts)', () => {
    expect(D.l1).toMatchObject({
      rollup: '0x23A19d23e89166adedbDcB432518AB01e4272D94',
      inbox: '0x1A07cc4BD17E0118BdB54D70990D2158AbAD7a2D',
      bridge: '0xDf8755334ce7A73cCF6b581C02eA649AE3E864b3',
      outbox: '0xf0ce991ea4A0d2400A4AB49b20ae333f6Dce3DE9',
      gatewayRouter: '0x6a2E3a1e16FC29f27Ce61429746D558d656975bB',
    });
    expect(D.l2.gatewayRouter).toBe('0x1E324B9316138CA9a73F960213621AD1aaf01B89');
  });
  it('isCanonicalBridgeTarget accepts only the verified entry points on the right chain', () => {
    expect(isCanonicalBridgeTarget(1, D.l1.inbox.toLowerCase())).toBe(true);
    expect(isCanonicalBridgeTarget(1, D.l1.outbox)).toBe(true);
    expect(isCanonicalBridgeTarget(4663, D.l1.outbox)).toBe(false);
    expect(isCanonicalBridgeTarget(1, D.l1.bridge)).toBe(false);
    expect(isCanonicalBridgeTarget(4663, ARB_RETRYABLE_TX)).toBe(true);
    expect(isCanonicalBridgeTarget(11155111, D.l1.inbox)).toBe(false);
  });
});

describe('aliasing and RLP integers', () => {
  it('applies and undoes the L1→L2 alias with wrap-around', () => {
    expect(applyL1ToL2Alias('0x0000000000000000000000000000000000000000')).toBe('0x1111000000000000000000000000000000001111');
    const hi = '0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF' as const;
    expect(applyL1ToL2Alias(hi)).toBe('0x1111000000000000000000000000000000001110');
    expect(undoL1ToL2Alias(applyL1ToL2Alias(USER))).toBe(USER);
  });
  it('encodes integers minimally', () => {
    expect(rlpInt(0n)).toBe('0x');
    expect(rlpInt(15n)).toBe('0x0f');
    expect(rlpInt(256n)).toBe('0x0100');
  });
});

describe('builders', () => {
  it('depositEth on the mainnet Inbox, value = amount, chain 1', () => {
    const c = buildDepositEth(4663, 10n ** 16n);
    expect(c).toMatchObject({ chainId: 1, to: D.l1.inbox, value: 10n ** 16n });
    expect(decodeFunctionData({ abi: INBOX_ABI, data: c.data }).functionName).toBe('depositEth');
    expect(c.data).toBe('0x439370b1');
    expect(() => buildDepositEth(4663, 0n)).toThrow();
    expect(() => buildDepositEth(31337, 1n)).toThrow(/no verified/);
  });
  it('ERC-20 deposit: router.outboundTransfer with (maxSubmissionCost, "") and value = fees', () => {
    const fees = { maxSubmissionCost: 4_400_000_000_000n, gasLimit: 300_000n, maxFeePerGas: 120_000_000n };
    const c = buildErc20Deposit(4663, { l1Token: TOKEN, to: DEST, amount: 5_000_000n, fees });
    expect(c).toMatchObject({ chainId: 1, to: D.l1.gatewayRouter, value: retryableValue(fees) });
    expect(retryableValue(fees)).toBe(4_400_000_000_000n + 300_000n * 120_000_000n);
    const dec = decodeFunctionData({ abi: L1_GATEWAY_ROUTER_ABI, data: c.data });
    expect(dec.functionName).toBe('outboundTransfer');
    expect(dec.args).toEqual([TOKEN, DEST, 5_000_000n, 300_000n, 120_000_000n, expect.any(String)]);
    expect(decodeOutboundData(dec.args![5] as Hex)).toEqual({ maxSubmissionCost: 4_400_000_000_000n, extraData: '0x' });
    expect(() => buildErc20Deposit(4663, { l1Token: TOKEN, to: DEST, amount: 1n, fees: { ...fees, gasLimit: 1n } })).toThrow(/magic/);
  });
  it('approve goes only to a verified gateway and exactly for the amount', () => {
    const c = buildGatewayApprove(4663, { l1Token: TOKEN, gateway: D.l1.erc20Gateway, amount: 7n });
    expect(c.to).toBe(TOKEN);
    expect(c.data).toBe(`0x095ea7b3${encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [D.l1.erc20Gateway, 7n]).slice(2)}`);
    expect(() => buildGatewayApprove(4663, { l1Token: TOKEN, gateway: DEST, amount: 7n })).toThrow(/verified/);
    expect(verifiedGatewayPairs(D)).toHaveLength(3);
  });
  it('redeem targets ArbRetryableTx on the child chain', () => {
    const c = buildRedeem(4663, H(0xabc));
    expect(c).toMatchObject({ chainId: 4663, to: '0x000000000000000000000000000000000000006E', value: 0n });
    expect(decodeFunctionData({ abi: ARB_RETRYABLE_TX_ABI, data: c.data }).args).toEqual([H(0xabc)]);
    expect(() => buildRedeem(4663, '0x12')).toThrow();
  });
});

// ---- deposit hashing (golden vectors from synthetic inputs; formula checked live, see live test) ----
describe('deposit transaction hashes', () => {
  it('eth deposit tx hash: 0x64-typed RLP of (chainId, pad32(msgNum), aliased from, to, value)', () => {
    const p = { l2ChainId: 4663, messageNumber: 500_000n, from: applyL1ToL2Alias(USER), to: USER, value: 10n ** 17n };
    const h = ethDepositTxHash(p);
    // Independent reconstruction of the preimage.
    const fields = ['0x1237', H(500_000), applyL1ToL2Alias(USER), USER, '0x016345785d8a0000'];
    expect(h).toBe(keccak256(concat(['0x64', toRlpLocal(fields)])));
    expect(ethDepositTxHash({ ...p, messageNumber: 0n })).toBe(keccak256(concat(['0x64', toRlpLocal(['0x1237', H(0), applyL1ToL2Alias(USER), USER, '0x016345785d8a0000'])])));
  });

  const R: RetryableParams = {
    to: D.l2.erc20Gateway,
    l2CallValue: 0n,
    deposit: 41_000_000_000_000n,
    maxSubmissionCost: 4_400_000_000_000n,
    excessFeeRefundAddress: DEST,
    callValueRefundAddress: USER,
    gasLimit: 300_000n,
    maxFeePerGas: 120_000_000n,
    data: '0x2e567b36deadbeef',
  };
  it('retryable message payload round-trips', () => {
    const enc = encodeRetryableMessageData(R);
    expect((enc.length - 2) / 2).toBe(9 * 32 + 8);
    expect(parseRetryableMessageData(enc)).toEqual(R);
    expect(parseRetryableMessageData(encodeRetryableMessageData({ ...R, data: '0x' })).data).toBe('0x');
  });
  it('retryable ticket id: 0x69-typed RLP in the Nitro field order', () => {
    const from = applyL1ToL2Alias(D.l1.erc20Gateway);
    const id = retryableTicketId({ l2ChainId: 4663, messageNumber: 7n, from, l1BaseFee: 1_000_000_000n, ...R });
    const fields = ['0x1237', H(7), from, '0x3b9aca00', '0x254a0e6f9000', '0x07270e00', '0x0493e0', D.l2.erc20Gateway, '0x', USER, '0x0400746fe000', DEST, R.data];
    expect(id).toBe(keccak256(concat(['0x69', toRlpLocal(fields)])));
  });
});

/** Tiny independent RLP encoder for byte strings (lists of byte strings only), so tests do not reuse viem's toRlp. */
function toRlpLocal(items: string[]): Hex {
  const enc = (b: string) => {
    const hex = b.slice(2);
    const len = hex.length / 2;
    if (len === 1 && parseInt(hex, 16) < 0x80) return hex;
    if (len <= 55) return (0x80 + len).toString(16).padStart(2, '0') + hex;
    const l = len.toString(16).padStart(len.toString(16).length + (len.toString(16).length % 2), '0');
    return (0xb7 + l.length / 2).toString(16) + l + hex;
  };
  const body = items.map(enc).join('');
  const blen = body.length / 2;
  if (blen <= 55) return `0x${(0xc0 + blen).toString(16)}${body}`;
  const l = blen.toString(16).padStart(blen.toString(16).length + (blen.toString(16).length % 2), '0');
  return `0x${(0xf7 + l.length / 2).toString(16)}${l}${body}`;
}

// ---- withdrawal claim ----
const MSG: L2ToL1Message = {
  caller: USER,
  destination: DEST,
  hash: 0n, // filled below
  position: 2n,
  arbBlockNum: 120_000_000n,
  ethBlockNum: 26_000_000n,
  timestamp: 1_900_000_000n,
  callvalue: 25n * 10n ** 15n,
  data: '0x',
};
MSG.hash = BigInt(outboxItemHash(MSG));

function l2ToL1Log(m: L2ToL1Message) {
  const topics = encodeEventTopics({ abi: ARBSYS_EVENTS_ABI, eventName: 'L2ToL1Tx', args: { destination: m.destination, hash: m.hash, position: m.position } });
  const data = encodeAbiParameters(
    [{ type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bytes' }],
    [m.caller, m.arbBlockNum, m.ethBlockNum, m.timestamp, m.callvalue, m.data],
  );
  return { address: ARBSYS_PRECOMPILE, topics: topics as Hex[], data };
}

/** A 4-leaf send tree; MSG is leaf 2. Leaves are keccak(item), as in Outbox.calculateMerkleRoot. */
function tree() {
  const items = [H(0x1001), H(0x1002), outboxItemHash(MSG), H(0x1004)];
  const L = items.map((i) => keccak256(i));
  const n01 = keccak256(concat([L[0]!, L[1]!]));
  const n23 = keccak256(concat([L[2]!, L[3]!]));
  return { items, root: keccak256(concat([n01, n23])), proofFor2: [L[3]!, n01] };
}

describe('outbox proof assembly', () => {
  it('parses L2ToL1Tx from ArbSys only', () => {
    const log = l2ToL1Log(MSG);
    expect(parseL2ToL1Messages([log])).toEqual([MSG]);
    expect(parseL2ToL1Messages([{ ...log, address: '0x0000000000000000000000000000000000000065' }])).toEqual([]);
  });
  it('folds a proof to the root using the index bits', () => {
    const t = tree();
    expect(outboxMerkleRoot(t.proofFor2, 2n, outboxItemHash(MSG))).toBe(t.root);
    expect(outboxMerkleRoot(t.proofFor2, 3n, outboxItemHash(MSG))).not.toBe(t.root);
  });
  it('builds executeTransaction with the event fields in order', () => {
    const t = tree();
    const c = buildOutboxExecute(4663, MSG, t.proofFor2);
    expect(c).toMatchObject({ chainId: 1, to: D.l1.outbox, value: 0n });
    const dec = decodeFunctionData({ abi: OUTBOX_ABI, data: c.data });
    expect(dec.functionName).toBe('executeTransaction');
    expect(dec.args).toEqual([t.proofFor2, 2n, USER, DEST, MSG.arbBlockNum, MSG.ethBlockNum, MSG.timestamp, MSG.callvalue, '0x']);
  });

  function fakes(o: { spent?: boolean; sendCount: bigint; rootKnown?: boolean; badProof?: boolean; noConfirm?: boolean }) {
    const t = tree();
    const l2BlockHash = H(0xb10c);
    const l2: ReadClient = {
      provider: 'l2.test',
      chain: { id: 4663 } as ReadClient['chain'],
      client: {
        getTransactionReceipt: async () => ({ status: 'success', blockNumber: 120_000_000n, logs: [l2ToL1Log(MSG)] }),
        getBlock: async () => ({ timestamp: MSG.timestamp }),
        request: async (a: { method: string; params: unknown[] }) => {
          expect(a.method).toBe('eth_getBlockByHash');
          expect(a.params[0]).toBe(l2BlockHash);
          return { number: '0x7270e00', sendCount: `0x${o.sendCount.toString(16)}` };
        },
        call: async (a: { to: string; data: Hex }) => {
          expect(a.to).toBe(NODE_INTERFACE);
          const d = decodeFunctionData({ abi: NODE_INTERFACE_ABI, data: a.data });
          expect(d.args).toEqual([o.sendCount, 2n]);
          const proof = o.badProof ? [H(1), H(2)] : t.proofFor2;
          return { data: encodeFunctionResult({ abi: NODE_INTERFACE_ABI, functionName: 'constructOutboxProof', result: [outboxItemHash(MSG), t.root, proof] }) };
        },
      } as unknown as ReadClient['client'],
    };
    const l1: ReadClient = {
      provider: 'l1.test',
      chain: { id: 1 } as ReadClient['chain'],
      client: {
        getBlockNumber: async () => 26_010_000n,
        getLogs: async () => (o.noConfirm ? [] : [{ args: { outputRoot: t.root, l2BlockHash }, blockNumber: 26_009_000n }]),
        readContract: async (a: { functionName: string; args: unknown[] }) => {
          if (a.functionName === 'isSpent') return o.spent ?? false;
          if (a.functionName === 'roots') return o.rootKnown === false ? H(0) : l2BlockHash;
          throw new Error(`unexpected ${a.functionName}`);
        },
      } as unknown as ReadClient['client'],
    };
    return { l1, l2, t };
  }

  it('claimable: verifies the proof locally and against Outbox.roots, then builds the claim', async () => {
    const { l1, l2, t } = fakes({ sendCount: 4n });
    const o = await observeWithdrawalClaim(l1, l2, 4663, H(0xfeed));
    expect(o.states).toHaveLength(1);
    const s = o.states[0]!;
    expect(s.kind).toBe('claimable');
    if (s.kind !== 'claimable') return;
    expect(s.proof.root).toBe(t.root);
    expect(s.call).toEqual(buildOutboxExecute(4663, MSG, t.proofFor2));
    expect(s.confirmed.sendCount).toBe(4n);
  });
  it('waiting while the leaf is not covered by the confirmed send count; ETA from confirmPeriodBlocks', async () => {
    const { l1, l2 } = fakes({ sendCount: 2n });
    const s = (await observeWithdrawalClaim(l1, l2, 4663, H(0xfeed))).states[0]!;
    expect(s.kind).toBe('waiting');
    if (s.kind !== 'waiting') return;
    expect(s.etaL1Block).toBe(26_000_000n + 45_818n);
    expect(s.etaSeconds).toBe(Number(26_045_818n - 26_010_000n) * 12);
    const none = (await observeWithdrawalClaim(fakes({ sendCount: 9n, noConfirm: true }).l1, l2, 4663, H(0xfeed))).states[0]!;
    expect(none.kind).toBe('waiting');
  });
  it('claimed when Outbox.isSpent(index)', async () => {
    const { l1, l2 } = fakes({ sendCount: 4n, spent: true });
    expect((await observeWithdrawalClaim(l1, l2, 4663, H(0xfeed))).states[0]!.kind).toBe('claimed');
  });
  it('refuses to offer a claim with a proof that does not fold, or a root the Outbox does not know', async () => {
    await expect(observeWithdrawalClaim(fakes({ sendCount: 4n, badProof: true }).l1, fakes({ sendCount: 4n, badProof: true }).l2, 4663, H(1))).rejects.toThrow(/fold/);
    const f = fakes({ sendCount: 4n, rootKnown: false });
    await expect(observeWithdrawalClaim(f.l1, f.l2, 4663, H(1))).rejects.toThrow(/does not know/);
  });
});

// ---- deposit tracking ----
describe('deposit tracking', () => {
  const R: RetryableParams = { to: D.l2.erc20Gateway, l2CallValue: 0n, deposit: 4n * 10n ** 13n, maxSubmissionCost: 4n * 10n ** 12n, excessFeeRefundAddress: USER, callValueRefundAddress: USER, gasLimit: 300_000n, maxFeePerGas: 120_000_000n, data: '0x2e567b36' };
  const gwAlias = applyL1ToL2Alias(D.l1.erc20Gateway);
  const ethMsg = { n: 41n, sender: applyL1ToL2Alias(USER), data: concat([USER, encodeAbiParameters([{ type: 'uint256' }], [10n ** 16n])]) };
  const rtMsg = { n: 42n, sender: gwAlias, data: encodeRetryableMessageData(R) };
  const ticket = retryableTicketId({ l2ChainId: 4663, messageNumber: 42n, from: gwAlias, l1BaseFee: 9n, ...R });
  const ethTx = ethDepositTxHash({ l2ChainId: 4663, messageNumber: 41n, from: ethMsg.sender, to: USER, value: 10n ** 16n });

  function delivered(n: bigint, kind: number, sender: Hex, data: Hex) {
    const b = { address: D.l1.bridge, topics: encodeEventTopics({ abi: BRIDGE_ABI, eventName: 'MessageDelivered', args: { messageIndex: n, beforeInboxAcc: H(0) } }) as Hex[], data: encodeAbiParameters([{ type: 'address' }, { type: 'uint8' }, { type: 'address' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'uint64' }], [D.l1.inbox, kind, sender, keccak256(data), 9n, 1_900_000_000n]) };
    const i = { address: D.l1.inbox, topics: encodeEventTopics({ abi: INBOX_ABI, eventName: 'InboxMessageDelivered', args: { messageNum: n } }) as Hex[], data: encodeAbiParameters([{ type: 'bytes' }], [data]) };
    return [b, i];
  }
  const l1logs = [...delivered(41n, 12, ethMsg.sender, ethMsg.data), ...delivered(42n, 9, rtMsg.sender, rtMsg.data)];

  it('pairs Bridge and Inbox events by message number and ignores foreign inboxes', () => {
    const m = parseDelayedMessages(D, l1logs);
    expect(m.map((x) => [x.messageNumber, x.kind])).toEqual([[41n, 12], [42n, 9]]);
    expect(parseDelayedMessages(D, l1logs.map((l) => ({ ...l, address: l.address === D.l1.inbox ? DEST : l.address })))).toEqual([]);
  });

  function l2fake(o: { autoRedeem?: 'success' | 'reverted' | 'none'; ticketAlive?: boolean; later?: boolean; created?: boolean }): ReadClient {
    const retry = H(0x7e7);
    const laterRetry = H(0x7e8);
    const redeemLog = (r: Hex) => ({ address: ARB_RETRYABLE_TX, topics: encodeEventTopics({ abi: ARB_RETRYABLE_TX_ABI, eventName: 'RedeemScheduled', args: { ticketId: ticket, retryTxHash: r, sequenceNum: 0n } }) as Hex[], data: encodeAbiParameters([{ type: 'uint64' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [0n, USER, 0n, 0n]) });
    return {
      provider: 'l2.test',
      chain: { id: 4663 } as ReadClient['chain'],
      client: {
        getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
          if (hash === ethTx) return { status: 'success', blockNumber: 5n, logs: [] };
          if (hash === ticket) {
            if (o.created === false) throw new Error('not found');
            return { status: 'success', blockNumber: 6n, logs: o.autoRedeem === 'none' ? [] : [redeemLog(retry)] };
          }
          if (hash === retry) return { status: o.autoRedeem === 'success' ? 'success' : 'reverted', blockNumber: 6n, logs: [] };
          if (hash === laterRetry) return { status: 'success', blockNumber: 9n, logs: [] };
          throw new Error('not found');
        },
        readContract: async () => {
          if (o.ticketAlive) return 1_900_600_000n;
          throw new Error('NoTicketWithID');
        },
        getBlockNumber: async () => 100n,
        getLogs: async () => (o.later ? [{ args: { retryTxHash: laterRetry } }] : []),
      } as unknown as ReadClient['client'],
    };
  }
  const l1fake: ReadClient = { provider: 'l1.test', chain: { id: 1 } as ReadClient['chain'], client: { getTransactionReceipt: async () => ({ status: 'success', blockNumber: 77n, logs: l1logs }) } as unknown as ReadClient['client'] };

  it('eth deposit credited; retryable auto-redeemed', async () => {
    const o = await observeDeposit(l1fake, l2fake({ autoRedeem: 'success' }), 4663, H(0xd0));
    expect(o.status).toBe('ok');
    expect(o.items[0]).toMatchObject({ kind: 'eth', to: USER, value: 10n ** 16n, l2TxHash: ethTx, credited: true });
    expect(o.items[1]).toMatchObject({ kind: 'retryable', ticketId: ticket, state: 'redeemed' });
  });
  it('auto-redeem failed and ticket alive → redeem call built', async () => {
    const o = await observeDeposit(l1fake, l2fake({ autoRedeem: 'reverted', ticketAlive: true }), 4663, H(0xd0));
    const r = o.items[1]!;
    expect(r).toMatchObject({ kind: 'retryable', state: 'redeem_needed', timeout: 1_900_600_000n });
    if (r.kind === 'retryable') expect(r.redeemCall).toEqual(buildRedeem(4663, ticket));
  });
  it('no auto-redeem scheduled (gas 0) and ticket alive → redeem needed', async () => {
    const o = await observeDeposit(l1fake, l2fake({ autoRedeem: 'none', ticketAlive: true }), 4663, H(0xd0));
    expect(o.items[1]).toMatchObject({ state: 'redeem_needed' });
  });
  it('ticket gone: found a later successful manual redeem → redeemed; none → expired_or_unknown', async () => {
    expect((await observeDeposit(l1fake, l2fake({ autoRedeem: 'reverted', later: true }), 4663, H(0xd0))).items[1]).toMatchObject({ state: 'redeemed', successfulRedeemTx: H(0x7e8) });
    expect((await observeDeposit(l1fake, l2fake({ autoRedeem: 'reverted' }), 4663, H(0xd0))).items[1]).toMatchObject({ state: 'expired_or_unknown' });
  });
  it('not yet created on L2', async () => {
    expect((await observeDeposit(l1fake, l2fake({ created: false }), 4663, H(0xd0))).items[1]).toMatchObject({ state: 'not_yet_created' });
  });
  it('reverted / unknown L1 transactions', async () => {
    const rev: ReadClient = { ...l1fake, client: { getTransactionReceipt: async () => ({ status: 'reverted', blockNumber: 1n, logs: [] }) } as unknown as ReadClient['client'] };
    expect((await observeDeposit(rev, l2fake({}), 4663, H(1))).status).toBe('reverted');
    const none: ReadClient = { ...l1fake, client: { getTransactionReceipt: async () => { throw new Error('x'); }, getTransaction: async () => { throw new Error('x'); } } as unknown as ReadClient['client'] };
    expect((await observeDeposit(none, l2fake({}), 4663, H(1))).status).toBe('not_found');
  });
});

describe('ERC-20 deposit quote', () => {
  function clients(gateway: string) {
    const calls: string[] = [];
    const l1: ReadClient = {
      provider: 'l1.test',
      chain: { id: 1 } as ReadClient['chain'],
      client: {
        getBlock: async () => ({ number: 26_000_000n, baseFeePerGas: 1_000_000_000n }),
        readContract: async (a: { address: string; functionName: string; args: unknown[] }) => {
          calls.push(a.functionName);
          switch (a.functionName) {
            case 'getGateway':
              return gateway;
            case 'calculateL2TokenAddress':
              return L2TOKEN;
            case 'getOutboundCalldata':
              expect(a.args).toEqual([TOKEN, USER, DEST, 5n, '0x']);
              return `0x${'ab'.repeat(500)}`;
            case 'allowance':
              return 0n;
            case 'calculateRetryableSubmissionFee':
              expect(a.args).toEqual([500n, 1_000_000_000n]);
              return (1400n + 6n * 500n) * 1_000_000_000n;
          }
          throw new Error(a.functionName);
        },
      } as unknown as ReadClient['client'],
    };
    const l2: ReadClient = {
      provider: 'l2.test',
      chain: { id: 4663 } as ReadClient['chain'],
      client: {
        estimateGas: async (a: { to: string; data: Hex }) => {
          expect(a.to).toBe(NODE_INTERFACE);
          const d = decodeFunctionData({ abi: NODE_INTERFACE_ABI, data: a.data });
          expect(d.args![0]).toBe(applyL1ToL2Alias(D.l1.erc20Gateway));
          expect(d.args![2]).toBe(D.l2.erc20Gateway);
          return 250_000n;
        },
        getGasPrice: async () => 20_000_000n,
      } as unknown as ReadClient['client'],
    };
    return { l1, l2, calls };
  }
  it('uses the verified gateway, exact L2 calldata length and buffered fees', async () => {
    const { l1, l2 } = clients(D.l1.erc20Gateway);
    const q = await quoteErc20Deposit(l1, l2, 4663, { l1Token: TOKEN, from: USER, to: DEST, amount: 5n });
    expect(q).toMatchObject({ gateway: D.l1.erc20Gateway, l2Gateway: D.l2.erc20Gateway, l2Token: L2TOKEN, gatewayKind: 'erc20', allowance: 0n });
    expect(q.raw).toEqual({ submissionFee: 4_400_000_000_000n, gasLimit: 250_000n, l2GasPrice: 20_000_000n, l1BaseFee: 1_000_000_000n });
    expect(q.fees).toEqual({ maxSubmissionCost: 17_600_000_000_000n, gasLimit: 300_000n, maxFeePerGas: 120_000_000n });
    expect(q.value).toBe(17_600_000_000_000n + 300_000n * 120_000_000n);
  });
  it('refuses a token routed to an unverified gateway', async () => {
    const { l1, l2 } = clients(DEST);
    await expect(quoteErc20Deposit(l1, l2, 4663, { l1Token: TOKEN, from: USER, to: DEST, amount: 5n })).rejects.toThrow(/not a verified canonical gateway/);
  });
  it('gateway ABI matches the router getGateway contract surface', () => {
    expect(L1_GATEWAY_ABI.map((f) => f.name)).toContain('getOutboundCalldata');
  });
});
