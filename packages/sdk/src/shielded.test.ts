import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { getAddress, type Address, type Hex } from 'viem';
import {
  computeShieldedContext,
  encodeShieldedBridge,
  encodeShieldedSendNote,
  encodeShieldedSendStealth,
  encodeShieldedSwap,
  formatReceiveCode,
  parseReceiveCode,
  shieldedExitCommitment,
  SHIELDED_CONTEXT_DOMAIN,
  shieldedBridgeGatewayRouter,
  shieldedSendAnnouncer,
  shieldedSwapRouter,
} from './shielded.ts';

const ctxVectors = JSON.parse(readFileSync(new URL('../../../services/relayer/test-vectors/context.json', import.meta.url), 'utf8')) as {
  contextDomain: Hex;
  vectors: { chainId: number; pool: `0x${string}`; scope: string; processor: `0x${string}`; recipient: `0x${string}`; feeRecipient: `0x${string}`; relayFee: string; data: Hex; context: string }[];
};
// Real-proof fixtures: their `data` was encoded by ethers in contracts/test/privacy/scripts/shielded-prover.cjs and
// their `context` was accepted by the Solidity pool (forge tests), so matching them pins TS ↔ Solidity.
const fx = JSON.parse(readFileSync(new URL('../../../contracts/test/privacy/fixtures/shielded_fixtures.json', import.meta.url), 'utf8')) as {
  chainId: string;
  scope: string;
  addresses: Record<string, `0x${string}`>;
  recipients: Record<string, string>;
  exit: { owner: Address; salt: Hex; commitment: Hex };
  proofs: Record<string, { processor: `0x${string}`; recipient: `0x${string}`; feeRecipient: `0x${string}`; relayFee: string; data: Hex; context: string }>;
};

describe('shielded context (V1)', () => {
  it('matches the cast-generated vectors', () => {
    expect(ctxVectors.contextDomain).toBe(SHIELDED_CONTEXT_DOMAIN);
    for (const v of ctxVectors.vectors) {
      expect(computeShieldedContext(v.chainId, v.pool, BigInt(v.scope), { processor: v.processor, recipient: v.recipient, feeRecipient: v.feeRecipient, relayFee: BigInt(v.relayFee), data: v.data })).toBe(BigInt(v.context));
    }
  });

  it('matches the contexts of the real-proof fixtures accepted by the Solidity pool', () => {
    for (const p of Object.values(fx.proofs)) {
      expect(computeShieldedContext(Number(fx.chainId), fx.addresses.source!, BigInt(fx.scope), { processor: p.processor, recipient: p.recipient, feeRecipient: p.feeRecipient, relayFee: BigInt(p.relayFee), data: p.data })).toBe(BigInt(p.context));
    }
  });

  it('refuses oversized data', () => {
    const w = { processor: fx.addresses.self!, recipient: fx.addresses.sendAdapter!, feeRecipient: fx.addresses.self!, relayFee: 0n, data: `0x${'00'.repeat(1025)}` as Hex };
    expect(() => computeShieldedContext(31337, fx.addresses.source!, 1n, w)).toThrow(/exceeds/);
  });
});

describe('action encoders', () => {
  it('send-note encoding equals the fixture bytes (same ABI as ShieldedSendAdapter.SendAction)', () => {
    expect(encodeShieldedSendNote({ chainId: 31337, pool: fx.addresses.target!, precommitment: BigInt(fx.recipients.bob!), exitCommitment: fx.exit.commitment }, 100)).toBe(fx.proofs.sendToTarget!.data);
    expect(() => encodeShieldedSendNote({ chainId: 31337, pool: fx.addresses.target!, precommitment: 5n, exitCommitment: `0x${'0'.repeat(64)}` })).toThrow(/ragequit/);
  });

  it('exit commitment equals ShieldedExit.exitCommitmentFor (fixture)', () => {
    expect(shieldedExitCommitment(fx.exit.owner, fx.exit.salt)).toBe(fx.exit.commitment);
    expect(() => shieldedExitCommitment(fx.exit.owner, '0x01')).toThrow();
  });

  it('stealth encoding equals the fixture bytes', () => {
    expect(encodeShieldedSendStealth({ stealthAddress: fx.addresses.stealth!, ephemeralPubKey: `0x02${'11'.repeat(32)}`, viewTag: 0x5a, maxFeeBps: 100 })).toBe(fx.proofs.sendStealth!.data);
    expect(() => encodeShieldedSendStealth({ stealthAddress: fx.addresses.stealth!, ephemeralPubKey: `0x04${'11'.repeat(32)}`, viewTag: 1 })).toThrow();
  });

  it('swap encoding refuses unprotected or long-lived actions', () => {
    const base = { router: shieldedSwapRouter(4663)!, poolFee: 500 as const, minAmountOut: 1n, deadline: 1_000n, outputPool: fx.addresses.target!, outputPrecommitment: 5n, exitCommitment: fx.exit.commitment };
    expect(encodeShieldedSwap(base, 900n)).toMatch(/^0x[0-9a-f]{512}$/);
    // maxFeeBps (Omega fee cap bound by the proof): default = SWAP_SHIELDED starting rate 50; never above 100.
    expect(encodeShieldedSwap(base, 900n).endsWith('32')).toBe(true);
    expect(encodeShieldedSwap({ ...base, maxFeeBps: 0 }, 900n).endsWith('0'.repeat(64))).toBe(true);
    expect(() => encodeShieldedSwap({ ...base, maxFeeBps: 101 }, 900n)).toThrow(/maxFeeBps/);
    expect(() => encodeShieldedSwap({ ...base, maxFeeBps: 1.5 }, 900n)).toThrow(/maxFeeBps/);
    expect(() => encodeShieldedSwap({ ...base, exitCommitment: `0x${'0'.repeat(64)}` }, 900n)).toThrow(/ragequit/);
    expect(() => encodeShieldedSwap({ ...base, minAmountOut: 0n }, 900n)).toThrow(/minAmountOut/);
    expect(() => encodeShieldedSwap(base, 1_000n)).toThrow(/passed/);
    expect(() => encodeShieldedSwap({ ...base, deadline: 900n + 3601n }, 900n)).toThrow(/1 h/);
  });

  it('bridge encoding', () => {
    const l1 = getAddress('0x00000000000000000000000000000000000d0001');
    expect(encodeShieldedBridge({ l1Recipient: l1 })).toBe(`0x${'0'.repeat(24)}${l1.slice(2).toLowerCase()}${'0'.repeat(64)}${'0'.repeat(63)}a`);
    expect(encodeShieldedBridge({ l1Recipient: l1, maxFeeBps: 100 }).endsWith('64')).toBe(true);
    expect(() => encodeShieldedBridge({ l1Recipient: l1, maxFeeBps: 200 })).toThrow(/maxFeeBps/);
    expect(() => encodeShieldedBridge({ l1Recipient: '0x0000000000000000000000000000000000000000' })).toThrow();
  });

  it('receive codes round-trip and reject junk', () => {
    const rc = { chainId: 4663, pool: fx.addresses.target!, precommitment: BigInt(fx.recipients.carol!), exitCommitment: fx.exit.commitment };
    const s = formatReceiveCode(rc);
    expect(s.startsWith('omega-rc2:4663:')).toBe(true);
    expect(parseReceiveCode(s)).toEqual({ ...rc, pool: getAddress(rc.pool) });
    expect(() => parseReceiveCode('omega-rc2:4663:0x00:00')).toThrow();
    // rc1 codes carry no exit commitment: refused
    expect(() => parseReceiveCode(s.replace('omega-rc2', 'omega-rc1').replace(/:[0-9a-f]{64}$/, ''))).toThrow();
    expect(() => formatReceiveCode({ ...rc, precommitment: 0n })).toThrow();
  });

  it('chain addresses come from @omega/chain (verified tables), not from this module', () => {
    expect(shieldedSwapRouter(4663)).toBe(getAddress('0xcaf681a66d020601342297493863e78c959e5cb2'));
    expect(shieldedBridgeGatewayRouter(4663)).toBe(getAddress('0x1E324B9316138CA9a73F960213621AD1aaf01B89'));
    expect(shieldedSendAnnouncer(4663)).toBe(getAddress('0x55649E01B5Df198D18D95b5cc5051630cfD45564'));
    expect(shieldedSwapRouter(137)).toBeUndefined();
  });
});
