/** Omega cross-chain client: ids equal the contracts' (shared vectors), builders round-trip, states follow ADR-004 §8. Synthetic. */
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionData, keccak256, toFunctionSelector, type Abi } from 'viem';
import {
  OMEGA_XCHAIN_ENDPOINT_ABI,
  XCHAIN_MSG_FILLED,
  buildXChainApproval,
  buildXChainCancel,
  buildXChainFill,
  buildXChainOpen,
  buildXChainRefund,
  decodeXChainCall,
  encodeXChainL1Transport,
  xchainDeployment,
  xchainFee,
  xchainIntentId,
  xchainIntentsFromLogs,
  xchainMessageId,
  xchainPayload,
  xchainRouteLive,
  xchainTransferState,
  type XChainIntent,
} from './xchain.ts';

/** Same vector as contracts/test/xchain/XChainIds.t.sol. */
const VECTOR: XChainIntent = {
  srcChainId: 4663n,
  srcEndpoint: '0x00000000000000000000000000000000000a11ce',
  dstChainId: 1n,
  dstEndpoint: '0x0000000000000000000000000000000000000b0b',
  nonce: 7n,
  depositor: '0x000000000000000000000000000000000000dead',
  inputAsset: '0x0000000000000000000000000000000000000000',
  inputAmount: 999_000_000_000_000_000n,
  feeAmount: 1_000_000_000_000_000n,
  outputAsset: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  outputAmount: 995_000_000_000_000_000n,
  recipient: '0x000000000000000000000000000000000000beef',
  fillDeadline: 1_800_003_600n,
};
const INTENT_ID = '0x6a94c6657cdc1aaed1531a8e9032c15ec14acdb3dc7a6b525c7ddfd90de06111';
const MESSAGE_ID = '0xbee2a07ffd8f88dcb526feba5ea132df5df957c1c971caa084a8a2619491bd45';
const L2 = '0x00000000000000000000000000000000000e0002' as const;
const L1 = '0x00000000000000000000000000000000000e0001' as const;
const USER = '0x00000000000000000000000000000000000b0b0b' as const;
const NOW = 1_800_000_000n;

describe('Omega cross-chain ids', () => {
  it('intent id and message id equal the Solidity vectors', () => {
    expect(xchainIntentId(VECTOR)).toBe(INTENT_ID);
    const payload = xchainPayload(XCHAIN_MSG_FILLED, INTENT_ID, '0x000000000000000000000000000000000000c0de');
    expect(xchainMessageId({ srcChainId: 1n, srcContract: '0x0000000000000000000000000000000000000b0b', dstChainId: 4663n, dstContract: '0x00000000000000000000000000000000000a11ce', srcNonce: 3n, payloadHash: keccak256(payload) })).toBe(MESSAGE_ID);
  });

  it('every field changes the id (no replay across chains, endpoints or amounts)', () => {
    for (const k of Object.keys(VECTOR) as (keyof XChainIntent)[]) {
      const v = VECTOR[k];
      const changed = { ...VECTOR, [k]: typeof v === 'bigint' ? v + 1n : ('0x00000000000000000000000000000000000000f1' as const) };
      expect(xchainIntentId(changed), k).not.toBe(INTENT_ID);
    }
  });

  it('ABI selectors and the IntentOpened event exist in the compiled endpoint (when built)', () => {
    const art = new URL('../../../contracts/out/OmegaXChainEndpointL2.sol/OmegaXChainEndpointL2.json', import.meta.url);
    if (!existsSync(art)) return;
    const abi = JSON.parse(readFileSync(art, 'utf8')).abi as Abi;
    const sel = new Set(abi.filter((x) => x.type === 'function').map((f) => toFunctionSelector(f as never)));
    for (const f of OMEGA_XCHAIN_ENDPOINT_ABI.filter((x) => x.type === 'function')) expect(sel.has(toFunctionSelector(f as never)), f.name).toBe(true);
    const events = new Set(abi.filter((x) => x.type === 'event').map((e) => encodeEventTopics({ abi: [e] as Abi, eventName: (e as { name: string }).name } as never)[0]));
    for (const e of OMEGA_XCHAIN_ENDPOINT_ABI.filter((x) => x.type === 'event')) expect(events.has(encodeEventTopics({ abi: [e], eventName: e.name } as never)[0]), e.name).toBe(true);
  });
});

describe('Omega cross-chain builders', () => {
  const p = { inputAsset: null, amount: 10n ** 18n, outputAsset: null, outputAmount: 99n * 10n ** 16n, recipient: USER, fillDeadline: NOW + 3600n, maxFeeBps: 10, deadline: NOW + 1200n };

  it('open: ETH value = gross amount; decodes back to what the user entered', () => {
    const c = buildXChainOpen(4663, L2, p, NOW);
    expect(c).toMatchObject({ chainId: 4663, to: '0x00000000000000000000000000000000000e0002', value: 10n ** 18n });
    const d = decodeXChainCall(c.data);
    expect(d).toMatchObject({ fn: 'open', amount: 10n ** 18n, outputAmount: 99n * 10n ** 16n, recipient: USER, maxFeeBps: 10, inputAsset: '0x0000000000000000000000000000000000000000' });
    const tok = buildXChainOpen(4663, L2, { ...p, inputAsset: '0x5fc5360d0400a0fd4f2af552add042d716f1d168' }, NOW);
    expect(tok.value).toBe(0n);
    const a = decodeFunctionData({ abi: [{ type: 'function', name: 'approve', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }], stateMutability: 'nonpayable' }], data: buildXChainApproval(4663, '0x5fc5360d0400a0fd4f2af552add042d716f1d168', L2, 5n).data });
    expect(a.args).toEqual(['0x00000000000000000000000000000000000e0002', 5n]);
  });

  it('open: refuses an undeployed endpoint, fees above 1%, bad deadlines', () => {
    expect(() => buildXChainOpen(4663, undefined, p, NOW)).toThrow(/not deployed/);
    expect(() => buildXChainOpen(4663, L2, { ...p, maxFeeBps: 101 }, NOW)).toThrow(/1%/);
    expect(() => buildXChainOpen(4663, L2, { ...p, fillDeadline: NOW + 60n }, NOW)).toThrow(/deadline/);
    expect(() => buildXChainOpen(4663, L2, { ...p, fillDeadline: NOW + 2n * 86400n }, NOW)).toThrow(/deadline/);
    expect(() => buildXChainOpen(4663, L2, { ...p, outputAmount: 0n }, NOW)).toThrow();
  });

  it('fill / cancel on Ethereum carry the retryable gas; on Robinhood Chain an empty transport', () => {
    const g = { maxSubmissionCost: 10n ** 15n, gasLimit: 300_000n, maxFeePerGas: 10n ** 8n };
    const it4663to1 = { ...VECTOR, dstEndpoint: L1, outputAsset: '0x0000000000000000000000000000000000000000' as const };
    const f = buildXChainFill(it4663to1, USER, g);
    expect(f.chainId).toBe(1);
    expect(f.value).toBe(it4663to1.outputAmount + 10n ** 15n + 300_000n * 10n ** 8n);
    const d = decodeXChainCall(f.data);
    expect(d?.fn === 'fill' && d.intentId === xchainIntentId(it4663to1) && d.repayTo === USER).toBe(true);
    expect(() => buildXChainFill(it4663to1, USER)).toThrow(/retryable gas/);
    expect(() => encodeXChainL1Transport({ ...g, gasLimit: 1n })).toThrow();
    const back = { ...VECTOR, srcChainId: 1n, dstChainId: 4663n, dstEndpoint: L2 };
    const c = buildXChainCancel(back);
    expect(c).toMatchObject({ chainId: 4663, value: 0n });
    expect(decodeXChainCall(c.data)).toMatchObject({ fn: 'cancelExpired', transport: '0x' });
    expect(decodeXChainCall(buildXChainRefund(VECTOR).data)).toEqual({ fn: 'refund', intentId: INTENT_ID });
  });

  it('decodes a delivered message; unknown calldata is null', () => {
    const payload = xchainPayload(1, INTENT_ID, USER);
    const data = encodeFunctionData({ abi: OMEGA_XCHAIN_ENDPOINT_ABI, functionName: 'receiveMessage', args: [4n, payload] });
    expect(decodeXChainCall(data)).toEqual({ fn: 'receiveMessage', srcNonce: 4n, kind: 1, intentId: INTENT_ID, repayTo: USER });
    expect(decodeXChainCall('0xdeadbeef')).toBeNull();
  });

  it('fee math equals open(): floor(amount × bps / 10 000)', () => {
    expect(xchainFee(10n ** 18n, 10)).toEqual({ fee: 10n ** 15n, net: 999n * 10n ** 15n });
    expect(xchainFee(9_999n, 10)).toEqual({ fee: 9n, net: 9_990n });
    expect(() => xchainFee(1n, 101)).toThrow();
  });

  it('IntentOpened logs: only from the endpoint, only with a recomputed id', () => {
    const topics = encodeEventTopics({ abi: OMEGA_XCHAIN_ENDPOINT_ABI, eventName: 'IntentOpened', args: { intentId: INTENT_ID, depositor: VECTOR.depositor, dstChainId: 1n } });
    const data = encodeAbiParameters([{ type: 'tuple', components: [{ type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint64' }] }], [[VECTOR.srcChainId, VECTOR.srcEndpoint, VECTOR.dstChainId, VECTOR.dstEndpoint, VECTOR.nonce, VECTOR.depositor, VECTOR.inputAsset, VECTOR.inputAmount, VECTOR.feeAmount, VECTOR.outputAsset, VECTOR.outputAmount, VECTOR.recipient, VECTOR.fillDeadline]]);
    const log = { address: VECTOR.srcEndpoint, data, topics: topics as never };
    expect(xchainIntentsFromLogs([log], VECTOR.srcEndpoint)).toEqual([{ intentId: INTENT_ID, intent: VECTOR }]);
    expect(xchainIntentsFromLogs([log], L2)).toEqual([]);
    const lying = { ...log, topics: [topics[0], keccak256('0x01'), topics[2], topics[3]] as never };
    expect(xchainIntentsFromLogs([lying], VECTOR.srcEndpoint)).toEqual([]);
  });
});

describe('Omega cross-chain deployment and states', () => {
  it('no address before deployment; a route needs both sides', () => {
    expect(xchainDeployment(4663, () => undefined)).toBeUndefined();
    const only4663 = (c: number, k: string) => (c === 4663 && k === 'xchainEndpoint' ? L2 : undefined);
    expect(xchainDeployment(4663, only4663)).toEqual({ chainId: 4663, endpoint: '0x00000000000000000000000000000000000e0002', peerChainId: 1 });
    expect(xchainRouteLive(4663, 1, only4663)).toBe(false);
    const both = (c: number, k: string) => (c === 4663 && k === 'xchainEndpoint' ? L2 : c === 1 && k === 'l1XChainEndpoint' ? L1 : undefined);
    expect(xchainRouteLive(4663, 1, both)).toBe(true);
    expect(xchainRouteLive(4663, 10, both)).toBe(false);
    expect(xchainDeployment(10, both)).toBeUndefined();
  });

  it('ADR-004 §8 state machine', () => {
    const e = { status: 'open' as const, depositor: USER, asset: VECTOR.inputAsset, refundableAt: NOW + 10n * 86400n, amount: 1n, fee: 0n };
    expect(xchainTransferState(e, { status: 'none' }, NOW + 3600n, NOW)).toBe('waiting_for_fill');
    expect(xchainTransferState(e, { status: 'none' }, NOW + 3600n, NOW + 3601n)).toBe('cancel_available');
    expect(xchainTransferState(e, { status: 'filled' }, NOW + 3600n, NOW)).toBe('filled_waiting_for_message');
    expect(xchainTransferState(e, { status: 'cancelled' }, NOW + 3600n, NOW + 4000n)).toBe('cancelled_waiting_for_message');
    expect(xchainTransferState(e, { status: 'filled' }, NOW + 3600n, NOW + 10n * 86400n)).toBe('refund_available');
    expect(xchainTransferState({ ...e, status: 'released' }, null, 0n, NOW)).toBe('delivered');
    expect(xchainTransferState({ ...e, status: 'refunded' }, null, 0n, NOW)).toBe('refunded');
    expect(xchainTransferState(null, null, 0n, NOW)).toBe('unknown');
    expect(xchainTransferState(e, null, NOW + 3600n, NOW)).toBe('unknown');
  });
});
