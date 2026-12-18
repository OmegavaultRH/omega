import { keccak256 } from 'viem';
import { internalSender, msg } from './fakeEnv.ts';
import type { BackgroundApp } from '../background/app.ts';

export const FROM = '0x000000000000000000000000000000000000dEaD';
export const ROUTER = '0xcaf681a66d020601342297493863e78c959e5cb2';
export const DATA = '0x5ae401dc0000000000000000000000000000000000000000000000000000000000000001';

export function swapCreate(idempotencyKey: string, expiresAt: number) {
  return {
    kind: 'swap',
    idempotencyKey,
    material: { chainId: 4663, from: FROM, to: ROUTER, assetId: '4663:native', amountRaw: '10000000000000000', valueRaw: '10000000000000000', calldataHash: keccak256(DATA), slippageBps: 50, providerId: 'uniswap-v3' },
    tx: { to: ROUTER, data: DATA, value: '10000000000000000', chainId: 4663 },
    quote: { quoteId: 'univ3:4663:1:a:b:100:1', expiresAt, providerId: 'uniswap-v3' },
    summary: 'Swap 0.01 ETH for USDG',
  };
}

export async function call<T = any>(app: BackgroundApp, type: string, payload: unknown = {}, id?: string): Promise<T> {
  const r = await app.handle(msg(type, payload, id), internalSender, 'internal');
  if (!r.ok) throw Object.assign(new Error(`${type}: ${r.error.code} ${r.error.message}`), { code: r.error.code });
  return r.data as T;
}
