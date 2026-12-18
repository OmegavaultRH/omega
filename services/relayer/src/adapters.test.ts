import { describe, expect, it } from 'vitest';
import { SHIELDED_ADAPTER_KEYS, actionAdaptersFromDeployment, resolveActionAdapters } from './index.ts';

// Synthetic addresses only.
const SWAP = '0x1111111111111111111111111111111111111111';
const SEND = '0x2222222222222222222222222222222222222222';
const BRIDGE = '0x3333333333333333333333333333333333333333';
const BATCH = '0x4444444444444444444444444444444444444444';
const ZERO = '0x0000000000000000000000000000000000000000';

describe('shielded-action adapter allowlist', () => {
  it('reads the four deploy-script keys', () => {
    expect([...SHIELDED_ADAPTER_KEYS]).toEqual(['shieldedSwapAdapter', 'shieldedSendAdapter', 'shieldedBridgeAdapter', 'shieldedBatchSwap']);
    const dep = { chainId: 31337, privacyPoolRegistry: SEND, shieldedSwapAdapter: SWAP, shieldedSendAdapter: SEND, shieldedBridgeAdapter: BRIDGE, shieldedBatchSwap: BATCH };
    expect(actionAdaptersFromDeployment(dep)).toEqual([SWAP, SEND, BRIDGE, BATCH]);
  });

  it('skips zero and missing entries (not deployed), never other contracts of the file', () => {
    expect(actionAdaptersFromDeployment({ shieldedSwapAdapter: SWAP, shieldedBatchSwap: ZERO, swapFeeAdapter: BRIDGE })).toEqual([SWAP]);
    expect(actionAdaptersFromDeployment({})).toEqual([]);
  });

  it('refuses malformed entries', () => {
    expect(() => actionAdaptersFromDeployment({ shieldedSwapAdapter: '0x12' })).toThrow(/not an address/);
    expect(() => actionAdaptersFromDeployment(null)).toThrow(/not a JSON object/);
    expect(() => resolveActionAdapters('nope')).toThrow(/not an address/);
  });

  it('merges env and deployment file without duplicates', () => {
    expect(resolveActionAdapters(` ${SWAP.toUpperCase().replace('0X', '0x')} ,${BATCH}`, { shieldedSwapAdapter: SWAP, shieldedSendAdapter: SEND })).toEqual([
      SWAP,
      BATCH,
      SEND,
    ]);
    expect(resolveActionAdapters(undefined)).toEqual([]);
  });
});
