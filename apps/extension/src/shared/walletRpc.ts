/**
 * Minimal JSON-RPC client for the wallet's write path (nonce, gas, EIP-1559 fees, eth_sendRawTransaction).
 * The endpoint must answer eth_chainId with the expected chain before anything is sent (a swapped endpoint can never
 * receive a signed transaction for another chain). Writes are never retried automatically.
 */
import { MessageError } from './messages.ts';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class RpcError extends Error {
  constructor(readonly rpcCode: number, message: string) {
    super(message);
  }
}

export class WalletRpc {
  private verified = false;
  private n = 0;
  constructor(readonly url: string, readonly chainId: number, private readonly fetchImpl: FetchLike = (u, i) => fetch(u, i), private readonly timeoutMs = 15_000) {}

  private async raw(method: string, params: unknown[]): Promise<unknown> {
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const timer = ctl ? setTimeout(() => ctl.abort(), this.timeoutMs) : undefined;
    let res;
    try {
      res = await this.fetchImpl(this.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++this.n, method, params }), ...(ctl ? { signal: ctl.signal } : {}) });
    } catch {
      throw new MessageError('unavailable', 'the network endpoint could not be reached');
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!res.ok) throw new MessageError('unavailable', `the network endpoint answered HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: { code?: number; message?: string } };
    if (body.error) throw new RpcError(Number(body.error.code ?? -32603), String(body.error.message ?? 'rpc error').slice(0, 200));
    return body.result;
  }

  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    if (!this.verified) {
      const id = await this.raw('eth_chainId', []);
      const actual = typeof id === 'string' && /^0x[0-9a-fA-F]+$/.test(id) ? Number(BigInt(id)) : NaN;
      if (actual !== this.chainId) throw new MessageError('unavailable', `the endpoint reports chain ${actual}, expected ${this.chainId}; nothing was sent`);
      this.verified = true;
    }
    return (await this.raw(method, params)) as T;
  }
}

export interface FilledTx {
  chainId: number;
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
}

const MAX_GAS = 30_000_000n;
/** Priority-fee ceiling (10 gwei). Above any normal tip on Ethereum; Arbitrum-style chains ignore the tip. */
export const MAX_TIP_WEI = 10_000_000_000n;
/** Base-fee ceiling (10,000 gwei). Ethereum's all-time peaks were a few thousand gwei. */
export const MAX_BASE_FEE_WEI = 10_000_000_000_000n;

/** Nonce ('pending'), gas (estimate +20 %, or the caller's limit if given), EIP-1559 fees (2×base + tip). */
export async function fillTx(rpc: WalletRpc, tx: { from: string; to: string; data: string; value: bigint; gas?: bigint }): Promise<FilledTx> {
  const hexv = `0x${tx.value.toString(16)}`;
  const [nonceHex, block, tipHex] = await Promise.all([
    rpc.call<string>('eth_getTransactionCount', [tx.from, 'pending']),
    rpc.call<{ baseFeePerGas?: string } | null>('eth_getBlockByNumber', ['latest', false]),
    rpc.call<string>('eth_maxPriorityFeePerGas', []).catch(() => '0x3b9aca00'),
  ]);
  let gas = tx.gas;
  if (gas === undefined) {
    let est: string;
    try {
      est = await rpc.call<string>('eth_estimateGas', [{ from: tx.from, to: tx.to, data: tx.data, value: hexv }]);
    } catch (e) {
      if (e instanceof RpcError) throw new MessageError('conflict', `this transaction would fail: ${e.message}`);
      throw e;
    }
    gas = (BigInt(est) * 12n) / 10n;
  }
  if (gas <= 0n || gas > MAX_GAS) throw new MessageError('invalid_payload', 'gas limit out of range');
  if (!block?.baseFeePerGas) throw new MessageError('unavailable', 'this network did not report an EIP-1559 base fee');
  const base = BigInt(block.baseFeePerGas);
  // The fee is filled after the user approved to/value/data and is not part of what they reviewed, so a lying or
  // broken endpoint must not be able to set it freely (red team EXT-10): on Ethereum the tip is paid in full to the
  // block builder, up to the whole balance. Tips above MAX_TIP_WEI are clamped; base fees above MAX_BASE_FEE_WEI refuse.
  if (base > MAX_BASE_FEE_WEI) throw new MessageError('unavailable', 'the network reported an implausible base fee; nothing was sent');
  const tipRaw = BigInt(tipHex);
  const tip = tipRaw < 0n ? 0n : tipRaw > MAX_TIP_WEI ? MAX_TIP_WEI : tipRaw;
  return { chainId: rpc.chainId, nonce: Number(BigInt(nonceHex)), gas, maxPriorityFeePerGas: tip, maxFeePerGas: base * 2n + tip };
}
